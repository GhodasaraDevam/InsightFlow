import { describe, it } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { EventEmitter } from "node:events";
import mongoose from "mongoose";
import app from "../src/app.js";
import { createGracefulShutdownHandler } from "../src/server.js";

// In-memory HTTP simulator that executes Express handlers without opening TCP sockets
function invokeApp(url: string, method = "GET"): Promise<{ status: number; body: any }> {
  return new Promise((resolve) => {
    const socket = new EventEmitter() as any;
    socket.writable = true;
    socket.cork = () => {};
    socket.uncork = () => {};
    socket.destroy = () => {};
    socket.write = () => true;

    const req = new http.IncomingMessage(socket);
    req.method = method;
    req.url = url;
    req.headers = { host: "localhost" };

    const res = new http.ServerResponse(req);
    res.assignSocket(socket);

    let rawBody = "";

    res.write = function (chunk: any, ..._args: any[]) {
      if (chunk) rawBody += chunk.toString();
      return true;
    };

    res.end = function (chunk?: any, ..._args: any[]) {
      if (chunk && typeof chunk !== "function") {
        rawBody += chunk.toString();
      }
      let body: any = {};
      try {
        body = JSON.parse(rawBody);
      } catch {
        body = rawBody;
      }
      resolve({ status: res.statusCode, body });
      return res;
    };

    app(req as any, res as any, () => {
      resolve({ status: res.statusCode, body: rawBody });
    });
  });
}

describe("Phase 4.11.1: API Lifecycle, Readiness & Graceful Shutdown Tests", () => {
  describe("1. Liveness Probe (GET /api/v1/health)", () => {
    it("returns HTTP 200 independently of database connection state", async () => {
      const res = await invokeApp("/api/v1/health");

      assert.strictEqual(res.status, 200);
      assert.strictEqual(res.body.success, true);
      assert.strictEqual(res.body.data.application, "InsightFlow");
      assert.strictEqual(res.body.data.status, "healthy");
    });
  });

  describe("2. Readiness Probe (GET /api/v1/ready)", () => {
    it("returns HTTP 503 when database is disconnected (readyState !== 1)", async () => {
      const originalReadyState = mongoose.connection.readyState;
      try {
        Object.defineProperty(mongoose.connection, "readyState", {
          value: 0,
          configurable: true,
        });

        const res = await invokeApp("/api/v1/ready");

        assert.strictEqual(res.status, 503);
        assert.strictEqual(res.body.success, false);
        assert.strictEqual(res.body.data.status, "not_ready");
        assert.strictEqual(res.body.data.database, "disconnected");
        // Verify no sensitive details leaked
        assert.strictEqual(res.body.uri, undefined);
        assert.strictEqual(res.body.host, undefined);
      } finally {
        Object.defineProperty(mongoose.connection, "readyState", {
          value: originalReadyState,
          configurable: true,
        });
      }
    });

    it("returns HTTP 200 when readyState is 1 and database ping succeeds", async () => {
      const originalReadyState = mongoose.connection.readyState;
      const originalDb = mongoose.connection.db;

      try {
        Object.defineProperty(mongoose.connection, "readyState", {
          value: 1,
          configurable: true,
        });

        // Mock db.admin().ping()
        const mockAdmin = {
          ping: async () => ({ ok: 1 }),
        };
        const mockDb = {
          admin: () => mockAdmin,
        };

        Object.defineProperty(mongoose.connection, "db", {
          value: mockDb,
          configurable: true,
        });

        const res = await invokeApp("/api/v1/ready");

        assert.strictEqual(res.status, 200);
        assert.strictEqual(res.body.success, true);
        assert.strictEqual(res.body.data.status, "ready");
        assert.strictEqual(res.body.data.database, "connected");
      } finally {
        Object.defineProperty(mongoose.connection, "readyState", {
          value: originalReadyState,
          configurable: true,
        });
        Object.defineProperty(mongoose.connection, "db", {
          value: originalDb,
          configurable: true,
        });
      }
    });

    it("returns HTTP 503 when database ping fails or times out", async () => {
      const originalReadyState = mongoose.connection.readyState;
      const originalDb = mongoose.connection.db;

      try {
        Object.defineProperty(mongoose.connection, "readyState", {
          value: 1,
          configurable: true,
        });

        const mockAdmin = {
          ping: async () => {
            throw new Error("MongoNetworkTimeoutError: connection timed out");
          },
        };
        const mockDb = {
          admin: () => mockAdmin,
        };

        Object.defineProperty(mongoose.connection, "db", {
          value: mockDb,
          configurable: true,
        });

        const res = await invokeApp("/api/v1/ready");

        assert.strictEqual(res.status, 503);
        assert.strictEqual(res.body.success, false);
        assert.strictEqual(res.body.data.status, "not_ready");
        assert.strictEqual(res.body.data.database, "unhealthy");
        // Verify raw driver error message is not leaked in response
        assert.doesNotMatch(JSON.stringify(res.body), /MongoNetworkTimeoutError/);
      } finally {
        Object.defineProperty(mongoose.connection, "readyState", {
          value: originalReadyState,
          configurable: true,
        });
        Object.defineProperty(mongoose.connection, "db", {
          value: originalDb,
          configurable: true,
        });
      }
    });
  });

  describe("3. Graceful API Shutdown", () => {
    it("is idempotent: repeated calls return the same promise and do not duplicate shutdown", async () => {
      let closeCallCount = 0;
      let disconnectCallCount = 0;

      const mockServer = {
        close: (cb?: (err?: Error) => void) => {
          closeCallCount++;
          if (cb) setTimeout(() => cb(), 10);
          return mockServer as unknown as http.Server;
        },
        closeIdleConnections: () => {},
        closeAllConnections: () => {},
      } as unknown as http.Server;

      const mockDisconnectDb = async () => {
        disconnectCallCount++;
      };

      const loggedMessages: string[] = [];
      const mockLogger = {
        log: (msg: string) => loggedMessages.push(msg),
        error: (msg: string) => loggedMessages.push(msg),
      };

      const shutdown = createGracefulShutdownHandler(mockServer, {
        gracePeriodMs: 500,
        disconnectDb: mockDisconnectDb,
        logger: mockLogger,
      });

      // Invoke concurrently twice
      const p1 = shutdown("SIGTERM");
      const p2 = shutdown("SIGTERM");

      assert.strictEqual(p1, p2, "Expected identical shutdown promise returned for duplicate signal");

      await Promise.all([p1, p2]);

      assert.strictEqual(closeCallCount, 1, "Server close should only be invoked once");
      assert.strictEqual(disconnectCallCount, 1, "Database disconnect should only be invoked once");
      assert.ok(loggedMessages.some((m) => m.includes("Ignoring duplicate signal")));
    });

    it("stops accepting new connections and closes idle connections immediately", async () => {
      let closeCalled = false;
      let idleConnectionsClosed = false;

      const mockServer = {
        close: (cb?: (err?: Error) => void) => {
          closeCalled = true;
          if (cb) setTimeout(() => cb(), 10);
          return mockServer as unknown as http.Server;
        },
        closeIdleConnections: () => {
          idleConnectionsClosed = true;
        },
        closeAllConnections: () => {},
      } as unknown as http.Server;

      const shutdown = createGracefulShutdownHandler(mockServer, {
        gracePeriodMs: 500,
        disconnectDb: async () => {},
        logger: { log: () => {}, error: () => {} },
      });

      await shutdown("SIGINT");

      assert.strictEqual(closeCalled, true, "server.close() must be called");
      assert.strictEqual(idleConnectionsClosed, true, "server.closeIdleConnections() must be called");
    });

    it("disconnects database only AFTER HTTP connections have closed", async () => {
      const executionOrder: string[] = [];

      const mockServer = {
        close: (cb?: (err?: Error) => void) => {
          executionOrder.push("server_close_initiated");
          setTimeout(() => {
            executionOrder.push("server_close_completed");
            if (cb) cb();
          }, 30);
          return mockServer as unknown as http.Server;
        },
        closeIdleConnections: () => {
          executionOrder.push("idle_connections_closed");
        },
        closeAllConnections: () => {},
      } as unknown as http.Server;

      const mockDisconnectDb = async () => {
        executionOrder.push("database_disconnect_completed");
      };

      const shutdown = createGracefulShutdownHandler(mockServer, {
        gracePeriodMs: 1000,
        disconnectDb: mockDisconnectDb,
        logger: { log: () => {}, error: () => {} },
      });

      await shutdown("SIGTERM");

      assert.deepStrictEqual(executionOrder, [
        "server_close_initiated",
        "idle_connections_closed",
        "server_close_completed",
        "database_disconnect_completed",
      ]);
    });

    it("force-closes lingering connections when grace period expires", async () => {
      let allConnectionsForceClosed = false;
      let dbDisconnected = false;

      const mockServer = {
        close: () => {
          // Intentionally do not invoke cb to simulate lingering active connections
          return mockServer as unknown as http.Server;
        },
        closeIdleConnections: () => {},
        closeAllConnections: () => {
          allConnectionsForceClosed = true;
        },
      } as unknown as http.Server;

      const mockDisconnectDb = async () => {
        dbDisconnected = true;
      };

      const shutdown = createGracefulShutdownHandler(mockServer, {
        gracePeriodMs: 50,
        disconnectDb: mockDisconnectDb,
        logger: { log: () => {}, error: () => {} },
      });

      await shutdown("SIGTERM");

      assert.strictEqual(
        allConnectionsForceClosed,
        true,
        "server.closeAllConnections() must be called when grace period expires"
      );
      assert.strictEqual(
        dbDisconnected,
        true,
        "database must be disconnected after forced termination"
      );
    });

    it("handles database disconnect error gracefully without throwing unhandled rejection", async () => {
      const mockServer = {
        close: (cb?: (err?: Error) => void) => {
          if (cb) setTimeout(() => cb(), 10);
          return mockServer as unknown as http.Server;
        },
        closeIdleConnections: () => {},
        closeAllConnections: () => {},
      } as unknown as http.Server;

      const loggedErrors: string[] = [];
      const mockDisconnectDb = async () => {
        throw new Error("Simulated network error during disconnect");
      };

      const shutdown = createGracefulShutdownHandler(mockServer, {
        gracePeriodMs: 100,
        disconnectDb: mockDisconnectDb,
        logger: {
          log: () => {},
          error: (msg: string) => loggedErrors.push(msg),
        },
      });

      // Should resolve cleanly without rethrowing or crashing
      await shutdown("SIGTERM");

      assert.ok(
        loggedErrors.some((m) => m.includes("Error disconnecting database during shutdown")),
        "Error must be caught and logged safely"
      );
    });
  });
});
