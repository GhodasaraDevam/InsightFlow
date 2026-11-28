import { env } from "../../config/env.js";
import { AppError } from "../../utils/app-error.util.js";
import type { IStorageProvider, StorageProviderType } from "./storage.types.js";
import { localStorageProvider } from "./local-storage.provider.js";
import { cloudinaryStorageProvider } from "./cloudinary-storage.provider.js";

/**
 * Returns the storage provider instance corresponding to the given provider name.
 * Rejects unknown providers with a controlled AppError and performs no silent fallbacks.
 */
export const getStorageProvider = (providerName?: string): IStorageProvider => {
  const normalized = (providerName || "").toLowerCase().trim();

  switch (normalized) {
    case "local":
      return localStorageProvider;
    case "cloudinary":
      return cloudinaryStorageProvider;
    default:
      throw new AppError(
        `Unsupported or unconfigured storage provider: '${providerName}'`,
        500
      );
  }
};

/**
 * Returns the currently configured storage provider based on STORAGE_PROVIDER env variable.
 */
export const getConfiguredStorageProvider = (): IStorageProvider => {
  return getStorageProvider(env.STORAGE_PROVIDER);
};
