/**
 * Test Environment Isolation Guard
 *
 * Enforces fail-closed protection for integration tests.
 * Prevents integration tests from executing against development,
 * staging, or production databases.
 */

export function extractAndValidateDatabaseName(uri: string): string {
  if (!uri || typeof uri !== "string" || uri.trim().length === 0) {
    throw new Error(
      "TEST_MONGODB_URI is required for integration tests but was not provided or is empty.\n" +
      "Refusing to fall back to default or .env MONGODB_URI.\n" +
      "Set TEST_MONGODB_URI to an isolated test database (e.g. mongodb://localhost:27017/insightflow_test)."
    );
  }

  let pathname = "";
  try {
    const parsed = new URL(uri.replace(/^mongodb(\+srv)?:\/\//i, "http://"));
    pathname = parsed.pathname;
  } catch {
    throw new Error("TEST_MONGODB_URI is not a valid MongoDB URI format.");
  }

  const dbName = pathname.replace(/^\//, "").split("?")[0].trim();
  if (!dbName) {
    throw new Error(
      "TEST_MONGODB_URI must explicitly specify a database name ending with '_test' or '-test' (e.g. '.../insightflow_test')."
    );
  }

  const isTestDb = dbName.endsWith("_test") || dbName.endsWith("-test");
  if (!isTestDb) {
    throw new Error(
      `TEST_MONGODB_URI database name must end with '_test' or '-test'. ` +
      `Target database '${dbName}' is rejected to prevent accidental mutation of non-test data.`
    );
  }

  return dbName;
}

export function enforceIntegrationTestEnvironment(): void {
  const testUri = process.env.TEST_MONGODB_URI;
  if (!testUri || testUri.trim().length === 0) {
    console.error(
      "\n❌ [IntegrationTestGuard] FATAL: TEST_MONGODB_URI is required to run integration tests.\n" +
      "Refusing to connect to default or .env MONGODB_URI.\n" +
      "Please set TEST_MONGODB_URI to an explicit test database ending with '_test' or '-test'\n" +
      "(e.g. TEST_MONGODB_URI=mongodb://localhost:27017/insightflow_test npm run test:integration)\n"
    );
    process.exit(1);
  }

  try {
    extractAndValidateDatabaseName(testUri);
  } catch (validationError) {
    console.error(`\n❌ [IntegrationTestGuard] FATAL: ${(validationError as Error).message}\n`);
    process.exit(1);
  }

  // Override MONGODB_URI so application modules importing env.ts consume TEST_MONGODB_URI
  process.env.MONGODB_URI = testUri.trim();
}

// When loaded via tsx --import ./tests/test-env-guard.ts, execute immediately
const isPreloadEntry = process.argv.some((arg) => arg.includes("test-env-guard"));
if (isPreloadEntry) {
  enforceIntegrationTestEnvironment();
}
