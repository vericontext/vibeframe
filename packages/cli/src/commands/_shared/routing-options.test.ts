/**
 * The routing flags of `vibe operation` and `vibe job submit`: no flag is
 * no routing member, the flags build the member and override the same
 * fields of `--routing`, and a bad value is the contract's own usage error
 * (`parseRouting`), so the CLI refuses what MCP and HTTP refuse, the same
 * way.
 */

import { describe, expect, it } from "vitest";

import { parseRouting } from "../../execution/routing.js";
import { buildRouting, routingLines } from "./routing-options.js";

describe("buildRouting", () => {
  it("gives no routing member when no routing flag is given", () => {
    expect(buildRouting({})).toEqual({});
  });

  it("builds the member from the flags, splitting --prefer on commas", () => {
    expect(buildRouting({ routingPolicy: "cheapest", execution: "cloud_only", maxCostUsd: "0.05" })).toEqual({
      routing: { policy: "cheapest", execution: "cloud_only", maxCostUsd: "0.05" },
    });
    expect(buildRouting({ prefer: "gemini, openai" })).toEqual({ routing: { prefer: ["gemini", "openai"] } });
  });

  it("takes the whole member from --routing and lets each flag override its field", () => {
    expect(buildRouting({ routing: '{"policy":"cheapest","execution":"any"}' })).toEqual({ routing: { policy: "cheapest", execution: "any" } });
    expect(buildRouting({ routing: '{"policy":"cheapest","execution":"any","maxCostUsd":"1"}', execution: "prefer_local", maxCostUsd: "0.2" })).toEqual({
      routing: { policy: "cheapest", execution: "prefer_local", maxCostUsd: "0.2" },
    });
    expect(buildRouting({ routing: "{}" })).toEqual({ routing: {} });
  });

  it("refuses a bad value with the usage error parseRouting gives", () => {
    const cases: Array<[Parameters<typeof buildRouting>[0], unknown]> = [
      [{ routingPolicy: "fastest" }, { policy: "fastest" }],
      [{ execution: "edge" }, { execution: "edge" }],
      [{ maxCostUsd: "5e-2" }, { maxCostUsd: "5e-2" }],
      [{ prefer: "grok,,gemini" }, { prefer: ["grok", "", "gemini"] }],
      [{ routing: '{"quality":"best"}' }, { quality: "best" }],
      [{ routing: '"cheapest"' }, "cheapest"],
      [{ routing: '{"policy":"cheapest"}', prefer: "grok" }, { policy: "cheapest", prefer: ["grok"] }],
    ];
    for (const [flags, member] of cases) {
      const built = buildRouting(flags);
      const parsed = parseRouting(member);
      if (!("failure" in built) || !("failure" in parsed)) throw new Error(`expected ${JSON.stringify(flags)} to be refused`);
      expect(built.failure.code).toBe("USAGE_ERROR");
      expect(built.failure).toEqual(parsed.failure);
    }
  });

  it("takes the values --stdin merges: routing as an object and prefer as a list", () => {
    expect(buildRouting({ routing: { policy: "cheapest", execution: "cloud_only" } })).toEqual({ routing: { policy: "cheapest", execution: "cloud_only" } });
    expect(buildRouting({ prefer: ["grok", "gemini"] })).toEqual({ routing: { prefer: ["grok", "gemini"] } });
    const numeric = buildRouting({ maxCostUsd: 0.05 });
    const parsed = parseRouting({ maxCostUsd: 0.05 });
    if (!("failure" in numeric) || !("failure" in parsed)) throw new Error("expected a numeric maxCostUsd to be refused");
    expect(numeric.failure).toEqual(parsed.failure);
  });

  it("refuses --routing that is not JSON as a usage error", () => {
    const built = buildRouting({ routing: "{policy:cheapest}" });
    if (!("failure" in built)) throw new Error("expected a refusal");
    expect(built.failure.code).toBe("USAGE_ERROR");
    expect(built.failure.error).toMatch(/^--routing is not valid JSON/);
  });
});

describe("routingLines", () => {
  it("prints the winner, the rule and one line per candidate that is not eligible", () => {
    const estimate = { status: "estimated" as const, usd: "0.01", basis: "catalog", source: "test" };
    const lines = routingLines({
      version: "1",
      operation: "image.generate",
      requested: { provider: null, model: null },
      policy: "cheapest",
      placement: { requested: null, policyLocalOnly: false, effective: "any" },
      candidates: [
        { provider: "a", model: "a-1", location: "remote", estimate, eligible: true, reason: { code: "eligible", message: "Can run the request." } },
        { provider: "b", model: "b-1", location: "remote", estimate: null, eligible: false, reason: { code: "missing_key", message: "No key." } },
        { provider: "mock", model: null, location: "local", estimate: null, eligible: false, reason: { code: "named_only", message: "Named only." } },
      ],
      winner: { provider: "a", model: "a-1", location: "remote" },
      rule: "cheapest: the lowest catalog estimate",
    });
    expect(lines).toEqual([
      "  routing cheapest, placement any: a/a-1, remote",
      "    rule cheapest: the lowest catalog estimate",
      "    b: missing_key: No key.",
      "    mock: named_only: Named only.",
    ]);
  });
});
