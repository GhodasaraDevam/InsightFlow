import mongoose, { Schema } from "mongoose";
import type { IDocumentChunkDocument } from "./document-chunk.types.js";

const chunkMetadataSchema = new Schema(
  {
    pageNumber: { type: Number },
    section: { type: String },
    heading: { type: String },
  },
  { _id: false, strict: false }
);

const documentChunkSchema = new Schema<IDocumentChunkDocument>(
  {
    userId: {
      type: Schema.Types.ObjectId,
      ref: "User",
      required: [true, "User ID is required"],
    },
    documentId: {
      type: Schema.Types.ObjectId,
      ref: "Document",
      required: [true, "Document ID is required"],
    },
    extractionId: {
      type: Schema.Types.ObjectId,
      ref: "DocumentExtraction",
      default: undefined,
    },
    extractionVersion: {
      type: Number,
      min: [1, "Extraction version must be at least 1"],
      default: undefined,
    },
    generationId: {
      type: String,
      required: [
        function (this: any) {
          return this?.isNew ?? true;
        },
        "Generation ID is required",
      ],
      trim: true,
      validate: {
        validator: function (v?: string | null) {
          if (v === undefined || v === null) return true;
          return typeof v === "string" && v.trim().length > 0;
        },
        message: "Generation ID cannot be empty",
      },
    },
    chunkIndex: {
      type: Number,
      required: [true, "Chunk index is required"],
      min: [0, "Chunk index cannot be negative"],
      validate: {
        validator: Number.isInteger,
        message: "Chunk index must be an integer",
      },
    },
    content: {
      type: String,
      required: [true, "Chunk content is required"],
    },
    tokenCount: {
      type: Number,
      min: [0, "Token count cannot be negative"],
      default: undefined,
    },
    characterCount: {
      type: Number,
      min: [0, "Character count cannot be negative"],
      validate: {
        validator: function (v?: number | null) {
          if (v === undefined || v === null) return true;
          return Number.isInteger(v) && v >= 0;
        },
        message: "Character count must be a non-negative integer",
      },
      default: undefined,
    },
    pageNumber: {
      type: Number,
      min: [1, "Page number must be at least 1"],
      default: undefined,
    },
    pageStart: {
      type: Number,
      min: [1, "Page start must be at least 1"],
      validate: {
        validator: function (v?: number | null) {
          if (v === undefined || v === null) return true;
          return Number.isInteger(v) && v >= 1;
        },
        message: "Page start must be a positive integer",
      },
      default: undefined,
    },
    pageEnd: {
      type: Number,
      min: [1, "Page end must be at least 1"],
      validate: [
        {
          validator: function (v?: number | null) {
            if (v === undefined || v === null) return true;
            return Number.isInteger(v) && v >= 1;
          },
          message: "Page end must be a positive integer",
        },
        {
          validator: function (this: any, v?: number | null) {
            if (v === undefined || v === null) return true;
            const start = this?.pageStart ?? this?.get?.("pageStart");
            if (start !== undefined && start !== null) {
              return v >= start;
            }
            return true;
          },
          message: "Page end cannot be less than page start",
        },
      ],
      default: undefined,
    },
    startOffset: {
      type: Number,
      min: [0, "Start offset cannot be negative"],
      default: undefined,
    },
    endOffset: {
      type: Number,
      min: [0, "End offset cannot be negative"],
      default: undefined,
    },
    chunkerVersion: {
      type: String,
      trim: true,
      default: undefined,
    },
    embedding: {
      type: [Number],
      select: false,
      default: undefined,
    },
    embeddingModel: {
      type: String,
      default: undefined,
    },
    embeddingDimensions: {
      type: Number,
      min: [1, "Embedding dimensions must be at least 1"],
      default: undefined,
    },
    metadata: {
      type: chunkMetadataSchema,
      default: () => ({}),
    },
  },
  {
    timestamps: true,
    collection: "document_chunks",
  }
);

// 1. Unique compound index: generation-scoped chunk ordering
documentChunkSchema.index(
  { documentId: 1, generationId: 1, chunkIndex: 1 },
  { unique: true }
);

// 2. Tenant-scoped query index
documentChunkSchema.index({ userId: 1, documentId: 1, generationId: 1, chunkIndex: 1 });

// 3. Extraction lookup index
documentChunkSchema.index({ documentId: 1, extractionVersion: 1 });

/**
 * FUTURE: MongoDB Atlas Vector Search Index
 *
 * Once an embedding model is selected and dimensions are confirmed,
 * create a vector search index via Atlas UI or API:
 *
 * {
 *   "type": "vectorSearch",
 *   "definition": {
 *     "fields": [
 *       {
 *         "type": "vector",
 *         "path": "embedding",
 *         "numDimensions": <EMBEDDING_DIMENSIONS>,
 *         "similarity": "cosine"
 *       },
 *       {
 *         "type": "filter",
 *         "path": "userId"
 *       },
 *       {
 *         "type": "filter",
 *         "path": "documentId"
 *       }
 *     ]
 *   }
 * }
 *
 * This index CANNOT be created via Mongoose — it must be created
 * through the Atlas UI, Atlas Admin API, or the MongoDB CLI (mongosh).
 */

export const DocumentChunk = mongoose.model<IDocumentChunkDocument>(
  "DocumentChunk",
  documentChunkSchema
);
