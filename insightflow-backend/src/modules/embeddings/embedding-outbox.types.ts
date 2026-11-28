import type { Document, Types } from "mongoose";

export enum EmbeddingOutboxStatus {
  PENDING = "pending",
  DISPATCHING = "dispatching",
  DISPATCHED = "dispatched",
  FAILED = "failed",
}

export interface IEmbeddingOutbox {
  _id: Types.ObjectId;
  userId: Types.ObjectId;
  documentId: Types.ObjectId;
  chunkGenerationId: string;
  extractionId?: Types.ObjectId;
  extractionVersion: number;
  embeddingProfileId: string;
  status: EmbeddingOutboxStatus;
  idempotencyKey: string;
  dispatchedJobId?: Types.ObjectId;
  dispatchToken?: string;
  dispatchExpiresAt?: Date;
  dispatchedAt?: Date;
  attempts: number;
  lastError?: string;
  createdAt: Date;
  updatedAt: Date;
}

export interface IEmbeddingOutboxDocument
  extends Omit<IEmbeddingOutbox, "_id">,
    Omit<Document, "model"> {}
