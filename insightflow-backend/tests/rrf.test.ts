import { test, describe } from "node:test";
import assert from "node:assert/strict";
import {
  reciprocalRankFusion,
  type RRFCandidateItem,
} from "../src/modules/search/rrf.util.js";

interface TestCandidate extends RRFCandidateItem {
  name: string;
}

describe("Phase 4.9: Reciprocal Rank Fusion (RRF) Pure Utility Tests", () => {
  test("1. Empty vector results: correctly ranks only lexical candidates", () => {
    const lexicalList: TestCandidate[] = [
      { chunkId: "c1", documentId: "d1", chunkIndex: 0, name: "Chunk 1" },
      { chunkId: "c2", documentId: "d1", chunkIndex: 1, name: "Chunk 2" },
    ];

    const results = reciprocalRankFusion([], lexicalList, { k: 60 });

    assert.strictEqual(results.length, 2);
    // Rank 1 lexical: 1 / (60 + 1) = 1/61
    assert.strictEqual(results[0].item.chunkId, "c1");
    assert.strictEqual(results[0].ranks.lexicalRank, 1);
    assert.strictEqual(results[0].ranks.vectorRank, undefined);
    assert.strictEqual(results[0].score, 1 / 61);

    // Rank 2 lexical: 1 / (60 + 2) = 1/62
    assert.strictEqual(results[1].item.chunkId, "c2");
    assert.strictEqual(results[1].ranks.lexicalRank, 2);
    assert.strictEqual(results[1].ranks.vectorRank, undefined);
    assert.strictEqual(results[1].score, 1 / 62);
  });

  test("2. Empty lexical results: correctly ranks only vector candidates", () => {
    const vectorList: TestCandidate[] = [
      { chunkId: "c10", documentId: "d2", chunkIndex: 0, name: "Chunk 10" },
      { chunkId: "c20", documentId: "d2", chunkIndex: 1, name: "Chunk 20" },
    ];

    const results = reciprocalRankFusion(vectorList, [], { k: 60 });

    assert.strictEqual(results.length, 2);
    assert.strictEqual(results[0].item.chunkId, "c10");
    assert.strictEqual(results[0].ranks.vectorRank, 1);
    assert.strictEqual(results[0].ranks.lexicalRank, undefined);
    assert.strictEqual(results[0].score, 1 / 61);

    assert.strictEqual(results[1].item.chunkId, "c20");
    assert.strictEqual(results[1].ranks.vectorRank, 2);
    assert.strictEqual(results[1].ranks.lexicalRank, undefined);
    assert.strictEqual(results[1].score, 1 / 62);
  });

  test("3. Both lists empty: returns empty result set", () => {
    const results = reciprocalRankFusion([], [], { k: 60 });
    assert.deepStrictEqual(results, []);
  });

  test("4. Candidates appearing in both channels: correctly sums contributions", () => {
    // c_both appears at vector rank 1 and lexical rank 2
    // c_vec appears only at vector rank 2
    // c_lex appears only at lexical rank 1
    const vectorList: TestCandidate[] = [
      { chunkId: "c_both", documentId: "d1", chunkIndex: 0, name: "Both" },
      { chunkId: "c_vec", documentId: "d1", chunkIndex: 1, name: "Vector Only" },
    ];

    const lexicalList: TestCandidate[] = [
      { chunkId: "c_lex", documentId: "d1", chunkIndex: 2, name: "Lexical Only" },
      { chunkId: "c_both", documentId: "d1", chunkIndex: 0, name: "Both" },
    ];

    const results = reciprocalRankFusion(vectorList, lexicalList, { k: 60 });

    assert.strictEqual(results.length, 3);

    // c_both score: 1/(60+1) + 1/(60+2) = 1/61 + 1/62
    const expectedBothScore = 1 / 61 + 1 / 62;
    assert.strictEqual(results[0].item.chunkId, "c_both");
    assert.strictEqual(results[0].ranks.vectorRank, 1);
    assert.strictEqual(results[0].ranks.lexicalRank, 2);
    assert.strictEqual(results[0].score, expectedBothScore);

    // c_lex score: 1/(60+1) = 1/61
    assert.strictEqual(results[1].item.chunkId, "c_lex");
    assert.strictEqual(results[1].ranks.lexicalRank, 1);
    assert.strictEqual(results[1].ranks.vectorRank, undefined);
    assert.strictEqual(results[1].score, 1 / 61);

    // c_vec score: 1/(60+2) = 1/62
    assert.strictEqual(results[2].item.chunkId, "c_vec");
    assert.strictEqual(results[2].ranks.vectorRank, 2);
    assert.strictEqual(results[2].ranks.lexicalRank, undefined);
    assert.strictEqual(results[2].score, 1 / 62);
  });

  test("5. Duplicate candidates within a single channel: deduplicates using best rank", () => {
    const vectorList: TestCandidate[] = [
      { chunkId: "c1", documentId: "d1", chunkIndex: 0, name: "Chunk 1" },
      { chunkId: "c2", documentId: "d1", chunkIndex: 1, name: "Chunk 2" },
      { chunkId: "c1", documentId: "d1", chunkIndex: 0, name: "Chunk 1 Dup" }, // duplicate at pos 3
    ];

    const results = reciprocalRankFusion(vectorList, [], { k: 60 });

    assert.strictEqual(results.length, 2);
    // c1 must retain vector rank 1, not rank 3
    assert.strictEqual(results[0].item.chunkId, "c1");
    assert.strictEqual(results[0].ranks.vectorRank, 1);
    assert.strictEqual(results[0].score, 1 / 61);

    // c2 is rank 2
    assert.strictEqual(results[1].item.chunkId, "c2");
    assert.strictEqual(results[1].ranks.vectorRank, 2);
    assert.strictEqual(results[1].score, 1 / 62);
  });

  test("6. Stable deterministic tie-breaking: breaks ties by documentId, chunkIndex, chunkId", () => {
    // Both have exact same score: 1/(60+1) = 1/61
    // Item A: doc="doc-b", index=0, chunkId="chunk-1"
    // Item B: doc="doc-a", index=1, chunkId="chunk-2"
    // Expected order: Item B first because "doc-a" < "doc-b"
    const vectorList: TestCandidate[] = [
      { chunkId: "chunk-1", documentId: "doc-b", chunkIndex: 0, name: "B" },
    ];
    const lexicalList: TestCandidate[] = [
      { chunkId: "chunk-2", documentId: "doc-a", chunkIndex: 1, name: "A" },
    ];

    const results = reciprocalRankFusion(vectorList, lexicalList, { k: 60 });

    assert.strictEqual(results.length, 2);
    assert.strictEqual(results[0].score, results[1].score);
    assert.strictEqual(results[0].item.chunkId, "chunk-2"); // doc-a
    assert.strictEqual(results[1].item.chunkId, "chunk-1"); // doc-b

    // Tie-breaking with same documentId: breaks by chunkIndex
    const v2: TestCandidate[] = [
      { chunkId: "chunk-y", documentId: "doc-x", chunkIndex: 5, name: "Y" },
    ];
    const l2: TestCandidate[] = [
      { chunkId: "chunk-x", documentId: "doc-x", chunkIndex: 2, name: "X" },
    ];
    const results2 = reciprocalRankFusion(v2, l2, { k: 60 });
    assert.strictEqual(results2[0].item.chunkId, "chunk-x"); // index 2 < index 5
    assert.strictEqual(results2[1].item.chunkId, "chunk-y");

    // Tie-breaking with same documentId and chunkIndex: breaks by chunkId
    const v3: TestCandidate[] = [
      { chunkId: "chunk-beta", documentId: "doc-x", chunkIndex: 1, name: "Beta" },
    ];
    const l3: TestCandidate[] = [
      { chunkId: "chunk-alpha", documentId: "doc-x", chunkIndex: 1, name: "Alpha" },
    ];
    const results3 = reciprocalRankFusion(v3, l3, { k: 60 });
    assert.strictEqual(results3[0].item.chunkId, "chunk-alpha"); // "chunk-alpha" < "chunk-beta"
    assert.strictEqual(results3[1].item.chunkId, "chunk-beta");
  });

  test("7. Configurable rank constant k: validates and calculates according to k", () => {
    const vectorList: TestCandidate[] = [
      { chunkId: "c1", documentId: "d1", chunkIndex: 0, name: "C1" },
    ];

    // Default k = 60
    const defRes = reciprocalRankFusion(vectorList, []);
    assert.strictEqual(defRes[0].score, 1 / 61);

    // Custom k = 10
    const k10Res = reciprocalRankFusion(vectorList, [], { k: 10 });
    assert.strictEqual(k10Res[0].score, 1 / 11);

    // Custom k = 100
    const k100Res = reciprocalRankFusion(vectorList, [], { k: 100 });
    assert.strictEqual(k100Res[0].score, 1 / 101);

    // Rejects invalid k
    assert.throws(() => reciprocalRankFusion(vectorList, [], { k: 0 }), /positive number/);
    assert.throws(() => reciprocalRankFusion(vectorList, [], { k: -5 }), /positive number/);
    assert.throws(() => reciprocalRankFusion(vectorList, [], { k: NaN }), /positive number/);
  });

  test("8. Correct one-based rank contributions in score output", () => {
    const vectorList: TestCandidate[] = [
      { chunkId: "c1", documentId: "d1", chunkIndex: 0, name: "C1" },
      { chunkId: "c2", documentId: "d1", chunkIndex: 1, name: "C2" },
      { chunkId: "c3", documentId: "d1", chunkIndex: 2, name: "C3" },
    ];
    const lexicalList: TestCandidate[] = [
      { chunkId: "c3", documentId: "d1", chunkIndex: 2, name: "C3" },
      { chunkId: "c2", documentId: "d1", chunkIndex: 1, name: "C2" },
      { chunkId: "c1", documentId: "d1", chunkIndex: 0, name: "C1" },
    ];

    const results = reciprocalRankFusion(vectorList, lexicalList, { k: 60 });

    // c1: vRank=1, lRank=3 => 1/61 + 1/63 = 0.01639344 + 0.01587302 = 0.03226646
    // c2: vRank=2, lRank=2 => 1/62 + 1/62 = 2/62 = 0.03225806
    // c3: vRank=3, lRank=1 => 1/63 + 1/61 = 0.03226646
    // 1/61 + 1/63 = (63+61)/(61*63) = 124/3843 ≈ 0.032266458
    // 2/62 = 1/31 ≈ 0.032258064
    // So c1 and c3 tie for 1st place! c2 is 3rd!
    // Between c1 and c3: chunkIndex 0 < chunkIndex 2, so c1 is 1st, c3 is 2nd!
    assert.strictEqual(results[0].item.chunkId, "c1");
    assert.strictEqual(results[0].ranks.vectorRank, 1);
    assert.strictEqual(results[0].ranks.lexicalRank, 3);
    assert.strictEqual(results[0].score, 1 / 61 + 1 / 63);

    assert.strictEqual(results[1].item.chunkId, "c3");
    assert.strictEqual(results[1].ranks.vectorRank, 3);
    assert.strictEqual(results[1].ranks.lexicalRank, 1);
    assert.strictEqual(results[1].score, 1 / 63 + 1 / 61);

    assert.strictEqual(results[2].item.chunkId, "c2");
    assert.strictEqual(results[2].ranks.vectorRank, 2);
    assert.strictEqual(results[2].ranks.lexicalRank, 2);
    assert.strictEqual(results[2].score, 1 / 62 + 1 / 62);
  });

  test("9. Ignores malformed candidate items without chunkId", () => {
    const vectorList: any[] = [
      null,
      undefined,
      { chunkId: "" },
      { chunkId: "   " },
      { chunkId: "valid-1", documentId: "d1", chunkIndex: 0 },
    ];

    const results = reciprocalRankFusion(vectorList, []);
    assert.strictEqual(results.length, 1);
    assert.strictEqual(results[0].item.chunkId, "valid-1");
  });

  test("10. Mathematical ranking proof: top single-channel candidate can outrank low-ranked dual-channel candidate", () => {
    // Single-channel candidate S: Rank 1 in vector, absent in lexical
    // Score(S) = 1 / (60 + 1) = 1/61 ≈ 0.01639344
    //
    // Dual-channel candidate D: Rank 70 in vector, Rank 70 in lexical
    // Score(D) = 1 / (60 + 70) + 1 / (60 + 70) = 2 / 130 = 1/65 ≈ 0.01538462
    //
    // Demonstrates that dual-channel candidates do NOT universally outrank high-confidence single-channel matches.
    const vectorCandidates: TestCandidate[] = [];
    // Push S at rank 1
    vectorCandidates.push({ chunkId: "chunk-single-top", documentId: "d1", chunkIndex: 0, name: "Top Vector" });
    // Push 68 fillers (ranks 2 to 69)
    for (let i = 2; i <= 69; i++) {
      vectorCandidates.push({ chunkId: `filler-v-${i}`, documentId: "d1", chunkIndex: i, name: `Filler ${i}` });
    }
    // Push D at rank 70
    vectorCandidates.push({ chunkId: "chunk-dual-low", documentId: "d1", chunkIndex: 70, name: "Low Dual" });

    const lexicalCandidates: TestCandidate[] = [];
    // Push 69 fillers (ranks 1 to 69)
    for (let i = 1; i <= 69; i++) {
      lexicalCandidates.push({ chunkId: `filler-l-${i}`, documentId: "d1", chunkIndex: i, name: `Lex Filler ${i}` });
    }
    // Push D at rank 70
    lexicalCandidates.push({ chunkId: "chunk-dual-low", documentId: "d1", chunkIndex: 70, name: "Low Dual" });

    const results = reciprocalRankFusion(vectorCandidates, lexicalCandidates, { k: 60 });

    const singleTopResult = results.find((r) => r.item.chunkId === "chunk-single-top")!;
    const dualLowResult = results.find((r) => r.item.chunkId === "chunk-dual-low")!;

    assert.ok(singleTopResult);
    assert.ok(dualLowResult);

    assert.strictEqual(singleTopResult.score, 1 / 61);
    assert.strictEqual(dualLowResult.score, 1 / 130 + 1 / 130);

    // 1/61 (0.016393...) > 2/130 (0.015384...)
    assert.ok(
      singleTopResult.score > dualLowResult.score,
      `Expected single-channel top rank (${singleTopResult.score}) to strictly outrank deep dual-channel match (${dualLowResult.score})`
    );
  });

  test("11. Duplicate handling within channel does not skip consecutive rank positions", () => {
    // Channel has [A, B, A, C]
    // Distinct candidate order: A (pos 1), B (pos 2), C (pos 3)
    // Duplicate A at pos 3 must not inflate A's score or cause C to jump to rank 4
    const vectorList: TestCandidate[] = [
      { chunkId: "chunk-A", documentId: "d1", chunkIndex: 0, name: "A" },
      { chunkId: "chunk-B", documentId: "d1", chunkIndex: 1, name: "B" },
      { chunkId: "chunk-A", documentId: "d1", chunkIndex: 0, name: "A Dup" },
      { chunkId: "chunk-C", documentId: "d1", chunkIndex: 2, name: "C" },
    ];

    const results = reciprocalRankFusion(vectorList, [], { k: 60 });

    assert.strictEqual(results.length, 3);
    assert.strictEqual(results[0].item.chunkId, "chunk-A");
    assert.strictEqual(results[0].ranks.vectorRank, 1);
    assert.strictEqual(results[0].score, 1 / 61);

    assert.strictEqual(results[1].item.chunkId, "chunk-B");
    assert.strictEqual(results[1].ranks.vectorRank, 2);
    assert.strictEqual(results[1].score, 1 / 62);

    assert.strictEqual(results[2].item.chunkId, "chunk-C");
    assert.strictEqual(results[2].ranks.vectorRank, 3);
    assert.strictEqual(results[2].score, 1 / 63);
  });
});
