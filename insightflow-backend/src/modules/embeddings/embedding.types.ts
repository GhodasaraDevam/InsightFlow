export interface EmbeddingVectorResult {
  index: number;
  embedding: number[];
}

export interface EmbeddingUsage {
  promptTokens?: number;
  totalTokens?: number;
}

export interface EmbeddingResult {
  vectors: EmbeddingVectorResult[];
  model: string;
  usage?: EmbeddingUsage;
}

export interface EmbeddingInputParams {
  texts: string[];
  model: string;
  dimensions?: number;
  user?: string;
  inputType?: "document" | "query";
}

export interface IEmbeddingProvider {
  readonly providerName: string;
  embed(params: EmbeddingInputParams, signal?: AbortSignal): Promise<EmbeddingResult>;
}

export interface EmbeddingProfile {
  provider: string;
  model: string;
  dimensions: number;
  version: string;
  profileId: string;
}

export interface PreparedChunkInput {
  chunkIndex: number;
  chunkId: string;
  text: string;
  inputHash: string;
  tokenCountEstimated: number;
}

// Error Hierarchy
export class EmbeddingError extends Error {
  public readonly isPermanent: boolean;
  public readonly isRetryable: boolean;

  constructor(message: string, isPermanent = false, isRetryable = false) {
    super(message);
    this.name = "EmbeddingError";
    this.isPermanent = isPermanent;
    this.isRetryable = isRetryable;
    Object.setPrototypeOf(this, new.target.prototype);
  }
}

export class EmbeddingRateLimitError extends EmbeddingError {
  public readonly retryAfterMs?: number;

  constructor(message: string, retryAfterMs?: number) {
    super(message, false, true);
    this.name = "EmbeddingRateLimitError";
    this.retryAfterMs = retryAfterMs;
    Object.setPrototypeOf(this, new.target.prototype);
  }
}

export class EmbeddingTransientError extends EmbeddingError {
  constructor(message: string) {
    super(message, false, true);
    this.name = "EmbeddingTransientError";
    Object.setPrototypeOf(this, new.target.prototype);
  }
}

export class EmbeddingConfigurationError extends EmbeddingError {
  constructor(message: string) {
    super(message, true, false);
    this.name = "EmbeddingConfigurationError";
    Object.setPrototypeOf(this, new.target.prototype);
  }
}

export class EmbeddingOutputValidationError extends EmbeddingError {
  constructor(message: string) {
    super(message, true, false);
    this.name = "EmbeddingOutputValidationError";
    Object.setPrototypeOf(this, new.target.prototype);
  }
}

export class EmbeddingConflictError extends EmbeddingError {
  constructor(message: string) {
    super(message, true, false);
    this.name = "EmbeddingConflictError";
    Object.setPrototypeOf(this, new.target.prototype);
  }
}

export class EmbeddingCompletenessError extends EmbeddingError {
  constructor(message: string) {
    super(message, true, false);
    this.name = "EmbeddingCompletenessError";
    Object.setPrototypeOf(this, new.target.prototype);
  }
}

export class EmbeddingLineageMismatchError extends EmbeddingError {
  constructor(message: string) {
    super(message, true, false);
    this.name = "EmbeddingLineageMismatchError";
    Object.setPrototypeOf(this, new.target.prototype);
  }
}

export class EmbeddingStaleChunkGenerationError extends EmbeddingError {
  constructor(message: string) {
    super(message, true, false);
    this.name = "EmbeddingStaleChunkGenerationError";
    Object.setPrototypeOf(this, new.target.prototype);
  }
}
