import "dotenv/config";
import type { Server } from "node:http";
import app from "./app.js";
import { connectDatabase, disconnectDatabase } from "./config/database.js";
import { env } from "./config/env.js";

const PORT = env.PORT;
export const DEFAULT_SHUTDOWN_GRACE_PERIOD_MS = 10000;

export interface GracefulShutdownOptions {
  gracePeriodMs?: number;
  disconnectDb?: () => Promise<void>;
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
 * 5. Disconnects database cleanly only after HTTP connections are terminated.
 */
export function createGracefulShutdownHandler(
  server: Server,
  options: GracefulShutdownOptions = {}
): (signal: string) => Promise<void> {
  const gracePeriodMs =
    options.gracePeriodMs ??
    (Number(process.env.SHUTDOWN_GRACE_PERIOD_MS) || env.SHUTDOWN_GRACE_PERIOD_MS || DEFAULT_SHUTDOWN_GRACE_PERIOD_MS);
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

      // 4. Disconnect Mongoose after HTTP connections are drained or force-closed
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

export const startServer = async (): Promise<Server> => {
  try {
    await connectDatabase();

    const server = app.listen(PORT, () => {
      console.log(`InsightFlow backend running at http://localhost:${PORT}`);
    });

    serverInstance = server;

    const shutdownHandler = createGracefulShutdownHandler(server);

    const handleSignal = async (signal: string) => {
      try {
        await shutdownHandler(signal);
        process.exit(0);
      } catch (err) {
        console.error("[Server] Fatal error during shutdown:", err);
        process.exit(1);
      }
    };

    process.on("SIGTERM", () => void handleSignal("SIGTERM"));
    process.on("SIGINT", () => void handleSignal("SIGINT"));

    return server;
  } catch (error) {
    console.error("Failed to start InsightFlow:", error);
    process.exit(1);
  }
};

// Auto-start when executed directly as entrypoint
if (process.argv[1] && import.meta.url === `file://${process.argv[1]}`) {
  void startServer();
}
