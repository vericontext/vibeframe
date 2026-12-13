/**
 * The OpenAPI 3.1 document of the execution API, built from the route
 * table the server dispatches from. `scripts/gen-openapi.mts` writes it to
 * `packages/cli/schemas/api/openapi.json`; a test compares the committed
 * file with this function's output and with the served routes.
 *
 * Request and response bodies reference the execution and workflow JSON
 * Schemas beside it (`../execution/*.schema.json`, `../workflow/*.schema.json`)
 * where one exists. Every route needs the API token, except the approve
 * route, which takes only the approval token. Every route documents the
 * structured error body for 400, 401, 403 and 500 besides its own, and a
 * route with a JSON body 415 too.
 */

import { CONTRACT_VERSION } from "../execution/contract.js";
import { COMPONENT_SCHEMAS, type JsonSchema, type Route } from "./routes.js";
import { SCHEMA_VERSION_HEADER } from "./server.js";

const ERROR_SCHEMA: JsonSchema = {
  type: "object",
  description: "A structured error: the same code, exit code and data the CLI and the MCP tools report.",
  required: ["schemaVersion", "error"],
  properties: {
    schemaVersion: { type: "string", const: CONTRACT_VERSION },
    error: {
      type: "object",
      required: ["code", "message", "retryable", "exitCode"],
      properties: {
        code: { type: "string" },
        message: { type: "string" },
        suggestion: { type: "string" },
        retryable: { type: "boolean" },
        errorKind: { type: "string" },
        exitCode: { type: "integer" },
        data: { type: "object" },
      },
    },
  },
};

const ERROR_REF = { $ref: "#/components/schemas/Error" };

/** The responses every route can give besides its own. */
const COMMON_RESPONSES: Record<number, string> = {
  400: "A malformed request, or a schema version this runtime does not speak (`SCHEMA_VERSION_UNSUPPORTED`).",
  401: "No bearer token, or the wrong one (`RUNTIME_UNAUTHORIZED`).",
  403: "A request from a web page, which carries an Origin header (`ORIGIN_NOT_ALLOWED`), or, on a runtime without authentication, a Host that is not a loopback name (`HOST_NOT_ALLOWED`).",
  500: "The runtime failed to handle the request (`RUNTIME_ERROR`).",
};

function operationOf(route: Route): Record<string, unknown> {
  const pathParams = [...route.path.matchAll(/\{(\w+)\}/g)].map((m) => ({
    name: m[1],
    in: "path",
    required: true,
    schema: { type: "string" },
  }));
  const parameters = [
    ...pathParams,
    ...(route.parameters ?? []).map((p) => ({ name: p.name, in: p.in, required: false, description: p.description, schema: p.schema })),
    {
      name: SCHEMA_VERSION_HEADER,
      in: "header",
      required: false,
      description: `The schema version the client speaks; only "${CONTRACT_VERSION}" is supported.`,
      schema: { type: "string", enum: [CONTRACT_VERSION] },
    },
  ];
  const responses: Record<string, unknown> = {};
  const common: Record<number, string> = { ...COMMON_RESPONSES };
  if (route.body === "json") common[415] = "A body that is not sent as `application/json` (`UNSUPPORTED_MEDIA_TYPE`).";
  const statuses = new Set([...Object.keys(route.responses).map(Number), ...Object.keys(common).map(Number)]);
  for (const status of [...statuses].sort((a, b) => a - b)) {
    const own = route.responses[status];
    if (own && status < 400) {
      responses[String(status)] = {
        description: own.description,
        ...(own.schema ? { content: { [own.contentType ?? "application/json"]: { schema: own.schema } } } : {}),
      };
    } else {
      responses[String(status)] = { description: own?.description ?? common[status], content: { "application/json": { schema: ERROR_REF } } };
    }
  }
  return {
    operationId: route.operationId,
    summary: route.summary,
    parameters,
    ...(route.request
      ? { requestBody: { description: route.request.description, required: route.request.required, content: { [route.request.contentType ?? "application/json"]: { schema: route.request.schema } } } }
      : {}),
    responses,
    security: [route.auth === "approval" ? { approvalAuth: [] } : { bearerAuth: [] }],
  };
}

/** The OpenAPI document for `routes`. Deterministic: the same table gives the same document. */
export function buildOpenApi(routes: readonly Route[]): Record<string, unknown> {
  const paths: Record<string, Record<string, unknown>> = {};
  for (const route of routes) {
    paths[route.path] ??= {};
    paths[route.path][route.method.toLowerCase()] = operationOf(route);
  }
  return {
    openapi: "3.1.0",
    info: {
      title: "VibeFrame execution API",
      version: CONTRACT_VERSION,
      description:
        "The local runtime's HTTP API: capabilities, validation and estimates, durable jobs with Server-Sent Event streams, workflows, artifacts and receipts. Generated from the route table by `pnpm gen:openapi`; do not edit by hand.",
    },
    servers: [{ url: "http://127.0.0.1:{port}", variables: { port: { default: "0", description: "The port in the runtime's ready line (apiUrl)." } } }],
    security: [{ bearerAuth: [] }],
    paths,
    components: {
      securitySchemes: {
        bearerAuth: { type: "http", scheme: "bearer", description: "The runtime's API token (VIBEFRAME_API_TOKEN, or the api-token file in its state directory)." },
        approvalAuth: {
          type: "http",
          scheme: "bearer",
          description:
            "The runtime's approval token (VIBEFRAME_API_APPROVAL_TOKEN, or the api-approval-token file in its state directory): the only credential the approve route takes, and it opens no other route.",
        },
      },
      schemas: { Error: ERROR_SCHEMA, ...COMPONENT_SCHEMAS },
    },
  };
}

/** The document as the committed file holds it. */
export function renderOpenApi(routes: readonly Route[]): string {
  return `${JSON.stringify(buildOpenApi(routes), null, 2)}\n`;
}
