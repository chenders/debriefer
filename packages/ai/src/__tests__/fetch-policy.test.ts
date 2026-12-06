import { afterEach, expect, it, vi } from "vitest"
import { createAIClient, defaultAIModel } from "../provider.js"
const request = { system: "system", user: "user" }
const config = {
  lanBaseUrl: "https://example.com/v1",
  lanApiKey: "example",
  fallback: "openrouter" as const,
  openrouterApiKey: "example",
}
afterEach(() => vi.unstubAllGlobals())
it("does not fallback on deterministic Fetch policy errors", async () => {
  const fetch = vi
    .fn()
    .mockRejectedValue(new TypeError("fetch failed", { cause: new Error("bad port") }))
  vi.stubGlobal("fetch", fetch)
  await expect(
    createAIClient({ ...config, lanBaseUrl: "http://example.com:6000/v1" })!.complete(request)
  ).rejects.toThrow("network failure")
  expect(fetch).toHaveBeenCalledOnce()
})
it("allows explicit transient transport failures to fallback", async () => {
  const fetch = vi
    .fn()
    .mockRejectedValueOnce(
      new TypeError("fetch failed", {
        cause: Object.assign(new Error("reset"), { code: "ECONNRESET" }),
      })
    )
    .mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          choices: [{ finish_reason: "stop", message: { content: "ok" } }],
          usage: { prompt_tokens: 1, completion_tokens: 1 },
        })
      )
    )
  vi.stubGlobal("fetch", fetch)
  expect((await createAIClient(config)!.complete(request)).provider).toBe("openrouter")
  expect(fetch).toHaveBeenCalledTimes(2)
})
it.each(["Z_DATA_ERROR", undefined])(
  "does not fallback on unclassified or decoder body failures: %s",
  async (code) => {
    const broken = new Response("unused")
    vi.spyOn(broken, "text").mockRejectedValue(Object.assign(new Error("decode failure"), { code }))
    const fetch = vi.fn().mockResolvedValue(broken)
    vi.stubGlobal("fetch", fetch)
    await expect(createAIClient(config)!.complete(request)).rejects.toThrow("body read failure")
    expect(fetch).toHaveBeenCalledOnce()
  }
)
it.each(["\nexample", "example\u000bvalue"])(
  "rejects control bytes before transport: %j",
  (key) => {
    const fetch = vi.fn()
    vi.stubGlobal("fetch", fetch)
    expect(() => createAIClient({ ...config, lanApiKey: key })).toThrow(
      "Invalid AI request headers"
    )
    expect(fetch).not.toHaveBeenCalled()
  }
)
it.each([" ", "\nexample", "example\u000bvalue", "example😀"])(
  "rejects malformed Anthropic keys before SDK requests: %j",
  (key) => {
    const fetch = vi.fn()
    vi.stubGlobal("fetch", fetch)
    expect(() => createAIClient({ provider: "anthropic", anthropicApiKey: key })).toThrow()
    expect(fetch).not.toHaveBeenCalled()
  }
)
it("aligns library Anthropic default with its client", () => {
  expect(defaultAIModel({ provider: "anthropic" })).toBe("claude-haiku-4-5-20251001")
})
