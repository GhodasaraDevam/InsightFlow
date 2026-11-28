import { test, describe } from "node:test";
import assert from "node:assert/strict";
import {
  prepareChunkForEmbedding,
  computeEmbeddingInputHash,
  estimateTokenCount,
  partitionIntoBatches,
} from "../src/modules/embeddings/embedding-input-preparer.js";
import {
  buildEmbeddingProfileId,
  parseEmbeddingProfileId,
  getDefaultEmbeddingProfile,
  sanitizeProfileKey,
  desanitizeProfileKey,
} from "../src/modules/embeddings/embedding-profile.js";
import {
  EmbeddingOutputValidationError,
  EmbeddingConfigurationError,
} from "../src/modules/embeddings/embedding.types.js";

describe("Phase 4.4: Embedding Input Preparation & Profile Identity Unit Tests", () => {
  const profileId = "openai:text-embedding-3-small:1536:v1";

  describe("1. Exact Chunk Text Preservation & Normalization", () => {
    test("preserves exact chunk text without alteration", () => {
      const rawText = "Exact Chunk Content with symbols: @#$% & unicode 🚀.";
      const prepared = prepareChunkForEmbedding({
        chunkIndex: 0,
        chunkId: "chunk-123",
        content: rawText,
        profileId,
      });

      assert.strictEqual(prepared.text, rawText);
      assert.strictEqual(prepared.chunkIndex, 0);
      assert.strictEqual(prepared.chunkId, "chunk-123");
    });

    test("safely rejects empty string content", () => {
      assert.throws(
        () =>
          prepareChunkForEmbedding({
            chunkIndex: 1,
            chunkId: "chunk-empty",
            content: "",
            profileId,
          }),
        (err: unknown) => {
          assert.ok(err instanceof EmbeddingOutputValidationError);
          assert.ok((err as Error).message.includes("contains only whitespace or is empty"));
          return true;
        }
      );
    });

    test("safely rejects whitespace-only content", () => {
      assert.throws(
        () =>
          prepareChunkForEmbedding({
            chunkIndex: 2,
            chunkId: "chunk-whitespace",
            content: "   \t\n  \r\n   ",
            profileId,
          }),
        (err: unknown) => {
          assert.ok(err instanceof EmbeddingOutputValidationError);
          assert.ok((err as Error).message.includes("contains only whitespace or is empty"));
          return true;
        }
      );
    });

    test("safely rejects null or undefined content", () => {
      assert.throws(
        () =>
          prepareChunkForEmbedding({
            chunkIndex: 3,
            chunkId: "chunk-null",
            content: null as unknown as string,
            profileId,
          }),
        (err: unknown) => {
          assert.ok(err instanceof EmbeddingOutputValidationError);
          assert.ok((err as Error).message.includes("undefined or null content"));
          return true;
        }
      );
    });
  });

  describe("2. Token Limits & Size Boundaries", () => {
    test("accurately estimates token count for multilingual text", () => {
      const shortText = "Hello world";
      const tokenCount = estimateTokenCount(shortText);
      assert.ok(tokenCount >= 1 && tokenCount <= 5);

      const emojiText = "🚀🎉✨💡";
      const emojiTokens = estimateTokenCount(emojiText);
      assert.ok(emojiTokens >= 1);
    });

    test("rejects chunk when estimated tokens exceed maxInputTokens", () => {
      const hugeText = "Word ".repeat(5000); // ~25,000 characters => ~6,250 tokens
      assert.throws(
        () =>
          prepareChunkForEmbedding({
            chunkIndex: 0,
            chunkId: "chunk-huge",
            content: hugeText,
            profileId,
            maxInputTokens: 1000,
          }),
        (err: unknown) => {
          assert.ok(err instanceof EmbeddingOutputValidationError);
          assert.ok((err as Error).message.includes("exceeds maximum allowed"));
          return true;
        }
      );
    });
  });

  describe("3. Deterministic Payload Hashing", () => {
    test("produces identical SHA-256 hash for identical text and profile", () => {
      const text = "Consistent embedding text payload";
      const h1 = computeEmbeddingInputHash(text, profileId);
      const h2 = computeEmbeddingInputHash(text, profileId);

      assert.strictEqual(h1, h2);
      assert.strictEqual(h1.length, 64);
    });

    test("produces different hash if profile changes", () => {
      const text = "Consistent embedding text payload";
      const h1 = computeEmbeddingInputHash(text, "openai:text-embedding-3-small:1536:v1");
      const h2 = computeEmbeddingInputHash(text, "openai:text-embedding-3-large:3072:v1");

      assert.notStrictEqual(h1, h2);
    });

    test("produces different hash if text changes", () => {
      const h1 = computeEmbeddingInputHash("Text Alpha", profileId);
      const h2 = computeEmbeddingInputHash("Text Beta", profileId);

      assert.notStrictEqual(h1, h2);
    });
  });

  describe("4. Profile Identity & Format Rules", () => {
    test("builds canonical profile identity string", () => {
      const pid = buildEmbeddingProfileId("OpenAI", "Text-Embedding-3-Small", 1536, "V1");
      assert.strictEqual(pid, "openai:text-embedding-3-small:1536:v1");
    });

    test("rejects invalid dimensions when building profile", () => {
      assert.throws(
        () => buildEmbeddingProfileId("openai", "text-embedding-3-small", 0, "v1"),
        EmbeddingConfigurationError
      );
      assert.throws(
        () => buildEmbeddingProfileId("openai", "text-embedding-3-small", -1536, "v1"),
        EmbeddingConfigurationError
      );
    });

    test("parses canonical profile identity string", () => {
      const parsed = parseEmbeddingProfileId("openai:text-embedding-3-small:1536:v1");
      assert.strictEqual(parsed.provider, "openai");
      assert.strictEqual(parsed.model, "text-embedding-3-small");
      assert.strictEqual(parsed.dimensions, 1536);
      assert.strictEqual(parsed.version, "v1");
      assert.strictEqual(parsed.profileId, "openai:text-embedding-3-small:1536:v1");
    });

    test("rejects malformed profile identity strings", () => {
      assert.throws(() => parseEmbeddingProfileId("openai:small"), EmbeddingConfigurationError);
      assert.throws(() => parseEmbeddingProfileId("openai:small:not-a-number:v1"), EmbeddingConfigurationError);
      assert.throws(() => parseEmbeddingProfileId(""), EmbeddingConfigurationError);
    });

    test("getDefaultEmbeddingProfile resolves valid configured profile", () => {
      const defaultProf = getDefaultEmbeddingProfile();
      assert.ok(defaultProf.provider);
      assert.ok(defaultProf.model);
      assert.ok(defaultProf.dimensions > 0);
      assert.ok(defaultProf.profileId.includes(":"));
    });

    test("changing any pipeline setting produces a distinct profile ID while normalized values match", () => {
      const base = buildEmbeddingProfileId("openai", "text-embedding-3-small", 1536, "v1");
      const normalizedMatch = buildEmbeddingProfileId("  OPENAI ", "  TEXT-EMBEDDING-3-SMALL  ", 1536, "  V1 ");
      assert.strictEqual(base, normalizedMatch);

      // Changing provider
      const diffProvider = buildEmbeddingProfileId("mock", "text-embedding-3-small", 1536, "v1");
      assert.notStrictEqual(base, diffProvider);

      // Changing model
      const diffModel = buildEmbeddingProfileId("openai", "text-embedding-3-large", 1536, "v1");
      assert.notStrictEqual(base, diffModel);

      // Changing dimensions
      const diffDims = buildEmbeddingProfileId("openai", "text-embedding-3-small", 512, "v1");
      assert.notStrictEqual(base, diffDims);

      // Changing prep version
      const diffPrep = buildEmbeddingProfileId("openai", "text-embedding-3-small", 1536, {
        version: "v1",
        prepVersion: "v2",
      });
      assert.notStrictEqual(base, diffPrep);

      // Changing text normalization
      const diffTextNorm = buildEmbeddingProfileId("openai", "text-embedding-3-small", 1536, {
        version: "v1",
        textNormalization: "nfkc",
      });
      assert.notStrictEqual(base, diffTextNorm);

      // Changing vector normalization
      const diffVecNorm = buildEmbeddingProfileId("openai", "text-embedding-3-small", 1536, {
        version: "v1",
        vectorNormalization: "l2",
      });
      assert.notStrictEqual(base, diffVecNorm);
    });

    test("bijective sanitization prevents MongoDB key collisions and reverses accurately", () => {
      const idWithDot = "openai:text-embedding-3.small:1536:v1";
      const idWithUnderscore = "openai:text-embedding-3_small:1536:v1";

      const keyDot = sanitizeProfileKey(idWithDot);
      const keyUnderscore = sanitizeProfileKey(idWithUnderscore);

      assert.notStrictEqual(keyDot, keyUnderscore);
      assert.ok(!keyDot.includes("."));
      assert.strictEqual(desanitizeProfileKey(keyDot), idWithDot);
      assert.strictEqual(desanitizeProfileKey(keyUnderscore), idWithUnderscore);
    });
  });

  describe("5. Bounded Batching Strategy", () => {
    test("partitions items into exact batch slices", () => {
      const items = [1, 2, 3, 4, 5, 6, 7];
      const batches = partitionIntoBatches(items, 3);

      assert.strictEqual(batches.length, 3);
      assert.deepStrictEqual(batches[0], [1, 2, 3]);
      assert.deepStrictEqual(batches[1], [4, 5, 6]);
      assert.deepStrictEqual(batches[2], [7]);
    });

    test("handles empty items array", () => {
      const batches = partitionIntoBatches([], 10);
      assert.strictEqual(batches.length, 0);
    });

    test("rejects non-positive batch size", () => {
      assert.throws(() => partitionIntoBatches([1, 2], 0));
      assert.throws(() => partitionIntoBatches([1, 2], -1));
    });
  });
});
