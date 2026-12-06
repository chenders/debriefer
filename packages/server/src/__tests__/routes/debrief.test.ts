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
import * as sourceRegistry from "../../source-registry.js"
import { ResearchOrchestrator, NoopSynthesizer } from "@debriefer/core"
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
