/**
 * The user config that names local endpoints is read and parsed once per
 * change of the file, not on every capability lookup: the runtime asks for
 * capabilities on every scheduling pass, for every job.
 */

import { mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  return { ...actual, readFileSync: vi.fn(actual.readFileSync) };
});

const { readUserConfigFile } = await import("./local-endpoints.js");

let dir: string;
let file: string;
const readsOf = (path: string) => vi.mocked(readFileSync).mock.calls.filter(([target]) => target === path).length;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "vibe-local-endpoints-"));
  file = join(dir, "config.yaml");
  vi.mocked(readFileSync).mockClear();
});

afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe("readUserConfigFile", () => {
  it("parses the file once while it does not change, and again after it changes", () => {
    writeFileSync(file, "localEndpoints:\n  image: http://127.0.0.1:7860\n");
    for (let i = 0; i < 5; i++) {
      expect(readUserConfigFile([file])).toMatchObject({ localEndpoints: { image: "http://127.0.0.1:7860" } });
    }
    expect(readsOf(file)).toBe(1);

    writeFileSync(file, "localEndpoints:\n  image: http://127.0.0.1:9001\n");
    const later = new Date(Date.now() + 5_000);
    utimesSync(file, later, later);
    expect(readUserConfigFile([file])).toMatchObject({ localEndpoints: { image: "http://127.0.0.1:9001" } });
    expect(readsOf(file)).toBe(2);
  });

  it("gives null when no file exists, and sees one created later", () => {
    expect(readUserConfigFile([file])).toBeNull();
    writeFileSync(file, "localEndpoints:\n  image: http://localhost:7860\n");
    expect(readUserConfigFile([file])).toMatchObject({ localEndpoints: { image: "http://localhost:7860" } });
  });

  it("throws on a file that is not valid YAML, every time", () => {
    writeFileSync(file, "localEndpoints: [unclosed\n");
    expect(() => readUserConfigFile([file])).toThrow();
    expect(() => readUserConfigFile([file])).toThrow();
  });
});
