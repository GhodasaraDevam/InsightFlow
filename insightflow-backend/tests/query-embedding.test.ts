import { test, describe, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { queryEmbeddingService } from "../src/modules/search/query-embedding.service.js";
import { QueryEmbeddingError } from "../src/modules/search/search.types.js";
import { getMockEmbeddingProvider } from "../src/modules/embeddings/providers/embedding-provider.factory.js";
import { getDefaultEmbeddingProfile } from "../src/modules/embeddings/embedding-profile.js";
import { computeEmbeddingInputHash } from "../src/modules/embeddings/embedding-input-preparer.js";
import { DocumentEmbedding } from "../src/modules/embeddings/document-embedding.model.js";
import { connectTestDb, disconnectTestDb } from "./test-helper.js";

describe("Phase 4.5: Query Embedding Service Unit Tests", () => {
  const mockProvider = getMockEmbeddingProvider();
  const defaultProfile = getDefaultEmbeddingProfile();

  before(async () => {
    await connectTestDb();
  });

  beforeEach(() => {
    mockProvider.resetOptions();
  });

  after(async () => {
    mockProvider.resetOptions();
    await disconnectTestDb();
  });

  test("1. Rejects empty, whitespace-only, or non-string queries", async () => {
    // Non-string
    assert.throws(
      () => queryEmbeddingService.prepareQuery(null as unknown as string),
      (err: unknown) => err instanceof QueryEmbeddingError && err.statusCode === 400
    );

    // Empty string
    assert.throws(
      () => queryEmbeddingService.prepareQuery(""),
      (err: unknown) => err instanceof QueryEmbeddingError && err.statusCode === 400
    );

    // Whitespace only
    assert.throws(
      () => queryEmbeddingService.prepareQuery("   \n\t  "),
      (err: unknown) => err instanceof QueryEmbeddingError && err.statusCode === 400
    );
  });

  test("2. Rejects oversized queries exceeding character limits", () => {
    const oversized = "a".repeat(2001);
    assert.throws(
      () => queryEmbeddingService.prepareQuery(oversized),
      (err: unknown) =>
        err instanceof QueryEmbeddingError &&
        err.statusCode === 400 &&
        err.message.includes("exceeds maximum allowed length")
    );
  });

  test("3. Canonical preparation trims whitespace and estimates tokens accurately", () => {
    const prepared = queryEmbeddingService.prepareQuery("   What is the termination clause?   ");
    assert.strictEqual(prepared.normalizedQuery, "What is the termination clause?");
    assert.strictEqual(prepared.rawQuery, "   What is the termination clause?   ");
    assert.strictEqual(prepared.profile.profileId, defaultProfile.profileId);
    assert.ok(prepared.estimatedTokens > 0);
  });

  test("4. Generates deterministic query embedding with exact profile dimensions", async () => {
    const result = await queryEmbeddingService.generateQueryEmbedding(
      "What are the payment terms?"
    );

    assert.strictEqual(result.query, "What are the payment terms?");
    assert.strictEqual(result.vector.length, defaultProfile.dimensions);
    assert.strictEqual(result.profile.profileId, defaultProfile.profileId);

    // Verify all dimensions are finite numbers
    for (const val of result.vector) {
      assert.strictEqual(typeof val, "number");
      assert.ok(Number.isFinite(val));
    }
  });

  test("5. Different query texts yield distinct embedding vectors (no document vector reuse)", async () => {
    const result1 = await queryEmbeddingService.generateQueryEmbedding("Payment schedule and milestones");
    const result2 = await queryEmbeddingService.generateQueryEmbedding("Confidentiality and nondisclosure terms");

    assert.strictEqual(result1.vector.length, defaultProfile.dimensions);
    assert.strictEqual(result2.vector.length, defaultProfile.dimensions);

    // Vectors must not be identical
    const isIdentical = result1.vector.every((val, idx) => val === result2.vector[idx]);
    assert.strictEqual(isIdentical, false);
  });

  test("6. Query embeddings are never persisted in the DocumentEmbedding database collection", async () => {
    const queryText = `Temporary search query that must not persist ${Date.now()}`;
    const inputHash = computeEmbeddingInputHash(queryText, defaultProfile.profileId);
    await queryEmbeddingService.generateQueryEmbedding(queryText);
    const persisted = await DocumentEmbedding.findOne({ inputHash });
    assert.strictEqual(persisted, null);
  });

  test("7. Handles provider rate limits safely with HTTP 429 classification", async () => {
    mockProvider.setOptions({ failWithRateLimit: true });

    await assert.rejects(
      async () => queryEmbeddingService.generateQueryEmbedding("Any query"),
      (err: unknown) =>
        err instanceof QueryEmbeddingError &&
        err.statusCode === 429 &&
        err.message.includes("Rate limit exceeded")
    );
  });

  test("8. Handles provider transient errors safely with HTTP 503 classification", async () => {
    mockProvider.setOptions({ failWithTransient: true });

    await assert.rejects(
      async () => queryEmbeddingService.generateQueryEmbedding("Any query"),
      (err: unknown) =>
        err instanceof QueryEmbeddingError &&
        err.statusCode === 503 &&
        err.message.includes("temporarily unavailable")
    );
  });

  test("9. Handles provider configuration / auth errors safely with HTTP 500 classification", async () => {
    mockProvider.setOptions({ failWithConfigError: true });

    await assert.rejects(
      async () => queryEmbeddingService.generateQueryEmbedding("Any query"),
      (err: unknown) =>
        err instanceof QueryEmbeddingError &&
        err.statusCode === 500 &&
        err.message.includes("configuration error")
    );
  });

  test("10. Rejects invalid provider output (wrong dimensions or non-finite values)", async () => {
    mockProvider.setOptions({ failWithWrongDimensions: true });

    await assert.rejects(
      async () => queryEmbeddingService.generateQueryEmbedding("Any query"),
      (err: unknown) =>
        err instanceof QueryEmbeddingError &&
        err.statusCode === 502 &&
        err.message.includes("dimension")
    );

    mockProvider.setOptions({ failWithWrongDimensions: false, failWithNonFiniteValue: true });

    await assert.rejects(
      async () => queryEmbeddingService.generateQueryEmbedding("Any query"),
      (err: unknown) =>
        err instanceof QueryEmbeddingError &&
        err.statusCode === 502 &&
        err.message.includes("non-finite")
    );
  });

  test("11. Rejects incompatible 3072-dimensional profile against 1536-dimensional Atlas index", () => {
    assert.throws(
      () => queryEmbeddingService.resolveProfile("openai:text-embedding-3-large:3072:v1"),
      (err: unknown) =>
        err instanceof QueryEmbeddingError &&
        err.statusCode === 400 &&
        err.message.includes("dimension is 3072, but Atlas Vector Search index")
    );
  });

  test("12. Resolves valid compatible 1536-dimensional profile successfully", () => {
    const resolved = queryEmbeddingService.resolveProfile("openai:text-embedding-3-small:1536:v1");
    assert.strictEqual(resolved.dimensions, 1536);
    assert.strictEqual(resolved.profileId, "openai:text-embedding-3-small:1536:v1");
  });

  test("13. Rejects malformed profile strings", () => {
    assert.throws(
      () => queryEmbeddingService.resolveProfile("invalid-profile-format"),
      (err: unknown) => err instanceof Error
    );
  });
});
