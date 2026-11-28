import mongoose, { Types } from "mongoose";
import { env } from "../../config/env.js";
import { DocumentEmbedding } from "../embeddings/document-embedding.model.js";
import { DocumentChunk } from "../document-chunks/document-chunk.model.js";
import { DocumentModel } from "../documents/document.model.js";
import {
  type VectorSearchFilter,
  type RawVectorSearchResult,
  type LocalVectorSearchOptions,
  LocalVectorSearchError,
  SearchError,
} from "./search.types.js";
import {
  validateQueryVector,
  isValidStoredVector,
} from "./cosine-similarity.util.js";

export type { LocalVectorSearchOptions };

export interface LocalVectorSearchDependencies {
  documentEmbeddingModel?: typeof DocumentEmbedding;
  documentChunkModel?: typeof DocumentChunk;
  documentModel?: typeof DocumentModel;
}

export class LocalVectorSearchService {
  private readonly defaultCandidateLimit: number;
  private readonly documentEmbeddingModel: typeof DocumentEmbedding;
  private readonly documentChunkModel: typeof DocumentChunk;
  private readonly documentModel: typeof DocumentModel;

  constructor(
    defaultCandidateLimit?: number,
    deps: LocalVectorSearchDependencies = {}
  ) {
    this.defaultCandidateLimit =
      defaultCandidateLimit ?? env.RETRIEVAL_LOCAL_CANDIDATE_LIMIT ?? 500;
    this.documentEmbeddingModel =
      deps.documentEmbeddingModel ?? DocumentEmbedding;
    this.documentChunkModel =
      deps.documentChunkModel ?? DocumentChunk;
    this.documentModel =
      deps.documentModel ?? DocumentModel;
  }

  public getCandidateLimit(): number {
    return this.defaultCandidateLimit;
  }

  /**
   * Executes local vector similarity retrieval using standard MongoDB queries and cosine similarity.
   * Enforces strict tenant isolation, active generation filtering, candidate bounding, and
   * deterministic tie-breaking without invoking Atlas $vectorSearch.
   */
  public async executeVectorSearch(
    options: LocalVectorSearchOptions
  ): Promise<RawVectorSearchResult[]> {
    const {
      queryVector,
      topK,
      filter,
      minScore = 0.0,
      candidateLimit,
      expectedDimensions,
    } = options;

    // 1. Strict tenant and filter validation
    if (!filter.userId || !mongoose.isValidObjectId(filter.userId)) {
      throw new SearchError(
        "LocalVectorSearch: filter.userId is required and must be a valid ObjectId",
        400
      );
    }

    if (!filter.embeddingProfileId) {
      throw new SearchError(
        "LocalVectorSearch: filter.embeddingProfileId is required",
        400
      );
    }

    validateQueryVector(queryVector, expectedDimensions);

    if (typeof topK !== "number" || !Number.isInteger(topK) || topK <= 0) {
      throw new SearchError("topK must be a positive integer", 400);
    }

    const effectiveCandidateLimit =
      candidateLimit ?? this.defaultCandidateLimit;

    // 2. Build bounded MongoDB candidate filter
    const userObjectId =
      typeof filter.userId === "string"
        ? new Types.ObjectId(filter.userId)
        : filter.userId;

    const mongoFilter: Record<string, unknown> = {
      userId: userObjectId,
      embeddingProfileId: filter.embeddingProfileId,
    };

    if (filter.embeddingGenerationId !== undefined) {
      mongoFilter.embeddingGenerationId = filter.embeddingGenerationId;
    }

    if (filter.documentId !== undefined) {
      mongoFilter.documentId = filter.documentId;
    }

    if (filter.chunkGenerationId !== undefined) {
      mongoFilter.chunkGenerationId = filter.chunkGenerationId;
    }

    // 3. Bounded MongoDB candidate retrieval (lean, strictly limited, deterministic index sort)
    const candidateEmbeddings = (await this.documentEmbeddingModel.find(mongoFilter)
      .select(
        "_id documentId chunkId chunkIndex chunkGenerationId embeddingGenerationId embeddingProfileId dimensions embedding"
      )
      .sort({ documentId: 1, chunkIndex: 1 })
      .limit(effectiveCandidateLimit)
      .lean()) as unknown as Array<{
        _id: Types.ObjectId;
        documentId: Types.ObjectId;
        chunkId: Types.ObjectId;
        chunkIndex: number;
        chunkGenerationId: string;
        embeddingGenerationId: string;
        embeddingProfileId: string;
        dimensions: number;
        embedding: number[];
      }>;

    if (candidateEmbeddings.length === 0) {
      return [];
    }

    // 4. In-memory cosine similarity computation
    let queryNormSq = 0;
    for (let i = 0; i < queryVector.length; i++) {
      queryNormSq += queryVector[i] * queryVector[i];
    }
    const queryNorm = Math.sqrt(queryNormSq);

    const scoredCandidates: Array<{
      _id: Types.ObjectId;
      documentId: Types.ObjectId;
      chunkId: Types.ObjectId;
      chunkIndex: number;
      chunkGenerationId: string;
      embeddingGenerationId: string;
      embeddingProfileId: string;
      score: number;
    }> = [];

    for (const cand of candidateEmbeddings) {
      // Safely ignore invalid or dimension-mismatched stored vectors without crashing
      if (!isValidStoredVector(cand.embedding, queryVector.length)) {
        continue;
      }

      // Safeguard exact profile identity
      if (cand.embeddingProfileId !== filter.embeddingProfileId) {
        continue;
      }

      let dotProduct = 0;
      let candNormSq = 0;
      const emb = cand.embedding;
      for (let i = 0; i < queryVector.length; i++) {
        dotProduct += queryVector[i] * emb[i];
        candNormSq += emb[i] * emb[i];
      }

      if (candNormSq <= 0) {
        continue;
      }

      const candNorm = Math.sqrt(candNormSq);
      let similarity = dotProduct / (queryNorm * candNorm);
      if (similarity > 1.0) similarity = 1.0;
      if (similarity < -1.0) similarity = -1.0;

      // Filter by minScore if provided
      if (minScore > 0 && similarity < minScore) {
        continue;
      }

      scoredCandidates.push({
        _id: cand._id as Types.ObjectId,
        documentId: cand.documentId as Types.ObjectId,
        chunkId: cand.chunkId as Types.ObjectId,
        chunkIndex: cand.chunkIndex,
        chunkGenerationId: cand.chunkGenerationId,
        embeddingGenerationId: cand.embeddingGenerationId,
        embeddingProfileId: cand.embeddingProfileId,
        score: similarity,
      });
    }

    // 5. Deterministic tie-breaking: score desc, documentId asc, chunkIndex asc, chunkId asc
    scoredCandidates.sort((a, b) => {
      if (b.score !== a.score) {
        return b.score - a.score;
      }
      const docCmp = a.documentId.toString().localeCompare(b.documentId.toString());
      if (docCmp !== 0) return docCmp;
      if (a.chunkIndex !== b.chunkIndex) {
        return a.chunkIndex - b.chunkIndex;
      }
      return a.chunkId.toString().localeCompare(b.chunkId.toString());
    });

    // 6. Slice to requested topK
    const topCandidates = scoredCandidates.slice(0, topK);
    if (topCandidates.length === 0) {
      return [];
    }

    // 7. Batch fetch chunk content and document metadata for top candidates
    const chunkIds = topCandidates.map((c) => c.chunkId);
    const docIds = Array.from(
      new Set(topCandidates.map((c) => c.documentId.toString()))
    ).map((id) => new Types.ObjectId(id));

    const [chunks, docs] = await Promise.all([
      (this.documentChunkModel.find({
        _id: { $in: chunkIds },
        userId: userObjectId,
      })
        .select(
          "content pageStart pageEnd pageNumber metadata chunkIndex generationId documentId"
        )
        .lean() as unknown as Promise<
        Array<{
          _id: Types.ObjectId;
          documentId: Types.ObjectId;
          generationId: string;
          chunkIndex: number;
          content: string;
          pageStart?: number;
          pageEnd?: number;
          pageNumber?: number;
          metadata?: Record<string, unknown>;
        }>
      >),
      (this.documentModel.find({
        _id: { $in: docIds },
        userId: userObjectId,
        isDeleted: false,
      })
        .select("displayName originalName isDeleted activeChunkGenerationId")
        .lean() as unknown as Promise<
        Array<{
          _id: Types.ObjectId;
          displayName?: string;
          originalName?: string;
          isDeleted: boolean;
          activeChunkGenerationId?: string;
        }>
      >),
    ]);

    const chunkMap = new Map(chunks.map((ch) => [ch._id.toString(), ch]));
    const docMap = new Map(docs.map((d) => [d._id.toString(), d]));

    const rawResults: RawVectorSearchResult[] = [];
    for (const cand of topCandidates) {
      const doc = docMap.get(cand.documentId.toString());
      // Exclude soft-deleted or generation-cutover documents
      if (
        !doc ||
        doc.isDeleted ||
        doc.activeChunkGenerationId !== cand.chunkGenerationId
      ) {
        continue;
      }

      const chunk = chunkMap.get(cand.chunkId.toString());
      // Exclude missing or lineage-mismatched chunks
      if (
        !chunk ||
        chunk.documentId.toString() !== cand.documentId.toString() ||
        chunk.generationId !== cand.chunkGenerationId
      ) {
        continue;
      }

      rawResults.push({
        _id: cand._id,
        documentId: cand.documentId,
        chunkId: cand.chunkId,
        chunkIndex: cand.chunkIndex,
        chunkGenerationId: cand.chunkGenerationId,
        embeddingGenerationId: cand.embeddingGenerationId,
        embeddingProfileId: cand.embeddingProfileId,
        score: cand.score,
        chunkDoc: {
          content: chunk.content,
          pageStart: chunk.pageStart,
          pageEnd: chunk.pageEnd,
          pageNumber: chunk.pageNumber,
          metadata: chunk.metadata as Record<string, unknown> | undefined,
        },
        doc: {
          displayName: doc.displayName,
          originalName: doc.originalName,
          isDeleted: doc.isDeleted,
        },
      });
    }

    return rawResults;
  }
}

export const localVectorSearchService = new LocalVectorSearchService();
