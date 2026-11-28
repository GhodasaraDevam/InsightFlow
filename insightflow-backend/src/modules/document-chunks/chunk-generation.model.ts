import mongoose, { Schema } from "mongoose";
import type { IChunkGenerationDocument } from "./chunk-generation.types.js";
import {
  CHUNK_GENERATION_STATUSES,
  ChunkGenerationStatus,
} from "./chunk-generation.types.js";

const chunkGenerationSchema = new Schema<IChunkGenerationDocument>(
  {
    generationId: {
      type: String,
      required: [true, "Generation ID is required"],
      trim: true,
      validate: {
        validator: function (v: unknown): boolean {
          return typeof v === "string" && v.trim().length > 0;
        },
        message: "Generation ID cannot be empty",
      },
    },
    documentId: {
      type: Schema.Types.ObjectId,
      ref: "Document",
      required: [true, "Document ID is required"],
    },
    userId: {
      type: Schema.Types.ObjectId,
      ref: "User",
      required: [true, "User ID is required"],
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
    status: {
      type: String,
      enum: {
        values: CHUNK_GENERATION_STATUSES,
        message: "Invalid chunk generation status: {VALUE}",
      },
      default: ChunkGenerationStatus.STAGING,
      required: [true, "Chunk generation status is required"],
    },
    expectedChunkCount: {
      type: Number,
      default: 0,
      min: [0, "Expected chunk count cannot be negative"],
      validate: {
        validator: Number.isInteger,
        message: "Expected chunk count must be an integer",
      },
    },
    stagedChunkCount: {
      type: Number,
      default: 0,
      min: [0, "Staged chunk count cannot be negative"],
      validate: {
        validator: Number.isInteger,
        message: "Staged chunk count must be an integer",
      },
    },
    chunkerVersion: {
      type: String,
      trim: true,
      default: undefined,
    },
    jobId: {
      type: Schema.Types.ObjectId,
      ref: "ProcessingJob",
      default: undefined,
    },
    leaseToken: {
      type: String,
      trim: true,
      default: undefined,
    },
    isMigration: {
      type: Boolean,
      default: false,
    },
    migrationLockedBy: {
      type: String,
      trim: true,
      default: undefined,
    },
    migrationFencingToken: {
      type: String,
      trim: true,
      default: undefined,
    },
    migrationLockExpiresAt: {
      type: Date,
      default: undefined,
    },
    lastBatchPersistedAt: {
      type: Date,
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
    abandonedAt: {
      type: Date,
      default: undefined,
    },
  },
  {
    timestamps: true,
    collection: "chunk_generations",
  }
);

// 1. Stable generation identifier unique index
chunkGenerationSchema.index({ generationId: 1 }, { unique: true });

// 2. Partial unique active-generation index: enforces AT MOST ONE active generation per document
chunkGenerationSchema.index(
  { documentId: 1, status: 1 },
  { unique: true, partialFilterExpression: { status: "active" } }
);

// 3. Partial unique migration-generation index: enforces AT MOST ONE migration claim per document
chunkGenerationSchema.index(
  { documentId: 1, isMigration: 1 },
  { unique: true, partialFilterExpression: { isMigration: true } }
);

// 4. Lifecycle management and cleanup index
chunkGenerationSchema.index({ status: 1, createdAt: 1 });

// 5. Tenant query index
chunkGenerationSchema.index({ userId: 1, documentId: 1 });

export const ChunkGeneration = mongoose.model<IChunkGenerationDocument>(
  "ChunkGeneration",
  chunkGenerationSchema
);
