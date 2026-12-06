/**
 * Server configuration — reads environment variables with sensible defaults.
 *
 * All env-var parsing is centralised here so the rest of the server
 * can depend on a typed config object rather than raw `process.env` lookups.
 */

import { loadAIProviderConfig, defaultAIModel, selectAIProvider } from "@debriefer/ai"
import type { AIProviderConfig } from "@debriefer/ai"

export interface ServerConfig {
  port: number
  apiKeys: string[]
  authEnabled: boolean
  defaultBudget: number
  defaultModel: string
  anthropicApiKey: string | undefined
  corsOrigin: string | undefined
  /** Shared synthesis/callback routing policy. Optional for legacy programmatic configs. */
  ai?: AIProviderConfig
}

/**
 * Reads environment variables and returns a validated ServerConfig.
 *
 * - PORT: integer, default 8090
 * - DEBRIEFER_API_KEYS: bearer tokens separated by commas, default []
 * - DEFAULT_BUDGET: float, default 1.0
 * - DEFAULT_MODEL: string, default "claude-sonnet-4-20250514"
 * - ANTHROPIC_API_KEY: string or undefined
 * - CORS_ORIGIN: allowed origin for CORS, default permissive (*)
 */
export function loadConfig(): ServerConfig {
  const port = safeParsePort(process.env.PORT, 8090)
  const apiKeys = (process.env.DEBRIEFER_API_KEYS ?? "")
    .split(",")
    .map((k) => k.trim())
    .filter((k) => k.length > 0)
  const defaultBudget = safeParseFloat(process.env.DEFAULT_BUDGET, 1.0)
  const ai = loadAIProviderConfig()
  const provider = selectAIProvider(ai)
  const defaultModel =
    process.env.DEFAULT_MODEL ||
    (provider === "anthropic" || provider === "off"
      ? "claude-sonnet-4-20250514"
      : defaultAIModel(ai))
  const anthropicApiKey = process.env.ANTHROPIC_API_KEY || undefined
  const corsOrigin = process.env.CORS_ORIGIN || undefined

  return {
    port,
    apiKeys,
    authEnabled: apiKeys.length > 0,
    defaultBudget,
    defaultModel,
    anthropicApiKey,
    corsOrigin,
    ai,
  }
}

/** parseInt with NaN fallback. Values outside 1–65535 fall back to the default. */
function safeParsePort(value: string | undefined, fallback: number): number {
  if (value === undefined) return fallback
  const parsed = parseInt(value, 10)
  return Number.isNaN(parsed) || parsed < 1 || parsed > 65535 ? fallback : parsed
}

/** parseFloat with NaN fallback. Values ≤ 0 fall back to the default. */
function safeParseFloat(value: string | undefined, fallback: number): number {
  if (value === undefined) return fallback
  const parsed = parseFloat(value)
  return Number.isNaN(parsed) || parsed <= 0 ? fallback : parsed
}
