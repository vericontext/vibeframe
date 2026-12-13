/**
 * The runtime's loopback listener.
 *
 * Bound to 127.0.0.1 on an ephemeral port, so nothing off the machine can
 * reach it, and every request must carry the per-runtime token from the
 * owner-only lock file, so another local user cannot drive it either. A
 * malformed or oversized line, or a wrong token, is answered with an error
 * and never reaches the handler (which is what touches the job store).
 */

import { createServer, type AddressInfo, type Socket } from "node:net";

import { jobError, type StructuredError } from "../commands/output.js";
import { createLineReader, encodeLine, parseRequest, requestIdOf, tokensEqual, type RuntimeMethod, type RuntimeResponse } from "./protocol.js";

export const LOOPBACK_HOST = "127.0.0.1";

/** What a handler returns: a result, or the structured error the client receives. */
export type HandlerResult = { ok: true; result: unknown } | { ok: false; error: StructuredError };

export type RuntimeHandler = (method: RuntimeMethod, params: Record<string, unknown>) => Promise<HandlerResult>;

export interface RuntimeServer {
  readonly host: string;
  readonly port: number;
  /** Stop accepting connections and wait for the listener to close; open connections are ended. */
  close(): Promise<void>;
  /** Drop every connection at once, as a crash would. */
  destroy(): void;
}

function protocolError(message: string): StructuredError {
  return jobError("RUNTIME_PROTOCOL_ERROR", message);
}

export async function startRuntimeServer(options: { token: string; handle: RuntimeHandler }): Promise<RuntimeServer> {
  const sockets = new Set<Socket>();
  const server = createServer((socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
    socket.on("error", () => socket.destroy());
    const reader = createLineReader();
    let refused = false;
    // Answer requests on one connection in order.
    let queue = Promise.resolve();
    const reply = (response: RuntimeResponse) => {
      if (!socket.destroyed) socket.write(encodeLine(response));
    };

    socket.on("data", (chunk: Buffer) => {
      if (refused) return;
      const lines = reader.push(chunk);
      if (lines === "overflow") {
        // Answer once, read nothing more, and close when the answer is out.
        refused = true;
        socket.pause();
        socket.end(encodeLine({ id: null, ok: false, error: protocolError("The request line is too long.") }), () => socket.destroy());
        return;
      }
      for (const line of lines) {
        if (!line.trim()) continue;
        queue = queue.then(async () => {
          const request = parseRequest(line);
          if (typeof request === "string") {
            reply({ id: requestIdOf(line), ok: false, error: protocolError(request) });
            return;
          }
          if (!tokensEqual(request.token, options.token)) {
            reply({ id: request.id, ok: false, error: jobError("RUNTIME_UNAUTHORIZED", "The runtime refused the request: wrong access token.") });
            return;
          }
          try {
            const outcome = await options.handle(request.method, request.params ?? {});
            reply(outcome.ok ? { id: request.id, ok: true, result: outcome.result } : { id: request.id, ok: false, error: outcome.error });
          } catch (error) {
            reply({
              id: request.id,
              ok: false,
              error: jobError("RUNTIME_ERROR", `The runtime failed to handle ${request.method}: ${error instanceof Error ? error.message : String(error)}`),
            });
          }
        });
      }
    });
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, LOOPBACK_HOST, () => {
      server.off("error", reject);
      resolve();
    });
  });
  const address = server.address() as AddressInfo;

  return {
    host: address.address,
    port: address.port,
    close() {
      return new Promise<void>((resolve) => {
        server.close(() => resolve());
        for (const socket of sockets) socket.end();
      });
    },
    destroy() {
      server.close();
      for (const socket of sockets) socket.destroy();
    },
  };
}
