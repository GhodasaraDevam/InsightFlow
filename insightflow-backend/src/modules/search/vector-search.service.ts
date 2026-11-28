import mongoose, { type PipelineStage } from "mongoose";
import { env } from "../../config/env.js";
import { DocumentEmbedding } from "../embeddings/document-embedding.model.js";
import {
  type VectorSearchPipelineOptions,
  type RawVectorSearchResult,
  VectorIndexNotFoundError,
  VectorSearchUnavailableError,
  VectorSearchExecutionError,
} from "./search.types.js";

/**
 * Builds the authoritative MongoDB Atlas Vector Search aggregation pipeline.
 * Guarantees pre-filtering on indexed fields (userId, profile, generations, documents),
 * joins text and document metadata, and enforces deterministic sort ordering.
 */
export function buildVectorSearchPipeline(
  options: VectorSearchPipelineOptions
): PipelineStage[] {
  const {
    indexName,
    queryVector,
    topK,
    numCandidates,
    filter,
    minScore = 0.0,
  } = options;

  // Strict tenant isolation guard
  if (!filter.userId || !mongoose.isValidObjectId(filter.userId)) {
    throw new Error("VectorSearchPipeline: filter.userId is required and must be a valid ObjectId");
  }

  if (!filter.embeddingProfileId) {
    throw new Error("VectorSearchPipeline: filter.embeddingProfileId is required");
  }

  const expectedDimensions = env.ATLAS_VECTOR_SEARCH_INDEX_DIMENSIONS ?? 1536;
  if (!Array.isArray(queryVector) || queryVector.length !== expectedDimensions) {
    throw new Error(
      `VectorSearchPipeline: queryVector dimension (${queryVector?.length}) does not match index dimensions (${expectedDimensions})`
    );
  }

  const vectorSearchFilter: Record<string, unknown> = {
    userId: filter.userId,
    embeddingProfileId: filter.embeddingProfileId,
  };

  if (filter.embeddingGenerationId !== undefined) {
    vectorSearchFilter.embeddingGenerationId = filter.embeddingGenerationId;
  }

  if (filter.documentId !== undefined) {
    vectorSearchFilter.documentId = filter.documentId;
  }

  if (filter.chunkGenerationId !== undefined) {
    vectorSearchFilter.chunkGenerationId = filter.chunkGenerationId;
  }

  const pipeline: PipelineStage[] = [
    // 1. Core Atlas Vector Search stage
    {
      $vectorSearch: {
        index: indexName,
        path: "embedding",
        queryVector,
        numCandidates: Math.max(numCandidates, topK),
        limit: topK,
        filter: vectorSearchFilter,
      },
    } as unknown as PipelineStage,

    // 2. Attach vector similarity score
    {
      $set: {
        score: { $meta: "vectorSearchScore" },
      },
    },
  ];

  // 3. Minimum similarity threshold filter
  if (minScore > 0) {
    pipeline.push({
      $match: {
        score: { $gte: minScore },
      },
    });
  }

  // 4. Secure active embedding generation lookup: verify generation still has status ACTIVE and matches profile/lineage
  pipeline.push(
    {
      $lookup: {
        from: "embedding_generations",
        let: {
          egId: "$embeddingGenerationId",
          dId: "$documentId",
          uId: "$userId",
          cgId: "$chunkGenerationId",
          epId: "$embeddingProfileId",
        },
        pipeline: [
          {
            $match: {
              $expr: {
                $and: [
                  { $eq: ["$embeddingGenerationId", "$$egId"] },
                  { $eq: ["$documentId", "$$dId"] },
                  { $eq: ["$userId", "$$uId"] },
                  { $eq: ["$chunkGenerationId", "$$cgId"] },
                  { $eq: ["$embeddingProfileId", "$$epId"] },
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
        as: "activeEmbGen",
      },
    },
    {
      $unwind: {
        path: "$activeEmbGen",
        preserveNullAndEmptyArrays: false,
      },
    }
  );

  // 5. Secure chunk lookup: join and independently validate tenant, document, chunkId, and generationId
  pipeline.push(
    {
      $lookup: {
        from: "document_chunks",
        let: {
          cId: "$chunkId",
          uId: "$userId",
          dId: "$documentId",
          cgId: "$chunkGenerationId",
        },
        pipeline: [
          {
            $match: {
              $expr: {
                $and: [
                  { $eq: ["$_id", "$$cId"] },
                  { $eq: ["$userId", "$$uId"] },
                  { $eq: ["$documentId", "$$dId"] },
                  { $eq: ["$generationId", "$$cgId"] },
                ],
              },
            },
          },
          {
            $project: {
              content: 1,
              pageStart: 1,
              pageEnd: 1,
              pageNumber: 1,
              metadata: 1,
              chunkIndex: 1,
            },
          },
        ],
        as: "chunkDoc",
      },
    },
    {
      $unwind: {
        path: "$chunkDoc",
        preserveNullAndEmptyArrays: false,
      },
    }
  );

  // 5. Secure document lookup: join and independently validate tenant, documentId, isDeleted, and activeChunkGenerationId
  pipeline.push(
    {
      $lookup: {
        from: "documents",
        let: {
          dId: "$documentId",
          uId: "$userId",
          cgId: "$chunkGenerationId",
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
    }
  );

  // 6. Deterministic ordering: primary score descending, ties broken by documentId, chunkIndex, chunkId
  pipeline.push({
    $sort: {
      score: -1,
      documentId: 1,
      chunkIndex: 1,
      chunkId: 1,
    },
  });

  // 7. Safe projection: exclude raw embedding vector, internal hashes, and storage paths
  pipeline.push({
    $project: {
      _id: 1,
      documentId: 1,
      chunkId: 1,
      chunkIndex: 1,
      chunkGenerationId: 1,
      embeddingGenerationId: 1,
      embeddingProfileId: 1,
      score: 1,
      chunkDoc: 1,
      doc: 1,
    },
  });

  return pipeline;
}

export class AtlasVectorSearchService {
  private readonly defaultIndexName: string;

  constructor(indexName?: string) {
    this.defaultIndexName =
      indexName ?? env.ATLAS_VECTOR_SEARCH_INDEX_NAME ?? "vector_index_document_embeddings";
  }

  public getIndexName(): string {
    return this.defaultIndexName;
  }

  public getIndexDimensions(): number {
    return env.ATLAS_VECTOR_SEARCH_INDEX_DIMENSIONS ?? 1536;
  }

  /**
   * Executes vector search aggregation on the DocumentEmbedding collection.
   * Gracefully classifies Atlas Search errors (missing index, unsupported stage).
   */
  public async executeVectorSearch(
    options: VectorSearchPipelineOptions
  ): Promise<RawVectorSearchResult[]> {
    const pipeline = buildVectorSearchPipeline(options);

    try {
      const results = await DocumentEmbedding.aggregate<RawVectorSearchResult>(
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
        errMsg.includes("Vector search index") ||
        errMsg.includes("IndexNotFound") ||
        (errMsg.includes("not found") && errMsg.toLowerCase().includes("index"))
      ) {
        throw new VectorIndexNotFoundError(options.indexName);
      }

      // Classify unsupported stage (e.g. non-Atlas environment)
      if (
        errCode === 40324 ||
        errMsg.includes("Unrecognized pipeline stage name: '$vectorSearch'") ||
        (errMsg.includes("$vectorSearch") && errMsg.toLowerCase().includes("unrecognized"))
      ) {
        throw new VectorSearchUnavailableError(
          `MongoDB Atlas Vector Search is not available: ${errMsg}`
        );
      }

      throw new VectorSearchExecutionError(errMsg);
    }
  }
}

export const atlasVectorSearchService = new AtlasVectorSearchService();
