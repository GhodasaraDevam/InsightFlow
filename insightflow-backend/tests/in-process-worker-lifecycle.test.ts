import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import type http from "node:http";
import { envSchema } from "../src/config/env.js";
import {
  createGracefulShutdownHandler,
  startServer,
  inProcessWorker,
  resetInProcessWorkerForTest,
  type InProcessWorkerHandle,
} from "../src/server.js";
import { DocumentWorker } from "../src/workers/document-worker.js";

function createMockServer(onClose?: () => void): http.Server {
  const mockServer = {
    close: (cb?: (err?: Error) => void) => {
      if (onClose) onClose();
      if (cb) setTimeout(() => cb(), 10);
      return mockServer as unknown as http.Server;
    },
    closeIdleConnections: () => {},
    closeAllConnections: () => {},
  } as unknown as http.Server;
  return mockServer;
}

describe("Milestone 8.4B: In-Process Worker Startup & Graceful Shutdown", () => {
  const baseEnv: Record<string, string> = {
    NODE_ENV: "development",
    PORT: "5000",
    FRONTEND_URL: "http://localhost:5173",
    MONGODB_URI: "mongodb://127.0.0.1:27017/insightflow_test",
    JWT_ACCESS_SECRET: "a_very_long_jwt_access_secret_for_testing_purposes_only_32_chars",
    JWT_REFRESH_SECRET: "a_very_long_jwt_refresh_secret_for_testing_purposes_only_32_chars",
  };

  beforeEach(() => {
    resetInProcessWorkerForTest();
  });

  afterEach(() => {
    resetInProcessWorkerForTest();
  });

  describe("Environment Configuration (ENABLE_IN_PROCESS_WORKER)", () => {
    it("defaults ENABLE_IN_PROCESS_WORKER to false and WORKER_CONCURRENCY to 1", () => {
      const parsed = envSchema.safeParse(baseEnv);
      assert.strictEqual(parsed.success, true);
      if (parsed.success) {
        assert.strictEqual(parsed.data.ENABLE_IN_PROCESS_WORKER, false);
        assert.strictEqual(parsed.data.WORKER_CONCURRENCY, 1);
      }
    });

    it("parses ENABLE_IN_PROCESS_WORKER='true' as true and 'false' as false", () => {
      const enabled = envSchema.safeParse({
        ...baseEnv,
        ENABLE_IN_PROCESS_WORKER: "true",
      });
      assert.strictEqual(enabled.success, true);
      if (enabled.success) {
        assert.strictEqual(enabled.data.ENABLE_IN_PROCESS_WORKER, true);
      }

      const disabled = envSchema.safeParse({
        ...baseEnv,
        ENABLE_IN_PROCESS_WORKER: "false",
      });
      assert.strictEqual(disabled.success, true);
      if (disabled.success) {
        assert.strictEqual(disabled.data.ENABLE_IN_PROCESS_WORKER, false);
      }
    });
  });

  describe("Conditional In-Process Worker Startup", () => {
    it("does not create or start worker when ENABLE_IN_PROCESS_WORKER is false", async () => {
      let createWorkerCount = 0;
      let startWorkerCount = 0;
      const mockServer = createMockServer();

      await startServer({
        enableInProcessWorker: false,
        connectDb: async () => {},
        createWorker: () => {
          createWorkerCount++;
          return {
            start: async () => {
              startWorkerCount++;
            },
            stop: async () => {},
            getStatus: () => ({
              workerId: "mock-worker",
              isRunning: false,
              isShuttingDown: false,
              activeJobsCount: 0,
            }),
          };
        },
        listen: (_port, _host, onListen) => {
          onListen();
          return mockServer;
        },
        registerSignalHandlers: false,
        exitOnError: false,
        logger: { log: () => {}, error: () => {} },
      });

      assert.strictEqual(createWorkerCount, 0);
      assert.strictEqual(startWorkerCount, 0);
      assert.strictEqual(inProcessWorker, null);
    });

    it("starts worker exactly once when enabled, even if startServer is called twice", async () => {
      let createWorkerCount = 0;
      let startWorkerCount = 0;
      let isRunning = false;
      const mockServer = createMockServer();

      const createWorker = (): InProcessWorkerHandle => {
        createWorkerCount++;
        return {
          start: async () => {
            startWorkerCount++;
            isRunning = true;
          },
          stop: async () => {
            isRunning = false;
          },
          getStatus: () => ({
            workerId: "mock-worker-1",
            isRunning,
            isShuttingDown: false,
            activeJobsCount: 0,
          }),
        };
      };

      await startServer({
        enableInProcessWorker: true,
        connectDb: async () => {},
        createWorker,
        listen: (_port, _host, onListen) => {
          onListen();
          return mockServer;
        },
        registerSignalHandlers: false,
        exitOnError: false,
        logger: { log: () => {}, error: () => {} },
      });

      await startServer({
        enableInProcessWorker: true,
        connectDb: async () => {},
        createWorker,
        listen: (_port, _host, onListen) => {
          onListen();
          return mockServer;
        },
        registerSignalHandlers: false,
        exitOnError: false,
        logger: { log: () => {}, error: () => {} },
      });

      assert.strictEqual(createWorkerCount, 1);
      assert.strictEqual(startWorkerCount, 1);
      assert.ok(inProcessWorker !== null);
    });

    it("starts worker only after MongoDB connects successfully", async () => {
      const order: string[] = [];
      const mockServer = createMockServer();

      await startServer({
        enableInProcessWorker: true,
        connectDb: async () => {
          order.push("db_connect_start");
          await new Promise((r) => setTimeout(r, 15));
          order.push("db_connect_success");
        },
        createWorker: () => ({
          start: async () => {
            order.push("worker_start");
          },
          stop: async () => {},
          getStatus: () => ({
            workerId: "mock-worker-order",
            isRunning: false,
            isShuttingDown: false,
            activeJobsCount: 0,
          }),
        }),
        listen: (_port, _host, onListen) => {
          order.push("http_listen");
          onListen();
          return mockServer;
        },
        registerSignalHandlers: false,
        exitOnError: false,
        logger: { log: () => {}, error: () => {} },
      });

      assert.deepStrictEqual(order, [
        "db_connect_start",
        "db_connect_success",
        "worker_start",
        "http_listen",
      ]);
    });

    it("prevents worker startup if database connection fails", async () => {
      let createWorkerCount = 0;
      let startWorkerCount = 0;
      let listenCount = 0;

      await assert.rejects(
        () =>
          startServer({
            enableInProcessWorker: true,
            connectDb: async () => {
              throw new Error("MongoDB connection refused");
            },
            createWorker: () => {
              createWorkerCount++;
              return {
                start: async () => {
                  startWorkerCount++;
                },
                stop: async () => {},
                getStatus: () => ({
                  workerId: "mock-worker",
                  isRunning: false,
                  isShuttingDown: false,
                  activeJobsCount: 0,
                }),
              };
            },
            listen: () => {
              listenCount++;
              return createMockServer();
            },
            registerSignalHandlers: false,
            exitOnError: false,
            logger: { log: () => {}, error: () => {} },
          }),
        /MongoDB connection refused/
      );

      assert.strictEqual(createWorkerCount, 0);
      assert.strictEqual(startWorkerCount, 0);
      assert.strictEqual(listenCount, 0);
      assert.strictEqual(inProcessWorker, null);
    });

    it("cleans up partially initialized worker if worker.start() throws", async () => {
      let stopCalls = 0;
      const loggedErrors: string[] = [];

      await assert.rejects(
        () =>
          startServer({
            enableInProcessWorker: true,
            connectDb: async () => {},
            createWorker: () => ({
              start: async () => {
                throw new Error("Worker startup failure");
              },
              stop: async () => {
                stopCalls++;
              },
              getStatus: () => ({
                workerId: "mock-worker-fail",
                isRunning: false,
                isShuttingDown: false,
                activeJobsCount: 0,
              }),
            }),
            listen: () => createMockServer(),
            registerSignalHandlers: false,
            exitOnError: false,
            logger: {
              log: () => {},
              error: (msg) => loggedErrors.push(msg),
            },
          }),
        /Worker startup failure/
      );

      assert.strictEqual(stopCalls, 1);
      assert.strictEqual(inProcessWorker, null);
      assert.ok(loggedErrors.some((m) => m.includes("Failed to start in-process DocumentWorker")));
    });
  });

  describe("Graceful Shutdown Ordering with In-Process Worker", () => {
    it("stops HTTP server, then stops worker, then disconnects MongoDB", async () => {
      const executionOrder: string[] = [];

      const mockServer = {
        close: (cb?: (err?: Error) => void) => {
          executionOrder.push("http_close_initiated");
          setTimeout(() => {
            executionOrder.push("http_close_completed");
            if (cb) cb();
          }, 20);
          return mockServer as unknown as http.Server;
        },
        closeIdleConnections: () => {
          executionOrder.push("http_close_idle");
        },
        closeAllConnections: () => {},
      } as unknown as http.Server;

      const shutdown = createGracefulShutdownHandler(mockServer, {
        gracePeriodMs: 500,
        workerGracePeriodMs: 300,
        stopWorker: async (graceMs) => {
          executionOrder.push(`worker_stop_initiated:${graceMs}`);
          await new Promise((r) => setTimeout(r, 15));
          executionOrder.push("worker_stop_completed");
        },
        disconnectDb: async () => {
          executionOrder.push("db_disconnect_completed");
        },
        logger: { log: () => {}, error: () => {} },
      });

      await shutdown("SIGTERM");

      assert.deepStrictEqual(executionOrder, [
        "http_close_initiated",
        "http_close_idle",
        "http_close_completed",
        "worker_stop_initiated:300",
        "worker_stop_completed",
        "db_disconnect_completed",
      ]);
    });

    it("does not stop worker or disconnect DB multiple times on repeated SIGTERM/SIGINT", async () => {
      let httpCloseCount = 0;
      let workerStopCount = 0;
      let dbDisconnectCount = 0;

      const mockServer = createMockServer(() => {
        httpCloseCount++;
      });

      const shutdown = createGracefulShutdownHandler(mockServer, {
        gracePeriodMs: 500,
        stopWorker: async () => {
          workerStopCount++;
          await new Promise((r) => setTimeout(r, 15));
        },
        disconnectDb: async () => {
          dbDisconnectCount++;
        },
        logger: { log: () => {}, error: () => {} },
      });

      const p1 = shutdown("SIGTERM");
      const p2 = shutdown("SIGINT");
      const p3 = shutdown("SIGTERM");

      assert.strictEqual(p1, p2);
      assert.strictEqual(p2, p3);

      await Promise.all([p1, p2, p3]);

      assert.strictEqual(httpCloseCount, 1);
      assert.strictEqual(workerStopCount, 1);
      assert.strictEqual(dbDisconnectCount, 1);
    });
  });

  describe("Standalone Worker Compatibility", () => {
    it("does not auto-start standalone worker on import and preserves DocumentWorker lifecycle", async () => {
      // Importing DocumentWorker in this test process must not start a worker automatically
      assert.strictEqual(inProcessWorker, null);

      const worker = new DocumentWorker({
        workerId: "standalone-compat-test",
        pollIntervalMs: 5000,
        staleRecoveryIntervalMs: 5000,
      });

      const initialStatus = worker.getStatus();
      assert.strictEqual(initialStatus.isRunning, false);
      assert.strictEqual(initialStatus.isShuttingDown, false);
      assert.strictEqual(initialStatus.activeJobsCount, 0);

      // Stopping an unstarted worker should be a safe no-op
      await worker.stop(50);
      assert.strictEqual(worker.getStatus().isRunning, false);
    });
  });
});
