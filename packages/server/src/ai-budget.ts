import type { AIClient, AIProviderConfig } from "@debriefer/ai"
import { assessAICapabilities, synthesisUnavailableMessage } from "./ai-capabilities.js"

/**
 * Fail closed: local configuration does not establish a credible bound for
 * arbitrary routed models' tokenizer framing, reasoning tokens or billing.
 * OpenRouter documents max_price, but that alone does not bound a whole dive.
 * Never substitute a paid fallback when a configured primary lacks this bound.
 */
export function createBudgetedAIClient(config: AIProviderConfig): AIClient {
  throw new Error(synthesisUnavailableMessage(assessAICapabilities(config)))
}
