import type { Document, Types } from "mongoose";

export const CHUNK_GENERATION_STATUSES = [
  "staging",
  "active",
  "superseded",
  "abandoned",
] as const;

export type ChunkGenerationStatus = (typeof CHUNK_GENERATION_STATUSES)[number];

export const ChunkGenerationStatus = {
  STAGING: "staging",
  ACTIVE: "active",
  SUPERSEDED: "superseded",
  ABANDONED: "abandoned",
} as const;

export interface IChunkGeneration {
  _id: Types.ObjectId;
  generationId: string;
  documentId: Types.ObjectId;
  userId: Types.ObjectId;
  extractionId?: Types.ObjectId;
  extractionVersion?: number;
  status: ChunkGenerationStatus;
  expectedChunkCount: number;
  stagedChunkCount: number;
  chunkerVersion?: string;
  jobId?: Types.ObjectId;
  leaseToken?: string;
  isMigration: boolean;
  migrationLockedBy?: string;
  migrationFencingToken?: string;
  migrationLockExpiresAt?: Date;
  lastBatchPersistedAt?: Date;
  activatedAt?: Date;
  supersededAt?: Date;
  abandonedAt?: Date;
  createdAt: Date;
  updatedAt: Date;
}

export interface IChunkGenerationDocument
  extends Omit<IChunkGeneration, "_id">,
    Document {}
