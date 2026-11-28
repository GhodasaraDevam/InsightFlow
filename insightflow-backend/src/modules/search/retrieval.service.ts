import mongoose, { Types } from "mongoose";
import { env } from "../../config/env.js";
import { DocumentModel } from "../documents/document.model.js";
import type { EmbeddingProfile } from "../embeddings/embedding.types.js";
import {
  type SemanticSearchParams,
  type SemanticSearchResponse,
  type SearchResultItem,
  type VectorSearchFilter,
  type LexicalSearchFilter,
  type RawVectorSearchResult,
  type RawLexicalSearchResult,
  type RetrievalMode,
  type RetrievalDiagnostics,
  type ResolvedGenerationsResult,
  SearchError,
} from "./search.types.js";
import {
  QueryEmbeddingService,
  queryEmbeddingService,
  type PreparedQuery,
} from "./query-embedding.service.js";
import {
  ActiveGenerationResolverService,
  activeGenerationResolverService,
} from "./active-generation-resolver.service.js";
import {
  AtlasVectorSearchService,
  atlasVectorSearchService,
} from "./vector-search.service.js";
import {
  LocalVectorSearchService,
  localVectorSearchService,
} from "./local-vector-search.service.js";
import {
  AtlasLexicalSearchService,
  atlasLexicalSearchService,
} from "./lexical-search.service.js";
import {
  LocalBM25SearchService,
  localBM25SearchService,
} from "./local-bm25-search.service.js";
import { reciprocalRankFusion } from "./rrf.util.js";
import { RerankingService, rerankingService } from "./reranking/reranking.service.js";

export interface RetrievalServiceOptions {
  retrievalEngine?: "atlas" | "local";
  queryEmbeddingService?: QueryEmbeddingService;
  generationResolver?: ActiveGenerationResolverService;
  vectorSearchService?: AtlasVectorSearchService;
  localVectorSearchService?: LocalVectorSearchService;
  lexicalSearchService?: AtlasLexicalSearchService;
  localBM25SearchService?: LocalBM25SearchService;
  rerankingService?: RerankingService;
  defaultTopK?: number;
  maxTopK?: number;
  vectorCandidateLimit?: number;
  localCandidateLimit?: number;
  lexicalCandidateLimit?: number;
  rerankerCandidateLimit?: number;
  rrfK?: number;
  bm25K1?: number;
  bm25B?: number;
}

interface VectorSearchExecutionParams {
  userObjectId: Types.ObjectId;
  params: SemanticSearchParams;
  topK: number;
  minScore: number;
  profile: EmbeddingProfile;
  prepared: PreparedQuery;
  resolved: ResolvedGenerationsResult;
}

interface HybridSearchExecutionParams {
  userObjectId: Types.ObjectId;
  params: SemanticSearchParams;
  topK: number;
  profile: EmbeddingProfile;
  prepared: PreparedQuery;
  resolved: ResolvedGenerationsResult;
}

export class RetrievalService {
  private readonly queryEmbedder: QueryEmbeddingService;
  private readonly generationResolver: ActiveGenerationResolverService;
  private readonly vectorSearcher: AtlasVectorSearchService;
  private readonly localVectorSearcher: LocalVectorSearchService;
  private readonly lexicalSearcher: AtlasLexicalSearchService;
  private readonly localBM25Searcher: LocalBM25SearchService;
  private readonly reranker: RerankingService;
  private readonly retrievalEngine: "atlas" | "local";
  private readonly defaultTopK: number;
  private readonly maxTopK: number;
  private readonly vectorCandidateLimit: number;
  private readonly localCandidateLimit: number;
  private readonly lexicalCandidateLimit: number;
  private readonly rerankerCandidateLimit: number;
  private readonly rrfK: number;
  private readonly bm25K1?: number;
  private readonly bm25B?: number;
  private lastDiagnostics?: RetrievalDiagnostics;

  constructor(options: RetrievalServiceOptions = {}) {
    this.retrievalEngine = options.retrievalEngine ?? env.RETRIEVAL_ENGINE;
    this.queryEmbedder = options.queryEmbeddingService ?? queryEmbeddingService;
    this.generationResolver =
      options.generationResolver ?? activeGenerationResolverService;
    this.vectorSearcher = options.vectorSearchService ?? atlasVectorSearchService;
    this.localVectorSearcher =
      options.localVectorSearchService ?? localVectorSearchService;
    this.lexicalSearcher = options.lexicalSearchService ?? atlasLexicalSearchService;
    this.localBM25Searcher =
      options.localBM25SearchService ?? localBM25SearchService;
    this.reranker = options.rerankingService ?? rerankingService;
    this.defaultTopK = options.defaultTopK ?? env.RETRIEVAL_DEFAULT_TOP_K ?? 5;
    this.maxTopK = options.maxTopK ?? env.RETRIEVAL_MAX_TOP_K ?? 50;
    this.vectorCandidateLimit =
      options.vectorCandidateLimit ?? env.RETRIEVAL_VECTOR_CANDIDATE_LIMIT ?? 50;
    this.localCandidateLimit =
      options.localCandidateLimit ?? env.RETRIEVAL_LOCAL_CANDIDATE_LIMIT ?? 500;
    this.lexicalCandidateLimit =
      options.lexicalCandidateLimit ?? env.RETRIEVAL_LEXICAL_CANDIDATE_LIMIT ?? 50;
    this.rerankerCandidateLimit =
      options.rerankerCandidateLimit ?? env.RERANKER_CANDIDATE_LIMIT ?? 20;
    this.rrfK = options.rrfK ?? env.RETRIEVAL_RRF_K ?? 60;
    this.bm25K1 = options.bm25K1 ?? env.RETRIEVAL_BM25_K1;
    this.bm25B = options.bm25B ?? env.RETRIEVAL_BM25_B;
  }

  public getLastDiagnostics(): RetrievalDiagnostics | undefined {
    return this.lastDiagnostics;
  }

  /**
   * Main entry point for semantic vector search and hybrid (vector + BM25) retrieval.
   */
  public async search(
    userId: string | Types.ObjectId,
    params: SemanticSearchParams
  ): Promise<SemanticSearchResponse> {
    let userObjectId: Types.ObjectId;
    try {
      userObjectId =
        typeof userId === "string" ? new Types.ObjectId(userId) : userId;
    } catch {
      throw new SearchError("Valid user authentication is required for retrieval", 401);
    }

    if (!userObjectId || !mongoose.isValidObjectId(userObjectId)) {
      throw new SearchError("Valid user authentication is required for retrieval", 401);
    }

    // 1. Validate and configure topK
    let topK = params.topK ?? this.defaultTopK;
    if (typeof topK !== "number" || !Number.isInteger(topK) || topK <= 0) {
      throw new SearchError("topK must be a positive integer", 400);
    }
    if (topK > this.maxTopK) {
      throw new SearchError(
        `topK exceeds maximum permitted limit of ${this.maxTopK}`,
        400
      );
    }

    // 2. Validate and configure minScore and reranking options
    const mode: RetrievalMode = params.mode ?? "vector";

    if (mode === "hybrid" && params.minScore !== undefined) {
      throw new SearchError(
        "minScore is a cosine similarity threshold [0.0, 1.0] applicable only to vector retrieval (mode='vector'). It cannot be applied to hybrid retrieval (mode='hybrid') which uses Reciprocal Rank Fusion (RRF) scoring.",
        400
      );
    }

    if (params.rerank === true && !env.RERANKER_ENABLED) {
      throw new SearchError(
        "Cross-encoder reranking is currently disabled by deployment configuration (RERANKER_ENABLED=false).",
        400
      );
    }

    if (this.retrievalEngine === "local" && params.rerank === true) {
      const provider = this.reranker.getProvider();
      if (provider.providerName !== "mock") {
        throw new SearchError(
          `Local retrieval pipeline does not support external reranker provider '${provider.providerName}'. Configure RERANKER_PROVIDER=mock for zero-cost local reranking.`,
          400
        );
      }
    }

    const minScore = params.minScore ?? 0.0;
    if (typeof minScore !== "number" || Number.isNaN(minScore) || minScore < 0 || minScore > 1) {
      throw new SearchError("minScore must be a number between 0.0 and 1.0", 400);
    }

    // 3. Resolve target embedding profile & canonical query preparation
    const profile = this.queryEmbedder.resolveProfile(params.profileId, this.retrievalEngine);
    const prepared = this.queryEmbedder.prepareQuery(params.query, profile.profileId, this.retrievalEngine);

    // 4. Resolve active generations for the user and target document(s)
    const resolved = await this.generationResolver.resolveActiveGenerations({
      userId: userObjectId,
      profile,
      documentIds: params.documentIds,
      retrievalEngine: this.retrievalEngine,
    });

    // If no active generations exist across the documents, safely return empty results
    if (resolved.activeEmbeddingGenerationIds.length === 0) {
      return {
        query: prepared.normalizedQuery,
        results: [],
        total: 0,
      };
    }

    if (mode === "hybrid") {
      return this.executeHybridSearch({
        userObjectId,
        params,
        topK,
        profile,
        prepared,
        resolved,
      });
    }

    return this.executeVectorSearchOnly({
      userObjectId,
      params,
      topK,
      minScore,
      profile,
      prepared,
      resolved,
    });
  }

  /**
   * Executes pure vector search retrieval pipeline (backward-compatible).
   */
  private async executeVectorSearchOnly(
    ctx: VectorSearchExecutionParams
  ): Promise<SemanticSearchResponse> {
    const startTime = Date.now();
    const { userObjectId, params, topK, minScore, profile, prepared, resolved } = ctx;

    // 1. Generate query embedding vector
    const queryEmbResult = await this.queryEmbedder.generateQueryEmbedding(
      prepared.normalizedQuery,
      profile.profileId,
      undefined,
      this.retrievalEngine
    );

    // 2. Build vector search filter
    const searchFilter: VectorSearchFilter = {
      userId: userObjectId,
      embeddingProfileId: profile.profileId,
    };

    if (resolved.activeEmbeddingGenerationIds.length === 1) {
      searchFilter.embeddingGenerationId = resolved.activeEmbeddingGenerationIds[0];
    } else {
      searchFilter.embeddingGenerationId = {
        $in: resolved.activeEmbeddingGenerationIds,
      };
    }

    if (params.documentIds && params.documentIds.length > 0) {
      if (resolved.documentIds.length === 1) {
        searchFilter.documentId = resolved.documentIds[0];
      } else {
        searchFilter.documentId = { $in: resolved.documentIds };
      }
    }

    // 3. Execute vector search aggregation in MongoDB Atlas or local cosine retrieval
    const shouldRerank = params.rerank ?? false;
    const vectorFetchLimit = shouldRerank
      ? Math.max(topK, this.rerankerCandidateLimit)
      : topK;

    let rawResults: RawVectorSearchResult[];
    if (this.retrievalEngine === "local") {
      rawResults = await this.localVectorSearcher.executeVectorSearch({
        queryVector: queryEmbResult.vector,
        topK: vectorFetchLimit,
        candidateLimit: this.localCandidateLimit,
        filter: searchFilter,
        minScore,
        expectedDimensions: profile.dimensions,
      });
    } else {
      rawResults = await this.vectorSearcher.executeVectorSearch({
        indexName: this.vectorSearcher.getIndexName(),
        queryVector: queryEmbResult.vector,
        topK: vectorFetchLimit,
        numCandidates: Math.max(vectorFetchLimit * 10, 50),
        filter: searchFilter,
        minScore,
      });
    }

    // 4. Map to clean, traceable, leak-free search result items
    const results: SearchResultItem[] = rawResults.map((item) =>
      this.mapVectorCandidate(item, resolved, true)
    );

    // 5. Guarantee deterministic tie-breaking: score desc, documentId asc, chunkIndex asc, chunkId asc
    results.sort((a, b) => {
      if (b.score !== a.score) {
        return b.score - a.score;
      }
      const docCmp = a.documentId.localeCompare(b.documentId);
      if (docCmp !== 0) return docCmp;
      if (a.chunkIndex !== b.chunkIndex) {
        return a.chunkIndex - b.chunkIndex;
      }
      return a.chunkId.localeCompare(b.chunkId);
    });

    let finalResults: SearchResultItem[];
    let rerankLatencyMs = 0;
    let rerankApplied = false;
    let rerankCandidateCount = 0;

    if (shouldRerank) {
      const rerankStart = Date.now();
      const reranked = await this.reranker.rerankSearchResults(
        prepared.normalizedQuery,
        results,
        {
          topK,
          model: params.rerankerModel,
        }
      );
      rerankLatencyMs = Date.now() - rerankStart;
      rerankApplied = reranked.rerankApplied;
      rerankCandidateCount = reranked.diagnostics.candidateCount;
      finalResults = reranked.results;
    } else {
      finalResults = results.slice(0, topK).map((item) => ({
        ...item,
        rankingMethod: "vector",
      }));
    }

    const totalLatencyMs = Date.now() - startTime;
    this.lastDiagnostics = {
      mode: "vector",
      vectorCandidateCount: rawResults.length,
      rerankCandidateCount: shouldRerank ? rerankCandidateCount : undefined,
      rerankApplied: shouldRerank ? rerankApplied : undefined,
      finalResultCount: finalResults.length,
      vectorLatencyMs: totalLatencyMs - rerankLatencyMs,
      rerankLatencyMs: shouldRerank ? rerankLatencyMs : undefined,
      totalLatencyMs,
    };

    return {
      query: prepared.normalizedQuery,
      results: finalResults,
      total: finalResults.length,
    };
  }

  /**
   * Executes hybrid retrieval combining semantic vector search, BM25 lexical search,
   * Reciprocal Rank Fusion (RRF), and post-fusion generation safety validation.
   */
  private async executeHybridSearch(
    ctx: HybridSearchExecutionParams
  ): Promise<SemanticSearchResponse> {
    const startTime = Date.now();
    const { userObjectId, params, topK, profile, prepared, resolved } = ctx;

    // 1. Build vector search filter
    const vectorFilter: VectorSearchFilter = {
      userId: userObjectId,
      embeddingProfileId: profile.profileId,
    };

    if (resolved.activeEmbeddingGenerationIds.length === 1) {
      vectorFilter.embeddingGenerationId = resolved.activeEmbeddingGenerationIds[0];
    } else {
      vectorFilter.embeddingGenerationId = {
        $in: resolved.activeEmbeddingGenerationIds,
      };
    }

    if (params.documentIds && params.documentIds.length > 0) {
      if (resolved.documentIds.length === 1) {
        vectorFilter.documentId = resolved.documentIds[0];
      } else {
        vectorFilter.documentId = { $in: resolved.documentIds };
      }
    }

    // 2. Build lexical search filter
    const activeChunkGenIds = Array.from(
      new Set(resolved.generations.map((g) => g.chunkGenerationId))
    );

    const lexicalFilter: LexicalSearchFilter = {
      userId: userObjectId,
    };

    if (activeChunkGenIds.length === 1) {
      lexicalFilter.generationId = activeChunkGenIds[0];
    } else if (activeChunkGenIds.length > 1) {
      lexicalFilter.generationId = { $in: activeChunkGenIds };
    }

    if (params.documentIds && params.documentIds.length > 0) {
      if (resolved.documentIds.length === 1) {
        lexicalFilter.documentId = resolved.documentIds[0];
      } else {
        lexicalFilter.documentId = { $in: resolved.documentIds };
      }
    }

    const shouldRerank = params.rerank ?? false;
    const effectiveCandidateLimit = shouldRerank
      ? Math.max(topK, this.rerankerCandidateLimit)
      : topK;

    const vectorCandidateLimit = Math.max(
      effectiveCandidateLimit,
      this.vectorCandidateLimit
    );
    const lexicalCandidateLimit = Math.max(
      effectiveCandidateLimit,
      this.lexicalCandidateLimit
    );

    // 3. Execute vector search and lexical search concurrently
    // If either channel fails, the error immediately propagates (no silent incomplete fallback)
    let vectorStartTime = Date.now();
    let vectorLatencyMs = 0;
    const vectorSearchPromise = (async (): Promise<RawVectorSearchResult[]> => {
      vectorStartTime = Date.now();
      const queryEmbResult = await this.queryEmbedder.generateQueryEmbedding(
        prepared.normalizedQuery,
        profile.profileId,
        undefined,
        this.retrievalEngine
      );
      let res: RawVectorSearchResult[];
      if (this.retrievalEngine === "local") {
        res = await this.localVectorSearcher.executeVectorSearch({
          queryVector: queryEmbResult.vector,
          topK: vectorCandidateLimit,
          candidateLimit: this.localCandidateLimit,
          filter: vectorFilter,
          minScore: 0.0,
          expectedDimensions: profile.dimensions,
        });
      } else {
        res = await this.vectorSearcher.executeVectorSearch({
          indexName: this.vectorSearcher.getIndexName(),
          queryVector: queryEmbResult.vector,
          topK: vectorCandidateLimit,
          numCandidates: Math.max(vectorCandidateLimit * 10, 50),
          filter: vectorFilter,
          minScore: 0.0,
        });
      }
      vectorLatencyMs = Date.now() - vectorStartTime;
      return res;
    })();

    let lexicalStartTime = Date.now();
    let lexicalLatencyMs = 0;
    const lexicalSearchPromise = (async (): Promise<RawLexicalSearchResult[]> => {
      lexicalStartTime = Date.now();
      let res: RawLexicalSearchResult[];
      if (this.retrievalEngine === "local") {
        res = await this.localBM25Searcher.executeLexicalSearch({
          query: prepared.normalizedQuery,
          limit: lexicalCandidateLimit,
          candidateLimit: this.localCandidateLimit,
          filter: lexicalFilter,
          k1: this.bm25K1,
          b: this.bm25B,
        });
      } else {
        res = await this.lexicalSearcher.executeLexicalSearch({
          indexName: this.lexicalSearcher.getIndexName(),
          query: prepared.normalizedQuery,
          limit: lexicalCandidateLimit,
          filter: lexicalFilter,
        });
      }
      lexicalLatencyMs = Date.now() - lexicalStartTime;
      return res;
    })();

    const [rawVectorResults, rawLexicalResults] = await Promise.all([
      vectorSearchPromise,
      lexicalSearchPromise,
    ]);

    // 4. Map raw vector results to candidate items
    const vectorCandidates: SearchResultItem[] = rawVectorResults.map((item) =>
      this.mapVectorCandidate(item, resolved, false)
    );

    // 5. Map raw lexical results to candidate items
    const lexicalCandidates: SearchResultItem[] = [];
    for (const item of rawLexicalResults) {
      const docIdStr = item.documentId.toString();
      const activeGen = resolved.generations.find(
        (g) => g.documentId.toString() === docIdStr
      );
      if (!activeGen) {
        // Document has no verified active generation for this profile
        continue;
      }

      const documentName =
        item.doc?.displayName ||
        item.doc?.originalName ||
        resolved.documentMap.get(docIdStr)?.name ||
        "Document";

      const pageStart = item.pageStart ?? item.pageNumber;
      const pageEnd = item.pageEnd ?? item.pageNumber;

      const section =
        typeof item.metadata?.section === "string" &&
        item.metadata.section.trim().length > 0
          ? item.metadata.section.trim()
          : undefined;

      const heading =
        typeof item.metadata?.heading === "string" &&
        item.metadata.heading.trim().length > 0
          ? item.metadata.heading.trim()
          : undefined;

      const mapped: SearchResultItem = {
        chunkId: item._id.toString(),
        documentId: docIdStr,
        documentName,
        chunkIndex: item.chunkIndex,
        text: item.content ?? "",
        score: item.score,
        chunkGenerationId: item.generationId,
        embeddingGenerationId: activeGen.embeddingGenerationId,
        embeddingProfileId: profile.profileId,
      };

      if (pageStart !== undefined) mapped.pageStart = pageStart;
      if (pageEnd !== undefined) mapped.pageEnd = pageEnd;
      if (section !== undefined) mapped.section = section;
      if (heading !== undefined) mapped.heading = heading;

      lexicalCandidates.push(mapped);
    }

    // 6. Reciprocal Rank Fusion (pure utility)
    const vectorScoreMap = new Map(vectorCandidates.map((c) => [c.chunkId, c.score]));
    const lexicalScoreMap = new Map(lexicalCandidates.map((c) => [c.chunkId, c.score]));

    const fusedResults = reciprocalRankFusion<SearchResultItem>(
      vectorCandidates,
      lexicalCandidates,
      {
        k: this.rrfK,
      }
    );

    // 7. Authoritative Candidate Validation & Race-Condition Safety (Section 7)
    // Verify each fused candidate still matches active generations and document state
    const candidateDocIds = Array.from(
      new Set(fusedResults.map((f) => f.item.documentId))
    );

    let liveDocMap = new Map<string, { isDeleted: boolean; activeChunkGenerationId?: string }>();
    if (candidateDocIds.length > 0) {
      const liveDocs = await DocumentModel.find({
        _id: { $in: candidateDocIds.map((id) => new Types.ObjectId(id)) },
        userId: userObjectId,
        isDeleted: false,
      }).select("_id isDeleted activeChunkGenerationId");

      liveDocMap = new Map(
        liveDocs.map((d) => [
          d._id.toString(),
          {
            isDeleted: d.isDeleted,
            activeChunkGenerationId: d.activeChunkGenerationId,
          },
        ])
      );
    }

    const validatedResults: SearchResultItem[] = [];
    for (const fused of fusedResults) {
      const item = fused.item;
      const docIdStr = item.documentId;

      // Ensure document exists in resolved manifest
      const activeGen = resolved.generations.find(
        (g) => g.documentId.toString() === docIdStr
      );
      if (!activeGen) {
        continue;
      }

      // Check generation match against resolved manifest
      if (item.chunkGenerationId !== activeGen.chunkGenerationId) {
        continue;
      }
      if (item.embeddingGenerationId !== activeGen.embeddingGenerationId) {
        continue;
      }

      // Live cutover safety check: verify Document record hasn't soft-deleted or cut over to a new generation
      const liveDoc = liveDocMap.get(docIdStr);
      if (!liveDoc || liveDoc.isDeleted || liveDoc.activeChunkGenerationId !== item.chunkGenerationId) {
        continue;
      }

      // Assign the final fused RRF score (rounded to 6 decimal places) and preserve original channel scores/ranks
      const finalScore = Math.round(fused.score * 1_000_000) / 1_000_000;
      const vScore = vectorScoreMap.get(item.chunkId);
      const lScore = lexicalScoreMap.get(item.chunkId);
      const vRank = fused.ranks.vectorRank;
      const lRank = fused.ranks.lexicalRank;

      validatedResults.push({
        ...item,
        score: finalScore,
        ...(vScore !== undefined ? { vectorScore: vScore } : {}),
        ...(lScore !== undefined ? { lexicalScore: lScore } : {}),
        ...(vRank !== undefined ? { vectorRank: vRank } : {}),
        ...(lRank !== undefined ? { lexicalRank: lRank } : {}),
      });

      if (validatedResults.length >= effectiveCandidateLimit) {
        break;
      }
    }

    let finalResults: SearchResultItem[];
    let rerankLatencyMs = 0;
    let rerankApplied = false;
    let rerankCandidateCount = 0;

    if (shouldRerank) {
      const rerankStart = Date.now();
      const reranked = await this.reranker.rerankSearchResults(
        prepared.normalizedQuery,
        validatedResults,
        {
          topK,
          model: params.rerankerModel,
        }
      );
      rerankLatencyMs = Date.now() - rerankStart;
      rerankApplied = reranked.rerankApplied;
      rerankCandidateCount = reranked.diagnostics.candidateCount;
      finalResults = reranked.results;
    } else {
      finalResults = validatedResults.slice(0, topK).map((item) => ({
        ...item,
        rankingMethod: "rrf",
      }));
    }

    const totalLatencyMs = Date.now() - startTime;
    this.lastDiagnostics = {
      mode: "hybrid",
      vectorCandidateCount: rawVectorResults.length,
      lexicalCandidateCount: rawLexicalResults.length,
      deduplicatedCandidateCount: fusedResults.length,
      rerankCandidateCount: shouldRerank ? rerankCandidateCount : undefined,
      rerankApplied: shouldRerank ? rerankApplied : undefined,
      finalResultCount: finalResults.length,
      vectorLatencyMs,
      lexicalLatencyMs,
      rerankLatencyMs: shouldRerank ? rerankLatencyMs : undefined,
      totalLatencyMs,
    };

    return {
      query: prepared.normalizedQuery,
      results: finalResults,
      total: finalResults.length,
    };
  }

  /**
   * Maps a raw vector search result to a clean, traceable SearchResultItem.
   */
  private mapVectorCandidate(
    item: RawVectorSearchResult,
    resolved: ResolvedGenerationsResult,
    roundScore = false
  ): SearchResultItem {
    const docIdStr = item.documentId.toString();
    const documentName =
      item.doc?.displayName ||
      item.doc?.originalName ||
      resolved.documentMap.get(docIdStr)?.name ||
      "Document";

    const chunkDoc = item.chunkDoc;
    const pageStart = chunkDoc?.pageStart ?? chunkDoc?.pageNumber;
    const pageEnd = chunkDoc?.pageEnd ?? chunkDoc?.pageNumber;

    const section =
      typeof chunkDoc?.metadata?.section === "string" &&
      chunkDoc.metadata.section.trim().length > 0
        ? chunkDoc.metadata.section.trim()
        : undefined;

    const heading =
      typeof chunkDoc?.metadata?.heading === "string" &&
      chunkDoc.metadata.heading.trim().length > 0
        ? chunkDoc.metadata.heading.trim()
        : undefined;

    const score = roundScore
      ? Math.round(item.score * 10000) / 10000
      : item.score;

    const mapped: SearchResultItem = {
      chunkId: item.chunkId.toString(),
      documentId: docIdStr,
      documentName,
      chunkIndex: item.chunkIndex,
      text: chunkDoc?.content ?? "",
      score,
      chunkGenerationId: item.chunkGenerationId,
      embeddingGenerationId: item.embeddingGenerationId,
      embeddingProfileId: item.embeddingProfileId,
    };

    if (pageStart !== undefined) mapped.pageStart = pageStart;
    if (pageEnd !== undefined) mapped.pageEnd = pageEnd;
    if (section !== undefined) mapped.section = section;
    if (heading !== undefined) mapped.heading = heading;

    return mapped;
  }
}

export const retrievalService = new RetrievalService();
