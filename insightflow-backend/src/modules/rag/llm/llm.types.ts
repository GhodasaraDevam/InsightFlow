import { AppError } from "../../../utils/app-error.util.js";

export class LLMError extends AppError {
  constructor(message: string, statusCode = 500) {
    super(message, statusCode);
    this.name = this.constructor.name;
  }
}

export class LLMRateLimitError extends LLMError {
  public readonly retryAfterSeconds?: number;

  constructor(message = "LLM provider rate limit exceeded", retryAfterSeconds?: number) {
    super(message, 429);
    this.retryAfterSeconds = retryAfterSeconds;
  }
}

export class LLMTransientError extends LLMError {
  constructor(message = "LLM provider service temporarily unavailable") {
    super(message, 503);
  }
}

export class LLMTimeoutError extends LLMError {
  constructor(message = "LLM provider request timed out") {
    super(message, 504);
  }
}

export class LLMAbortError extends LLMError {
  constructor(message = "LLM provider request was aborted by caller") {
    super(message, 499);
  }
}

export class LLMConfigurationError extends LLMError {
  constructor(message = "LLM provider configuration or authentication failure") {
    super(message, 500);
  }
}

export class LLMOutputValidationError extends LLMError {
  constructor(message = "LLM provider returned invalid or unparseable output") {
    super(message, 502);
  }
}

export interface LLMGenerateAnswerInput {
  systemPrompt: string;
  userPrompt: string;
  model?: string;
  maxOutputTokens?: number;
  temperature?: number;
  timeoutMs?: number;
  signal?: AbortSignal;
}

export interface LLMGenerateAnswerStreamInput extends LLMGenerateAnswerInput {
  onDelta?: (delta: string) => void | Promise<void>;
}

export interface LLMGenerationResult {
  rawContent: string;
  parsedOutput?: Record<string, unknown>;
  model: string;
  usage?: {
    promptTokens?: number;
    completionTokens?: number;
    totalTokens?: number;
  };
}

export interface ILLMProvider {
  readonly providerName: string;
  generateAnswer(input: LLMGenerateAnswerInput): Promise<LLMGenerationResult>;
  generateAnswerStream(input: LLMGenerateAnswerStreamInput): Promise<LLMGenerationResult>;
}
