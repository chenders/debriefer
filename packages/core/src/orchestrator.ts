/**
 * Research Orchestrator — the core engine that wires sources, phases,
 * rate limiting, cost tracking, and synthesis into a complete pipeline.
 *
 * Two entry points:
 * - `debrief(subject)` — research a single subject through all phases
 * - `debriefBatch(subjects, hooks)` — research multiple subjects with
 *   concurrency, cost limits, and lifecycle hooks
 *
 * Algorithm (per subject):
 * 1. For each phase in order:
 *    a. Filter to available sources (isAvailable())
 *    b. Execute sources — concurrently via Promise.allSettled() by default,
 *       or sequentially (stop at first success) when phase.sequential is true
 *    c. Collect successful findings, tag with reliability info → ScoredFinding
 *    d. Check early-stop: do we have earlyStopThreshold+ high-quality families?
 *    e. Check per-subject cost limit
 * 2. Synthesize all accumulated findings via the injected Synthesizer
 * 3. Return DebriefResult
 */

import type {
  ResearchSubject,
  ResearchConfig,
  RawFinding,
  ScoredFinding,
  DebriefResult,
  SourcePhaseGroup,
  MinimalSource,
  Synthesizer,
  LifecycleHooks,
  TelemetryProvider,
} from "./types.js"
import { SourceRateLimiter } from "./rate-limiter.js"
import { BatchCostTracker } from "./cost-tracker.js"
import { ParallelBatchRunner } from "./batch-runner.js"
import { NoopTelemetry } from "./telemetry/noop.js"
import { reservationUnits, reservationUsd, reservationEventValue } from "./reservation.js"

const DEFAULT_CONFIG = {
  concurrency: 5,
  confidenceThreshold: 0.6,
  reliabilityThreshold: 0.6,
  earlyStopThreshold: Infinity,
} as const

/**
 * Generic research orchestrator that coordinates source phases, rate limiting,
 * cost tracking, and AI synthesis into a complete research pipeline.
 *
 * @typeParam TSubject - The research subject type (extends ResearchSubject)
 * @typeParam TOutput - The structured output type produced by synthesis
 */
export class ResearchOrchestrator<TSubject extends ResearchSubject, TOutput> {
  private phases: SourcePhaseGroup<TSubject>[]
  private synthesizer: Synthesizer<TSubject, TOutput>
  private config: ResearchConfig
  private rateLimiter: SourceRateLimiter
  private telemetry: TelemetryProvider

  constructor(
    phases: SourcePhaseGroup<TSubject>[],
    synthesizer: Synthesizer<TSubject, TOutput>,
    config: ResearchConfig = {}
  ) {
    this.phases = phases
    this.synthesizer = synthesizer
    this.config = { ...DEFAULT_CONFIG, ...config }
    this.rateLimiter = new SourceRateLimiter()
    this.telemetry = config.telemetry ?? new NoopTelemetry()

    // Inject infrastructure into all sources
    for (const phase of phases) {
      for (const source of phase.sources) {
        if ("setRateLimiter" in source && typeof source.setRateLimiter === "function") {
          source.setRateLimiter(this.rateLimiter)
        }
        if ("setCache" in source && typeof source.setCache === "function" && config.cache) {
          source.setCache(config.cache)
        }
        if ("setTelemetry" in source && typeof source.setTelemetry === "function") {
          source.setTelemetry(this.telemetry)
        }
      }
    }
  }

  /**
   * Research a single subject through all configured phases.
   *
   * Iterates through phases sequentially. Within each phase, sources run
   * concurrently via Promise.allSettled by default, or sequentially (stopping
   * at first success) when `phase.sequential` is true. Accumulates findings,
   * checks early stopping between phases, then runs synthesis on all collected
   * findings.
   *
   * @param subject - The subject to research
   * @param options - Optional abort signal and lifecycle hooks
   * @returns Complete debrief result with findings, synthesis, and cost data
   */
  async debrief(
    subject: TSubject,
    options?: { signal?: AbortSignal; hooks?: LifecycleHooks<TSubject, TOutput> }
  ): Promise<DebriefResult<TOutput>> {
    const startTime = Date.now()
    const allFindings: ScoredFinding[] = []
    let totalCostUsd = 0
    // Reported-cost ledger for the finite-limit early stop, exact decimal units.
    let reportedCostUsd = 0n
    // Non-refundable worst-case reservations, tracked separately from reported
    // cost. Retained even when a source fails, returns null or under-reports.
    let reservedCostUsd = 0n
    let sourcesAttempted = 0
    let sourcesSucceeded = 0
    let stoppedAtPhase: number | undefined

    const signal = options?.signal
    const hooks = options?.hooks

    for (const phaseGroup of this.phases) {
      if (signal?.aborted) break

      const phaseResult = await this.executePhase(
        subject,
        phaseGroup,
        signal,
        hooks,
        this.remainingBudget(reservedCostUsd)
      )
      sourcesAttempted += phaseResult.sourcesAttempted
      sourcesSucceeded += phaseResult.sourcesSucceeded
      totalCostUsd += phaseResult.costUsd
      reportedCostUsd += phaseResult.reportedCostUsd
      // Commit reservations regardless of reported cost or outcome.
      reservedCostUsd += phaseResult.reservedCostUsd
      allFindings.push(...phaseResult.findings)

      hooks?.onPhaseComplete?.(subject, phaseGroup.phase, phaseResult.findings)

      const earlyStopReason = this.checkEarlyStop(allFindings, reportedCostUsd)
      if (earlyStopReason) {
        stoppedAtPhase = phaseGroup.phase
        hooks?.onEarlyStop?.(subject, phaseGroup.phase, earlyStopReason)
        if (earlyStopReason === "cost_limit") {
          hooks?.onCostLimitReached?.(
            subject,
            reservationUsd(reportedCostUsd),
            this.config.costLimits!.maxCostPerSubject!
          )
        }
        break
      }
    }

    // Synthesize all findings
    let synthesisResult = undefined
    if (allFindings.length > 0) {
      hooks?.onSynthesisStart?.(subject, allFindings.length)
      try {
        synthesisResult = await this.synthesizer.synthesize(
          subject,
          allFindings,
          this.config.synthesis ?? {}
        )
        totalCostUsd += synthesisResult.costUsd
        hooks?.onSynthesisComplete?.(subject, synthesisResult)
      } catch (error) {
        this.telemetry.recordError(error instanceof Error ? error : new Error(String(error)), {
          subject: subject.name,
          phase: "synthesis",
        })
      }
    }

    return {
      subject,
      data: synthesisResult?.data ?? null,
      findings: allFindings,
      synthesisResult,
      totalCostUsd,
      sourcesAttempted,
      sourcesSucceeded,
      stoppedAtPhase,
      durationMs: Date.now() - startTime,
    }
  }

  /**
   * Remaining per-subject budget, or undefined when no limit is configured.
   * Admits against committed reservations (not reported cost), so a failed,
   * null or under-reported call cannot reopen budget it already committed.
   */
  private remainingBudget(committed: bigint): bigint | undefined {
    const limit = this.config.costLimits?.maxCostPerSubject
    if (limit === undefined || limit === Infinity) return undefined
    if (!Number.isFinite(limit) || limit < 0) return 0n
    const remaining = reservationUnits(limit) - committed
    return remaining > 0n ? remaining : 0n
  }

  /**
   * Worst-case reservation for one source: 0 for free sources, otherwise the
   * source-declared estimate. Returns undefined when a paid source has no
   * usable estimate, so callers can fail closed instead of assuming free.
   */
  private reservationForSource(source: MinimalSource<ResearchSubject>): number | undefined {
    try {
      if (source.isFree) return 0
      const estimate = source.estimatedCostPerQuery
      if (typeof estimate !== "number" || !Number.isFinite(estimate) || estimate < 0)
        return undefined
      return estimate
    } catch (error) {
      this.recordBudgetError(error, { source: source.name, operation: "reservation_quote" })
      return undefined
    }
  }

  private captureReportedCost(finding: RawFinding | null): { costUsd: number; error?: Error } {
    if (finding === null) return { costUsd: 0 }
    try {
      const cost: unknown = finding.costUsd
      if (typeof cost === "number" && Number.isFinite(cost) && cost >= 0) return { costUsd: cost }
      return { costUsd: 0, error: new Error("Source reported an invalid cost") }
    } catch (error) {
      return {
        costUsd: 0,
        error: error instanceof Error ? error : new Error(String(error)),
      }
    }
  }

  private findingWithReportedCost(finding: RawFinding, costUsd: number): RawFinding {
    const descriptors: Record<string, PropertyDescriptor> =
      Object.getOwnPropertyDescriptors(finding)
    delete descriptors.costUsd
    return Object.defineProperties(
      {},
      {
        ...descriptors,
        costUsd: { value: costUsd, enumerable: true, writable: true, configurable: true },
      }
    ) as RawFinding
  }

  private reportedCost(finding: RawFinding | null, source: MinimalSource<TSubject>): number {
    const captured = this.captureReportedCost(finding)
    if (captured.error) this.recordReportError(source, captured.error)
    return captured.costUsd
  }

  private recordReportError(source: MinimalSource<TSubject>, error: Error): void {
    this.recordBudgetError(error, { source: source.name, operation: "reported_cost" })
  }

  /**
   * Select sources that fit within the remaining budget, preserving input
   * order. An unaffordable paid source is skipped rather than blocking later
   * free/cheaper work. A paid source with an unusable estimate is skipped,
   * never treated as free.
   */
  private affordableSources<T extends ResearchSubject>(
    sources: MinimalSource<T>[],
    remainingBudgetUsd: bigint | undefined
  ): {
    dispatched: MinimalSource<T>[]
    reservations: number[] | undefined
    skipped: { source: MinimalSource<T>; estimate: number | undefined }[]
  } {
    if (remainingBudgetUsd === undefined)
      return { dispatched: sources, reservations: undefined, skipped: [] }
    const reservations: number[] = []
    const dispatched: MinimalSource<T>[] = []
    const skipped: { source: MinimalSource<T>; estimate: number | undefined }[] = []
    let reservedUsd = 0n
    for (const source of sources) {
      const estimate = this.reservationForSource(source)
      if (
        estimate !== undefined &&
        reservationUnits(estimate) <= remainingBudgetUsd - reservedUsd
      ) {
        reservedUsd += reservationUnits(estimate)
        dispatched.push(source)
        reservations.push(estimate)
      } else {
        skipped.push({ source, estimate })
      }
    }
    return { dispatched, reservations, skipped }
  }

  /**
   * Execute all available sources in a single phase.
   *
   * By default, sources run concurrently via Promise.allSettled(). When
   * `phaseGroup.sequential` is true, sources run one at a time in order,
   * stopping at the first source that returns a non-null finding.
   *
   * Sources whose worst-case estimate exceeds the remaining per-subject budget
   * are not dispatched at all.
   *
   * Fires onSourceAttempt before each lookup and onSourceComplete after.
   * Returns the phase's findings, attempt/success counts, and cost.
   */
  private async executePhase(
    subject: TSubject,
    phaseGroup: SourcePhaseGroup<TSubject>,
    signal: AbortSignal | undefined,
    hooks: LifecycleHooks<TSubject, TOutput> | undefined,
    remainingBudgetUsd: bigint | undefined
  ): Promise<{
    findings: ScoredFinding[]
    sourcesAttempted: number
    sourcesSucceeded: number
    costUsd: number
    reportedCostUsd: bigint
    reservedCostUsd: bigint
  }> {
    const availableSources = phaseGroup.sources.filter((s) => s.isAvailable())
    if (availableSources.length === 0 || (remainingBudgetUsd !== undefined && signal?.aborted)) {
      return {
        findings: [],
        sourcesAttempted: 0,
        sourcesSucceeded: 0,
        costUsd: 0,
        reportedCostUsd: 0n,
        reservedCostUsd: 0n,
      }
    }

    if (phaseGroup.sequential) {
      return this.executePhaseSequentially(
        subject,
        availableSources,
        phaseGroup.phase,
        signal,
        hooks,
        remainingBudgetUsd
      )
    }

    const { dispatched, reservations, skipped } = this.affordableSources(
      availableSources,
      remainingBudgetUsd
    )
    this.recordSkippedSources(skipped, phaseGroup.phase)
    if (dispatched.length === 0) {
      if (remainingBudgetUsd !== undefined) this.recordReservation(phaseGroup.phase, 0n, 0n)
      return {
        findings: [],
        sourcesAttempted: 0,
        sourcesSucceeded: 0,
        costUsd: 0,
        reportedCostUsd: 0n,
        reservedCostUsd: 0n,
      }
    }

    // Concurrent dispatch reserves every admitted source before any lookup.
    return this.executePhaseConcurrently(
      subject,
      dispatched,
      phaseGroup.phase,
      signal,
      hooks,
      reservations
    )
  }

  /** Record why sources were not attempted, without firing onSourceAttempt. */
  private recordSkippedSources(
    skipped: { source: MinimalSource<TSubject>; estimate: number | undefined }[],
    phase: number
  ): void {
    for (const { source, estimate } of skipped) this.recordSkippedSource(source, phase, estimate)
  }

  private recordSkippedSource(
    source: MinimalSource<TSubject>,
    phase: number,
    estimate: number | undefined
  ): void {
    this.recordBudgetEvent("source.skipped_budget", {
      source: source.name,
      phase,
      estimatedCostUsd: estimate,
    })
  }

  private recordReservation(phase: number, reservedCostUsd: bigint, reportedCostUsd: bigint): void {
    this.recordBudgetEvent("source.phase_reservation", {
      phase,
      reservedCostUsd: reservationEventValue(reservedCostUsd),
      reportedCostUsd: reservationEventValue(reportedCostUsd),
      committedBudgetUsd: reservationEventValue(reservedCostUsd),
    })
  }

  /** Budget observability must not discard work or leak asynchronous rejections. */
  private recordBudgetEvent(name: string, attributes: Record<string, unknown>): void {
    const reportFailure = (error: unknown): void => {
      this.recordBudgetError(error, { operation: "budget_telemetry", event: name })
    }
    try {
      void Promise.resolve(this.telemetry.recordEvent(name, attributes)).catch(reportFailure)
    } catch (error) {
      reportFailure(error)
    }
  }

  private recordBudgetError(error: unknown, context: Record<string, unknown>): void {
    try {
      void Promise.resolve(
        this.telemetry.recordError(
          error instanceof Error ? error : new Error(String(error)),
          context
        )
      ).catch(() => {
        // The reporting channel itself failed; preserve the result and accounting.
      })
    } catch {
      // A broken diagnostic sink cannot invalidate completed source work.
    }
  }

  /**
   * Execute sources concurrently via Promise.allSettled().
   */
  private async executePhaseConcurrently(
    subject: TSubject,
    availableSources: MinimalSource<TSubject>[],
    phase: number,
    signal: AbortSignal | undefined,
    hooks: LifecycleHooks<TSubject, TOutput> | undefined,
    reservations: number[] | undefined
  ): Promise<{
    findings: ScoredFinding[]
    sourcesAttempted: number
    sourcesSucceeded: number
    costUsd: number
    reportedCostUsd: bigint
    reservedCostUsd: bigint
  }> {
    const timeoutSignal = AbortSignal.timeout(120_000)
    const phaseSignal = signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal

    const invoked = availableSources.map(() => false)
    const results = await Promise.allSettled(
      availableSources.map(async (source, index) => {
        hooks?.onSourceAttempt?.(subject, source.name, phase)
        const lookup = source.lookup
        if (typeof lookup !== "function") throw new Error("Source lookup is not callable")
        invoked[index] = true
        return lookup.call(source, subject, phaseSignal)
      })
    )

    const reports: number[] = []
    const reportErrors: { source: MinimalSource<TSubject>; error: Error }[] = []
    for (let i = 0; i < results.length; i++) {
      const captured = this.captureReportedCost(
        results[i]!.status === "fulfilled"
          ? ((results[i] as PromiseFulfilledResult<unknown>).value as RawFinding | null)
          : null
      )
      reports.push(captured.costUsd)
      if (captured.error) reportErrors.push({ source: availableSources[i]!, error: captured.error })
    }
    for (const { source, error } of reportErrors) this.recordReportError(source, error)
    const findings: ScoredFinding[] = []
    let costUsd = 0
    let sourcesSucceeded = 0
    let reservedCostUsd = 0n

    for (let i = 0; i < results.length; i++) {
      const result = results[i]!
      const source = availableSources[i]!
      const finding = result.status === "fulfilled" ? (result.value as RawFinding | null) : null
      // Each attempted source retains its own reservation. Higher reported
      // spend for another source cannot absorb a failed source's reservation.
      if (reservations && invoked[i]) {
        const estimate = reservations[i]!
        const reported = reports[i]!
        reservedCostUsd += reservationUnits(reported > estimate ? reported : estimate)
      }

      if (result.status === "rejected") {
        this.telemetry.recordError(
          result.reason instanceof Error ? result.reason : new Error(String(result.reason)),
          { source: source.name, subject: subject.name, phase }
        )
      }

      try {
        hooks?.onSourceComplete?.(subject, source.name, finding, reports[i]!)
      } catch (error) {
        this.telemetry.recordError(error instanceof Error ? error : new Error(String(error)), {
          hook: "onSourceComplete",
          source: source.name,
          subject: subject.name,
          phase,
        })
      }

      if (finding) {
        costUsd += reports[i]!
        sourcesSucceeded++
        findings.push({
          ...this.findingWithReportedCost(finding, reports[i]!),
          sourceType: source.type,
          sourceName: source.name,
          reliabilityTier: source.reliabilityTier,
          reliabilityScore: source.reliabilityScore,
        })
      }
    }

    if (reservations)
      this.recordReservation(
        phase,
        reservedCostUsd,
        reports.reduce((sum, report) => sum + reservationUnits(report), 0n)
      )
    return {
      findings,
      sourcesAttempted: availableSources.length,
      sourcesSucceeded,
      costUsd,
      reportedCostUsd: reports.reduce((sum, report) => sum + reservationUnits(report), 0n),
      reservedCostUsd,
    }
  }

  /**
   * Execute sources sequentially, stopping at the first non-null finding.
   * Used for AI model phases where cheapest-first ordering controls cost.
   */
  private async executePhaseSequentially(
    subject: TSubject,
    availableSources: MinimalSource<TSubject>[],
    phase: number,
    signal: AbortSignal | undefined,
    hooks: LifecycleHooks<TSubject, TOutput> | undefined,
    remainingBudgetUsd: bigint | undefined
  ): Promise<{
    findings: ScoredFinding[]
    sourcesAttempted: number
    sourcesSucceeded: number
    costUsd: number
    reportedCostUsd: bigint
    reservedCostUsd: bigint
  }> {
    const timeoutSignal = AbortSignal.timeout(120_000)
    const phaseSignal = signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal

    const findings: ScoredFinding[] = []
    let costUsd = 0
    let sourcesAttempted = 0
    let sourcesSucceeded = 0
    let reservedCostUsd = 0n
    let reportedCostUnits = 0n

    for (const source of availableSources) {
      if (phaseSignal.aborted) break
      const estimate = remainingBudgetUsd === undefined ? 0 : this.reservationForSource(source)
      if (
        remainingBudgetUsd !== undefined &&
        (estimate === undefined ||
          reservationUnits(estimate) > remainingBudgetUsd - reservedCostUsd)
      ) {
        this.recordSkippedSource(source, phase, estimate)
        continue
      }

      sourcesAttempted++

      let finding: RawFinding | null = null
      try {
        hooks?.onSourceAttempt?.(subject, source.name, phase)
        // Commit only once lookup is about to run, retaining even synchronous failures.
        const lookup = source.lookup
        if (typeof lookup !== "function") throw new Error("Source lookup is not callable")
        if (remainingBudgetUsd !== undefined) reservedCostUsd += reservationUnits(estimate ?? 0)
        finding = await lookup.call(source, subject, phaseSignal)
      } catch (error) {
        // Source/hook errors are swallowed — consistent with concurrent path
        // where async callbacks turn throws into rejected promises.
        this.telemetry.recordError(error instanceof Error ? error : new Error(String(error)), {
          source: source.name,
          subject: subject.name,
          phase,
        })
      }

      const reportedCostUsd = this.reportedCost(finding, source)
      try {
        hooks?.onSourceComplete?.(subject, source.name, finding, reportedCostUsd)
      } catch (error) {
        this.telemetry.recordError(error instanceof Error ? error : new Error(String(error)), {
          source: source.name,
          subject: subject.name,
          phase,
          hook: "onSourceComplete",
        })
      }

      if (finding) {
        reportedCostUnits += reservationUnits(reportedCostUsd)
        // Keep the reservation, but charge higher known spend if reported.
        if (remainingBudgetUsd !== undefined && reportedCostUsd > (estimate ?? 0))
          reservedCostUsd += reservationUnits(reportedCostUsd) - reservationUnits(estimate ?? 0)
        costUsd += reportedCostUsd
        sourcesSucceeded++
        findings.push({
          ...this.findingWithReportedCost(finding, reportedCostUsd),
          sourceType: source.type,
          sourceName: source.name,
          reliabilityTier: source.reliabilityTier,
          reliabilityScore: source.reliabilityScore,
        })
        break // Stop at first success
      }
    }

    if (remainingBudgetUsd !== undefined)
      this.recordReservation(phase, reservedCostUsd, reportedCostUnits)
    return {
      findings,
      sourcesAttempted,
      sourcesSucceeded,
      costUsd,
      reportedCostUsd: reservationUnits(costUsd),
      reservedCostUsd,
    }
  }

  /**
   * Check whether early stopping criteria are met.
   *
   * Returns a reason string if stopping should occur, or null to continue.
   */
  private checkEarlyStop(allFindings: ScoredFinding[], reportedCostUsd: bigint): string | null {
    const confidenceThreshold =
      this.config.confidenceThreshold ?? DEFAULT_CONFIG.confidenceThreshold
    const reliabilityThreshold =
      this.config.reliabilityThreshold ?? DEFAULT_CONFIG.reliabilityThreshold
    const earlyStopThreshold = this.config.earlyStopThreshold ?? DEFAULT_CONFIG.earlyStopThreshold

    const highQualityFamilies = new Set(
      allFindings
        .filter(
          (f) => f.confidence >= confidenceThreshold && f.reliabilityScore >= reliabilityThreshold
        )
        .map((f) => f.sourceType)
    )

    if (highQualityFamilies.size >= earlyStopThreshold) {
      return `${highQualityFamilies.size} high-quality source families met threshold of ${earlyStopThreshold}`
    }

    const limit = this.config.costLimits?.maxCostPerSubject
    if (limit !== undefined && Number.isFinite(limit) && reservationUnits(limit) <= reportedCostUsd)
      return "cost_limit"

    return null
  }

  /**
   * Research multiple subjects with bounded concurrency and lifecycle hooks.
   *
   * Uses ParallelBatchRunner for concurrent subject processing with shared
   * rate limiting. Fires lifecycle hooks at each stage for observability:
   * database writes, progress bars, monitoring dashboards, etc.
   *
   * @param subjects - Array of subjects to research
   * @param hooks - Optional lifecycle hooks for progress and monitoring
   * @returns Map of subject ID → DebriefResult
   */
  async debriefBatch(
    subjects: TSubject[],
    hooks?: LifecycleHooks<TSubject, TOutput>
  ): Promise<Map<string | number, DebriefResult<TOutput>>> {
    const startTime = Date.now()
    const concurrency = this.config.concurrency ?? DEFAULT_CONFIG.concurrency
    const resultMap = new Map<string | number, DebriefResult<TOutput>>()

    const costTracker = this.config.costLimits?.maxTotalCost
      ? new BatchCostTracker({
          maxTotalCost: this.config.costLimits.maxTotalCost,
        })
      : undefined

    hooks?.onRunStart?.(subjects.length, this.config)

    const runner = new ParallelBatchRunner<TSubject, DebriefResult<TOutput>>({
      concurrency,
      onItemComplete: (subject, result, progress) => {
        resultMap.set(subject.id, result)

        if (costTracker) {
          costTracker.addSubjectCost(subject.id, result.totalCostUsd)
        }

        hooks?.onSubjectComplete?.(subject, result)

        // Calculate running total cost across all completed subjects
        const runningCost =
          costTracker?.getTotalCost() ??
          Array.from(resultMap.values()).reduce((sum, r) => sum + r.totalCostUsd, 0)

        hooks?.onBatchProgress?.({
          completed: progress.completed,
          total: progress.total,
          costUsd: runningCost,
          elapsedMs: Date.now() - startTime,
        })
      },
      onItemError: (subject, error) => {
        // Per-subject errors are not batch failures — the batch continues.
        // Report via onSubjectComplete with null data.
        const errorResult: DebriefResult<TOutput> = {
          subject,
          data: null,
          findings: [],
          totalCostUsd: 0,
          sourcesAttempted: 0,
          sourcesSucceeded: 0,
          durationMs: 0,
        }
        resultMap.set(subject.id, errorResult)
        hooks?.onSubjectComplete?.(subject, errorResult)
        this.telemetry.recordError(error, { subject: subject.name, phase: "batch" })
      },
    })

    const batchResults = await runner.run(subjects, async (subject) => {
      // Check total cost limit before starting
      if (costTracker?.isTotalLimitExceeded()) {
        return {
          subject,
          data: null,
          findings: [],
          totalCostUsd: 0,
          sourcesAttempted: 0,
          sourcesSucceeded: 0,
          durationMs: 0,
        }
      }

      hooks?.onSubjectStart?.(subject, resultMap.size, subjects.length)
      return this.debrief(subject, { hooks })
    })

    // Ensure results from cost-limited subjects (which still succeed via
    // onItemComplete) and any edge cases are captured in the map
    for (const entry of batchResults) {
      if (entry.result && !resultMap.has(entry.item.id)) {
        resultMap.set(entry.item.id, entry.result)
      }
    }

    const totalCost =
      costTracker?.getTotalCost() ??
      Array.from(resultMap.values()).reduce((sum, r) => sum + r.totalCostUsd, 0)

    const succeeded = Array.from(resultMap.values()).filter((r) => r.data !== null).length

    hooks?.onRunComplete?.({
      completed: resultMap.size,
      total: subjects.length,
      costUsd: totalCost,
      elapsedMs: Date.now() - startTime,
      succeeded,
      failed: resultMap.size - succeeded,
      avgCostPerSubject: resultMap.size > 0 ? totalCost / resultMap.size : 0,
      avgDurationMs:
        resultMap.size > 0
          ? Array.from(resultMap.values()).reduce((sum, r) => sum + r.durationMs, 0) /
            resultMap.size
          : 0,
    })

    return resultMap
  }
}
