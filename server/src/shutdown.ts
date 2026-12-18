import type { Server as HttpServer } from "node:http";
import type { WebSocketServer } from "ws";
import type { Server as SocketIOServer } from "socket.io";

/**
 * Issue #2288: graceful shutdown helpers.
 *
 * Every step is awaited and runs even when an earlier one fails, so one
 * rejected close cannot leave sockets or stores open. The whole sequence is
 * raced against a deadline so a stuck client can never hold the process open
 * during a rolling deploy.
 */

export interface ShutdownStep {
  name: string;
  run: () => unknown;
}

export interface ShutdownOptions {
  /** Maximum time the whole sequence may take before the process is forced to exit. */
  timeoutMs: number;
  exit: (code: number) => void;
  log: (message: string, detail?: string) => void;
}

/**
 * Run the steps in order and then exit. Exit code is 0 only when every step
 * succeeded in time; 1 when a step failed or the deadline was reached.
 */
export async function runGracefulShutdown(
  steps: readonly ShutdownStep[],
  options: ShutdownOptions
): Promise<void> {
  let failed = false;

  const work = (async (): Promise<"done"> => {
    for (const step of steps) {
      try {
        await step.run();
      } catch (err) {
        failed = true;
        options.log(`shutdown step failed: ${step.name}`, errorText(err));
      }
    }
    return "done";
  })();

  let timer: NodeJS.Timeout | undefined;
  const deadline = new Promise<"timeout">((resolve) => {
    timer = setTimeout(() => resolve("timeout"), options.timeoutMs);
  });

  const outcome = await Promise.race([work, deadline]);
  clearTimeout(timer);

  if (outcome === "timeout") {
    options.log(`shutdown did not finish within ${options.timeoutMs}ms; forcing exit`);
    options.exit(1);
    return;
  }
  options.exit(failed ? 1 : 0);
}

/**
 * Stop accepting connections and resolve once the server has fully closed.
 * Keep-alive and in-flight sockets are dropped so the close cannot wait on
 * an idle client.
 */
export function closeHttpServer(server: HttpServer): Promise<void> {
  return new Promise((resolve, reject) => {
    server.close((err) => {
      // ERR_SERVER_NOT_RUNNING means it was already closed; that is fine.
      if (err && (err as NodeJS.ErrnoException).code !== "ERR_SERVER_NOT_RUNNING") {
        reject(err);
        return;
      }
      resolve();
    });
    server.closeAllConnections();
  });
}

/** Terminate every connected client, then close a raw `ws` server. */
export function closeWebSocketServer(wss: WebSocketServer): Promise<void> {
  for (const client of wss.clients) client.terminate();
  return new Promise((resolve, reject) => {
    wss.close((err) => (err ? reject(err) : resolve()));
  });
}

/**
 * Disconnect every Socket.IO client and shut down the engine.io transport
 * without closing the shared HTTP server (that is handled separately).
 */
export async function closeSocketIoServer(io: SocketIOServer): Promise<void> {
  io.disconnectSockets(true);
  await io.engine.close();
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
