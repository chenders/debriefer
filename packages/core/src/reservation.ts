/** Decimal USD accounting uses the exact decimal spelling of each JavaScript number.
 * 324 decimal places cover every finite nonnegative Number, including subnormals.
 * No tolerance, rounding increment or external dependency is required.
 */
const DECIMAL_PLACES = 324

export function reservationUnits(value: number): bigint {
  const [mantissa, exponent = "0"] = value.toString().split("e")
  const [whole, fraction = ""] = mantissa!.split(".")
  return (
    BigInt(whole! + fraction) * 10n ** BigInt(DECIMAL_PLACES + Number(exponent) - fraction.length)
  )
}

export function reservationUsd(units: bigint): number {
  return Number(`${units}e-${DECIMAL_PLACES}`)
}

/** Exact decimal string above Number.MAX_VALUE's decimal spelling; otherwise numeric. */
export function reservationEventValue(units: bigint): number | string {
  return units > reservationUnits(Number.MAX_VALUE)
    ? `${units}e-${DECIMAL_PLACES}`
    : reservationUsd(units)
}
