/**
 * @module manifest
 * @description Aggregated tool manifest. Concatenation of all category files.
 * The MCP server consumes this single export.
 */

import type { AnyTool } from "../define-tool.js";
import { sceneTools } from "./scene.js";
import { audioTools } from "./audio.js";
import { editTools } from "./edit.js";
import { inspectTools } from "./inspect.js";
import { generateTools } from "./generate.js";
import { storyboardTools } from "./storyboard.js";
import { designTools } from "./design.js";
import { remixTools } from "./remix.js";
import { detectTools } from "./detect.js";
import { projectTools } from "./project.js";
import { guideTools } from "./walkthrough.js";
import { statusTools } from "./status.js";
import { takeTools } from "./take.js";
import { operationTools } from "./operation.js";
import { jobTools } from "./job.js";
import { policyTools } from "./policy.js";
import { workflowTools } from "./workflow.js";

export const manifest: readonly AnyTool[] = [
  ...sceneTools,
  ...audioTools,
  ...editTools,
  ...inspectTools,
  ...generateTools,
  ...storyboardTools,
  ...designTools,
  ...remixTools,
  ...detectTools,
  ...projectTools,
  ...guideTools,
  ...statusTools,
  ...takeTools,
  ...operationTools,
  ...jobTools,
  ...policyTools,
  ...workflowTools,
];

export {
  sceneTools,
  audioTools,
  editTools,
  inspectTools,
  generateTools,
  storyboardTools,
  designTools,
  remixTools,
  detectTools,
  projectTools,
  guideTools,
  statusTools,
  takeTools,
  operationTools,
  jobTools,
  policyTools,
  workflowTools,
};
