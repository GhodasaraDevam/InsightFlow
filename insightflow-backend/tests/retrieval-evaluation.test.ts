import { test, describe } from "node:test";
import assert from "node:assert/strict";
import {
  RetrievalEvaluator,
} from "../src/modules/search/evaluation/retrieval-evaluator.js";
import { SYNTHETIC_EVALUATION_DATASET_V1 } from "../src/modules/search/evaluation/evaluation-dataset.fixture.js";

describe("Phase 4.10: Retrieval Evaluation Framework & Comparative Runner Tests", () => {
  const evaluator = new RetrievalEvaluator();

  test("1. Dataset integrity: versioned, synthetic, and covers all 8 specified scenarios", () => {
    assert.strictEqual(SYNTHETIC_EVALUATION_DATASET_V1.version, "1.0.0");
    assert.strictEqual(SYNTHETIC_EVALUATION_DATASET_V1.isSynthetic, true);
    assert.ok(SYNTHETIC_EVALUATION_DATASET_V1.documents.length >= 4);
    assert.ok(SYNTHETIC_EVALUATION_DATASET_V1.chunks.length >= 10);
    assert.ok(SYNTHETIC_EVALUATION_DATASET_V1.queries.length >= 10);

    const scenarios = new Set(SYNTHETIC_EVALUATION_DATASET_V1.queries.map((q) => q.scenario));
    assert.ok(scenarios.has("exact_terminology"));
    assert.ok(scenarios.has("semantic_paraphrased"));
    assert.ok(scenarios.has("technical_terminology"));
    assert.ok(scenarios.has("contextual_understanding"));
    assert.ok(scenarios.has("multiple_relevant_chunks"));
    assert.ok(scenarios.has("lexical_helps"));
    assert.ok(scenarios.has("vector_helps"));
    assert.ok(scenarios.has("no_relevant_chunks"));
  });

  test("2. Evaluates Vector baseline configuration deterministically", async () => {
    const vectorRun = await evaluator.evaluateConfiguration("vector");

    assert.strictEqual(vectorRun.configuration, "vector");
    assert.strictEqual(vectorRun.queryResults.length, SYNTHETIC_EVALUATION_DATASET_V1.queries.length);
    assert.ok(vectorRun.metrics.meanReciprocalRank > 0.7);
    assert.ok(vectorRun.metrics.meanCandidateRecall > 0.8);
    assert.strictEqual(vectorRun.rerankerProvider, undefined);
  });

  test("3. Evaluates Hybrid baseline configuration deterministically", async () => {
    const hybridRun = await evaluator.evaluateConfiguration("hybrid");

    assert.strictEqual(hybridRun.configuration, "hybrid");
    assert.strictEqual(hybridRun.queryResults.length, SYNTHETIC_EVALUATION_DATASET_V1.queries.length);
    assert.ok(hybridRun.metrics.meanReciprocalRank >= 0.85);
    assert.ok(hybridRun.metrics.meanCandidateRecall >= 0.9);
  });

  test("4. Evaluates Vector + Reranking configuration and records provider details", async () => {
    const vectorRerankRun = await evaluator.evaluateConfiguration("vector_rerank");

    assert.strictEqual(vectorRerankRun.configuration, "vector_rerank");
    assert.strictEqual(vectorRerankRun.rerankerProvider, "mock");
    assert.ok(vectorRerankRun.metrics.meanReciprocalRank >= 0.85);
    // Verifies candidate recall is recorded before reranking
    assert.strictEqual(typeof vectorRerankRun.metrics.meanCandidateRecall, "number");
  });

  test("5. Evaluates Hybrid + Reranking configuration and preserves candidate limits", async () => {
    const hybridRerankRun = await evaluator.evaluateConfiguration("hybrid_rerank");

    assert.strictEqual(hybridRerankRun.configuration, "hybrid_rerank");
    assert.strictEqual(hybridRerankRun.candidateLimit, 10);
    assert.strictEqual(hybridRerankRun.topK, 5);
    assert.ok(hybridRerankRun.metrics.meanReciprocalRank >= 0.85);
  });

  test("6. Comparative evaluation generates complete 4-way comparison and summary", async () => {
    const report = await evaluator.runComparativeEvaluation();

    assert.ok(report.timestamp);
    assert.strictEqual(report.datasetVersion, "1.0.0");
    assert.ok(report.configurations.vector);
    assert.ok(report.configurations.hybrid);
    assert.ok(report.configurations.vector_rerank);
    assert.ok(report.configurations.hybrid_rerank);

    // Summary validation
    assert.strictEqual(typeof report.summary.vectorMRR, "number");
    assert.strictEqual(typeof report.summary.hybridMRR, "number");
    assert.strictEqual(typeof report.summary.vectorRerankMRR, "number");
    assert.strictEqual(typeof report.summary.hybridRerankMRR, "number");

    // All metrics are bounded in [0.0, 1.0]
    for (const score of Object.values(report.summary)) {
      assert.ok(score >= 0.0 && score <= 1.0);
    }
  });

  test("7. Markdown report generation is clean, deterministic, and contains scenario breakdown", async () => {
    const report = await evaluator.runComparativeEvaluation();
    const markdown = evaluator.formatReportMarkdown(report);

    assert.ok(markdown.includes("# Retrieval & Cross-Encoder Evaluation Benchmark Report"));
    assert.ok(markdown.includes("| Metric | Vector Baseline | Hybrid (BM25+Vector) | Vector + Rerank | Hybrid + Rerank |"));
    assert.ok(markdown.includes("`exact_terminology`"));
    assert.ok(markdown.includes("`lexical_helps`"));
    assert.ok(markdown.includes("`vector_helps`"));
    assert.ok(markdown.includes("`no_relevant_chunks`"));
  });

  test("8. Out-of-corpus query (no relevant chunks) reports 0.0 MRR safely without NaN", async () => {
    const run = await evaluator.evaluateConfiguration("hybrid_rerank");
    const noRelResult = run.queryResults.find((q) => q.scenario === "no_relevant_chunks");

    assert.ok(noRelResult);
    assert.strictEqual(noRelResult.relevantCount, 0);
    assert.strictEqual(noRelResult.reciprocalRank, 0.0);
    assert.strictEqual(noRelResult.recallAtK[1], null);
    assert.strictEqual(noRelResult.candidateRecall, null);
    assert.strictEqual(noRelResult.hasMissingRelevantCandidates, false);
  });
});
