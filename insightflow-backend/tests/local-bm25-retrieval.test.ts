import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { Types } from "mongoose";
import {
  tokenize,
  computeBM25IDF,
  computeTermBM25,
  scoreDocumentBM25,
  DEFAULT_BM25_K1,
  DEFAULT_BM25_B,
} from "../src/modules/search/bm25.util.js";
import {
  LocalBM25SearchService,
  type LocalBM25SearchDependencies,
} from "../src/modules/search/local-bm25-search.service.js";
import { SearchError } from "../src/modules/search/search.types.js";

describe("Phase 5.0.5: Local BM25 Lexical Retrieval Unit Tests", () => {
  const testUserId = new Types.ObjectId();
  const otherUserId = new Types.ObjectId();
  const docAId = new Types.ObjectId();
  const docBId = new Types.ObjectId();
  const chunkGenA = "chunk-gen-docA-active";
  const chunkGenB = "chunk-gen-docB-active";
  const staleGenA = "chunk-gen-docA-stale";

  describe("1. Tokenization and Normalization", () => {
    test("lowercase and Unicode normalization", () => {
      const tokens = tokenize("Résumé Analysis FOR FINANCIAL RepÖrt", { removeStopWords: false });
      assert.deepStrictEqual(tokens, ["résumé", "analysis", "for", "financial", "repört"]);
    });

    test("punctuation stripping", () => {
      const tokens = tokenize("hello, world! (test: 123) - foo/bar; 'quoted'...", { removeStopWords: false });
      assert.deepStrictEqual(tokens, ["hello", "world", "test", "123", "foo", "bar", "quoted"]);
    });

    test("stop-word filtering removes standard English stop words", () => {
      const tokens = tokenize("the quick brown fox jumps over the lazy dog", { removeStopWords: true });
      // "the", "over" are stop words
      assert.ok(!tokens.includes("the"));
      assert.ok(!tokens.includes("over"));
      assert.ok(tokens.includes("quick"));
      assert.ok(tokens.includes("brown"));
      assert.ok(tokens.includes("fox"));
    });

    test("stop-word behavior: fallback preserves all tokens when query is exclusively stop words", () => {
      const tokens = tokenize("to be or not to be", { removeStopWords: true });
      assert.ok(tokens.length > 0, "Must not return empty when query consists solely of stop words");
      assert.deepStrictEqual(tokens, ["to", "be", "or", "not", "to", "be"]);
    });

    test("empty or whitespace-only text returns empty token array", () => {
      assert.deepStrictEqual(tokenize(""), []);
      assert.deepStrictEqual(tokenize("   \n\t  "), []);
    });
  });

  describe("2. BM25 Mathematical Scoring: IDF, Term Frequency, Document Length Normalization", () => {
    test("computeBM25IDF: returns positive IDF and higher value for rarer terms", () => {
      const totalDocs = 100;
      const rareDf = 2;
      const commonDf = 50;

      const rareIdf = computeBM25IDF(rareDf, totalDocs);
      const commonIdf = computeBM25IDF(commonDf, totalDocs);

      assert.ok(rareIdf > 0, "Rare term IDF must be strictly positive");
      assert.ok(commonIdf > 0, "Common term IDF must be strictly positive");
      assert.ok(rareIdf > commonIdf, `Rare term IDF (${rareIdf}) must exceed common term IDF (${commonIdf})`);
    });

    test("computeBM25IDF: edge cases (df=0, totalDocs=0, df > totalDocs) handled safely", () => {
      assert.strictEqual(computeBM25IDF(0, 10), 0);
      assert.strictEqual(computeBM25IDF(5, 0), 0);
      assert.strictEqual(computeBM25IDF(0, 0), 0);
      // Clamps df to totalDocs when df > totalDocs
      assert.ok(computeBM25IDF(15, 10) > 0);
    });

    test("term frequency influence: higher tf produces monotonically higher BM25 score", () => {
      const idf = 2.0;
      const docLen = 100;
      const avgDocLen = 100;

      const scoreTf1 = computeTermBM25(1, idf, docLen, avgDocLen);
      const scoreTf2 = computeTermBM25(2, idf, docLen, avgDocLen);
      const scoreTf5 = computeTermBM25(5, idf, docLen, avgDocLen);

      assert.ok(scoreTf2 > scoreTf1, "Score for tf=2 must exceed tf=1");
      assert.ok(scoreTf5 > scoreTf2, "Score for tf=5 must exceed tf=2");
    });

    test("document length normalization: shorter document gets higher score for same tf when b > 0", () => {
      const idf = 2.0;
      const tf = 2;
      const avgDocLen = 100;

      const shortDocLen = 40;
      const longDocLen = 200;

      const shortScore = computeTermBM25(tf, idf, shortDocLen, avgDocLen, DEFAULT_BM25_K1, 0.75);
      const longScore = computeTermBM25(tf, idf, longDocLen, avgDocLen, DEFAULT_BM25_K1, 0.75);

      assert.ok(shortScore > longScore, `Shorter doc score (${shortScore}) must exceed longer doc score (${longScore})`);
    });

    test("document length normalization: disabled when b = 0", () => {
      const idf = 2.0;
      const tf = 2;
      const avgDocLen = 100;

      const scoreA = computeTermBM25(tf, idf, 40, avgDocLen, DEFAULT_BM25_K1, 0.0);
      const scoreB = computeTermBM25(tf, idf, 200, avgDocLen, DEFAULT_BM25_K1, 0.0);

      assert.strictEqual(scoreA, scoreB, "When b=0, document length must not affect score");
    });

    test("exact keyword matches: chunk matching all query terms outranks chunk matching only some", () => {
      const query = ["quarterly", "financial", "report"];
      const idfMap = new Map([
        ["quarterly", 1.8],
        ["financial", 1.5],
        ["report", 1.2],
      ]);
      const avgDocLen = 50;

      const docAllTerms = ["quarterly", "financial", "report", "summary", "metrics"];
      const docSomeTerms = ["financial", "summary", "overview", "metrics", "data"];

      const scoreAll = scoreDocumentBM25(query, docAllTerms, idfMap, avgDocLen);
      const scoreSome = scoreDocumentBM25(query, docSomeTerms, idfMap, avgDocLen);

      assert.ok(scoreAll > scoreSome, `Document matching all terms (${scoreAll}) must outrank partial match (${scoreSome})`);
    });
  });

  describe("3. LocalBM25SearchService: Execution, Validation, and Candidate Bounds", () => {
    test("rejects invalid or missing userId with SearchError (HTTP 400)", async () => {
      const service = new LocalBM25SearchService();

      await assert.rejects(
        async () =>
          service.executeLexicalSearch({
            query: "test query",
            limit: 5,
            filter: { userId: null as any },
          }),
        (err: unknown) =>
          err instanceof SearchError &&
          err.statusCode === 400 &&
          err.message.includes("filter.userId is required")
      );
    });

    test("rejects empty or whitespace query with SearchError (HTTP 400)", async () => {
      const service = new LocalBM25SearchService();

      await assert.rejects(
        async () =>
          service.executeLexicalSearch({
            query: "   ",
            limit: 5,
            filter: { userId: testUserId },
          }),
        (err: unknown) =>
          err instanceof SearchError &&
          err.statusCode === 400 &&
          err.message.includes("Search query is required")
      );
    });

    test("rejects non-positive limit with SearchError (HTTP 400)", async () => {
      const service = new LocalBM25SearchService();

      await assert.rejects(
        async () =>
          service.executeLexicalSearch({
            query: "test query",
            limit: 0,
            filter: { userId: testUserId },
          }),
        (err: unknown) =>
          err instanceof SearchError &&
          err.statusCode === 400 &&
          err.message.includes("limit must be a positive integer")
      );
    });

    test("candidateLimit strictly bounds MongoDB query limit", async () => {
      let queriedLimit = 0;
      const mockChunkModel: any = {
        find: () => ({
          select: () => ({
            sort: () => ({
              limit: (lim: number) => {
                queriedLimit = lim;
                return {
                  lean: async () => [],
                };
              },
            }),
          }),
        }),
      };

      const service = new LocalBM25SearchService({ candidateLimit: 250 }, {
        documentChunkModel: mockChunkModel,
      });

      const results = await service.executeLexicalSearch({
        query: "financial audit",
        limit: 10,
        candidateLimit: 25,
        filter: { userId: testUserId },
      });

      assert.strictEqual(queriedLimit, 25, "Must enforce provided candidateLimit in MongoDB query");
      assert.deepStrictEqual(results, []);
    });
  });

  describe("4. Tenant and Generation Isolation in BM25 Scoring & Statistics", () => {
    test("excludes chunks from other users, soft-deleted documents, and stale generations", async () => {
      const activeChunk1Id = new Types.ObjectId();
      const activeChunk2Id = new Types.ObjectId();
      const otherUserChunkId = new Types.ObjectId();
      const deletedDocChunkId = new Types.ObjectId();
      const staleGenChunkId = new Types.ObjectId();

      const candidateChunks = [
        {
          _id: activeChunk1Id,
          documentId: docAId,
          generationId: chunkGenA,
          chunkIndex: 0,
          content: "Comprehensive annual financial report with revenue details",
        },
        {
          _id: activeChunk2Id,
          documentId: docBId,
          generationId: chunkGenB,
          chunkIndex: 0,
          content: "Quarterly earnings report covering financial profit margins",
        },
        // Stale chunk from old generation of docA
        {
          _id: staleGenChunkId,
          documentId: docAId,
          generationId: staleGenA,
          chunkIndex: 1,
          content: "Stale financial report that should never be scored",
        },
      ];

      const mockChunkModel: any = {
        find: (filter: any) => {
          // Verify tenant isolation filter in query
          assert.strictEqual(filter.userId.toString(), testUserId.toString());
          return {
            select: () => ({
              sort: () => ({
                limit: () => ({
                  lean: async () => candidateChunks,
                }),
              }),
            }),
          };
        },
      };

      const mockDocModel: any = {
        find: (filter: any) => {
          assert.strictEqual(filter.userId.toString(), testUserId.toString());
          assert.strictEqual(filter.isDeleted, false);
          return {
            select: () => ({
              lean: async () => [
                {
                  _id: docAId,
                  displayName: "Document A",
                  isDeleted: false,
                  activeChunkGenerationId: chunkGenA, // matches chunkGenA, not staleGenA
                },
                {
                  _id: docBId,
                  displayName: "Document B",
                  isDeleted: false,
                  activeChunkGenerationId: chunkGenB,
                },
              ],
            }),
          };
        },
      };

      const service = new LocalBM25SearchService({}, {
        documentChunkModel: mockChunkModel,
        documentModel: mockDocModel,
      });

      const results = await service.executeLexicalSearch({
        query: "financial report",
        limit: 10,
        filter: {
          userId: testUserId,
          generationId: { $in: [chunkGenA, chunkGenB] } as any,
        },
      });

      assert.strictEqual(results.length, 2, "Only the 2 active matching chunks must be returned");
      const returnedIds = results.map((r) => r._id.toString());
      assert.ok(returnedIds.includes(activeChunk1Id.toString()));
      assert.ok(returnedIds.includes(activeChunk2Id.toString()));
      assert.ok(!returnedIds.includes(staleGenChunkId.toString()), "Stale generation chunk must be excluded");
      assert.ok(results[0].score > 0, "Score must be positive");
    });

    test("explicit document filter restricts retrieval to specified document only", async () => {
      let filteredDocId: any = undefined;
      const mockChunkModel: any = {
        find: (filter: any) => {
          filteredDocId = filter.documentId;
          return {
            select: () => ({
              sort: () => ({
                limit: () => ({
                  lean: async () => [
                    {
                      _id: new Types.ObjectId(),
                      documentId: docAId,
                      generationId: chunkGenA,
                      chunkIndex: 0,
                      content: "Only document A content financial",
                    },
                  ],
                }),
              }),
            }),
          };
        },
      };

      const mockDocModel: any = {
        find: () => ({
          select: () => ({
            lean: async () => [
              {
                _id: docAId,
                displayName: "Document A",
                isDeleted: false,
                activeChunkGenerationId: chunkGenA,
              },
            ],
          }),
        }),
      };

      const service = new LocalBM25SearchService({}, {
        documentChunkModel: mockChunkModel,
        documentModel: mockDocModel,
      });

      const results = await service.executeLexicalSearch({
        query: "financial",
        limit: 5,
        filter: {
          userId: testUserId,
          documentId: docAId,
          generationId: chunkGenA,
        },
      });

      assert.strictEqual(filteredDocId.toString(), docAId.toString());
      assert.strictEqual(results.length, 1);
      assert.strictEqual(results[0].documentId.toString(), docAId.toString());
    });
  });

  describe("5. Deterministic Tie-Breaking", () => {
    test("tied scores break deterministically by documentId, chunkIndex, and _id", async () => {
      const id1 = new Types.ObjectId("000000000000000000000001");
      const id2 = new Types.ObjectId("000000000000000000000002");
      const id3 = new Types.ObjectId("000000000000000000000003");

      // Identical content => identical BM25 score
      const candidateChunks = [
        {
          _id: id3,
          documentId: docAId,
          generationId: chunkGenA,
          chunkIndex: 1,
          content: "Identical keyword text match",
        },
        {
          _id: id1,
          documentId: docAId,
          generationId: chunkGenA,
          chunkIndex: 0,
          content: "Identical keyword text match",
        },
        {
          _id: id2,
          documentId: docBId,
          generationId: chunkGenB,
          chunkIndex: 0,
          content: "Identical keyword text match",
        },
      ];

      const mockChunkModel: any = {
        find: () => ({
          select: () => ({
            sort: () => ({
              limit: () => ({
                lean: async () => candidateChunks,
              }),
            }),
          }),
        }),
      };

      const mockDocModel: any = {
        find: () => ({
          select: () => ({
            lean: async () => [
              { _id: docAId, displayName: "Doc A", isDeleted: false, activeChunkGenerationId: chunkGenA },
              { _id: docBId, displayName: "Doc B", isDeleted: false, activeChunkGenerationId: chunkGenB },
            ],
          }),
        }),
      };

      const service = new LocalBM25SearchService({}, {
        documentChunkModel: mockChunkModel,
        documentModel: mockDocModel,
      });

      const results = await service.executeLexicalSearch({
        query: "keyword",
        limit: 10,
        filter: { userId: testUserId },
      });

      assert.strictEqual(results.length, 3);
      // All scores are identical
      assert.strictEqual(results[0].score, results[1].score);
      assert.strictEqual(results[1].score, results[2].score);

      // docAId comes before docBId (lexicographically or sorted)
      // Among docA: chunkIndex 0 before chunkIndex 1
      const docCmp = docAId.toString().localeCompare(docBId.toString());
      if (docCmp < 0) {
        assert.strictEqual(results[0]._id.toString(), id1.toString(), "docA chunkIndex 0 first");
        assert.strictEqual(results[1]._id.toString(), id3.toString(), "docA chunkIndex 1 second");
        assert.strictEqual(results[2]._id.toString(), id2.toString(), "docB third");
      } else {
        assert.strictEqual(results[0]._id.toString(), id2.toString(), "docB first");
        assert.strictEqual(results[1]._id.toString(), id1.toString(), "docA chunkIndex 0 second");
        assert.strictEqual(results[2]._id.toString(), id3.toString(), "docA chunkIndex 1 third");
      }
    });
  });
});
