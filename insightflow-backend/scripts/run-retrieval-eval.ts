/**
 * Retrieval Evaluation Benchmark Runner CLI Script
 *
 * Usage:
 *   NODE_ENV=test tsx scripts/run-retrieval-eval.ts
 */

import { RetrievalEvaluator } from "../src/modules/search/evaluation/retrieval-evaluator.js";

async function main() {
  console.log("================================================================================");
  console.log("       INSIGHTFLOW PHASE 4.10: RETRIEVAL & RERANKING BENCHMARK EVALUATION       ");
  console.log("================================================================================");
  console.log("Running 4-way evaluation benchmark across synthetic evaluation dataset v1.0.0...\n");

  const evaluator = new RetrievalEvaluator();
  const report = await evaluator.runComparativeEvaluation();

  const markdown = evaluator.formatReportMarkdown(report);
  console.log(markdown);

  console.log("\nMachine-readable benchmark summary JSON:");
  console.log(JSON.stringify(report.summary, null, 2));
}

main().catch((err) => {
  console.error("Evaluation run failed:", err);
  process.exit(1);
});
