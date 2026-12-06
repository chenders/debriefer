/**
 * Source registry — maps category names to source factory functions.
 *
 * Provides a structured way to create source instances by category,
 * used by route handlers to select which sources to run. Each created
 * source is paired with its category for downstream filtering/logging.
 */

import type { BaseResearchSource, ResearchSubject, BaseSourceOptions } from "@debriefer/core"
import type { AIDefaults } from "@debriefer/ai"
import {
  type WebSearchOptions,
  // Structured
  wikidata,
  wikipedia,
  // News
  apNews,
  bbcNews,
  reuters,
  npr,
  independent,
  telegraph,
  washingtonPost,
  laTimes,
  time,
  newYorker,
  pbs,
  britannica,
  rollingStone,
  smithsonian,
  nationalGeographic,
  historyCom,
  tcm,
  allMusic,
  people,
  biographyCom,
  guardian,
  nytimes,
  // Search
  googleSearch,
  bingSearch,
  braveSearch,
  duckduckgoSearch,
  // Books
  googleBooks,
  openLibrary,
  // Archives
  chroniclingAmerica,
  trove,
  europeana,
  internetArchive,
  // Obituary
  legacy,
  findAGrave,
} from "@debriefer/sources"

export type SourceFactory = (options?: BaseSourceOptions) => BaseResearchSource<ResearchSubject>

/**
 * Maps category names to arrays of source factory functions.
 * This is the single source of truth — SourceCategory and VALID_CATEGORIES
 * are both derived from this object's keys via `keyof typeof`.
 */
const SOURCE_CATEGORIES_DEF = {
  structured: [wikidata, wikipedia],
  news: [
    apNews,
    bbcNews,
    reuters,
    npr,
    independent,
    telegraph,
    washingtonPost,
    laTimes,
    time,
    newYorker,
    pbs,
    britannica,
    rollingStone,
    smithsonian,
    nationalGeographic,
    historyCom,
    tcm,
    allMusic,
    people,
    biographyCom,
    guardian,
    nytimes,
  ],
  search: [googleSearch, bingSearch, braveSearch, duckduckgoSearch],
  books: [googleBooks, openLibrary],
  archives: [chroniclingAmerica, trove, europeana, internetArchive],
  obituary: [legacy, findAGrave],
} satisfies Record<string, SourceFactory[]>

/** Valid source category names — derived from SOURCE_CATEGORIES keys. */
export type SourceCategory = keyof typeof SOURCE_CATEGORIES_DEF

/** Public reference to the category map. */
export const SOURCE_CATEGORIES: Record<SourceCategory, SourceFactory[]> = SOURCE_CATEGORIES_DEF

/** Runtime list of valid categories — derived from SOURCE_CATEGORIES keys. */
export const VALID_CATEGORIES = Object.keys(SOURCE_CATEGORIES) as SourceCategory[]

/** Inject only supported callbacks, sharing the same routed client as synthesis. */
function createSource(
  factory: SourceFactory,
  ai?: AIDefaults
): BaseResearchSource<ResearchSubject> {
  if (!ai?.isAvailable) return factory()
  const options = { confidenceScorer: ai.confidenceScorer }
  if (factory === wikipedia) {
    return wikipedia({ ...options, asyncSectionFilter: ai.sectionFilter })
  }
  const searchOptions: WebSearchOptions = { ...options, linkSelector: ai.linkSelector }
  if (factory === googleSearch) return googleSearch(searchOptions)
  if (factory === bingSearch) return bingSearch(searchOptions)
  if (factory === braveSearch) return braveSearch(searchOptions)
  if (factory === duckduckgoSearch) return duckduckgoSearch(searchOptions)
  return factory(options)
}

/**
 * Creates source instances for the given categories, each paired with
 * its category name. If no categories are specified, creates sources
 * from all categories. Unknown category names are silently ignored.
 */
export function createSourcesWithCategory(
  categories?: string[],
  ai?: AIDefaults
): { source: BaseResearchSource<ResearchSubject>; category: SourceCategory }[] {
  const selected = categories ?? VALID_CATEGORIES
  return selected.flatMap((category) => {
    if (!Object.hasOwn(SOURCE_CATEGORIES, category)) return []
    const validCategory = category as SourceCategory
    const factories = SOURCE_CATEGORIES[validCategory]
    return factories.map((factory: SourceFactory) => ({
      source: createSource(factory, ai),
      category: validCategory,
    }))
  })
}
