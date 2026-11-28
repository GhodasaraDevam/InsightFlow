/**
 * Reranker Provider Factory
 *
 * Manages instantiation, lifecycle, and registration of cross-encoder reranker providers.
 */

import { env } from "../../../config/env.js";
import type { IRerankerProvider } from "./reranker-provider.interface.js";
import { RerankerConfigurationError } from "./reranker.types.js";
import { MockRerankerProvider } from "./providers/mock-reranker.provider.js";
import { CohereRerankerProvider } from "./providers/cohere-reranker.provider.js";

let cachedCohereProvider: CohereRerankerProvider | null = null;
let cachedMockProvider: MockRerankerProvider | null = null;
const customProviderRegistry = new Map<string, IRerankerProvider>();

/**
 * Returns a configured reranker provider instance by name.
 * Defaults to env.RERANKER_PROVIDER or "mock".
 */
export function getRerankerProvider(providerName?: string): IRerankerProvider {
  const target = (providerName ?? env.RERANKER_PROVIDER ?? "mock").toLowerCase().trim();

  const registered = customProviderRegistry.get(target);
  if (registered) {
    return registered;
  }

  switch (target) {
    case "cohere": {
      if (!cachedCohereProvider) {
        cachedCohereProvider = new CohereRerankerProvider({
          apiKey: env.COHERE_API_KEY,
          baseUrl: env.COHERE_BASE_URL,
          defaultModel: env.RERANKER_MODEL,
          timeoutMs: env.RERANKER_TIMEOUT_MS,
        });
      }
      return cachedCohereProvider;
    }

    case "mock": {
      if (!cachedMockProvider) {
        const defaultModel =
          env.RERANKER_PROVIDER === "mock" && env.RERANKER_MODEL === "rerank-v3.5"
            ? "mock-cross-encoder-v1"
            : (env.RERANKER_MODEL ?? "mock-cross-encoder-v1");
        cachedMockProvider = new MockRerankerProvider({
          modelName: defaultModel,
        });
      }
      return cachedMockProvider;
    }

    default:
      throw new RerankerConfigurationError(
        `Unsupported or unregistered reranker provider: '${target}'. Supported providers: 'cohere', 'mock'.`
      );
  }
}

/**
 * Registers a custom or mock provider instance (for unit and integration tests).
 */
export function registerRerankerProvider(name: string, provider: IRerankerProvider): void {
  customProviderRegistry.set(name.toLowerCase().trim(), provider);
}

/**
 * Retrieves the mock reranker provider directly for test control.
 */
export function getMockRerankerProvider(): MockRerankerProvider {
  if (!cachedMockProvider) {
    cachedMockProvider = new MockRerankerProvider();
  }
  return cachedMockProvider;
}

/**
 * Resets cached provider instances and custom registry (for test teardown).
 */
export function resetRerankerProviders(): void {
  cachedCohereProvider = null;
  cachedMockProvider = null;
  customProviderRegistry.clear();
}
