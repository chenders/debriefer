import { afterEach, describe, expect, it, vi } from "vitest"
import { createAIClient } from "../provider.js"
import { OpenAICompatibleClient } from "../openai-client.js"
import { ClientSynthesizer } from "../client-synthesizer.js"
import { HaikuClient } from "../ai-client.js"

const { createMessage } = vi.hoisted(() => ({ createMessage: vi.fn() }))
vi.mock("@anthropic-ai/sdk", () => ({
  default: vi.fn().mockImplementation(function () {
    return { messages: { create: createMessage } }
  }),
}))
const request = { system: "system", user: "user" }
const config = {
  lanBaseUrl: "https://example.com/v1/",
  lanApiKey: "example-key",
  openrouterApiKey: "example-fallback",
  fallback: "openrouter" as const,
}
const payload = {
  choices: [{ finish_reason: "stop", message: { content: "ok" } }],
  usage: { prompt_tokens: 12, completion_tokens: 7 },
}
const response = () => new Response(JSON.stringify(payload))
afterEach(() => vi.unstubAllGlobals())

describe("transport review regressions", () => {
  it.each([
    ["pinned", "openrouter/auto", true],
    ["openrouter/auto", "pinned", false],
  ] as const)(
    "applies exclusions to effective model %s → %s",
    async (defaultModel, model, auto) => {
      const fetch = vi.fn().mockResolvedValue(response())
      vi.stubGlobal("fetch", fetch)
      await createAIClient({
        provider: "openrouter",
        openrouterApiKey: "example",
        openrouterModel: defaultModel,
        openrouterExcludedModels: ["example/*"],
      })!.complete({ ...request, model })
      const body = JSON.parse(fetch.mock.calls[0][1].body)
      expect(body.model).toBe(model)
      expect(body.plugins).toEqual(
        auto ? [{ id: "auto-router", excluded_models: ["example/*"] }] : undefined
      )
    }
  )

  it("rejects redirects without following them or failing over", async () => {
    const fetch = vi
      .fn()
      .mockResolvedValue(
        new Response("", { status: 302, headers: { Location: "https://example.org" } })
      )
    vi.stubGlobal("fetch", fetch)
    await expect(createAIClient(config)!.complete(request)).rejects.toThrow("HTTP 302")
    expect(fetch).toHaveBeenCalledTimes(1)
    expect(fetch.mock.calls[0][1].redirect).toBe("manual")
  })

  it.each([
    undefined,
    {},
    { prompt_tokens: 1 },
    { completion_tokens: 1 },
    { prompt_tokens: -1, completion_tokens: 1 },
  ])("rejects incomplete or invalid observed usage", async (usage) => {
    const client = new OpenAICompatibleClient({
      baseUrl: config.lanBaseUrl,
      apiKey: config.lanApiKey,
      model: "alias",
      prices: { input: 1, output: 1 },
      fetch: vi.fn().mockResolvedValue(new Response(JSON.stringify({ ...payload, usage }))),
    })
    await expect(client.complete(request)).rejects.toThrow("Invalid completion token usage")
  })

  it("does not report the requested alias as an observed model", async () => {
    const client = new OpenAICompatibleClient({
      baseUrl: config.lanBaseUrl,
      apiKey: config.lanApiKey,
      model: "alias",
      fetch: vi.fn().mockResolvedValue(response()),
    })
    expect(await client.complete(request)).toEqual({
      text: "ok",
      provider: "openai-compatible",
      usage: { inputTokens: 12, outputTokens: 7 },
    })
  })

  it("fails over on body I/O failure but not malformed JSON", async () => {
    const broken = new Response("unused")
    vi.spyOn(broken, "text").mockRejectedValue(
      Object.assign(new Error("private upstream text"), { code: "UND_ERR_SOCKET" })
    )
    const fetch = vi.fn().mockResolvedValueOnce(broken).mockResolvedValueOnce(response())
    vi.stubGlobal("fetch", fetch)
    expect((await createAIClient(config)!.complete(request)).provider).toBe("openrouter")
    expect(fetch).toHaveBeenCalledTimes(2)
    fetch.mockReset().mockResolvedValue(new Response("private upstream text"))
    await expect(createAIClient(config)!.complete(request)).rejects.toThrow(
      /^Invalid AI completion JSON$/
    )
    expect(fetch).toHaveBeenCalledTimes(1)
  })

  it("does not fail over when cancellation occurs during body reading", async () => {
    const controller = new AbortController()
    const broken = new Response("unused")
    vi.spyOn(broken, "text").mockImplementation(async () => {
      controller.abort()
      throw new Error("aborted")
    })
    const fetch = vi.fn().mockResolvedValue(broken)
    vi.stubGlobal("fetch", fetch)
    await expect(
      createAIClient(config)!.complete({ ...request, signal: controller.signal })
    ).rejects.toThrow("body read failure")
    expect(fetch).toHaveBeenCalledTimes(1)
  })

  it.each([
    "https://example.com/v1#",
    "https://example.com/v1?",
    "https://example.com/v1#path",
    "https://example.com/v1?query",
  ])("rejects URL delimiters %s", (baseUrl) => {
    expect(
      () => new OpenAICompatibleClient({ baseUrl, apiKey: "example", model: "alias" })
    ).toThrow("without credentials, query or fragment")
  })

  it("forwards Anthropic cancellation and served model", async () => {
    const signal = new AbortController().signal
    createMessage.mockResolvedValue({
      content: [{ type: "text", text: "ok" }],
      model: "served-model",
      usage: { input_tokens: 3, output_tokens: 2 },
    })
    expect(await new HaikuClient({ apiKey: "example" }).complete({ ...request, signal })).toEqual({
      text: "ok",
      provider: "anthropic",
      model: "served-model",
      usage: { inputTokens: 3, outputTokens: 2 },
    })
    expect(createMessage).toHaveBeenCalledWith(
      expect.objectContaining({ messages: [{ role: "user", content: "user" }] }),
      { signal }
    )
  })

  it.each([false, true])(
    "reporter failures cannot change successful calls, fallback or original errors (async=%s)",
    async (asyncReporter) => {
      const telemetry = {
        recordEvent: vi.fn().mockImplementation(() => {
          if (asyncReporter) return Promise.reject(new Error("reporter"))
          throw new Error("reporter")
        }),
        recordError: vi.fn(),
        startSpan: vi.fn(),
      }
      const fetch = vi
        .fn()
        .mockResolvedValueOnce(new Response("", { status: 503 }))
        .mockResolvedValueOnce(response())
      vi.stubGlobal("fetch", fetch)
      expect((await createAIClient(config, telemetry)!.complete(request)).provider).toBe(
        "openrouter"
      )
      expect(fetch).toHaveBeenCalledTimes(2)
      fetch.mockReset().mockResolvedValue(new Response("", { status: 401 }))
      await expect(createAIClient(config, telemetry)!.complete(request)).rejects.toThrow("HTTP 401")
      const synth = new ClientSynthesizer({
        client: {
          complete: vi
            .fn()
            .mockResolvedValue({ text: "{}", usage: { inputTokens: 1, outputTokens: 1 } }),
        },
        defaultModel: "alias",
        promptBuilder: () => request,
        responseParser: (raw) => raw,
        telemetry,
      })
      expect((await synth.synthesize({ id: "x", name: "X" }, [])).data).toEqual({})
    }
  )

  it.each(["json", "parser"])("sanitizes synthesis %s errors", async (kind) => {
    const synth = new ClientSynthesizer({
      client: {
        complete: vi.fn().mockResolvedValue({
          text: kind === "json" ? "private model text" : "{}",
          usage: { inputTokens: 1, outputTokens: 1 },
        }),
      },
      defaultModel: "alias",
      promptBuilder: () => request,
      responseParser: () => {
        throw new Error("private parsed text")
      },
    })
    await expect(synth.synthesize({ id: "x", name: "X" }, [])).rejects.toThrow(
      /^Invalid AI synthesis response$/
    )
  })
})
