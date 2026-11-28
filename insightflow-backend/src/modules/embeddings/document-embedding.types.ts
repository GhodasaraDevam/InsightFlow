import type { Document, Types } from "mongoose";

export interface IDocumentEmbedding {
  _id: Types.ObjectId;
  userId: Types.ObjectId;
  documentId: Types.ObjectId;
  chunkGenerationId: string;
  embeddingGenerationId: string;
  chunkId: Types.ObjectId;
  chunkIndex: number;
  embeddingProfileId: string;
  provider: string;
  model: string;
  dimensions: number;
  embedding: number[];
  inputHash: string;
  createdAt: Date;
  updatedAt: Date;
}

export interface IDocumentEmbeddingDocument
  extends Omit<IDocumentEmbedding, "_id">,
    Omit<Document, "model"> {}
