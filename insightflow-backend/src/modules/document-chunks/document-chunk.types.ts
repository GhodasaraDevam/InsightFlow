import type { Document, Types } from "mongoose";

export interface ChunkMetadata {
  pageNumber?: number;
  section?: string;
  heading?: string;
  [key: string]: unknown;
}

export interface IDocumentChunk {
  _id: Types.ObjectId;
  userId: Types.ObjectId;
  documentId: Types.ObjectId;
  extractionId?: Types.ObjectId;
  extractionVersion?: number;
  generationId?: string;
  chunkIndex: number;
  content: string;
  tokenCount?: number;
  characterCount?: number;
  pageNumber?: number;
  pageStart?: number;
  pageEnd?: number;
  startOffset?: number;
  endOffset?: number;
  chunkerVersion?: string;
  embedding?: number[];
  embeddingModel?: string;
  embeddingDimensions?: number;
  metadata: ChunkMetadata;
  createdAt: Date;
  updatedAt: Date;
}

export interface IDocumentChunkDocument extends Omit<IDocumentChunk, "_id">, Document {}
