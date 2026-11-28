import mongoose, { Schema } from "mongoose";
import type { IEmbeddingGenerationDocument } from "./embedding-generation.types.js";
import {
  EmbeddingGenerationStatus,
  EMBEDDING_GENERATION_STATUSES,
} from "./embedding-generation.types.js";

const embeddingGenerationSchema = new Schema<IEmbeddingGenerationDocument>(
  {
    embeddingGenerationId: {
      type: String,
      required: [true, "embeddingGenerationId is required"],
      trim: true,
    },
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
    extractionId: {
      type: Schema.Types.ObjectId,
      ref: "DocumentExtraction",
      required: [true, "extractionId is required"],
    },
    extractionVersion: {
      type: Number,
      required: [true, "extractionVersion is required"],
      min: [1, "extractionVersion must be >= 1"],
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
    profileVersion: {
      type: String,
      required: [true, "profileVersion is required"],
      trim: true,
    },
    status: {
      type: String,
      enum: {
        values: EMBEDDING_GENERATION_STATUSES,
        message: "Invalid embedding generation status: {VALUE}",
      },
      default: EmbeddingGenerationStatus.STAGING,
      required: true,
    },
    expectedChunkCount: {
      type: Number,
      required: [true, "expectedChunkCount is required"],
      min: [0, "expectedChunkCount cannot be negative"],
    },
    stagedEmbeddingCount: {
      type: Number,
      default: 0,
      min: [0, "stagedEmbeddingCount cannot be negative"],
    },
    jobId: {
      type: Schema.Types.ObjectId,
      ref: "ProcessingJob",
      required: [true, "jobId is required"],
    },
    leaseToken: {
      type: String,
      trim: true,
      default: undefined,
    },
    activatedAt: {
      type: Date,
      default: undefined,
    },
    supersededAt: {
      type: Date,
      default: undefined,
    },
    failedAt: {
      type: Date,
      default: undefined,
    },
    failureReason: {
      type: String,
      default: undefined,
    },
  },
  {
    timestamps: true,
    collection: "embedding_generations",
  }
);

// Unique Partial Index: at most ONE active embedding generation per document and embedding profile!
embeddingGenerationSchema.index(
  { documentId: 1, embeddingProfileId: 1, status: 1 },
  {
    unique: true,
    partialFilterExpression: { status: EmbeddingGenerationStatus.ACTIVE },
  }
);

// Compound index for lineage and status queries
embeddingGenerationSchema.index({
  documentId: 1,
  chunkGenerationId: 1,
  embeddingProfileId: 1,
  status: 1,
});

// Staging resumption and lease verification
embeddingGenerationSchema.index({
  documentId: 1,
  jobId: 1,
  status: 1,
});

// Generation ID lookup
embeddingGenerationSchema.index(
  { embeddingGenerationId: 1 },
  { unique: true }
);

// Tenant-scoped queries
embeddingGenerationSchema.index({
  userId: 1,
  documentId: 1,
  createdAt: -1,
});

export const EmbeddingGeneration = mongoose.model<IEmbeddingGenerationDocument>(
  "EmbeddingGeneration",
  embeddingGenerationSchema
);
