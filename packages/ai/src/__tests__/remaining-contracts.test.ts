import { afterEach, expect, it, vi } from "vitest"
import { createAIClient } from "../provider.js"
import { OpenAICompatibleClient } from "../openai-client.js"
import { ClientSynthesizer } from "../client-synthesizer.js"
import { createAIDefaults } from "../index.js"
import { createAIPersonValidator } from "../person-validator.js"

const request = { system: "system", user: "user", model: "lan-alias" }
const config = {
  lanBaseUrl: "https://example.com/v1",
  lanApiKey: "example",
  fallback: "openrouter" as const,
  openrouterApiKey: "example",
}
const raw = {
  choices: [{ finish_reason: "stop", message: { content: "{}" } }],
  usage: { prompt_tokens: 1, completion_tokens: 2 },
}
const response = () => new Response(JSON.stringify(raw))
afterEach(() => vi.unstubAllGlobals())
it.each([
  { text: "false", fallback: true, expected: false },
  { text: "true", fallback: false, expected: true },
  { text: "unknown", fallback: true, expected: true },
  { text: "unknown", fallback: false, expected: false },
  { text: "false (60%)", fallback: true, expected: true },
  { text: "```\nfalse\nmaybe", fallback: true, expected: true },
  { text: "```\nfalse\n```", fallback: true, expected: false },
])(
  "distinguishes invalid person output from a negative answer: %j",
  async ({ text, fallback, expected }) => {
    const telemetry = { recordEvent: vi.fn(), recordError: vi.fn(), startSpan: vi.fn() }
    const validate = createAIPersonValidator({
      client: { complete: async () => ({ text, usage: { inputTokens: 1, outputTokens: 1 } }) },
      telemetry,
      fallbackToHeuristics: fallback,
    })
    expect(await validate("Article", { id: "1", name: "Example" })).toBe(expected)
    expect(telemetry.recordEvent).toHaveBeenCalledTimes(
      ["unknown", "false (60%)", "```\nfalse\nmaybe"].includes(text) ? 1 : 0
    )
  }
)

it("uses fallback for a malformed successful confidence scalar", async () => {
  const client = {
    complete: vi
      .fn()
      .mockResolvedValue({ text: "1/10", usage: { inputTokens: 1, outputTokens: 1 } }),
  }
  expect(
    await createAIDefaults({ client }).confidenceScorer("Article", { id: "1", name: "Example" })
  ).toBe(0.5)
})
it.each([
  { text: "```\n1\n/10", expected: 0.5 },
  { text: "```\n1\n```", expected: 1 },
])("validates fenced confidence responses: %j", async ({ text, expected }) => {
  const client = {
    complete: vi.fn().mockResolvedValue({ text, usage: { inputTokens: 1, outputTokens: 1 } }),
  }
  expect(
    await createAIDefaults({ client }).confidenceScorer("Article", { id: "1", name: "Example" })
  ).toBe(expected)
})
it.each([
  { text: "```json\n{}\nnot-a-fence", valid: false },
  { text: "```json\n{}\n```", valid: true },
])("requires complete synthesis fences: %j", async ({ text, valid }) => {
  const synth = new ClientSynthesizer({
    client: { complete: async () => ({ text, usage: { inputTokens: 1, outputTokens: 1 } }) },
    promptBuilder: () => ({ system: "s", user: "u" }),
    responseParser: (data: unknown) => data,
    defaultModel: "example",
  })
  const result = synth.synthesize({ id: "1", name: "Example" }, [])
  if (valid) expect((await result).data).toEqual({})
  else await expect(result).rejects.toThrow("Invalid AI synthesis response")
})
it("captures the callback model override", async () => {
  const client = {
    complete: vi
      .fn()
      .mockResolvedValue({ text: "0.5", usage: { inputTokens: 1, outputTokens: 1 } }),
  }
  const options = { client, model: "openrouter/auto" }
  const ai = createAIDefaults(options)
  options.model = "pinned-model"
  await ai.confidenceScorer("Article", { id: "1", name: "Example" })
  expect(client.complete).toHaveBeenCalledWith(
    expect.objectContaining({ model: "openrouter/auto" })
  )
})
it("snapshots caller-owned rates and exclusions", async () => {
  const prices = { input: 1, output: 2 }
  const excludedModels = ["anthropic/*"]
  const fetch = vi
    .fn()
    .mockResolvedValue(
      new Response(JSON.stringify({ ...raw, usage: { prompt_tokens: 12, completion_tokens: 7 } }))
    )
  const client = new OpenAICompatibleClient({
    baseUrl: "https://example.com/v1",
    apiKey: "example",
    model: "openrouter/auto",
    prices,
    excludedModels,
    fetch,
  })
  prices.input = -1
  excludedModels.length = 0
  expect((await client.complete({ system: "s", user: "u" })).costUsd).toBe(0.000026)
  expect(JSON.parse(fetch.mock.calls[0][1].body).plugins[0].excluded_models).toEqual([
    "anthropic/*",
  ])
})
it("rejects malformed credentials before any network or fallback", () => {
  const fetch = vi.fn()
  vi.stubGlobal("fetch", fetch)
  const invalidHeaderValue = ["example", "invalid"].join(String.fromCharCode(10))
  expect(() => createAIClient({ ...config, lanApiKey: invalidHeaderValue })).toThrow(
    /^Invalid AI request headers$/
  )
  expect(fetch).not.toHaveBeenCalled()
})
it.each([{ provider: "typo" }, { fallback: "typo" }])(
  "rejects invalid programmatic policy",
  (bad) => {
    const fetch = vi.fn()
    vi.stubGlobal("fetch", fetch)
    // Simulate a JavaScript/decoded caller bypassing static typing.
    expect(() =>
      createAIClient({ ...config, ...bad } as unknown as Parameters<typeof createAIClient>[0])
    ).toThrow(/Invalid AI/)
    expect(fetch).not.toHaveBeenCalled()
  }
)
it.each([-1, NaN, Infinity])("rejects invalid configured rate %s", (input) => {
  expect(
    () =>
      new OpenAICompatibleClient({
        baseUrl: config.lanBaseUrl,
        apiKey: "example",
        model: "alias",
        prices: { input, output: 1 },
      })
  ).toThrow("Invalid AI token pricing")
})
it("rejects computed cost overflow", async () => {
  const client = new OpenAICompatibleClient({
    baseUrl: config.lanBaseUrl,
    apiKey: "example",
    model: "alias",
    prices: { input: Number.MAX_VALUE, output: Number.MAX_VALUE },
    fetch: vi.fn().mockResolvedValue(response()),
  })
  await expect(client.complete(request)).rejects.toThrow("Invalid AI completion cost")
})
it.each([302, 401, 429, 503])(
  "cancels discarded HTTP %s bodies and preserves classification",
  async (status) => {
    const failed = new Response("private body", { status })
    const cancel = vi.spyOn(failed.body!, "cancel").mockRejectedValue(new Error("cleanup"))
    const fetch = vi.fn().mockResolvedValueOnce(failed).mockResolvedValueOnce(response())
    vi.stubGlobal("fetch", fetch)
    const completion = createAIClient(config)!.complete(request)
    if (status === 429 || status === 503) expect((await completion).provider).toBe("openrouter")
    else await expect(completion).rejects.toThrow(`HTTP ${status}`)
    expect(cancel).toHaveBeenCalledOnce()
    expect(fetch).toHaveBeenCalledTimes(status === 429 || status === 503 ? 2 : 1)
  }
)
it("does not present a discarded LAN alias as a served model", async () => {
  const fetch = vi
    .fn()
    .mockResolvedValueOnce(new Response("", { status: 503 }))
    .mockResolvedValueOnce(response())
  vi.stubGlobal("fetch", fetch)
  const telemetry = { recordEvent: vi.fn(), recordError: vi.fn(), startSpan: vi.fn() }
  await createAIClient(config, telemetry)!.complete(request)
  expect(telemetry.recordEvent).toHaveBeenCalledWith(
    "ai.completion",
    expect.objectContaining({ provider: "openrouter", model: "unknown" })
  )
  expect(JSON.parse(fetch.mock.calls[1][1].body).model).toBe("openrouter/auto")
})
it("applies systemPrompt override and marks absent synthesis model unknown", async () => {
  const complete = vi
    .fn()
    .mockResolvedValue({ text: "{}", usage: { inputTokens: 1, outputTokens: 2 } })
  const telemetry = { recordEvent: vi.fn(), recordError: vi.fn(), startSpan: vi.fn() }
  const synth = new ClientSynthesizer({
    client: { complete },
    defaultModel: "alias",
    promptBuilder: () => request,
    responseParser: (raw) => raw,
    telemetry,
  })
  expect(
    (await synth.synthesize({ id: "x", name: "X" }, [], { systemPrompt: "override" })).model
  ).toBe("unknown")
  expect(complete).toHaveBeenCalledWith({
    ...request,
    model: "alias",
    system: "override",
    maxTokens: 4096,
  })
  expect(telemetry.recordEvent).toHaveBeenCalledWith("ai.cost_unknown", {
    provider: "unknown",
    model: "unknown",
  })
})
it.each(["normal", "throws", "rejects"])(
  "callback failures are sanitized and heuristic fallback survives reporter %s",
  async (mode) => {
    const marker = "synthetic private prompt fragment"
    const fetch = vi.fn().mockResolvedValue(
      new Response(
        JSON.stringify({
          ...raw,
          choices: [{ finish_reason: "stop", message: { content: marker } }],
        })
      )
    )
    vi.stubGlobal("fetch", fetch)
    const telemetry = {
      recordEvent: vi.fn().mockImplementation(() => {
        if (mode === "throws") throw new Error("reporter")
        if (mode === "rejects") return Promise.reject(new Error("reporter"))
      }),
      recordError: vi.fn(),
      startSpan: vi.fn(),
    }
    const ai = createAIDefaults({ providerConfig: { ...config, fallback: undefined }, telemetry })
    const subject = { id: "x", name: "X" }
    const sections = [{ index: 0, title: "Intro", depth: 0 }]
    const links = [{ url: "https://example.com", title: "Example", snippet: "Example" }]
    expect(await ai.confidenceScorer(marker, subject)).toBe(0.5)
    expect(await ai.sectionFilter(sections, marker)).toEqual(sections)
    expect(await ai.linkSelector(links, subject)).toEqual(links)
    expect(JSON.stringify(telemetry.recordEvent.mock.calls)).not.toContain(marker)
    const malformed = { complete: vi.fn().mockResolvedValue({ text: "unknown" }) }
    expect(
      await createAIDefaults({ client: malformed, telemetry }).personValidator(marker, subject)
    ).toBe(true)
    const throwing = { complete: vi.fn().mockRejectedValue(new Error(marker)) }
    expect(
      await createAIDefaults({ client: throwing, telemetry }).personValidator(marker, subject)
    ).toBe(true)
    expect(JSON.stringify(telemetry.recordEvent.mock.calls)).not.toContain(marker)
    expect(createAIDefaults({ providerConfig: { provider: "off" }, telemetry }).isAvailable).toBe(
      false
    )
  }
)
