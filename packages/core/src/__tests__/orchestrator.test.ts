import { describe, it, expect, vi } from "vitest"
import { ResearchOrchestrator } from "../orchestrator.js"
import type { BaseResearchSource } from "../base-source.js"
import { ReliabilityTier } from "../reliability.js"
import type {
  ResearchSubject,
  RawFinding,
  SynthesisResult,
  Synthesizer,
  SourcePhaseGroup,
  LifecycleHooks,
} from "../types.js"

// ============================================================================
// Test Fixtures
// ============================================================================

const makeSubject = (overrides: Partial<ResearchSubject> = {}): ResearchSubject => ({
  id: 1,
  name: "Test Subject",
  ...overrides,
})

function makeFinding(overrides: Partial<RawFinding> = {}): RawFinding {
  return {
    text: "Some relevant text about the subject.",
    url: "https://example.com/article",
    confidence: 0.8,
    costUsd: 0.001,
    ...overrides,
  }
}

// ============================================================================
// Mock Source Factory
// ============================================================================

/**
 * Create a mock source that implements the MinimalSource interface
 * and the injection methods that the orchestrator calls.
 */
function createMockSource(
  overrides: {
    name?: string
    type?: string
    reliabilityTier?: ReliabilityTier
    reliabilityScore?: number
    domain?: string
    isFree?: boolean
    estimatedCostPerQuery?: number
    isAvailable?: boolean
    finding?: RawFinding | null
    lookupDelay?: number
    shouldThrow?: boolean
    onLookup?: () => void
  } = {}
): BaseResearchSource<ResearchSubject> {
  const tier = overrides.reliabilityTier ?? ReliabilityTier.TIER_1_NEWS
  const finding = overrides.finding !== undefined ? overrides.finding : makeFinding()

  const source = {
    name: overrides.name ?? "MockSource",
    type: overrides.type ?? "mock_source",
    reliabilityTier: tier,
    reliabilityScore: overrides.reliabilityScore ?? 0.95,
    domain: overrides.domain ?? "mock.example.com",
    isFree: overrides.isFree ?? true,
    estimatedCostPerQuery: overrides.estimatedCostPerQuery ?? 0,
    isAvailable: vi.fn().mockReturnValue(overrides.isAvailable ?? true),
    lookup: vi.fn().mockImplementation(async () => {
      overrides.onLookup?.()
      if (overrides.shouldThrow) {
        throw new Error(`Source ${overrides.name ?? "MockSource"} failed`)
      }
      if (overrides.lookupDelay) {
        await new Promise((r) => setTimeout(r, overrides.lookupDelay))
      }
      return finding
    }),
    setRateLimiter: vi.fn(),
    setCache: vi.fn(),
    setTelemetry: vi.fn(),
    buildQuery: vi.fn().mockReturnValue("test query"),
  }

  return source as unknown as BaseResearchSource<ResearchSubject>
}

// ============================================================================
// Mock Synthesizer
// ============================================================================

function createMockSynthesizer(): Synthesizer<ResearchSubject, { result: string }> & {
  synthesize: ReturnType<typeof vi.fn>
} {
  return {
    synthesize: vi.fn().mockResolvedValue({
      data: { result: "synthesized" },
      costUsd: 0.01,
      inputTokens: 100,
      outputTokens: 50,
      model: "test-model",
    } satisfies SynthesisResult<{ result: string }>),
  }
}

// ============================================================================
// Helper: create phase groups
// ============================================================================

function makePhase(
  phase: number,
  sources: BaseResearchSource<ResearchSubject>[],
  name?: string
): SourcePhaseGroup<ResearchSubject> {
  return { phase, sources, name }
}

// ============================================================================
// Tests
// ============================================================================

describe("ResearchOrchestrator", () => {
  describe("debrief", () => {
    // Test 1: Executes phases sequentially
    it("executes phases sequentially — phase 0 before phase 1", async () => {
      const callOrder: string[] = []

      const sourceA = createMockSource({
        name: "PhaseZeroSource",
        type: "phase_zero",
        onLookup: () => callOrder.push("phase0"),
      })
      const sourceB = createMockSource({
        name: "PhaseOneSource",
        type: "phase_one",
        onLookup: () => callOrder.push("phase1"),
        // Use a different tier so early stop doesn't trigger
        reliabilityTier: ReliabilityTier.UNRELIABLE_UGC,
        reliabilityScore: 0.35,
      })

      const synthesizer = createMockSynthesizer()
      const orchestrator = new ResearchOrchestrator(
        [makePhase(0, [sourceA]), makePhase(1, [sourceB])],
        synthesizer,
        { earlyStopThreshold: 10 }
      )

      await orchestrator.debrief(makeSubject())

      expect(callOrder).toEqual(["phase0", "phase1"])
    })

    // Test 2: Sources within a phase run concurrently
    it("sources within a phase run concurrently", async () => {
      let inFlight = 0
      let peakInFlight = 0

      const makeParallelSource = (name: string) => {
        const source = createMockSource({ name, type: name })
        ;(source.lookup as ReturnType<typeof vi.fn>).mockImplementation(async () => {
          inFlight++
          peakInFlight = Math.max(peakInFlight, inFlight)
          await new Promise((r) => setTimeout(r, 50))
          inFlight--
          return makeFinding()
        })
        return source
      }

      const s1 = makeParallelSource("src1")
      const s2 = makeParallelSource("src2")
      const s3 = makeParallelSource("src3")

      const synthesizer = createMockSynthesizer()
      const orchestrator = new ResearchOrchestrator([makePhase(0, [s1, s2, s3])], synthesizer, {
        earlyStopThreshold: 10,
      })

      await orchestrator.debrief(makeSubject())

      // All 3 should have been in flight simultaneously
      expect(peakInFlight).toBe(3)
    })

    // Test 3: Accumulates findings from all sources across phases
    it("accumulates findings from all sources across phases", async () => {
      const source1 = createMockSource({
        name: "S1",
        type: "s1",
        finding: makeFinding({ text: "finding 1" }),
        reliabilityTier: ReliabilityTier.UNRELIABLE_UGC,
        reliabilityScore: 0.35,
      })
      const source2 = createMockSource({
        name: "S2",
        type: "s2",
        finding: makeFinding({ text: "finding 2" }),
        reliabilityTier: ReliabilityTier.UNRELIABLE_FAST,
        reliabilityScore: 0.5,
      })
      const source3 = createMockSource({
        name: "S3",
        type: "s3",
        finding: makeFinding({ text: "finding 3" }),
        reliabilityTier: ReliabilityTier.AI_MODEL,
        reliabilityScore: 0.55,
      })

      const synthesizer = createMockSynthesizer()
      const orchestrator = new ResearchOrchestrator(
        [makePhase(0, [source1]), makePhase(1, [source2, source3])],
        synthesizer,
        { earlyStopThreshold: 10 }
      )

      const result = await orchestrator.debrief(makeSubject())

      expect(result.findings).toHaveLength(3)
      expect(result.findings.map((f) => f.text)).toEqual(["finding 1", "finding 2", "finding 3"])
    })

    // Test 4: Passes all findings to synthesizer
    it("passes all findings to synthesizer", async () => {
      const source1 = createMockSource({
        name: "S1",
        type: "s1",
        reliabilityTier: ReliabilityTier.UNRELIABLE_UGC,
        reliabilityScore: 0.35,
      })
      const source2 = createMockSource({
        name: "S2",
        type: "s2",
        reliabilityTier: ReliabilityTier.UNRELIABLE_FAST,
        reliabilityScore: 0.5,
      })

      const synthesizer = createMockSynthesizer()
      const orchestrator = new ResearchOrchestrator(
        [makePhase(0, [source1, source2])],
        synthesizer,
        { earlyStopThreshold: 10 }
      )

      const subject = makeSubject()
      await orchestrator.debrief(subject)

      expect(synthesizer.synthesize).toHaveBeenCalledTimes(1)
      const [passedSubject, passedFindings] = synthesizer.synthesize.mock.calls[0]!
      expect(passedSubject).toBe(subject)
      expect(passedFindings).toHaveLength(2)
      expect(passedFindings[0]).toHaveProperty("sourceType", "s1")
      expect(passedFindings[1]).toHaveProperty("sourceType", "s2")
    })

    // Test 5: Returns DebriefResult with correct fields
    it("returns DebriefResult with correct fields", async () => {
      const source = createMockSource({
        finding: makeFinding({ costUsd: 0.005 }),
      })
      const synthesizer = createMockSynthesizer()
      const orchestrator = new ResearchOrchestrator([makePhase(0, [source])], synthesizer)

      const subject = makeSubject({ id: 42, name: "John Wayne" })
      const result = await orchestrator.debrief(subject)

      expect(result.subject).toBe(subject)
      expect(result.data).toEqual({ result: "synthesized" })
      expect(result.findings).toHaveLength(1)
      expect(result.synthesisResult).toBeDefined()
      expect(result.synthesisResult!.model).toBe("test-model")
      // totalCostUsd = source cost (0.005) + synthesis cost (0.01)
      expect(result.totalCostUsd).toBeCloseTo(0.015, 5)
      expect(result.sourcesAttempted).toBe(1)
      expect(result.sourcesSucceeded).toBe(1)
      expect(result.durationMs).toBeGreaterThanOrEqual(0)
    })

    // Test 6: Early stops when high-quality family threshold is met
    it("early stops when earlyStopThreshold is met", async () => {
      // Create 3 sources in phase 0 with different reliability tiers
      // that all exceed both confidence and reliability thresholds
      const source1 = createMockSource({
        name: "S1",
        type: "s1",
        reliabilityTier: ReliabilityTier.TIER_1_NEWS,
        reliabilityScore: 0.95,
        finding: makeFinding({ confidence: 0.9 }),
      })
      const source2 = createMockSource({
        name: "S2",
        type: "s2",
        reliabilityTier: ReliabilityTier.TRADE_PRESS,
        reliabilityScore: 0.9,
        finding: makeFinding({ confidence: 0.8 }),
      })
      const source3 = createMockSource({
        name: "S3",
        type: "s3",
        reliabilityTier: ReliabilityTier.ARCHIVAL,
        reliabilityScore: 0.9,
        finding: makeFinding({ confidence: 0.7 }),
      })

      // Phase 1 source should never be called
      const phase1Source = createMockSource({
        name: "NeverCalled",
        type: "never_called",
      })

      const synthesizer = createMockSynthesizer()
      const orchestrator = new ResearchOrchestrator(
        [makePhase(0, [source1, source2, source3]), makePhase(1, [phase1Source])],
        synthesizer,
        { earlyStopThreshold: 3, confidenceThreshold: 0.6, reliabilityThreshold: 0.6 }
      )

      const result = await orchestrator.debrief(makeSubject())

      // Phase 1 source should not have been called
      expect(phase1Source.lookup).not.toHaveBeenCalled()
      expect(result.stoppedAtPhase).toBe(0)
      expect(result.findings).toHaveLength(3)
    })

    // Test 7: Continues when threshold NOT met
    it("continues to next phase when threshold is NOT met", async () => {
      // Only 1 high-quality source in phase 0 (threshold is 3)
      const source1 = createMockSource({
        name: "S1",
        type: "s1",
        reliabilityTier: ReliabilityTier.TIER_1_NEWS,
        reliabilityScore: 0.95,
        finding: makeFinding({ confidence: 0.9 }),
      })

      const phase1Source = createMockSource({
        name: "P1Source",
        type: "p1_source",
        reliabilityTier: ReliabilityTier.UNRELIABLE_UGC,
        reliabilityScore: 0.35,
        finding: makeFinding({ confidence: 0.3 }),
      })

      const synthesizer = createMockSynthesizer()
      const orchestrator = new ResearchOrchestrator(
        [makePhase(0, [source1]), makePhase(1, [phase1Source])],
        synthesizer,
        { earlyStopThreshold: 3 }
      )

      const result = await orchestrator.debrief(makeSubject())

      // Phase 1 source SHOULD have been called
      expect(phase1Source.lookup).toHaveBeenCalled()
      expect(result.stoppedAtPhase).toBeUndefined()
      expect(result.findings).toHaveLength(2)
    })

    // Test 8: Respects per-subject cost limit
    it("respects per-subject cost limit", async () => {
      const expensiveSource = createMockSource({
        name: "Expensive",
        type: "expensive",
        finding: makeFinding({ costUsd: 0.5 }),
        reliabilityTier: ReliabilityTier.UNRELIABLE_UGC,
        reliabilityScore: 0.35,
      })

      const phase1Source = createMockSource({
        name: "CheapSource",
        type: "cheap",
      })

      const synthesizer = createMockSynthesizer()
      const orchestrator = new ResearchOrchestrator(
        [makePhase(0, [expensiveSource]), makePhase(1, [phase1Source])],
        synthesizer,
        {
          earlyStopThreshold: 10,
          costLimits: { maxCostPerSubject: 0.25 },
        }
      )

      const result = await orchestrator.debrief(makeSubject())

      // Phase 1 should not have been called — cost limit hit after phase 0
      expect(phase1Source.lookup).not.toHaveBeenCalled()
      expect(result.stoppedAtPhase).toBe(0)
    })

    // Test 9: Handles source errors gracefully
    it("handles source errors gracefully — other sources still run", async () => {
      const failingSource = createMockSource({
        name: "Failing",
        type: "failing",
        shouldThrow: true,
      })
      const workingSource = createMockSource({
        name: "Working",
        type: "working",
        finding: makeFinding({ text: "good data" }),
      })

      const synthesizer = createMockSynthesizer()
      const orchestrator = new ResearchOrchestrator(
        [makePhase(0, [failingSource, workingSource])],
        synthesizer,
        { earlyStopThreshold: 10 }
      )

      const result = await orchestrator.debrief(makeSubject())

      // The working source's finding should be collected
      expect(result.findings).toHaveLength(1)
      expect(result.findings[0]!.text).toBe("good data")
      expect(result.sourcesAttempted).toBe(2)
      expect(result.sourcesSucceeded).toBe(1)
    })

    // Test 10: Returns null data when no findings
    it("returns null data when no findings — synthesis not called", async () => {
      const emptySource = createMockSource({
        name: "Empty",
        type: "empty",
        finding: null,
      })

      const synthesizer = createMockSynthesizer()
      const orchestrator = new ResearchOrchestrator([makePhase(0, [emptySource])], synthesizer)

      const result = await orchestrator.debrief(makeSubject())

      expect(result.data).toBeNull()
      expect(result.findings).toHaveLength(0)
      expect(result.synthesisResult).toBeUndefined()
      expect(synthesizer.synthesize).not.toHaveBeenCalled()
    })

    // Test 11: debrief fires lifecycle hooks at correct points
    it("debrief fires lifecycle hooks at correct points", async () => {
      const source1 = createMockSource({
        name: "S1",
        type: "s1",
        reliabilityTier: ReliabilityTier.TIER_1_NEWS,
        reliabilityScore: 0.95,
        finding: makeFinding({ confidence: 0.9, costUsd: 0.002 }),
      })
      const source2 = createMockSource({
        name: "S2",
        type: "s2",
        reliabilityTier: ReliabilityTier.TRADE_PRESS,
        reliabilityScore: 0.9,
        finding: makeFinding({ confidence: 0.8, costUsd: 0.003 }),
      })

      const synthesizer = createMockSynthesizer()
      const orchestrator = new ResearchOrchestrator(
        [makePhase(0, [source1]), makePhase(1, [source2])],
        synthesizer,
        { earlyStopThreshold: 10 }
      )

      const hooks: LifecycleHooks<ResearchSubject, { result: string }> = {
        onSourceAttempt: vi.fn(),
        onSourceComplete: vi.fn(),
        onPhaseComplete: vi.fn(),
        onEarlyStop: vi.fn(),
        onSynthesisStart: vi.fn(),
        onSynthesisComplete: vi.fn(),
        onCostLimitReached: vi.fn(),
      }

      const subject = makeSubject({ id: 1, name: "Hook Test" })
      await orchestrator.debrief(subject, { hooks })

      // onSourceAttempt: once per source (2 sources across 2 phases)
      expect(hooks.onSourceAttempt).toHaveBeenCalledTimes(2)
      expect(hooks.onSourceAttempt).toHaveBeenCalledWith(subject, "S1", 0)
      expect(hooks.onSourceAttempt).toHaveBeenCalledWith(subject, "S2", 1)

      // onSourceComplete: once per source
      expect(hooks.onSourceComplete).toHaveBeenCalledTimes(2)
      expect(hooks.onSourceComplete).toHaveBeenCalledWith(
        subject,
        "S1",
        expect.objectContaining({ confidence: 0.9 }),
        0.002
      )
      expect(hooks.onSourceComplete).toHaveBeenCalledWith(
        subject,
        "S2",
        expect.objectContaining({ confidence: 0.8 }),
        0.003
      )

      // onPhaseComplete: once per phase
      expect(hooks.onPhaseComplete).toHaveBeenCalledTimes(2)
      expect(hooks.onPhaseComplete).toHaveBeenCalledWith(
        subject,
        0,
        expect.arrayContaining([expect.objectContaining({ sourceType: "s1" })])
      )
      expect(hooks.onPhaseComplete).toHaveBeenCalledWith(
        subject,
        1,
        expect.arrayContaining([expect.objectContaining({ sourceType: "s2" })])
      )

      // onSynthesisStart: once with total finding count
      expect(hooks.onSynthesisStart).toHaveBeenCalledTimes(1)
      expect(hooks.onSynthesisStart).toHaveBeenCalledWith(subject, 2)

      // onSynthesisComplete: once with synthesis result
      expect(hooks.onSynthesisComplete).toHaveBeenCalledTimes(1)
      expect(hooks.onSynthesisComplete).toHaveBeenCalledWith(
        subject,
        expect.objectContaining({ data: { result: "synthesized" }, model: "test-model" })
      )

      // No early stop or cost limit should have fired
      expect(hooks.onEarlyStop).not.toHaveBeenCalled()
      expect(hooks.onCostLimitReached).not.toHaveBeenCalled()
    })

    // Test 11b: debrief fires onEarlyStop hook when early stopping triggers
    it("debrief fires onEarlyStop hook when early stopping triggers", async () => {
      const source1 = createMockSource({
        name: "S1",
        type: "s1",
        reliabilityTier: ReliabilityTier.TIER_1_NEWS,
        reliabilityScore: 0.95,
        finding: makeFinding({ confidence: 0.9 }),
      })
      const source2 = createMockSource({
        name: "S2",
        type: "s2",
        reliabilityTier: ReliabilityTier.TRADE_PRESS,
        reliabilityScore: 0.9,
        finding: makeFinding({ confidence: 0.8 }),
      })
      const source3 = createMockSource({
        name: "S3",
        type: "s3",
        reliabilityTier: ReliabilityTier.ARCHIVAL,
        reliabilityScore: 0.9,
        finding: makeFinding({ confidence: 0.7 }),
      })
      const phase1Source = createMockSource({
        name: "NeverCalled",
        type: "never_called",
      })

      const synthesizer = createMockSynthesizer()
      const orchestrator = new ResearchOrchestrator(
        [makePhase(0, [source1, source2, source3]), makePhase(1, [phase1Source])],
        synthesizer,
        { earlyStopThreshold: 3, confidenceThreshold: 0.6, reliabilityThreshold: 0.6 }
      )

      const hooks: LifecycleHooks<ResearchSubject, { result: string }> = {
        onEarlyStop: vi.fn(),
        onCostLimitReached: vi.fn(),
      }

      const subject = makeSubject()
      await orchestrator.debrief(subject, { hooks })

      expect(hooks.onEarlyStop).toHaveBeenCalledTimes(1)
      expect(hooks.onEarlyStop).toHaveBeenCalledWith(subject, 0, expect.stringContaining("3"))
      expect(hooks.onCostLimitReached).not.toHaveBeenCalled()
    })

    // Test 11c: debrief fires onCostLimitReached hook
    it("debrief fires onCostLimitReached hook when cost limit hit", async () => {
      const expensiveSource = createMockSource({
        name: "Expensive",
        type: "expensive",
        finding: makeFinding({ costUsd: 0.5 }),
        reliabilityTier: ReliabilityTier.UNRELIABLE_UGC,
        reliabilityScore: 0.35,
      })
      const phase1Source = createMockSource({
        name: "CheapSource",
        type: "cheap",
      })

      const synthesizer = createMockSynthesizer()
      const orchestrator = new ResearchOrchestrator(
        [makePhase(0, [expensiveSource]), makePhase(1, [phase1Source])],
        synthesizer,
        {
          earlyStopThreshold: 10,
          costLimits: { maxCostPerSubject: 0.25 },
        }
      )

      const hooks: LifecycleHooks<ResearchSubject, { result: string }> = {
        onCostLimitReached: vi.fn(),
        onEarlyStop: vi.fn(),
      }

      const subject = makeSubject()
      await orchestrator.debrief(subject, { hooks })

      expect(hooks.onEarlyStop).toHaveBeenCalledTimes(1)
      expect(hooks.onEarlyStop).toHaveBeenCalledWith(subject, 0, "cost_limit")
      expect(hooks.onCostLimitReached).toHaveBeenCalledTimes(1)
      expect(hooks.onCostLimitReached).toHaveBeenCalledWith(subject, 0.5, 0.25)
    })

    // Test 12: Skips unavailable sources
    it("skips unavailable sources — never calls lookup", async () => {
      const unavailableSource = createMockSource({
        name: "Unavailable",
        type: "unavailable",
        isAvailable: false,
      })
      const availableSource = createMockSource({
        name: "Available",
        type: "available",
        finding: makeFinding({ text: "available data" }),
      })

      const synthesizer = createMockSynthesizer()
      const orchestrator = new ResearchOrchestrator(
        [makePhase(0, [unavailableSource, availableSource])],
        synthesizer,
        { earlyStopThreshold: 10 }
      )

      const result = await orchestrator.debrief(makeSubject())

      expect(unavailableSource.lookup).not.toHaveBeenCalled()
      expect(result.findings).toHaveLength(1)
      expect(result.sourcesAttempted).toBe(1)
    })

    describe("per-subject estimated dispatch bound", () => {
      it.each([false, true])(
        "consumes async budget telemetry rejections (sequential=%s)",
        async (sequential) => {
          const source = createMockSource({
            isFree: false,
            estimatedCostPerQuery: 0.02,
            finding: makeFinding({ costUsd: 0.02 }),
          })
          const recordError = vi.fn(async () => {
            throw new Error("async error sink failed")
          })
          const result = await new ResearchOrchestrator(
            [{ ...makePhase(1, [source]), sequential }],
            createMockSynthesizer(),
            {
              costLimits: { maxCostPerSubject: 0.03 },
              telemetry: {
                recordEvent: vi.fn(async () => {
                  throw new Error("async event sink failed")
                }),
                recordError,
                startSpan: vi.fn(() => ({ setAttributes: vi.fn(), end: vi.fn() })),
              },
            }
          ).debrief(makeSubject())
          await new Promise<void>((resolve) => setTimeout(resolve, 0))
          expect(result.findings[0]!.costUsd).toBe(0.02)
          expect(result.totalCostUsd).toBe(0.03)
          expect(recordError).toHaveBeenCalledWith(
            expect.any(Error),
            expect.objectContaining({ operation: "budget_telemetry" })
          )
        }
      )

      it.each([false, true])(
        "preserves malformed findings and later dispatch with failing diagnostics (sequential=%s)",
        async (sequential) => {
          for (const bounded of [false, true]) {
            for (const asyncSink of [false, true]) {
              const source = createMockSource({
                isFree: false,
                estimatedCostPerQuery: 0.01,
                finding: makeFinding({ costUsd: NaN }),
              })
              const later = createMockSource({
                isFree: false,
                estimatedCostPerQuery: 0.01,
                finding: makeFinding({ costUsd: 0.01 }),
              })
              const recordError = asyncSink
                ? vi.fn(async () => {
                    throw new Error("async diagnostic failed")
                  })
                : vi.fn(() => {
                    throw new Error("diagnostic failed")
                  })
              const result = await new ResearchOrchestrator(
                [{ ...makePhase(1, [source]), sequential }, makePhase(2, [later])],
                createMockSynthesizer(),
                {
                  costLimits: bounded ? { maxCostPerSubject: 0.03 } : undefined,
                  telemetry: {
                    recordEvent: vi.fn(),
                    recordError,
                    startSpan: vi.fn(() => ({ setAttributes: vi.fn(), end: vi.fn() })),
                  },
                }
              ).debrief(makeSubject())
              await new Promise<void>((resolve) => setTimeout(resolve, 0))
              expect(later.lookup).toHaveBeenCalledTimes(1)
              expect(result.findings.map((finding) => finding.costUsd)).toEqual([0, 0.01])
              expect(result.totalCostUsd).toBe(0.02)
              expect(recordError).toHaveBeenCalledWith(
                expect.any(Error),
                expect.objectContaining({ operation: "reported_cost" })
              )
            }
          }
        }
      )

      it.each([false, true])(
        "preserves paid results when budget telemetry fails (sequential=%s)",
        async (sequential) => {
          const source = createMockSource({
            isFree: false,
            estimatedCostPerQuery: 0.02,
            finding: makeFinding({ costUsd: 0.02 }),
          })
          const skipped = createMockSource({ isFree: false, estimatedCostPerQuery: 1 })
          const recordError = vi.fn(() => {
            throw new Error("reporter unavailable")
          })
          const result = await new ResearchOrchestrator(
            [{ ...makePhase(1, [source, skipped]), sequential }],
            createMockSynthesizer(),
            {
              costLimits: { maxCostPerSubject: 0.03 },
              telemetry: {
                recordEvent: vi.fn(() => {
                  throw new Error("event unavailable")
                }),
                recordError,
                startSpan: vi.fn(() => ({ setAttributes: vi.fn(), end: vi.fn() })),
              },
            }
          ).debrief(makeSubject())
          expect(result.findings).toHaveLength(1)
          expect(result.findings[0]!.costUsd).toBe(0.02)
          expect(result.totalCostUsd).toBe(0.03)
          expect(skipped.lookup).not.toHaveBeenCalled()
          expect(recordError).toHaveBeenCalledWith(
            expect.any(Error),
            expect.objectContaining({ operation: "budget_telemetry" })
          )
        }
      )

      it("reports the exact-hit ledger value to the cost-limit hook", async () => {
        const first = createMockSource({
          isFree: false,
          estimatedCostPerQuery: 0.3,
          finding: makeFinding({ costUsd: 0.3 }),
        })
        const second = createMockSource({
          isFree: false,
          estimatedCostPerQuery: 0.6,
          finding: makeFinding({ costUsd: 0.6 }),
        })
        const onCostLimitReached = vi.fn()
        const subject = makeSubject()
        await new ResearchOrchestrator([makePhase(1, [first, second])], createMockSynthesizer(), {
          costLimits: { maxCostPerSubject: 0.9 },
        }).debrief(subject, { hooks: { onCostLimitReached } })
        expect(onCostLimitReached).toHaveBeenCalledWith(subject, 0.9, 0.9)
      })

      it.each([false, true])(
        "keeps scored cost consistent after own completion hook mutation (sequential=%s)",
        async (sequential) => {
          const finding = makeFinding({ costUsd: 0.02 })
          const source = createMockSource({ isFree: false, estimatedCostPerQuery: 0.01, finding })
          const result = await new ResearchOrchestrator(
            [{ ...makePhase(1, [source]), sequential }],
            createMockSynthesizer(),
            { costLimits: { maxCostPerSubject: 0.03 } }
          ).debrief(makeSubject(), {
            hooks: {
              onSourceComplete: (_subject, _name, raw) => {
                if (raw) raw.costUsd = 0
              },
            },
          })
          expect(result.findings[0]!.costUsd).toBe(0.02)
          expect(result.totalCostUsd).toBe(0.03)
        }
      )

      it.each([false, true])(
        "emits zero commitment for all-skipped phases (sequential=%s)",
        async (sequential) => {
          const recordEvent = vi.fn()
          const source = createMockSource({ isFree: false, estimatedCostPerQuery: 1 })
          await new ResearchOrchestrator(
            [{ ...makePhase(1, [source]), sequential }],
            createMockSynthesizer(),
            {
              costLimits: { maxCostPerSubject: 0 },
              telemetry: {
                recordEvent,
                recordError: vi.fn(),
                startSpan: vi.fn(() => ({ setAttributes: vi.fn(), end: vi.fn() })),
              },
            }
          ).debrief(makeSubject())
          expect(recordEvent).toHaveBeenCalledWith("source.phase_reservation", {
            phase: 1,
            reservedCostUsd: 0,
            committedBudgetUsd: 0,
            reportedCostUsd: 0,
          })
        }
      )

      it("preserves unlimited concurrent dispatch when availability aborts the signal", async () => {
        const controller = new AbortController()
        const source = createMockSource({ finding: null })
        source.isAvailable = vi.fn(() => {
          controller.abort()
          return true
        })
        await new ResearchOrchestrator([makePhase(1, [source])], createMockSynthesizer()).debrief(
          makeSubject(),
          { signal: controller.signal }
        )
        expect(source.lookup).toHaveBeenCalledTimes(1)
      })

      it("keeps the validated cost when a scored finding has a throwing getter", async () => {
        const finding = makeFinding({ costUsd: undefined as unknown as number })
        let reads = 0
        Object.defineProperty(finding, "costUsd", {
          enumerable: true,
          get: () => {
            reads++
            return 0.01
          },
        })
        const source = createMockSource({ isFree: false, estimatedCostPerQuery: 0.01, finding })
        const result = await new ResearchOrchestrator(
          [makePhase(1, [source])],
          createMockSynthesizer(),
          {
            costLimits: { maxCostPerSubject: 0.03 },
          }
        ).debrief(makeSubject())
        expect(reads).toBe(1)
        expect(result.findings[0]!.costUsd).toBe(0.01)
      })

      it("does not stop before an exact reported-cost limit beyond floating rounding", async () => {
        const first = createMockSource({
          isFree: false,
          estimatedCostPerQuery: 0.1,
          finding: makeFinding({ costUsd: 0.1 }),
        })
        const second = createMockSource({
          isFree: false,
          estimatedCostPerQuery: 0.2,
          finding: makeFinding({ costUsd: 0.2 }),
        })
        const later = createMockSource({
          isFree: false,
          estimatedCostPerQuery: 4e-17,
          finding: null,
        })
        const result = await new ResearchOrchestrator(
          [makePhase(1, [first, second]), makePhase(2, [later])],
          createMockSynthesizer(),
          { costLimits: { maxCostPerSubject: 0.30000000000000004 } }
        ).debrief(makeSubject())
        expect(later.lookup).toHaveBeenCalledTimes(1)
        expect(result.totalCostUsd).toBe(0.31000000000000005)
      })

      it.each([false, true])(
        "treats a missing cost as invalid without a non-finite ledger (sequential=%s)",
        async (sequential) => {
          const finding = makeFinding({ costUsd: undefined as unknown as number })
          const source = createMockSource({ isFree: false, estimatedCostPerQuery: 0.01, finding })
          const result = await new ResearchOrchestrator(
            [{ ...makePhase(1, [source]), sequential }],
            createMockSynthesizer(),
            { costLimits: { maxCostPerSubject: 0.03 } }
          ).debrief(makeSubject())
          expect(Number.isFinite(result.totalCostUsd)).toBe(true)
          expect(result.findings[0]!.costUsd).toBe(0)
        }
      )

      it.each([false, true])(
        "uses exact decimal sums across phases (sequential=%s)",
        async (sequential) => {
          for (const quotes of [
            [0.5, 0.5000000000000004],
            [0.5, 0.49999999999999994, 6e-17],
          ]) {
            const sources = quotes.map((estimate) =>
              createMockSource({ isFree: false, estimatedCostPerQuery: estimate, finding: null })
            )
            await new ResearchOrchestrator(
              sources.map((source, i) => ({ ...makePhase(i, [source]), sequential })),
              createMockSynthesizer(),
              { costLimits: { maxCostPerSubject: 1 } }
            ).debrief(makeSubject())
            expect(sources[0]!.lookup).toHaveBeenCalledTimes(1)
            if (sources.length === 2) expect(sources[1]!.lookup).not.toHaveBeenCalled()
            else for (const source of sources) expect(source.lookup).toHaveBeenCalledTimes(1)
          }
        }
      )

      it("snapshots every concurrent report before any completion hook", async () => {
        const shared = makeFinding({ costUsd: 0.02 })
        const first = createMockSource({
          name: "first",
          isFree: false,
          estimatedCostPerQuery: 0.01,
          finding: makeFinding({ costUsd: 0.02 }),
        })
        const second = createMockSource({
          isFree: false,
          estimatedCostPerQuery: 0.01,
          finding: shared,
        })
        const later = createMockSource({
          isFree: false,
          estimatedCostPerQuery: 0.01,
          finding: null,
        })
        const result = await new ResearchOrchestrator(
          [makePhase(1, [first, second]), makePhase(2, [later])],
          createMockSynthesizer(),
          { costLimits: { maxCostPerSubject: 0.04 } }
        ).debrief(makeSubject(), {
          hooks: {
            onSourceComplete: (_subject, name) => {
              if (name === "first") shared.costUsd = 0
            },
          },
        })
        expect(later.lookup).not.toHaveBeenCalled()
        expect(result.totalCostUsd).toBe(0.05)
      })

      it.each([false, true])(
        "skips throwing quote and lookup getters without committing (sequential=%s)",
        async (sequential) => {
          const badQuote = createMockSource({ isFree: false })
          Object.defineProperty(badQuote, "estimatedCostPerQuery", {
            get: () => {
              throw new Error("quote")
            },
          })
          const badLookup = createMockSource({ isFree: false, estimatedCostPerQuery: 0.02 })
          Object.defineProperty(badLookup, "lookup", {
            get: () => {
              throw new Error("lookup")
            },
          })
          const later = createMockSource({
            isFree: false,
            estimatedCostPerQuery: 0.02,
            finding: null,
          })
          await new ResearchOrchestrator(
            [{ ...makePhase(1, [badQuote, badLookup]), sequential }, makePhase(2, [later])],
            createMockSynthesizer(),
            { costLimits: { maxCostPerSubject: 0.03 } }
          ).debrief(makeSubject())
          expect(later.lookup).toHaveBeenCalledTimes(1)
        }
      )

      it.each([false, true])(
        "rejects malformed reported costs from ledger and telemetry (sequential=%s)",
        async (sequential) => {
          for (const costUsd of [NaN, Infinity, -1]) {
            const recordEvent = vi.fn()
            const source = createMockSource({
              isFree: false,
              estimatedCostPerQuery: 0.01,
              finding: makeFinding({ costUsd }),
            })
            await new ResearchOrchestrator(
              [{ ...makePhase(1, [source]), sequential }],
              createMockSynthesizer(),
              {
                costLimits: { maxCostPerSubject: 0.03 },
                telemetry: {
                  recordEvent,
                  recordError: vi.fn(),
                  startSpan: vi.fn(() => ({ setAttributes: vi.fn(), end: vi.fn() })),
                },
              }
            ).debrief(makeSubject())
            expect(recordEvent).toHaveBeenCalledWith("source.phase_reservation", {
              phase: 1,
              reservedCostUsd: 0.01,
              committedBudgetUsd: 0.01,
              reportedCostUsd: 0,
            })
          }
        }
      )

      it.each([false, true])(
        "does not commit a quote when attempt hook throws (sequential=%s)",
        async (sequential) => {
          const first = createMockSource({
            name: "first",
            isFree: false,
            estimatedCostPerQuery: 0.02,
            finding: null,
          })
          const later = createMockSource({
            name: "later",
            isFree: false,
            estimatedCostPerQuery: 0.02,
            finding: null,
          })
          let laterCalls = 0
          Object.defineProperty(later, "lookup", {
            value: vi.fn(async () => {
              laterCalls++
              return null
            }),
          })
          const phases = sequential
            ? [{ ...makePhase(1, [first, later]), sequential }]
            : [makePhase(1, [first]), makePhase(2, [later])]
          await new ResearchOrchestrator(phases, createMockSynthesizer(), {
            costLimits: { maxCostPerSubject: 0.03 },
          }).debrief(makeSubject(), {
            hooks: {
              onSourceAttempt: (_subject, name) => {
                if (name === "first") throw new Error("hook failed")
              },
            },
          })
          expect(first.lookup).not.toHaveBeenCalled()
          expect(laterCalls).toBe(1)
        }
      )

      it.each([false, true])(
        "rejects positive quotes after exhaustion while retaining zero-cost dispatch (sequential=%s)",
        async (sequential) => {
          const sources = [1, 1e-16, 0, 1e-16].map((estimate) =>
            createMockSource({ isFree: false, estimatedCostPerQuery: estimate, finding: null })
          )
          await new ResearchOrchestrator(
            [
              { ...makePhase(1, sources.slice(0, 2)), sequential },
              { ...makePhase(2, sources.slice(2)), sequential },
            ],
            createMockSynthesizer(),
            { costLimits: { maxCostPerSubject: 1 } }
          ).debrief(makeSubject())
          expect(sources[0]!.lookup).toHaveBeenCalledTimes(1)
          expect(sources[1]!.lookup).not.toHaveBeenCalled()
          expect(sources[2]!.lookup).toHaveBeenCalledTimes(1)
          expect(sources[3]!.lookup).not.toHaveBeenCalled()
        }
      )

      it.each([false, true])(
        "snapshots reported spend before completion hooks (sequential=%s)",
        async (sequential) => {
          const first = createMockSource({
            name: "first",
            isFree: false,
            estimatedCostPerQuery: 0.01,
            finding: makeFinding({ costUsd: 0.02 }),
          })
          let laterCalls = 0
          const later = createMockSource({
            name: "later",
            isFree: false,
            estimatedCostPerQuery: 0.02,
            finding: null,
            onLookup: () => laterCalls++,
          })
          await new ResearchOrchestrator(
            [{ ...makePhase(1, [first]), sequential }, makePhase(2, [later])],
            createMockSynthesizer(),
            { costLimits: { maxCostPerSubject: 0.03 } }
          ).debrief(makeSubject(), {
            hooks: {
              onSourceComplete: (_subject, name, finding) => {
                if (name === "first" && finding) finding.costUsd = 0
              },
            },
          })
          expect(laterCalls).toBe(0)
        }
      )

      it.each([false, true])(
        "records the evaluated skipped estimate once (sequential=%s)",
        async (sequential) => {
          const source = createMockSource({ isFree: false })
          const getter = vi.fn().mockReturnValueOnce(0.02).mockReturnValue(0.005)
          Object.defineProperty(source, "estimatedCostPerQuery", { get: getter })
          const recordEvent = vi.fn()
          await new ResearchOrchestrator(
            [{ ...makePhase(1, [source]), sequential }],
            createMockSynthesizer(),
            {
              costLimits: { maxCostPerSubject: 0.01 },
              telemetry: {
                recordEvent,
                recordError: vi.fn(),
                startSpan: vi.fn(() => ({ setAttributes: vi.fn(), end: vi.fn() })),
              },
            }
          ).debrief(makeSubject())
          expect(getter).toHaveBeenCalledTimes(1)
          expect(source.lookup).not.toHaveBeenCalled()
          expect(recordEvent).toHaveBeenCalledWith("source.skipped_budget", {
            source: source.name,
            phase: 1,
            estimatedCostUsd: 0.02,
          })
        }
      )

      it.each([false, true])(
        "admits decimal exact fits across phases (sequential=%s)",
        async (sequential) => {
          const first = createMockSource({
            isFree: false,
            estimatedCostPerQuery: 0.02,
            finding: null,
          })
          const later = createMockSource({
            isFree: false,
            estimatedCostPerQuery: 0.01,
            finding: null,
          })
          await new ResearchOrchestrator(
            [
              { ...makePhase(1, [first]), sequential },
              { ...makePhase(2, [later]), sequential },
            ],
            createMockSynthesizer(),
            { costLimits: { maxCostPerSubject: 0.03 } }
          ).debrief(makeSubject())
          expect(first.lookup).toHaveBeenCalledTimes(1)
          expect(later.lookup).toHaveBeenCalledTimes(1)
        }
      )

      it.each([false, true])(
        "admits same-phase decimal fits but rejects real excess (sequential=%s)",
        async (sequential) => {
          const sources = [0.005, 0.003, 0.005, 0.000000001].map((estimate) =>
            createMockSource({ isFree: false, estimatedCostPerQuery: estimate, finding: null })
          )
          await new ResearchOrchestrator(
            [{ ...makePhase(1, sources), sequential }],
            createMockSynthesizer(),
            { costLimits: { maxCostPerSubject: 0.013 } }
          ).debrief(makeSubject())
          for (const source of sources.slice(0, 3)) expect(source.lookup).toHaveBeenCalledTimes(1)
          expect(sources[3]!.lookup).not.toHaveBeenCalled()
        }
      )

      it("retains the concurrent admission quote when lookup changes its estimate", async () => {
        let quote = 0.02
        const first = createMockSource({
          isFree: false,
          finding: null,
          onLookup: () => {
            quote = 0.005
          },
        })
        const getEstimate = vi.fn(() => quote)
        Object.defineProperty(first, "estimatedCostPerQuery", { get: getEstimate })
        const later = createMockSource({
          isFree: false,
          estimatedCostPerQuery: 0.02,
          finding: null,
        })
        await new ResearchOrchestrator(
          [makePhase(1, [first]), makePhase(2, [later])],
          createMockSynthesizer(),
          { costLimits: { maxCostPerSubject: 0.03 } }
        ).debrief(makeSubject())
        expect(first.lookup).toHaveBeenCalledTimes(1)
        expect(getEstimate).toHaveBeenCalledTimes(1)
        expect(later.lookup).not.toHaveBeenCalled()
      })

      it.each([false, true])(
        "does not poison reservations with NaN reported cost (sequential=%s)",
        async (sequential) => {
          const first = createMockSource({
            isFree: false,
            estimatedCostPerQuery: 0.01,
            finding: makeFinding({ costUsd: Number.NaN }),
          })
          const later = createMockSource({
            isFree: false,
            estimatedCostPerQuery: 0.01,
            finding: null,
          })
          await new ResearchOrchestrator(
            [
              { ...makePhase(1, [first]), sequential },
              { ...makePhase(2, [later]), sequential },
            ],
            createMockSynthesizer(),
            { costLimits: { maxCostPerSubject: 0.03 } }
          ).debrief(makeSubject())
          expect(later.lookup).toHaveBeenCalledTimes(1)
        }
      )

      it.each([false, true])(
        "does not read estimates or emit reservations for unlimited runs (sequential=%s)",
        async (sequential) => {
          const source = createMockSource({ isFree: false, finding: null })
          const getEstimate = vi.fn(() => {
            throw new Error("Unlimited dispatch must not read estimates")
          })
          Object.defineProperty(source, "estimatedCostPerQuery", { get: getEstimate })
          const recordEvent = vi.fn()
          await new ResearchOrchestrator(
            [{ ...makePhase(1, [source]), sequential }],
            createMockSynthesizer(),
            {
              telemetry: {
                recordEvent,
                recordError: vi.fn(),
                startSpan: vi.fn(() => ({ setAttributes: vi.fn(), end: vi.fn() })),
              },
            }
          ).debrief(makeSubject())
          expect(source.lookup).toHaveBeenCalledTimes(1)
          expect(getEstimate).not.toHaveBeenCalled()
          expect(recordEvent.mock.calls.some(([name]) => name === "source.phase_reservation")).toBe(
            false
          )
        }
      )

      it("dispatches only sources affordable within the remaining budget", async () => {
        const calls: string[] = []
        const paid = (name: string) =>
          createMockSource({
            name,
            isFree: false,
            estimatedCostPerQuery: 0.01,
            onLookup: () => calls.push(name),
          })

        const result = await new ResearchOrchestrator(
          [makePhase(1, [paid("a"), paid("b"), paid("c")])],
          createMockSynthesizer(),
          { costLimits: { maxCostPerSubject: 0.025 } }
        ).debrief(makeSubject())

        expect(calls).toEqual(["a", "b"])
        expect(result.sourcesAttempted).toBe(2)
        expect(result.totalCostUsd).toBeLessThanOrEqual(0.025)
      })

      it("skips a source whose estimate alone exceeds the remaining budget", async () => {
        const calls: string[] = []
        const expensive = createMockSource({
          name: "expensive",
          isFree: false,
          estimatedCostPerQuery: 1,
          onLookup: () => calls.push("expensive"),
        })
        const cheap = createMockSource({
          name: "cheap",
          isFree: false,
          estimatedCostPerQuery: 0.005,
          onLookup: () => calls.push("cheap"),
        })

        await new ResearchOrchestrator(
          [makePhase(1, [expensive, cheap])],
          createMockSynthesizer(),
          {
            costLimits: { maxCostPerSubject: 0.01 },
          }
        ).debrief(makeSubject())

        expect(calls).toEqual(["cheap"])
      })

      it("carries the spent estimate into the next phase", async () => {
        const phase2Calls: string[] = []
        const phase1 = createMockSource({
          name: "phase1",
          isFree: false,
          estimatedCostPerQuery: 0.02,
          finding: makeFinding({ costUsd: 0.02 }),
        })
        const phase2 = createMockSource({
          name: "phase2",
          isFree: false,
          estimatedCostPerQuery: 0.02,
          onLookup: () => phase2Calls.push("phase2"),
        })

        const result = await new ResearchOrchestrator(
          [makePhase(1, [phase1]), makePhase(2, [phase2])],
          createMockSynthesizer(),
          { costLimits: { maxCostPerSubject: 0.03 } }
        ).debrief(makeSubject())

        expect(phase1.lookup).toHaveBeenCalledTimes(1)
        expect(phase2Calls).toEqual([])
        expect(result.sourcesAttempted).toBe(1)
        expect(result.totalCostUsd).toBe(0.03)
      })

      it("still runs free sources when the paid estimate is unaffordable", async () => {
        const calls: string[] = []
        const paid = createMockSource({
          name: "paid",
          isFree: false,
          estimatedCostPerQuery: 1,
          onLookup: () => calls.push("paid"),
        })
        const free = createMockSource({
          name: "free",
          isFree: true,
          onLookup: () => calls.push("free"),
        })

        await new ResearchOrchestrator([makePhase(1, [paid, free])], createMockSynthesizer(), {
          costLimits: { maxCostPerSubject: 0.001 },
        }).debrief(makeSubject())

        expect(calls).toEqual(["free"])
      })

      it("charges the worst-case estimate for a failed lookup that returns no cost", async () => {
        const calls: string[] = []
        const failing = createMockSource({
          name: "failing",
          isFree: false,
          estimatedCostPerQuery: 0.01,
          shouldThrow: true,
          onLookup: () => calls.push("failing"),
        })
        const next = createMockSource({
          name: "next",
          isFree: false,
          estimatedCostPerQuery: 0.01,
          onLookup: () => calls.push("next"),
        })

        await new ResearchOrchestrator([makePhase(1, [failing, next])], createMockSynthesizer(), {
          costLimits: { maxCostPerSubject: 0.015 },
        }).debrief(makeSubject())

        expect(calls).toEqual(["failing"])
      })

      it.each(["throw", "null"] as const)(
        "retains %s-call reservations across phases even though reported cost is zero",
        async (outcome) => {
          const laterCalls: string[] = []
          const failed = createMockSource({
            name: "failed",
            isFree: false,
            estimatedCostPerQuery: 0.02,
            shouldThrow: outcome === "throw",
            finding: outcome === "null" ? null : undefined,
          })
          const later = createMockSource({
            name: "later",
            isFree: false,
            estimatedCostPerQuery: 0.02,
            onLookup: () => laterCalls.push("later"),
          })

          const result = await new ResearchOrchestrator(
            [makePhase(1, [failed]), makePhase(2, [later])],
            createMockSynthesizer(),
            { costLimits: { maxCostPerSubject: 0.03 } }
          ).debrief(makeSubject())

          expect(failed.lookup).toHaveBeenCalledTimes(1)
          expect(laterCalls).toEqual([])
          expect(result.totalCostUsd).toBe(0) // failed call and no findings: reservation is not reported as actual cost
          expect(result.sourcesAttempted).toBe(1)
        }
      )

      it("does not reopen budget when a successful source under-reports its estimate", async () => {
        const laterCalls: string[] = []
        const underReporter = createMockSource({
          name: "under-reporter",
          isFree: false,
          estimatedCostPerQuery: 0.02,
          finding: makeFinding({ costUsd: 0.001 }),
        })
        const later = createMockSource({
          name: "later",
          isFree: false,
          estimatedCostPerQuery: 0.02,
          onLookup: () => laterCalls.push("later"),
        })

        await new ResearchOrchestrator(
          [makePhase(1, [underReporter]), makePhase(2, [later])],
          createMockSynthesizer(),
          { costLimits: { maxCostPerSubject: 0.03 } }
        ).debrief(makeSubject())

        expect(laterCalls).toEqual([])
      })

      it("rejects negative and non-finite paid source estimates", async () => {
        const calls: string[] = []
        const invalid = [-1, Number.NaN, Number.POSITIVE_INFINITY].map((estimate, index) =>
          createMockSource({
            name: `invalid-${index}`,
            isFree: false,
            estimatedCostPerQuery: estimate,
            onLookup: () => calls.push(`invalid-${index}`),
          })
        )
        const valid = createMockSource({
          name: "valid",
          isFree: false,
          estimatedCostPerQuery: 0.005,
          onLookup: () => calls.push("valid"),
        })

        const missing = createMockSource({ name: "missing", isFree: false })
        Object.defineProperty(missing, "estimatedCostPerQuery", { value: undefined })
        await new ResearchOrchestrator(
          [makePhase(1, [...invalid, missing, valid])],
          createMockSynthesizer(),
          { costLimits: { maxCostPerSubject: 0.01 } }
        ).debrief(makeSubject())

        expect(calls).toEqual(["valid"])
        expect(missing.lookup).not.toHaveBeenCalled()
      })

      it("does not reserve sequential candidates that never run after the first success", async () => {
        const first = createMockSource({
          isFree: false,
          estimatedCostPerQuery: 0.01,
          finding: makeFinding({ costUsd: 0.001 }),
        })
        const unused = createMockSource({ isFree: false, estimatedCostPerQuery: 0.01 })
        const later = createMockSource({ isFree: false, estimatedCostPerQuery: 0.01 })
        await new ResearchOrchestrator(
          [{ ...makePhase(1, [first, unused]), sequential: true }, makePhase(2, [later])],
          createMockSynthesizer(),
          { costLimits: { maxCostPerSubject: 0.02 } }
        ).debrief(makeSubject())
        expect(first.lookup).toHaveBeenCalledTimes(1)
        expect(unused.lookup).not.toHaveBeenCalled()
        expect(later.lookup).toHaveBeenCalledTimes(1)
      })

      it("preserves failed-source reserves alongside another source's higher reported spend", async () => {
        const failed = createMockSource({
          isFree: false,
          estimatedCostPerQuery: 0.02,
          shouldThrow: true,
        })
        const over = createMockSource({
          isFree: false,
          estimatedCostPerQuery: 0.02,
          finding: makeFinding({ costUsd: 0.03 }),
        })
        const later = createMockSource({ isFree: false, estimatedCostPerQuery: 0.02 })
        await new ResearchOrchestrator(
          [makePhase(1, [failed, over]), makePhase(2, [later])],
          createMockSynthesizer(),
          { costLimits: { maxCostPerSubject: 0.06 } }
        ).debrief(makeSubject())
        expect(failed.lookup).toHaveBeenCalledTimes(1)
        expect(over.lookup).toHaveBeenCalledTimes(1)
        expect(later.lookup).not.toHaveBeenCalled()
      })

      it("dispatches every available source when no per-subject limit is set", async () => {
        const calls: string[] = []
        const paid = (name: string) =>
          createMockSource({
            name,
            isFree: false,
            estimatedCostPerQuery: 5,
            onLookup: () => calls.push(name),
          })

        await new ResearchOrchestrator(
          [makePhase(1, [paid("a"), paid("b")])],
          createMockSynthesizer(),
          {
            costLimits: {},
          }
        ).debrief(makeSubject())

        expect(calls).toEqual(["a", "b"])
      })

      it("does not fire onSourceAttempt for skipped sources", async () => {
        const attempted: string[] = []
        const sources = ["a", "b", "c"].map((name) =>
          createMockSource({ name, isFree: false, estimatedCostPerQuery: 0.01 })
        )
        const hooks: LifecycleHooks<ResearchSubject, { result: string }> = {
          onSourceAttempt: (_subject, sourceName) => {
            attempted.push(sourceName)
          },
        }

        await new ResearchOrchestrator([makePhase(1, sources)], createMockSynthesizer(), {
          costLimits: { maxCostPerSubject: 0.015 },
        }).debrief(makeSubject(), { hooks })

        expect(attempted).toEqual(["a"])
      })
    })
  })

  describe("debriefBatch", () => {
    // Test 12: Processes multiple subjects
    it("processes multiple subjects and returns results in map", async () => {
      const source = createMockSource({ name: "BatchSource", type: "batch" })
      const synthesizer = createMockSynthesizer()
      const orchestrator = new ResearchOrchestrator([makePhase(0, [source])], synthesizer, {
        earlyStopThreshold: 10,
      })

      const subjects = [
        makeSubject({ id: "s1", name: "Subject 1" }),
        makeSubject({ id: "s2", name: "Subject 2" }),
        makeSubject({ id: "s3", name: "Subject 3" }),
      ]

      const results = await orchestrator.debriefBatch(subjects)

      expect(results.size).toBe(3)
      expect(results.has("s1")).toBe(true)
      expect(results.has("s2")).toBe(true)
      expect(results.has("s3")).toBe(true)
      expect(results.get("s1")!.data).toEqual({ result: "synthesized" })
    })

    // Test 13: Fires lifecycle hooks
    it("fires lifecycle hooks in correct order", async () => {
      const source = createMockSource({ name: "HookSource", type: "hook" })
      const synthesizer = createMockSynthesizer()
      const orchestrator = new ResearchOrchestrator([makePhase(0, [source])], synthesizer, {
        concurrency: 1,
        earlyStopThreshold: 10,
      })

      const hooks: LifecycleHooks<ResearchSubject, { result: string }> = {
        onRunStart: vi.fn(),
        onSubjectStart: vi.fn(),
        onSubjectComplete: vi.fn(),
        onBatchProgress: vi.fn(),
        onRunComplete: vi.fn(),
      }

      const subjects = [makeSubject({ id: "a", name: "A" }), makeSubject({ id: "b", name: "B" })]

      await orchestrator.debriefBatch(subjects, hooks)

      // onRunStart called once with subject count
      expect(hooks.onRunStart).toHaveBeenCalledTimes(1)
      expect(hooks.onRunStart).toHaveBeenCalledWith(2, expect.any(Object))

      // onSubjectStart called for each subject
      expect(hooks.onSubjectStart).toHaveBeenCalledTimes(2)

      // onSubjectComplete called for each subject
      expect(hooks.onSubjectComplete).toHaveBeenCalledTimes(2)

      // onBatchProgress called for each subject
      expect(hooks.onBatchProgress).toHaveBeenCalledTimes(2)
      expect(hooks.onBatchProgress).toHaveBeenCalledWith(
        expect.objectContaining({
          completed: expect.any(Number),
          total: 2,
          costUsd: expect.any(Number),
          elapsedMs: expect.any(Number),
        })
      )

      // onRunComplete called once with batch stats
      expect(hooks.onRunComplete).toHaveBeenCalledTimes(1)
      expect(hooks.onRunComplete).toHaveBeenCalledWith(
        expect.objectContaining({
          completed: 2,
          total: 2,
          succeeded: 2,
          failed: 0,
          costUsd: expect.any(Number),
          elapsedMs: expect.any(Number),
          avgCostPerSubject: expect.any(Number),
          avgDurationMs: expect.any(Number),
        })
      )
    })

    // Test 14: Respects total cost limit
    it("respects total cost limit — remaining subjects get empty results", async () => {
      // Each source returns a finding costing $0.50 + synthesis costs $0.01
      const source = createMockSource({
        name: "CostlySource",
        type: "costly",
        finding: makeFinding({ costUsd: 0.5 }),
      })

      const synthesizer = createMockSynthesizer()
      const orchestrator = new ResearchOrchestrator([makePhase(0, [source])], synthesizer, {
        concurrency: 1,
        earlyStopThreshold: 10,
        costLimits: { maxTotalCost: 0.6 },
      })

      const subjects = [
        makeSubject({ id: "s1", name: "Subject 1" }),
        makeSubject({ id: "s2", name: "Subject 2" }),
        makeSubject({ id: "s3", name: "Subject 3" }),
      ]

      const results = await orchestrator.debriefBatch(subjects)

      // First subject should succeed (cost ~$0.51)
      const s1Result = results.get("s1")
      expect(s1Result).toBeDefined()
      expect(s1Result!.data).toEqual({ result: "synthesized" })

      // After first subject, total cost exceeds $0.60 limit.
      // Remaining subjects should get empty results.
      const emptyResults = Array.from(results.values()).filter((r) => r.data === null)
      expect(emptyResults.length).toBeGreaterThanOrEqual(1)
    })
  })

  describe("infrastructure injection", () => {
    it("injects rate limiter into all sources", () => {
      const source = createMockSource({ name: "InjSource" })
      const synthesizer = createMockSynthesizer()

      new ResearchOrchestrator([makePhase(0, [source])], synthesizer)

      expect(source.setRateLimiter).toHaveBeenCalledTimes(1)
    })

    it("injects cache when provided in config", () => {
      const source = createMockSource({ name: "CacheSource" })
      const synthesizer = createMockSynthesizer()
      const cache = {
        get: vi.fn(),
        set: vi.fn(),
        delete: vi.fn(),
      }

      new ResearchOrchestrator([makePhase(0, [source])], synthesizer, { cache })

      expect(source.setCache).toHaveBeenCalledWith(cache)
    })

    it("injects telemetry into all sources", () => {
      const source = createMockSource({ name: "TelSource" })
      const synthesizer = createMockSynthesizer()

      new ResearchOrchestrator([makePhase(0, [source])], synthesizer)

      expect(source.setTelemetry).toHaveBeenCalledTimes(1)
    })
  })

  describe("synthesis error handling", () => {
    it("returns null data when synthesis throws", async () => {
      const source = createMockSource({ name: "GoodSource" })
      const synthesizer = createMockSynthesizer()
      synthesizer.synthesize.mockRejectedValue(new Error("Synthesis failed"))

      const orchestrator = new ResearchOrchestrator([makePhase(0, [source])], synthesizer, {
        earlyStopThreshold: 10,
      })

      const result = await orchestrator.debrief(makeSubject())

      expect(result.data).toBeNull()
      expect(result.findings).toHaveLength(1) // Finding still collected
      expect(result.synthesisResult).toBeUndefined()
    })
  })

  describe("sequential phase execution", () => {
    it("executes sources one at a time when sequential is true", async () => {
      let inFlight = 0
      let peakInFlight = 0
      const callOrder: string[] = []

      const makeSeqSource = (name: string, finding: RawFinding | null) => {
        const source = createMockSource({ name, type: name, finding })
        ;(source.lookup as ReturnType<typeof vi.fn>).mockImplementation(async () => {
          inFlight++
          peakInFlight = Math.max(peakInFlight, inFlight)
          callOrder.push(name)
          await new Promise((r) => setTimeout(r, 30))
          inFlight--
          return finding
        })
        return source
      }

      const s1 = makeSeqSource("seq1", makeFinding({ text: "first" }))
      const s2 = makeSeqSource("seq2", makeFinding({ text: "second" }))
      const s3 = makeSeqSource("seq3", makeFinding({ text: "third" }))

      const synthesizer = createMockSynthesizer()
      const orchestrator = new ResearchOrchestrator(
        [{ phase: 0, sources: [s1, s2, s3], sequential: true }],
        synthesizer,
        { earlyStopThreshold: 10 }
      )

      const result = await orchestrator.debrief(makeSubject())

      // Only first source should have been called (it returned a finding)
      expect(peakInFlight).toBe(1)
      expect(callOrder).toEqual(["seq1"])
      expect(result.findings).toHaveLength(1)
      expect(result.findings[0]!.text).toBe("first")
      // Only 1 source attempted because sequential stops at first success
      expect(result.sourcesAttempted).toBe(1)
      expect(result.sourcesSucceeded).toBe(1)
    })

    it("tries next source when previous returns null", async () => {
      const callOrder: string[] = []

      const s1 = createMockSource({
        name: "null_source",
        type: "null_source",
        finding: null,
        onLookup: () => callOrder.push("null_source"),
      })
      const s2 = createMockSource({
        name: "good_source",
        type: "good_source",
        finding: makeFinding({ text: "found it" }),
        onLookup: () => callOrder.push("good_source"),
      })
      const s3 = createMockSource({
        name: "never_called",
        type: "never_called",
        onLookup: () => callOrder.push("never_called"),
      })

      const synthesizer = createMockSynthesizer()
      const orchestrator = new ResearchOrchestrator(
        [{ phase: 0, sources: [s1, s2, s3], sequential: true }],
        synthesizer,
        { earlyStopThreshold: 10 }
      )

      const result = await orchestrator.debrief(makeSubject())

      expect(callOrder).toEqual(["null_source", "good_source"])
      expect(result.findings).toHaveLength(1)
      expect(result.findings[0]!.text).toBe("found it")
      expect(result.sourcesAttempted).toBe(2)
    })

    it("tries all sources when all return null", async () => {
      const callOrder: string[] = []

      const s1 = createMockSource({
        name: "empty1",
        type: "empty1",
        finding: null,
        onLookup: () => callOrder.push("empty1"),
      })
      const s2 = createMockSource({
        name: "empty2",
        type: "empty2",
        finding: null,
        onLookup: () => callOrder.push("empty2"),
      })

      const synthesizer = createMockSynthesizer()
      const orchestrator = new ResearchOrchestrator(
        [{ phase: 0, sources: [s1, s2], sequential: true }],
        synthesizer,
        { earlyStopThreshold: 10 }
      )

      const result = await orchestrator.debrief(makeSubject())

      expect(callOrder).toEqual(["empty1", "empty2"])
      expect(result.findings).toHaveLength(0)
      expect(result.sourcesAttempted).toBe(2)
      expect(result.sourcesSucceeded).toBe(0)
    })

    it("skips failing sources and continues to next", async () => {
      const callOrder: string[] = []

      const s1 = createMockSource({
        name: "failing",
        type: "failing",
        shouldThrow: true,
        onLookup: () => callOrder.push("failing"),
      })
      const s2 = createMockSource({
        name: "working",
        type: "working",
        finding: makeFinding({ text: "success" }),
        onLookup: () => callOrder.push("working"),
      })

      const synthesizer = createMockSynthesizer()
      const orchestrator = new ResearchOrchestrator(
        [{ phase: 0, sources: [s1, s2], sequential: true }],
        synthesizer,
        { earlyStopThreshold: 10 }
      )

      const result = await orchestrator.debrief(makeSubject())

      expect(callOrder).toEqual(["failing", "working"])
      expect(result.findings).toHaveLength(1)
      expect(result.findings[0]!.text).toBe("success")
    })

    it("fires lifecycle hooks for each sequential source", async () => {
      const s1 = createMockSource({
        name: "S1",
        type: "s1",
        finding: null,
      })
      const s2 = createMockSource({
        name: "S2",
        type: "s2",
        finding: makeFinding({ text: "found", costUsd: 0.01 }),
      })

      const synthesizer = createMockSynthesizer()
      const orchestrator = new ResearchOrchestrator(
        [{ phase: 0, sources: [s1, s2], sequential: true }],
        synthesizer,
        { earlyStopThreshold: 10 }
      )

      const hooks: LifecycleHooks<ResearchSubject, { result: string }> = {
        onSourceAttempt: vi.fn(),
        onSourceComplete: vi.fn(),
        onPhaseComplete: vi.fn(),
      }

      await orchestrator.debrief(makeSubject(), { hooks })

      expect(hooks.onSourceAttempt).toHaveBeenCalledTimes(2)
      expect(hooks.onSourceAttempt).toHaveBeenCalledWith(expect.anything(), "S1", 0)
      expect(hooks.onSourceAttempt).toHaveBeenCalledWith(expect.anything(), "S2", 0)

      expect(hooks.onSourceComplete).toHaveBeenCalledTimes(2)
      expect(hooks.onSourceComplete).toHaveBeenCalledWith(expect.anything(), "S1", null, 0)
      expect(hooks.onSourceComplete).toHaveBeenCalledWith(
        expect.anything(),
        "S2",
        expect.objectContaining({ text: "found" }),
        0.01
      )

      expect(hooks.onPhaseComplete).toHaveBeenCalledTimes(1)
    })

    it("does not affect concurrent execution when sequential is false/undefined", async () => {
      let inFlight = 0
      let peakInFlight = 0

      const makeConcSource = (name: string) => {
        const source = createMockSource({ name, type: name })
        ;(source.lookup as ReturnType<typeof vi.fn>).mockImplementation(async () => {
          inFlight++
          peakInFlight = Math.max(peakInFlight, inFlight)
          await new Promise((r) => setTimeout(r, 30))
          inFlight--
          return makeFinding()
        })
        return source
      }

      const s1 = makeConcSource("c1")
      const s2 = makeConcSource("c2")
      const s3 = makeConcSource("c3")

      const synthesizer = createMockSynthesizer()
      const orchestrator = new ResearchOrchestrator(
        [{ phase: 0, sources: [s1, s2, s3], sequential: false }],
        synthesizer,
        { earlyStopThreshold: 10 }
      )

      await orchestrator.debrief(makeSubject())

      expect(peakInFlight).toBe(3) // All concurrent
    })
  })
})
