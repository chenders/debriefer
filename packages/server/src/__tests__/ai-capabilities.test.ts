import { describe, expect, it } from "vitest"
import { assessAICapabilities, synthesisUnavailableMessage } from "../ai-capabilities.js"

describe("safe AI configuration assessment", () => {
  it.each(["lan", "openrouter", "anthropic"] as const)(
    "rejects invalid %s header syntax",
    (provider) => {
      const status = assessAICapabilities({
        provider,
        lanBaseUrl: "https://example.com/v1",
        lanApiKey: "example\ninvalid",
        openrouterApiKey: "example\ninvalid",
        anthropicApiKey: "example\ninvalid",
      })
      expect(status.configurationErrors).toContain(`${provider}_key_invalid`)
      expect(status.synthesisAvailable).toBe(false)
    }
  )
  it.each(["\nexample", "example\u000bvalue"])(
    "rejects header controls even when Headers normalizes them: %j",
    (key) => {
      for (const provider of ["lan", "openrouter", "anthropic"] as const) {
        const status = assessAICapabilities({
          provider,
          lanApiKey: key,
          lanBaseUrl: "https://example.com/v1",
          openrouterApiKey: key,
          anthropicApiKey: key,
        })
        expect(status.configurationErrors).toContain(`${provider}_key_invalid`)
        expect(status.synthesisAvailable).toBe(false)
      }
    }
  )
  it("rejects empty explicit provider instead of inferring Anthropic", () => {
    const status = assessAICapabilities({ provider: "" as never, anthropicApiKey: "example" })
    expect(status.configurationErrors).toEqual(["ai_provider_invalid"])
    expect(status.synthesisAvailable).toBe(false)
  })
  it("rejects malformed fallback headers", () => {
    expect(
      assessAICapabilities({
        provider: "lan",
        lanBaseUrl: "https://example.com/v1",
        lanApiKey: "example",
        fallback: "openrouter",
        openrouterApiKey: "example\ninvalid",
      }).configurationErrors
    ).toEqual(["openrouter_fallback_key_invalid"])
  })
  it("retains legacy Anthropic opt-in without asserting verified budget", () => {
    expect(assessAICapabilities({ anthropicApiKey: "example" })).toEqual({
      provider: "anthropic",
      synthesisAvailable: true,
      finiteBudgetRoutedSynthesisAvailable: false,
      configurationErrors: [],
      missingBounds: [],
    })
  })

  it.each([
    "not a URL",
    "file:///tmp/example",
    "http://example.com/?key=example",
    "http://example:example@example.com/v1",
    "http://example.com/#fragment",
    "http://example.com/v1#",
    "http://example.com/v1?",
  ])("rejects unsafe/malformed LAN base URL without echo: %s", (lanBaseUrl) => {
    const status = assessAICapabilities({ provider: "lan", lanBaseUrl, lanApiKey: "example-key" })
    expect(status.configurationErrors).toEqual(["lan_base_url_invalid"])
    expect(status.synthesisAvailable).toBe(false)
    expect(JSON.stringify(status)).not.toContain(lanBaseUrl)
    expect(JSON.stringify(status)).not.toContain("example-key")
    expect(synthesisUnavailableMessage(status)).toBe(
      "Synthesis unavailable: invalid AI configuration"
    )
  })

  it("reports LAN primary configuration before fallback without changing provider", () => {
    const status = assessAICapabilities({
      lanBaseUrl: "http://example.com/v1",
      fallback: "openrouter",
      openrouterApiKey: "example",
    })
    expect(status.provider).toBe("lan")
    expect(status.configurationErrors).toEqual(["lan_key_missing"])
    expect(status.missingBounds).toContain("lan_charge_capability_contract_missing")
    expect(status.missingBounds).toContain("openrouter_account_endpoint_pool_unverified")
  })

  it("reports exact OpenRouter gaps with no raw config", () => {
    const status = assessAICapabilities({ provider: "openrouter", openrouterApiKey: "example" })
    expect(status.synthesisAvailable).toBe(false)
    expect(status.missingBounds).toEqual([
      "openrouter_account_endpoint_pool_unverified",
      "openrouter_ancillary_price_ceiling_unverified",
      "shared_dive_reservation_missing",
    ])
    expect(synthesisUnavailableMessage(status)).toContain("account-complete endpoint pool")
  })

  it("checks whitespace fallback models", () => {
    expect(
      assessAICapabilities({
        provider: "lan",
        lanBaseUrl: "https://example.com/v1",
        lanApiKey: "example",
        fallback: "openrouter",
        openrouterApiKey: "example",
        openrouterModel: " ",
      }).configurationErrors
    ).toEqual(["openrouter_fallback_model_missing"])
  })

  it("checks whitespace keys and models", () => {
    expect(
      assessAICapabilities({ provider: "anthropic", anthropicApiKey: " " }).configurationErrors
    ).toEqual(["anthropic_key_missing"])
    expect(
      assessAICapabilities({ provider: "openrouter", openrouterModel: " " }).configurationErrors
    ).toEqual(["openrouter_key_missing", "openrouter_model_missing"])
  })
})
