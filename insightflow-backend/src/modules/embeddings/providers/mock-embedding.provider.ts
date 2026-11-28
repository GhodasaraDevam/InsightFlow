import crypto from "node:crypto";
import {
  type IEmbeddingProvider,
  type EmbeddingInputParams,
  type EmbeddingResult,
  type EmbeddingVectorResult,
  EmbeddingRateLimitError,
  EmbeddingTransientError,
  EmbeddingConfigurationError,
} from "../embedding.types.js";

export interface MockEmbeddingProviderOptions {
  failWithRateLimit?: boolean;
  failWithTransient?: boolean;
  failWithConfigError?: boolean;
  failWithWrongDimensions?: boolean;
  failWithNonFiniteValue?: boolean;
  failWithMissingVector?: boolean;
  failWithIndexMismatch?: boolean;
  delayMs?: number;
}

/**
 * Deterministically generates an L2-normalized pseudo-vector of given dimensions from text.
 */
export function generateDeterministicVector(text: string, dimensions: number): number[] {
  const hash = crypto.createHash("sha256").update(text, "utf8").digest();
  const vector: number[] = new Array(dimensions);

  // Generate pseudo-random values seeded by hash bytes
  let norm = 0;
  for (let i = 0; i < dimensions; i++) {
    const byteIndex = i % hash.length;
    const byteVal = hash[byteIndex];
    // Map to [-1.0, 1.0] with variation across dimensions
    const val = Math.sin((byteVal + i * 31) * 0.1);
    vector[i] = val;
    norm += val * val;
  }

  // L2-normalize
  const l2 = Math.sqrt(norm) || 1;
  for (let i = 0; i < dimensions; i++) {
    vector[i] = Math.round((vector[i] / l2) * 1e6) / 1e6;
  }

  return vector;
}

export class MockEmbeddingProvider implements IEmbeddingProvider {
  public readonly providerName = "mock";
  private options: MockEmbeddingProviderOptions;

  constructor(options: MockEmbeddingProviderOptions = {}) {
    this.options = { ...options };
  }

  public setOptions(options: MockEmbeddingProviderOptions): void {
    this.options = { ...this.options, ...options };
  }

  public resetOptions(): void {
    this.options = {};
  }

  public async embed(
    params: EmbeddingInputParams,
    signal?: AbortSignal
  ): Promise<EmbeddingResult> {
    if (signal?.aborted) {
      throw new Error("Embedding request was aborted before start");
    }

    if (this.options.delayMs && this.options.delayMs > 0) {
      await new Promise((resolve, reject) => {
        const timer = setTimeout(resolve, this.options.delayMs);
        signal?.addEventListener("abort", () => {
          clearTimeout(timer);
          reject(new Error("Embedding request aborted during delay"));
        });
      });
    }

    if (this.options.failWithRateLimit) {
      throw new EmbeddingRateLimitError("Mock OpenAI HTTP 429: Rate limit exceeded", 500);
    }

    if (this.options.failWithTransient) {
      throw new EmbeddingTransientError("Mock OpenAI HTTP 503: Service Unavailable");
    }

    if (this.options.failWithConfigError) {
      throw new EmbeddingConfigurationError("Mock OpenAI HTTP 401: Invalid API Key");
    }

    const dimensions = params.dimensions ?? 1536;

    if (this.options.failWithWrongDimensions) {
      const wrongDims = dimensions - 1;
      const vectors: EmbeddingVectorResult[] = params.texts.map((text, idx) => ({
        index: idx,
        embedding: generateDeterministicVector(text, wrongDims),
      }));
      return { vectors, model: params.model };
    }

    if (this.options.failWithNonFiniteValue) {
      const vectors: EmbeddingVectorResult[] = params.texts.map((text, idx) => {
        const v = generateDeterministicVector(text, dimensions);
        v[0] = Number.NaN;
        return { index: idx, embedding: v };
      });
      return { vectors, model: params.model };
    }

    if (this.options.failWithMissingVector && params.texts.length > 1) {
      const vectors: EmbeddingVectorResult[] = params.texts.slice(1).map((text, idx) => ({
        index: idx + 1,
        embedding: generateDeterministicVector(text, dimensions),
      }));
      return { vectors, model: params.model };
    }

    if (this.options.failWithIndexMismatch && params.texts.length > 1) {
      const vectors: EmbeddingVectorResult[] = params.texts.map((text, idx) => ({
        index: params.texts.length - 1 - idx, // Reversed index
        embedding: generateDeterministicVector(text, dimensions),
      }));
      return { vectors, model: params.model };
    }

    const vectors: EmbeddingVectorResult[] = params.texts.map((text, idx) => ({
      index: idx,
      embedding: generateDeterministicVector(text, dimensions),
    }));

    return {
      vectors,
      model: params.model,
      usage: {
        promptTokens: params.texts.reduce((acc, t) => acc + Math.ceil(t.length / 4), 0),
        totalTokens: params.texts.reduce((acc, t) => acc + Math.ceil(t.length / 4), 0),
      },
    };
  }
}
