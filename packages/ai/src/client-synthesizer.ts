import { stripMarkdownCodeFences } from "@debriefer/core"
import type {
  ResearchSubject,
  ScoredFinding,
  SynthesisOptions,
  SynthesisResult,
  Synthesizer,
  TelemetryProvider,
} from "@debriefer/core"
import type { AIClient } from "./ai-client.js"
import type { ClaudeSynthesizerOptions } from "./synthesizer.js"

export interface ClientSynthesizerOptions<TSubject extends ResearchSubject, TOutput> {
  client: AIClient
  promptBuilder: ClaudeSynthesizerOptions<TSubject, TOutput>["promptBuilder"]
  responseParser: (raw: unknown) => TOutput
  defaultModel: string
  telemetry?: TelemetryProvider
}

/** Provider-neutral synthesis; unknown costs are unaccounted, not asserted free. */
export class ClientSynthesizer<TSubject extends ResearchSubject, TOutput> implements Synthesizer<
  TSubject,
  TOutput
> {
  constructor(private readonly options: ClientSynthesizerOptions<TSubject, TOutput>) {}

  async synthesize(
    subject: TSubject,
    findings: ScoredFinding[],
    options: SynthesisOptions = {}
  ): Promise<SynthesisResult<TOutput>> {
    const sorted = [...findings].sort((a, b) => b.reliabilityScore - a.reliabilityScore)
    const prompt = this.options.promptBuilder(subject, sorted)
    const response = await this.options.client.complete({
      ...prompt,
      model: options.model ?? this.options.defaultModel,
      maxTokens: options.maxTokens ?? 4096,
    })
    const data = this.options.responseParser(
      JSON.parse(stripMarkdownCodeFences(response.text)) as unknown
    )
    if (response.costUsd === undefined) {
      this.options.telemetry?.recordEvent("ai.cost_unknown", {
        provider: response.provider ?? "unknown",
        model: response.model ?? this.options.defaultModel,
      })
    }
    return {
      data,
      // Existing numeric contract cannot express unknown. Zero means unaccounted here;
      // ai.cost_unknown telemetry distinguishes it from a known zero-cost call.
      costUsd: response.costUsd ?? 0,
      inputTokens: response.usage.inputTokens,
      outputTokens: response.usage.outputTokens,
      model: response.model ?? options.model ?? this.options.defaultModel,
    }
  }
}
