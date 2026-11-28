import { env } from "../../config/env.js";
import {
  type EmbeddingProfile,
  EmbeddingRateLimitError,
  EmbeddingTransientError,
  EmbeddingConfigurationError,
  EmbeddingOutputValidationError,
} from "../embeddings/embedding.types.js";
import {
  getDefaultEmbeddingProfile,
  parseEmbeddingProfileId,
} from "../embeddings/embedding-profile.js";
import { getEmbeddingProvider } from "../embeddings/providers/embedding-provider.factory.js";
import { estimateTokenCount } from "../embeddings/embedding-input-preparer.js";
import { QueryEmbeddingError } from "./search.types.js";

export interface PreparedQuery {
  rawQuery: string;
  normalizedQuery: string;
  profile: EmbeddingProfile;
  estimatedTokens: number;
}

export interface GeneratedQueryEmbedding {
  query: string;
  vector: number[];
  profile: EmbeddingProfile;
}

export class QueryEmbeddingService {
  constructor(private readonly defaultEngine: "atlas" | "local" = env.RETRIEVAL_ENGINE) {}

  /**
   * Resolves the target embedding profile. If profileId is passed, parses and validates it;
   * otherwise falls back to the application-default embedding profile.
   */
  public resolveProfile(
    profileId?: string,
    engine?: "atlas" | "local"
  ): EmbeddingProfile {
    let profile: EmbeddingProfile;
    if (!profileId || profileId.trim().length === 0) {
      profile = getDefaultEmbeddingProfile();
    } else {
      profile = parseEmbeddingProfileId(profileId.trim());
    }

    const effectiveEngine = engine ?? this.defaultEngine;
    if (effectiveEngine === "atlas") {
      const expectedDimensions = env.ATLAS_VECTOR_SEARCH_INDEX_DIMENSIONS ?? 1536;
      if (profile.dimensions !== expectedDimensions) {
        throw new QueryEmbeddingError(
          `Incompatible embedding profile '${profile.profileId}': dimension is ${profile.dimensions}, but Atlas Vector Search index '${env.ATLAS_VECTOR_SEARCH_INDEX_NAME}' requires exactly ${expectedDimensions} dimensions`,
          400
        );
      }
    }

    return profile;
  }

  /**
   * Applies canonical input validation and preparation to the user query string.
   */
  public prepareQuery(
    query: string,
    profileId?: string,
    engine?: "atlas" | "local"
  ): PreparedQuery {
    if (query === undefined || query === null || typeof query !== "string") {
      throw new QueryEmbeddingError("Query must be a non-empty string", 400);
    }

    const trimmedQuery = query.trim();
    if (trimmedQuery.length === 0) {
      throw new QueryEmbeddingError("Search query cannot be empty or whitespace only", 400);
    }

    if (trimmedQuery.length > env.RETRIEVAL_MAX_QUERY_CHARS) {
      throw new QueryEmbeddingError(
        `Search query exceeds maximum allowed length of ${env.RETRIEVAL_MAX_QUERY_CHARS} characters`,
        400
      );
    }

    const estimatedTokens = estimateTokenCount(trimmedQuery);
    if (estimatedTokens > env.EMBEDDING_MAX_INPUT_TOKENS) {
      throw new QueryEmbeddingError(
        `Search query estimated tokens (${estimatedTokens}) exceeds maximum allowed (${env.EMBEDDING_MAX_INPUT_TOKENS})`,
        400
      );
    }

    const profile = this.resolveProfile(profileId, engine);

    return {
      rawQuery: query,
      normalizedQuery: trimmedQuery,
      profile,
      estimatedTokens,
    };
  }

  /**
   * Generates a single vector embedding for the query text using the resolved profile's provider.
   * Validates vector dimensions and numeric finiteness without persisting the vector.
   */
  public async generateQueryEmbedding(
    query: string,
    profileId?: string,
    signal?: AbortSignal,
    engine?: "atlas" | "local"
  ): Promise<GeneratedQueryEmbedding> {
    const prepared = this.prepareQuery(query, profileId, engine);
    const { normalizedQuery, profile } = prepared;

    const provider = getEmbeddingProvider(profile.provider);

    try {
      const result = await provider.embed(
        {
          texts: [normalizedQuery],
          model: profile.model,
          dimensions: profile.dimensions,
          inputType: "query",
        },
        signal
      );

      if (!result.vectors || !Array.isArray(result.vectors) || result.vectors.length === 0) {
        throw new QueryEmbeddingError("Provider returned no embedding vectors for query", 502);
      }

      const vectorResult = result.vectors[0];
      if (!vectorResult || !Array.isArray(vectorResult.embedding)) {
        throw new QueryEmbeddingError("Provider returned malformed vector for query", 502);
      }

      const vector = vectorResult.embedding;

      // Validate dimensions strictly
      if (vector.length !== profile.dimensions) {
        throw new QueryEmbeddingError(
          `Provider returned vector of dimension ${vector.length}, expected ${profile.dimensions}`,
          502
        );
      }

      // Validate all values are finite numbers (no NaN, Infinity)
      for (let i = 0; i < vector.length; i++) {
        const val = vector[i];
        if (typeof val !== "number" || !Number.isFinite(val)) {
          throw new QueryEmbeddingError(
            `Provider returned non-finite number in query vector at index ${i}: ${val}`,
            502
          );
        }
      }

      return {
        query: normalizedQuery,
        vector,
        profile,
      };
    } catch (err: unknown) {
      if (err instanceof QueryEmbeddingError) {
        throw err;
      }

      if (err instanceof EmbeddingRateLimitError) {
        throw new QueryEmbeddingError(
          `Embedding provider rate limit exceeded: ${err.message}`,
          429
        );
      }

      if (err instanceof EmbeddingTransientError) {
        throw new QueryEmbeddingError(
          `Embedding provider temporarily unavailable: ${err.message}`,
          503
        );
      }

      if (err instanceof EmbeddingConfigurationError) {
        throw new QueryEmbeddingError(
          `Embedding provider configuration error: ${err.message}`,
          500
        );
      }

      if (err instanceof EmbeddingOutputValidationError) {
        throw new QueryEmbeddingError(
          `Embedding provider output validation failed: ${err.message}`,
          502
        );
      }

      const errMsg = (err as Error)?.message ?? "Unknown provider error";
      throw new QueryEmbeddingError(`Failed to generate query embedding: ${errMsg}`, 502);
    }
  }
}

export const queryEmbeddingService = new QueryEmbeddingService();
