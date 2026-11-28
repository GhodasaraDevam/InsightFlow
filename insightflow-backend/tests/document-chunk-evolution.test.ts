import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { Types } from "mongoose";
import { DocumentChunk } from "../src/modules/document-chunks/document-chunk.model.js";
import { ChunkGeneration } from "../src/modules/document-chunks/chunk-generation.model.js";
import {
  ChunkGenerationStatus,
  CHUNK_GENERATION_STATUSES,
} from "../src/modules/document-chunks/chunk-generation.types.js";
import { DocumentModel } from "../src/modules/documents/document.model.js";
import { StorageProvider, ProcessingStatus } from "../src/modules/documents/document.constants.js";
import { env, envSchema } from "../src/config/env.js";
import { cleanupTestData } from "./test-helper.js";
import { User } from "../src/modules/users/user.model.js";
import { Session } from "../src/modules/sessions/session.model.js";
import { ProcessingJob } from "../src/modules/processing-jobs/processing-job.model.js";
import { DocumentExtraction } from "../src/modules/document-processing/document-extraction.model.js";

// Helper for minimal valid document payload
const createValidDocPayload = (userId: Types.ObjectId) => ({
  userId,
  originalName: "test-doc.pdf",
  displayName: "Test Document",
  mimeType: "application/pdf" as const,
  extension: ".pdf" as const,
  fileSize: 1024,
  storageProvider: StorageProvider.LOCAL,
  storageKey: "test-key-123",
  storagePath: "/storage/test-key-123.pdf",
  processingStatus: ProcessingStatus.UPLOADED,
});

describe("Phase 4.3.1: Model, Types & Index Evolution Tests", () => {
  // =========================================================================
  // 1. Valid Chunk Creation with Generation Lineage
  // =========================================================================
  describe("1. DocumentChunk: Valid creation with generation lineage", () => {
    test("creates a valid document chunk with full generation and extraction lineage", async () => {
      const userId = new Types.ObjectId();
      const documentId = new Types.ObjectId();
      const extractionId = new Types.ObjectId();

      const chunk = new DocumentChunk({
        userId,
        documentId,
        extractionId,
        extractionVersion: 2,
        generationId: "gen_550e8400-e29b-41d4-a716-446655440000",
        chunkIndex: 0,
        content: "This is a valid extracted chunk content.",
        characterCount: 40,
        tokenCount: 8,
        pageNumber: 1,
        pageStart: 1,
        pageEnd: 2,
        startOffset: 0,
        endOffset: 40,
        chunkerVersion: "v1.0.0",
        metadata: {
          section: "Introduction",
          heading: "Overview",
        },
      });

      await chunk.validate();
      assert.strictEqual(chunk.generationId, "gen_550e8400-e29b-41d4-a716-446655440000");
      assert.strictEqual(chunk.extractionVersion, 2);
      assert.strictEqual(chunk.pageStart, 1);
      assert.strictEqual(chunk.pageEnd, 2);
      assert.strictEqual(chunk.characterCount, 40);
      assert.strictEqual(chunk.chunkerVersion, "v1.0.0");
      assert.ok(chunk.extractionId?.equals(extractionId));
    });

    test("validates page ranges: pageEnd cannot be less than pageStart", async () => {
      const chunk = new DocumentChunk({
        userId: new Types.ObjectId(),
        documentId: new Types.ObjectId(),
        generationId: "gen_test_pages",
        chunkIndex: 0,
        content: "Valid chunk content",
        pageStart: 5,
        pageEnd: 4, // Invalid: pageEnd < pageStart
      });

      await assert.rejects(
        async () => await chunk.validate(),
        (err: any) => {
          assert.ok(err.errors["pageEnd"]);
          assert.ok(err.errors["pageEnd"].message.includes("Page end cannot be less than page start"));
          return true;
        }
      );
    });

    test("accepts pageEnd equal to pageStart (single page span)", async () => {
      const chunk = new DocumentChunk({
        userId: new Types.ObjectId(),
        documentId: new Types.ObjectId(),
        generationId: "gen_test_pages",
        chunkIndex: 0,
        content: "Valid single-page content",
        pageStart: 3,
        pageEnd: 3,
      });

      await chunk.validate();
      assert.strictEqual(chunk.pageStart, 3);
      assert.strictEqual(chunk.pageEnd, 3);
    });

    test("rejects non-positive and non-integer page numbers", async () => {
      const chunk1 = new DocumentChunk({
        userId: new Types.ObjectId(),
        documentId: new Types.ObjectId(),
        generationId: "gen_test_pages",
        chunkIndex: 0,
        content: "Valid chunk",
        pageStart: 0, // Invalid: min is 1
      });
      await assert.rejects(async () => await chunk1.validate());

      const chunk2 = new DocumentChunk({
        userId: new Types.ObjectId(),
        documentId: new Types.ObjectId(),
        generationId: "gen_test_pages",
        chunkIndex: 0,
        content: "Valid chunk",
        pageStart: 1.5, // Invalid: float
      });
      await assert.rejects(async () => await chunk2.validate());
    });

    test("validates characterCount: non-negative integer required", async () => {
      const negativeChunk = new DocumentChunk({
        userId: new Types.ObjectId(),
        documentId: new Types.ObjectId(),
        generationId: "gen_test_chars",
        chunkIndex: 0,
        content: "Valid chunk",
        characterCount: -1,
      });
      await assert.rejects(async () => await negativeChunk.validate());

      const floatChunk = new DocumentChunk({
        userId: new Types.ObjectId(),
        documentId: new Types.ObjectId(),
        generationId: "gen_test_chars",
        chunkIndex: 0,
        content: "Valid chunk",
        characterCount: 12.5,
      });
      await assert.rejects(async () => await floatChunk.validate());
    });

    test("enforces deterministic chunkIndex constraints", async () => {
      const negativeIdx = new DocumentChunk({
        userId: new Types.ObjectId(),
        documentId: new Types.ObjectId(),
        generationId: "gen_test_idx",
        chunkIndex: -1,
        content: "Content",
      });
      await assert.rejects(async () => await negativeIdx.validate());

      const floatIdx = new DocumentChunk({
        userId: new Types.ObjectId(),
        documentId: new Types.ObjectId(),
        generationId: "gen_test_idx",
        chunkIndex: 1.5,
        content: "Content",
      });
      await assert.rejects(async () => await floatIdx.validate());
    });
  });

  // =========================================================================
  // 2. Rejection of Missing or Empty generationId for New Chunks
  // =========================================================================
  describe("2. DocumentChunk: Rejection of missing/empty generationId for new chunks", () => {
    test("rejects new chunk with missing generationId", async () => {
      const chunk = new DocumentChunk({
        userId: new Types.ObjectId(),
        documentId: new Types.ObjectId(),
        chunkIndex: 0,
        content: "Chunk content without generationId",
      });

      await assert.rejects(
        async () => await chunk.validate(),
        (err: any) => {
          assert.ok(err.errors["generationId"]);
          assert.ok(err.errors["generationId"].message.includes("Generation ID is required"));
          return true;
        }
      );
    });

    test("rejects new chunk with empty string generationId", async () => {
      const chunk = new DocumentChunk({
        userId: new Types.ObjectId(),
        documentId: new Types.ObjectId(),
        generationId: "",
        chunkIndex: 0,
        content: "Chunk content with empty generationId",
      });

      await assert.rejects(
        async () => await chunk.validate(),
        (err: any) => {
          assert.ok(err.errors["generationId"]);
          return true;
        }
      );
    });

    test("rejects new chunk with whitespace-only generationId", async () => {
      const chunk = new DocumentChunk({
        userId: new Types.ObjectId(),
        documentId: new Types.ObjectId(),
        generationId: "     ",
        chunkIndex: 0,
        content: "Chunk content with whitespace generationId",
      });

      await assert.rejects(
        async () => await chunk.validate(),
        (err: any) => {
          assert.ok(err.errors["generationId"]);
          return true;
        }
      );
    });
  });

  // =========================================================================
  // 3. Legacy Chunk Read Compatibility
  // =========================================================================
  describe("3. DocumentChunk: Legacy chunk read compatibility", () => {
    test("successfully hydrates a legacy chunk without generationId, extractionId, or extractionVersion", async () => {
      const legacyId = new Types.ObjectId();
      const userId = new Types.ObjectId();
      const documentId = new Types.ObjectId();

      const legacyData = {
        _id: legacyId,
        userId,
        documentId,
        chunkIndex: 3,
        content: "Legacy chunk content extracted before Phase 4.3",
        tokenCount: 10,
        characterCount: 48,
        pageNumber: 2,
        metadata: {
          section: "Legacy Section",
        },
        createdAt: new Date("2026-10-01T00:00:00Z"),
        updatedAt: new Date("2026-10-01T00:00:00Z"),
      };

      const hydrated = DocumentChunk.hydrate(legacyData);

      assert.strictEqual(hydrated.generationId, undefined, "generationId must remain undefined for legacy records");
      assert.strictEqual(hydrated.extractionId, undefined, "extractionId must not be fabricated for legacy records");
      assert.strictEqual(hydrated.extractionVersion, undefined, "extractionVersion must not be fabricated for legacy records");
      assert.strictEqual(hydrated.chunkerVersion, undefined, "chunkerVersion must remain undefined for legacy records");
      assert.strictEqual(hydrated.pageStart, undefined, "pageStart must remain undefined for legacy records");
      assert.strictEqual(hydrated.pageEnd, undefined, "pageEnd must remain undefined for legacy records");

      // Preserves original fields
      assert.ok(hydrated._id.equals(legacyId));
      assert.strictEqual(hydrated.chunkIndex, 3);
      assert.strictEqual(hydrated.content, "Legacy chunk content extracted before Phase 4.3");

      // Validating hydrated legacy chunk must not fail on generationId (isNew === false)
      await hydrated.validate();
    });
  });

  // =========================================================================
  // 4. Valid and Invalid Generation Lifecycle States
  // =========================================================================
  describe("4. ChunkGeneration: Valid and invalid lifecycle states", () => {
    test("accepts all valid lifecycle states: staging, active, superseded, abandoned", async () => {
      const validStates = ["staging", "active", "superseded", "abandoned"] as const;

      assert.deepStrictEqual(
        CHUNK_GENERATION_STATUSES,
        validStates,
        "CHUNK_GENERATION_STATUSES must match expected lifecycle states"
      );
      assert.strictEqual(ChunkGenerationStatus.STAGING, "staging");
      assert.strictEqual(ChunkGenerationStatus.ACTIVE, "active");
      assert.strictEqual(ChunkGenerationStatus.SUPERSEDED, "superseded");
      assert.strictEqual(ChunkGenerationStatus.ABANDONED, "abandoned");

      for (const status of validStates) {
        const gen = new ChunkGeneration({
          generationId: `gen_${status}`,
          documentId: new Types.ObjectId(),
          userId: new Types.ObjectId(),
          status,
        });

        await gen.validate();
        assert.strictEqual(gen.status, status);
      }
    });

    test("rejects invalid or obsolete lifecycle states", async () => {
      const invalidStates = ["completed", "failed", "pending", "processing", "draft", "", "UNKNOWN"];

      for (const invalid of invalidStates) {
        const gen = new ChunkGeneration({
          generationId: "gen_invalid",
          documentId: new Types.ObjectId(),
          userId: new Types.ObjectId(),
          status: invalid as any,
        });

        await assert.rejects(
          async () => await gen.validate(),
          (err: any) => {
            assert.ok(err.errors["status"], `Expected status '${invalid}' to be rejected`);
            return true;
          }
        );
      }
    });
  });

  // =========================================================================
  // 5. Generation Ownership and Required Fields
  // =========================================================================
  describe("5. ChunkGeneration: Ownership and required fields", () => {
    test("defaults status to staging and isMigration to false", async () => {
      const gen = new ChunkGeneration({
        generationId: "gen_default_test",
        documentId: new Types.ObjectId(),
        userId: new Types.ObjectId(),
      });

      await gen.validate();
      assert.strictEqual(gen.status, "staging");
      assert.strictEqual(gen.isMigration, false);
      assert.strictEqual(gen.expectedChunkCount, 0);
      assert.strictEqual(gen.stagedChunkCount, 0);
    });

    test("rejects missing generationId, documentId, or userId", async () => {
      const noGenId = new ChunkGeneration({
        documentId: new Types.ObjectId(),
        userId: new Types.ObjectId(),
      });
      await assert.rejects(async () => await noGenId.validate());

      const emptyGenId = new ChunkGeneration({
        generationId: "   ",
        documentId: new Types.ObjectId(),
        userId: new Types.ObjectId(),
      });
      await assert.rejects(async () => await emptyGenId.validate());

      const noDocId = new ChunkGeneration({
        generationId: "gen_no_doc",
        userId: new Types.ObjectId(),
      });
      await assert.rejects(async () => await noDocId.validate());

      const noUserId = new ChunkGeneration({
        generationId: "gen_no_user",
        documentId: new Types.ObjectId(),
      });
      await assert.rejects(async () => await noUserId.validate());
    });

    test("supports normal worker generations with jobId and leaseToken without conflating migration fields", async () => {
      const jobId = new Types.ObjectId();
      const gen = new ChunkGeneration({
        generationId: "gen_worker_123",
        documentId: new Types.ObjectId(),
        userId: new Types.ObjectId(),
        extractionId: new Types.ObjectId(),
        extractionVersion: 1,
        status: "staging",
        jobId,
        leaseToken: "worker-lease-token-abc",
        chunkerVersion: "v1.0.0",
        expectedChunkCount: 15,
        stagedChunkCount: 10,
        isMigration: false,
      });

      await gen.validate();
      assert.strictEqual(gen.isMigration, false);
      assert.strictEqual(gen.leaseToken, "worker-lease-token-abc");
      assert.strictEqual(gen.migrationLockedBy, undefined);
      assert.strictEqual(gen.migrationFencingToken, undefined);
      assert.strictEqual(gen.migrationLockExpiresAt, undefined);
    });

    test("supports legacy migration generations with separate migration claim lease and fencing", async () => {
      const lockExpiry = new Date(Date.now() + 60000);
      const lastBatch = new Date();

      const gen = new ChunkGeneration({
        generationId: "gen_migration_123",
        documentId: new Types.ObjectId(),
        userId: new Types.ObjectId(),
        status: "staging",
        isMigration: true,
        migrationLockedBy: "migrator-pid-1234",
        migrationFencingToken: "fencing-token-xyz-1",
        migrationLockExpiresAt: lockExpiry,
        lastBatchPersistedAt: lastBatch,
        expectedChunkCount: 250,
        stagedChunkCount: 250,
      });

      await gen.validate();
      assert.strictEqual(gen.isMigration, true);
      assert.strictEqual(gen.migrationLockedBy, "migrator-pid-1234");
      assert.strictEqual(gen.migrationFencingToken, "fencing-token-xyz-1");
      assert.strictEqual(gen.migrationLockExpiresAt, lockExpiry);
      assert.strictEqual(gen.lastBatchPersistedAt, lastBatch);
      assert.strictEqual(gen.jobId, undefined, "Migration generation should not conflate worker jobId");
      assert.strictEqual(gen.leaseToken, undefined, "Migration generation should not conflate worker leaseToken");
    });

    test("enforces integer and non-negative constraints on chunk counts", async () => {
      const genNegative = new ChunkGeneration({
        generationId: "gen_counts",
        documentId: new Types.ObjectId(),
        userId: new Types.ObjectId(),
        expectedChunkCount: -5,
      });
      await assert.rejects(async () => await genNegative.validate());

      const genFloat = new ChunkGeneration({
        generationId: "gen_counts",
        documentId: new Types.ObjectId(),
        userId: new Types.ObjectId(),
        stagedChunkCount: 3.14,
      });
      await assert.rejects(async () => await genFloat.validate());
    });
  });

  // =========================================================================
  // 6. Active-Generation Partial Unique Index Definition
  // =========================================================================
  describe("6. ChunkGeneration: Active-generation partial unique index definition", () => {
    test("defines exact partial unique index enforcing AT MOST ONE active generation per document", () => {
      const indexes = ChunkGeneration.schema.indexes();

      const activeEntry = indexes.find(([fields]) => {
        const keys = Object.keys(fields);
        return (
          keys.length === 2 &&
          fields["documentId"] === 1 &&
          fields["status"] === 1
        );
      });

      assert.ok(activeEntry, "Expected index on { documentId: 1, status: 1 } to be defined");

      const [fields, options] = activeEntry;

      assert.deepStrictEqual(fields, { documentId: 1, status: 1 });
      assert.strictEqual(options.unique, true, "Active generation index must be unique");
      assert.deepStrictEqual(
        options.partialFilterExpression,
        { status: "active" },
        "Active generation index must specify partialFilterExpression: { status: 'active' }"
      );
    });
  });

  // =========================================================================
  // 7. Migration-Generation Partial Unique Index Definition
  // =========================================================================
  describe("7. ChunkGeneration: Migration-generation partial unique index definition", () => {
    test("defines exact partial unique index enforcing AT MOST ONE migration record per document", () => {
      const indexes = ChunkGeneration.schema.indexes();

      const migrationEntry = indexes.find(([fields]) => {
        const keys = Object.keys(fields);
        return (
          keys.length === 2 &&
          fields["documentId"] === 1 &&
          fields["isMigration"] === 1
        );
      });

      assert.ok(migrationEntry, "Expected index on { documentId: 1, isMigration: 1 } to be defined");

      const [fields, options] = migrationEntry;

      assert.deepStrictEqual(fields, { documentId: 1, isMigration: 1 });
      assert.strictEqual(options.unique, true, "Migration generation index must be unique");
      assert.deepStrictEqual(
        options.partialFilterExpression,
        { isMigration: true },
        "Migration generation index must specify partialFilterExpression: { isMigration: true }"
      );
    });

    test("defines stable generation identifier unique index", () => {
      const indexes = ChunkGeneration.schema.indexes();

      const genIdEntry = indexes.find(([fields]) => {
        const keys = Object.keys(fields);
        return keys.length === 1 && fields["generationId"] === 1;
      });

      assert.ok(genIdEntry, "Expected unique index on { generationId: 1 }");

      const [fields, options] = genIdEntry;

      assert.deepStrictEqual(fields, { generationId: 1 });
      assert.strictEqual(options.unique, true);
    });
  });

  // =========================================================================
  // 8. Exact Document Chunk Compound Index Definitions
  // =========================================================================
  describe("8. DocumentChunk: Exact compound index definitions", () => {
    test("defines exact replacement unique compound index: { documentId: 1, generationId: 1, chunkIndex: 1 }", () => {
      const indexes = DocumentChunk.schema.indexes();

      const uniqueCompoundEntry = indexes.find(([fields, options]) => {
        return (
          fields["documentId"] === 1 &&
          fields["generationId"] === 1 &&
          fields["chunkIndex"] === 1 &&
          options?.unique === true
        );
      });

      assert.ok(
        uniqueCompoundEntry,
        "Expected exact unique compound index { documentId: 1, generationId: 1, chunkIndex: 1 } with unique: true"
      );

      const [fields, options] = uniqueCompoundEntry;

      assert.deepStrictEqual(fields, {
        documentId: 1,
        generationId: 1,
        chunkIndex: 1,
      });
      assert.strictEqual(options.unique, true);
    });

    test("defines covered tenant query index: { userId: 1, documentId: 1, generationId: 1, chunkIndex: 1 }", () => {
      const indexes = DocumentChunk.schema.indexes();

      const tenantQueryEntry = indexes.find(([fields]) => {
        return (
          fields["userId"] === 1 &&
          fields["documentId"] === 1 &&
          fields["generationId"] === 1 &&
          fields["chunkIndex"] === 1
        );
      });

      assert.ok(
        tenantQueryEntry,
        "Expected tenant-scoped query index { userId: 1, documentId: 1, generationId: 1, chunkIndex: 1 }"
      );

      const [fields] = tenantQueryEntry;

      assert.deepStrictEqual(fields, {
        userId: 1,
        documentId: 1,
        generationId: 1,
        chunkIndex: 1,
      });
    });

    test("defines extraction lookup index: { documentId: 1, extractionVersion: 1 }", () => {
      const indexes = DocumentChunk.schema.indexes();

      const extractionLookupEntry = indexes.find(([fields]) => {
        return (
          fields["documentId"] === 1 &&
          fields["extractionVersion"] === 1
        );
      });

      assert.ok(
        extractionLookupEntry,
        "Expected extraction lookup index { documentId: 1, extractionVersion: 1 }"
      );

      const [fields] = extractionLookupEntry;

      assert.deepStrictEqual(fields, {
        documentId: 1,
        extractionVersion: 1,
      });
    });
  });

  // =========================================================================
  // 9. Document Model Evolution: Active-Generation Fields
  // =========================================================================
  describe("9. DocumentModel: Active-generation fields and backward compatibility", () => {
    test("creates a valid document with active generation and lineage metadata", async () => {
      const userId = new Types.ObjectId();
      const doc = new DocumentModel({
        ...createValidDocPayload(userId),
        activeChunkGenerationId: "gen_active_uuid_999",
        activeExtractionVersion: 3,
        chunkCount: 88,
        metadata: {
          lineageUnverified: true,
        },
      });

      await doc.validate();
      assert.strictEqual(doc.activeChunkGenerationId, "gen_active_uuid_999");
      assert.strictEqual(doc.activeExtractionVersion, 3);
      assert.strictEqual(doc.chunkCount, 88);
      assert.strictEqual(doc.metadata.lineageUnverified, true);
    });

    test("preserves complete backward compatibility when active-generation fields are omitted", async () => {
      const userId = new Types.ObjectId();
      const legacyDoc = new DocumentModel(createValidDocPayload(userId));

      await legacyDoc.validate();
      assert.strictEqual(legacyDoc.activeChunkGenerationId, undefined);
      assert.strictEqual(legacyDoc.activeExtractionVersion, undefined);
      assert.strictEqual(legacyDoc.chunkCount, undefined);
      assert.strictEqual(legacyDoc.metadata?.lineageUnverified, undefined);
    });

    test("rejects invalid values: negative chunkCount or activeExtractionVersion < 1", async () => {
      const userId = new Types.ObjectId();

      const invalidCountDoc = new DocumentModel({
        ...createValidDocPayload(userId),
        chunkCount: -1,
      });
      await assert.rejects(async () => await invalidCountDoc.validate());

      const invalidVersionDoc = new DocumentModel({
        ...createValidDocPayload(userId),
        activeExtractionVersion: 0,
      });
      await assert.rejects(async () => await invalidVersionDoc.validate());
    });
  });

  // =========================================================================
  // 10. Environment Configuration: Defaults and Invariants
  // =========================================================================
  describe("10. Environment Configuration: Defaults and validation relationships", () => {
    test("verifies active environment configuration default values", () => {
      assert.strictEqual(env.CHUNKING_TARGET_SIZE_CHARS, 1200);
      assert.strictEqual(env.CHUNKING_OVERLAP_CHARS, 180);
      assert.strictEqual(env.CHUNKING_MAX_SIZE_CHARS, 2000);
      assert.strictEqual(env.CHUNKING_MIN_SIZE_CHARS, 100);
      assert.strictEqual(env.CHUNKING_BATCH_SIZE, 250);
    });

    test("parses custom valid chunking environment configuration", () => {
      const customEnv = {
        JWT_ACCESS_SECRET: "a".repeat(32),
        JWT_REFRESH_SECRET: "b".repeat(32),
        MONGODB_URI: "mongodb://localhost:27017/test",
        CHUNKING_TARGET_SIZE_CHARS: "1500",
        CHUNKING_OVERLAP_CHARS: "200",
        CHUNKING_MAX_SIZE_CHARS: "3000",
        CHUNKING_MIN_SIZE_CHARS: "150",
        CHUNKING_BATCH_SIZE: "500",
      };

      const parsed = envSchema.safeParse(customEnv);
      assert.ok(parsed.success, "Expected valid custom chunking env to parse successfully");
      if (parsed.success) {
        assert.strictEqual(parsed.data.CHUNKING_TARGET_SIZE_CHARS, 1500);
        assert.strictEqual(parsed.data.CHUNKING_OVERLAP_CHARS, 200);
        assert.strictEqual(parsed.data.CHUNKING_MAX_SIZE_CHARS, 3000);
        assert.strictEqual(parsed.data.CHUNKING_MIN_SIZE_CHARS, 150);
        assert.strictEqual(parsed.data.CHUNKING_BATCH_SIZE, 500);
      }
    });

    test("rejects non-positive and non-integer chunking values", () => {
      const baseValid = {
        JWT_ACCESS_SECRET: "a".repeat(32),
        JWT_REFRESH_SECRET: "b".repeat(32),
        MONGODB_URI: "mongodb://localhost:27017/test",
      };

      const testCases = [
        { CHUNKING_TARGET_SIZE_CHARS: 0 },
        { CHUNKING_TARGET_SIZE_CHARS: -100 },
        { CHUNKING_TARGET_SIZE_CHARS: 1200.5 },
        { CHUNKING_OVERLAP_CHARS: -1 },
        { CHUNKING_BATCH_SIZE: 0 },
      ];

      for (const tc of testCases) {
        const res = envSchema.safeParse({ ...baseValid, ...tc });
        assert.strictEqual(res.success, false, `Expected failure for invalid env input: ${JSON.stringify(tc)}`);
      }
    });

    test("rejects when CHUNKING_OVERLAP_CHARS >= CHUNKING_TARGET_SIZE_CHARS", () => {
      const baseValid = {
        JWT_ACCESS_SECRET: "a".repeat(32),
        JWT_REFRESH_SECRET: "b".repeat(32),
        MONGODB_URI: "mongodb://localhost:27017/test",
      };

      const resEqual = envSchema.safeParse({
        ...baseValid,
        CHUNKING_TARGET_SIZE_CHARS: 1000,
        CHUNKING_OVERLAP_CHARS: 1000,
      });
      assert.strictEqual(resEqual.success, false);
      assert.ok(
        resEqual.error.issues.some((i) =>
          i.message.includes("CHUNKING_OVERLAP_CHARS must be strictly less than CHUNKING_TARGET_SIZE_CHARS")
        )
      );

      const resGreater = envSchema.safeParse({
        ...baseValid,
        CHUNKING_TARGET_SIZE_CHARS: 1000,
        CHUNKING_OVERLAP_CHARS: 1200,
      });
      assert.strictEqual(resGreater.success, false);
    });

    test("rejects when CHUNKING_MIN_SIZE_CHARS > CHUNKING_TARGET_SIZE_CHARS", () => {
      const baseValid = {
        JWT_ACCESS_SECRET: "a".repeat(32),
        JWT_REFRESH_SECRET: "b".repeat(32),
        MONGODB_URI: "mongodb://localhost:27017/test",
      };

      const res = envSchema.safeParse({
        ...baseValid,
        CHUNKING_TARGET_SIZE_CHARS: 500,
        CHUNKING_MIN_SIZE_CHARS: 600,
      });
      assert.strictEqual(res.success, false);
      assert.ok(
        res.error.issues.some((i) =>
          i.message.includes("CHUNKING_MIN_SIZE_CHARS cannot exceed CHUNKING_TARGET_SIZE_CHARS")
        )
      );
    });

    test("rejects when CHUNKING_TARGET_SIZE_CHARS > CHUNKING_MAX_SIZE_CHARS", () => {
      const baseValid = {
        JWT_ACCESS_SECRET: "a".repeat(32),
        JWT_REFRESH_SECRET: "b".repeat(32),
        MONGODB_URI: "mongodb://localhost:27017/test",
      };

      const res = envSchema.safeParse({
        ...baseValid,
        CHUNKING_TARGET_SIZE_CHARS: 2500,
        CHUNKING_MAX_SIZE_CHARS: 2000,
      });
      assert.strictEqual(res.success, false);
      assert.ok(
        res.error.issues.some((i) =>
          i.message.includes("CHUNKING_TARGET_SIZE_CHARS cannot exceed CHUNKING_MAX_SIZE_CHARS")
        )
      );
    });

    test("rejects when CHUNKING_MIN_SIZE_CHARS >= CHUNKING_MAX_SIZE_CHARS", () => {
      const baseValid = {
        JWT_ACCESS_SECRET: "a".repeat(32),
        JWT_REFRESH_SECRET: "b".repeat(32),
        MONGODB_URI: "mongodb://localhost:27017/test",
      };

      const res = envSchema.safeParse({
        ...baseValid,
        CHUNKING_TARGET_SIZE_CHARS: 1500,
        CHUNKING_MIN_SIZE_CHARS: 2000,
        CHUNKING_MAX_SIZE_CHARS: 2000,
      });
      assert.strictEqual(res.success, false);
      assert.ok(
        res.error.issues.some((i) =>
          i.message.includes("CHUNKING_MIN_SIZE_CHARS must be strictly less than CHUNKING_MAX_SIZE_CHARS")
        )
      );
    });
  });

  // =========================================================================
  // 11. Test Cleanup of Generation and Chunk Records
  // =========================================================================
  describe("11. Test Helper: Cleanup of generation and chunk records", () => {
    test("cleanupTestData includes deleteMany calls for DocumentChunk and ChunkGeneration", async () => {
      const deletedCollections: string[] = [];
      const testUserId = new Types.ObjectId();

      // Temporarily mock User.find and deleteMany on all models to verify cleanupTestData behavior
      const originalUserFind = User.find;
      const originalChunkDelete = DocumentChunk.deleteMany;
      const originalGenDelete = ChunkGeneration.deleteMany;
      const originalExtractionDelete = DocumentExtraction.deleteMany;
      const originalJobDelete = ProcessingJob.deleteMany;
      const originalDocDelete = DocumentModel.deleteMany;
      const originalSessionDelete = Session.deleteMany;
      const originalUserDelete = User.deleteMany;

      try {
        (User as any).find = async () => [{ _id: testUserId }];
        (DocumentChunk as any).deleteMany = async (filter: any) => {
          deletedCollections.push("DocumentChunk");
          assert.deepStrictEqual(filter, { userId: { $in: [testUserId] } });
          return { deletedCount: 1 };
        };
        (ChunkGeneration as any).deleteMany = async (filter: any) => {
          deletedCollections.push("ChunkGeneration");
          assert.deepStrictEqual(filter, { userId: { $in: [testUserId] } });
          return { deletedCount: 1 };
        };
        (DocumentExtraction as any).deleteMany = async () => {
          deletedCollections.push("DocumentExtraction");
          return { deletedCount: 1 };
        };
        (ProcessingJob as any).deleteMany = async () => {
          deletedCollections.push("ProcessingJob");
          return { deletedCount: 1 };
        };
        (DocumentModel as any).deleteMany = async () => {
          deletedCollections.push("DocumentModel");
          return { deletedCount: 1 };
        };
        (Session as any).deleteMany = async () => {
          deletedCollections.push("Session");
          return { deletedCount: 1 };
        };
        (User as any).deleteMany = async () => {
          deletedCollections.push("User");
          return { deletedCount: 1 };
        };

        await cleanupTestData("@test-phase431-cleanup.com");

        assert.ok(
          deletedCollections.includes("DocumentChunk"),
          "cleanupTestData must invoke deleteMany on DocumentChunk"
        );
        assert.ok(
          deletedCollections.includes("ChunkGeneration"),
          "cleanupTestData must invoke deleteMany on ChunkGeneration"
        );
        assert.ok(
          deletedCollections.includes("DocumentExtraction"),
          "cleanupTestData must invoke deleteMany on DocumentExtraction"
        );
        assert.ok(
          deletedCollections.includes("ProcessingJob"),
          "cleanupTestData must invoke deleteMany on ProcessingJob"
        );
        assert.ok(
          deletedCollections.includes("DocumentModel"),
          "cleanupTestData must invoke deleteMany on DocumentModel"
        );
        assert.ok(
          deletedCollections.includes("Session"),
          "cleanupTestData must invoke deleteMany on Session"
        );
        assert.ok(
          deletedCollections.includes("User"),
          "cleanupTestData must invoke deleteMany on User"
        );
      } finally {
        (User as any).find = originalUserFind;
        (DocumentChunk as any).deleteMany = originalChunkDelete;
        (ChunkGeneration as any).deleteMany = originalGenDelete;
        (DocumentExtraction as any).deleteMany = originalExtractionDelete;
        (ProcessingJob as any).deleteMany = originalJobDelete;
        (DocumentModel as any).deleteMany = originalDocDelete;
        (Session as any).deleteMany = originalSessionDelete;
        (User as any).deleteMany = originalUserDelete;
      }
    });

    test("cleanupTestData safely handles no matching users", async () => {
      const originalUserFind = User.find;
      try {
        (User as any).find = async () => [];
        await cleanupTestData("@nonexistent.com");
      } finally {
        (User as any).find = originalUserFind;
      }
    });
  });
});
