/**
 * Tests for the server source registry.
 *
 * Verifies category mapping, source creation with category tagging,
 * category filtering, and graceful handling of unknown category names.
 */

import { describe, it, expect, vi } from "vitest"
import type { AIDefaults } from "@debriefer/ai"
import {
  SOURCE_CATEGORIES,
  VALID_CATEGORIES,
  createSourcesWithCategory,
} from "../source-registry.js"

// ============================================================================
// SOURCE_CATEGORIES structure
// ============================================================================

describe("SOURCE_CATEGORIES", () => {
  it("has exactly 6 categories", () => {
    expect(Object.keys(SOURCE_CATEGORIES)).toHaveLength(6)
  })

  it("contains expected category names", () => {
    const expected = ["structured", "news", "search", "books", "archives", "obituary"]
    expect(Object.keys(SOURCE_CATEGORIES).sort()).toEqual(expected.sort())
  })

  it("VALID_CATEGORIES matches SOURCE_CATEGORIES keys", () => {
    expect(VALID_CATEGORIES.sort()).toEqual(Object.keys(SOURCE_CATEGORIES).sort())
  })

  it("every category has at least one factory", () => {
    for (const [name, factories] of Object.entries(SOURCE_CATEGORIES)) {
      expect(factories.length, `${name} should have factories`).toBeGreaterThan(0)
    }
  })
})

// ============================================================================
// createSourcesWithCategory
// ============================================================================

describe("createSourcesWithCategory", () => {
  it("injects routed callbacks into Wikipedia and search source contracts", () => {
    const ai: AIDefaults = {
      isAvailable: true,
      sectionFilter: vi.fn(),
      confidenceScorer: vi.fn(),
      linkSelector: vi.fn(),
      personValidator: vi.fn(),
    }
    const sources = createSourcesWithCategory(["structured", "search"], ai)
    const wiki = sources.find(({ source }) => source.type === "wikipedia")!.source as unknown as {
      asyncSectionFilter: AIDefaults["sectionFilter"]
      options: { confidenceScorer: AIDefaults["confidenceScorer"] }
    }
    expect(wiki.asyncSectionFilter).toBe(ai.sectionFilter)
    expect(wiki.options.confidenceScorer).toBe(ai.confidenceScorer)
    for (const { source, category } of sources) {
      if (category !== "search") continue
      const search = source as unknown as { linkSelector: AIDefaults["linkSelector"] }
      expect(search.linkSelector).toBe(ai.linkSelector)
    }
  })

  it("returns all sources when no categories specified", () => {
    const results = createSourcesWithCategory()
    const totalFactories = Object.values(SOURCE_CATEGORIES).reduce(
      (sum, arr) => sum + arr.length,
      0
    )
    expect(results).toHaveLength(totalFactories)
  })

  it("filters by category", () => {
    const results = createSourcesWithCategory(["structured"])
    expect(results).toHaveLength(SOURCE_CATEGORIES.structured.length)
    for (const r of results) {
      expect(r.category).toBe("structured")
    }
  })

  it("pairs each source with its category", () => {
    const results = createSourcesWithCategory(["books"])
    for (const r of results) {
      expect(r.category).toBe("books")
      expect(r.source).toHaveProperty("name")
      expect(r.source).toHaveProperty("type")
    }
  })

  it("ignores unknown categories", () => {
    const results = createSourcesWithCategory(["structured", "nonexistent"])
    expect(results).toHaveLength(SOURCE_CATEGORIES.structured.length)
  })

  it("returns empty array when all categories are unknown", () => {
    const results = createSourcesWithCategory(["nonexistent", "also-fake"])
    expect(results).toHaveLength(0)
  })

  it("combines multiple valid categories", () => {
    const results = createSourcesWithCategory(["structured", "books"])
    const expected = SOURCE_CATEGORIES.structured.length + SOURCE_CATEGORIES.books.length
    expect(results).toHaveLength(expected)
  })
})
