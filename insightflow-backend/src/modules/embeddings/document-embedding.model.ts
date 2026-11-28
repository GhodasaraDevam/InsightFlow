import mongoose, { Schema } from "mongoose";
import type { IDocumentEmbeddingDocument } from "./document-embedding.types.js";

const documentEmbeddingSchema = new Schema<IDocumentEmbeddingDocument>(
  {
    userId: {
      type: Schema.Types.ObjectId,
      ref: "User",
      required: [true, "userId is required"],
    },
    documentId: {
      type: Schema.Types.ObjectId,
      ref: "Document",
      required: [true, "documentId is required"],
    },
    chunkGenerationId: {
      type: String,
      required: [true, "chunkGenerationId is required"],
      trim: true,
    },
    embeddingGenerationId: {
      type: String,
      required: [true, "embeddingGenerationId is required"],
      trim: true,
    },
    chunkId: {
      type: Schema.Types.ObjectId,
      ref: "DocumentChunk",
      required: [true, "chunkId is required"],
    },
    chunkIndex: {
      type: Number,
      required: [true, "chunkIndex is required"],
      min: [0, "chunkIndex cannot be negative"],
    },
    embeddingProfileId: {
      type: String,
      required: [true, "embeddingProfileId is required"],
      trim: true,
    },
    provider: {
      type: String,
      required: [true, "provider is required"],
      trim: true,
    },
    model: {
      type: String,
      required: [true, "model is required"],
      trim: true,
    },
    dimensions: {
      type: Number,
      required: [true, "dimensions is required"],
      min: [1, "dimensions must be a positive integer"],
    },
    embedding: {
      type: [Number],
      required: [true, "embedding vector is required"],
      validate: {
        validator: function (vec: number[]) {
          return Array.isArray(vec) && vec.length > 0;
        },
        message: "Embedding vector must be a non-empty array of numbers",
      },
    },
    inputHash: {
      type: String,
      required: [true, "inputHash is required"],
      trim: true,
    },
  },
  {
    timestamps: true,
    collection: "document_embeddings",
  }
);

// Unique compound index: each chunk within an embedding generation has exactly one embedding record
documentEmbeddingSchema.index(
  { documentId: 1, embeddingGenerationId: 1, chunkIndex: 1 },
  { unique: true }
);

// Fast lineage resolution and retrieval
documentEmbeddingSchema.index({
  documentId: 1,
  chunkGenerationId: 1,
  embeddingProfileId: 1,
});

// Direct chunk ID to profile mapping
documentEmbeddingSchema.index({
  chunkId: 1,
  embeddingProfileId: 1,
});

// Strict tenant isolation queries
documentEmbeddingSchema.index({
  userId: 1,
  documentId: 1,
});

export const DocumentEmbedding = mongoose.model<IDocumentEmbeddingDocument>(
  "DocumentEmbedding",
  documentEmbeddingSchema
);
