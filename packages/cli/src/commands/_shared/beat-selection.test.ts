import { describe, expect, it } from "vitest";

import { selectBeats } from "./beat-selection.js";

const beats = ["hook", "b2", "b3", "b4", "b5", "close"].map((id) => ({ id }));
const ids = (selection: string | undefined) => {
  const result = selectBeats(beats, selection);
  return result.error ?? result.beats.map((beat) => beat.id).join(",");
};

describe("selectBeats", () => {
  it("selects every beat when nothing is named", () => {
    expect(ids(undefined)).toBe("hook,b2,b3,b4,b5,close");
    expect(ids("  ")).toBe("hook,b2,b3,b4,b5,close");
  });

  it("selects one beat, or several in storyboard order, each once", () => {
    expect(ids("b3")).toBe("b3");
    expect(ids("close, hook")).toBe("hook,close");
    expect(ids("b3,b3,b2")).toBe("b2,b3");
  });

  it("selects inclusive ranges, open at either end, mixed with ids", () => {
    expect(ids("b2..b4")).toBe("b2,b3,b4");
    expect(ids("b5..")).toBe("b5,close");
    expect(ids("..b2")).toBe("hook,b2");
    expect(ids("hook,b3..b4,close")).toBe("hook,b3,b4,close");
    expect(ids("b3..b3")).toBe("b3");
  });

  it("names what is wrong", () => {
    expect(ids("nope")).toBe('Beat "nope" not found. Available: hook, b2, b3, b4, b5, close');
    expect(ids("b2..nope")).toMatch(/^Beat "nope" not found/);
    expect(ids("b4..b2")).toBe('Beat range "b4..b2" runs backwards: b4 comes after b2 in the storyboard.');
    expect(ids("a..b..c")).toBe('Invalid beat range "a..b..c". Use first..last.');
  });
});
