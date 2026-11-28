import mongoose, { type PipelineStage } from "mongoose";
import { env } from "../../config/env.js";
import { DocumentChunk } from "../document-chunks/document-chunk.model.js";
import {
  type LexicalSearchPipelineOptions,
  type RawLexicalSearchResult,
  AtlasSearchIndexNotFoundError,
  AtlasSearchUnavailableError,
  AtlasSearchExecutionError,
} from "./search.types.js";

/**
 * Builds the authoritative MongoDB Atlas Search aggregation pipeline for lexical BM25 retrieval.
 * Guarantees pre-filtering on indexed fields (userId, documentId, generationId),
 * joins active chunk generation and document metadata, excludes soft-deleted docs,
 * and enforces deterministic sort ordering.
 */
export function buildLexicalSearchPipeline(
  options: LexicalSearchPipelineOptions
): PipelineStage[] {
  const { indexName, query, limit, filter } = options;

  // Strict tenant isolation guard
  if (!filter.userId || !mongoose.isValidObjectId(filter.userId)) {
    throw new Error("LexicalSearchPipeline: filter.userId is required and must be a valid ObjectId");
  }

  if (!query || typeof query !== "string" || query.trim().length === 0) {
    throw new Error("LexicalSearchPipeline: query is required and cannot be empty");
  }

  if (!indexName || typeof indexName !== "string" || indexName.trim().length === 0) {
    throw new Error("LexicalSearchPipeline: indexName is required and cannot be empty");
  }

  if (!limit || typeof limit !== "number" || limit <= 0) {
    throw new Error("LexicalSearchPipeline: limit must be a positive integer");
  }

  const filterClauses: Record<string, unknown>[] = [
    {
      equals: {
        path: "userId",
        value: filter.userId,
      },
    },
  ];

  if (filter.documentId !== undefined) {
    if (typeof filter.documentId === "object" && "$in" in filter.documentId) {
      filterClauses.push({
        in: {
          path: "documentId",
          value: filter.documentId.$in,
        },
      });
    } else {
      filterClauses.push({
        equals: {
          path: "documentId",
          value: filter.documentId,
        },
      });
    }
  }

  if (filter.generationId !== undefined) {
    if (typeof filter.generationId === "object" && "$in" in filter.generationId) {
      filterClauses.push({
        in: {
          path: "generationId",
          value: filter.generationId.$in,
        },
      });
    } else {
      filterClauses.push({
        equals: {
          path: "generationId",
          value: filter.generationId,
        },
      });
    }
  }

  const pipeline: PipelineStage[] = [
    // 1. Core Atlas Search stage with BM25 scoring on persisted text field "content"
    {
      $search: {
        index: indexName,
        compound: {
          must: [
            {
              text: {
                query: query.trim(),
                path: "content",
              },
            },
          ],
          filter: filterClauses,
        },
      },
    } as unknown as PipelineStage,

    // 2. Attach BM25 search score
    {
      $set: {
        score: { $meta: "searchScore" },
      },
    },

    // 3. Bound candidate limit before joins
    {
      $limit: limit,
    },

    // 4. Secure active chunk generation lookup: verify generation still has status ACTIVE and matches tenant/document
    {
      $lookup: {
        from: "chunk_generations",
        let: {
          cgId: "$generationId",
          dId: "$documentId",
          uId: "$userId",
        },
        pipeline: [
          {
            $match: {
              $expr: {
                $and: [
                  { $eq: ["$generationId", "$$cgId"] },
                  { $eq: ["$documentId", "$$dId"] },
                  { $eq: ["$userId", "$$uId"] },
                  { $eq: ["$status", "active"] },
                ],
              },
            },
          },
          {
            $project: {
              _id: 1,
              status: 1,
            },
          },
        ],
        as: "activeChunkGen",
      },
    },
    {
      $unwind: {
        path: "$activeChunkGen",
        preserveNullAndEmptyArrays: false,
      },
    },

    // 5. Secure document lookup: join and independently validate tenant, documentId, isDeleted, and activeChunkGenerationId
    {
      $lookup: {
        from: "documents",
        let: {
          dId: "$documentId",
          uId: "$userId",
          cgId: "$generationId",
        },
        pipeline: [
          {
            $match: {
              $expr: {
                $and: [
                  { $eq: ["$_id", "$$dId"] },
                  { $eq: ["$userId", "$$uId"] },
                  { $eq: ["$isDeleted", false] },
                  { $eq: ["$activeChunkGenerationId", "$$cgId"] },
                ],
              },
            },
          },
          {
            $project: {
              originalName: 1,
              displayName: 1,
              isDeleted: 1,
            },
          },
        ],
        as: "doc",
      },
    },
    {
      $unwind: {
        path: "$doc",
        preserveNullAndEmptyArrays: false,
      },
    },
    // Exclude soft-deleted documents (defense in depth)
    {
      $match: {
        "doc.isDeleted": false,
      },
    },

    // 6. Deterministic ordering: score descending, then documentId, chunkIndex, _id
    {
      $sort: {
        score: -1,
        documentId: 1,
        chunkIndex: 1,
        _id: 1,
      },
    },

    // 7. Safe projection: exclude internal fields, include content, page info, metadata
    {
      $project: {
        _id: 1,
        documentId: 1,
        generationId: 1,
        chunkIndex: 1,
        content: 1,
        pageStart: 1,
        pageEnd: 1,
        pageNumber: 1,
        metadata: 1,
        score: 1,
        doc: 1,
      },
    },
  ];

  return pipeline;
}

export class AtlasLexicalSearchService {
  private readonly defaultIndexName: string;

  constructor(indexName?: string) {
    this.defaultIndexName =
      indexName ?? env.ATLAS_SEARCH_INDEX_NAME ?? "search_index_document_chunks";
  }

  public getIndexName(): string {
    return this.defaultIndexName;
  }

  /**
   * Executes lexical BM25 search aggregation on the DocumentChunk collection.
   * Gracefully classifies Atlas Search errors (missing index, unsupported stage).
   */
  public async executeLexicalSearch(
    options: LexicalSearchPipelineOptions
  ): Promise<RawLexicalSearchResult[]> {
    const pipeline = buildLexicalSearchPipeline(options);

    try {
      const results = await DocumentChunk.aggregate<RawLexicalSearchResult>(
        pipeline
      ).exec();

      return results;
    } catch (err: unknown) {
      const errMsg = (err as Error)?.message ?? "";
      const errCode = (err as { code?: number })?.code;
      const errCodeName = (err as { codeName?: string })?.codeName;

      // Classify missing index in Atlas
      if (
        errCodeName === "IndexNotFound" ||
        errCode === 6046200 ||
        errMsg.includes("Search index") ||
        errMsg.includes("IndexNotFound") ||
        (errMsg.includes("not found") && errMsg.toLowerCase().includes("index"))
      ) {
        throw new AtlasSearchIndexNotFoundError(options.indexName);
      }

      // Classify unsupported stage (e.g. non-Atlas environment)
      if (
        errCode === 40324 ||
        errMsg.includes("Unrecognized pipeline stage name: '$search'") ||
        (errMsg.includes("$search") && errMsg.toLowerCase().includes("unrecognized"))
      ) {
        throw new AtlasSearchUnavailableError(
          `MongoDB Atlas Search is not available: ${errMsg}`
        );
      }

      throw new AtlasSearchExecutionError(errMsg);
    }
  }
}

export const atlasLexicalSearchService = new AtlasLexicalSearchService();
