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
        context: { searchHints: [null, 1, "  Company\nname  ", "\u007f", "\u0081"] },
      })
    ).toEqual(["Company name"])
  })

  it("preserves Unicode boundaries and repairs malformed hints", () => {
    const hints = publicSearchHints({
      id: "1",
      name: "Example",
      context: { searchHints: ["x".repeat(119) + "😀tail", "broken\ud800"] },
    })
    expect(hints).toEqual(["x".repeat(119) + "😀", "broken\ufffd"])
    expect(() => hints.map(encodeURIComponent)).not.toThrow()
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
