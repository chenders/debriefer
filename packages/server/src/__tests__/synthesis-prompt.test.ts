import { describe, expect, it } from "vitest"
import { ReliabilityTier, type ScoredFinding } from "@debriefer/core"
import {
  buildSynthesisPrompt,
  citationUrlsForFinding,
  citedPagesForFinding,
} from "../synthesis-prompt.js"

function finding(overrides: Partial<ScoredFinding> = {}): ScoredFinding {
  return {
    text: "AuraOne was founded in 2019 in Berlin.",
    confidence: 0.9,
    costUsd: 0,
    url: "https://example.com/about",
    metadata: {
      urls: ["https://example.com/about", "javascript:alert(1)", "https://news.example.org/a"],
    },
    sourceType: "wikipedia",
    sourceName: "Wikipedia",
    reliabilityTier: ReliabilityTier.SECONDARY_COMPILATION,
    reliabilityScore: 0.85,
    ...overrides,
  }
}

describe("citationUrlsForFinding", () => {
  it("prefers the finding URL and keeps only unique http(s) metadata URLs", () => {
    expect(citationUrlsForFinding(finding())).toEqual([
      "https://example.com/about",
      "https://news.example.org/a",
    ])
  })

  it("falls back to metadata URLs and rejects unsafe values", () => {
    const urls = citationUrlsForFinding(
      finding({
        url: undefined,
        metadata: {
          urls: [
            "file:///tmp/x",
            "https://example:example@example.com/a",
            "https://ok.example.com/a",
          ],
        },
      })
    )
    expect(urls).toEqual(["https://ok.example.com/a"])
  })

  it("includes page-only citations in the allowed URL list", () => {
    expect(
      citationUrlsForFinding(
        finding({
          url: undefined,
          metadata: {
            pages: [{ url: "https://example.com/page", title: "Page", text: "Passage" }],
          },
        })
      )
    ).toEqual(["https://example.com/page"])
  })

  it("tolerates missing metadata", () => {
    expect(citationUrlsForFinding(finding({ url: undefined, metadata: undefined }))).toEqual([])
  })
})

describe("citedPagesForFinding", () => {
  it("keeps ordered pages and drops malformed entries", () => {
    const pages = citedPagesForFinding(
      finding({
        metadata: {
          pages: [
            { url: "https://example.com/a", title: "A", text: "Alpha passage" },
            { url: "javascript:alert(1)", title: "Bad", text: "nope" },
            { url: "https://EXAMPLE.com/a", title: "Dup", text: "Alpha passage" },
            { url: "https://example.com/a", title: "A again", text: "Another passage" },
            { url: "https://example.com/b", title: "", text: "missing title" },
            { url: "https://example.com/c", title: "C", text: "   " },
            "not-an-object",
            { url: "https://example.com/d", title: "D", text: "Delta passage" },
          ],
        },
      })
    )
    expect(pages).toEqual([
      { url: "https://example.com/a", title: "A", text: "Alpha passage" },
      { url: "https://example.com/a", title: "A again", text: "Another passage" },
      { url: "https://example.com/b", title: "https://example.com/b", text: "missing title" },
      { url: "https://example.com/d", title: "D", text: "Delta passage" },
    ])
  })

  it("returns nothing for absent or non-array pages", () => {
    expect(citedPagesForFinding(finding({ metadata: undefined }))).toEqual([])
    expect(citedPagesForFinding(finding({ metadata: { pages: "nope" } }))).toEqual([])
  })
})

describe("buildSynthesisPrompt page provenance", () => {
  it.each([{ searchHints: [] }, { searchHints: ["\u0001\u007f"] }, { searchHints: ["\u0081"] }])(
    "marks unusable hint-only context unknown: %j",
    ({ searchHints }) => {
      const prompt = buildSynthesisPrompt({ id: "1", name: "Solo", context: { searchHints } }, [
        finding(),
      ])
      expect(prompt.user).toContain("Identity context: none supplied")
      expect(prompt.system).toContain("Identity match is unknown")
      expect(prompt.system).not.toContain("as match, mismatch, or mixed")
    }
  )
  it("rejects raw whitespace citations across legacy and page URL paths", () => {
    const item = finding({
      url: "https://example.com/\ninjected",
      metadata: {
        urls: [" https://example.com/a", "https://example.com/\tb"],
        pages: [
          { url: "https://example.com/\rpage", title: "bad", text: "bad" },
          { url: "https://EXAMPLE.com/safe", title: "", text: "untitled evidence" },
        ],
      },
    })
    expect(citationUrlsForFinding(item)).toEqual(["https://example.com/safe"])
    const prompt = buildSynthesisPrompt({ id: "1", name: "Solo" }, [item])
    expect(prompt.user).toContain("Title: https://example.com/safe\nPassage:\nuntitled evidence")
    expect(prompt.user).not.toContain("injected")
    expect(prompt.system).toContain("Identity match is unknown")
  })
  it("maps two pages to their own exact passage and URL", () => {
    const prompt = buildSynthesisPrompt({ id: "1", name: "Solo" }, [
      finding({
        text: "Alpha passage\n\n---\n\nDelta passage",
        metadata: {
          urls: ["https://example.com/a", "https://example.com/d"],
          pages: [
            { url: "https://example.com/a", title: "Alpha", text: "Alpha passage" },
            { url: "https://example.com/d", title: "Delta", text: "Delta passage" },
          ],
        },
      }),
    ])
    expect(prompt.user).toContain(
      "#### Page 1\nURL: https://example.com/a\nTitle: Alpha\nPassage:\nAlpha passage"
    )
    expect(prompt.user).toContain(
      "#### Page 2\nURL: https://example.com/d\nTitle: Delta\nPassage:\nDelta passage"
    )
    expect(prompt.user).toContain("attribute each claim only to the page that states it")
    expect(prompt.user).not.toContain("Page-level provenance unavailable")
    expect(prompt.system).toContain("attribute each claim only to the page that states it.")
  })

  it("falls back to aggregate evidence when pages are missing or malformed", () => {
    const prompt = buildSynthesisPrompt({ id: "1", name: "Solo" }, [
      finding({ metadata: { urls: ["https://example.com/a"], pages: [{ url: "nope" }] } }),
      finding({ metadata: undefined }),
    ])
    expect(prompt.user.match(/Page-level provenance unavailable/g)?.length).toBe(2)
    expect(prompt.user).toContain("aggregate evidence only")
    expect(prompt.user).toContain("AuraOne was founded in 2019 in Berlin.")
  })
})

describe("buildSynthesisPrompt", () => {
  it("numbers findings and includes citations and identity primitives", () => {
    const prompt = buildSynthesisPrompt(
      {
        id: "aura",
        name: "AuraOne",
        context: {
          companyDomain: "example.com",
          searchHints: ["AuraOne GmbH"],
          nested: { secret: "dropped" },
          privateNote: "not-public",
        },
      },
      [finding()]
    )

    expect(prompt.user).toContain("### F1")
    expect(prompt.user).toContain("Source: Wikipedia (wikipedia)")
    expect(prompt.user).toContain(`Reliability: ${ReliabilityTier.SECONDARY_COMPILATION} / 0.85`)
    expect(prompt.user).toContain("- https://example.com/about")
    expect(prompt.user).toContain("- https://news.example.org/a")
    expect(prompt.user).toContain('"companyDomain": "example.com"')
    expect(prompt.user).toContain('"searchHints": [')
    expect(prompt.user).toContain("AuraOne GmbH")
    expect(prompt.user).not.toContain("not-public")
    expect(prompt.user).not.toContain("dropped")
    expect(prompt.user).not.toContain("javascript:")
    expect(prompt.system).toContain("Distinguish supported claims, inferences, and unknowns.")
    expect(prompt.system).toContain("identity match")
    expect(prompt.system).toContain('"summary"')
    expect(prompt.user).toContain('Respond with JSON: { "summary": "..." }')
  })

  it("marks findings without supplied URLs and keeps the custom prompt", () => {
    const prompt = buildSynthesisPrompt(
      { id: "1", name: "Solo" },
      [finding({ url: undefined, metadata: undefined })],
      "Custom instruction."
    )
    expect(prompt.user).toContain("Citations: none supplied by source")
    expect(prompt.user).toContain("Identity context: none supplied")
    expect(prompt.system.startsWith("Custom instruction.")).toBe(true)
  })

  it("shows every finding in order for multi-source evidence", () => {
    const prompt = buildSynthesisPrompt({ id: "1", name: "Solo" }, [
      finding(),
      finding({ sourceName: "Reuters", sourceType: "reuters", text: "Liverpool shifts." }),
    ])
    expect(prompt.user.indexOf("### F1")).toBeLessThan(prompt.user.indexOf("### F2"))
    expect(prompt.user).toContain("Liverpool shifts.")
  })
})
