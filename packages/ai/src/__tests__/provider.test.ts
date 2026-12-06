import { afterEach, describe, expect, it, vi } from "vitest"
import { createAIClient, loadAIProviderConfig, selectAIProvider } from "../provider.js"
import { OpenAICompatibleClient } from "../openai-client.js"
import { ClientSynthesizer } from "../client-synthesizer.js"
import { createAIDefaults } from "../index.js"

const request = { system: "system", user: "user", maxTokens: 42 }
const response = (text = "ok") =>
  new Response(
    JSON.stringify({
      choices: [{ finish_reason: "stop", message: { content: text } }],
      model: "selected-model",
      usage: { prompt_tokens: 12, completion_tokens: 7 },
    })
  )
const lan = {
  lanBaseUrl: "http://example.com/v1/",
  lanApiKey: "example-key",
  openrouterApiKey: "example-fallback",
  fallback: "openrouter" as const,
}
afterEach(() => {
  vi.unstubAllGlobals()
  vi.unstubAllEnvs()
})

describe("OpenAICompatibleClient", () => {
  it("sends chat URL, bearer, model and body, and parses usage", async () => {
    const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValue(response())
    const client = new OpenAICompatibleClient({
      baseUrl: lan.lanBaseUrl,
      apiKey: lan.lanApiKey,
      model: "lan-smart-router",
      fetch,
    })
    expect(await client.complete(request)).toEqual({
      text: "ok",
      model: "selected-model",
      provider: "openai-compatible",
      usage: { inputTokens: 12, outputTokens: 7 },
    })
    expect(fetch.mock.calls[0][0]).toBe("http://example.com/v1/chat/completions")
    const init = fetch.mock.calls[0][1]!
    expect(Object.fromEntries(new Headers(init.headers))).toEqual({
      authorization: "Bearer example-key",
      "content-type": "application/json",
    })
    expect(JSON.parse(init.body as string)).toEqual({
      model: "lan-smart-router",
      messages: [
        { role: "system", content: "system" },
        { role: "user", content: "user" },
      ],
      max_tokens: 42,
      stream: false,
    })
    expect(init.redirect).toBe("manual")
    expect(init.signal).toBeInstanceOf(AbortSignal)
  })

  it("passes model overrides and configured pricing unchanged", async () => {
    const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValue(response())
    const client = new OpenAICompatibleClient({
      baseUrl: lan.lanBaseUrl,
      apiKey: lan.lanApiKey,
      model: "auto",
      prices: { input: 1, output: 2 },
      fetch,
    })
    expect((await client.complete({ ...request, model: "configured-router" })).costUsd).toBe(
      0.000026
    )
    expect(JSON.parse(fetch.mock.calls[0][1]!.body as string).model).toBe("configured-router")
  })

  it.each([401, 429, 503])("rejects HTTP %i without including response body", async (status) => {
    const client = new OpenAICompatibleClient({
      baseUrl: lan.lanBaseUrl,
      apiKey: lan.lanApiKey,
      model: "auto",
      fetch: vi.fn().mockResolvedValue(new Response("private upstream body", { status })),
    })
    await expect(client.complete(request)).rejects.toThrow(`HTTP ${status}`)
  })

  it("rejects network errors", async () => {
    const client = new OpenAICompatibleClient({
      baseUrl: lan.lanBaseUrl,
      apiKey: lan.lanApiKey,
      model: "auto",
      fetch: vi.fn().mockRejectedValue(new Error("network")),
    })
    await expect(client.complete(request)).rejects.toThrow("network failure")
  })

  it.each(["length", "content_filter", "tool_calls"])(
    "rejects incomplete finish %s",
    async (finish_reason) => {
      const client = new OpenAICompatibleClient({
        baseUrl: lan.lanBaseUrl,
        apiKey: lan.lanApiKey,
        model: "auto",
        fetch: vi
          .fn()
          .mockResolvedValue(
            new Response(
              JSON.stringify({ choices: [{ finish_reason, message: { content: "partial" } }] })
            )
          ),
      })
      await expect(client.complete(request)).rejects.toThrow("incomplete or refused")
    }
  )

  it.each([
    { error: {} },
    { choices: [{ finish_reason: "stop", message: { content: "", refusal: "refused" } }] },
  ])("rejects error/refusal payload", async (raw) => {
    const client = new OpenAICompatibleClient({
      baseUrl: lan.lanBaseUrl,
      apiKey: lan.lanApiKey,
      model: "auto",
      fetch: vi.fn().mockResolvedValue(new Response(JSON.stringify(raw))),
    })
    await expect(client.complete(request)).rejects.toThrow()
  })
})

describe("provider selection and bounded failover", () => {
  it("uses explicit provider over inferred routes and retains key-only legacy", () => {
    expect(selectAIProvider({ ...lan, provider: "off" })).toBe("off")
    expect(selectAIProvider({ ...lan, provider: "anthropic" })).toBe("anthropic")
    expect(selectAIProvider(lan)).toBe("lan")
    expect(selectAIProvider({ openrouterApiKey: "example" })).toBe("openrouter")
    expect(selectAIProvider({ anthropicApiKey: "example" })).toBe("anthropic")
    expect(createAIClient({})).toBeUndefined()
    expect(() =>
      createAIClient({ lanBaseUrl: lan.lanBaseUrl, anthropicApiKey: "example" })
    ).toThrow("LAN AI requires")
  })

  it("loads explicit env and rejects Anthropic fallback configuration", () => {
    expect(
      loadAIProviderConfig({ DEBRIEFER_AI_PROVIDER: "openrouter", OPENROUTER_API_KEY: "example" })
        .provider
    ).toBe("openrouter")
    expect(() => loadAIProviderConfig({ DEBRIEFER_AI_FALLBACK: "anthropic" })).toThrow(
      "must be off or openrouter"
    )
  })

  it("primary success never calls fallback", async () => {
    const fetch = vi.fn().mockResolvedValue(response())
    vi.stubGlobal("fetch", fetch)
    await createAIClient(lan)!.complete(request)
    expect(fetch).toHaveBeenCalledTimes(1)
  })

  it("transient failure uses auto fallback and records served provider/model", async () => {
    const fetch = vi
      .fn()
      .mockResolvedValueOnce(new Response("", { status: 503 }))
      .mockResolvedValueOnce(response())
    vi.stubGlobal("fetch", fetch)
    const telemetry = { recordEvent: vi.fn(), recordError: vi.fn(), startSpan: vi.fn() }
    const result = await createAIClient(
      { ...lan, anthropicApiKey: "example" },
      telemetry
    )!.complete({ ...request, model: "lan-override" })
    expect(result.provider).toBe("openrouter")
    expect(result.model).toBe("selected-model")
    expect(fetch).toHaveBeenCalledTimes(2)
    expect(fetch.mock.calls[1][0]).toBe("https://openrouter.ai/api/v1/chat/completions")
    expect(JSON.parse(fetch.mock.calls[1][1].body)).toMatchObject({
      model: "openrouter/auto",
      plugins: [{ id: "auto-router", excluded_models: ["anthropic/*", "*/claude-*"] }],
    })
    expect(telemetry.recordEvent).toHaveBeenCalledWith("ai.failover", {
      from: "lan",
      to: "openrouter",
    })
  })

  it.each([400, 401, 403, 404])("does not fallback on client HTTP %i", async (status) => {
    const fetch = vi.fn().mockResolvedValue(new Response("", { status }))
    vi.stubGlobal("fetch", fetch)
    await expect(createAIClient(lan)!.complete(request)).rejects.toThrow()
    expect(fetch).toHaveBeenCalledTimes(1)
  })

  it("does not fallback when cancelled or when fallback not configured", async () => {
    const fetch = vi.fn().mockRejectedValue(new Error("network"))
    vi.stubGlobal("fetch", fetch)
    await expect(
      createAIClient(lan)!.complete({ ...request, signal: AbortSignal.abort() })
    ).rejects.toThrow()
    expect(fetch).toHaveBeenCalledTimes(1)
    fetch.mockClear()
    await expect(
      createAIClient({ ...lan, fallback: undefined })!.complete(request)
    ).rejects.toThrow()
    expect(fetch).toHaveBeenCalledTimes(1)
  })

  it("uses configured exclusions and dynamic model unchanged", async () => {
    const fetch = vi.fn().mockResolvedValue(response())
    vi.stubGlobal("fetch", fetch)
    await createAIClient({
      provider: "openrouter",
      openrouterApiKey: "example",
      openrouterExcludedModels: ["example/*"],
    })!.complete(request)
    expect(JSON.parse(fetch.mock.calls[0][1].body)).toMatchObject({
      model: "openrouter/auto",
      plugins: [{ id: "auto-router", excluded_models: ["example/*"] }],
    })
  })

  it("uses routed client for research callbacks", async () => {
    const fetch = vi.fn().mockResolvedValue(response("0.85"))
    vi.stubGlobal("fetch", fetch)
    const ai = createAIDefaults({ providerConfig: lan })
    expect(await ai.confidenceScorer("text", { id: "example", name: "Example" })).toBe(0.85)
    expect(JSON.parse(fetch.mock.calls[0][1].body).model).toBe("lan-smart-router")
  })

  it("generic synthesis reports actual model/tokens and explicit unknown cost", async () => {
    const telemetry = { recordEvent: vi.fn(), recordError: vi.fn(), startSpan: vi.fn() }
    const client = {
      complete: vi.fn().mockResolvedValue({
        text: '```json\n{"summary":"done"}\n```',
        model: "resolved",
        provider: "openrouter",
        usage: { inputTokens: 3, outputTokens: 2 },
      }),
    }
    const synth = new ClientSynthesizer({
      client,
      defaultModel: "openrouter/auto",
      promptBuilder: () => request,
      responseParser: (raw) => raw,
      telemetry,
    })
    expect(await synth.synthesize({ id: "x", name: "X" }, [])).toEqual({
      data: { summary: "done" },
      costUsd: 0,
      inputTokens: 3,
      outputTokens: 2,
      model: "resolved",
    })
    expect(telemetry.recordEvent).toHaveBeenCalledWith("ai.cost_unknown", {
      provider: "openrouter",
      model: "resolved",
    })
  })
})
