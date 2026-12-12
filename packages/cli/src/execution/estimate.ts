/**
 * What a request is expected to cost before it runs, for the policy and the
 * budget.
 *
 * The figure comes from the model catalog only: the catalog list price of
 * an image model, or the catalog-priced usage a video provider expects the
 * request to bill. Local operations and the mock provider cost exactly
 * zero. When the catalog cannot price a request the estimate is `unknown`
 * with no amount: no tier bound or other stand-in is put in its place, so
 * the policy can decide what unpriced work may do.
 *
 * The catalog prices in floats; each figure crosses into decimal money once,
 * through `fromEstimatorUsd`.
 */

import { catalogImageCostUsd } from "../commands/_shared/image-cost.js";
import { expectedVideoCostUsd } from "../commands/_shared/video-jobs.js";
import type { CostEstimate } from "../policy/accounting.js";
import { ZERO, formatUsd, fromEstimatorUsd } from "../policy/money.js";
import type { CapabilityDescriptor } from "./contract.js";
import { videoRequestFor } from "./video-generate.js";

type Params = Record<string, unknown>;

function zero(source: string): CostEstimate {
  return { status: "estimated", usd: formatUsd(ZERO), basis: "none", source };
}

function fromCatalog(usd: number | undefined, source: string): CostEstimate {
  if (usd === undefined) return { status: "unknown", basis: "none", source };
  return { status: "estimated", usd: formatUsd(fromEstimatorUsd(usd)), basis: "catalog", source };
}

/**
 * The expected cost of running `params` on `descriptor`'s operation with the
 * resolved `provider` (null for an operation without one) and catalog
 * `model` (null for the mock provider and local operations). Opens no
 * connection and needs no key. Rejects with the `ProviderError` a provider
 * that meters its submissions would refuse a video request with.
 */
export async function estimateFor(
  descriptor: CapabilityDescriptor,
  provider: string | null,
  model: string | null,
  params: Params,
): Promise<CostEstimate> {
  const entry = provider === null ? undefined : descriptor.providers.find((p) => p.id === provider);
  if (provider === null || descriptor.providers.length === 0) return zero(`local:${descriptor.operation}`);
  if (entry?.mock) return zero(`mock:${provider}`);
  if (entry?.location === "local" && entry.cost === "free") return zero(`local:${provider}`);
  const source = `catalog:${provider}/${model ?? "unknown"}`;
  if (model === null) return { status: "unknown", basis: "none", source };

  switch (descriptor.operation) {
    case "image.generate":
      return fromCatalog(catalogImageCostUsd(provider, model, 1, params.resolution as string | undefined, params.size as string | undefined), source);
    case "video.generate":
      return fromCatalog(await expectedVideoCostUsd(provider, videoRequestFor(model, params)), source);
    default:
      return { status: "unknown", basis: "none", source };
  }
}
