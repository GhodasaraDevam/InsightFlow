import { z } from "zod";
import mongoose from "mongoose";
import { env } from "../../config/env.js";

export const generateAnswerSchema = z.object({
  query: z
    .string()
    .trim()
    .min(1, "Query is required and cannot be empty")
    .max(
      env.RAG_MAX_QUERY_LENGTH,
      `Query cannot exceed ${env.RAG_MAX_QUERY_LENGTH} characters`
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
      env.RAG_MAX_DOCUMENTS,
      `Cannot filter by more than ${env.RAG_MAX_DOCUMENTS} documents in a single request`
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

  minRerankScore: z.coerce
    .number()
    .min(0.0, "minRerankScore cannot be less than 0.0")
    .max(1.0, "minRerankScore cannot exceed 1.0")
    .optional(),

  profileId: z.string().trim().nullable().optional(),

  mode: z
    .enum(["vector", "hybrid"], {
      message: "mode must be either 'vector' or 'hybrid'",
    })
    .default("vector")
    .optional(),

  rerank: z.boolean().default(false).optional(),
});

export type GenerateAnswerInput = z.infer<typeof generateAnswerSchema>;
