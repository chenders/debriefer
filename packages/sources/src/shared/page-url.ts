/** Canonical single-line public HTTP(S) URL for new page-provenance metadata. */
export function publicPageUrl(value: string): string | undefined {
  if (/\s/u.test(value)) return undefined
  try {
    const url = new URL(value)
    return ["http:", "https:"].includes(url.protocol) && !url.username && !url.password
      ? url.href
      : undefined
  } catch {
    return undefined
  }
}
