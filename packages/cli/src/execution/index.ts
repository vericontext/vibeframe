/**
 * The execution contract: capability discovery, one execute path, and
 * versioned receipts. See contract.ts for the shapes and
 * packages/cli/schemas/execution/ for their JSON Schemas.
 */

export * from "./contract.js";
export { MOCK_PROVIDER, getCapability, listCapabilities } from "./capabilities.js";
export { checkParameters, executeOperation, newExecutionId, receiptFailure, unknownOperation } from "./execute.js";
export { artifactFor, detectMime, headerDimensions, validateOutput, type ExpectedOutput } from "./artifacts.js";
export { canonicalMockRequest, crc32, renderMockPng, type MockImageRequest } from "./mock-image.js";
