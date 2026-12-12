/**
 * `vibe capability`: discover what the execution contract can run.
 *
 * Each capability descriptor names one operation, its inputs and outputs,
 * its parameter schema, how it runs, what it costs, and where. The image
 * providers and models come from the model catalog. Run an operation with
 * `vibe operation execute`.
 */

import { Command } from "commander";
import chalk from "chalk";

import { applyTiers } from "./_shared/cost-tier.js";
import { exitWithError, isJsonMode, outputSuccess, usageError } from "./output.js";
import { CONTRACT_VERSION, getCapability, listCapabilities, type CapabilityDescriptor } from "../execution/index.js";

export const capabilityCommand = new Command("capability")
  .description("List the operations the execution contract can run, with their parameters, cost, and providers")
  .addHelpText("after", `
A capability descriptor is the machine-readable description of one
operation: input and output media types, a JSON Schema for its parameters,
execution mode, cost characteristics, whether it runs locally or calls a
remote provider, and for image.generate the catalog's providers and models.

Examples:
  $ vibe capability list --json
  $ vibe capability list --operation media.resize --json
`);

capabilityCommand
  .command("list")
  .description("List capability descriptors for every operation, or one")
  .option("--operation <id>", "Only this operation, e.g. image.generate")
  .action((options: { operation?: string }) => {
    const startedAt = Date.now();
    let capabilities: CapabilityDescriptor[];
    if (options.operation !== undefined) {
      const one = getCapability(options.operation);
      if (!one) {
        exitWithError(
          usageError(
            `Unknown operation "${options.operation}". Available: ${listCapabilities().map((c) => c.operation).join(", ")}.`,
            "Run `vibe capability list --json` for every operation.",
          ),
        );
      }
      capabilities = [one];
    } else {
      capabilities = listCapabilities();
    }
    if (isJsonMode()) {
      outputSuccess({ command: "capability list", startedAt, costUsd: 0, data: { contractVersion: CONTRACT_VERSION, capabilities } });
      return;
    }
    for (const capability of capabilities) {
      const where = capability.providers.length > 0 ? capability.providers.map((p) => p.id).join(", ") : capability.location;
      console.log(`${chalk.bold(capability.operation)}  ${capability.cost.kind}  ${where}`);
      console.log(`  ${capability.description}`);
      const required = new Set(capability.parameters.required);
      const names = Object.keys(capability.parameters.properties).map((name) => (required.has(name) ? name : `[${name}]`));
      console.log(chalk.dim(`  params: ${names.join(" ")}`));
    }
    console.log(chalk.dim(`\nContract version ${CONTRACT_VERSION}. Use --json for full descriptors.`));
  });

applyTiers(capabilityCommand, { list: "free" });
