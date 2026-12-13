/**
 * The routing rules over synthetic candidates (no descriptor, catalog or
 * network): the request member's parser, every placement value, the
 * preference order, the cheapest rule with its tie-break and unpriced
 * candidates, the maximum cost, the mock provider that runs only when
 * named, the stricter of request placement and policy, and determinism.
 */

import { describe, expect, it } from "vitest";

import type { CostEstimate } from "../policy/accounting.js";
import type { Location } from "./contract.js";
import { decideRouting, effectivePlacement, parseRouting, unlistedPreference, type RoutingCandidateInput, type RoutingInputs, type RoutingRequest } from "./routing.js";

const priced = (usd: string): CostEstimate => ({ status: "estimated", usd, basis: "catalog", source: "catalog:test" });
const unpriced: CostEstimate = { status: "unknown", basis: "none", source: "catalog:test" };
const free: CostEstimate = { status: "estimated", usd: "0.00", basis: "none", source: "local:test" };

function candidate(provider: string, location: Location, estimate: CostEstimate | null, extra: Partial<RoutingCandidateInput> = {}): RoutingCandidateInput {
  return { provider, model: `${provider}-model`, location, mock: false, estimate, problem: null, ...extra };
}

/** Three cloud providers at different prices, one local backend, and the mock provider, in descriptor order. */
const CANDIDATES: RoutingCandidateInput[] = [
  candidate("alpha", "remote", priced("0.20")),
  candidate("beta", "remote", priced("0.03")),
  candidate("gamma", "remote", priced("0.05")),
  candidate("box", "local", free),
  { provider: "mock", model: null, location: "local", mock: true, estimate: free, problem: null },
];

function inputs(routing: RoutingRequest | null, extra: Partial<RoutingInputs> = {}): RoutingInputs {
  return {
    operation: "image.generate",
    requested: { provider: null, model: null },
    routing,
    policyLocalOnly: false,
    candidates: CANDIDATES,
    defaultOrder: ["alpha", "beta", "gamma"],
    ...extra,
  };
}

const reasons = (decision: ReturnType<typeof decideRouting>) => Object.fromEntries(decision.candidates.map((c) => [c.provider, c.reason.code]));

describe("parseRouting", () => {
  it("accepts every known member and value", () => {
    expect(parseRouting({ policy: "cheapest", execution: "prefer_local", maxCostUsd: "0.05" })).toEqual({
      routing: { policy: "cheapest", execution: "prefer_local", maxCostUsd: "0.05" },
    });
    expect(parseRouting({ prefer: ["beta", "alpha"] })).toEqual({ routing: { prefer: ["beta", "alpha"] } });
    expect(parseRouting({})).toEqual({ routing: {} });
  });

  it.each([
    ["a non-object", "cheapest"],
    ["an array", ["cheapest"]],
    ["null", null],
    ["an unknown member", { policy: "cheapest", quality: "best" }],
    ["an unknown policy", { policy: "fastest" }],
    ["an unknown placement", { execution: "edge" }],
    ["prefer that is not a list", { prefer: "beta" }],
    ["an empty prefer list", { prefer: [] }],
    ["a non-string prefer entry", { prefer: ["beta", 7] }],
    ["a repeated prefer entry", { prefer: ["beta", "beta"] }],
    ["a float maxCostUsd", { maxCostUsd: 0.05 }],
    ["an exponent maxCostUsd", { maxCostUsd: "5e-2" }],
    ["a negative maxCostUsd", { maxCostUsd: "-1" }],
    ["prefer with cheapest", { policy: "cheapest", prefer: ["beta"] }],
    ["preference without prefer", { policy: "preference" }],
  ])("refuses %s as a usage error", (_what, value) => {
    const parsed = parseRouting(value);
    if (!("failure" in parsed)) throw new Error("expected a refusal");
    expect(parsed.failure.code).toBe("USAGE_ERROR");
  });

  it("refuses a prefer entry the operation does not list", () => {
    expect(unlistedPreference("image.generate", { prefer: ["beta", "nope"] }, ["alpha", "beta"])?.code).toBe("USAGE_ERROR");
    expect(unlistedPreference("image.generate", { prefer: ["beta"] }, ["alpha", "beta"])).toBeUndefined();
  });
});

describe("decideRouting", () => {
  it("cheapest picks the lowest estimate and lists every candidate with its reason", () => {
    const decision = decideRouting(inputs({ policy: "cheapest", execution: "cloud_only" }));
    expect(decision.winner).toEqual({ provider: "beta", model: "beta-model", location: "remote" });
    expect(decision.policy).toBe("cheapest");
    expect(decision.candidates.map((c) => c.provider)).toEqual(["alpha", "beta", "gamma", "box", "mock"]);
    expect(reasons(decision)).toEqual({ alpha: "eligible", beta: "eligible", gamma: "eligible", box: "placement", mock: "named_only" });
    expect(decision.rule).toMatch(/^cheapest/);
  });

  it("cheapest breaks a tie by descriptor order", () => {
    const tied = [candidate("alpha", "remote", priced("0.05")), candidate("beta", "remote", priced("0.050")), candidate("gamma", "remote", priced("0.06"))];
    expect(decideRouting(inputs({ policy: "cheapest" }, { candidates: tied })).winner?.provider).toBe("alpha");
    expect(decideRouting(inputs({ policy: "cheapest" }, { candidates: [tied[1], tied[0]] })).winner?.provider).toBe("beta");
  });

  it("cheapest ranks an unpriced candidate after every priced one, and runs it when it is the only one", () => {
    const list = [candidate("alpha", "remote", unpriced), candidate("beta", "remote", priced("9.00"))];
    expect(decideRouting(inputs({ policy: "cheapest" }, { candidates: list })).winner?.provider).toBe("beta");
    expect(decideRouting(inputs({ policy: "cheapest" }, { candidates: [list[0]] })).winner?.provider).toBe("alpha");
  });

  it("a policy refusal found by the caller's checks makes the candidate ineligible with its rule", () => {
    const denied = candidate("beta", "remote", priced("0.03"), { problem: { code: "policy", message: "unpriced work is refused", rule: "unknown_cost" } });
    const decision = decideRouting(inputs({ policy: "cheapest" }, { candidates: [CANDIDATES[0], denied, CANDIDATES[2]] }));
    expect(decision.winner?.provider).toBe("gamma");
    expect(decision.candidates[1]).toMatchObject({ eligible: false, reason: { code: "policy", rule: "unknown_cost" } });
  });

  it("maxCostUsd excludes candidates above it or with no price", () => {
    const list = [candidate("alpha", "remote", priced("0.20")), candidate("beta", "remote", unpriced), candidate("gamma", "remote", priced("0.05"))];
    const decision = decideRouting(inputs({ policy: "cheapest", maxCostUsd: "0.10" }, { candidates: list }));
    expect(reasons(decision)).toEqual({ alpha: "over_max_cost", beta: "unknown_cost", gamma: "eligible" });
    expect(decision.winner?.provider).toBe("gamma");
    expect(decision.maxCostUsd).toBe("0.10");
    // The limit is inclusive.
    expect(decideRouting(inputs({ maxCostUsd: "0.05" }, { candidates: list })).winner?.provider).toBe("gamma");
  });

  it("preference picks the first eligible provider in the stated order and marks the rest not_requested", () => {
    const decision = decideRouting(inputs({ prefer: ["gamma", "alpha"] }));
    expect(decision.policy).toBe("preference");
    expect(decision.winner?.provider).toBe("gamma");
    expect(reasons(decision)).toMatchObject({ beta: "not_requested", box: "not_requested", mock: "named_only" });

    const gammaDown = CANDIDATES.map((c) => (c.provider === "gamma" ? { ...c, problem: { code: "missing_key" as const, message: "no key" } } : c));
    expect(decideRouting(inputs({ prefer: ["gamma", "alpha"] }, { candidates: gammaDown })).winner?.provider).toBe("alpha");
  });

  it("the mock provider runs only when named: by the request, or in a preference order", () => {
    expect(decideRouting(inputs({ execution: "local_only" }, { candidates: [CANDIDATES[0], CANDIDATES[4]] })).winner).toBeNull();
    expect(decideRouting(inputs({ prefer: ["mock"] })).winner?.provider).toBe("mock");
    const named = decideRouting(inputs(null, { requested: { provider: "mock", model: null } }));
    expect(named.winner?.provider).toBe("mock");
    expect(reasons(named)).toMatchObject({ alpha: "not_requested", mock: "eligible" });
  });

  describe("placement", () => {
    it("local_only excludes remote candidates", () => {
      const decision = decideRouting(inputs({ policy: "cheapest", execution: "local_only" }));
      expect(decision.winner?.provider).toBe("box");
      expect(reasons(decision)).toMatchObject({ alpha: "placement", beta: "placement", gamma: "placement", box: "eligible" });
      expect(decision.placement).toEqual({ requested: "local_only", policyLocalOnly: false, effective: "local_only" });
    });

    it("cloud_only excludes local candidates", () => {
      const decision = decideRouting(inputs({ execution: "cloud_only" }));
      expect(decision.winner?.provider).toBe("alpha");
      expect(reasons(decision)).toMatchObject({ box: "placement" });
    });

    it("prefer_local uses the local side when it has an eligible candidate, and says so", () => {
      const decision = decideRouting(inputs({ policy: "cheapest", execution: "prefer_local" }));
      expect(decision.winner?.provider).toBe("box");
      expect(decision.placementFallback).toBe(false);
      // The cloud candidates stay eligible; they were not needed.
      expect(reasons(decision)).toMatchObject({ beta: "eligible" });
    });

    it("prefer_local falls back to the cloud only when no local candidate is eligible", () => {
      const boxDown = CANDIDATES.map((c) => (c.provider === "box" ? { ...c, problem: { code: "backend_unavailable" as const, message: "endpoint down" } } : c));
      const decision = decideRouting(inputs({ policy: "cheapest", execution: "prefer_local" }, { candidates: boxDown }));
      expect(decision.winner?.provider).toBe("beta");
      expect(decision.placementFallback).toBe(true);
      expect(decision.rule).toMatch(/no local candidate was eligible/);
    });

    it("prefer_cloud uses the cloud side first and falls back to local only when it has none", () => {
      expect(decideRouting(inputs({ policy: "cheapest", execution: "prefer_cloud" })).winner?.provider).toBe("beta");
      const noKeys = CANDIDATES.map((c) => (c.location === "remote" ? { ...c, problem: { code: "missing_key" as const, message: "no key" } } : c));
      const decision = decideRouting(inputs({ policy: "cheapest", execution: "prefer_cloud" }, { candidates: noKeys }));
      expect(decision.winner?.provider).toBe("box");
      expect(decision.placementFallback).toBe(true);
      expect(decision.rule).toMatch(/no cloud candidate was eligible/);
    });

    it("any applies the selection policy across both sides", () => {
      expect(decideRouting(inputs({ policy: "cheapest", execution: "any" })).winner?.provider).toBe("box");
      expect(decideRouting(inputs({ execution: "any" })).winner?.provider).toBe("alpha");
      expect(decideRouting(inputs({ execution: "any" })).placementFallback).toBeUndefined();
    });

    it("a local-only policy wins over a looser request placement; a request cannot loosen it", () => {
      for (const execution of ["any", "prefer_cloud", "prefer_local"] as const) {
        const decision = decideRouting(inputs({ policy: "cheapest", execution }, { policyLocalOnly: true }));
        expect(decision.placement.effective).toBe("local_only");
        expect(decision.winner?.provider).toBe("box");
        expect(reasons(decision)).toMatchObject({ alpha: "placement", beta: "placement", gamma: "placement" });
      }
      const conflict = decideRouting(inputs({ execution: "cloud_only" }, { policyLocalOnly: true }));
      expect(conflict.placement.effective).toBe("none");
      expect(conflict.winner).toBeNull();
      expect(effectivePlacement("local_only", false)).toBe("local_only");
      expect(effectivePlacement(null, true)).toBe("local_only");
    });
  });

  describe("explicit and default", () => {
    it("a named provider is the only candidate considered, even when a cheaper one is eligible", () => {
      const decision = decideRouting(inputs({ policy: "cheapest" }, { requested: { provider: "alpha", model: null } }));
      expect(decision.policy).toBe("explicit");
      expect(decision.winner?.provider).toBe("alpha");
      expect(reasons(decision)).toMatchObject({ alpha: "eligible", beta: "not_requested", gamma: "not_requested" });
    });

    it("a named provider excluded by routing has no winner; it is not replaced", () => {
      const decision = decideRouting(inputs({ execution: "local_only" }, { requested: { provider: "alpha", model: null } }));
      expect(decision.winner).toBeNull();
      expect(decision.candidates[0].reason.code).toBe("placement");
    });

    it("with no routing member the named or resolver's provider stays the winner, whatever its eligibility", () => {
      const noKey = CANDIDATES.map((c) => (c.provider === "gamma" ? { ...c, problem: { code: "missing_key" as const, message: "no key" } } : c));
      const decision = decideRouting(inputs(null, { candidates: noKey, defaultProvider: "gamma" }));
      expect(decision.policy).toBe("default");
      expect(decision.winner?.provider).toBe("gamma");
      expect(decision.candidates[2].eligible).toBe(false);
      expect(decision.placement).toEqual({ requested: null, policyLocalOnly: false, effective: "any" });
    });

    it("a routing member without a policy uses the resolver's order among eligible candidates", () => {
      const decision = decideRouting(inputs({ execution: "cloud_only" }, { defaultOrder: ["gamma", "alpha", "beta"] }));
      expect(decision.policy).toBe("default");
      expect(decision.winner?.provider).toBe("gamma");
    });

    it("an earlier failed attempt makes a provider ineligible", () => {
      const decision = decideRouting(inputs({ policy: "cheapest" }, { excluded: ["beta"] }));
      expect(decision.candidates[1].reason.code).toBe("failed_attempt");
      expect(decision.winner?.provider).toBe("box");
    });

    it("a local operation has one local candidate without a provider", () => {
      const local = [{ provider: null, model: null, location: "local" as const, mock: false, estimate: free, problem: null }];
      const decision = decideRouting(inputs(null, { operation: "media.transcode", candidates: local, defaultOrder: [] }));
      expect(decision.winner).toEqual({ provider: null, model: null, location: "local" });
      expect(decision.rule).toMatch(/runs on this machine/);
      expect(decideRouting(inputs({ execution: "cloud_only" }, { operation: "media.transcode", candidates: local, defaultOrder: [] })).winner).toBeNull();
    });
  });

  it("is deterministic: the same inputs give a deep-equal, JSON-identical decision", () => {
    for (const routing of [null, { policy: "cheapest" as const, execution: "prefer_local" as const }, { prefer: ["gamma", "beta"] }, { maxCostUsd: "0.04" }]) {
      const first = decideRouting(inputs(routing));
      const second = decideRouting(inputs(routing));
      expect(second).toEqual(first);
      expect(JSON.stringify(second)).toBe(JSON.stringify(first));
    }
  });
});
