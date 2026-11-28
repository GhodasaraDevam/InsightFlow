import { z } from "zod";
import mongoose from "mongoose";
import { env } from "../../config/env.js";

const objectIdString = z
  .string()
  .trim()
  .refine((val) => mongoose.isValidObjectId(val) && /^[0-9a-fA-F]{24}$/.test(val), {
    message: "Each document ID must be a valid 24-character hexadecimal ObjectId",
  });

export const postMessageSchema = z.object({
  content: z
    .string()
    .trim()
    .min(1, "Message content is required and cannot be empty")
    .max(
      env.RAG_MAX_QUERY_LENGTH ?? 2000,
      `Message content cannot exceed ${env.RAG_MAX_QUERY_LENGTH ?? 2000} characters`
    ),

  documentIds: z
    .array(objectIdString)
    .max(50, "Cannot specify more than 50 document overrides")
    .optional(),

  topK: z.coerce
    .number()
    .int("topK must be an integer")
    .min(1, "topK must be at least 1")
    .max(
      env.RETRIEVAL_MAX_TOP_K ?? 50,
      `topK cannot exceed maximum limit of ${env.RETRIEVAL_MAX_TOP_K ?? 50}`
    )
    .optional(),

  minScore: z.coerce
    .number()
    .min(0.0, "minScore cannot be less than 0.0")
    .max(1.0, "minScore cannot exceed 1.0")
    .optional(),

  profileId: z.string().trim().nullable().optional(),

  requestId: z.string().trim().max(100).optional(),
});

export const listMessagesQuerySchema = z.object({
  page: z.coerce
    .number()
    .int("Page must be an integer")
    .min(1, "Page must be at least 1")
    .default(1),

  limit: z.coerce
    .number()
    .int("Limit must be an integer")
    .min(1, "Limit must be at least 1")
    .max(100, "Limit cannot exceed 100")
    .default(50),

  sortOrder: z.enum(["asc", "desc"]).default("asc"),
});
