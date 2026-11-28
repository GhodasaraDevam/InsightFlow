import { env } from "../../../config/env.js";
import {
  type IEmbeddingProvider,
  EmbeddingConfigurationError,
} from "../embedding.types.js";
import { MockEmbeddingProvider } from "./mock-embedding.provider.js";
import { OpenAIEmbeddingProvider } from "./openai-embedding.provider.js";
import { OllamaEmbeddingProvider } from "./ollama-embedding.provider.js";

/**
 * Singleton / shared provider instances for clean lifecycle and reuse.
 */
let sharedMockProvider: MockEmbeddingProvider | null = null;
let sharedOpenAIProvider: OpenAIEmbeddingProvider | null = null;
let sharedOllamaProvider: OllamaEmbeddingProvider | null = null;

export function getMockEmbeddingProvider(): MockEmbeddingProvider {
  if (!sharedMockProvider) {
    sharedMockProvider = new MockEmbeddingProvider();
  }
  return sharedMockProvider;
}

export function getOpenAIEmbeddingProvider(): OpenAIEmbeddingProvider {
  if (!sharedOpenAIProvider) {
    sharedOpenAIProvider = new OpenAIEmbeddingProvider();
  }
  return sharedOpenAIProvider;
}

export function getOllamaEmbeddingProvider(): OllamaEmbeddingProvider {
  if (!sharedOllamaProvider) {
    sharedOllamaProvider = new OllamaEmbeddingProvider();
  }
  return sharedOllamaProvider;
}

export function resetSharedEmbeddingProviders(): void {
  sharedMockProvider = null;
  sharedOpenAIProvider = null;
  sharedOllamaProvider = null;
}

/**
 * Resolves an embedding provider instance based on provider name.
 */
export function getEmbeddingProvider(providerName?: string): IEmbeddingProvider {
  const selected = (providerName ?? env.EMBEDDING_PROVIDER).toLowerCase().trim();

  switch (selected) {
    case "mock":
      return getMockEmbeddingProvider();
    case "openai":
      return getOpenAIEmbeddingProvider();
    case "ollama":
      return getOllamaEmbeddingProvider();
    default:
      throw new EmbeddingConfigurationError(
        `Unsupported embedding provider: '${selected}'. Supported providers are: 'openai', 'mock', 'ollama'.`
      );
  }
}
