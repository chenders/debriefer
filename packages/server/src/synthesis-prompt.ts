import type { ResearchSubject, ScoredFinding } from "@debriefer/core"

const DEFAULT_SYNTHESIS_PROMPT =
  "You are a research assistant. Synthesize the following findings into a clear, factual summary."

const JSON_SUFFIX =
  '\nRespond ONLY with a valid JSON object: { "summary": "your synthesized summary" }'

function isHttpUrl(value: unknown): value is string {
  if (typeof value !== "string" || value.length === 0 || /\s/u.test(value)) return false
  try {
    const url = new URL(value)
    return (url.protocol === "http:" || url.protocol === "https:") && !url.username && !url.password
  } catch {
    return false
  }
}

interface CitedPage {
  url: string
  title: string
  text: string
}

/** Valid, ordered per-page evidence from metadata.pages; malformed entries skipped. */
export function citedPagesForFinding(finding: ScoredFinding): CitedPage[] {
  const pages = finding.metadata?.pages
  if (!Array.isArray(pages)) return []
  const seen = new Set<string>()
  const out: CitedPage[] = []
  for (const page of pages) {
    if (!page || typeof page !== "object") continue
    const { url, title, text } = page as Record<string, unknown>
    if (!isHttpUrl(url)) continue
    if (typeof text !== "string" || text.trim().length === 0) continue
    const safeUrl = new URL(url).href
    const evidenceKey = JSON.stringify([safeUrl, text])
    if (seen.has(evidenceKey)) continue
    seen.add(evidenceKey)
    out.push({
      url: safeUrl,
      title: typeof title === "string" && title.trim() ? title : safeUrl,
      text,
    })
  }
  return out
}

/** Prefer finding.url, then valid pages and legacy metadata.urls; http(s) only. */
export function citationUrlsForFinding(finding: ScoredFinding): string[] {
  const urls: string[] = []
  if (isHttpUrl(finding.url)) urls.push(new URL(finding.url).href)
  for (const page of citedPagesForFinding(finding)) {
    if (!urls.includes(page.url)) urls.push(page.url)
  }
  const metaUrls = finding.metadata?.urls
  if (Array.isArray(metaUrls)) {
    for (const candidate of metaUrls) {
      if (isHttpUrl(candidate)) {
        const safeUrl = new URL(candidate).href
        if (!urls.includes(safeUrl)) urls.push(safeUrl)
      }
    }
  }
  return urls
}

function publicIdentityContext(context: ResearchSubject["context"]): {
  companyDomain?: string
  searchHints?: string[]
} {
  if (!context) return {}
  const hints = Array.isArray(context.searchHints)
    ? context.searchHints
        .filter((hint): hint is string => typeof hint === "string")
        .map((hint) =>
          [...hint]
            .map((char) =>
              char.charCodeAt(0) < 32 || (char.charCodeAt(0) >= 127 && char.charCodeAt(0) <= 159)
                ? " "
                : char
            )
            .join("")
            .trim()
        )
        .filter(Boolean)
    : []
  return {
    ...(typeof context.companyDomain === "string" && context.companyDomain.trim()
      ? { companyDomain: context.companyDomain }
      : {}),
    ...(hints.length ? { searchHints: hints } : {}),
  }
}

/** Pure synthesis prompt for company/citation-aware summaries. */
export function buildSynthesisPrompt(
  subject: ResearchSubject,
  findings: ScoredFinding[],
  customPrompt?: string
): { system: string; user: string } {
  const identity = publicIdentityContext(subject.context)
  const identityBlock =
    Object.keys(identity).length > 0
      ? `Public identity context:\n${JSON.stringify(identity, null, 2)}\n\n`
      : "Identity context: none supplied\n\n"

  const evidence = findings
    .map((finding, index) => {
      const id = `F${index + 1}`
      const citations = citationUrlsForFinding(finding)
      const citationLine =
        citations.length > 0
          ? `Citations:\n${citations.map((url) => `- ${url}`).join("\n")}`
          : "Citations: none supplied by source"
      const header = [
        `### ${id}`,
        `Source: ${finding.sourceName} (${finding.sourceType})`,
        `Reliability: ${finding.reliabilityTier} / ${finding.reliabilityScore}`,
        citationLine,
      ]
      const pages = citedPagesForFinding(finding)
      if (pages.length > 0) {
        const pageBlocks = pages.map(
          (page, pageIndex) =>
            `#### Page ${pageIndex + 1}\nURL: ${page.url}\nTitle: ${page.title}\nPassage:\n${page.text}`
        )
        return [
          ...header,
          "Per-page evidence (attribute each claim only to the page that states it):",
          ...pageBlocks,
        ].join("\n")
      }
      return [
        ...header,
        "Page-level provenance unavailable; aggregate evidence only:",
        "Evidence:",
        finding.text,
      ].join("\n")
    })
    .join("\n\n")

  return {
    system:
      (customPrompt ?? DEFAULT_SYNTHESIS_PROMPT) +
      "\nDistinguish supported claims, inferences, and unknowns." +
      (Object.keys(identity).length > 0
        ? "\nJudge identity match against the supplied identity context as match, mismatch, or mixed."
        : "\nIdentity match is unknown when no identity context is supplied.") +
      "\nCite evidence using finding IDs and only the URLs supplied with each finding." +
      "\nWhen per-page evidence is supplied, attribute each claim only to the page that states it." +
      "\nDo not invent citations or identity facts." +
      JSON_SUFFIX,
    user:
      `Subject: ${subject.name}\n\n` +
      identityBlock +
      `Findings:\n${evidence}\n\n` +
      'Respond with JSON: { "summary": "..." }',
  }
}

export function parseSynthesisSummary(data: unknown): string {
  if (
    data &&
    typeof data === "object" &&
    "summary" in data &&
    typeof (data as { summary: unknown }).summary === "string"
  ) {
    return (data as { summary: string }).summary
  }
  throw new Error("Synthesis response missing required 'summary' string field")
}
