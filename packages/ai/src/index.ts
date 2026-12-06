/**
 * @debriefer/ai — AI-first defaults for the debriefer research engine.
 *
 * Provides `createAIDefaults()` which returns pre-built AI callbacks for
 * section filtering, confidence scoring, link selection, and person validation.
 * Also houses `ClaudeSynthesizer` (moved from @debriefer/core) making the
 * core package fully zero-AI.
 *
 * @packageDocumentation
 */

import type { ResearchSubject, TelemetryProvider } from "@debriefer/core"
import type { AsyncSectionFilter, WebSearchResult, WikipediaSection } from "@debriefer/sources"
import type { AIClient } from "./ai-client.js"
import { recordAIEvent } from "./telemetry.js"
import { createAIClient, loadAIProviderConfig } from "./provider.js"
import type { AIProviderConfig } from "./provider.js"
import { createAISectionFilter } from "./section-filter.js"
import { createAIConfidenceScorer } from "./confidence.js"
import { createAILinkSelector } from "./link-selector.js"
import { createAIPersonValidator } from "./person-validator.js"

// Re-export synthesizer (moved from core)
export { ClaudeSynthesizer } from "./synthesizer.js"
export type { ClaudeSynthesizerOptions } from "./synthesizer.js"

// Re-export AI client types
export type { AIClient, AICompletionRequest, AICompletionResponse } from "./ai-client.js"
export { HaikuClient } from "./ai-client.js"
export { OpenAICompatibleClient } from "./openai-client.js"
export type { OpenAIClientOptions } from "./openai-client.js"
export {
  createAIClient,
  loadAIProviderConfig,
  selectAIProvider,
  defaultAIModel,
} from "./provider.js"
export type { AIProvider, AIProviderConfig } from "./provider.js"
export { ClientSynthesizer } from "./client-synthesizer.js"
export type { ClientSynthesizerOptions } from "./client-synthesizer.js"

// ============================================================================
// createAIDefaults
// ============================================================================

/**
 * Options for creating AI-powered defaults.
 */
export interface AIDefaultsOptions {
  /** Legacy Anthropic opt-in when providerConfig is absent; otherwise provider policy wins. */
  apiKey?: string
  /** Per-call model override; otherwise the selected provider client's default is used. */
  model?: string
  /** Research goal injected into AI prompts for better relevance. */
  researchGoal?: string
  /** Telemetry provider for logging AI call failures. */
  telemetry?: TelemetryProvider
  /**
   * Whether to fall back to heuristic behavior when AI calls fail.
   * Default: true. When false, failures propagate as empty/zero results.
   */
  fallbackToHeuristics?: boolean
  /** Custom AI client for non-Anthropic providers. */
  client?: AIClient
  /** Provider policy; defaults to environment configuration. */
  providerConfig?: AIProviderConfig
}

/**
 * Pre-built AI callbacks returned by `createAIDefaults()`.
 */
export interface AIDefaults {
  /** AI section filter for Wikipedia sources. */
  sectionFilter: AsyncSectionFilter
  /** AI confidence scorer for any source. */
  confidenceScorer: (text: string, subject: ResearchSubject) => Promise<number>
  /** AI link ranker for web search sources. */
  linkSelector: (results: WebSearchResult[], subject: ResearchSubject) => Promise<WebSearchResult[]>
  /** AI person validator for Wikipedia sources. */
  personValidator: (articleText: string, subject: ResearchSubject) => Promise<boolean>
  /** Whether provider selection produced a client, or a custom client was supplied. */
  readonly isAvailable: boolean
}

/**
 * Create AI-powered defaults for debriefer source callbacks.
 *
 * Returns provider-selected callbacks for section filtering, confidence scoring,
 * link selection, and person validation. A custom client bypasses ambient policy;
 * an explicit legacy apiKey opts into Anthropic when providerConfig is absent.
 * When provider selection is off and no custom client is supplied, records
 * ai.unavailable and returns heuristic callbacks.
 *
 * @example
 * ```typescript
 * const ai = createAIDefaults({ researchGoal: "Find biographical information" })
 *
 * const sources = [
 *   wikipedia({
 *     asyncSectionFilter: ai.sectionFilter,
 *     validatePerson: ai.personValidator,
 *   }),
 *   googleSearch({
 *     linkSelector: ai.linkSelector,
 *     confidenceScorer: ai.confidenceScorer,
 *   }),
 * ]
 * ```
 */
export function createAIDefaults(options: AIDefaultsOptions = {}): AIDefaults {
  const { researchGoal, telemetry, fallbackToHeuristics = true } = options
  // A custom client bypasses environment policy entirely. Partial policy remains an
  // error when constructing a client, never permission to silently switch providers.
  const client =
    options.client ??
    createAIClient(
      options.apiKey && !options.providerConfig
        ? { provider: "anthropic" as const, anthropicApiKey: options.apiKey }
        : (options.providerConfig ?? loadAIProviderConfig()),
      telemetry
    )
  // If unavailable, log via telemetry and return passthrough callbacks
  if (!client) {
    recordAIEvent(telemetry, "ai.unavailable", {
      reason: "No AI provider configured. AI features disabled — using heuristic fallbacks.",
    })
    return {
      sectionFilter: async (sections: WikipediaSection[]) => sections,
      confidenceScorer: async () => 0.5,
      linkSelector: async (results: WebSearchResult[]) => results,
      personValidator: async () => true,
      get isAvailable() {
        return false
      },
    }
  }

  const callbackClient: AIClient = options.model
    ? { complete: (request) => client.complete({ ...request, model: options.model }) }
    : client
  const commonOptions = { client: callbackClient, researchGoal, telemetry, fallbackToHeuristics }

  return {
    sectionFilter: createAISectionFilter(commonOptions),
    confidenceScorer: createAIConfidenceScorer(commonOptions),
    linkSelector: createAILinkSelector(commonOptions),
    personValidator: createAIPersonValidator(commonOptions),
    get isAvailable() {
      return true
    },
  }
}
