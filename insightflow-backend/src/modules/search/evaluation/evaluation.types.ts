/**
 * Retrieval Evaluation Types
 * Defines data structures for the versioned evaluation dataset, metrics,
 * and benchmark runner results.
 */

export type EvaluationScenario =
  | "exact_terminology"
  | "semantic_paraphrased"
  | "technical_terminology"
  | "contextual_understanding"
  | "multiple_relevant_chunks"
  | "lexical_helps"
  | "vector_helps"
  | "no_relevant_chunks";

export interface EvaluationGroundTruthItem {
  chunkId: string;
  documentId: string;
  /**
   * Graded relevance score:
   * 0 = Irrelevant
   * 1 = Partially relevant / contextual
   * 2 = Highly relevant / primary answer
   * 3 = Perfect match
   */
  grade: number;
  rationale?: string;
}

export interface EvaluationQuery {
  queryId: string;
  query: string;
  scenario: EvaluationScenario;
  description: string;
  groundTruth: EvaluationGroundTruthItem[];
  notes?: string;
}

export interface EvaluationChunk {
  chunkId: string;
  documentId: string;
  documentName: string;
  chunkIndex: number;
  text: string;
  section?: string;
  heading?: string;
  keywords?: string[];
}

export interface EvaluationDataset {
  version: string;
  description: string;
  isSynthetic: true;
  documents: Array<{
    documentId: string;
    documentName: string;
    description: string;
  }>;
  chunks: EvaluationChunk[];
  queries: EvaluationQuery[];
}

export interface QueryEvaluationResult {
  queryId: string;
  query: string;
  scenario: EvaluationScenario;
  relevantCount: number;
  retrievedCandidateCount: number;
  finalResultCount: number;
  /**
   * Proportion of known relevant items that were retrieved in the candidate pool
   * before final topK or reranking.
   * Null when query has 0 known relevant items (undefined candidate recall).
   */
  candidateRecall: number | null;
  hasMissingRelevantCandidates: boolean;
  /**
   * Recall at K. Null when query has 0 known relevant items.
   */
  recallAtK: Record<number, number | null>;
  precisionAtK: Record<number, number>;
  reciprocalRank: number;
  /**
   * nDCG at K. Null when IDCG is 0.0 (no relevant items exist).
   */
  ndcgAtK: Record<number, number | null>;
  retrievedChunkIds: string[];
}

export interface AggregatedEvaluationMetrics {
  totalQueries: number;
  /**
   * Queries having at least 1 known relevant document (|R| > 0).
   * Serves as the macro denominator for meanRecallAtK, meanCandidateRecall, and meanNdcgAtK.
   */
  evaluableQueriesCount: number;
  /**
   * Queries having zero known relevant documents (|R| = 0).
   * Excluded from macro Recall and nDCG to prevent artificial metric inflation.
   */
  zeroRelevantQueriesCount: number;
  /**
   * Backward-compatible alias for evaluableQueriesCount.
   */
  queriesWithRelevantDocuments: number;
  /**
   * Backward-compatible alias for zeroRelevantQueriesCount.
   */
  queriesWithZeroRelevantDocuments: number;
  meanCandidateRecall: number;
  missingRelevantCandidateQueriesCount: number;
  meanRecallAtK: Record<number, number>;
  meanPrecisionAtK: Record<number, number>;
  meanReciprocalRank: number;
  meanNdcgAtK: Record<number, number>;
  scenarioBreakdown: Record<
    EvaluationScenario,
    {
      queryCount: number;
      evaluableQueryCount: number;
      mrr: number;
      ndcgAt5: number;
      candidateRecall: number;
    }
  >;
}

export type EvaluationRetrievalMode =
  | "vector"
  | "hybrid"
  | "vector_rerank"
  | "hybrid_rerank";

export interface BenchmarkRunResult {
  configuration: EvaluationRetrievalMode;
  description: string;
  datasetVersion: string;
  timestamp: string;
  rerankerProvider?: string;
  rerankerModel?: string;
  candidateLimit: number;
  topK: number;
  metrics: AggregatedEvaluationMetrics;
  queryResults: QueryEvaluationResult[];
}

export interface ComparativeEvaluationReport {
  timestamp: string;
  datasetVersion: string;
  kValues: number[];
  configurations: Record<EvaluationRetrievalMode, BenchmarkRunResult>;
  summary: {
    vectorMRR: number;
    hybridMRR: number;
    vectorRerankMRR: number;
    hybridRerankMRR: number;
    vectorNDCG5: number;
    hybridNDCG5: number;
    vectorRerankNDCG5: number;
    hybridRerankNDCG5: number;
  };
}
