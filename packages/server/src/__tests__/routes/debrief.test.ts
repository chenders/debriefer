/**
 * Tests for the debrief route.
 *
 * Mocks the core `debriefer` module to avoid real API calls and
 * verifies request validation, error responses, and successful execution.
 */

import { describe, it, expect, vi, beforeEach } from "vitest"
import express from "express"
import request from "supertest"

// ============================================================================
// Module mock — must be before any import of the module under test
// ============================================================================

vi.mock("@debriefer/core", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@debriefer/core")>()
  return {
    ...actual,
    ResearchOrchestrator: vi.fn().mockImplementation(function () {
      return {
        debrief: vi.fn().mockResolvedValue({
          subject: { id: "Test", name: "Test" },
          data: null,
          findings: [],
          totalCostUsd: 0,
          sourcesAttempted: 2,
          sourcesSucceeded: 0,
          durationMs: 100,
        }),
      }
    }),
    NoopSynthesizer: vi.fn().mockImplementation(function () {
      return {}
    }),
  }
})

vi.mock("@debriefer/ai", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@debriefer/ai")>()),
  ClaudeSynthesizer: vi.fn().mockImplementation(function () {
    return {}
  }),
}))

import { createDebriefRouter } from "../../routes/debrief.js"
import { ResearchOrchestrator, NoopSynthesizer, ReliabilityTier } from "@debriefer/core"
import { ClaudeSynthesizer } from "@debriefer/ai"
import * as sourceRegistry from "../../source-registry.js"
import type { ServerConfig } from "../../config.js"

// ============================================================================
// Setup
// ============================================================================

const baseConfig: ServerConfig = {
  port: 8090,
  apiKeys: [],
  authEnabled: false,
  defaultBudget: 1.0,
  defaultModel: "claude-sonnet-4-20250514",
  anthropicApiKey: undefined,
  corsOrigin: undefined,
}

function createApp(config: ServerConfig = baseConfig): express.Express {
  const app = express()
  app.use(express.json())
  app.use("/api", createDebriefRouter(config))
  return app
}

beforeEach(() => {
  vi.mocked(ResearchOrchestrator).mockClear()
  vi.mocked(NoopSynthesizer).mockClear()
  vi.mocked(ClaudeSynthesizer).mockClear()
})

// ============================================================================
// Validation errors
// ============================================================================

describe("POST /api/debrief — validation", () => {
  it("returns 400 when name is missing", async () => {
    const res = await request(createApp()).post("/api/debrief").send({})
    expect(res.status).toBe(400)
    expect(res.body.error).toBe("Invalid request")
    expect(res.body.details).toBeDefined()
  })

  it("returns 400 when name is empty string", async () => {
    const res = await request(createApp()).post("/api/debrief").send({ name: "" })
    expect(res.status).toBe(400)
    expect(res.body.error).toBe("Invalid request")
  })

  it("returns 400 when budget is negative", async () => {
    const res = await request(createApp()).post("/api/debrief").send({ name: "Test", budget: -1 })
    expect(res.status).toBe(400)
    expect(res.body.error).toBe("Invalid request")
  })

  it("returns 400 for unknown categories with valid list", async () => {
    const res = await request(createApp())
      .post("/api/debrief")
      .send({ name: "Test", categories: ["nonexistent"], synthesis: false })
    expect(res.status).toBe(400)
    expect(res.body.error).toContain("Unknown categories")
    expect(res.body.validCategories).toBeDefined()
    expect(Array.isArray(res.body.validCategories)).toBe(true)
  })
})

// ============================================================================
// Successful request
// ============================================================================

describe("POST /api/debrief — success", () => {
  it("rejects malformed Unicode hints before research", async () => {
    const res = await request(createApp(baseConfig))
      .post("/api/debrief")
      .send({ name: "Example", synthesis: false, context: { searchHints: ["broken\ud800"] } })
    expect(res.status).toBe(400)
    expect(ResearchOrchestrator).not.toHaveBeenCalled()
  })
  it("passes validated public identity context to research", async () => {
    const context = { companyDomain: "example.com", searchHints: ["Example Company"] }
    const res = await request(createApp())
      .post("/api/debrief")
      .send({ name: "Example", synthesis: false, context })
    expect(res.status).toBe(200)
    const orchestrator = vi.mocked(ResearchOrchestrator).mock.results[0]!.value as {
      debrief: ReturnType<typeof vi.fn>
    }
    expect(orchestrator.debrief).toHaveBeenCalledWith({ id: "Example", name: "Example", context })
  })

  it("wires page evidence and the summary parser into synthesis", async () => {
    const context = { companyDomain: "example.com", searchHints: ["Company evidence"] }
    const res = await request(
      createApp({ ...baseConfig, ai: { provider: "anthropic", anthropicApiKey: "example" } })
    )
      .post("/api/debrief")
      .send({ name: "Example", context, prompt: "Company research." })
    expect(res.status).toBe(200)
    const options = vi.mocked(ClaudeSynthesizer).mock.calls[0]![0]
    const rendered = options.promptBuilder({ id: "Example", name: "Example", context }, [
      {
        sourceName: "Example News",
        sourceType: "example-news",
        text: "Aggregate.",
        confidence: 0.9,
        costUsd: 0,
        reliabilityTier: ReliabilityTier.TIER_1_NEWS,
        reliabilityScore: 0.95,
        url: "https://example.com/story",
        metadata: {
          pages: [{ url: "https://example.com/story", title: "Story", text: "Exact passage." }],
        },
      },
    ])
    expect(rendered.user).toContain("### F1")
    expect(rendered.user).toContain(
      "URL: https://example.com/story\nTitle: Story\nPassage:\nExact passage."
    )
    expect(rendered.user).toContain("Company evidence")
    expect(rendered.system).toContain("Company research.")
    expect(options.responseParser({ summary: "Cited narrative [F1]." })).toBe(
      "Cited narrative [F1]."
    )
    expect(() => options.responseParser({ summary: 1 })).toThrow("missing required 'summary'")
  })
  it("returns 200 with debrief result for valid request", async () => {
    const res = await request(createApp())
      .post("/api/debrief")
      .send({ name: "Test", synthesis: false })
    expect(res.status).toBe(200)
    expect(res.body).toHaveProperty("subject")
    expect(res.body.subject.name).toBe("Test")
    expect(res.body).toHaveProperty("findings")
    expect(res.body).toHaveProperty("totalCostUsd")
    expect(res.body).toHaveProperty("durationMs")
  })

  it("uses NoopSynthesizer when synthesis is false", async () => {
    await request(createApp()).post("/api/debrief").send({ name: "Test", synthesis: false })
    expect(NoopSynthesizer).toHaveBeenCalled()
  })

  it("passes default budget and model to orchestrator config", async () => {
    await request(createApp()).post("/api/debrief").send({ name: "Test", synthesis: false })
    const constructorArgs = vi.mocked(ResearchOrchestrator).mock.calls[0]
    const config = constructorArgs[2]!
    expect(config.costLimits?.maxCostPerSubject).toBe(1.0)
    expect(config.synthesis?.model).toBe("claude-sonnet-4-20250514")
  })

  it("uses request budget and model when provided", async () => {
    await request(createApp())
      .post("/api/debrief")
      .send({ name: "Test", synthesis: false, budget: 5.0, model: "claude-opus-4-20250514" })
    const constructorArgs = vi.mocked(ResearchOrchestrator).mock.calls[0]
    const config = constructorArgs[2]!
    expect(config.costLimits?.maxCostPerSubject).toBe(5.0)
    expect(config.synthesis?.model).toBe("claude-opus-4-20250514")
  })

  it("constructs orchestrator with phase groups", async () => {
    await request(createApp()).post("/api/debrief").send({ name: "Test", synthesis: false })
    const constructorArgs = vi.mocked(ResearchOrchestrator).mock.calls[0]
    const phases = constructorArgs[0]
    expect(Array.isArray(phases)).toBe(true)
    expect(phases.length).toBeGreaterThan(0)
    expect(phases[0]).toHaveProperty("phase")
    expect(phases[0]).toHaveProperty("name")
    expect(phases[0]).toHaveProperty("sources")
  })
})

// ============================================================================
// Synthesis without API key
// ============================================================================

describe("POST /api/debrief — synthesis errors", () => {
  it.each([
    { provider: "anthropic" as const, anthropicApiKey: "example\ninvalid" },
    { provider: "" as never, anthropicApiKey: "example" },
  ])("refuses invalid programmatic Anthropic configuration before sources", async (ai) => {
    const createSources = vi.spyOn(sourceRegistry, "createSourcesWithCategory")
    const fetch = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("Network disabled"))
    try {
      const res = await request(createApp({ ...baseConfig, ai }))
        .post("/api/debrief")
        .send({ name: "Test" })
      expect(res.status).toBe(400)
      expect(res.body.code).toBe("synthesis_unavailable")
      expect(createSources).not.toHaveBeenCalled()
      expect(fetch).not.toHaveBeenCalled()
    } finally {
      createSources.mockRestore()
      fetch.mockRestore()
    }
  })
  it.each(["lan", "openrouter"] as const)(
    "rejects finite-budget %s synthesis before dispatch or inference",
    async (provider) => {
      const fetch = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("Network disabled"))
      const createSources = vi.spyOn(sourceRegistry, "createSourcesWithCategory")
      try {
        const res = await request(
          createApp({
            ...baseConfig,
            ai: {
              provider,
              lanBaseUrl: "http://example.com/v1",
              lanApiKey: "example",
              openrouterApiKey: "example",
            },
          })
        )
          .post("/api/debrief")
          .send({ name: "Test" })
        expect(res.status).toBe(400)
        expect(res.body.code).toBe("synthesis_unavailable")
        expect(res.body.reasons).toContain("shared_dive_reservation_missing")
        expect(ResearchOrchestrator).not.toHaveBeenCalled()
        expect(createSources).not.toHaveBeenCalled()
        expect(fetch).not.toHaveBeenCalled()
      } finally {
        fetch.mockRestore()
        createSources.mockRestore()
      }
    }
  )

  it("does not echo malformed configuration", async () => {
    const res = await request(
      createApp({
        ...baseConfig,
        ai: { provider: "lan", lanBaseUrl: "file:///tmp/example", lanApiKey: "example-private" },
      })
    )
      .post("/api/debrief")
      .send({ name: "Test" })
    expect(res.status).toBe(400)
    expect(res.body.code).toBe("synthesis_unavailable")
    expect(res.body.reasons).toContain("lan_base_url_invalid")
    expect(res.text).not.toContain("example-private")
    expect(res.text).not.toContain("file:///tmp")
  })

  it("keeps Noop usable with unavailable routed configuration", async () => {
    const res = await request(createApp({ ...baseConfig, ai: { provider: "lan" } }))
      .post("/api/debrief")
      .send({ name: "Test", synthesis: false })
    expect(res.status).toBe(200)
    expect(NoopSynthesizer).toHaveBeenCalled()
  })

  it("keeps explicit Anthropic configuration usable", async () => {
    const res = await request(
      createApp({ ...baseConfig, ai: { provider: "anthropic", anthropicApiKey: "example" } })
    )
      .post("/api/debrief")
      .send({ name: "Test" })
    expect(res.status).toBe(200)
  })
  it("returns 400 when synthesis is true but no API key configured", async () => {
    const res = await request(createApp())
      .post("/api/debrief")
      .send({ name: "Test", synthesis: true })
    expect(res.status).toBe(400)
    expect(res.body.error).toContain("ANTHROPIC_API_KEY")
  })
})
