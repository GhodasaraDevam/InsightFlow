import { test, describe } from "node:test";
import assert from "node:assert/strict";
import {
  buildEmbeddingProfileId,
  parseEmbeddingProfileId,
  assertEmbeddingProfilesMatch,
} from "../src/modules/embeddings/embedding-profile.js";
import { EmbeddingConfigurationError } from "../src/modules/embeddings/embedding.types.js";

describe("Embedding Profile ID Compatibility", () => {
  test("1. parses existing OpenAI model IDs", () => {
    const profileId = "openai:text-embedding-3-small:1536:v1";
    const parsed = parseEmbeddingProfileId(profileId);

    assert.strictEqual(parsed.provider, "openai");
    assert.strictEqual(parsed.model, "text-embedding-3-small");
    assert.strictEqual(parsed.dimensions, 1536);
    assert.strictEqual(parsed.version, "v1");
    assert.strictEqual(parsed.profileId, profileId);
  });

  test("2. parses model identifiers containing one colon", () => {
    const profileId = "ollama:nomic-embed-text:latest:768:v1";
    const parsed = parseEmbeddingProfileId(profileId);

    assert.strictEqual(parsed.provider, "ollama");
    assert.strictEqual(parsed.model, "nomic-embed-text:latest");
    assert.strictEqual(parsed.dimensions, 768);
    assert.strictEqual(parsed.version, "v1");
    assert.strictEqual(parsed.profileId, profileId);
  });

  test("3. parses model identifiers containing multiple colons", () => {
    const profileId = "openai:org/family:model-variant:free:1536:v1";
    const parsed = parseEmbeddingProfileId(profileId);

    assert.strictEqual(parsed.provider, "openai");
    assert.strictEqual(parsed.model, "org/family:model-variant:free");
    assert.strictEqual(parsed.dimensions, 1536);
    assert.strictEqual(parsed.version, "v1");
    assert.strictEqual(parsed.profileId, profileId);
  });

  test("4. parses the OpenRouter Nemotron free model ID", () => {
    const profileId = "openai:nvidia/nemotron-3.5-embed-1b:free:1536:v1";
    const parsed = parseEmbeddingProfileId(profileId);

    assert.strictEqual(parsed.provider, "openai");
    assert.strictEqual(parsed.model, "nvidia/nemotron-3.5-embed-1b:free");
    assert.strictEqual(parsed.dimensions, 1536);
    assert.strictEqual(parsed.version, "v1");
    assert.strictEqual(parsed.profileId, profileId);
  });

  test("5. parses dimensions accurately as a positive integer", () => {
    const parsed768 = parseEmbeddingProfileId("ollama:nomic-embed-text:768:v1");
    assert.strictEqual(parsed768.dimensions, 768);

    const parsed3072 = parseEmbeddingProfileId("openai:text-embedding-3-large:3072:v1");
    assert.strictEqual(parsed3072.dimensions, 3072);
  });

  test("6. parses standard and pipeline-qualified versions", () => {
    const standard = parseEmbeddingProfileId("openai:nvidia/nemotron-3.5-embed-1b:free:1536:v1");
    assert.strictEqual(standard.version, "v1");

    const qualified = parseEmbeddingProfileId(
      "openai:nvidia/nemotron-3.5-embed-1b:free:1536:v1_prep-v2_text-nfkc_vec-l2"
    );
    assert.strictEqual(qualified.version, "v1_prep-v2_text-nfkc_vec-l2");
  });

  test("7. rejects empty or whitespace-only model identifiers", () => {
    assert.throws(
      () => parseEmbeddingProfileId("openai::1536:v1"),
      EmbeddingConfigurationError
    );
    assert.throws(
      () => parseEmbeddingProfileId("openai:   :1536:v1"),
      EmbeddingConfigurationError
    );
  });

  test("8. rejects invalid dimensions", () => {
    const invalidDims = [
      "openai:text-embedding-3-small:0:v1",
      "openai:text-embedding-3-small:-1536:v1",
      "openai:text-embedding-3-small:1536.5:v1",
      "openai:text-embedding-3-small:1536abc:v1",
      "openai:text-embedding-3-small:not-a-number:v1",
      "openai:text-embedding-3-small::v1",
      "openai:nvidia/nemotron-3.5-embed-1b:free:0:v1",
    ];

    for (const id of invalidDims) {
      assert.throws(() => parseEmbeddingProfileId(id), EmbeddingConfigurationError);
    }
  });

  test("9. rejects invalid or unsupported providers", () => {
    const invalidProviders = [
      "unknown:text-embedding-3-small:1536:v1",
      "openrouter:nvidia/nemotron-3.5-embed-1b:free:1536:v1",
      ":text-embedding-3-small:1536:v1",
      " openai:text-embedding-3-small:1536:v1",
    ];

    for (const id of invalidProviders) {
      assert.throws(() => parseEmbeddingProfileId(id), EmbeddingConfigurationError);
    }
  });

  test("10. rejects missing or whitespace version", () => {
    const missingVersions = [
      "openai:text-embedding-3-small:1536:",
      "openai:nvidia/nemotron-3.5-embed-1b:free:1536:",
      "openai:text-embedding-3-small:1536:   ",
      "openai:text-embedding-3-small:1536: v1",
    ];

    for (const id of missingVersions) {
      assert.throws(() => parseEmbeddingProfileId(id), EmbeddingConfigurationError);
    }
  });

  test("11. rejects malformed profile IDs", () => {
    const malformed = [
      "",
      "openai",
      "openai:text-embedding-3-small",
      "openai:text-embedding-3-small:1536",
      "openai:nvidia/nemotron-3.5-embed-1b:free",
      "   ",
    ];

    for (const id of malformed) {
      assert.throws(() => parseEmbeddingProfileId(id), EmbeddingConfigurationError);
    }
  });

  test("12. preserves round-trip behavior between profile creation and parsing", () => {
    const cases = [
      {
        provider: "openai",
        model: "nvidia/nemotron-3.5-embed-1b:free",
        dimensions: 1536,
        version: "v1",
      },
      {
        provider: "openai",
        model: "text-embedding-3-small",
        dimensions: 1536,
        version: "v1",
      },
      {
        provider: "ollama",
        model: "nomic-embed-text:latest",
        dimensions: 768,
        version: "v1",
      },
      {
        provider: "mock",
        model: "custom:multi:colon:model",
        dimensions: 512,
        version: { version: "v2", prepVersion: "v3", textNormalization: "nfkc", vectorNormalization: "l2" },
      },
    ] as const;

    for (const c of cases) {
      const builtId = buildEmbeddingProfileId(c.provider, c.model, c.dimensions, c.version);
      const parsed = parseEmbeddingProfileId(builtId);

      assert.strictEqual(parsed.profileId, builtId);
      assert.strictEqual(parsed.provider, c.provider);
      assert.strictEqual(parsed.model, c.model);
      assert.strictEqual(parsed.dimensions, c.dimensions);

      const rebuiltId = buildEmbeddingProfileId(
        parsed.provider,
        parsed.model,
        parsed.dimensions,
        parsed.version
      );
      assert.strictEqual(rebuiltId, builtId);
      assertEmbeddingProfilesMatch(parsed, parseEmbeddingProfileId(rebuiltId));
    }
  });
});
