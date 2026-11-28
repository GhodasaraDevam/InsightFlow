import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { Types } from "mongoose";
import {
  buildLexicalSearchPipeline,
  AtlasLexicalSearchService,
} from "../src/modules/search/lexical-search.service.js";
import {
  AtlasSearchIndexNotFoundError,
  AtlasSearchUnavailableError,
  AtlasSearchExecutionError,
} from "../src/modules/search/search.types.js";
import { DocumentChunk } from "../src/modules/document-chunks/document-chunk.model.js";

describe("Phase 4.9: Atlas Search BM25 Lexical Retrieval Tests", () => {
  const testUserId = new Types.ObjectId();
  const testDocId = new Types.ObjectId();
  const testDocId2 = new Types.ObjectId();
  const testGenId = "chunk-gen-bm25-test";
  const testGenId2 = "chunk-gen-bm25-test-2";
  const indexName = "search_index_document_chunks";

  test("1. Builds strict Atlas Search pipeline with BM25 text search on 'content' and tenant filter", () => {
    const pipeline = buildLexicalSearchPipeline({
      indexName,
      query: "termination notice period",
      limit: 20,
      filter: {
        userId: testUserId,
      },
    });

    assert.ok(Array.isArray(pipeline));
    assert.strictEqual(pipeline.length, 10);

    // Stage 0: $search
    const searchStage = (pipeline[0] as any).$search;
    assert.ok(searchStage);
    assert.strictEqual(searchStage.index, indexName);
    assert.deepStrictEqual(searchStage.compound.must, [
      {
        text: {
          query: "termination notice period",
          path: "content",
        },
      },
    ]);
    assert.deepStrictEqual(searchStage.compound.filter, [
      {
        equals: {
          path: "userId",
          value: testUserId,
        },
      },
    ]);

    // Stage 1: $set searchScore
    assert.deepStrictEqual((pipeline[1] as any).$set, {
      score: { $meta: "searchScore" },
    });

    // Stage 2: $limit
    assert.deepStrictEqual((pipeline[2] as any).$limit, 20);

    // Stage 3: $lookup on chunk_generations
    const cgLookup = (pipeline[3] as any).$lookup;
    assert.strictEqual(cgLookup.from, "chunk_generations");
    assert.strictEqual(cgLookup.as, "activeChunkGen");

    // Stage 4: $unwind activeChunkGen
    assert.strictEqual((pipeline[4] as any).$unwind.path, "$activeChunkGen");

    // Stage 5: $lookup on documents
    const docLookup = (pipeline[5] as any).$lookup;
    assert.strictEqual(docLookup.from, "documents");
    assert.strictEqual(docLookup.as, "doc");

    // Stage 6: $unwind doc
    assert.strictEqual((pipeline[6] as any).$unwind.path, "$doc");

    // Stage 7: $match isDeleted false
    assert.deepStrictEqual((pipeline[7] as any).$match, {
      "doc.isDeleted": false,
    });

    // Stage 8: $sort
    assert.deepStrictEqual((pipeline[8] as any).$sort, {
      score: -1,
      documentId: 1,
      chunkIndex: 1,
      _id: 1,
    });

    // Stage 9: $project
    const project = (pipeline[9] as any).$project;
    assert.strictEqual(project._id, 1);
    assert.strictEqual(project.documentId, 1);
    assert.strictEqual(project.generationId, 1);
    assert.strictEqual(project.chunkIndex, 1);
    assert.strictEqual(project.content, 1);
    assert.strictEqual(project.score, 1);
  });

  test("2. Supports single document and single generation filtering via 'equals'", () => {
    const pipeline = buildLexicalSearchPipeline({
      indexName,
      query: "confidentiality obligation",
      limit: 10,
      filter: {
        userId: testUserId,
        documentId: testDocId,
        generationId: testGenId,
      },
    });

    const searchStage = (pipeline[0] as any).$search;
    const filters = searchStage.compound.filter;

    assert.strictEqual(filters.length, 3);
    assert.deepStrictEqual(filters[0], { equals: { path: "userId", value: testUserId } });
    assert.deepStrictEqual(filters[1], { equals: { path: "documentId", value: testDocId } });
    assert.deepStrictEqual(filters[2], { equals: { path: "generationId", value: testGenId } });
  });

  test("3. Supports multi-document and multi-generation filtering via 'in'", () => {
    const pipeline = buildLexicalSearchPipeline({
      indexName,
      query: "governing law",
      limit: 15,
      filter: {
        userId: testUserId,
        documentId: { $in: [testDocId, testDocId2] },
        generationId: { $in: [testGenId, testGenId2] },
      },
    });

    const searchStage = (pipeline[0] as any).$search;
    const filters = searchStage.compound.filter;

    assert.strictEqual(filters.length, 3);
    assert.deepStrictEqual(filters[0], { equals: { path: "userId", value: testUserId } });
    assert.deepStrictEqual(filters[1], { in: { path: "documentId", value: [testDocId, testDocId2] } });
    assert.deepStrictEqual(filters[2], { in: { path: "generationId", value: [testGenId, testGenId2] } });
  });

  test("4. Enforces mandatory validation guards for userId, query, indexName, and limit", () => {
    // Missing / invalid userId
    assert.throws(
      () =>
        buildLexicalSearchPipeline({
          indexName,
          query: "hello",
          limit: 10,
          filter: { userId: "invalid-id" as any },
        }),
      /valid ObjectId/
    );

    // Empty query
    assert.throws(
      () =>
        buildLexicalSearchPipeline({
          indexName,
          query: "   ",
          limit: 10,
          filter: { userId: testUserId },
        }),
      /cannot be empty/
    );

    // Empty indexName
    assert.throws(
      () =>
        buildLexicalSearchPipeline({
          indexName: "",
          query: "hello",
          limit: 10,
          filter: { userId: testUserId },
        }),
      /indexName is required/
    );

    // Non-positive limit
    assert.throws(
      () =>
        buildLexicalSearchPipeline({
          indexName,
          query: "hello",
          limit: 0,
          filter: { userId: testUserId },
        }),
      /positive integer/
    );
  });

  test("5. Classifies missing Atlas Search index as AtlasSearchIndexNotFoundError (HTTP 503)", async () => {
    const service = new AtlasLexicalSearchService("search_index_document_chunks");

    const originalAggregate = DocumentChunk.aggregate;
    try {
      (DocumentChunk as any).aggregate = () => ({
        exec: async () => {
          const err = new Error("IndexNotFound: search index 'search_index_document_chunks' does not exist");
          (err as any).codeName = "IndexNotFound";
          (err as any).code = 6046200;
          throw err;
        },
      });

      await assert.rejects(
        async () => {
          await service.executeLexicalSearch({
            indexName: "search_index_document_chunks",
            query: "test query",
            limit: 10,
            filter: { userId: testUserId },
          });
        },
        (err: any) => {
          assert.ok(err instanceof AtlasSearchIndexNotFoundError);
          assert.strictEqual(err.statusCode, 503);
          assert.ok(err.message.includes("search_index_document_chunks"));
          return true;
        }
      );
    } finally {
      DocumentChunk.aggregate = originalAggregate;
    }
  });

  test("6. Classifies unrecognized $search stage as AtlasSearchUnavailableError (HTTP 503)", async () => {
    const service = new AtlasLexicalSearchService();

    const originalAggregate = DocumentChunk.aggregate;
    try {
      (DocumentChunk as any).aggregate = () => ({
        exec: async () => {
          const err = new Error("Unrecognized pipeline stage name: '$search'");
          (err as any).code = 40324;
          throw err;
        },
      });

      await assert.rejects(
        async () => {
          await service.executeLexicalSearch({
            indexName: "search_index_document_chunks",
            query: "test query",
            limit: 10,
            filter: { userId: testUserId },
          });
        },
        (err: any) => {
          assert.ok(err instanceof AtlasSearchUnavailableError);
          assert.strictEqual(err.statusCode, 503);
          assert.ok(err.message.includes("not available"));
          return true;
        }
      );
    } finally {
      DocumentChunk.aggregate = originalAggregate;
    }
  });

  test("7. Classifies generic database execution error as AtlasSearchExecutionError (HTTP 500)", async () => {
    const service = new AtlasLexicalSearchService();

    const originalAggregate = DocumentChunk.aggregate;
    try {
      (DocumentChunk as any).aggregate = () => ({
        exec: async () => {
          throw new Error("Connection pool exhausted during aggregation");
        },
      });

      await assert.rejects(
        async () => {
          await service.executeLexicalSearch({
            indexName: "search_index_document_chunks",
            query: "test query",
            limit: 10,
            filter: { userId: testUserId },
          });
        },
        (err: any) => {
          assert.ok(err instanceof AtlasSearchExecutionError);
          assert.strictEqual(err.statusCode, 500);
          assert.ok(err.message.includes("Connection pool exhausted"));
          return true;
        }
      );
    } finally {
      DocumentChunk.aggregate = originalAggregate;
    }
  });
});
