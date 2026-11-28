import mongoose, { Types } from "mongoose";
import { env } from "../../config/env.js";
import { DocumentChunk } from "../document-chunks/document-chunk.model.js";
import { DocumentModel } from "../documents/document.model.js";
import {
  type LocalBM25SearchOptions,
  type RawLexicalSearchResult,
  SearchError,
  LocalBM25SearchError,
} from "./search.types.js";
import {
  DEFAULT_BM25_K1,
  DEFAULT_BM25_B,
  tokenize,
  computeBM25IDF,
  scoreDocumentBM25,
} from "./bm25.util.js";

export type { LocalBM25SearchOptions };

export interface LocalBM25SearchDependencies {
  documentChunkModel?: typeof DocumentChunk;
  documentModel?: typeof DocumentModel;
}

export class LocalBM25SearchService {
  private readonly defaultCandidateLimit: number;
  private readonly defaultK1: number;
  private readonly defaultB: number;
  private readonly documentChunkModel: typeof DocumentChunk;
  private readonly documentModel: typeof DocumentModel;

  constructor(
    options: {
      candidateLimit?: number;
      k1?: number;
      b?: number;
    } = {},
    deps: LocalBM25SearchDependencies = {}
  ) {
    this.defaultCandidateLimit =
      options.candidateLimit ?? env.RETRIEVAL_LOCAL_CANDIDATE_LIMIT ?? 500;
    this.defaultK1 = options.k1 ?? env.RETRIEVAL_BM25_K1 ?? DEFAULT_BM25_K1;
    this.defaultB = options.b ?? env.RETRIEVAL_BM25_B ?? DEFAULT_BM25_B;
    this.documentChunkModel =
      deps.documentChunkModel ?? DocumentChunk;
    this.documentModel =
      deps.documentModel ?? DocumentModel;
  }

  public getCandidateLimit(): number {
    return this.defaultCandidateLimit;
  }

  public getK1(): number {
    return this.defaultK1;
  }

  public getB(): number {
    return this.defaultB;
  }

  /**
   * Executes genuine local lexical BM25 retrieval using bounded MongoDB chunk queries and in-memory BM25 scoring.
   * Enforces strict tenant isolation, active generation filtering, candidate bounding, and
   * deterministic tie-breaking without invoking Atlas $search.
   */
  public async executeLexicalSearch(
    options: LocalBM25SearchOptions
  ): Promise<RawLexicalSearchResult[]> {
    const {
      query,
      limit,
      filter,
      candidateLimit,
      k1 = this.defaultK1,
      b = this.defaultB,
      removeStopWords = true,
    } = options;

    // 1. Strict tenant and filter validation
    if (!filter || !filter.userId || !mongoose.isValidObjectId(filter.userId)) {
      throw new SearchError(
        "LocalBM25Search: filter.userId is required and must be a valid ObjectId",
        400
      );
    }

    if (!query || typeof query !== "string" || query.trim().length === 0) {
      throw new SearchError("Search query is required and cannot be empty", 400);
    }

    if (query.length > env.RETRIEVAL_MAX_QUERY_CHARS) {
      throw new SearchError(
        `Search query cannot exceed ${env.RETRIEVAL_MAX_QUERY_CHARS} characters`,
        400
      );
    }

    if (typeof limit !== "number" || !Number.isInteger(limit) || limit <= 0) {
      throw new SearchError("limit must be a positive integer", 400);
    }

    // 2. Tokenize query and enforce maximum query token count
    const queryTokens = tokenize(query, { removeStopWords });
    if (queryTokens.length === 0) {
      return [];
    }
    // Bound query token count to 100 terms
    const boundedQueryTokens = queryTokens.slice(0, 100);

    const effectiveCandidateLimit =
      candidateLimit ?? this.defaultCandidateLimit;

    // 3. Build bounded MongoDB candidate filter
    const userObjectId =
      typeof filter.userId === "string"
        ? new Types.ObjectId(filter.userId)
        : filter.userId;

    const mongoFilter: Record<string, unknown> = {
      userId: userObjectId,
    };

    if (filter.generationId !== undefined) {
      mongoFilter.generationId = filter.generationId;
    }

    if (filter.documentId !== undefined) {
      mongoFilter.documentId = filter.documentId;
    }

    // 4. Bounded MongoDB candidate retrieval (lean, strictly limited, deterministic index sort)
    let candidateChunks: Array<{
      _id: Types.ObjectId;
      documentId: Types.ObjectId;
      generationId: string;
      chunkIndex: number;
      content: string;
      pageStart?: number;
      pageEnd?: number;
      pageNumber?: number;
      metadata?: Record<string, unknown>;
    }>;

    try {
      candidateChunks = (await this.documentChunkModel
        .find(mongoFilter)
        .select(
          "_id documentId generationId chunkIndex content pageStart pageEnd pageNumber metadata"
        )
        .sort({ documentId: 1, chunkIndex: 1 })
        .limit(effectiveCandidateLimit)
        .lean()) as unknown as Array<{
          _id: Types.ObjectId;
          documentId: Types.ObjectId;
          generationId: string;
          chunkIndex: number;
          content: string;
          pageStart?: number;
          pageEnd?: number;
          pageNumber?: number;
          metadata?: Record<string, unknown>;
        }>;
    } catch (err: unknown) {
      const errMsg = (err as Error)?.message ?? "Database query failed";
      throw new LocalBM25SearchError(`Local BM25 candidate retrieval failed: ${errMsg}`);
    }

    if (candidateChunks.length === 0) {
      return [];
    }

    // 5. Authoritative active document lookup: verify active status, activeChunkGenerationId, and exclude soft-deleted docs
    const docIds = Array.from(
      new Set(candidateChunks.map((c) => c.documentId.toString()))
    ).map((id) => new Types.ObjectId(id));

    let liveDocs: Array<{
      _id: Types.ObjectId;
      displayName?: string;
      originalName?: string;
      isDeleted: boolean;
      activeChunkGenerationId?: string;
    }>;

    try {
      liveDocs = (await this.documentModel
        .find({
          _id: { $in: docIds },
          userId: userObjectId,
          isDeleted: false,
        })
        .select("displayName originalName isDeleted activeChunkGenerationId")
        .lean()) as unknown as Array<{
          _id: Types.ObjectId;
          displayName?: string;
          originalName?: string;
          isDeleted: boolean;
          activeChunkGenerationId?: string;
        }>;
    } catch (err: unknown) {
      const errMsg = (err as Error)?.message ?? "Database document verification failed";
      throw new LocalBM25SearchError(`Local BM25 document verification failed: ${errMsg}`);
    }

    const liveDocMap = new Map(liveDocs.map((d) => [d._id.toString(), d]));

    // 6. Filter candidate chunks to form the strictly isolated eligible corpus
    const eligibleChunks: Array<{
      chunk: (typeof candidateChunks)[number];
      doc: (typeof liveDocs)[number];
      tokens: string[];
    }> = [];

    for (const chunk of candidateChunks) {
      const doc = liveDocMap.get(chunk.documentId.toString());
      // Exclude soft-deleted documents or generation-cutover chunks
      if (
        !doc ||
        doc.isDeleted ||
        doc.activeChunkGenerationId !== chunk.generationId
      ) {
        continue;
      }

      const tokens = tokenize(chunk.content ?? "", { removeStopWords });
      eligibleChunks.push({
        chunk,
        doc,
        tokens,
      });
    }

    if (eligibleChunks.length === 0) {
      return [];
    }

    // 7. Compute Corpus Statistics strictly from the eligible candidate corpus
    const totalDocs = eligibleChunks.length;
    let totalDocLen = 0;
    for (const item of eligibleChunks) {
      totalDocLen += item.tokens.length;
    }
    const avgDocLen = totalDocs > 0 ? totalDocLen / totalDocs : 0;

    // Calculate Document Frequency (DF) and IDF for each unique query token across eligibleChunks
    const uniqueQueryTokens = Array.from(new Set(boundedQueryTokens));
    const idfMap = new Map<string, number>();

    for (const q of uniqueQueryTokens) {
      let df = 0;
      for (const item of eligibleChunks) {
        if (item.tokens.includes(q)) {
          df++;
        }
      }
      idfMap.set(q, computeBM25IDF(df, totalDocs));
    }

    // 8. Compute BM25 scores for all eligible chunks
    const scoredResults: RawLexicalSearchResult[] = [];

    for (const item of eligibleChunks) {
      const score = scoreDocumentBM25(
        boundedQueryTokens,
        item.tokens,
        idfMap,
        avgDocLen,
        k1,
        b
      );

      // Exclude chunks with zero BM25 score (no matching query terms)
      if (score <= 0) {
        continue;
      }

      scoredResults.push({
        _id: item.chunk._id,
        documentId: item.chunk.documentId,
        generationId: item.chunk.generationId,
        chunkIndex: item.chunk.chunkIndex,
        content: item.chunk.content,
        score,
        pageStart: item.chunk.pageStart,
        pageEnd: item.chunk.pageEnd,
        pageNumber: item.chunk.pageNumber,
        metadata: item.chunk.metadata,
        doc: {
          displayName: item.doc.displayName,
          originalName: item.doc.originalName,
          isDeleted: item.doc.isDeleted,
        },
      });
    }

    // 9. Deterministic tie-breaking: score desc, documentId asc, chunkIndex asc, _id asc
    scoredResults.sort((a, b) => {
      if (b.score !== a.score) {
        return b.score - a.score;
      }
      const docCmp = a.documentId.toString().localeCompare(b.documentId.toString());
      if (docCmp !== 0) return docCmp;
      if (a.chunkIndex !== b.chunkIndex) {
        return a.chunkIndex - b.chunkIndex;
      }
      return a._id.toString().localeCompare(b._id.toString());
    });

    // 10. Slice to requested limit
    return scoredResults.slice(0, limit);
  }
}

export const localBM25SearchService = new LocalBM25SearchService();
