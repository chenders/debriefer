import { selectAIProvider, type AIProvider, type AIProviderConfig } from "@debriefer/ai"

/** Stable, non-sensitive codes; never derived from raw exception messages. */
export interface AICapabilities {
  provider: AIProvider
  synthesisAvailable: boolean
  /** False even for legacy Anthropic: no newly verified routed-spending guarantee. */
  finiteBudgetRoutedSynthesisAvailable: false
  configurationErrors: string[]
  missingBounds: string[]
}

function validBaseUrl(value: string): boolean {
  try {
    const url = new URL(value)
    return (
      ["http:", "https:"].includes(url.protocol) &&
      !url.username &&
      !url.password &&
      !value.includes("?") &&
      !value.includes("#")
    )
  } catch {
    return false
  }
}

function validKey(value: string, bearer = false): boolean {
  if ([...value].some((char) => char.charCodeAt(0) < 32 || char.charCodeAt(0) === 127)) return false
  try {
    new Headers(bearer ? { Authorization: `Bearer ${value}` } : { "X-Api-Key": value })
    return true
  } catch {
    return false
  }
}

/** Pure assessment: no clients constructed, credentials returned or inference sent. */
export function assessAICapabilities(config: AIProviderConfig): AICapabilities {
  const selectedProvider = selectAIProvider(config)
  const invalidProvider = !["lan", "openrouter", "anthropic", "off"].includes(
    config.provider !== undefined ? config.provider : selectedProvider
  )
  const provider: AIProvider = invalidProvider ? "off" : selectedProvider
  const configurationErrors: string[] = invalidProvider ? ["ai_provider_invalid"] : []
  const missingBounds: string[] = []
  if (provider === "lan") {
    if (!config.lanBaseUrl) configurationErrors.push("lan_base_url_missing")
    else if (!validBaseUrl(config.lanBaseUrl)) configurationErrors.push("lan_base_url_invalid")
    if (!config.lanApiKey?.trim()) configurationErrors.push("lan_key_missing")
    else if (!validKey(config.lanApiKey, true)) configurationErrors.push("lan_key_invalid")
    if (config.lanModel !== undefined && !config.lanModel.trim())
      configurationErrors.push("lan_model_missing")
    missingBounds.push("lan_charge_capability_contract_missing", "shared_dive_reservation_missing")
  } else if (provider === "openrouter") {
    if (!config.openrouterApiKey?.trim()) configurationErrors.push("openrouter_key_missing")
    else if (!validKey(config.openrouterApiKey, true))
      configurationErrors.push("openrouter_key_invalid")
    if (config.openrouterModel !== undefined && !config.openrouterModel.trim())
      configurationErrors.push("openrouter_model_missing")
    missingBounds.push(
      "openrouter_account_endpoint_pool_unverified",
      "openrouter_ancillary_price_ceiling_unverified",
      "shared_dive_reservation_missing"
    )
  } else if (provider === "anthropic") {
    if (!config.anthropicApiKey?.trim()) configurationErrors.push("anthropic_key_missing")
    else if (!validKey(config.anthropicApiKey)) configurationErrors.push("anthropic_key_invalid")
  }
  if (config.fallback !== undefined && config.fallback !== "openrouter")
    configurationErrors.push("ai_fallback_invalid")
  if (provider === "lan" && config.fallback === "openrouter") {
    if (!config.openrouterApiKey?.trim())
      configurationErrors.push("openrouter_fallback_key_missing")
    else if (!validKey(config.openrouterApiKey, true))
      configurationErrors.push("openrouter_fallback_key_invalid")
    if (config.openrouterModel !== undefined && !config.openrouterModel.trim())
      configurationErrors.push("openrouter_fallback_model_missing")
    missingBounds.push(
      "openrouter_account_endpoint_pool_unverified",
      "openrouter_ancillary_price_ceiling_unverified"
    )
  }
  return {
    provider,
    synthesisAvailable: provider === "anthropic" && configurationErrors.length === 0,
    finiteBudgetRoutedSynthesisAvailable: false,
    configurationErrors,
    missingBounds,
  }
}

export function synthesisUnavailableMessage(capabilities: AICapabilities): string {
  if (capabilities.configurationErrors.length)
    return "Synthesis unavailable: invalid AI configuration"
  if (capabilities.provider === "off")
    return "Synthesis requires an explicitly configured provider; legacy Anthropic requires ANTHROPIC_API_KEY"
  if (capabilities.provider === "lan")
    return "LAN synthesis unavailable: documented charge/capability contract and shared dive reservation missing; refusing unbounded AI spend"
  return "OpenRouter synthesis unavailable: account-complete endpoint pool, live ancillary-price ceiling and shared dive reservation unverified; refusing unbounded AI spend"
}
