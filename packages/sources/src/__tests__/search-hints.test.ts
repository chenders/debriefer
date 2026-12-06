import { describe, expect, it } from "vitest"
import { publicSearchHints } from "../shared/search-hints.js"

describe("publicSearchHints", () => {
  it("ignores malformed context and non-string entries", () => {
    expect(publicSearchHints({ id: "1", name: "Example" })).toEqual([])
    expect(
      publicSearchHints({ id: "1", name: "Example", context: { searchHints: "wrong" } })
    ).toEqual([])
    expect(
      publicSearchHints({
        id: "1",
        name: "Example",
        context: { searchHints: [null, 1, "  Company\nname  ", "\u007f"] },
      })
    ).toEqual(["Company name"])
  })

  it("bounds input count and length for library callers", () => {
    expect(
      publicSearchHints({
        id: "1",
        name: "Example",
        context: {
          searchHints: [...Array.from({ length: 8 }, () => "x".repeat(500)), "ignored"],
        },
      })
    ).toEqual(Array.from({ length: 8 }, () => "x".repeat(120)))
  })
})
