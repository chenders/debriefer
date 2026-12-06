/**
 * Health check route — returns server status, version, and uptime.
 *
 * Used by load balancers, monitoring systems, and Docker health checks
 * to verify the server is running and responsive.
 */

import { Router } from "express"
import { createRequire } from "node:module"

import { assessAICapabilities } from "../ai-capabilities.js"
import type { AIProviderConfig } from "@debriefer/ai"

const require = createRequire(import.meta.url)
const { version } = require("../../package.json") as { version: string }

export function createHealthRouter(aiConfig: AIProviderConfig = {}): Router {
  const router = Router()
  router.get("/health", (req, res) => {
    const health = { status: "ok", version, uptime: Math.floor(process.uptime()) }
    if (req.query.capabilities === "1") {
      res.json({ ...health, ai: assessAICapabilities(aiConfig) })
      return
    }
    res.json(health)
  })
  return router
}

export const healthRouter = createHealthRouter()
