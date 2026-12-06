import type { TelemetryProvider } from "@debriefer/core"

/** Observational reporting must not change inference or fallback outcomes. */
export function recordAIEvent(
  telemetry: TelemetryProvider | undefined,
  name: string,
  attributes: Parameters<TelemetryProvider["recordEvent"]>[1]
): void {
  try {
    // Accommodate asynchronous reporters despite the public void return contract.
    void Promise.resolve(telemetry?.recordEvent(name, attributes)).catch(() => {})
  } catch {
    // A reporter failure cannot replace a provider result or its original error.
  }
}
