import mongoose, { Types } from "mongoose";
import { env } from "../../config/env.js";
import { DocumentModel } from "../documents/document.model.js";
import type { IDocumentDocument } from "../documents/document.types.js";
import { ChunkGeneration } from "../document-chunks/chunk-generation.model.js";
import { ChunkGenerationStatus } from "../document-chunks/chunk-generation.types.js";
import { EmbeddingGeneration } from "../embeddings/embedding-generation.model.js";
import { EmbeddingGenerationStatus } from "../embeddings/embedding-generation.types.js";
import type { EmbeddingProfile } from "../embeddings/embedding.types.js";
import { sanitizeProfileKey } from "../embeddings/embedding-profile.js";
import {
  type ResolvedGenerationsResult,
  type ResolvedActiveGeneration,
  ActiveGenerationResolutionError,
} from "./search.types.js";

export interface ResolveGenerationsParams {
  userId: string | Types.ObjectId;
  profile: EmbeddingProfile;
  documentIds?: string[] | Types.ObjectId[];
  retrievalEngine?: "atlas" | "local";
}

export class ActiveGenerationResolverService {
  constructor(private readonly defaultEngine: "atlas" | "local" = env.RETRIEVAL_ENGINE) {}

  /**
   * Resolves, verifies, and secures active embedding generations for vector search.
   * Enforces strict multitenancy, lineage matching, and active generation status.
   */
  public async resolveActiveGenerations(
    params: ResolveGenerationsParams
  ): Promise<ResolvedGenerationsResult> {
    const { profile } = params;
    const engine = params.retrievalEngine ?? this.defaultEngine;
    const userObjectId =
      typeof params.userId === "string"
        ? new Types.ObjectId(params.userId)
        : params.userId;

    const expectedDimensions = env.ATLAS_VECTOR_SEARCH_INDEX_DIMENSIONS ?? 1536;
    if (engine === "atlas" && profile.dimensions !== expectedDimensions) {
      throw new ActiveGenerationResolutionError(
        `Incompatible embedding profile '${profile.profileId}': dimension is ${profile.dimensions}, but Atlas Vector Search index '${env.ATLAS_VECTOR_SEARCH_INDEX_NAME}' requires exactly ${expectedDimensions} dimensions`,
        400
      );
    }

    const hasExplicitDocFilter =
      Array.isArray(params.documentIds) && params.documentIds.length > 0;

    let targetDocObjectIds: Types.ObjectId[] = [];

    if (hasExplicitDocFilter) {
      if (params.documentIds!.length > env.RETRIEVAL_MAX_DOCUMENTS) {
        throw new ActiveGenerationResolutionError(
          `Cannot search more than ${env.RETRIEVAL_MAX_DOCUMENTS} documents in a single request`,
          400
        );
      }

      // 1. Validate all documentIds are syntactically valid ObjectIds
      for (const id of params.documentIds!) {
        const idStr = typeof id === "string" ? id : id.toString();
        if (!mongoose.isValidObjectId(idStr) || !/^[0-9a-fA-F]{24}$/.test(idStr)) {
          throw new ActiveGenerationResolutionError(
            `Malformed document ID: '${idStr}' is not a valid ObjectId`,
            400
          );
        }
        targetDocObjectIds.push(new Types.ObjectId(idStr));
      }

      // Deduplicate requested IDs
      const uniqueIdStrings = Array.from(new Set(targetDocObjectIds.map((id) => id.toString())));
      targetDocObjectIds = uniqueIdStrings.map((s) => new Types.ObjectId(s));
    }

    // 2. Fetch documents for this tenant (never exposing cross-tenant presence)
    let candidateDocs: IDocumentDocument[];
    if (hasExplicitDocFilter) {
      candidateDocs = await DocumentModel.find({
        _id: { $in: targetDocObjectIds },
        userId: userObjectId,
        isDeleted: false,
      });

      // Strict privacy & security: if any requested document is missing, deleted, or owned
      // by another user, reject immediately with 404 without leaking other tenants' metadata.
      if (candidateDocs.length !== targetDocObjectIds.length) {
        throw new ActiveGenerationResolutionError(
          "One or more requested documents were not found or are not accessible",
          404
        );
      }
    } else {
      // 2b. Unfiltered search across tenant documents:
      // Verify total active document count to guarantee search scope is bounded and not silently truncated
      const activeDocCount = await DocumentModel.countDocuments({
        userId: userObjectId,
        isDeleted: false,
      });

      if (activeDocCount > env.RETRIEVAL_MAX_DOCUMENTS) {
        throw new ActiveGenerationResolutionError(
          `User has ${activeDocCount} active documents, which exceeds the maximum multi-document search limit of ${env.RETRIEVAL_MAX_DOCUMENTS}. Please provide explicit 'documentIds' to scope your search.`,
          400
        );
      }

      candidateDocs = await DocumentModel.find({
        userId: userObjectId,
        isDeleted: false,
      }).limit(env.RETRIEVAL_MAX_DOCUMENTS);

      if (candidateDocs.length === 0) {
        return {
          generations: [],
          activeEmbeddingGenerationIds: [],
          documentIds: [],
          documentMap: new Map(),
        };
      }
      targetDocObjectIds = candidateDocs.map((d) => d._id);
    }

    // 3. Find candidate ACTIVE embedding generations for this user and profile
    const activeGenerations = await EmbeddingGeneration.find({
      userId: userObjectId,
      documentId: { $in: targetDocObjectIds },
      embeddingProfileId: profile.profileId,
      status: EmbeddingGenerationStatus.ACTIVE,
    });

    const activeGenByDocId = new Map<string, typeof activeGenerations[0]>();
    for (const gen of activeGenerations) {
      activeGenByDocId.set(gen.documentId.toString(), gen);
    }

    // If explicit documents were requested, verify every single requested document has an active generation
    if (hasExplicitDocFilter) {
      for (const doc of candidateDocs) {
        const gen = activeGenByDocId.get(doc._id.toString());
        if (!gen) {
          throw new ActiveGenerationResolutionError(
            `Document '${doc.displayName || doc.originalName}' has no active embeddings for profile '${profile.profileId}'`,
            422
          );
        }
      }
    }

    // 4. Lineage and integrity verification for all active generations
    const profileKey = sanitizeProfileKey(profile.profileId);
    const validGenerations: ResolvedActiveGeneration[] = [];
    const validDocMap = new Map<string, { id: string; name: string }>();

    // Batch fetch associated chunk generations to avoid N+1 queries
    const chunkGenIds = activeGenerations.map((g) => g.chunkGenerationId);
    const activeChunkGens = await ChunkGeneration.find({
      generationId: { $in: chunkGenIds },
      documentId: { $in: targetDocObjectIds },
      userId: userObjectId,
      status: ChunkGenerationStatus.ACTIVE,
    });
    const activeChunkGenMap = new Map<string, typeof activeChunkGens[0]>();
    for (const cg of activeChunkGens) {
      activeChunkGenMap.set(`${cg.documentId.toString()}:${cg.generationId}`, cg);
    }

    for (const doc of candidateDocs) {
      const docIdStr = doc._id.toString();
      const embGen = activeGenByDocId.get(docIdStr);
      if (!embGen) {
        continue;
      }

      const docName = doc.displayName || doc.originalName;

      // Verify tenant ownership
      if (embGen.userId.toString() !== userObjectId.toString()) {
        if (hasExplicitDocFilter) {
          throw new ActiveGenerationResolutionError(
            `Tenant ownership mismatch on embedding generation for document '${docName}'`,
            403
          );
        }
        continue;
      }

      // Verify dimensions against profile and Atlas index
      if (
        embGen.dimensions !== profile.dimensions ||
        (engine === "atlas" && embGen.dimensions !== expectedDimensions)
      ) {
        if (hasExplicitDocFilter) {
          const detail =
            engine === "atlas"
              ? `expected ${profile.dimensions}d (index requires ${expectedDimensions}d)`
              : `expected ${profile.dimensions}d`;
          throw new ActiveGenerationResolutionError(
            `Embedding dimension mismatch: document generation has ${embGen.dimensions}d, ${detail}`,
            422
          );
        }
        continue;
      }

      // Verify document active chunk generation lineage
      if (doc.activeChunkGenerationId !== embGen.chunkGenerationId) {
        if (hasExplicitDocFilter) {
          throw new ActiveGenerationResolutionError(
            `Embedding generation lineage mismatch for document '${docName}': active chunk generation is '${doc.activeChunkGenerationId}', embedding generation points to '${embGen.chunkGenerationId}'`,
            422
          );
        }
        continue;
      }

      // Verify DocumentModel activeEmbeddingGenerations mapping
      const mappedGenId =
        doc.activeEmbeddingGenerations instanceof Map
          ? (doc.activeEmbeddingGenerations as Map<string, string>).get(profileKey)
          : (doc.activeEmbeddingGenerations as Record<string, string> | undefined)?.[profileKey];
      if (!mappedGenId || mappedGenId !== embGen.embeddingGenerationId) {
        if (hasExplicitDocFilter) {
          throw new ActiveGenerationResolutionError(
            `Active embedding generation mismatch for document '${docName}': document map records '${mappedGenId ?? "none"}', active generation is '${embGen.embeddingGenerationId}'`,
            422
          );
        }
        continue;
      }

      // Verify associated ChunkGeneration is ACTIVE
      const chunkGenKey = `${docIdStr}:${embGen.chunkGenerationId}`;
      const chunkGen = activeChunkGenMap.get(chunkGenKey);
      if (!chunkGen) {
        if (hasExplicitDocFilter) {
          throw new ActiveGenerationResolutionError(
            `Chunk generation '${embGen.chunkGenerationId}' for document '${docName}' is not active or missing`,
            422
          );
        }
        continue;
      }

      validGenerations.push({
        documentId: doc._id,
        documentName: docName,
        chunkGenerationId: embGen.chunkGenerationId,
        embeddingGenerationId: embGen.embeddingGenerationId,
        embeddingProfileId: embGen.embeddingProfileId,
        dimensions: embGen.dimensions,
      });
      validDocMap.set(docIdStr, { id: docIdStr, name: docName });
    }

    const activeEmbeddingGenerationIds = validGenerations.map(
      (g) => g.embeddingGenerationId
    );
    const validDocIds = validGenerations.map((g) => g.documentId);

    return {
      generations: validGenerations,
      activeEmbeddingGenerationIds,
      documentIds: validDocIds,
      documentMap: validDocMap,
    };
  }
}

export const activeGenerationResolverService =
  new ActiveGenerationResolverService();
