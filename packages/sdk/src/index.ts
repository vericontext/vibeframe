/**
 * @vibeframe/sdk: a typed TypeScript client for the VibeFrame runtime's
 * HTTP execution API. No dependencies; the platform's `fetch` and web
 * streams only (Node 20+).
 */

export { createClient, VibeFrameClient } from "./client.js";
export type { ArtifactsApi, CapabilitiesApi, JobsApi, ModelsApi, OperationsApi, ProvidersApi, ReceiptsApi } from "./client.js";
export { VibeFrameApiError } from "./errors.js";
export type { VibeFrameApiErrorInit } from "./errors.js";
export { readSse } from "./sse.js";
export type { SseFrame } from "./sse.js";
export * from "./types.js";
