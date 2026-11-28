import type { Document, Types } from "mongoose";

export const EmbeddingGenerationStatus = {
  STAGING: "staging",
  ACTIVE: "active",
  SUPERSEDED: "superseded",
  FAILED: "failed",
  ABANDONED: "abandoned",
} as const;

export type EmbeddingGenerationStatus =
  (typeof EmbeddingGenerationStatus)[keyof typeof EmbeddingGenerationStatus];

export const EMBEDDING_GENERATION_STATUSES = Object.values(
  EmbeddingGenerationStatus
);

export interface IEmbeddingGeneration {
  _id: Types.ObjectId;
  embeddingGenerationId: string;
  userId: Types.ObjectId;
  documentId: Types.ObjectId;
  chunkGenerationId: string;
  extractionId: Types.ObjectId;
  extractionVersion: number;
  embeddingProfileId: string;
  provider: string;
  model: string;
  dimensions: number;
  profileVersion: string;
  status: EmbeddingGenerationStatus;
  expectedChunkCount: number;
  stagedEmbeddingCount: number;
  jobId: Types.ObjectId;
  leaseToken?: string;
  activatedAt?: Date;
  supersededAt?: Date;
  failedAt?: Date;
  failureReason?: string;
  createdAt: Date;
  updatedAt: Date;
}

export interface IEmbeddingGenerationDocument
  extends Omit<IEmbeddingGeneration, "_id">,
    Omit<Document, "model"> {}
