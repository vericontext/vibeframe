import { describe, expect, it } from "vitest";

import { forces, parseForce } from "./build-force.js";

describe("build force", () => {
  it("parses the bare flag, a list, and refuses unknown kinds", () => {
    expect(parseForce(undefined)).toBe(false);
    expect(parseForce(true)).toBe(true);
    expect(parseForce("video")).toEqual(["video"]);
    expect(parseForce(" keyframe , Video ")).toEqual(["keyframe", "video"]);
    expect(() => parseForce("video,clips")).toThrow(/Unknown asset for --force: clips/);
  });

  it("forces everything for true and only the listed kinds for a list", () => {
    expect(forces(true, "music")).toBe(true);
    expect(forces(false, "video")).toBe(false);
    expect(forces(["video"], "video")).toBe(true);
    expect(forces(["video"], "keyframe")).toBe(false);
  });
});
