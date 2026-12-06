import type { TelemetryProvider } from "@debriefer/core"
import { HaikuClient } from "./ai-client.js"
import { recordAIEvent } from "./telemetry.js"
import type { AIClient, AICompletionRequest, AICompletionResponse } from "./ai-client.js"
import { OpenAICompatibleClient, AITransportError } from "./openai-client.js"

export type AIProvider = "lan" | "openrouter" | "anthropic" | "off"

export interface AIProviderConfig {
  provider?: AIProvider
  lanBaseUrl?: string
  lanApiKey?: string
  lanModel?: string
  openrouterApiKey?: string
  openrouterModel?: string
  anthropicApiKey?: string
  /** Explicit opt-in to LAN → OpenRouter failover. Anthropic is never a fallback. */
  fallback?: "openrouter"
  openrouterExcludedModels?: string[]
}

/** Read keys only at runtime. Explicit configuration wins over environment inference. */
export function loadAIProviderConfig(env: NodeJS.ProcessEnv = process.env): AIProviderConfig {
  const provider = env.DEBRIEFER_AI_PROVIDER || undefined
  if (provider && !["lan", "openrouter", "anthropic", "off"].includes(provider)) {
    throw new Error("Invalid DEBRIEFER_AI_PROVIDER")
  }
  const fallback = env.DEBRIEFER_AI_FALLBACK || undefined
  if (fallback && !["off", "openrouter"].includes(fallback)) {
    throw new Error("DEBRIEFER_AI_FALLBACK must be off or openrouter")
  }
  return {
    provider: provider as AIProvider | undefined,
    lanBaseUrl: env.DEBRIEFER_AI_BASE_URL || undefined,
    lanApiKey: env.DEBRIEFER_AI_API_KEY || undefined,
    lanModel: env.DEBRIEFER_AI_MODEL || "lan-smart-router",
    openrouterApiKey: env.OPENROUTER_API_KEY || undefined,
    openrouterModel: env.OPENROUTER_MODEL || "openrouter/auto",
    anthropicApiKey: env.ANTHROPIC_API_KEY || undefined,
    fallback: fallback === "openrouter" ? "openrouter" : undefined,
    openrouterExcludedModels:
      env.OPENROUTER_EXCLUDED_MODELS === undefined
        ? ["anthropic/*", "*/claude-*"]
        : env.OPENROUTER_EXCLUDED_MODELS.split(",")
            .map((value) => value.trim())
            .filter(Boolean),
  }
}

export function selectAIProvider(config: AIProviderConfig): AIProvider {
  if (config.provider !== undefined) return config.provider
  // A partially configured LAN route is an error, not permission to switch vendors.
  if (config.lanBaseUrl || config.lanApiKey) return "lan"
  if (config.openrouterApiKey) return "openrouter"
  // Retain deliberate ANTHROPIC_API_KEY-only configurations for compatibility.
  return config.anthropicApiKey ? "anthropic" : "off"
}

export function defaultAIModel(config: AIProviderConfig): string {
  switch (selectAIProvider(config)) {
    case "lan":
      return config.lanModel ?? "lan-smart-router"
    case "openrouter":
      return config.openrouterModel ?? "openrouter/auto"
    default:
      return "claude-haiku-4-5-20251001"
  }
}

function openRouterClient(config: AIProviderConfig): AIClient {
  if (!config.openrouterApiKey) throw new Error("OpenRouter requires OPENROUTER_API_KEY")
  // openrouter/auto selects dynamically, potentially Anthropic unless account/router policy excludes it.
  return new OpenAICompatibleClient({
    baseUrl: "https://openrouter.ai/api/v1",
    apiKey: config.openrouterApiKey,
    model: config.openrouterModel ?? "openrouter/auto",
    provider: "openrouter",
    excludedModels: config.openrouterExcludedModels ?? ["anthropic/*", "*/claude-*"],
  })
}

/** Provider factory shared by synthesis and AI callbacks. No automatic Anthropic failover. */
export function createAIClient(
  config: AIProviderConfig = loadAIProviderConfig(),
  telemetry?: TelemetryProvider
): AIClient | undefined {
  if (
    config.provider !== undefined &&
    !["lan", "openrouter", "anthropic", "off"].includes(config.provider)
  )
    throw new Error("Invalid AI provider")
  if (config.fallback !== undefined && config.fallback !== "openrouter")
    throw new Error("Invalid AI fallback")
  const provider = selectAIProvider(config)
  if (provider === "off") return undefined
  let primary: AIClient
  if (provider === "anthropic") {
    if (!config.anthropicApiKey?.trim()) throw new Error("Anthropic requires ANTHROPIC_API_KEY")
    try {
      if (
        [...config.anthropicApiKey].some(
          (char) => char.charCodeAt(0) < 32 || char.charCodeAt(0) === 127
        )
      )
        throw new Error("Invalid header")
      new Headers({ "X-Api-Key": config.anthropicApiKey })
    } catch {
      throw new Error("Invalid AI request headers")
    }
    primary = new HaikuClient({ apiKey: config.anthropicApiKey })
  } else if (provider === "openrouter") {
    primary = openRouterClient(config)
  } else {
    if (!config.lanBaseUrl || !config.lanApiKey) {
      throw new Error("LAN AI requires DEBRIEFER_AI_BASE_URL and DEBRIEFER_AI_API_KEY")
    }
    primary = new OpenAICompatibleClient({
      baseUrl: config.lanBaseUrl,
      apiKey: config.lanApiKey,
      model: config.lanModel ?? "lan-smart-router",
      provider: "lan",
    })
  }
  const fallback =
    provider === "lan" && config.fallback === "openrouter" ? openRouterClient(config) : undefined
  return new RoutedClient(primary, provider, fallback, telemetry)
}

class RoutedClient implements AIClient {
  constructor(
    private readonly primary: AIClient,
    private readonly provider: AIProvider,
    private readonly fallback: AIClient | undefined,
    private readonly telemetry?: TelemetryProvider
  ) {}

  async complete(request: AICompletionRequest): Promise<AICompletionResponse> {
    let response: AICompletionResponse
    let servedProvider: string = this.provider
    try {
      response = await this.primary.complete(request)
    } catch (error) {
      recordAIEvent(this.telemetry, "ai.provider_failed", { provider: this.provider })
      if (
        !this.fallback ||
        request.signal?.aborted ||
        !(error instanceof AITransportError) ||
        !error.retryable
      )
        throw error
      recordAIEvent(this.telemetry, "ai.failover", { from: this.provider, to: "openrouter" })
      // LAN aliases and per-call primary overrides must never leak to the fallback.
      response = await this.fallback.complete({ ...request, model: undefined })
      servedProvider = "openrouter"
    }
    const result = { ...response, provider: response.provider ?? servedProvider }
    recordAIEvent(this.telemetry, "ai.completion", {
      provider: result.provider,
      model: result.model ?? "unknown",
      inputTokens: result.usage.inputTokens,
      outputTokens: result.usage.outputTokens,
      costKnown: result.costUsd !== undefined,
    })
    return result
  }
}
