import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import mongoose from "mongoose";
import { extractAndValidateDatabaseName } from "./test-env-guard.js";
import { connectTestDb, cleanupTestData } from "./test-helper.js";
import { env } from "../src/config/env.js";

describe("Phase 4.11.1: Test Harness Isolation & Database Guard Tests", () => {
  describe("1. extractAndValidateDatabaseName", () => {
    it("rejects missing, undefined, or empty URI", () => {
      assert.throws(
        () => extractAndValidateDatabaseName(""),
        /TEST_MONGODB_URI is required/
      );
      assert.throws(
        () => extractAndValidateDatabaseName("   "),
        /TEST_MONGODB_URI is required/
      );
    });

    it("rejects invalid URI structure", () => {
      assert.throws(
        () => extractAndValidateDatabaseName("not_a_valid_uri"),
        /not a valid MongoDB URI format/
      );
    });

    it("rejects URI without a database name", () => {
      assert.throws(
        () => extractAndValidateDatabaseName("mongodb://localhost:27017"),
        /must explicitly specify a database name/
      );
      assert.throws(
        () => extractAndValidateDatabaseName("mongodb://localhost:27017/"),
        /must explicitly specify a database name/
      );
      assert.throws(
        () => extractAndValidateDatabaseName("mongodb+srv://user:pass@cluster.mongodb.net/?retryWrites=true"),
        /must explicitly specify a database name/
      );
    });

    it("rejects production-like, development, or ambiguous database names", () => {
      const forbiddenNames = [
        "insightflow",
        "insightflow_production",
        "insightflow_dev",
        "production",
        "dev",
        "test_insightflow", // Must END with _test or -test, not start with it
        "testing",
        "admin",
        "local",
      ];

      for (const name of forbiddenNames) {
        assert.throws(
          () => extractAndValidateDatabaseName(`mongodb://localhost:27017/${name}`),
          new RegExp(`database name must end with '_test' or '-test'.*${name}.*rejected`),
          `Expected database name '${name}' to be rejected`
        );
      }
    });

    it("accepts valid test database names ending with '_test' or '-test'", () => {
      const validUris = [
        { uri: "mongodb://127.0.0.1:27017/insightflow_test", expectedDb: "insightflow_test" },
        { uri: "mongodb://localhost:27017/insightflow-test", expectedDb: "insightflow-test" },
        { uri: "mongodb+srv://user:pass@cluster.mongodb.net/insightflow_test?retryWrites=true&w=majority", expectedDb: "insightflow_test" },
        { uri: "mongodb://db.internal:27017/my_app_ci_test", expectedDb: "my_app_ci_test" },
      ];

      for (const { uri, expectedDb } of validUris) {
        const parsedName = extractAndValidateDatabaseName(uri);
        assert.strictEqual(parsedName, expectedDb);
      }
    });

    it("never exposes credentials in error messages", () => {
      const uriWithSecret = "mongodb+srv://super_admin:P@ssword123!@cluster0.72epeyi.mongodb.net/production_db?retryWrites=true";
      try {
        extractAndValidateDatabaseName(uriWithSecret);
        assert.fail("Expected extractAndValidateDatabaseName to throw for production_db");
      } catch (err: unknown) {
        const msg = (err as Error).message;
        assert.doesNotMatch(msg, /super_admin/);
        assert.doesNotMatch(msg, /P@ssword123!/);
        assert.doesNotMatch(msg, /cluster0\.72epeyi\.mongodb\.net/);
        assert.match(msg, /production_db/);
      }
    });
  });

  describe("2. connectTestDb Fail-Closed Guard", () => {
    it("fails closed when TEST_MONGODB_URI is not set", async () => {
      const originalTestUri = process.env.TEST_MONGODB_URI;
      try {
        delete process.env.TEST_MONGODB_URI;
        await assert.rejects(
          async () => connectTestDb(),
          /connectTestDb requires TEST_MONGODB_URI to be explicitly configured/
        );
      } finally {
        if (originalTestUri) {
          process.env.TEST_MONGODB_URI = originalTestUri;
        }
      }
    });

    it("fails closed when TEST_MONGODB_URI points to a non-test database", async () => {
      const originalTestUri = process.env.TEST_MONGODB_URI;
      try {
        process.env.TEST_MONGODB_URI = "mongodb://localhost:27017/production_insightflow";
        await assert.rejects(
          async () => connectTestDb(),
          /database name must end with '_test' or '-test'/
        );
      } finally {
        if (originalTestUri) {
          process.env.TEST_MONGODB_URI = originalTestUri;
        } else {
          delete process.env.TEST_MONGODB_URI;
        }
      }
    });
  });

  describe("3. cleanupTestData Safety & ReadyState Guards", () => {
    it("safely no-ops when readyState is 0 (disconnected) without calling deleteMany or timing out", async () => {
      const originalReadyState = mongoose.connection.readyState;
      try {
        // Force readyState = 0
        Object.defineProperty(mongoose.connection, "readyState", {
          value: 0,
          configurable: true,
        });

        // This would time out after 10000ms if deleteMany was called while disconnected
        await cleanupTestData("test-disconnected@example.com");
        assert.ok(true, "Cleanup safely no-ops without error when disconnected");
      } finally {
        Object.defineProperty(mongoose.connection, "readyState", {
          value: originalReadyState,
          configurable: true,
        });
      }
    });

    it("safely no-ops when readyState is 2 (connecting) or 3 (disconnecting)", async () => {
      const originalReadyState = mongoose.connection.readyState;
      try {
        for (const state of [2, 3]) {
          Object.defineProperty(mongoose.connection, "readyState", {
            value: state,
            configurable: true,
          });
          await cleanupTestData("test-transitioning@example.com");
          assert.ok(true, `Cleanup safely no-ops without error when readyState is ${state}`);
        }
      } finally {
        Object.defineProperty(mongoose.connection, "readyState", {
          value: originalReadyState,
          configurable: true,
        });
      }
    });

    it("rejects cleanup if readyState is 1 but connected database is not a verified test database", async () => {
      const originalReadyState = mongoose.connection.readyState;
      const originalName = mongoose.connection.name;
      try {
        Object.defineProperty(mongoose.connection, "readyState", {
          value: 1,
          configurable: true,
        });
        Object.defineProperty(mongoose.connection, "name", {
          value: "insightflow_production",
          configurable: true,
        });

        await assert.rejects(
          async () => cleanupTestData("test@example.com"),
          /Refusing cleanup on database 'insightflow_production'.*restricted to databases ending with '_test' or '-test'/
        );
      } finally {
        Object.defineProperty(mongoose.connection, "readyState", {
          value: originalReadyState,
          configurable: true,
        });
        Object.defineProperty(mongoose.connection, "name", {
          value: originalName,
          configurable: true,
        });
      }
    });
  });

  describe("4. Phase 4.11.1.1: MongoDB URI Consistency & Regression Invariants", () => {
    it("1. When .env/MONGODB_URI points to dev and TEST_MONGODB_URI points to insightflow_test, the actual connection receives the test URI", async () => {
      const origConnect = mongoose.connect;
      const origEnvUri = process.env.MONGODB_URI;
      const origTestUri = process.env.TEST_MONGODB_URI;
      const origReadyState = mongoose.connection.readyState;

      let capturedConnectUri: string | null = null;
      try {
        process.env.MONGODB_URI = "mongodb://localhost:27017/insightflow_dev";
        process.env.TEST_MONGODB_URI = "mongodb://localhost:27017/insightflow_test";

        Object.defineProperty(mongoose.connection, "readyState", {
          value: 0,
          configurable: true,
        });

        (mongoose as any).connect = async (uri: string) => {
          capturedConnectUri = uri;
          return mongoose;
        };

        await connectTestDb();

        assert.strictEqual(
          capturedConnectUri,
          "mongodb://localhost:27017/insightflow_test",
          "mongoose.connect must receive the validated TEST_MONGODB_URI, not MONGODB_URI"
        );
        assert.strictEqual(process.env.MONGODB_URI, "mongodb://localhost:27017/insightflow_test");
        assert.strictEqual(env.MONGODB_URI, "mongodb://localhost:27017/insightflow_test");
      } finally {
        mongoose.connect = origConnect;
        Object.defineProperty(mongoose.connection, "readyState", {
          value: origReadyState,
          configurable: true,
        });
        if (origEnvUri) process.env.MONGODB_URI = origEnvUri;
        else delete process.env.MONGODB_URI;
        if (origTestUri) process.env.TEST_MONGODB_URI = origTestUri;
        else delete process.env.TEST_MONGODB_URI;
      }
    });

    it("2. When TEST_MONGODB_URI is missing, database-dependent tests fail before any connection attempt", async () => {
      const origConnect = mongoose.connect;
      const origTestUri = process.env.TEST_MONGODB_URI;
      const origReadyState = mongoose.connection.readyState;

      let connectionAttempted = false;
      try {
        delete process.env.TEST_MONGODB_URI;
        process.env.MONGODB_URI = "mongodb://localhost:27017/insightflow_dev";

        Object.defineProperty(mongoose.connection, "readyState", {
          value: 0,
          configurable: true,
        });

        (mongoose as any).connect = async () => {
          connectionAttempted = true;
          return mongoose;
        };

        await assert.rejects(
          async () => connectTestDb(),
          /connectTestDb requires TEST_MONGODB_URI to be explicitly configured/
        );

        assert.strictEqual(
          connectionAttempted,
          false,
          "No connection attempt must occur when TEST_MONGODB_URI is missing"
        );
      } finally {
        mongoose.connect = origConnect;
        Object.defineProperty(mongoose.connection, "readyState", {
          value: origReadyState,
          configurable: true,
        });
        if (origTestUri) process.env.TEST_MONGODB_URI = origTestUri;
      }
    });

    it("3. When TEST_MONGODB_URI points to a non-test database, execution fails before any connection attempt", async () => {
      const origConnect = mongoose.connect;
      const origTestUri = process.env.TEST_MONGODB_URI;
      const origReadyState = mongoose.connection.readyState;

      let connectionAttempted = false;
      try {
        process.env.TEST_MONGODB_URI = "mongodb://localhost:27017/production_cluster";

        Object.defineProperty(mongoose.connection, "readyState", {
          value: 0,
          configurable: true,
        });

        (mongoose as any).connect = async () => {
          connectionAttempted = true;
          return mongoose;
        };

        await assert.rejects(
          async () => connectTestDb(),
          /database name must end with '_test' or '-test'/
        );

        assert.strictEqual(
          connectionAttempted,
          false,
          "No connection attempt must occur when database name is non-test"
        );
      } finally {
        mongoose.connect = origConnect;
        Object.defineProperty(mongoose.connection, "readyState", {
          value: origReadyState,
          configurable: true,
        });
        if (origTestUri) process.env.TEST_MONGODB_URI = origTestUri;
        else delete process.env.TEST_MONGODB_URI;
      }
    });

    it("4. When both variables are present but differ, the validated test URI wins", async () => {
      const origConnect = mongoose.connect;
      const origEnvUri = process.env.MONGODB_URI;
      const origTestUri = process.env.TEST_MONGODB_URI;
      const origReadyState = mongoose.connection.readyState;

      let capturedConnectUri: string | null = null;
      try {
        process.env.MONGODB_URI = "mongodb+srv://admin:pass@cluster.mongodb.net/production_db?retryWrites=true";
        process.env.TEST_MONGODB_URI = "mongodb://localhost:27017/my_verified_test";

        Object.defineProperty(mongoose.connection, "readyState", {
          value: 0,
          configurable: true,
        });

        (mongoose as any).connect = async (uri: string) => {
          capturedConnectUri = uri;
          return mongoose;
        };

        await connectTestDb();

        assert.strictEqual(capturedConnectUri, "mongodb://localhost:27017/my_verified_test");
        assert.strictEqual(process.env.MONGODB_URI, "mongodb://localhost:27017/my_verified_test");
        assert.strictEqual(env.MONGODB_URI, "mongodb://localhost:27017/my_verified_test");
      } finally {
        mongoose.connect = origConnect;
        Object.defineProperty(mongoose.connection, "readyState", {
          value: origReadyState,
          configurable: true,
        });
        if (origEnvUri) process.env.MONGODB_URI = origEnvUri;
        else delete process.env.MONGODB_URI;
        if (origTestUri) process.env.TEST_MONGODB_URI = origTestUri;
        else delete process.env.TEST_MONGODB_URI;
      }
    });

    it("5. The legacy npm test command cannot bypass the guard", () => {
      const packageJsonContent = fs.readFileSync("./package.json", "utf8");
      const pkg = JSON.parse(packageJsonContent);

      assert.ok(
        pkg.scripts.test.includes("--import ./tests/test-env-guard.ts"),
        "The legacy 'test' script must preload test-env-guard.ts to guarantee fail-closed protection"
      );
      assert.ok(
        pkg.scripts["test:integration"].includes("--import ./tests/test-env-guard.ts"),
        "The 'test:integration' script must preload test-env-guard.ts"
      );
    });
  });
});
