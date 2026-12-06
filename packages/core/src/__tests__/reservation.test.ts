import { describe, expect, it } from "vitest"
import { reservationUnits, reservationUsd, reservationEventValue } from "../reservation.js"

describe("decimal reservations", () => {
  it.each([0, Number.MIN_VALUE, 6e-17, 0.003, 0.49999999999999994, Number.MAX_VALUE])(
    "round trips finite %s",
    (value) => {
      expect(reservationUsd(reservationUnits(value))).toBe(value)
    }
  )
  it("compares exact decimal spellings without tolerances", () => {
    const limit = reservationUnits(1)
    expect(reservationUnits(0.5) + reservationUnits(0.5000000000000004) > limit).toBe(true)
    expect(
      reservationUnits(0.5) + reservationUnits(0.49999999999999994) + reservationUnits(6e-17)
    ).toBe(limit)
    expect(reservationUnits(0.02) + reservationUnits(0.01)).toBe(reservationUnits(0.03))
  })
  it("keeps telemetry exact when a numeric aggregate would overflow", () => {
    const overflow = reservationUnits(Number.MAX_VALUE) * 2n
    expect(reservationEventValue(overflow)).toBe(`${overflow}e-324`)
    expect(reservationEventValue(reservationUnits(0.25))).toBe(0.25)
    const atThreshold = reservationUnits(Number.MAX_VALUE)
    expect(reservationEventValue(atThreshold)).toBe(Number.MAX_VALUE)
    expect(reservationEventValue(atThreshold + 1n)).toBe(`${atThreshold + 1n}e-324`)
  })
})
