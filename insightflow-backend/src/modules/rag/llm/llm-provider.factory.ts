import { env } from "../../../config/env.js";
import { type ILLMProvider, LLMConfigurationError } from "./llm.types.js";
import { OpenAILLMProvider } from "./openai-llm.provider.js";
import { MockLLMProvider } from "./mock-llm.provider.js";
import { OllamaLLMProvider } from "./ollama-llm.provider.js";

let cachedOpenAIProvider: OpenAILLMProvider | null = null;
let cachedMockProvider: MockLLMProvider | null = null;
let cachedOllamaProvider: OllamaLLMProvider | null = null;
const providerRegistry = new Map<string, ILLMProvider>();

/**
 * Returns a configured LLM provider instance by name.
 */
export function getLLMProvider(providerName?: string): ILLMProvider {
  const target = (providerName ?? env.LLM_PROVIDER ?? "openai").toLowerCase().trim();

  const registered = providerRegistry.get(target);
  if (registered) {
    return registered;
  }

  switch (target) {
    case "openai": {
      if (!cachedOpenAIProvider) {
        cachedOpenAIProvider = new OpenAILLMProvider();
      }
      return cachedOpenAIProvider;
    }
    case "mock": {
      if (!cachedMockProvider) {
        cachedMockProvider = new MockLLMProvider();
      }
      return cachedMockProvider;
    }
    case "ollama": {
      if (!cachedOllamaProvider) {
        cachedOllamaProvider = new OllamaLLMProvider();
      }
      return cachedOllamaProvider;
    }
    default:
      throw new LLMConfigurationError(
        `Unsupported or unregistered LLM provider: '${target}'. Supported providers: 'openai', 'mock', 'ollama'.`
      );
  }
}

/**
 * Explicitly registers or overrides a provider instance (useful for unit and integration testing).
 */
export function registerLLMProvider(name: string, provider: ILLMProvider): void {
  providerRegistry.set(name.toLowerCase().trim(), provider);
}

/**
 * Retrieves the mock LLM provider directly for test control.
 */
export function getMockLLMProvider(): MockLLMProvider {
  if (!cachedMockProvider) {
    cachedMockProvider = new MockLLMProvider();
  }
  return cachedMockProvider;
}

/**
 * Retrieves the Ollama LLM provider directly.
 */
export function getOllamaLLMProvider(): OllamaLLMProvider {
  if (!cachedOllamaProvider) {
    cachedOllamaProvider = new OllamaLLMProvider();
  }
  return cachedOllamaProvider;
}

/**
 * Resets cached provider instances and custom registry (for test teardown).
 */
export function resetLLMProviders(): void {
  cachedOpenAIProvider = null;
  cachedMockProvider = null;
  cachedOllamaProvider = null;
  providerRegistry.clear();
}
