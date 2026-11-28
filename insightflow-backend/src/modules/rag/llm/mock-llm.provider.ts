import {
  type ILLMProvider,
  type LLMGenerateAnswerInput,
  type LLMGenerateAnswerStreamInput,
  type LLMGenerationResult,
  LLMRateLimitError,
  LLMTransientError,
  LLMConfigurationError,
  LLMTimeoutError,
  LLMOutputValidationError,
} from "./llm.types.js";

export interface MockLLMResponseConfig {
  answer?: string;
  citations?: string[];
  insufficientEvidence?: boolean;
  rawJsonOverride?: string;
}

export interface MockRewriteResponseConfig {
  rewrittenQuery?: string;
  rewriteApplied?: boolean;
}

export interface MockLLMProviderOptions {
  failWithRateLimit?: boolean;
  failWithTransient?: boolean;
  failWithTimeout?: boolean;
  failWithConfigError?: boolean;
  failWithMalformedJson?: boolean;
  failWithEmptyOutput?: boolean;
  delayMs?: number;
  fixedResponse?: MockLLMResponseConfig;
  fixedRewriteResponse?: MockRewriteResponseConfig;
  fixedStreamDeltas?: string[];
  model?: string;
}

export class MockLLMProvider implements ILLMProvider {
  public readonly providerName = "mock";
  public recordedCalls: LLMGenerateAnswerInput[] = [];

  constructor(private options: MockLLMProviderOptions = {}) {}

  public configure(options: Partial<MockLLMProviderOptions>): void {
    this.options = { ...this.options, ...options };
  }

  public reset(): void {
    this.recordedCalls = [];
    this.options = {};
  }

  public async generateAnswer(
    input: LLMGenerateAnswerInput
  ): Promise<LLMGenerationResult> {
    this.recordedCalls.push(input);

    if (input.signal?.aborted) {
      throw new LLMTimeoutError("Mock LLM request aborted");
    }

    if (this.options.delayMs && this.options.delayMs > 0) {
      await new Promise((resolve) => setTimeout(resolve, this.options.delayMs));
    }

    if (this.options.failWithRateLimit) {
      throw new LLMRateLimitError("Mock LLM rate limit exceeded", 60);
    }

    if (this.options.failWithTransient) {
      throw new LLMTransientError("Mock LLM transient service error");
    }

    if (this.options.failWithTimeout) {
      throw new LLMTimeoutError("Mock LLM request timed out");
    }

    if (this.options.failWithConfigError) {
      throw new LLMConfigurationError("Mock LLM configuration or authentication error");
    }

    if (this.options.failWithEmptyOutput) {
      throw new LLMOutputValidationError("Mock LLM returned blank output");
    }

    if (this.options.failWithMalformedJson) {
      throw new LLMOutputValidationError("Mock LLM returned unparseable JSON");
    }

    if (this.options.fixedResponse?.rawJsonOverride !== undefined) {
      let parsed: Record<string, unknown> | undefined;
      try {
        parsed = JSON.parse(this.options.fixedResponse.rawJsonOverride);
      } catch {
        throw new LLMOutputValidationError("Mock LLM rawJsonOverride is invalid JSON");
      }
      return {
        rawContent: this.options.fixedResponse.rawJsonOverride,
        parsedOutput: parsed,
        model: this.options.model ?? "mock-llm-v1",
        usage: { promptTokens: 50, completionTokens: 25, totalTokens: 75 },
      };
    }

    if (this.options.fixedResponse) {
      const respObj = {
        answer: this.options.fixedResponse.answer ?? "Mock answer response.",
        citations: this.options.fixedResponse.citations ?? ["S1"],
        insufficientEvidence: this.options.fixedResponse.insufficientEvidence ?? false,
      };
      const rawContent = JSON.stringify(respObj);
      return {
        rawContent,
        parsedOutput: respObj,
        model: this.options.model ?? "mock-llm-v1",
        usage: { promptTokens: 50, completionTokens: 25, totalTokens: 75 },
      };
    }

    // Check if this is a query rewriting prompt
    const isRewriterPrompt =
      input.systemPrompt.includes("query rewriting") ||
      input.systemPrompt.includes("standalone retrieval query") ||
      input.systemPrompt.includes("standalone search query");

    if (isRewriterPrompt) {
      if (this.options.fixedRewriteResponse) {
        const respObj = {
          rewrittenQuery:
            this.options.fixedRewriteResponse.rewrittenQuery ??
            "Mock standalone retrieval query",
          rewriteApplied:
            this.options.fixedRewriteResponse.rewriteApplied ?? true,
        };
        const rawContent = JSON.stringify(respObj);
        return {
          rawContent,
          parsedOutput: respObj,
          model: this.options.model ?? "mock-llm-v1",
          usage: { promptTokens: 30, completionTokens: 15, totalTokens: 45 },
        };
      }

      // Dynamic rewriter response
      const queryMatch = input.userPrompt.match(/LATEST USER QUESTION:\s*([\s\S]*)$/);
      const query = queryMatch ? queryMatch[1].trim() : "user query";

      const historyMatch = input.userPrompt.match(
        /<CONVERSATION_HISTORY>([\s\S]*?)<\/CONVERSATION_HISTORY>/
      );
      const historyText = historyMatch ? historyMatch[1].trim() : "";

      const lowerQuery = query.toLowerCase();
      const hasReference =
        lowerQuery.includes("that") ||
        lowerQuery.includes("this") ||
        lowerQuery.includes("it") ||
        lowerQuery.includes("they") ||
        lowerQuery.includes("clause") ||
        lowerQuery.includes("notice") ||
        lowerQuery.includes("both parties") ||
        lowerQuery.includes("second condition");

      if (historyText.length > 0 && hasReference) {
        const respObj = {
          rewrittenQuery: `${query} in termination agreement and notice clauses`,
          rewriteApplied: true,
        };
        const rawContent = JSON.stringify(respObj);
        return {
          rawContent,
          parsedOutput: respObj,
          model: this.options.model ?? "mock-llm-v1",
          usage: { promptTokens: 40, completionTokens: 20, totalTokens: 60 },
        };
      }

      const respObj = {
        rewrittenQuery: query,
        rewriteApplied: false,
      };
      const rawContent = JSON.stringify(respObj);
      return {
        rawContent,
        parsedOutput: respObj,
        model: this.options.model ?? "mock-llm-v1",
        usage: { promptTokens: 25, completionTokens: 10, totalTokens: 35 },
      };
    }

    // Dynamic mock response based on prompt analysis
    const contextMatch = input.userPrompt.match(/--- BEGIN SOURCE \[([A-Za-z0-9_]+)\] ---/g);
    const availableSourceIds = contextMatch
      ? contextMatch.map((m) => m.replace(/--- BEGIN SOURCE \[|\] ---/g, ""))
      : [];

    if (availableSourceIds.length === 0) {
      const respObj = {
        answer: "I couldn't find enough relevant information in your selected documents to answer that question reliably.",
        citations: [],
        insufficientEvidence: true,
      };
      return {
        rawContent: JSON.stringify(respObj),
        parsedOutput: respObj,
        model: this.options.model ?? "mock-llm-v1",
        usage: { promptTokens: 20, completionTokens: 20, totalTokens: 40 },
      };
    }

    const firstSource = availableSourceIds[0];
    const respObj = {
      answer: `Based on the provided document context, the answer is grounded in ${firstSource}.`,
      citations: [firstSource],
      insufficientEvidence: false,
    };

    return {
      rawContent: JSON.stringify(respObj),
      parsedOutput: respObj,
      model: this.options.model ?? "mock-llm-v1",
      usage: { promptTokens: 100, completionTokens: 30, totalTokens: 130 },
    };
  }

  public async generateAnswerStream(
    input: LLMGenerateAnswerStreamInput
  ): Promise<LLMGenerationResult> {
    if (input.signal?.aborted) {
      throw new LLMTimeoutError("Mock LLM request aborted");
    }

    // Reuse error simulation and generation logic from generateAnswer
    const result = await this.generateAnswer(input);

    if (input.signal?.aborted) {
      throw new LLMTimeoutError("Mock LLM request aborted");
    }

    // Determine the answer string to stream
    let answerText = "";
    if (result.parsedOutput && typeof result.parsedOutput.answer === "string") {
      answerText = result.parsedOutput.answer;
    } else if (result.rawContent) {
      answerText = result.rawContent;
    }

    // Formulate deterministic streaming deltas
    let deltas: string[] = [];
    if (this.options.fixedStreamDeltas && this.options.fixedStreamDeltas.length > 0) {
      deltas = [...this.options.fixedStreamDeltas];
    } else if (answerText.length > 0) {
      // Split into words with trailing spaces to simulate token-by-token generation
      const words = answerText.split(" ");
      for (let i = 0; i < words.length; i++) {
        deltas.push(i === words.length - 1 ? words[i] : words[i] + " ");
      }
    }

    // Emit deltas progressively
    if (input.onDelta) {
      for (const delta of deltas) {
        if (input.signal?.aborted) {
          throw new LLMTimeoutError("Mock LLM request aborted");
        }

        if (this.options.delayMs && this.options.delayMs > 0) {
          await new Promise((resolve) => setTimeout(resolve, this.options.delayMs));
          if (input.signal?.aborted) {
            throw new LLMTimeoutError("Mock LLM request aborted");
          }
        }

        await input.onDelta(delta);
      }
    }

    return result;
  }
}
