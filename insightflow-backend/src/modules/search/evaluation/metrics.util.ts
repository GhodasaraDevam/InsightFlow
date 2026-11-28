/**
 * Pure Information Retrieval Evaluation Metrics
 *
 * Implements deterministic, independently testable metrics:
 * - Recall@K
 * - Precision@K
 * - Mean Reciprocal Rank (MRR)
 * - Normalized Discounted Cumulative Gain (nDCG@K)
 *
 * Free of database or external model dependencies.
 */

import type {
  EvaluationGroundTruthItem,
  EvaluationQuery,
  QueryEvaluationResult,
  AggregatedEvaluationMetrics,
  EvaluationScenario,
} from "./evaluation.types.js";

/**
 * Builds a lookup map of chunkId -> relevance grade.
 */
export function buildRelevanceMap(
  groundTruth: EvaluationGroundTruthItem[]
): Map<string, number> {
  const map = new Map<string, number>();
  for (const item of groundTruth) {
    if (typeof item.grade === "number" && Number.isFinite(item.grade) && item.grade > 0) {
      map.set(item.chunkId, item.grade);
    }
  }
  return map;
}

/**
 * Computes Recall@K:
 * Proportion of relevant ground-truth items retrieved in the top K results.
 *
 * Special cases:
 * - If ground truth contains 0 relevant items: returns null (mathematically undefined, 0/0).
 * - If topK is 0 or negative: returns 0.0.
 */
export function computeRecallAtK(
  retrievedIds: string[],
  relevanceMap: Map<string, number>,
  k: number
): number | null {
  if (k <= 0) return 0.0;
  const relevantTotal = relevanceMap.size;
  if (relevantTotal === 0) {
    // When there are no relevant documents, recall is mathematically undefined (0/0)
    return null;
  }

  const topKIds = retrievedIds.slice(0, k);
  const seenRelevant = new Set<string>();
  for (const id of topKIds) {
    if ((relevanceMap.get(id) ?? 0) > 0) {
      seenRelevant.add(id);
    }
  }

  const recall = seenRelevant.size / relevantTotal;
  return Number.isFinite(recall) ? Math.min(1.0, Math.max(0.0, recall)) : 0.0;
}

/**
 * Computes Precision@K:
 * Proportion of the top K retrieved items that are relevant.
 *
 * Special cases:
 * - If k <= 0: returns 0.0.
 * - Always divides by k (the requested retrieval budget), not retrieved length.
 * - Deduplicates relevant identifiers so duplicates do not inflate precision.
 */
export function computePrecisionAtK(
  retrievedIds: string[],
  relevanceMap: Map<string, number>,
  k: number
): number {
  if (k <= 0) return 0.0;

  const topKIds = retrievedIds.slice(0, k);
  const seenRelevant = new Set<string>();
  for (const id of topKIds) {
    if ((relevanceMap.get(id) ?? 0) > 0) {
      seenRelevant.add(id);
    }
  }

  const precision = seenRelevant.size / k;
  return Number.isFinite(precision) ? Math.min(1.0, Math.max(0.0, precision)) : 0.0;
}

/**
 * Computes Reciprocal Rank (RR):
 * Reciprocal of the 1-based rank position of the first relevant result.
 * If no relevant result is found, returns 0.0.
 */
export function computeReciprocalRank(
  retrievedIds: string[],
  relevanceMap: Map<string, number>,
  k?: number
): number {
  const searchList = k !== undefined && k > 0 ? retrievedIds.slice(0, k) : retrievedIds;
  if (relevanceMap.size === 0) return 0.0;

  for (let i = 0; i < searchList.length; i++) {
    const grade = relevanceMap.get(searchList[i]) ?? 0;
    if (grade > 0) {
      return 1 / (i + 1);
    }
  }
  return 0.0;
}

/**
 * Computes Discounted Cumulative Gain (DCG@K) using standard graded relevance:
 * DCG@K = sum_{i=1}^K (2^{rel_i} - 1) / log2(i + 1)
 */
export function computeDCGAtK(
  retrievedIds: string[],
  relevanceMap: Map<string, number>,
  k: number
): number {
  if (k <= 0) return 0.0;

  const topKIds = retrievedIds.slice(0, k);
  let dcg = 0.0;

  for (let i = 0; i < topKIds.length; i++) {
    const grade = relevanceMap.get(topKIds[i]) ?? 0;
    if (grade > 0) {
      const gain = Math.pow(2, grade) - 1;
      const discount = Math.log2(i + 2); // rank = i + 1, so log2(rank + 1) = log2(i + 2)
      dcg += gain / discount;
    }
  }

  return dcg;
}

/**
 * Computes Ideal DCG (IDCG@K):
 * The maximum possible DCG@K achieved by ranking all relevant items in descending order of grade.
 */
export function computeIDCGAtK(
  relevanceMap: Map<string, number>,
  k: number
): number {
  if (k <= 0) return 0.0;

  const grades = Array.from(relevanceMap.values())
    .filter((g) => g > 0)
    .sort((a, b) => b - a);

  if (grades.length === 0) return 0.0;

  const topGrades = grades.slice(0, k);
  let idcg = 0.0;

  for (let i = 0; i < topGrades.length; i++) {
    const gain = Math.pow(2, topGrades[i]) - 1;
    const discount = Math.log2(i + 2);
    idcg += gain / discount;
  }

  return idcg;
}

/**
 * Computes Normalized Discounted Cumulative Gain (nDCG@K):
 * nDCG@K = DCG@K / IDCG@K
 *
 * If IDCG is 0.0 (no relevant items exist), returns null (undefined).
 */
export function computeNDCGAtK(
  retrievedIds: string[],
  relevanceMap: Map<string, number>,
  k: number
): number | null {
  const idcg = computeIDCGAtK(relevanceMap, k);
  if (idcg === 0.0) return null;

  const dcg = computeDCGAtK(retrievedIds, relevanceMap, k);
  const ndcg = dcg / idcg;

  return Number.isFinite(ndcg) ? Math.min(1.0, Math.max(0.0, ndcg)) : 0.0;
}

/**
 * Evaluates a single query against a list of retrieved candidates.
 */
export function evaluateQueryRetrieval(params: {
  query: EvaluationQuery;
  retrievedCandidateIds: string[];
  kValues: number[];
}): QueryEvaluationResult {
  const { query, retrievedCandidateIds, kValues } = params;
  const relevanceMap = buildRelevanceMap(query.groundTruth);
  const relevantTotal = relevanceMap.size;

  // Candidate recall: proportion of relevant items present anywhere in the retrieved candidate list
  let candidatesFound = 0;
  for (const id of retrievedCandidateIds) {
    if ((relevanceMap.get(id) ?? 0) > 0) {
      candidatesFound++;
    }
  }

  const candidateRecall =
    relevantTotal === 0
      ? null
      : Math.min(1.0, candidatesFound / relevantTotal);

  const hasMissingRelevantCandidates =
    relevantTotal > 0 && candidatesFound < relevantTotal;

  const recallAtK: Record<number, number | null> = {};
  const precisionAtK: Record<number, number> = {};
  const ndcgAtK: Record<number, number | null> = {};

  for (const k of kValues) {
    recallAtK[k] = computeRecallAtK(retrievedCandidateIds, relevanceMap, k);
    precisionAtK[k] = computePrecisionAtK(retrievedCandidateIds, relevanceMap, k);
    ndcgAtK[k] = computeNDCGAtK(retrievedCandidateIds, relevanceMap, k);
  }

  const reciprocalRank = computeReciprocalRank(retrievedCandidateIds, relevanceMap);

  return {
    queryId: query.queryId,
    query: query.query,
    scenario: query.scenario,
    relevantCount: relevantTotal,
    retrievedCandidateCount: retrievedCandidateIds.length,
    finalResultCount: retrievedCandidateIds.length,
    candidateRecall,
    hasMissingRelevantCandidates,
    recallAtK,
    precisionAtK,
    reciprocalRank,
    ndcgAtK,
    retrievedChunkIds: retrievedCandidateIds,
  };
}

/**
 * Aggregates query-level evaluation metrics into dataset-level summary metrics.
 *
 * MACRO AGGREGATION INTEGRITY POLICY:
 * Queries with zero known relevant documents (|R| = 0) have undefined recall and nDCG.
 * To prevent artificial metric inflation, zero-relevant queries are excluded from
 * meanRecallAtK, meanCandidateRecall, and meanNdcgAtK denominators.
 * The evaluable query count (|R| > 0) is explicitly recorded and used as the denominator.
 */
export function aggregateMetrics(
  queryResults: QueryEvaluationResult[],
  kValues: number[]
): AggregatedEvaluationMetrics {
  const totalQueries = queryResults.length;
  if (totalQueries === 0) {
    const emptyK: Record<number, number> = {};
    for (const k of kValues) {
      emptyK[k] = 0.0;
    }
    return {
      totalQueries: 0,
      evaluableQueriesCount: 0,
      zeroRelevantQueriesCount: 0,
      queriesWithRelevantDocuments: 0,
      queriesWithZeroRelevantDocuments: 0,
      meanCandidateRecall: 0,
      missingRelevantCandidateQueriesCount: 0,
      meanRecallAtK: emptyK,
      meanPrecisionAtK: emptyK,
      meanReciprocalRank: 0,
      meanNdcgAtK: emptyK,
      scenarioBreakdown: {} as any,
    };
  }

  let evaluableCount = 0;
  let zeroRelevantCount = 0;
  let missingRelevantCount = 0;
  let sumCandidateRecall = 0;
  let sumMRR = 0;

  const sumRecallAtK: Record<number, number> = {};
  const sumPrecisionAtK: Record<number, number> = {};
  const sumNdcgAtK: Record<number, number> = {};

  for (const k of kValues) {
    sumRecallAtK[k] = 0;
    sumPrecisionAtK[k] = 0;
    sumNdcgAtK[k] = 0;
  }

  // Group by scenario
  const scenarioGroups: Record<
    string,
    {
      count: number;
      evaluableCount: number;
      sumMRR: number;
      sumNDCG5: number;
      sumCandidateRecall: number;
    }
  > = {};

  for (const qr of queryResults) {
    const isEvaluable = qr.relevantCount > 0;

    if (isEvaluable) {
      evaluableCount++;
      if (typeof qr.candidateRecall === "number") {
        sumCandidateRecall += qr.candidateRecall;
      }
      sumMRR += qr.reciprocalRank;

      for (const k of kValues) {
        if (typeof qr.recallAtK[k] === "number") {
          sumRecallAtK[k] += qr.recallAtK[k]!;
        }
        sumPrecisionAtK[k] += qr.precisionAtK[k] ?? 0;
        if (typeof qr.ndcgAtK[k] === "number") {
          sumNdcgAtK[k] += qr.ndcgAtK[k]!;
        }
      }
    } else {
      zeroRelevantCount++;
    }

    if (qr.hasMissingRelevantCandidates) {
      missingRelevantCount++;
    }

    if (!scenarioGroups[qr.scenario]) {
      scenarioGroups[qr.scenario] = {
        count: 0,
        evaluableCount: 0,
        sumMRR: 0,
        sumNDCG5: 0,
        sumCandidateRecall: 0,
      };
    }
    const group = scenarioGroups[qr.scenario];
    group.count++;
    if (isEvaluable) {
      group.evaluableCount++;
      group.sumMRR += qr.reciprocalRank;
      if (typeof qr.ndcgAtK[5] === "number") {
        group.sumNDCG5 += qr.ndcgAtK[5]!;
      }
      if (typeof qr.candidateRecall === "number") {
        group.sumCandidateRecall += qr.candidateRecall;
      }
    }
  }

  const denominator = evaluableCount > 0 ? evaluableCount : 1;

  const meanRecallAtK: Record<number, number> = {};
  const meanPrecisionAtK: Record<number, number> = {};
  const meanNdcgAtK: Record<number, number> = {};

  for (const k of kValues) {
    meanRecallAtK[k] =
      evaluableCount > 0
        ? Math.round((sumRecallAtK[k] / denominator) * 10000) / 10000
        : 0.0;
    meanPrecisionAtK[k] =
      evaluableCount > 0
        ? Math.round((sumPrecisionAtK[k] / denominator) * 10000) / 10000
        : 0.0;
    meanNdcgAtK[k] =
      evaluableCount > 0
        ? Math.round((sumNdcgAtK[k] / denominator) * 10000) / 10000
        : 0.0;
  }

  const meanCandidateRecall =
    evaluableCount > 0
      ? Math.round((sumCandidateRecall / denominator) * 10000) / 10000
      : 0.0;

  const meanReciprocalRank =
    evaluableCount > 0
      ? Math.round((sumMRR / denominator) * 10000) / 10000
      : 0.0;

  const scenarioBreakdown: Record<
    EvaluationScenario,
    {
      queryCount: number;
      evaluableQueryCount: number;
      mrr: number;
      ndcgAt5: number;
      candidateRecall: number;
    }
  > = {} as any;

  for (const [scenario, data] of Object.entries(scenarioGroups)) {
    const scDenom = data.evaluableCount > 0 ? data.evaluableCount : 1;
    scenarioBreakdown[scenario as EvaluationScenario] = {
      queryCount: data.count,
      evaluableQueryCount: data.evaluableCount,
      mrr:
        data.evaluableCount > 0
          ? Math.round((data.sumMRR / scDenom) * 10000) / 10000
          : 0.0,
      ndcgAt5:
        data.evaluableCount > 0
          ? Math.round((data.sumNDCG5 / scDenom) * 10000) / 10000
          : 0.0,
      candidateRecall:
        data.evaluableCount > 0
          ? Math.round((data.sumCandidateRecall / scDenom) * 10000) / 10000
          : 0.0,
    };
  }

  return {
    totalQueries,
    evaluableQueriesCount: evaluableCount,
    zeroRelevantQueriesCount: zeroRelevantCount,
    queriesWithRelevantDocuments: evaluableCount,
    queriesWithZeroRelevantDocuments: zeroRelevantCount,
    meanCandidateRecall,
    missingRelevantCandidateQueriesCount: missingRelevantCount,
    meanRecallAtK,
    meanPrecisionAtK,
    meanReciprocalRank,
    meanNdcgAtK,
    scenarioBreakdown,
  };
}
