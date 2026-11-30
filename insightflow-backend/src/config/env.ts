import "dotenv/config";
import path from "node:path";
import { z } from "zod";

export const envSchema = z.object({
  NODE_ENV: z
    .enum(["development", "production", "test"])
    .default("development"),

  PORT: z.coerce
    .number()
    .int()
    .min(1)
    .max(65535)
    .default(5000),

  HOST: z
    .string()
    .optional()
    .transform((val) => (val && val.trim().length > 0 ? val.trim() : undefined))
    .refine((val) => val === undefined || !/\s/.test(val), {
      message: "HOST cannot contain whitespace",
    }),

  TRUST_PROXY_HOPS: z.preprocess(
    (val) => {
      if (val === undefined) return 0;
      if (typeof val === "string") {
        const trimmed = val.trim();
        if (trimmed.length === 0 || !/^\d+$/.test(trimmed)) {
          return Number.NaN;
        }
        return Number(trimmed);
      }
      return val;
    },
    z.number().int().min(0).max(10)
  ),

  FRONTEND_URL: z
    .string()
    .url()
    .default("http://localhost:5173"),

  MONGODB_URI: z
    .string()
    .min(1, "MongoDB URI is required")
    .refine(
      (value) =>
        value.startsWith("mongodb://") ||
        value.startsWith("mongodb+srv://"),
      "Invalid MongoDB connection string"
    ),

  JWT_ACCESS_SECRET: z
    .string()
    .min(32, "JWT_ACCESS_SECRET must be at least 32 characters long"),

  JWT_REFRESH_SECRET: z
    .string()
    .min(32, "JWT_REFRESH_SECRET must be at least 32 characters long"),

  JWT_ACCESS_EXPIRES_IN: z
    .string()
    .default("15m"),

  JWT_REFRESH_EXPIRES_IN: z
    .string()
    .default("7d"),

  COOKIE_DOMAIN: z
    .string()
    .optional()
    .transform((val) => (val && val.trim().length > 0 ? val.trim() : undefined)),

  COOKIE_SECURE: z
    .string()
    .optional()
    .transform((val) => val === "true" || (process.env.NODE_ENV === "production" && val !== "false")),

  COOKIE_SAME_SITE: z
    .enum(["lax", "strict", "none"])
    .default("lax"),

  CLOUDINARY_CLOUD_NAME: z
    .string()
    .min(1, "CLOUDINARY_CLOUD_NAME is required")
    .default(process.env.NODE_ENV === "test" ? "test_cloud_name" : "placeholder_cloud_name"),

  CLOUDINARY_API_KEY: z
    .string()
    .min(1, "CLOUDINARY_API_KEY is required")
    .default(process.env.NODE_ENV === "test" ? "test_api_key" : "placeholder_api_key"),

  CLOUDINARY_API_SECRET: z
    .string()
    .min(1, "CLOUDINARY_API_SECRET is required")
    .default(process.env.NODE_ENV === "test" ? "test_api_secret" : "placeholder_api_secret"),

  STORAGE_PROVIDER: z
    .enum(["cloudinary", "local"])
    .default("cloudinary"),

  LOCAL_STORAGE_PATH: z
    .string()
    .default("./storage/documents")
    .transform((val) => path.resolve(process.cwd(), val)),

  MAX_UPLOAD_SIZE_BYTES: z.coerce
    .number()
    .int()
    .positive()
    .default(5 * 1024 * 1024),

  WORKER_POLL_INTERVAL_MS: z.coerce
    .number()
    .int()
    .positive()
    .default(2000),

  WORKER_LEASE_TTL_MS: z.coerce
    .number()
    .int()
    .positive()
    .default(30000),

  WORKER_HEARTBEAT_INTERVAL_MS: z.coerce
    .number()
    .int()
    .positive()
    .default(10000),

  WORKER_CONCURRENCY: z.coerce
    .number()
    .int()
    .positive()
    .default(1),

  ENABLE_IN_PROCESS_WORKER: z
    .string()
    .optional()
    .transform((val) => val === "true")
    .default(false),

  WORKER_STALE_RECOVERY_INTERVAL_MS: z.coerce
    .number()
    .int()
    .positive()
    .default(60000),

  EXTRACTION_MAX_FILE_SIZE_BYTES: z.coerce
    .number()
    .int()
    .positive()
    .default(5 * 1024 * 1024),

  EXTRACTION_MAX_PAGES: z.coerce
    .number()
    .int()
    .positive()
    .default(250),

  EXTRACTION_MAX_TEXT_SIZE_BYTES: z.coerce
    .number()
    .int()
    .positive()
    .default(10 * 1024 * 1024),

  EXTRACTION_DOWNLOAD_TIMEOUT_MS: z.coerce
    .number()
    .int()
    .positive()
    .default(30000),

  EXTRACTION_TIMEOUT_MS: z.coerce
    .number()
    .int()
    .positive()
    .default(45000),

  EXTRACTION_MAX_DOCX_DECOMPRESSED_ENTRY_BYTES: z.coerce
    .number()
    .int()
    .positive()
    .default(10 * 1024 * 1024),

  EXTRACTION_MAX_DOCX_AGGREGATE_DECOMPRESSED_BYTES: z.coerce
    .number()
    .int()
    .positive()
    .default(50 * 1024 * 1024),

  EXTRACTION_MAX_DOCX_ENTRY_COUNT: z.coerce
    .number()
    .int()
    .positive()
    .default(1000),

  DOCX_PAGINATION_ENABLED: z
    .string()
    .optional()
    .transform((val) => val !== "false")
    .default(true),

  LIBREOFFICE_PATH: z
    .string()
    .optional()
    .transform((val) => (val && val.trim().length > 0 ? val.trim() : undefined)),

  DOCX_PAGINATION_TIMEOUT_MS: z.coerce
    .number()
    .int()
    .positive()
    .default(15000),

  DOCX_PAGINATION_CONCURRENCY: z.coerce
    .number()
    .int()
    .positive()
    .max(8)
    .default(2),

  CHUNKING_TARGET_SIZE_CHARS: z.coerce
    .number()
    .int()
    .positive()
    .default(1200),

  CHUNKING_OVERLAP_CHARS: z.coerce
    .number()
    .int()
    .positive()
    .default(180),

  CHUNKING_MAX_SIZE_CHARS: z.coerce
    .number()
    .int()
    .positive()
    .default(2000),

  CHUNKING_MIN_SIZE_CHARS: z.coerce
    .number()
    .int()
    .positive()
    .default(100),

  CHUNKING_BATCH_SIZE: z.coerce
    .number()
    .int()
    .positive()
    .default(250),

  EMBEDDING_PROVIDER: z
    .enum(["openai", "mock", "ollama"])
    .default(() => (process.env.NODE_ENV === "test" ? "mock" : "openai")),

  EMBEDDING_MODEL: z
    .string()
    .min(1)
    .default("text-embedding-3-small"),

  EMBEDDING_DIMENSIONS: z.coerce
    .number()
    .int()
    .positive()
    .default(1536),

  EMBEDDING_PROFILE_VERSION: z
    .string()
    .min(1)
    .default("v1"),

  EMBEDDING_BATCH_SIZE: z.coerce
    .number()
    .int()
    .positive()
    .default(100),

  EMBEDDING_MAX_INPUT_TOKENS: z.coerce
    .number()
    .int()
    .positive()
    .default(8191),

  EMBEDDING_TIMEOUT_MS: z.coerce
    .number()
    .int()
    .positive()
    .default(30000),

  EMBEDDING_MAX_RETRIES: z.coerce
    .number()
    .int()
    .min(0)
    .default(3),

  EMBEDDING_RETRY_BASE_DELAY_MS: z.coerce
    .number()
    .int()
    .positive()
    .default(1000),

  EMBEDDING_RETRY_MAX_DELAY_MS: z.coerce
    .number()
    .int()
    .positive()
    .default(10000),

  OPENAI_API_KEY: z
    .string()
    .optional()
    .transform((val) => {
      if (val && val.trim().length > 0) return val.trim();
      if (process.env.NODE_ENV === "test") return "mock-openai-key";
      return undefined;
    }),

  OPENAI_BASE_URL: z
    .string()
    .url()
    .optional(),

  OLLAMA_BASE_URL: z
    .string()
    .url("Invalid OLLAMA_BASE_URL: must be a valid URL")
    .default("http://localhost:11434")
    .transform((val) => val.replace(/\/+$/, "")),

  RETRIEVAL_ENGINE: z
    .enum(["atlas", "local"])
    .default("atlas"),

  ATLAS_VECTOR_SEARCH_INDEX_NAME: z
    .string()
    .min(1)
    .default("vector_index_document_embeddings"),

  ATLAS_VECTOR_SEARCH_INDEX_DIMENSIONS: z.coerce
    .number()
    .int()
    .positive()
    .default(1536),

  ATLAS_SEARCH_INDEX_NAME: z
    .string()
    .min(1)
    .default("search_index_document_chunks"),

  RETRIEVAL_DEFAULT_TOP_K: z.coerce
    .number()
    .int()
    .positive()
    .default(5),

  RETRIEVAL_MAX_TOP_K: z.coerce
    .number()
    .int()
    .positive()
    .default(50),

  RETRIEVAL_VECTOR_CANDIDATE_LIMIT: z.coerce
    .number()
    .int()
    .positive()
    .default(50),

  RETRIEVAL_LOCAL_CANDIDATE_LIMIT: z.coerce
    .number()
    .int()
    .positive()
    .default(500),

  RETRIEVAL_LEXICAL_CANDIDATE_LIMIT: z.coerce
    .number()
    .int()
    .positive()
    .default(50),

  RETRIEVAL_RRF_K: z.coerce
    .number()
    .int()
    .positive()
    .default(60),

  RETRIEVAL_BM25_K1: z.coerce
    .number()
    .positive()
    .default(1.2),

  RETRIEVAL_BM25_B: z.coerce
    .number()
    .min(0)
    .max(1)
    .default(0.75),

  RETRIEVAL_MAX_QUERY_CHARS: z.coerce
    .number()
    .int()
    .positive()
    .default(2000),

  RETRIEVAL_MAX_DOCUMENTS: z.coerce
    .number()
    .int()
    .positive()
    .default(50),

  // Cross-Encoder Reranking Configuration (Phase 4.10)
  RERANKER_ENABLED: z
    .string()
    .optional()
    .transform((val) => val === "true")
    .default(false),

  RERANKER_PROVIDER: z
    .enum(["cohere", "mock"])
    .default("mock"),

  RERANKER_MODEL: z
    .string()
    .min(1)
    .default("rerank-v3.5"),

  RERANKER_CANDIDATE_LIMIT: z.coerce
    .number()
    .int()
    .positive()
    .default(20),

  RERANKER_TIMEOUT_MS: z.coerce
    .number()
    .int()
    .positive()
    .default(10000),

  RERANKER_FAILURE_POLICY: z
    .enum(["fail", "fallback"])
    .default("fail"),

  COHERE_API_KEY: z
    .string()
    .optional()
    .transform((val) => (val && val.trim().length > 0 ? val.trim() : undefined)),

  COHERE_BASE_URL: z
    .string()
    .optional()
    .transform((val) => (val && val.trim().length > 0 ? val.trim() : undefined)),

  // RAG & LLM Configuration (Phase 4.6)
  LLM_PROVIDER: z
    .enum(["openai", "mock", "ollama"])
    .default("openai"),

  LLM_MODEL: z
    .string()
    .min(1)
    .default("gpt-4o-mini"),

  LLM_MAX_OUTPUT_TOKENS: z.coerce
    .number()
    .int()
    .positive()
    .default(1024),

  LLM_TIMEOUT_MS: z.coerce
    .number()
    .int()
    .positive()
    .default(30000),

  RAG_MAX_CONTEXT_TOKENS: z.coerce
    .number()
    .int()
    .positive()
    .default(3000),

  RAG_MAX_CONTEXT_CHUNKS: z.coerce
    .number()
    .int()
    .positive()
    .default(10),

  RAG_MIN_RELEVANCE_SCORE: z.coerce
    .number()
    .min(0)
    .max(1)
    .default(0.35),

  RAG_MIN_RERANK_SCORE: z.coerce
    .number()
    .min(0)
    .max(1)
    .optional(),

  RAG_MAX_QUERY_LENGTH: z.coerce
    .number()
    .int()
    .positive()
    .default(2000),

  RAG_MAX_DOCUMENTS: z.coerce
    .number()
    .int()
    .positive()
    .default(50),

  REWRITE_MAX_TURNS: z.coerce
    .number()
    .int()
    .positive()
    .default(6),

  REWRITE_MAX_HISTORY_CHARS: z.coerce
    .number()
    .int()
    .positive()
    .default(4000),

  REWRITE_TIMEOUT_MS: z.coerce
    .number()
    .int()
    .positive()
    .default(10000),

  SHUTDOWN_GRACE_PERIOD_MS: z.coerce
    .number()
    .int()
    .positive()
    .default(10000),
}).superRefine((data, ctx) => {
  // Universal: JWT secrets must be distinct
  if (data.JWT_ACCESS_SECRET === data.JWT_REFRESH_SECRET) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: "JWT_ACCESS_SECRET and JWT_REFRESH_SECRET must be distinct secrets",
      path: ["JWT_REFRESH_SECRET"],
    });
  }

  // Production-only strict security and configuration gates
  if (data.NODE_ENV === "production") {
    const insecureSecretPlaceholders = [
      "your_jwt_access_secret",
      "your_jwt_refresh_secret",
      "placeholder",
      "change_me",
      "default_secret",
    ];

    if (
      insecureSecretPlaceholders.some((placeholder) =>
        data.JWT_ACCESS_SECRET.toLowerCase().includes(placeholder)
      )
    ) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "JWT_ACCESS_SECRET cannot use insecure default or placeholder values in production",
        path: ["JWT_ACCESS_SECRET"],
      });
    }

    if (
      insecureSecretPlaceholders.some((placeholder) =>
        data.JWT_REFRESH_SECRET.toLowerCase().includes(placeholder)
      )
    ) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "JWT_REFRESH_SECRET cannot use insecure default or placeholder values in production",
        path: ["JWT_REFRESH_SECRET"],
      });
    }

    if (data.COOKIE_SECURE === false) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "COOKIE_SECURE must be true in production to ensure refresh token cookies are transmitted securely",
        path: ["COOKIE_SECURE"],
      });
    }

    const dbUri = data.MONGODB_URI.toLowerCase();
    if (dbUri.includes("insightflow_test") || dbUri.includes("unused_unit_test")) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "MONGODB_URI cannot target test databases in production",
        path: ["MONGODB_URI"],
      });
    }

    if (data.EMBEDDING_PROVIDER === "mock") {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "Development-only mock embedding provider cannot be used in production",
        path: ["EMBEDDING_PROVIDER"],
      });
    }

    if (data.LLM_PROVIDER === "mock") {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "Development-only mock LLM provider cannot be used in production",
        path: ["LLM_PROVIDER"],
      });
    }

    if (data.RERANKER_ENABLED && data.RERANKER_PROVIDER === "mock") {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "Development-only mock reranker provider cannot be used when reranking is enabled in production",
        path: ["RERANKER_PROVIDER"],
      });
    }

    if (data.STORAGE_PROVIDER === "cloudinary") {
      const isCloudinaryPlaceholder = (val?: string) =>
        !val ||
        val.trim().length === 0 ||
        val.toLowerCase().includes("placeholder") ||
        val.toLowerCase().includes("test_cloud_name") ||
        val.toLowerCase().includes("test_api_key") ||
        val.toLowerCase().includes("test_api_secret");

      if (isCloudinaryPlaceholder(data.CLOUDINARY_CLOUD_NAME)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: "CLOUDINARY_CLOUD_NAME must be configured with a valid cloud name in production",
          path: ["CLOUDINARY_CLOUD_NAME"],
        });
      }
      if (isCloudinaryPlaceholder(data.CLOUDINARY_API_KEY)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: "CLOUDINARY_API_KEY must be configured with a valid API key in production",
          path: ["CLOUDINARY_API_KEY"],
        });
      }
      if (isCloudinaryPlaceholder(data.CLOUDINARY_API_SECRET)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: "CLOUDINARY_API_SECRET must be configured with a valid API secret in production",
          path: ["CLOUDINARY_API_SECRET"],
        });
      }
    }

    if (data.EMBEDDING_PROVIDER === "openai" || data.LLM_PROVIDER === "openai") {
      const isOpenAiKeyInvalid =
        !data.OPENAI_API_KEY ||
        data.OPENAI_API_KEY.trim().length === 0 ||
        data.OPENAI_API_KEY.toLowerCase().includes("placeholder") ||
        data.OPENAI_API_KEY === "mock-openai-key";

      if (isOpenAiKeyInvalid) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: "OPENAI_API_KEY is required and cannot be a placeholder when OpenAI providers are active in production",
          path: ["OPENAI_API_KEY"],
        });
      }
    }

    if (data.RERANKER_ENABLED && data.RERANKER_PROVIDER === "cohere") {
      if (!data.COHERE_API_KEY || data.COHERE_API_KEY.toLowerCase().includes("placeholder")) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: "COHERE_API_KEY must be configured when Cohere reranking is enabled in production",
          path: ["COHERE_API_KEY"],
        });
      }
    }
  }
  if (data.CHUNKING_OVERLAP_CHARS >= data.CHUNKING_TARGET_SIZE_CHARS) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: "CHUNKING_OVERLAP_CHARS must be strictly less than CHUNKING_TARGET_SIZE_CHARS",
      path: ["CHUNKING_OVERLAP_CHARS"],
    });
  }
  if (data.CHUNKING_MIN_SIZE_CHARS > data.CHUNKING_TARGET_SIZE_CHARS) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: "CHUNKING_MIN_SIZE_CHARS cannot exceed CHUNKING_TARGET_SIZE_CHARS",
      path: ["CHUNKING_MIN_SIZE_CHARS"],
    });
  }
  if (data.CHUNKING_TARGET_SIZE_CHARS > data.CHUNKING_MAX_SIZE_CHARS) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: "CHUNKING_TARGET_SIZE_CHARS cannot exceed CHUNKING_MAX_SIZE_CHARS",
      path: ["CHUNKING_TARGET_SIZE_CHARS"],
    });
  }
  if (data.CHUNKING_MIN_SIZE_CHARS >= data.CHUNKING_MAX_SIZE_CHARS) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: "CHUNKING_MIN_SIZE_CHARS must be strictly less than CHUNKING_MAX_SIZE_CHARS",
      path: ["CHUNKING_MIN_SIZE_CHARS"],
    });
  }

  // Validate LOCAL_STORAGE_PATH safety (reject paths resolving to root or public/static directories)
  const resolvedStoragePath = data.LOCAL_STORAGE_PATH;
  const rootDir = path.resolve(process.cwd());
  const parsedRoot = path.parse(resolvedStoragePath).root;

  if (resolvedStoragePath === parsedRoot || resolvedStoragePath === rootDir) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: "LOCAL_STORAGE_PATH cannot resolve to root or application root directory",
      path: ["LOCAL_STORAGE_PATH"],
    });
  }

  const relativeFromRoot = path.relative(rootDir, resolvedStoragePath);
  const isInsidePublicOrStatic =
    /(?:^|[\\/])(public|static)(?:[\\/]|$)/i.test(relativeFromRoot) ||
    /(?:^|[\\/])(public|static)(?:[\\/]|$)/i.test(resolvedStoragePath);

  if (isInsidePublicOrStatic) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: "LOCAL_STORAGE_PATH cannot resolve inside a public or static directory",
      path: ["LOCAL_STORAGE_PATH"],
    });
  }
});

const result = envSchema.safeParse(process.env);

if (!result.success) {
  console.error("Invalid environment configuration:");
  console.error(result.error.format());
  process.exit(1);
}

export const env = result.data;
