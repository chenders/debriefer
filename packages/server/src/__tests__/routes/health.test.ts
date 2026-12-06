/**
 * Tests for the health route.
 *
 * Verifies that GET /health returns 200 with status, version (string),
 * and uptime (number).
 */

import { describe, it, expect } from "vitest"
import express from "express"
import request from "supertest"
import { healthRouter, createHealthRouter } from "../../routes/health.js"
import { createAuthMiddleware } from "../../middleware/auth.js"

function createApp(): express.Express {
  const app = express()
  app.use("/api", healthRouter)
  return app
}

// ============================================================================
// GET /api/health
// ============================================================================

describe("GET /api/health", () => {
  it("keeps plain response fields exactly unchanged", async () => {
    const res = await request(createApp()).get("/api/health")
    expect(Object.keys(res.body).sort()).toEqual(["status", "uptime", "version"])
  })

  it("optionally reports configured provider and safe capability codes", async () => {
    const app = express()
    app.use(
      "/api",
      createHealthRouter({
        provider: "lan",
        lanBaseUrl: "http://example.com/v1",
        lanApiKey: "example-private",
      })
    )
    const res = await request(app).get("/api/health?capabilities=1")
    expect(res.status).toBe(200)
    expect(res.body.ai).toEqual({
      provider: "lan",
      synthesisAvailable: false,
      finiteBudgetRoutedSynthesisAvailable: false,
      configurationErrors: [],
      missingBounds: ["lan_charge_capability_contract_missing", "shared_dive_reservation_missing"],
    })
    expect(res.text).not.toContain("example-private")
    expect(res.text).not.toContain("http://example.com")
  })

  it("capability query remains protected by existing auth middleware", async () => {
    const app = express()
    app.use(createAuthMiddleware(["example-token"]))
    app.use("/api", createHealthRouter({ provider: "off" }))
    expect((await request(app).get("/api/health?capabilities=1")).status).toBe(401)
    const res = await request(app)
      .get("/api/health?capabilities=1")
      .set("Authorization", "Bearer example-token")
    expect(res.status).toBe(200)
    expect(res.body.ai.provider).toBe("off")
  })

  it("returns 200 with status ok", async () => {
    const res = await request(createApp()).get("/api/health")
    expect(res.status).toBe(200)
    expect(res.body.status).toBe("ok")
  })

  it("includes version as a string", async () => {
    const res = await request(createApp()).get("/api/health")
    expect(typeof res.body.version).toBe("string")
    expect(res.body.version.length).toBeGreaterThan(0)
  })

  it("includes uptime as a number", async () => {
    const res = await request(createApp()).get("/api/health")
    expect(typeof res.body.uptime).toBe("number")
    expect(res.body.uptime).toBeGreaterThanOrEqual(0)
  })
})
