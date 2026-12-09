import { applyReaction, summarize, type ReactionMap } from "../reactions";

describe("reactions", () => {
  it("adds, changes and removes a person's reaction", () => {
    let m: ReactionMap = new Map();
    m = applyReaction(m, "m1", "a", "❤️");
    m = applyReaction(m, "m1", "b", "❤️");
    m = applyReaction(m, "m1", "a", "🔥");
    expect(summarize(m.get("m1"), "a").map((s) => [s.emoji, s.count, s.mine])).toEqual([
      ["❤️", 1, false],
      ["🔥", 1, true],
    ]);
    m = applyReaction(m, "m1", "a", null);
    m = applyReaction(m, "m1", "b", null);
    expect(m.has("m1")).toBe(false);
  });

  it("orders by count, then by the picker's order", () => {
    let m: ReactionMap = new Map();
    for (const [u, e] of [["a", "😂"], ["b", "👍"], ["c", "👍"], ["d", "❤️"]] as const) m = applyReaction(m, "x", u, e);
    expect(summarize(m.get("x"), undefined).map((s) => s.emoji)).toEqual(["👍", "❤️", "😂"]);
  });

  it("does not change the previous map", () => {
    const a: ReactionMap = new Map();
    const b = applyReaction(a, "m", "u", "👍");
    expect(a.size).toBe(0);
    expect(b.size).toBe(1);
  });
});
