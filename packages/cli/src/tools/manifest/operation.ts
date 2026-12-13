/**
 * @module manifest/operation
 * @description The execution contract as MCP tools: list capability
 *   descriptors, run one operation to get a versioned receipt, and validate
 *   or estimate a request without running it. Each calls the same contract
 *   function as `vibe capability list` and `vibe operation
 *   execute|validate|estimate`; the policy is enforced there, not here.
 */

import { z } from "zod";

import { defineTool, type AnyTool } from "../define-tool.js";
import {
  CONTRACT_VERSION,
  estimateOperation,
  executeOperation,
  getCapability,
  listCapabilities,
  receiptFailure,
  unknownOperation,
  validateOperation,
} from "../../execution/index.js";

export const capabilityListTool = defineTool({
  name: "capability_list",
  category: "capability",
  cost: "free",
  title: "List Capabilities",
  annotations: { readOnly: true, openWorld: false },
  description:
    "List the execution contract's capability descriptors: for each operation (image.generate, media.resize, media.thumbnail, media.inspect, media.transcode, video.generate) its input and output media types, a JSON Schema for its parameters (file parameters marked input or output), execution mode (sync runs through operation_execute, async runs only as a durable job), cost characteristics, local or remote, and for image.generate and video.generate the providers and catalog models. Read this before operation_execute.",
  schema: z.object({
    operation: z.string().optional().describe("Only this operation, e.g. image.generate."),
  }),
  async execute(args) {
    if (args.operation !== undefined) {
      const one = getCapability(args.operation);
      if (!one) {
        const failure = unknownOperation(args.operation);
        return { success: false, error: failure.error, failure };
      }
      return { success: true, data: { contractVersion: CONTRACT_VERSION, capabilities: [one] }, humanLines: [one.operation] };
    }
    const capabilities = listCapabilities();
    return {
      success: true,
      data: { contractVersion: CONTRACT_VERSION, capabilities },
      humanLines: capabilities.map((c) => `${c.operation} (${c.cost.kind}, ${c.location})`),
    };
  },
});

export const operationExecuteTool = defineTool({
  name: "operation_execute",
  category: "operation",
  cost: "high",
  title: "Execute Operation",
  annotations: { readOnly: false, destructive: false, openWorld: true },
  description:
    "Run one operation through the execution contract and return its receipt: what ran, input and output artifacts by sha256 with MIME and dimensions, cost with its basis and take id for paid runs, and technical validation. Unknown operations, parameters, providers, or models are refused before anything runs. Paths must stay inside the workspace, inputs must be real media by their content, and an output that already exists is refused (nothing is overwritten). image.generate with a real provider is paid; provider mock and the media.* operations are free and local. An async operation (video.generate with a catalog provider) is refused here: it runs only as a durable job; video.generate with provider mock (the image held still as a short clip) runs here, free and local. Parameters per operation: capability_list.",
  schema: z.object({
    operation: z.string().describe("Operation id of a sync operation, e.g. image.generate, media.resize, media.thumbnail, media.inspect, media.transcode."),
    params: z.record(z.unknown()).optional().describe("Operation parameters as a JSON object; see capability_list for each operation's schema."),
  }),
  async execute(args, ctx) {
    const result = await executeOperation({ operation: args.operation, params: args.params ?? {} }, { cwd: ctx.workingDirectory, via: "mcp" });
    if (!result.ok) return { success: false, error: result.failure.error, failure: result.failure };
    const { receipt } = result;
    if (receipt.status === "failed") {
      const failure = receiptFailure(receipt);
      return { success: false, error: failure.error, failure };
    }
    return {
      success: true,
      data: { receipt } as unknown as Record<string, unknown>,
      humanLines: [`${receipt.operation} ${receipt.status}: ${receipt.outputs.map((o) => o.path).join(", ") || "no output files"}`],
    };
  },
});

const requestSchema = z.object({
  operation: z.string().describe("Operation id, e.g. image.generate, media.resize, or video.generate."),
  params: z.record(z.unknown()).optional().describe("Operation parameters as a JSON object; see capability_list for each operation's schema."),
});

export const operationValidateTool = defineTool({
  name: "operation_validate",
  category: "operation",
  cost: "free",
  title: "Validate Operation",
  annotations: { readOnly: true, openWorld: false },
  description:
    "Check one request against the execution contract and the execution policy without running it: the operation, its parameters, the provider and model, the policy (allowed operations, providers and models, local-only, unknown cost, approval threshold, shared spend limit), and the operation's own checks (paths, inputs, provider key). A refusal is the exact one operation_execute (or job_submit, for an async operation) would return, with the same code and, for POLICY_DENIED, the same data.rule. On success returns the provider, model, location, execution mode, the catalog estimate, and the policy decision. Makes no provider request, writes no file, creates no job, and reserves nothing.",
  schema: requestSchema,
  async execute(args, ctx) {
    const result = await validateOperation({ operation: args.operation, params: args.params ?? {} }, { cwd: ctx.workingDirectory, via: "mcp" });
    if (!result.ok) return { success: false, error: result.failure.error, failure: result.failure };
    const { validated } = result;
    return {
      success: true,
      data: { valid: true, ...validated } as unknown as Record<string, unknown>,
      humanLines: [`${validated.operation} valid: ${validated.decision.outcome}, estimate ${validated.estimate.usd ?? validated.estimate.status}`],
    };
  },
});

export const operationEstimateTool = defineTool({
  name: "operation_estimate",
  category: "operation",
  cost: "free",
  title: "Estimate Operation Cost",
  annotations: { readOnly: true, openWorld: false },
  description:
    "Estimate what one request would cost, from the model catalog only, and report what the execution policy would decide on it without enforcing it. The estimate is a decimal-string USD amount with its basis and source: exactly 0 for local media operations and the mock provider, a catalog-derived figure for a priced paid request, and status unknown with no amount when the catalog has no price (no figure is invented). The policy's verdict comes back as decision, or as refusal (the structured error the run would get). Checks no path and no key; makes no provider request, writes no file, creates no job, and reserves nothing.",
  schema: requestSchema,
  async execute(args, ctx) {
    const result = await estimateOperation({ operation: args.operation, params: args.params ?? {} }, { cwd: ctx.workingDirectory, via: "mcp" });
    if (!result.ok) return { success: false, error: result.failure.error, failure: result.failure };
    const { estimate } = result;
    return {
      success: true,
      data: { ...estimate } as unknown as Record<string, unknown>,
      humanLines: [
        `${estimate.operation} estimate ${estimate.estimate.status === "estimated" ? `$${estimate.estimate.usd ?? "?"}` : "unknown"} (${estimate.estimate.basis})`,
        ...(estimate.refusal ? [`policy would refuse: ${estimate.refusal.code}`] : []),
      ],
    };
  },
});

export const operationTools: readonly AnyTool[] = [
  capabilityListTool as unknown as AnyTool,
  operationExecuteTool as unknown as AnyTool,
  operationValidateTool as unknown as AnyTool,
  operationEstimateTool as unknown as AnyTool,
];
