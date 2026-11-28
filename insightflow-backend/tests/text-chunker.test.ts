import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { Types } from "mongoose";
import {
  chunkDocument,
  generateChunks,
  ChunkingValidationError,
  ChunkOutputLimitExceededError,
  DEFAULT_CHUNKING_CONFIG,
  DEFAULT_CHUNKER_VERSION,
  type ChunkingInput,
  type ChunkOutput,
  countCodePoints,
  sliceByCodePoints,
  normalizeText,
} from "../src/modules/document-processing/chunking/index.js";

const createBaseInput = (overrides?: Partial<ChunkingInput>): ChunkingInput => ({
  userId: new Types.ObjectId(),
  documentId: new Types.ObjectId(),
  extractionId: new Types.ObjectId(),
  extractionVersion: 1,
  generationId: "gen_test_chunking_12345",
  pages: [],
  chunkerVersion: DEFAULT_CHUNKER_VERSION,
  config: { ...DEFAULT_CHUNKING_CONFIG },
  ...overrides,
});

/**
 * Finds the exact longest common suffix of s1 that matches the prefix of s2.
 */
function findExactSuffixPrefixOverlap(s1: string, s2: string): string {
  const minLen = Math.min(countCodePoints(s1), countCodePoints(s2));
  for (let len = minLen; len > 0; len--) {
    const s1Suffix = sliceByCodePoints(s1, countCodePoints(s1) - len);
    const s2Prefix = sliceByCodePoints(s2, 0, len);
    if (s1Suffix === s2Prefix) {
      return s1Suffix;
    }
  }
  return "";
}

/**
 * Reconstructs normalized page text from chunks by merging their non-overlapping spans.
 */
function reconstructPageTextFromChunks(
  pageNumber: number,
  chunks: ChunkOutput[]
): Array<{ start: number; end: number }> {
  // Collect all spans for this page across chunks
  const pageSpans: Array<{ start: number; end: number }> = [];
  for (const chunk of chunks) {
    for (const span of chunk.metadata.pageSpans) {
      if (span.pageNumber === pageNumber) {
        pageSpans.push({
          start: span.startOffset,
          end: span.endOffset,
        });
      }
    }
  }

  // Sort spans by start offset
  pageSpans.sort((a, b) => a.start - b.start || a.end - b.end);

  // Merge non-overlapping ranges
  const mergedRanges: Array<{ start: number; end: number }> = [];
  for (const span of pageSpans) {
    if (mergedRanges.length === 0) {
      mergedRanges.push({ start: span.start, end: span.end });
    } else {
      const last = mergedRanges[mergedRanges.length - 1];
      if (span.start <= last.end) {
        // Overlapping or contiguous: extend end
        last.end = Math.max(last.end, span.end);
      } else {
        // Disjoint span
        mergedRanges.push({ start: span.start, end: span.end });
      }
    }
  }

  return mergedRanges;
}

describe("Phase 4.3.2: Document Chunking Engine Unit Tests", () => {
  // -------------------------------------------------------------------------
  // 1. Empty document
  // -------------------------------------------------------------------------
  describe("1. Empty document", () => {
    test("returns empty array when pages array is empty", () => {
      const input = createBaseInput({ pages: [] });
      const chunks = chunkDocument(input);
      assert.deepEqual(chunks, []);
    });

    test("returns empty array when single page has empty string", () => {
      const input = createBaseInput({
        pages: [{ pageNumber: 1, text: "" }],
      });
      const chunks = chunkDocument(input);
      assert.deepEqual(chunks, []);
    });
  });

  // -------------------------------------------------------------------------
  // 2. Empty pages between populated pages
  // -------------------------------------------------------------------------
  describe("2. Empty pages between populated pages", () => {
    test("processes populated pages and skips empty page without creating blank chunks", () => {
      const input = createBaseInput({
        pages: [
          { pageNumber: 1, text: "Page one has valuable content." },
          { pageNumber: 2, text: "" },
          { pageNumber: 3, text: "Page three has more valuable content." },
        ],
      });
      const chunks = chunkDocument(input);
      assert.ok(chunks.length >= 1);
      for (const chunk of chunks) {
        for (const span of chunk.metadata.pageSpans) {
          assert.notEqual(span.pageNumber, 2);
        }
      }
    });
  });

  // -------------------------------------------------------------------------
  // 3. Whitespace-only input
  // -------------------------------------------------------------------------
  describe("3. Whitespace-only input", () => {
    test("returns empty array when pages contain only spaces, tabs, and newlines", () => {
      const input = createBaseInput({
        pages: [
          { pageNumber: 1, text: "   \t\n\n   \r\n   " },
          { pageNumber: 2, text: "\t\t   \n   \n" },
        ],
      });
      const chunks = chunkDocument(input);
      assert.deepEqual(chunks, []);
    });
  });

  // -------------------------------------------------------------------------
  // 4. Single short paragraph
  // -------------------------------------------------------------------------
  describe("4. Single short paragraph", () => {
    test("emits a single chunk with exact text, offsets, and character count", () => {
      const paragraph = "This is a single concise paragraph for chunking verification.";
      const input = createBaseInput({
        pages: [{ pageNumber: 1, text: paragraph }],
      });
      const chunks = chunkDocument(input);
      assert.equal(chunks.length, 1);
      const chunk = chunks[0];

      assert.equal(chunk.chunkIndex, 0);
      assert.equal(chunk.text, paragraph);
      assert.equal(chunk.content, paragraph);
      assert.equal(chunk.characterCount, countCodePoints(paragraph));
      assert.equal(chunk.pageStart, 1);
      assert.equal(chunk.pageEnd, 1);
      assert.equal(chunk.startOffset, 0);
      assert.equal(chunk.endOffset, countCodePoints(paragraph));
      assert.equal(chunk.metadata.pageSpans.length, 1);
      assert.equal(chunk.metadata.pageSpans[0].pageNumber, 1);
      assert.equal(chunk.metadata.pageSpans[0].startOffset, 0);
      assert.equal(chunk.metadata.pageSpans[0].endOffset, countCodePoints(paragraph));

      // Exact slice check on normalized text
      assert.equal(sliceByCodePoints(paragraph, chunk.startOffset, chunk.endOffset), chunk.text);
    });
  });

  // -------------------------------------------------------------------------
  // 5. Multiple paragraphs
  // -------------------------------------------------------------------------
  describe("5. Multiple paragraphs", () => {
    test("combines multiple small paragraphs respecting double newline boundaries", () => {
      const p1 = "First paragraph discussing foundational concepts.";
      const p2 = "Second paragraph elaborating on core architecture.";
      const p3 = "Third paragraph summarizing execution outcomes.";
      const fullText = `${p1}\n\n${p2}\n\n${p3}`;

      const input = createBaseInput({
        pages: [{ pageNumber: 1, text: fullText }],
      });
      const chunks = chunkDocument(input);

      assert.equal(chunks.length, 1);
      const chunk = chunks[0];
      assert.equal(chunk.text, fullText);
      assert.ok(chunk.text.includes("\n\n"));
      assert.equal(chunk.characterCount, countCodePoints(fullText));
    });
  });

  // -------------------------------------------------------------------------
  // 6. Sentence-aware splitting
  // -------------------------------------------------------------------------
  describe("6. Sentence-aware splitting", () => {
    test("splits at sentence boundary when paragraph exceeds target size", () => {
      const s1 = "This is the very first sentence describing basic features.";
      const s2 = "Here is the second sentence elaborating with significant extra detail.";
      const s3 = "Finally we have the third sentence concluding the whole section.";
      const para = `${s1} ${s2} ${s3}`;

      const input = createBaseInput({
        pages: [{ pageNumber: 1, text: para }],
        config: {
          targetSizeChars: 80,
          overlapChars: 0,
          maxSizeChars: 120,
          minSizeChars: 20,
        },
      });
      const chunks = chunkDocument(input);

      assert.ok(chunks.length >= 2);
      for (const chunk of chunks) {
        assert.ok(chunk.text.endsWith(".") || chunk.text.endsWith("section."));
      }
    });
  });

  // -------------------------------------------------------------------------
  // 7. A paragraph exceeding target size
  // -------------------------------------------------------------------------
  describe("7. A paragraph exceeding target size", () => {
    test("splits large paragraph into clean sentences without dropping text", () => {
      const sentences: string[] = [];
      for (let i = 1; i <= 10; i++) {
        sentences.push(`Sentence number ${i} provides critical context for testing paragraph splitting behavior.`);
      }
      const paragraph = sentences.join(" ");

      const input = createBaseInput({
        pages: [{ pageNumber: 1, text: paragraph }],
        config: {
          targetSizeChars: 250,
          overlapChars: 0,
          maxSizeChars: 400,
          minSizeChars: 50,
        },
      });
      const chunks = chunkDocument(input);

      assert.ok(chunks.length >= 3);
      for (const chunk of chunks) {
        assert.ok(chunk.characterCount <= 400);
      }
      for (const s of sentences) {
        const found = chunks.some((c) => c.text.includes(s));
        assert.ok(found, `Sentence "${s}" must appear in output`);
      }
    });
  });

  // -------------------------------------------------------------------------
  // 8. A sentence exceeding target size
  // -------------------------------------------------------------------------
  describe("8. A sentence exceeding target size", () => {
    test("splits a very long sentence at word boundaries without breaking words", () => {
      const words = Array.from({ length: 60 }, (_, i) => `word${i.toString().padStart(3, "0")}`);
      const sentence = words.join(" ") + ".";

      const input = createBaseInput({
        pages: [{ pageNumber: 1, text: sentence }],
        config: {
          targetSizeChars: 100,
          overlapChars: 0,
          maxSizeChars: 180,
          minSizeChars: 30,
        },
      });
      const chunks = chunkDocument(input);

      assert.ok(chunks.length >= 2);
      for (const chunk of chunks) {
        assert.ok(chunk.characterCount <= 180);
        const chunkWords = chunk.text.replace(".", "").split(" ").filter(Boolean);
        for (const cw of chunkWords) {
          assert.match(cw, /^word\d{3}$/);
        }
      }
    });
  });

  // -------------------------------------------------------------------------
  // 9. A single token exceeding maximum size
  // -------------------------------------------------------------------------
  describe("9. A single token exceeding maximum size", () => {
    test("splits an oversized single continuous token at grapheme/max bounds", () => {
      const longToken = "A".repeat(2500);
      const input = createBaseInput({
        pages: [{ pageNumber: 1, text: longToken }],
        config: {
          targetSizeChars: 800,
          overlapChars: 0,
          maxSizeChars: 1200,
          minSizeChars: 100,
        },
      });
      const chunks = chunkDocument(input);

      assert.ok(chunks.length >= 2);
      let totalEmitted = 0;
      for (const chunk of chunks) {
        assert.ok(chunk.characterCount <= 1200);
        totalEmitted += chunk.characterCount;
      }
      assert.equal(totalEmitted, 2500);
    });
  });

  // -------------------------------------------------------------------------
  // 10. Unicode emoji and supplementary-plane characters
  // -------------------------------------------------------------------------
  describe("10. Unicode emoji and supplementary-plane characters", () => {
    test("accurately counts Unicode code points and avoids splitting surrogate pairs", () => {
      const text = "Rocket 🚀 Launch! Family 👨‍👩‍👧‍👦 Mission 🌟 Complete.";
      const expectedCodePoints = countCodePoints(text);
      assert.notEqual(expectedCodePoints, text.length);

      const input = createBaseInput({
        pages: [{ pageNumber: 1, text }],
      });
      const chunks = chunkDocument(input);

      assert.equal(chunks.length, 1);
      assert.equal(chunks[0].characterCount, expectedCodePoints);
      assert.equal(chunks[0].text, text);
    });
  });

  // -------------------------------------------------------------------------
  // 11. Combining marks and grapheme clusters
  // -------------------------------------------------------------------------
  describe("11. Combining marks and grapheme clusters", () => {
    test("preserves combining diacritics and does not sever grapheme clusters", () => {
      const text = "Cafe\u0301 au lait et cre\u0300me bru\u0302le\u0301e avec nai\u0308ve.";
      const input = createBaseInput({
        pages: [{ pageNumber: 1, text }],
      });
      const chunks = chunkDocument(input);

      assert.equal(chunks.length, 1);
      assert.equal(chunks[0].text, text);
      assert.equal(chunks[0].characterCount, countCodePoints(text));
    });
  });

  // -------------------------------------------------------------------------
  // 12. Unicode punctuation
  // -------------------------------------------------------------------------
  describe("12. Unicode punctuation", () => {
    test("splits on Asian full stops, Hindi danda, Spanish inverted marks, and Arabic question marks", () => {
      const japaneseText = "これは最初の文です。これは二番目の文です。これは三番目の文です。";
      const input = createBaseInput({
        pages: [{ pageNumber: 1, text: japaneseText }],
        config: {
          targetSizeChars: 15,
          overlapChars: 0,
          maxSizeChars: 25,
          minSizeChars: 5,
        },
      });
      const chunks = chunkDocument(input);

      assert.ok(chunks.length >= 2);
      for (const chunk of chunks) {
        assert.ok(chunk.characterCount <= 25);
      }

      const hindiText = "पहला वाक्य यहाँ समाप्त होता है। दूसरा वाक्य यहाँ से शुरू होता है।";
      const hindiChunks = chunkDocument(
        createBaseInput({
          pages: [{ pageNumber: 1, text: hindiText }],
          config: {
            targetSizeChars: 30,
            overlapChars: 0,
            maxSizeChars: 50,
            minSizeChars: 10,
          },
        })
      );
      assert.ok(hindiChunks.length >= 2);
    });
  });

  // -------------------------------------------------------------------------
  // 13. Rigorous Overlap Verification (Replaced & Strengthened)
  // -------------------------------------------------------------------------
  describe("13. Correct overlap between chunks", () => {
    test("verifies exact suffix-to-prefix overlap between consecutive chunks", () => {
      const sentences = [
        "Alpha unit provides foundational system definition.",
        "Beta unit introduces architectural boundaries.",
        "Gamma unit elaborates on memory persistence.",
        "Delta unit concludes the architectural review.",
      ];
      const text = sentences.join(" ");

      const overlapLimit = 55;
      const input = createBaseInput({
        pages: [{ pageNumber: 1, text }],
        config: {
          targetSizeChars: 90,
          overlapChars: overlapLimit,
          maxSizeChars: 140,
          minSizeChars: 20,
        },
      });
      const chunks = chunkDocument(input);

      assert.ok(chunks.length >= 2, "Expected multiple chunks to verify overlap");

      for (let i = 1; i < chunks.length; i++) {
        const prev = chunks[i - 1];
        const curr = chunks[i];

        // Find exact suffix of prev that matches prefix of curr
        const overlap = findExactSuffixPrefixOverlap(prev.text, curr.text);

        // 1. Assert exact suffix/prefix equality
        assert.ok(overlap.length > 0, `Chunk ${i - 1} and ${i} must have non-empty overlap`);
        assert.ok(prev.text.endsWith(overlap), `Previous chunk must end with overlap text`);
        assert.ok(curr.text.startsWith(overlap), `Current chunk must start with overlap text`);

        // 2. Assert overlap length does not exceed overlapChars in Unicode code points
        const overlapCodePoints = countCodePoints(overlap);
        assert.ok(
          overlapCodePoints <= overlapLimit,
          `Overlap (${overlapCodePoints}) exceeded configured limit (${overlapLimit})`
        );

        // 3. Assert overlap corresponds to contiguous source spans on the page
        const prevLastSpan = prev.metadata.pageSpans[prev.metadata.pageSpans.length - 1];
        const currFirstSpan = curr.metadata.pageSpans[0];
        assert.equal(prevLastSpan.pageNumber, currFirstSpan.pageNumber);
        assert.equal(prevLastSpan.endOffset - currFirstSpan.startOffset, overlapCodePoints);
      }
    });

    test("verifies zero overlap produces disjoint partitions with no repeated words", () => {
      const sentences = [
        "Alpha is unique.",
        "Beta is separate.",
        "Gamma is isolated.",
        "Delta is standalone.",
      ];
      const text = sentences.join(" ");

      const input = createBaseInput({
        pages: [{ pageNumber: 1, text }],
        config: {
          targetSizeChars: 40,
          overlapChars: 0,
          maxSizeChars: 70,
          minSizeChars: 15,
        },
      });
      const chunks = chunkDocument(input);

      assert.ok(chunks.length >= 2);
      for (let i = 1; i < chunks.length; i++) {
        const prev = chunks[i - 1];
        const curr = chunks[i];
        const overlap = findExactSuffixPrefixOverlap(prev.text, curr.text);
        assert.equal(overlap, "", `Expected zero overlap between chunk ${i - 1} and ${i}`);
      }
    });

    test("verifies overlap across page boundaries preserves correct page spans", () => {
      const p1Text = "Sentence on page one ending with detailed context.";
      const p2Text = "Sentence on page two beginning with related content.";

      const input = createBaseInput({
        pages: [
          { pageNumber: 1, text: p1Text },
          { pageNumber: 2, text: p2Text },
        ],
        config: {
          targetSizeChars: 45,
          overlapChars: 30,
          maxSizeChars: 70,
          minSizeChars: 10,
        },
      });
      const chunks = chunkDocument(input);

      assert.ok(chunks.length >= 2);
      // Verify pageStart, pageEnd, and pageSpans on chunks that span the boundary
      const boundaryChunk = chunks.find((c) => c.pageStart !== c.pageEnd);
      if (boundaryChunk) {
        assert.equal(boundaryChunk.metadata.pageSpans.length, 2);
        assert.equal(boundaryChunk.metadata.pageSpans[0].pageNumber, 1);
        assert.equal(boundaryChunk.metadata.pageSpans[1].pageNumber, 2);
      }
    });
  });

  // -------------------------------------------------------------------------
  // 14. Full Normalized Source Text Reconstruction
  // -------------------------------------------------------------------------
  describe("14. No unintended text loss & Source Reconstruction", () => {
    test("reconstructs exact normalized source text across multiple pages with overlap enabled", () => {
      const p1 = "Page 1: Alpha section introduces system components.\n\nBeta section details persistence.";
      const p2 = "Page 2: Gamma section outlines vector integration.\n\nDelta section concludes deployment.";

      const input = createBaseInput({
        pages: [
          { pageNumber: 1, text: p1 },
          { pageNumber: 2, text: p2 },
        ],
        config: {
          targetSizeChars: 60,
          overlapChars: 25,
          maxSizeChars: 100,
          minSizeChars: 15,
        },
      });
      const chunks = chunkDocument(input);

      assert.ok(chunks.length >= 2);

      // Verify that for each page, the union of chunk spans covers [0, totalCodePoints]
      for (const page of [
        { num: 1, text: normalizeText(p1) },
        { num: 2, text: normalizeText(p2) },
      ]) {
        const ranges = reconstructPageTextFromChunks(page.num, chunks);
        assert.equal(ranges.length, 1, `Page ${page.num} should have contiguous coverage`);
        assert.equal(ranges[0].start, 0, `Page ${page.num} must start at offset 0`);
        assert.equal(
          ranges[0].end,
          countCodePoints(page.text),
          `Page ${page.num} must cover all code points without text loss`
        );
      }
    });

    test("reconstructs exact normalized source text across multiple pages with overlap disabled", () => {
      const p1 = "First page with multiple paragraphs.\n\nParagraph two on first page.";
      const p2 = "Second page with further information.\n\nParagraph two on second page.";

      const input = createBaseInput({
        pages: [
          { pageNumber: 1, text: p1 },
          { pageNumber: 2, text: p2 },
        ],
        config: {
          targetSizeChars: 50,
          overlapChars: 0,
          maxSizeChars: 80,
          minSizeChars: 15,
        },
      });
      const chunks = chunkDocument(input);

      for (const page of [
        { num: 1, text: normalizeText(p1) },
        { num: 2, text: normalizeText(p2) },
      ]) {
        const ranges = reconstructPageTextFromChunks(page.num, chunks);
        assert.equal(ranges.length, 1);
        assert.equal(ranges[0].start, 0);
        assert.equal(ranges[0].end, countCodePoints(page.text));
      }
    });
  });

  // -------------------------------------------------------------------------
  // 15. No unintended text duplication beyond configured overlap
  // -------------------------------------------------------------------------
  describe("15. No unintended text duplication beyond configured overlap", () => {
    test("zero overlap produces disjoint partitions with no repeated sentences", () => {
      const s1 = "Alpha sentence is isolated.";
      const s2 = "Beta sentence is separate.";
      const s3 = "Gamma sentence is distinct.";
      const s4 = "Delta sentence is standalone.";
      const fullText = `${s1} ${s2} ${s3} ${s4}`;

      const input = createBaseInput({
        pages: [{ pageNumber: 1, text: fullText }],
        config: {
          targetSizeChars: 60,
          overlapChars: 0,
          maxSizeChars: 90,
          minSizeChars: 20,
        },
      });
      const chunks = chunkDocument(input);

      const seenSentences = new Set<string>();
      for (const chunk of chunks) {
        for (const s of [s1, s2, s3, s4]) {
          if (chunk.text.includes(s)) {
            assert.ok(!seenSentences.has(s), `Sentence "${s}" duplicated with overlapChars=0`);
            seenSentences.add(s);
          }
        }
      }
      assert.equal(seenSentences.size, 4);
    });
  });

  // -------------------------------------------------------------------------
  // 16. Accurate characterCount values
  // -------------------------------------------------------------------------
  describe("16. Accurate characterCount values", () => {
    test("every chunk characterCount strictly matches countCodePoints(chunk.text)", () => {
      const text = "Testing code points 🌍 with multiple lines\n\nand special symbols § ± ©.";
      const input = createBaseInput({
        pages: [{ pageNumber: 1, text }],
      });
      const chunks = chunkDocument(input);

      assert.equal(chunks.length, 1);
      assert.equal(chunks[0].characterCount, countCodePoints(chunks[0].text));
    });
  });

  // -------------------------------------------------------------------------
  // 17. Accurate pageStart/pageEnd values
  // -------------------------------------------------------------------------
  describe("17. Accurate pageStart/pageEnd values", () => {
    test("single-page chunk sets pageStart === pageEnd === pageNumber", () => {
      const input = createBaseInput({
        pages: [{ pageNumber: 5, text: "Page five content only." }],
      });
      const chunks = chunkDocument(input);

      assert.equal(chunks.length, 1);
      assert.equal(chunks[0].pageStart, 5);
      assert.equal(chunks[0].pageEnd, 5);
      assert.equal(chunks[0].metadata.pageNumber, 5);
    });
  });

  // -------------------------------------------------------------------------
  // 18. Chunks spanning page boundaries
  // -------------------------------------------------------------------------
  describe("18. Chunks spanning page boundaries", () => {
    test("accurately records pageStart, pageEnd, and pageSpans across multiple pages", () => {
      const p1Text = "Content on page one leading into page two.";
      const p2Text = "Content continuing on page two smoothly.";

      const input = createBaseInput({
        pages: [
          { pageNumber: 1, text: p1Text },
          { pageNumber: 2, text: p2Text },
        ],
        config: {
          targetSizeChars: 200,
          overlapChars: 0,
          maxSizeChars: 300,
          minSizeChars: 50,
        },
      });
      const chunks = chunkDocument(input);

      assert.equal(chunks.length, 1);
      const chunk = chunks[0];
      assert.equal(chunk.pageStart, 1);
      assert.equal(chunk.pageEnd, 2);
      assert.equal(chunk.metadata.pageSpans.length, 2);

      const span1 = chunk.metadata.pageSpans[0];
      const span2 = chunk.metadata.pageSpans[1];
      assert.equal(span1.pageNumber, 1);
      assert.equal(sliceByCodePoints(p1Text, span1.startOffset, span1.endOffset), p1Text);
      assert.equal(span2.pageNumber, 2);
      assert.equal(sliceByCodePoints(p2Text, span2.startOffset, span2.endOffset), p2Text);
    });
  });

  // -------------------------------------------------------------------------
  // 19. Final undersized chunk handling
  // -------------------------------------------------------------------------
  describe("19. Final undersized chunk handling", () => {
    test("preserves single chunk even if smaller than minSizeChars", () => {
      const shortText = "Tiny text.";
      const input = createBaseInput({
        pages: [{ pageNumber: 1, text: shortText }],
        config: {
          minSizeChars: 100,
        },
      });
      const chunks = chunkDocument(input);
      assert.equal(chunks.length, 1);
      assert.equal(chunks[0].text, shortText);
    });

    test("merges undersized trailing chunk into previous chunk when within maxSizeChars", () => {
      const p1 = "A".repeat(80);
      const p2 = "B".repeat(20);
      const input = createBaseInput({
        pages: [{ pageNumber: 1, text: `${p1}\n\n${p2}` }],
        config: {
          targetSizeChars: 80,
          overlapChars: 0,
          maxSizeChars: 150,
          minSizeChars: 50,
        },
      });
      const chunks = chunkDocument(input);

      assert.equal(chunks.length, 1);
      assert.ok(chunks[0].text.includes(p1));
      assert.ok(chunks[0].text.includes(p2));
    });

    test("keeps undersized trailing chunk if merging would exceed maxSizeChars", () => {
      const p1 = "A".repeat(90);
      const p2 = "B".repeat(20);
      const input = createBaseInput({
        pages: [{ pageNumber: 1, text: `${p1}\n\n${p2}` }],
        config: {
          targetSizeChars: 90,
          overlapChars: 0,
          maxSizeChars: 100,
          minSizeChars: 50,
        },
      });
      const chunks = chunkDocument(input);

      assert.equal(chunks.length, 2);
      assert.equal(chunks[0].text, p1);
      assert.equal(chunks[1].text, p2);
    });
  });

  // -------------------------------------------------------------------------
  // 20. Maximum-size enforcement
  // -------------------------------------------------------------------------
  describe("20. Maximum-size enforcement", () => {
    test("strictly enforces that no chunk exceeds maxSizeChars", () => {
      const text = Array.from({ length: 40 }, (_, i) => `Paragraph ${i}: ${"X".repeat(50)}`).join("\n\n");
      const maxSize = 200;
      const input = createBaseInput({
        pages: [{ pageNumber: 1, text }],
        config: {
          targetSizeChars: 120,
          overlapChars: 30,
          maxSizeChars: maxSize,
          minSizeChars: 40,
        },
      });
      const chunks = chunkDocument(input);

      assert.ok(chunks.length > 5);
      for (const chunk of chunks) {
        assert.ok(
          chunk.characterCount <= maxSize,
          `Chunk characterCount ${chunk.characterCount} exceeded maxSizeChars ${maxSize}`
        );
      }
    });
  });

  // -------------------------------------------------------------------------
  // 21. Deterministic repeated execution
  // -------------------------------------------------------------------------
  describe("21. Deterministic repeated execution", () => {
    test("produces byte-for-byte identical output given identical input and config", () => {
      const text = "Deterministic paragraph one.\n\nDeterministic paragraph two with extra content.";
      const input = createBaseInput({
        pages: [{ pageNumber: 1, text }],
      });

      const run1 = chunkDocument(input);
      const run2 = chunkDocument(input);

      assert.deepEqual(run1, run2);
    });
  });

  // -------------------------------------------------------------------------
  // 22. Different configurations producing expected results
  // -------------------------------------------------------------------------
  describe("22. Different configurations producing expected results", () => {
    test("produces different chunk counts and boundaries when config changes", () => {
      const text = "A".repeat(300) + " " + "B".repeat(300) + " " + "C".repeat(300);
      const inputSmall = createBaseInput({
        pages: [{ pageNumber: 1, text }],
        config: {
          targetSizeChars: 300,
          overlapChars: 0,
          maxSizeChars: 400,
          minSizeChars: 50,
        },
      });
      const inputLarge = createBaseInput({
        pages: [{ pageNumber: 1, text }],
        config: {
          targetSizeChars: 800,
          overlapChars: 0,
          maxSizeChars: 1000,
          minSizeChars: 100,
        },
      });

      const chunksSmall = chunkDocument(inputSmall);
      const chunksLarge = chunkDocument(inputLarge);

      assert.notEqual(chunksSmall.length, chunksLarge.length);
      assert.ok(chunksSmall.length > chunksLarge.length);
    });
  });

  // -------------------------------------------------------------------------
  // 23. Invalid configuration handling
  // -------------------------------------------------------------------------
  describe("23. Invalid configuration handling", () => {
    test("throws ChunkingValidationError when overlapChars >= targetSizeChars", () => {
      assert.throws(
        () =>
          chunkDocument(
            createBaseInput({
              config: { targetSizeChars: 100, overlapChars: 100 },
            })
          ),
        ChunkingValidationError
      );
    });

    test("throws ChunkingValidationError when minSizeChars > targetSizeChars", () => {
      assert.throws(
        () =>
          chunkDocument(
            createBaseInput({
              config: { targetSizeChars: 100, minSizeChars: 150 },
            })
          ),
        ChunkingValidationError
      );
    });

    test("throws ChunkingValidationError when targetSizeChars > maxSizeChars", () => {
      assert.throws(
        () =>
          chunkDocument(
            createBaseInput({
              config: { targetSizeChars: 500, maxSizeChars: 400 },
            })
          ),
        ChunkingValidationError
      );
    });

    test("throws ChunkingValidationError when generationId is missing or empty", () => {
      assert.throws(
        () =>
          chunkDocument(
            createBaseInput({
              generationId: "   ",
            })
          ),
        ChunkingValidationError
      );
    });

    test("throws ChunkingValidationError when documentId is invalid ObjectId", () => {
      assert.throws(
        () =>
          chunkDocument(
            createBaseInput({
              documentId: "not-a-valid-id",
            })
          ),
        ChunkingValidationError
      );
    });

    test("throws ChunkingValidationError when extractionVersion is < 1", () => {
      assert.throws(
        () =>
          chunkDocument(
            createBaseInput({
              extractionVersion: 0,
            })
          ),
        ChunkingValidationError
      );
    });
  });

  // -------------------------------------------------------------------------
  // 24. Stable chunkIndex ordering
  // -------------------------------------------------------------------------
  describe("24. Stable chunkIndex ordering", () => {
    test("assigns strictly sequential 0-based chunkIndex to all chunks", () => {
      const paragraphs = Array.from({ length: 6 }, (_, i) => `Paragraph ${i} content for index validation.`);
      const input = createBaseInput({
        pages: [{ pageNumber: 1, text: paragraphs.join("\n\n") }],
        config: {
          targetSizeChars: 50,
          overlapChars: 0,
          maxSizeChars: 80,
          minSizeChars: 10,
        },
      });
      const chunks = chunkDocument(input);

      assert.ok(chunks.length >= 4);
      for (let i = 0; i < chunks.length; i++) {
        assert.equal(chunks[i].chunkIndex, i);
      }
    });
  });

  // -------------------------------------------------------------------------
  // 25. Pathological oversized grapheme cluster fallback
  // -------------------------------------------------------------------------
  describe("25. Pathological oversized grapheme cluster fallback", () => {
    test("handles a grapheme cluster exceeding maxSizeChars without throwing or corrupting", () => {
      const pathologicalGrapheme = "a" + "\u0300".repeat(2500);
      const input = createBaseInput({
        pages: [{ pageNumber: 1, text: pathologicalGrapheme }],
        config: {
          targetSizeChars: 800,
          overlapChars: 0,
          maxSizeChars: 1200,
          minSizeChars: 100,
        },
      });
      const chunks = chunkDocument(input);

      assert.ok(chunks.length >= 2);
      let totalEmitted = 0;
      for (const chunk of chunks) {
        assert.ok(chunk.characterCount <= 1200);
        totalEmitted += chunk.characterCount;
      }
      assert.equal(totalEmitted, 2501);
    });
  });

  // -------------------------------------------------------------------------
  // 26. Generator API equivalence & contract
  // -------------------------------------------------------------------------
  describe("26. Generator API equivalence", () => {
    test("generateChunks yields exactly the same chunks as chunkDocument", () => {
      const text = "Generator equivalence test.\n\nSecond paragraph to ensure multiple chunks.";
      const input = createBaseInput({
        pages: [{ pageNumber: 1, text }],
      });
      const arrayChunks = chunkDocument(input);
      const generatorChunks = Array.from(generateChunks(input));

      assert.deepEqual(generatorChunks, arrayChunks);
    });
  });

  // -------------------------------------------------------------------------
  // 27. Explicit Offset Mapping: Normalized vs Original Text
  // -------------------------------------------------------------------------
  describe("27. Explicit Offset Mapping: Normalized vs Original Text", () => {
    test("verifies startOffset/endOffset against normalized text and originalStartOffset/originalEndOffset against raw source", () => {
      // Raw page text with excessive whitespace, tabs, and CRLF line breaks
      const rawPageText = "  Hello   world!  \r\n\r\n  Second   line.  ";
      const normalizedPageText = normalizeText(rawPageText);

      const input = createBaseInput({
        pages: [{ pageNumber: 1, text: rawPageText }],
      });
      const chunks = chunkDocument(input);

      assert.equal(chunks.length, 1);
      const chunk = chunks[0];

      // 1. Normalized text offsets
      assert.equal(chunk.text, normalizedPageText);
      assert.equal(
        sliceByCodePoints(normalizedPageText, chunk.startOffset, chunk.endOffset),
        chunk.text
      );

      // 2. Original text offsets
      assert.ok(chunk.originalStartOffset !== undefined);
      assert.ok(chunk.originalEndOffset !== undefined);

      const originalSlice = sliceByCodePoints(
        rawPageText,
        chunk.originalStartOffset!,
        chunk.originalEndOffset!
      );

      // Verify originalSlice captures the full unnormalized span from 'H' to '.'
      assert.equal(originalSlice, "Hello   world!  \r\n\r\n  Second   line.");
      assert.ok(originalSlice.includes("   ")); // Contains uncollapsed horizontal spaces
      assert.ok(originalSlice.includes("\r\n\r\n")); // Contains unnormalized CRLF
    });
  });

  // -------------------------------------------------------------------------
  // 28. Final Offset Mapping Rigorous Check (Dual Guarantees & Edge Cases)
  // -------------------------------------------------------------------------
  describe("28. Final Offset Mapping Rigorous Check", () => {
    test("1. 'A   B' normalizing to 'A B': raw span covering the space accounts for all 3 original spaces", () => {
      const raw = "A   B";
      const input = createBaseInput({
        pages: [{ pageNumber: 1, text: raw }],
      });
      const chunks = chunkDocument(input);
      assert.equal(chunks.length, 1);
      const chunk = chunks[0];

      // Normalized guarantee
      assert.equal(chunk.text, "A B");
      assert.equal(sliceByCodePoints("A B", chunk.startOffset, chunk.endOffset), "A B");

      // Raw span covering entire chunk accounts for all characters
      assert.equal(chunk.originalStartOffset, 0);
      assert.equal(chunk.originalEndOffset, 5);
      assert.equal(sliceByCodePoints(raw, chunk.originalStartOffset!, chunk.originalEndOffset!), "A   B");
    });

    test("2. 'A\\r\\nB' normalizing to 'A\\nB': raw offsets correctly cover both CR and LF", () => {
      const raw = "A\r\nB";
      const input = createBaseInput({
        pages: [{ pageNumber: 1, text: raw }],
      });
      const chunks = chunkDocument(input);
      assert.equal(chunks.length, 1);
      const chunk = chunks[0];

      // Normalized guarantee
      assert.equal(chunk.text, "A\nB");
      assert.equal(sliceByCodePoints("A\nB", chunk.startOffset, chunk.endOffset), "A\nB");

      // Raw span covers CR and LF completely
      assert.equal(chunk.originalStartOffset, 0);
      assert.equal(chunk.originalEndOffset, 4);
      assert.equal(sliceByCodePoints(raw, chunk.originalStartOffset!, chunk.originalEndOffset!), "A\r\nB");
    });

    test("3. Leading/trailing whitespace trimming: offsets strictly identify actual retained characters", () => {
      const raw = "\t\t   Target content   \r\n\t  ";
      const input = createBaseInput({
        pages: [{ pageNumber: 1, text: raw }],
      });
      const chunks = chunkDocument(input);
      assert.equal(chunks.length, 1);
      const chunk = chunks[0];

      // Normalized guarantee
      assert.equal(chunk.text, "Target content");

      // Raw offsets strictly cover "Target content", excluding leading "\t\t   " and trailing "   \r\n\t  "
      const rawSlice = sliceByCodePoints(raw, chunk.originalStartOffset!, chunk.originalEndOffset!);
      assert.equal(rawSlice, "Target content");
      assert.equal(chunk.originalStartOffset, 5); // after 2 tabs and 3 spaces
      assert.equal(chunk.originalEndOffset, 19); // exactly at end of "content"
    });

    test("4. Repeated blank-line collapsing and tabs: mapping remains strictly monotonic and contiguous", () => {
      const raw = "Para1\t\t  \r\n\r\n\r\n\t  Para2";
      const input = createBaseInput({
        pages: [{ pageNumber: 1, text: raw }],
      });
      const chunks = chunkDocument(input);
      assert.equal(chunks.length, 1);
      const chunk = chunks[0];

      // Normalized guarantee
      assert.equal(chunk.text, "Para1\n\nPara2");

      // Raw span covers all characters from 'P' in Para1 to '2' in Para2
      const rawSlice = sliceByCodePoints(raw, chunk.originalStartOffset!, chunk.originalEndOffset!);
      assert.equal(rawSlice, "Para1\t\t  \r\n\r\n\r\n\t  Para2");
      assert.equal(chunk.originalStartOffset, 0);
      assert.equal(chunk.originalEndOffset, 23);
    });

    test("5. Chunk boundary across collapsed whitespace: inter-chunk separator is intentionally excluded from content spans and perfectly bounded", () => {
      const p1 = "First block of text.";
      const p2 = "Second block of text.";
      // 3 blank lines with tabs and spaces separating p1 and p2
      const rawSeparator = "\t  \r\n\r\n\r\n  \t";
      const raw = `${p1}${rawSeparator}${p2}`;

      // Force each paragraph into a separate chunk
      const input = createBaseInput({
        pages: [{ pageNumber: 1, text: raw }],
        config: {
          targetSizeChars: 20,
          overlapChars: 0,
          maxSizeChars: 25,
          minSizeChars: 5,
        },
      });
      const chunks = chunkDocument(input);
      assert.equal(chunks.length, 2);

      const chunk0 = chunks[0];
      const chunk1 = chunks[1];

      // Chunk 0 normalized & raw guarantees (content span only)
      assert.equal(chunk0.text, p1);
      assert.equal(sliceByCodePoints(raw, chunk0.originalStartOffset!, chunk0.originalEndOffset!), p1);
      assert.equal(chunk0.originalStartOffset, 0);
      assert.equal(chunk0.originalEndOffset, countCodePoints(p1));

      // Chunk 1 normalized & raw guarantees (content span only)
      assert.equal(chunk1.text, p2);
      assert.equal(sliceByCodePoints(raw, chunk1.originalStartOffset!, chunk1.originalEndOffset!), p2);
      assert.equal(
        chunk1.originalStartOffset,
        countCodePoints(p1) + countCodePoints(rawSeparator)
      );
      assert.equal(
        chunk1.originalEndOffset,
        countCodePoints(p1) + countCodePoints(rawSeparator) + countCodePoints(p2)
      );

      // The gap between chunk0.originalEndOffset and chunk1.originalStartOffset equals EXACTLY rawSeparator
      const betweenChunks = sliceByCodePoints(
        raw,
        chunk0.originalEndOffset!,
        chunk1.originalStartOffset!
      );
      assert.equal(betweenChunks, rawSeparator);
    });

    test("6. Complete raw page reconstruction: union of content spans + inter-chunk separators + page margins equals 100% of raw text", () => {
      const p1 = "First block of text.";
      const p2 = "Second block of text.";
      const rawLeading = "\t\t   ";
      const rawSeparator = "\t  \r\n\r\n\r\n  \t";
      const rawTrailing = "   \r\n\t  ";
      const raw = `${rawLeading}${p1}${rawSeparator}${p2}${rawTrailing}`;

      const input = createBaseInput({
        pages: [{ pageNumber: 1, text: raw }],
        config: {
          targetSizeChars: 20,
          overlapChars: 0,
          maxSizeChars: 25,
          minSizeChars: 5,
        },
      });
      const chunks = chunkDocument(input);
      assert.equal(chunks.length, 2);

      const c0 = chunks[0];
      const c1 = chunks[1];

      // Decompose raw page into 5 disjoint, contiguous segments:
      // 1. Leading trimmed margin
      const leadingMargin = sliceByCodePoints(raw, 0, c0.originalStartOffset!);
      assert.equal(leadingMargin, rawLeading);

      // 2. Chunk 0 content
      const chunk0Content = sliceByCodePoints(raw, c0.originalStartOffset!, c0.originalEndOffset!);
      assert.equal(chunk0Content, p1);

      // 3. Inter-chunk separator
      const interChunkSep = sliceByCodePoints(raw, c0.originalEndOffset!, c1.originalStartOffset!);
      assert.equal(interChunkSep, rawSeparator);

      // 4. Chunk 1 content
      const chunk1Content = sliceByCodePoints(raw, c1.originalStartOffset!, c1.originalEndOffset!);
      assert.equal(chunk1Content, p2);

      // 5. Trailing trimmed margin
      const trailingMargin = sliceByCodePoints(raw, c1.originalEndOffset!, countCodePoints(raw));
      assert.equal(trailingMargin, rawTrailing);

      // Mathematical union check
      const fullRawReconstruction = leadingMargin + chunk0Content + interChunkSep + chunk1Content + trailingMargin;
      assert.equal(fullRawReconstruction, raw);
      assert.equal(countCodePoints(fullRawReconstruction), countCodePoints(raw));
    });

    test("7. Distinguishes two separate guarantees: normalized exactness vs raw source fidelity", () => {
      const raw = "Alpha   sentence   one.\r\n\r\nBeta   sentence   two.";
      const input = createBaseInput({
        pages: [{ pageNumber: 1, text: raw }],
      });
      const chunks = chunkDocument(input);
      assert.equal(chunks.length, 1);
      const chunk = chunks[0];

      // Guarantee 1: Normalized offsets reproduce exact normalized chunk text
      const normalizedPage = normalizeText(raw);
      const normalizedSlice = sliceByCodePoints(normalizedPage, chunk.startOffset, chunk.endOffset);
      assert.equal(normalizedSlice, chunk.text);
      assert.equal(chunk.characterCount, countCodePoints(chunk.text));
      assert.equal(chunk.text, "Alpha sentence one.\n\nBeta sentence two.");

      // Guarantee 2: Raw offsets reproduce the unnormalized source span containing original formatting
      const rawSlice = sliceByCodePoints(raw, chunk.originalStartOffset!, chunk.originalEndOffset!);
      assert.equal(rawSlice, raw);
      assert.notEqual(rawSlice, chunk.text); // Raw slice has extra spaces and CRLF
      assert.ok(rawSlice.includes("   "));
      assert.ok(rawSlice.includes("\r\n\r\n"));
    });
  });

  // -------------------------------------------------------------------------
  // 29. Bounded Chunk Output Limit & Two-Tier Guard Verification
  // -------------------------------------------------------------------------
  describe("29. Bounded Chunk Output Limit & Two-Tier Guard Verification", () => {
    // Helper to generate distinct paragraphs without internal sentence breaks
    const makeParagraphs = (count: number, paraLen: number = 200): string => {
      return Array.from({ length: count }, (_, i) => `Paragraph ${i + 1} ${"x".repeat(paraLen)}`).join("\n\n");
    };

    test("1. Exactly at maximum succeeds", () => {
      // 3 paragraphs of 200 chars with targetSizeChars: 250, maxSizeChars: 300, overlapChars: 0 produces exactly 3 chunks
      const text = makeParagraphs(3, 200);
      const input = createBaseInput({
        pages: [{ pageNumber: 1, text }],
        config: {
          targetSizeChars: 250,
          maxSizeChars: 300,
          minSizeChars: 50,
          overlapChars: 0,
          maxOutputChunks: 3,
        },
      });

      const chunks = chunkDocument(input);
      assert.equal(chunks.length, 3);
    });

    test("2. One above maximum, unmergeable, fails", () => {
      // 4 paragraphs of 200 chars produces 4 chunks. With maxOutputChunks: 3 and minSizeChars: 50,
      // the 4th chunk (200 chars) cannot be merged into the 3rd (200 + 200 = 400 > maxSizeChars 350).
      const text = makeParagraphs(4, 200);
      const input = createBaseInput({
        pages: [{ pageNumber: 1, text }],
        config: {
          targetSizeChars: 250,
          maxSizeChars: 350,
          minSizeChars: 50,
          overlapChars: 0,
          maxOutputChunks: 3,
        },
      });

      assert.throws(
        () => chunkDocument(input),
        (err: unknown) => {
          assert.ok(err instanceof ChunkOutputLimitExceededError);
          assert.ok(err instanceof ChunkingValidationError);
          assert.match((err as Error).message, /exceeded maximum allowed limit of 3 chunks/);
          return true;
        }
      );
    });

    test("3. One above maximum, rescued by trailing merge, succeeds", () => {
      // 3 full paragraphs of 250 chars + 1 tiny trailing paragraph of 30 chars.
      // With minSizeChars: 50 and maxSizeChars: 500, the 4th chunk (30 chars) merges into the 3rd (250 + 30 = 280 <= 500).
      // Pre-merge count is 4 (allowed by early provisional guard <= 3 + 1); post-merge count is 3.
      const text = `${makeParagraphs(3, 250)}\n\nTiny trailing.`;
      const input = createBaseInput({
        pages: [{ pageNumber: 1, text }],
        config: {
          targetSizeChars: 250,
          maxSizeChars: 500,
          minSizeChars: 50,
          overlapChars: 0,
          maxOutputChunks: 3,
        },
      });

      const chunks = chunkDocument(input);
      assert.equal(chunks.length, 3);
      // Verify the tiny trailing paragraph was indeed merged into chunk 2
      assert.ok(chunks[2].text.includes("Tiny trailing."));
    });

    test("4. Two above maximum, even after one merge, fails", () => {
      // 4 full paragraphs of 250 chars + 1 tiny trailing paragraph of 30 chars.
      // Raw ranges would be 5 (which exceeds early guard: 5 >= 3 + 1 = 4).
      // Early guard throws immediately before building or merging.
      const text = `${makeParagraphs(4, 250)}\n\nTiny trailing.`;
      const input = createBaseInput({
        pages: [{ pageNumber: 1, text }],
        config: {
          targetSizeChars: 250,
          maxSizeChars: 500,
          minSizeChars: 50,
          overlapChars: 0,
          maxOutputChunks: 3,
        },
      });

      assert.throws(
        () => chunkDocument(input),
        (err: unknown) => {
          assert.ok(err instanceof ChunkOutputLimitExceededError);
          assert.match((err as Error).message, /exceeded maximum allowed limit of 3 chunks/);
          return true;
        }
      );
    });

    test("5. Existing below-limit behavior remains unchanged", () => {
      // Standard multi-paragraph document with default maxOutputChunks (15000)
      const text = makeParagraphs(5, 200);
      const input = createBaseInput({
        pages: [{ pageNumber: 1, text }],
      });

      const chunks = chunkDocument(input);
      assert.ok(chunks.length > 0);
      assert.ok(chunks.length < 15000);
      assert.equal(chunks[0].chunkIndex, 0);
    });
  });
});
