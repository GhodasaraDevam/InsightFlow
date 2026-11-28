import mongoose, { Schema } from "mongoose";
import {
  type IEmbeddingOutboxDocument,
  EmbeddingOutboxStatus,
} from "./embedding-outbox.types.js";

const embeddingOutboxSchema = new Schema<IEmbeddingOutboxDocument>(
  {
    userId: {
      type: Schema.Types.ObjectId,
      ref: "User",
      required: true,
      index: true,
    },
    documentId: {
      type: Schema.Types.ObjectId,
      ref: "Document",
      required: true,
      index: true,
    },
    chunkGenerationId: {
      type: String,
      required: true,
      trim: true,
    },
    extractionId: {
      type: Schema.Types.ObjectId,
      ref: "DocumentExtraction",
      default: undefined,
    },
    extractionVersion: {
      type: Number,
      required: true,
    },
    embeddingProfileId: {
      type: String,
      required: true,
      trim: true,
    },
    status: {
      type: String,
      enum: Object.values(EmbeddingOutboxStatus),
      default: EmbeddingOutboxStatus.PENDING,
      required: true,
      index: true,
    },
    idempotencyKey: {
      type: String,
      required: true,
      unique: true,
      trim: true,
    },
    dispatchedJobId: {
      type: Schema.Types.ObjectId,
      ref: "ProcessingJob",
      default: undefined,
    },
    dispatchToken: {
      type: String,
      default: undefined,
    },
    dispatchExpiresAt: {
      type: Date,
      default: undefined,
      index: true,
    },
    dispatchedAt: {
      type: Date,
      default: undefined,
    },
    attempts: {
      type: Number,
      default: 0,
      min: 0,
    },
    lastError: {
      type: String,
      default: undefined,
    },
  },
  {
    timestamps: true,
    collection: "embedding_outbox",
  }
);

// Compound index for querying pending outbox items by status and creation time
embeddingOutboxSchema.index({ status: 1, createdAt: 1 });
embeddingOutboxSchema.index({ status: 1, dispatchExpiresAt: 1 });
// Compound index for tenant-scoped outbox lookup
embeddingOutboxSchema.index({ userId: 1, documentId: 1, status: 1 });

export const EmbeddingOutbox =
  mongoose.models.EmbeddingOutbox ||
  mongoose.model<IEmbeddingOutboxDocument>("EmbeddingOutbox", embeddingOutboxSchema);
