import type { AIClient, AICompletionRequest, AICompletionResponse } from "./ai-client.js"

/** OpenAI-compatible chat completion transport; no SDK dependency required. */
export interface OpenAIClientOptions {
  baseUrl: string
  apiKey: string
  model: string
  provider?: string
  timeoutMs?: number
  fetch?: typeof globalThis.fetch
  /** Optional known pricing, in USD per million tokens. Omit for unknown pricing. */
  prices?: { input: number; output: number }
  /** OpenRouter auto-router exclusions; auto alone does not exclude Anthropic. */
  excludedModels?: string[]
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null
}

function tokenCount(value: unknown): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) {
    throw new Error("Invalid completion token usage")
  }
  return value
}

function retryableFetchFailure(error: unknown): boolean {
  if (!isRecord(error)) return false
  if (error.name === "TimeoutError") return true
  const cause = isRecord(error.cause) ? error.cause : error
  return [
    "ECONNREFUSED",
    "ECONNRESET",
    "ETIMEDOUT",
    "EAI_AGAIN",
    "UND_ERR_CONNECT_TIMEOUT",
    "UND_ERR_HEADERS_TIMEOUT",
    "UND_ERR_BODY_TIMEOUT",
    "UND_ERR_SOCKET",
  ].includes(String(cause.code))
}

export class AITransportError extends Error {
  constructor(
    message: string,
    readonly retryable: boolean
  ) {
    super(message)
  }
}

export class OpenAICompatibleClient implements AIClient {
  private readonly endpoint: string
  private readonly headers: Headers

  private readonly options: OpenAIClientOptions

  constructor(options: OpenAIClientOptions) {
    this.options = {
      ...options,
      ...(options.prices ? { prices: { ...options.prices } } : {}),
      ...(options.excludedModels ? { excludedModels: [...options.excludedModels] } : {}),
    }
    const url = new URL(options.baseUrl)
    if (
      !["http:", "https:"].includes(url.protocol) ||
      url.username ||
      url.password ||
      options.baseUrl.includes("?") ||
      options.baseUrl.includes("#")
    ) {
      throw new Error("AI base URL must be an HTTP(S) URL without credentials, query or fragment")
    }
    if (!options.apiKey.trim() || !options.model.trim())
      throw new Error("AI key and model are required")
    try {
      if ([...options.apiKey].some((char) => char.charCodeAt(0) < 32 || char.charCodeAt(0) === 127))
        throw new Error("Invalid header")
      this.headers = new Headers({
        Authorization: `Bearer ${options.apiKey}`,
        "Content-Type": "application/json",
      })
    } catch {
      throw new AITransportError("Invalid AI request headers", false)
    }
    if (
      options.prices &&
      [options.prices.input, options.prices.output].some(
        (rate) => !Number.isFinite(rate) || rate < 0
      )
    )
      throw new Error("Invalid AI token pricing")
    url.pathname = `${url.pathname.replace(/\/+$/, "")}/chat/completions`
    this.endpoint = url.href
  }

  async complete(request: AICompletionRequest): Promise<AICompletionResponse> {
    const timeout = AbortSignal.timeout(this.options.timeoutMs ?? 30_000)
    const model = request.model ?? this.options.model
    const response = await (this.options.fetch ?? globalThis.fetch)(this.endpoint, {
      method: "POST",
      headers: this.headers,
      body: JSON.stringify({
        model,
        messages: [
          { role: "system", content: request.system },
          { role: "user", content: request.user },
        ],
        max_tokens: request.maxTokens ?? 1024,
        stream: false,
        ...(model === "openrouter/auto" && this.options.excludedModels
          ? { plugins: [{ id: "auto-router", excluded_models: this.options.excludedModels }] }
          : {}),
      }),
      signal: request.signal ? AbortSignal.any([request.signal, timeout]) : timeout,
      // Never forward bearer credentials across redirects.
      redirect: "manual",
    }).catch((error: unknown) => {
      throw new AITransportError(
        "AI completion network failure",
        !request.signal?.aborted && (timeout.aborted || retryableFetchFailure(error))
      )
    })
    // Do not include provider response bodies: they may contain sensitive input.
    if (!response.ok) {
      // Discard without exposing upstream bodies; cleanup cannot replace the status error.
      try {
        void response.body?.cancel().catch(() => {})
      } catch {
        // Custom transports may throw synchronously during cleanup.
      }
      throw new AITransportError(
        `AI completion HTTP ${response.status}`,
        response.status === 408 || response.status === 429 || response.status >= 500
      )
    }
    let body: string
    try {
      body = await response.text()
    } catch (error: unknown) {
      throw new AITransportError(
        "AI completion body read failure",
        !request.signal?.aborted && (timeout.aborted || retryableFetchFailure(error))
      )
    }
    let raw: unknown
    try {
      raw = JSON.parse(body) as unknown
    } catch {
      throw new AITransportError("Invalid AI completion JSON", false)
    }
    return this.parseResponse(raw)
  }

  private parseResponse(raw: unknown): AICompletionResponse {
    if (isRecord(raw) && raw.error)
      throw new AITransportError("AI completion returned an error", false)
    const choice = isRecord(raw) && Array.isArray(raw.choices) ? raw.choices[0] : undefined
    if (isRecord(choice) && choice.finish_reason !== "stop")
      throw new AITransportError("AI completion incomplete or refused", false)
    const message = isRecord(choice) && isRecord(choice.message) ? choice.message : undefined
    if (
      !message ||
      message.refusal ||
      typeof message.content !== "string" ||
      !message.content.trim()
    ) {
      throw new Error("No text response from AI completion")
    }
    const usage = isRecord(raw) && isRecord(raw.usage) ? raw.usage : {}
    const inputTokens = tokenCount(usage.prompt_tokens)
    const outputTokens = tokenCount(usage.completion_tokens)
    const prices = this.options.prices
    const costUsd = prices
      ? (inputTokens * prices.input + outputTokens * prices.output) / 1_000_000
      : undefined
    if (costUsd !== undefined && (!Number.isFinite(costUsd) || costUsd < 0))
      throw new Error("Invalid AI completion cost")
    return {
      text: message.content,
      usage: { inputTokens, outputTokens },
      provider: this.options.provider ?? "openai-compatible",
      ...(isRecord(raw) && typeof raw.model === "string" && raw.model.trim()
        ? { model: raw.model }
        : {}),
      ...(costUsd !== undefined ? { costUsd } : {}),
    }
  }
}
