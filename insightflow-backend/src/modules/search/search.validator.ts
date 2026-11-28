import { z } from "zod";
import mongoose from "mongoose";
import { env } from "../../config/env.js";

export const ALLOWED_RERANKER_MODELS = [
  "rerank-v5.0-pro",
  "rerank-v5.0-fast",
  "rerank-v4.0-pro",
  "rerank-v4.0-fast",
  "rerank-v3.5",
  "rerank-english-v3.0",
  "rerank-multilingual-v3.0",
  "mock-cross-encoder-v1",
] as const;

export const semanticSearchSchema = z
  .object({
    query: z
      .string()
      .trim()
      .min(1, "Search query is required and cannot be empty")
      .max(
        env.RETRIEVAL_MAX_QUERY_CHARS,
        `Search query cannot exceed ${env.RETRIEVAL_MAX_QUERY_CHARS} characters`
      ),

    documentIds: z
      .array(
        z
          .string()
          .trim()
          .refine(
            (val) => mongoose.isValidObjectId(val) && /^[0-9a-fA-F]{24}$/.test(val),
            {
              message: "Each document ID must be a valid 24-character hexadecimal ObjectId",
            }
          )
      )
      .max(
        env.RETRIEVAL_MAX_DOCUMENTS,
        `Cannot filter by more than ${env.RETRIEVAL_MAX_DOCUMENTS} documents in a single search`
      )
      .optional(),

    topK: z.coerce
      .number()
      .int("topK must be an integer")
      .min(1, "topK must be at least 1")
      .max(
        env.RETRIEVAL_MAX_TOP_K,
        `topK cannot exceed maximum limit of ${env.RETRIEVAL_MAX_TOP_K}`
      )
      .optional(),

    minScore: z.coerce
      .number()
      .min(0.0, "minScore cannot be less than 0.0")
      .max(1.0, "minScore cannot exceed 1.0")
      .optional(),

    profileId: z.string().trim().optional(),

    mode: z
      .enum(["vector", "hybrid"], {
        message: "mode must be either 'vector' or 'hybrid'",
      })
      .default("vector")
      .optional(),

    rerank: z.boolean().default(false).optional(),

    rerankerModel: z
      .enum(ALLOWED_RERANKER_MODELS, {
        message: `Invalid rerankerModel. Must be one of: ${ALLOWED_RERANKER_MODELS.join(", ")}`,
      })
      .optional(),
  })
  .refine(
    (data) => {
      // In hybrid mode, minScore is not applicable because RRF operates on fused ranks,
      // not cosine similarity. Reject minScore in hybrid mode to avoid reinterpreting vector thresholds.
      if (data.mode === "hybrid" && data.minScore !== undefined) {
        return false;
      }
      return true;
    },
    {
      message:
        "minScore is a cosine similarity threshold [0.0, 1.0] applicable only to vector retrieval (mode='vector'). It cannot be applied to hybrid retrieval (mode='hybrid') which uses Reciprocal Rank Fusion (RRF) scoring.",
      path: ["minScore"],
    }
  );

export type SemanticSearchInput = z.infer<typeof semanticSearchSchema>;
