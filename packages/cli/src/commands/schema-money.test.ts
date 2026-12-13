/**
 * Decimal-string money options: `vibe schema` must type them as strings,
 * because their parsers accept only a decimal string such as "0.05". An
 * agent that builds a --stdin payload from the schema would otherwise send
 * a JSON number and be refused.
 */

import type { Command } from "commander";
import { describe, expect, it } from "vitest";

import { jobCommand } from "./job.js";
import { operationCommand } from "./operation.js";
import { policyCommand } from "./policy.js";
import { buildSchema } from "./schema.js";

function sub(parent: Command, name: string): Command {
  const found = parent.commands.find((command) => command.name() === name);
  if (!found) throw new Error(`no subcommand ${name}`);
  return found;
}

function propertyType(command: Command, tool: string, property: string): unknown {
  const schema = buildSchema(command, tool) as { parameters?: { properties?: Record<string, { type?: unknown }> } };
  return schema.parameters?.properties?.[property]?.type;
}

describe("decimal-string money options in vibe schema", () => {
  it.each([
    [sub(operationCommand, "validate"), "operation_validate", "maxCostUsd"],
    [sub(operationCommand, "estimate"), "operation_estimate", "maxCostUsd"],
    [sub(operationCommand, "execute"), "operation_execute", "maxCostUsd"],
    [sub(jobCommand, "submit"), "job_submit", "maxCostUsd"],
    [sub(policyCommand, "set"), "policy_set", "maxSpend"],
    [sub(policyCommand, "set"), "policy_set", "approvalThreshold"],
  ])("types %#: %s.%s as a string", (command, tool, property) => {
    expect(propertyType(command, tool, property)).toBe("string");
  });
});
