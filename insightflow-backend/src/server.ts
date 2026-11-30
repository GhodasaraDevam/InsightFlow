import "dotenv/config";
import type { Server } from "node:http";
import app from "./app.js";
import { connectDatabase, disconnectDatabase } from "./config/database.js";
import { env } from "./config/env.js";
import { DocumentWorker } from "./workers/document-worker.js";

const PORT = env.PORT;
const HOST = env.HOST;
export const DEFAULT_SHUTDOWN_GRACE_PERIOD_MS = 10000;

export type InProcessWorkerHandle = Pick<DocumentWorker, "start" | "stop" | "getStatus">;

export let inProcessWorker: InProcessWorkerHandle | null = null;

export function resetInProcessWorkerForTest(): void {
  inProcessWorker = null;
}

export interface GracefulShutdownOptions {
  gracePeriodMs?: number;
  workerGracePeriodMs?: number;
  disconnectDb?: () => Promise<void>;
  stopWorker?: (gracePeriodMs: number) => Promise<void>;
  logger?: {
    log: (msg: string) => void;
    error: (msg: string, err?: unknown) => void;
  };
}

/**
 * Creates an idempotent, bounded graceful shutdown handler for an HTTP Server.
 * Sequence:
 * 1. Halts accepting new connections (server.close).
 * 2. Closes idle keep-alive connections (server.closeIdleConnections).
 * 3. Awaits in-flight requests and active SSE streams up to gracePeriodMs.
 * 4. Force-closes remaining lingering connections on timeout (server.closeAllConnections).
 * 5. Stops the in-process DocumentWorker (if active) up to workerGracePeriodMs.
 * 6. Disconnects database cleanly only after HTTP and worker shutdown handling.
 */
export function createGracefulShutdownHandler(
  server: Server,
  options: GracefulShutdownOptions = {}
): (signal: string) => Promise<void> {
  const gracePeriodMs =
    options.gracePeriodMs ??
    (Number(process.env.SHUTDOWN_GRACE_PERIOD_MS) || env.SHUTDOWN_GRACE_PERIOD_MS || DEFAULT_SHUTDOWN_GRACE_PERIOD_MS);
  const workerGracePeriodMs = options.workerGracePeriodMs ?? gracePeriodMs;
  const disconnectDb = options.disconnectDb ?? disconnectDatabase;
  const logger = options.logger ?? {
    log: (msg: string) => console.log(msg),
    error: (msg: string, err?: unknown) => console.error(msg, err),
  };

  let isShuttingDown = false;
  let shutdownPromise: Promise<void> | null = null;

  return (signal: string): Promise<void> => {
    if (isShuttingDown && shutdownPromise) {
      logger.log(`[Server] Shutdown already in progress. Ignoring duplicate signal: ${signal}`);
      return shutdownPromise;
    }

    isShuttingDown = true;
    logger.log(`\n[Server] Received ${signal}. Initiating graceful shutdown (grace period: ${gracePeriodMs}ms)...`);

    shutdownPromise = (async () => {
      // 1. Stop accepting new connections
      const closeHttpServerPromise = new Promise<void>((resolve) => {
        server.close((err) => {
          if (err) {
            logger.error("[Server] Error while closing HTTP server:", err);
          } else {
            logger.log("[Server] HTTP server stopped accepting new connections");
          }
          resolve();
        });
      });

      // 2. Close idle keep-alive connections immediately
      if (typeof server.closeIdleConnections === "function") {
        server.closeIdleConnections();
        logger.log("[Server] Closed idle HTTP connections");
      }

      // 3. Set a force-close timeout for active connections and long-lived SSE streams
      let forceCloseTimer: NodeJS.Timeout | undefined;
      const timeoutPromise = new Promise<void>((resolve) => {
        forceCloseTimer = setTimeout(() => {
          logger.log(`[Server] Grace period (${gracePeriodMs}ms) expired. Force-closing remaining active connections...`);
          if (typeof server.closeAllConnections === "function") {
            server.closeAllConnections();
          }
          resolve();
        }, gracePeriodMs);
      });

      try {
        await Promise.race([closeHttpServerPromise, timeoutPromise]);
      } finally {
        if (forceCloseTimer) {
          clearTimeout(forceCloseTimer);
        }
      }

      // 4. Stop in-process worker (if running) before disconnecting MongoDB
      const stopWorker =
        options.stopWorker ??
        (inProcessWorker
          ? async (graceMs: number) => {
              await inProcessWorker?.stop(graceMs);
            }
          : undefined);

      if (stopWorker) {
        try {
          logger.log(`[Server] Stopping in-process DocumentWorker (grace period: ${workerGracePeriodMs}ms)...`);
          await stopWorker(workerGracePeriodMs);
          logger.log("[Server] In-process DocumentWorker stopped");
        } catch (workerErr) {
          logger.error("[Server] Error stopping in-process DocumentWorker during shutdown:", workerErr);
        } finally {
          if (!options.stopWorker) {
            inProcessWorker = null;
          }
        }
      }

      // 5. Disconnect Mongoose after HTTP connections and worker have stopped
      try {
        await disconnectDb();
        logger.log("[Server] Database disconnected cleanly");
      } catch (dbErr) {
        logger.error("[Server] Error disconnecting database during shutdown:", dbErr);
      }

      logger.log("[Server] Graceful shutdown completed");
    })();

    return shutdownPromise;
  };
}

export let serverInstance: Server | null = null;

export interface StartServerOptions {
  enableInProcessWorker?: boolean;
  connectDb?: () => Promise<void>;
  disconnectDb?: () => Promise<void>;
  createWorker?: () => InProcessWorkerHandle;
  listen?: (port: number, host: string | undefined, onListen: () => void) => Server;
  registerSignalHandlers?: boolean;
  exitOnError?: boolean;
  gracePeriodMs?: number;
  logger?: {
    log: (msg: string) => void;
    error: (msg: string, err?: unknown) => void;
  };
}

export const startServer = async (options: StartServerOptions = {}): Promise<Server> => {
  const enableInProcessWorker = options.enableInProcessWorker ?? env.ENABLE_IN_PROCESS_WORKER;
  const connectDb = options.connectDb ?? connectDatabase;
  const disconnectDb = options.disconnectDb ?? disconnectDatabase;
  const createWorker =
    options.createWorker ?? (() => new DocumentWorker({ concurrency: env.WORKER_CONCURRENCY }));
  const logger = options.logger ?? {
    log: (msg: string) => console.log(msg),
    error: (msg: string, err?: unknown) => console.error(msg, err),
  };

  try {
    await connectDb();

    if (enableInProcessWorker) {
      if (!inProcessWorker) {
        inProcessWorker = createWorker();
      }

      if (!inProcessWorker.getStatus().isRunning) {
        try {
          await inProcessWorker.start();
          logger.log(`[Server] In-process DocumentWorker started (concurrency=${env.WORKER_CONCURRENCY})`);
        } catch (workerErr) {
          logger.error("[Server] Failed to start in-process DocumentWorker:", workerErr);
          try {
            await inProcessWorker.stop(0);
          } catch (stopErr) {
            logger.error("[Server] Error cleaning up failed in-process DocumentWorker:", stopErr);
          }
          inProcessWorker = null;
          throw workerErr;
        }
      }
    }

    const onListen = () => {
      const displayHost = HOST ?? "localhost";
      logger.log(`InsightFlow backend running at http://${displayHost}:${PORT}`);
    };

    const server = options.listen
      ? options.listen(PORT, HOST, onListen)
      : HOST
        ? app.listen(PORT, HOST, onListen)
        : app.listen(PORT, onListen);

    serverInstance = server;

    const shutdownHandler = createGracefulShutdownHandler(server, {
      gracePeriodMs: options.gracePeriodMs,
      disconnectDb,
      logger,
    });

    if (options.registerSignalHandlers !== false) {
      const handleSignal = async (signal: string) => {
        try {
          await shutdownHandler(signal);
          process.exit(0);
        } catch (err) {
          logger.error("[Server] Fatal error during shutdown:", err);
          process.exit(1);
        }
      };

      process.on("SIGTERM", () => void handleSignal("SIGTERM"));
      process.on("SIGINT", () => void handleSignal("SIGINT"));
    }

    return server;
  } catch (error) {
    logger.error("Failed to start InsightFlow:", error);
    if (options.exitOnError !== false) {
      process.exit(1);
    }
    throw error;
  }
};

// Auto-start when executed directly as entrypoint
if (process.argv[1] && import.meta.url === `file://${process.argv[1]}`) {
  void startServer();
}
