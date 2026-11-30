import { describe, it } from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { envSchema } from "../src/config/env.js";
import { extractAndValidateDatabaseName } from "./test-env-guard.js";

describe("Phase 5.0.1: Local Environment Configuration & Feature Flagging Tests", () => {
  const baseValidCloudConfig: Record<string, string> = {
    NODE_ENV: "production",
    PORT: "5000",
    FRONTEND_URL: "http://localhost:5173",
    MONGODB_URI: "mongodb+srv://user:pass@cluster.mongodb.net/insightflow_prod?retryWrites=true",
    JWT_ACCESS_SECRET: "a_very_long_jwt_access_secret_for_testing_purposes_only_32_chars",
    JWT_REFRESH_SECRET: "a_very_long_jwt_refresh_secret_for_testing_purposes_only_32_chars",
    JWT_ACCESS_EXPIRES_IN: "15m",
    JWT_REFRESH_EXPIRES_IN: "7d",
    COOKIE_SECURE: "true",
    CLOUDINARY_CLOUD_NAME: "cloud_name",
    CLOUDINARY_API_KEY: "cloud_key",
    CLOUDINARY_API_SECRET: "cloud_secret",
    EMBEDDING_PROVIDER: "openai",
    OPENAI_API_KEY: "sk-proj-valid-production-key-for-testing-at-least-32-chars",
  };

  it("1. Existing cloud configuration remains valid with correct cloud defaults", () => {
    const result = envSchema.safeParse(baseValidCloudConfig);
    assert.strictEqual(result.success, true, `Validation failed: ${JSON.stringify(result.error?.format())}`);

    if (result.success) {
      assert.strictEqual(result.data.RETRIEVAL_ENGINE, "atlas");
      assert.strictEqual(result.data.STORAGE_PROVIDER, "cloudinary");
      assert.strictEqual(result.data.EMBEDDING_PROVIDER, "openai");
      assert.strictEqual(result.data.LLM_PROVIDER, "openai");
      assert.strictEqual(result.data.RERANKER_PROVIDER, "mock");
      assert.strictEqual(result.data.OLLAMA_BASE_URL, "http://localhost:11434");
      assert.strictEqual(result.data.EMBEDDING_DIMENSIONS, 1536);
      assert.strictEqual(
        result.data.LOCAL_STORAGE_PATH,
        path.resolve(process.cwd(), "./storage/documents")
      );
    }
  });

  it("2. Local Ollama & local development configuration parses successfully", () => {
    const localDevConfig = {
      ...baseValidCloudConfig,
      NODE_ENV: "development",
      MONGODB_URI: "mongodb://127.0.0.1:27017/insightflow_local",
      OLLAMA_BASE_URL: "http://localhost:11434",
      EMBEDDING_PROVIDER: "ollama",
      EMBEDDING_MODEL: "nomic-embed-text",
      EMBEDDING_DIMENSIONS: "768",
      LLM_PROVIDER: "ollama",
      LLM_MODEL: "gemma3:4b",
      RERANKER_PROVIDER: "mock",
      RERANKER_ENABLED: "false",
      RETRIEVAL_ENGINE: "local",
      STORAGE_PROVIDER: "local",
      LOCAL_STORAGE_PATH: "./storage/documents",
    };

    const result = envSchema.safeParse(localDevConfig);
    assert.strictEqual(result.success, true, `Validation failed: ${JSON.stringify(result.error?.format())}`);

    if (result.success) {
      assert.strictEqual(result.data.EMBEDDING_PROVIDER, "ollama");
      assert.strictEqual(result.data.EMBEDDING_MODEL, "nomic-embed-text");
      assert.strictEqual(result.data.EMBEDDING_DIMENSIONS, 768);
      assert.strictEqual(result.data.LLM_PROVIDER, "ollama");
      assert.strictEqual(result.data.LLM_MODEL, "gemma3:4b");
      assert.strictEqual(result.data.RERANKER_PROVIDER, "mock");
      assert.strictEqual(result.data.RERANKER_ENABLED, false);
      assert.strictEqual(result.data.RETRIEVAL_ENGINE, "local");
      assert.strictEqual(result.data.STORAGE_PROVIDER, "local");
      assert.strictEqual(result.data.OLLAMA_BASE_URL, "http://localhost:11434");
      assert.strictEqual(
        result.data.LOCAL_STORAGE_PATH,
        path.resolve(process.cwd(), "./storage/documents")
      );
    }
  });

  it("3. Validates OLLAMA_BASE_URL: rejects invalid URLs and normalizes trailing slashes", () => {
    // Rejects invalid URL
    const invalidResult = envSchema.safeParse({
      ...baseValidCloudConfig,
      OLLAMA_BASE_URL: "not_a_valid_url",
    });
    assert.strictEqual(invalidResult.success, false);
    if (!invalidResult.success) {
      const issue = invalidResult.error.issues.find((i) => i.path.includes("OLLAMA_BASE_URL"));
      assert.ok(issue, "Expected validation issue for OLLAMA_BASE_URL");
    }

    // Normalizes trailing slash without appending endpoint paths
    const trailingSlashResult = envSchema.safeParse({
      ...baseValidCloudConfig,
      OLLAMA_BASE_URL: "http://localhost:11434///",
    });
    assert.strictEqual(trailingSlashResult.success, true);
    if (trailingSlashResult.success) {
      assert.strictEqual(trailingSlashResult.data.OLLAMA_BASE_URL, "http://localhost:11434");
    }
  });

  it("4. Rejects unsupported provider values for embeddings, LLM, and reranker", () => {
    // Unsupported EMBEDDING_PROVIDER
    const badEmbResult = envSchema.safeParse({
      ...baseValidCloudConfig,
      EMBEDDING_PROVIDER: "bedrock",
    });
    assert.strictEqual(badEmbResult.success, false);
    if (!badEmbResult.success) {
      assert.ok(badEmbResult.error.issues.some((i) => i.path.includes("EMBEDDING_PROVIDER")));
    }

    // Unsupported LLM_PROVIDER
    const badLlmResult = envSchema.safeParse({
      ...baseValidCloudConfig,
      LLM_PROVIDER: "claude",
    });
    assert.strictEqual(badLlmResult.success, false);
    if (!badLlmResult.success) {
      assert.ok(badLlmResult.error.issues.some((i) => i.path.includes("LLM_PROVIDER")));
    }

    // Unsupported RERANKER_PROVIDER
    const badRerankResult = envSchema.safeParse({
      ...baseValidCloudConfig,
      RERANKER_PROVIDER: "unsupported_reranker",
    });
    assert.strictEqual(badRerankResult.success, false);
    if (!badRerankResult.success) {
      assert.ok(badRerankResult.error.issues.some((i) => i.path.includes("RERANKER_PROVIDER")));
    }
  });

  it("5. Rejects invalid RETRIEVAL_ENGINE values", () => {
    const invalidEngines = ["pinecone", "weaviate", "qdrant", "elasticsearch"];
    for (const engine of invalidEngines) {
      const result = envSchema.safeParse({
        ...baseValidCloudConfig,
        RETRIEVAL_ENGINE: engine,
      });
      assert.strictEqual(result.success, false, `Expected engine '${engine}' to be rejected`);
      if (!result.success) {
        assert.ok(result.error.issues.some((i) => i.path.includes("RETRIEVAL_ENGINE")));
      }
    }
  });

  it("6. Rejects invalid STORAGE_PROVIDER values", () => {
    const invalidProviders = ["s3", "gcs", "azure_blob", "dropbox"];
    for (const provider of invalidProviders) {
      const result = envSchema.safeParse({
        ...baseValidCloudConfig,
        STORAGE_PROVIDER: provider,
      });
      assert.strictEqual(result.success, false, `Expected storage provider '${provider}' to be rejected`);
      if (!result.success) {
        assert.ok(result.error.issues.some((i) => i.path.includes("STORAGE_PROVIDER")));
      }
    }
  });

  it("7. Validates LOCAL_STORAGE_PATH defaults and rejects unsafe directories", () => {
    // Safe custom path
    const safeResult = envSchema.safeParse({
      ...baseValidCloudConfig,
      LOCAL_STORAGE_PATH: "./data/uploads",
    });
    assert.strictEqual(safeResult.success, true);
    if (safeResult.success) {
      assert.strictEqual(
        safeResult.data.LOCAL_STORAGE_PATH,
        path.resolve(process.cwd(), "./data/uploads")
      );
    }

    // Rejects path resolving to root directory
    const rootResult = envSchema.safeParse({
      ...baseValidCloudConfig,
      LOCAL_STORAGE_PATH: "/",
    });
    assert.strictEqual(rootResult.success, false);
    if (!rootResult.success) {
      assert.ok(rootResult.error.issues.some((i) => i.path.includes("LOCAL_STORAGE_PATH")));
    }

    // Rejects path resolving to application root itself (.)
    const dotResult = envSchema.safeParse({
      ...baseValidCloudConfig,
      LOCAL_STORAGE_PATH: ".",
    });
    assert.strictEqual(dotResult.success, false);
    if (!dotResult.success) {
      assert.ok(dotResult.error.issues.some((i) => i.path.includes("LOCAL_STORAGE_PATH")));
    }

    // Rejects paths inside public or static directories
    const unsafePaths = [
      "./public",
      "./public/documents",
      "public/uploads",
      "./static",
      "./static/files",
      "static/assets",
    ];

    for (const unsafePath of unsafePaths) {
      const result = envSchema.safeParse({
        ...baseValidCloudConfig,
        LOCAL_STORAGE_PATH: unsafePath,
      });
      assert.strictEqual(result.success, false, `Expected unsafe path '${unsafePath}' to be rejected`);
      if (!result.success) {
        const issue = result.error.issues.find((i) => i.path.includes("LOCAL_STORAGE_PATH"));
        assert.ok(issue, `Expected LOCAL_STORAGE_PATH issue for '${unsafePath}'`);
        assert.match(issue.message, /public or static directory/);
      }
    }
  });

  it("8. Production defaults do not silently select local providers or storage", () => {
    const originalNodeEnv = process.env.NODE_ENV;
    try {
      (process.env as any).NODE_ENV = "production";
      const prodConfig = { ...baseValidCloudConfig };
      delete (prodConfig as any).EMBEDDING_PROVIDER;
      delete (prodConfig as any).LLM_PROVIDER;
      delete (prodConfig as any).RETRIEVAL_ENGINE;
      delete (prodConfig as any).STORAGE_PROVIDER;

      const prodResult = envSchema.safeParse(prodConfig);
      assert.strictEqual(prodResult.success, true, `Validation failed: ${JSON.stringify(prodResult.error?.format())}`);

      if (prodResult.success) {
        // Must default to Cloud/Atlas in production
        assert.strictEqual(prodResult.data.RETRIEVAL_ENGINE, "atlas");
        assert.strictEqual(prodResult.data.STORAGE_PROVIDER, "cloudinary");
        assert.strictEqual(prodResult.data.EMBEDDING_PROVIDER, "openai");
        assert.strictEqual(prodResult.data.LLM_PROVIDER, "openai");

        // None of the providers can silently be local/ollama
        assert.notStrictEqual(prodResult.data.RETRIEVAL_ENGINE, "local");
        assert.notStrictEqual(prodResult.data.STORAGE_PROVIDER, "local");
        assert.notStrictEqual(prodResult.data.EMBEDDING_PROVIDER, "ollama");
        assert.notStrictEqual(prodResult.data.LLM_PROVIDER, "ollama");
      }
    } finally {
      process.env.NODE_ENV = originalNodeEnv;
    }
  });

  it("9. Existing MongoDB URI validation accepts valid URIs and rejects invalid formats", () => {
    // Valid standard connection string
    const validMongo = envSchema.safeParse({
      ...baseValidCloudConfig,
      MONGODB_URI: "mongodb://127.0.0.1:27017/insightflow_local",
    });
    assert.strictEqual(validMongo.success, true);

    // Valid Atlas SRV connection string
    const validAtlas = envSchema.safeParse({
      ...baseValidCloudConfig,
      MONGODB_URI: "mongodb+srv://user:pass@cluster.mongodb.net/insightflow?retryWrites=true",
    });
    assert.strictEqual(validAtlas.success, true);

    // Invalid scheme rejected
    const invalidScheme = envSchema.safeParse({
      ...baseValidCloudConfig,
      MONGODB_URI: "postgresql://localhost:5432/db",
    });
    assert.strictEqual(invalidScheme.success, false);
    if (!invalidScheme.success) {
      assert.ok(invalidScheme.error.issues.some((i) => i.path.includes("MONGODB_URI")));
    }
  });

  it("10. Existing test environment isolation remains fail-closed and rejects local development databases", () => {
    // Refuses developer's local development database in test mode
    assert.throws(
      () => extractAndValidateDatabaseName("mongodb://127.0.0.1:27017/insightflow_local"),
      /database name must end with '_test' or '-test'.*insightflow_local.*rejected/
    );

    // Refuses default development database
    assert.throws(
      () => extractAndValidateDatabaseName("mongodb://localhost:27017/insightflow"),
      /database name must end with '_test' or '-test'.*insightflow.*rejected/
    );

    // Refuses production database
    assert.throws(
      () => extractAndValidateDatabaseName("mongodb+srv://cluster.mongodb.net/insightflow_production"),
      /database name must end with '_test' or '-test'.*insightflow_production.*rejected/
    );

    // Accepts properly isolated test database
    const testDb = extractAndValidateDatabaseName("mongodb://127.0.0.1:27017/insightflow_test");
    assert.strictEqual(testDb, "insightflow_test");
  });

  it("11. Rejects identical JWT_ACCESS_SECRET and JWT_REFRESH_SECRET", () => {
    const identicalSecrets = "this_is_an_identically_shared_secret_value_32_chars";
    const result = envSchema.safeParse({
      ...baseValidCloudConfig,
      JWT_ACCESS_SECRET: identicalSecrets,
      JWT_REFRESH_SECRET: identicalSecrets,
    });

    assert.strictEqual(result.success, false);
    if (!result.success) {
      const issue = result.error.issues.find((i) => i.path.includes("JWT_REFRESH_SECRET"));
      assert.ok(issue, "Expected validation issue for duplicate JWT secrets");
      assert.match(issue.message, /distinct secrets/i);
    }
  });

  it("12. Production rejects placeholder or default JWT secrets", () => {
    const placeholderAccess = envSchema.safeParse({
      ...baseValidCloudConfig,
      NODE_ENV: "production",
      JWT_ACCESS_SECRET: "your_jwt_access_secret_min_32_characters_long_placeholder",
    });
    assert.strictEqual(placeholderAccess.success, false);
    if (!placeholderAccess.success) {
      assert.ok(placeholderAccess.error.issues.some((i) => i.path.includes("JWT_ACCESS_SECRET")));
    }

    const placeholderRefresh = envSchema.safeParse({
      ...baseValidCloudConfig,
      NODE_ENV: "production",
      JWT_REFRESH_SECRET: "your_jwt_refresh_secret_min_32_characters_long_placeholder",
    });
    assert.strictEqual(placeholderRefresh.success, false);
    if (!placeholderRefresh.success) {
      assert.ok(placeholderRefresh.error.issues.some((i) => i.path.includes("JWT_REFRESH_SECRET")));
    }
  });

  it("13. Production rejects COOKIE_SECURE=false", () => {
    const insecureCookie = envSchema.safeParse({
      ...baseValidCloudConfig,
      NODE_ENV: "production",
      COOKIE_SECURE: "false",
    });
    assert.strictEqual(insecureCookie.success, false);
    if (!insecureCookie.success) {
      assert.ok(insecureCookie.error.issues.some((i) => i.path.includes("COOKIE_SECURE")));
    }
  });

  it("14. Production rejects test database connection strings in MONGODB_URI", () => {
    const testDbUri = envSchema.safeParse({
      ...baseValidCloudConfig,
      NODE_ENV: "production",
      MONGODB_URI: "mongodb://localhost:27017/insightflow_test",
    });
    assert.strictEqual(testDbUri.success, false);
    if (!testDbUri.success) {
      assert.ok(testDbUri.error.issues.some((i) => i.path.includes("MONGODB_URI")));
    }
  });

  it("15. Production rejects development-only mock providers", () => {
    // Mock embedding provider in production
    const mockEmbedding = envSchema.safeParse({
      ...baseValidCloudConfig,
      NODE_ENV: "production",
      EMBEDDING_PROVIDER: "mock",
    });
    assert.strictEqual(mockEmbedding.success, false);
    if (!mockEmbedding.success) {
      assert.ok(mockEmbedding.error.issues.some((i) => i.path.includes("EMBEDDING_PROVIDER")));
    }

    // Mock LLM provider in production
    const mockLLM = envSchema.safeParse({
      ...baseValidCloudConfig,
      NODE_ENV: "production",
      LLM_PROVIDER: "mock",
    });
    assert.strictEqual(mockLLM.success, false);
    if (!mockLLM.success) {
      assert.ok(mockLLM.error.issues.some((i) => i.path.includes("LLM_PROVIDER")));
    }

    // Mock reranker when reranker is enabled in production
    const mockReranker = envSchema.safeParse({
      ...baseValidCloudConfig,
      NODE_ENV: "production",
      RERANKER_ENABLED: "true",
      RERANKER_PROVIDER: "mock",
    });
    assert.strictEqual(mockReranker.success, false);
    if (!mockReranker.success) {
      assert.ok(mockReranker.error.issues.some((i) => i.path.includes("RERANKER_PROVIDER")));
    }
  });

  it("16. Production rejects missing or placeholder OpenAI API key when OpenAI provider is active", () => {
    const missingKey = envSchema.safeParse({
      ...baseValidCloudConfig,
      NODE_ENV: "production",
      EMBEDDING_PROVIDER: "openai",
      OPENAI_API_KEY: "",
    });
    assert.strictEqual(missingKey.success, false);
    if (!missingKey.success) {
      assert.ok(missingKey.error.issues.some((i) => i.path.includes("OPENAI_API_KEY")));
    }

    const placeholderKey = envSchema.safeParse({
      ...baseValidCloudConfig,
      NODE_ENV: "production",
      EMBEDDING_PROVIDER: "openai",
      OPENAI_API_KEY: "your_openai_api_key_placeholder",
    });
    assert.strictEqual(placeholderKey.success, false);
    if (!placeholderKey.success) {
      assert.ok(placeholderKey.error.issues.some((i) => i.path.includes("OPENAI_API_KEY")));
    }
  });

  it("17. Production rejects placeholder Cloudinary credentials when Cloudinary storage is selected", () => {
    const placeholderCloud = envSchema.safeParse({
      ...baseValidCloudConfig,
      NODE_ENV: "production",
      STORAGE_PROVIDER: "cloudinary",
      CLOUDINARY_CLOUD_NAME: "placeholder_cloud_name",
    });
    assert.strictEqual(placeholderCloud.success, false);
    if (!placeholderCloud.success) {
      assert.ok(placeholderCloud.error.issues.some((i) => i.path.includes("CLOUDINARY_CLOUD_NAME")));
    }
  });

  it("18. Production rejects missing or placeholder Cohere API key when Cohere reranking is enabled", () => {
    const missingCohere = envSchema.safeParse({
      ...baseValidCloudConfig,
      NODE_ENV: "production",
      RERANKER_ENABLED: "true",
      RERANKER_PROVIDER: "cohere",
      COHERE_API_KEY: "",
    });
    assert.strictEqual(missingCohere.success, false);
    if (!missingCohere.success) {
      assert.ok(missingCohere.error.issues.some((i) => i.path.includes("COHERE_API_KEY")));
    }

    const placeholderCohere = envSchema.safeParse({
      ...baseValidCloudConfig,
      NODE_ENV: "production",
      RERANKER_ENABLED: "true",
      RERANKER_PROVIDER: "cohere",
      COHERE_API_KEY: "your_cohere_api_key_placeholder",
    });
    assert.strictEqual(placeholderCohere.success, false);
    if (!placeholderCohere.success) {
      assert.ok(placeholderCohere.error.issues.some((i) => i.path.includes("COHERE_API_KEY")));
    }
  });

  it("19. Zero-cost local development profile continues to work without cloud credentials", () => {
    const localProfile = {
      NODE_ENV: "development",
      PORT: "5000",
      FRONTEND_URL: "http://localhost:5173",
      MONGODB_URI: "mongodb://127.0.0.1:27017/insightflow_local",
      JWT_ACCESS_SECRET: "local_dev_access_secret_32_characters_minimum",
      JWT_REFRESH_SECRET: "local_dev_refresh_secret_32_characters_minimum",
      OLLAMA_BASE_URL: "http://localhost:11434",
      EMBEDDING_PROVIDER: "ollama",
      EMBEDDING_MODEL: "nomic-embed-text",
      EMBEDDING_DIMENSIONS: "768",
      LLM_PROVIDER: "ollama",
      LLM_MODEL: "gemma3:4b",
      RETRIEVAL_ENGINE: "local",
      STORAGE_PROVIDER: "local",
      LOCAL_STORAGE_PATH: "./storage/documents",
      RERANKER_PROVIDER: "mock",
      RERANKER_ENABLED: "false",
    };

    const result = envSchema.safeParse(localProfile);
    assert.strictEqual(result.success, true, `Local profile failed to parse: ${JSON.stringify(result.error?.format())}`);
    if (result.success) {
      assert.strictEqual(result.data.EMBEDDING_PROVIDER, "ollama");
      assert.strictEqual(result.data.LLM_PROVIDER, "ollama");
      assert.strictEqual(result.data.RETRIEVAL_ENGINE, "local");
      assert.strictEqual(result.data.STORAGE_PROVIDER, "local");
      assert.strictEqual(result.data.RERANKER_ENABLED, false);
    }
  });

  it("20. TRUST_PROXY_HOPS defaults to 0, accepts valid hop counts, and rejects invalid values", () => {
    const defaultRes = envSchema.safeParse(baseValidCloudConfig);
    assert.strictEqual(defaultRes.success, true);
    if (defaultRes.success) {
      assert.strictEqual(defaultRes.data.TRUST_PROXY_HOPS, 0);
    }

    const oneHopRes = envSchema.safeParse({
      ...baseValidCloudConfig,
      TRUST_PROXY_HOPS: "1",
    });
    assert.strictEqual(oneHopRes.success, true);
    if (oneHopRes.success) {
      assert.strictEqual(oneHopRes.data.TRUST_PROXY_HOPS, 1);
    }

    const invalidValues = ["", "   ", "-1", "1.5", "true", "all", "11", "abc"];
    for (const badVal of invalidValues) {
      const invalidRes = envSchema.safeParse({
        ...baseValidCloudConfig,
        TRUST_PROXY_HOPS: badVal,
      });
      assert.strictEqual(
        invalidRes.success,
        false,
        `Expected TRUST_PROXY_HOPS='${badVal}' to be rejected`
      );
      if (!invalidRes.success) {
        assert.ok(
          invalidRes.error.issues.some((i) => i.path.includes("TRUST_PROXY_HOPS")),
          `Expected TRUST_PROXY_HOPS issue for '${badVal}'`
        );
      }
    }
  });

  it("21. HOST is optional, trims valid values, normalizes empty strings to undefined, and rejects whitespace", () => {
    const omittedRes = envSchema.safeParse(baseValidCloudConfig);
    assert.strictEqual(omittedRes.success, true);
    if (omittedRes.success) {
      assert.strictEqual(omittedRes.data.HOST, undefined);
    }

    const emptyRes = envSchema.safeParse({
      ...baseValidCloudConfig,
      HOST: "   ",
    });
    assert.strictEqual(emptyRes.success, true);
    if (emptyRes.success) {
      assert.strictEqual(emptyRes.data.HOST, undefined);
    }

    const loopbackRes = envSchema.safeParse({
      ...baseValidCloudConfig,
      HOST: " 127.0.0.1 ",
    });
    assert.strictEqual(loopbackRes.success, true);
    if (loopbackRes.success) {
      assert.strictEqual(loopbackRes.data.HOST, "127.0.0.1");
    }

    const badHostRes = envSchema.safeParse({
      ...baseValidCloudConfig,
      HOST: "127.0.0.1 0.0.0.0",
    });
    assert.strictEqual(badHostRes.success, false);
    if (!badHostRes.success) {
      assert.ok(badHostRes.error.issues.some((i) => i.path.includes("HOST")));
    }
  });
});
