import { env } from "../../config/env.js";
import {
  type EmbeddingProfile,
  EmbeddingConfigurationError,
} from "./embedding.types.js";

export interface PipelineVersionOptions {
  version?: string;
  prepVersion?: string;
  textNormalization?: string;
  vectorNormalization?: string;
}

/**
 * Builds an immutable, deterministic embedding profile identity.
 * Changing provider, model, dimensions, preparation version, or normalization produces a distinct profile ID.
 */
export function buildEmbeddingProfileId(
  provider: string,
  model: string,
  dimensions: number,
  versionOrOptions: string | PipelineVersionOptions
): string {
  const normProvider = provider.toLowerCase().trim();
  const normModel = model.toLowerCase().trim();

  let normVersion: string;
  if (typeof versionOrOptions === "string") {
    normVersion = versionOrOptions.toLowerCase().trim();
  } else {
    const baseVersion = (versionOrOptions.version ?? "v1").toLowerCase().trim();
    const prep = (versionOrOptions.prepVersion ?? "v1").toLowerCase().trim();
    const textNorm = (versionOrOptions.textNormalization ?? "exact").toLowerCase().trim();
    const vecNorm = (versionOrOptions.vectorNormalization ?? "none").toLowerCase().trim();

    if (prep === "v1" && textNorm === "exact" && vecNorm === "none") {
      normVersion = baseVersion;
    } else {
      normVersion = `${baseVersion}_prep-${prep}_text-${textNorm}_vec-${vecNorm}`;
    }
  }

  if (!normProvider) {
    throw new EmbeddingConfigurationError("Embedding provider cannot be empty");
  }
  if (!normModel) {
    throw new EmbeddingConfigurationError("Embedding model cannot be empty");
  }
  if (!dimensions || dimensions <= 0 || !Number.isInteger(dimensions)) {
    throw new EmbeddingConfigurationError(
      `Embedding dimensions must be a positive integer, received: ${dimensions}`
    );
  }
  if (!normVersion) {
    throw new EmbeddingConfigurationError("Embedding profile version cannot be empty");
  }

  return `${normProvider}:${normModel}:${dimensions}:${normVersion}`;
}

const SUPPORTED_EMBEDDING_PROVIDERS = new Set(["openai", "mock", "ollama"]);

/**
 * Parses an embedding profile ID into its constituent components.
 * Supports model identifiers containing ':' (e.g. OpenRouter ':free' suffixes)
 * by reading provider from the first segment, version from the last segment,
 * dimensions from the second-to-last segment, and joining all middle segments
 * to reconstruct the complete model identifier.
 */
export function parseEmbeddingProfileId(profileId: string): EmbeddingProfile {
  if (!profileId || typeof profileId !== "string") {
    throw new EmbeddingConfigurationError(
      `Invalid profileId: expected non-empty string, received: ${profileId}`
    );
  }

  const parts = profileId.split(":");
  if (parts.length < 4) {
    throw new EmbeddingConfigurationError(
      `Malformed embedding profileId '${profileId}'. Expected format 'provider:model:dimensions:version'`
    );
  }

  const provider = parts[0];
  const version = parts[parts.length - 1];
  const dimsStr = parts[parts.length - 2];
  const model = parts.slice(1, parts.length - 2).join(":");

  if (!provider || provider !== provider.trim() || !SUPPORTED_EMBEDDING_PROVIDERS.has(provider.toLowerCase())) {
    throw new EmbeddingConfigurationError(
      `Unsupported embedding provider '${provider}' in embedding profileId '${profileId}'`
    );
  }

  if (!model || model.trim().length === 0) {
    throw new EmbeddingConfigurationError(
      `Empty model identifier in embedding profileId '${profileId}'`
    );
  }

  if (!/^\d+$/.test(dimsStr)) {
    throw new EmbeddingConfigurationError(
      `Invalid dimensions '${dimsStr}' in embedding profileId '${profileId}'`
    );
  }

  const dimensions = Number.parseInt(dimsStr, 10);
  if (!Number.isSafeInteger(dimensions) || dimensions <= 0) {
    throw new EmbeddingConfigurationError(
      `Invalid dimensions '${dimsStr}' in embedding profileId '${profileId}'`
    );
  }

  if (!version || version.trim().length === 0 || version !== version.trim()) {
    throw new EmbeddingConfigurationError(
      `Missing or invalid version '${version}' in embedding profileId '${profileId}'`
    );
  }

  return {
    provider,
    model,
    dimensions,
    version,
    profileId,
  };
}

/**
 * Resolves an Ollama embedding profile.
 * Distinguishes Ollama Nomic 768-dimensional embeddings from OpenAI profiles.
 */
export function getOllamaEmbeddingProfile(options?: {
  model?: string;
  dimensions?: number;
  version?: string;
}): EmbeddingProfile {
  const model =
    options?.model ??
    (env.EMBEDDING_PROVIDER === "ollama" && env.EMBEDDING_MODEL !== "text-embedding-3-small"
      ? env.EMBEDDING_MODEL
      : "nomic-embed-text");
  const dimensions =
    options?.dimensions ??
    (env.EMBEDDING_PROVIDER === "ollama" && env.EMBEDDING_DIMENSIONS !== 1536
      ? env.EMBEDDING_DIMENSIONS
      : 768);
  const version = options?.version ?? env.EMBEDDING_PROFILE_VERSION ?? "v1";
  const profileId = buildEmbeddingProfileId("ollama", model, dimensions, version);

  return {
    provider: "ollama",
    model,
    dimensions,
    version,
    profileId,
  };
}

/**
 * Returns the application-default embedding profile derived from validated environment configuration.
 */
export function getDefaultEmbeddingProfile(): EmbeddingProfile {
  const provider = env.EMBEDDING_PROVIDER;
  let model = env.EMBEDDING_MODEL;
  let dimensions = env.EMBEDDING_DIMENSIONS;
  const version = env.EMBEDDING_PROFILE_VERSION;

  if (provider === "ollama") {
    if (model === "text-embedding-3-small") {
      model = "nomic-embed-text";
    }
    if (dimensions === 1536) {
      dimensions = 768;
    }
  }

  const profileId = buildEmbeddingProfileId(provider, model, dimensions, version);

  return {
    provider,
    model,
    dimensions,
    version,
    profileId,
  };
}

/**
 * Asserts that two embedding profiles are byte-for-byte identical.
 * Incompatible profiles must not mix vectors.
 */
export function assertEmbeddingProfilesMatch(
  expected: EmbeddingProfile,
  actual: EmbeddingProfile
): void {
  if (expected.profileId !== actual.profileId) {
    throw new EmbeddingConfigurationError(
      `Embedding profile mismatch: expected '${expected.profileId}', got '${actual.profileId}'`
    );
  }
}

/**
 * Bijectively sanitizes an embedding profile ID for safe use as a MongoDB object key.
 * Escapes '%' as '%25' and '.' as '%2E' to prevent MongoDB dot-notation subpath splitting
 * while guaranteeing zero key collisions.
 */
export function sanitizeProfileKey(profileId: string): string {
  return profileId.replace(/%/g, "%25").replace(/\./g, "%2E");
}

/**
 * Reverses the bijective profile key sanitization.
 */
export function desanitizeProfileKey(key: string): string {
  return key.replace(/%2E/g, ".").replace(/%25/g, "%");
}
