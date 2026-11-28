import { test, describe } from "node:test";
import assert from "node:assert/strict";
import {
  buildRelevanceMap,
  computeRecallAtK,
  computePrecisionAtK,
  computeReciprocalRank,
  computeNDCGAtK,
  evaluateQueryRetrieval,
  aggregateMetrics,
} from "../src/modules/search/evaluation/metrics.util.js";
import type { EvaluationQuery } from "../src/modules/search/evaluation/evaluation.types.js";

describe("Phase 4.10.1: Retrieval Evaluation Metrics Unit & Integrity Tests", () => {
  describe("1. buildRelevanceMap", () => {
    test("correctly maps positive grades and filters zero or negative grades", () => {
      const groundTruth = [
        { chunkId: "c1", documentId: "d1", grade: 3 },
        { chunkId: "c2", documentId: "d1", grade: 1 },
        { chunkId: "c3", documentId: "d2", grade: 0 },
        { chunkId: "c4", documentId: "d2", grade: -1 },
      ];
      const map = buildRelevanceMap(groundTruth);

      assert.strictEqual(map.size, 2);
      assert.strictEqual(map.get("c1"), 3);
      assert.strictEqual(map.get("c2"), 1);
      assert.strictEqual(map.has("c3"), false);
      assert.strictEqual(map.has("c4"), false);
    });

    test("handles empty ground truth array", () => {
      const map = buildRelevanceMap([]);
      assert.strictEqual(map.size, 0);
    });
  });

  describe("2. Recall@K (Undefined / Null for zero-relevant queries)", () => {
    const relMap = new Map([
      ["c1", 3],
      ["c2", 2],
      ["c3", 1],
    ]);

    test("computes perfect recall (1.0) when all relevant items are in top K", () => {
      const retrieved = ["c1", "c2", "c3", "c4", "c5"];
      const recallAt3 = computeRecallAtK(retrieved, relMap, 3);
      assert.strictEqual(recallAt3, 1.0);
    });

    test("computes partial recall when only a subset is retrieved within K", () => {
      const retrieved = ["c1", "distractor-1", "c2", "distractor-2", "c3"];
      // In top 2: only c1 is found -> 1 / 3
      const r2 = computeRecallAtK(retrieved, relMap, 2);
      assert.ok(r2 !== null);
      assert.strictEqual(Math.round(r2 * 1000) / 1000, 0.333);

      // In top 3: c1, distractor-1, c2 -> 2 / 3
      const r3 = computeRecallAtK(retrieved, relMap, 3);
      assert.ok(r3 !== null);
      assert.strictEqual(Math.round(r3 * 1000) / 1000, 0.667);

      // In top 5: all 3 found -> 1.0
      assert.strictEqual(computeRecallAtK(retrieved, relMap, 5), 1.0);
    });

    test("returns 0.0 when no relevant items are retrieved", () => {
      const retrieved = ["d1", "d2", "d3"];
      assert.strictEqual(computeRecallAtK(retrieved, relMap, 3), 0.0);
    });

    test("returns null (undefined 0/0) when ground truth has 0 relevant items", () => {
      const emptyRelMap = new Map<string, number>();
      assert.strictEqual(computeRecallAtK(["d1", "d2"], emptyRelMap, 2), null);
    });

    test("handles k <= 0 or empty retrieved array safely", () => {
      assert.strictEqual(computeRecallAtK([], relMap, 5), 0.0);
      assert.strictEqual(computeRecallAtK(["c1"], relMap, 0), 0.0);
      assert.strictEqual(computeRecallAtK(["c1"], relMap, -1), 0.0);
    });

    test("handles duplicate result identifiers without double counting", () => {
      const retrievedWithDups = ["c1", "c1", "c1", "d1"];
      const recall = computeRecallAtK(retrievedWithDups, relMap, 3);
      assert.ok(recall !== null);
      // Only 1 unique relevant item retrieved out of 3
      assert.strictEqual(Math.round(recall * 1000) / 1000, 0.333);
    });

    test("handles fewer results than K", () => {
      const retrievedShort = ["c1"];
      const recall = computeRecallAtK(retrievedShort, relMap, 5);
      assert.ok(recall !== null);
      assert.strictEqual(Math.round(recall * 1000) / 1000, 0.333);
    });

    test("handles relevant result below K", () => {
      const retrievedBelowK = ["d1", "d2", "d3", "c1"];
      // K=3: c1 is at rank 4, so 0 retrieved in top 3
      assert.strictEqual(computeRecallAtK(retrievedBelowK, relMap, 3), 0.0);
      // K=4: c1 is included
      const r4 = computeRecallAtK(retrievedBelowK, relMap, 4);
      assert.ok(r4 !== null);
      assert.strictEqual(Math.round(r4 * 1000) / 1000, 0.333);
    });
  });

  describe("3. Precision@K (Documented denominator is K)", () => {
    const relMap = new Map([
      ["c1", 2],
      ["c2", 1],
    ]);

    test("computes exact proportion divided strictly by K", () => {
      const retrieved = ["c1", "d1", "c2", "d2", "d3"];
      // Top 1: c1 -> 1 / 1 = 1.0
      assert.strictEqual(computePrecisionAtK(retrieved, relMap, 1), 1.0);
      // Top 2: c1, d1 -> 1 / 2 = 0.5
      assert.strictEqual(computePrecisionAtK(retrieved, relMap, 2), 0.5);
      // Top 5: c1, d1, c2, d2, d3 -> 2 / 5 = 0.4
      assert.strictEqual(computePrecisionAtK(retrieved, relMap, 5), 0.4);
    });

    test("uses documented denominator K when fewer results than K are returned", () => {
      // 1 relevant item returned, but K=5 -> Precision@5 = 1 / 5 = 0.2
      const retrieved = ["c1"];
      assert.strictEqual(computePrecisionAtK(retrieved, relMap, 5), 0.2);
    });

    test("handles duplicate result identifiers without inflating precision", () => {
      const retrievedWithDups = ["c1", "c1", "d1"];
      // Unique relevant = 1 ("c1"), denominator = 3 -> 1 / 3 = 0.3333
      const p3 = computePrecisionAtK(retrievedWithDups, relMap, 3);
      assert.strictEqual(Math.round(p3 * 1000) / 1000, 0.333);
    });

    test("handles k <= 0 or empty retrieved array safely", () => {
      assert.strictEqual(computePrecisionAtK([], relMap, 5), 0.0);
      assert.strictEqual(computePrecisionAtK(["c1"], relMap, 0), 0.0);
    });
  });

  describe("4. Mean Reciprocal Rank (MRR)", () => {
    const relMap = new Map([["c-target", 2]]);

    test("returns 1.0 when first result is relevant (rank 1)", () => {
      assert.strictEqual(computeReciprocalRank(["c-target", "d1", "d2"], relMap), 1.0);
    });

    test("returns 0.5 when first relevant result is at rank 2", () => {
      assert.strictEqual(computeReciprocalRank(["d1", "c-target", "d2"], relMap), 0.5);
    });

    test("returns 0.3333 when first relevant result is at rank 3", () => {
      const rr = computeReciprocalRank(["d1", "d2", "c-target"], relMap);
      assert.strictEqual(Math.round(rr * 10000) / 10000, 0.3333);
    });

    test("returns 0.0 when no relevant result is found", () => {
      assert.strictEqual(computeReciprocalRank(["d1", "d2"], relMap), 0.0);
    });

    test("respects optional k cutoff parameter", () => {
      const retrieved = ["d1", "d2", "d3", "c-target"];
      assert.strictEqual(computeReciprocalRank(retrieved, relMap, 3), 0.0);
      assert.strictEqual(computeReciprocalRank(retrieved, relMap, 4), 0.25);
    });
  });

  describe("5. Graded Relevance & nDCG@K", () => {
    const relMap = new Map([
      ["c1", 3], // Perfect
      ["c2", 2], // Highly relevant
      ["c3", 1], // Partially relevant
    ]);

    test("ideal ranking produces exact nDCG@K of 1.0", () => {
      const idealRanking = ["c1", "c2", "c3", "d1", "d2"];
      const ndcg = computeNDCGAtK(idealRanking, relMap, 3);
      assert.strictEqual(ndcg, 1.0);
    });

    test("sub-optimal ranking penalizes high-relevance item appearing lower", () => {
      const degradedRanking = ["c3", "c2", "c1", "d1"];
      const ndcg = computeNDCGAtK(degradedRanking, relMap, 3);
      assert.ok(ndcg !== null);
      assert.ok(ndcg < 1.0);
      assert.ok(ndcg > 0.0);

      // Manual verification:
      // IDCG@3 = 7.0 + 1.89279 + 0.5 = 9.39279
      // DCG@3 = 1.0 + 1.89279 + 3.5 = 6.39279
      // nDCG@3 = 6.39279 / 9.39279 = ~0.6806
      assert.strictEqual(Math.round(ndcg * 100) / 100, 0.68);
    });

    test("returns 0.0 when no relevant items are in retrieved list", () => {
      assert.strictEqual(computeNDCGAtK(["d1", "d2"], relMap, 2), 0.0);
    });

    test("returns null when ground truth map has 0 relevant items (IDCG=0)", () => {
      assert.strictEqual(computeNDCGAtK(["c1", "c2"], new Map(), 2), null);
    });

    test("handles fewer results than K for graded relevance", () => {
      // 1 item retrieved (grade 3), K=3
      const ndcg = computeNDCGAtK(["c1"], relMap, 3);
      assert.ok(ndcg !== null);
      // DCG@3 = 7 / log2(2) = 7.0. IDCG@3 = 9.39279. nDCG = 7 / 9.39279 = 0.745
      assert.strictEqual(Math.round(ndcg * 100) / 100, 0.75);
    });
  });

  describe("6. evaluateQueryRetrieval & Candidate Recall", () => {
    const testQuery: EvaluationQuery = {
      queryId: "TEST-Q1",
      query: "test query text",
      scenario: "exact_terminology",
      description: "Unit test query",
      groundTruth: [
        { chunkId: "c1", documentId: "doc1", grade: 3 },
        { chunkId: "c2", documentId: "doc1", grade: 2 },
      ],
    };

    test("correctly exposes candidate recall and detects missing relevant candidates", () => {
      const retrieved = ["c1", "distractor1", "distractor2"];
      const result = evaluateQueryRetrieval({
        query: testQuery,
        retrievedCandidateIds: retrieved,
        kValues: [1, 3, 5],
      });

      assert.strictEqual(result.queryId, "TEST-Q1");
      assert.strictEqual(result.candidateRecall, 0.5);
      assert.strictEqual(result.hasMissingRelevantCandidates, true);
      assert.strictEqual(result.reciprocalRank, 1.0);
      assert.strictEqual(result.recallAtK[1], 0.5);
      assert.strictEqual(result.recallAtK[3], 0.5);
      assert.strictEqual(result.precisionAtK[1], 1.0);
      assert.strictEqual(Math.round(result.precisionAtK[3] * 100) / 100, 0.33);
    });

    test("handles query with no relevant documents: returns null for recall/candidateRecall/ndcg", () => {
      const zeroRelQuery: EvaluationQuery = {
        queryId: "TEST-Q0",
        query: "unrelated query",
        scenario: "no_relevant_chunks",
        description: "Zero relevant query",
        groundTruth: [],
      };

      const result = evaluateQueryRetrieval({
        query: zeroRelQuery,
        retrievedCandidateIds: ["distractor1", "distractor2"],
        kValues: [1, 3],
      });

      assert.strictEqual(result.candidateRecall, null);
      assert.strictEqual(result.hasMissingRelevantCandidates, false);
      assert.strictEqual(result.reciprocalRank, 0.0);
      assert.strictEqual(result.precisionAtK[1], 0.0);
      assert.strictEqual(result.recallAtK[1], null);
      assert.strictEqual(result.ndcgAtK[1], null);
    });
  });

  describe("7. aggregateMetrics & Aggregation with Excluded Queries", () => {
    test("accurately computes mean averages and scenario breakdown excluding zero-relevant queries", () => {
      const q1 = evaluateQueryRetrieval({
        query: {
          queryId: "Q1",
          query: "query 1",
          scenario: "exact_terminology",
          description: "d",
          groundTruth: [{ chunkId: "c1", documentId: "d1", grade: 2 }],
        },
        retrievedCandidateIds: ["c1", "x1"],
        kValues: [1, 2],
      });

      const q2 = evaluateQueryRetrieval({
        query: {
          queryId: "Q2",
          query: "query 2",
          scenario: "exact_terminology",
          description: "d",
          groundTruth: [{ chunkId: "c2", documentId: "d1", grade: 2 }],
        },
        retrievedCandidateIds: ["x1", "c2"],
        kValues: [1, 2],
      });

      const qZero = evaluateQueryRetrieval({
        query: {
          queryId: "Q0",
          query: "no answers",
          scenario: "no_relevant_chunks",
          description: "zero relevant query",
          groundTruth: [],
        },
        retrievedCandidateIds: ["x1", "x2"],
        kValues: [1, 2],
      });

      const agg = aggregateMetrics([q1, q2, qZero], [1, 2]);

      assert.strictEqual(agg.totalQueries, 3);
      assert.strictEqual(agg.evaluableQueriesCount, 2);
      assert.strictEqual(agg.zeroRelevantQueriesCount, 1);
      assert.strictEqual(agg.queriesWithRelevantDocuments, 2);
      assert.strictEqual(agg.queriesWithZeroRelevantDocuments, 1);

      // Mean Candidate Recall across 2 evaluable queries = (1.0 + 1.0) / 2 = 1.0
      assert.strictEqual(agg.meanCandidateRecall, 1.0);
      // MRR across 2 evaluable queries = (1.0 + 0.5) / 2 = 0.75
      assert.strictEqual(agg.meanReciprocalRank, 0.75);
      // Recall@1 across 2 evaluable queries = (1.0 + 0.0) / 2 = 0.5
      assert.strictEqual(agg.meanRecallAtK[1], 0.5);
      // Recall@2 across 2 evaluable queries = (1.0 + 1.0) / 2 = 1.0
      assert.strictEqual(agg.meanRecallAtK[2], 1.0);

      // Scenario breakdown verification
      assert.ok(agg.scenarioBreakdown.exact_terminology);
      assert.strictEqual(agg.scenarioBreakdown.exact_terminology.queryCount, 2);
      assert.strictEqual(agg.scenarioBreakdown.exact_terminology.evaluableQueryCount, 2);
      assert.strictEqual(agg.scenarioBreakdown.exact_terminology.mrr, 0.75);

      assert.ok(agg.scenarioBreakdown.no_relevant_chunks);
      assert.strictEqual(agg.scenarioBreakdown.no_relevant_chunks.queryCount, 1);
      assert.strictEqual(agg.scenarioBreakdown.no_relevant_chunks.evaluableQueryCount, 0);
      assert.strictEqual(agg.scenarioBreakdown.no_relevant_chunks.mrr, 0.0);
    });

    test("handles empty query results safely", () => {
      const agg = aggregateMetrics([], [1, 5]);
      assert.strictEqual(agg.totalQueries, 0);
      assert.strictEqual(agg.evaluableQueriesCount, 0);
      assert.strictEqual(agg.zeroRelevantQueriesCount, 0);
      assert.strictEqual(agg.meanReciprocalRank, 0.0);
      assert.strictEqual(agg.meanRecallAtK[1], 0.0);
    });
  });
});
