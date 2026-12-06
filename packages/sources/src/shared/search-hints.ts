import type { ResearchSubject } from "@debriefer/core"

/** Public identity hints are bounded even for callers outside the HTTP schema. */
export function publicSearchHints(subject: ResearchSubject): string[] {
  const hints = subject.context?.searchHints
  if (!Array.isArray(hints)) return []
  return hints
    .slice(0, 8)
    .filter((hint): hint is string => typeof hint === "string")
    .map((hint) =>
      [...hint]
        .slice(0, 120)
        .map((char) => {
          const code = char.charCodeAt(0)
          if (char.length === 1 && code >= 0xd800 && code <= 0xdfff) return "\ufffd"
          return code < 32 || (code >= 127 && code <= 159) ? " " : char
        })
        .join("")
        .trim()
    )
    .filter(Boolean)
}
