/**
 * @module manifest/operation
 * @description The execution contract as MCP tools: list capability
 *   descriptors, and run one operation to get a versioned receipt. Both call
 *   the same contract functions as `vibe capability list` and
 *   `vibe operation execute`.
 */

import { z } from "zod";

import { defineTool, type AnyTool } from "../define-tool.js";
import { CONTRACT_VERSION, executeOperation, getCapability, listCapabilities, receiptFailure, unknownOperation } from "../../execution/index.js";

export const capabilityListTool = defineTool({
  name: "capability_list",
  category: "capability",
  cost: "free",
  title: "List Capabilities",
  annotations: { readOnly: true, openWorld: false },
  description:
    "List the execution contract's capability descriptors: for each operation (image.generate, media.resize, media.thumbnail, media.inspect, video.generate) its input and output media types, a JSON Schema for its parameters, execution mode (sync runs through operation_execute, async runs only as a durable job), cost characteristics, local or remote, and for image.generate and video.generate the providers and catalog models. Read this before operation_execute.",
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
    "Run one operation through the execution contract and return its receipt: what ran, input and output artifacts by sha256 with MIME and dimensions, cost with its basis and take id for paid runs, and technical validation. Unknown operations, parameters, providers, or models are refused before anything runs. Paths must stay inside the workspace, inputs must be real media by their content, and an output that already exists is refused (nothing is overwritten). image.generate with a real provider is paid; provider mock and the media.* operations are free and local. An async operation (video.generate) is refused here: it runs only as a durable job. Parameters per operation: capability_list.",
  schema: z.object({
    operation: z.string().describe("Operation id of a sync operation, e.g. image.generate, media.resize, media.thumbnail, media.inspect."),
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

export const operationTools: readonly AnyTool[] = [
  capabilityListTool as unknown as AnyTool,
  operationExecuteTool as unknown as AnyTool,
];
