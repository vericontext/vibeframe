/**
 * The execution contract: capability discovery, one execute path, and
 * versioned receipts. See contract.ts for the shapes and
 * packages/cli/schemas/execution/ for their JSON Schemas.
 */

export * from "./contract.js";
export { MOCK_PROVIDER, executionModeOf, getCapability, listCapabilities } from "./capabilities.js";
export {
  accountedCost,
  asyncOnly,
  buildReceipt,
  checkParameters,
  estimateOperation,
  executeOperation,
  newExecutionId,
  prepareOperation,
  receiptAccounting,
  receiptFailure,
  unknownOperation,
  validateOperation,
  type OperationEstimate,
  type Outcome as OperationOutcome,
  type PreparedOperation,
  type ReceiptOutcomeOptions,
  type ValidatedOperation,
} from "./execute.js";
export {
  MAX_OUTCOME_ATTEMPTS,
  OUTCOME_MEMBERS,
  REQUIREMENT_MEMBERS,
  STOP_REASONS,
  VERDICT_ORDER,
  attemptLimit,
  outcomeSpendRefusal,
  outcomeOfRequest,
  parseOutcome,
  type AttemptCost,
  type AttemptEvidence,
  type OutcomeCheck,
  type OutcomeContract,
  type OutcomeRequirements,
  type OutcomeVerdict,
  type OutcomeVerdicts,
  type ReceiptOutcome,
  type StopDetail,
  type StopReason,
} from "./outcome.js";
export { DURATION_TOLERANCE_SEC, firstFailedVerdict, outcomeStatus, validateOutcome, type OutcomeValidation } from "./outcome-validate.js";
export {
  evaluateSemantic,
  getSemanticEvaluator,
  registerSemanticEvaluator,
  semanticEvaluatorNames,
  type SemanticEvaluator,
  type SemanticIssue,
  type SemanticJudgement,
  type SemanticRecord,
} from "./semantic.js";
export { estimateFor } from "./estimate.js";
export {
  FALLBACK_REFUSALS,
  PLACEMENTS,
  ROUTING_DECISION_VERSION,
  ROUTING_POLICIES,
  ROUTING_REASON_CODES,
  decideRouting,
  parseRouting,
  type Placement,
  type RoutingCandidate,
  type RoutingDecision,
  type RoutingFallbackStep,
  type RoutingPolicy,
  type RoutingReason,
  type RoutingReasonCode,
  type RoutingRequest,
} from "./routing.js";
export { VIDEO_OUTPUT_TYPES, prepareVideoGenerate, type VideoGeneratePlan } from "./video-generate.js";
export { artifactFor, detectMime, headerDimensions, validateOutput, type ExpectedOutput } from "./artifacts.js";
export { canonicalMockRequest, crc32, renderMockPng, type MockImageRequest } from "./mock-image.js";
export { MOCK_VIDEO_DEFAULT_DURATION_SEC, renderMockVideo, type MockVideoRequest } from "./mock-video.js";
