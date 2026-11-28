import crypto from "node:crypto";
import { Readable } from "node:stream";
import { cloudinaryService } from "../../services/cloudinary.service.js";
import { documentDownloaderService } from "../document-processing/document-downloader.service.js";
import type {
  IStorageProvider,
  StoreDocumentOptions,
  StoredDocumentResult,
  ReadDocumentOptions,
  DeleteDocumentOptions,
  DeleteDocumentResult,
  ExistsDocumentOptions,
  DownloadReferenceOptions,
  StorageDownloadReferenceResult,
  DownloadStreamOptions,
  StorageDownloadStreamResult,
  StorageProviderType,
} from "./storage.types.js";
import { StorageError } from "./storage.errors.js";

export class CloudinaryStorageProvider implements IStorageProvider {
  public readonly name: StorageProviderType = "cloudinary";

  /**
   * Uploads raw authenticated asset to Cloudinary.
   */
  public async store(
    buffer: Buffer,
    options: StoreDocumentOptions
  ): Promise<StoredDocumentResult> {
    const uniqueId = crypto.randomUUID();
    const serverPublicId = `${uniqueId}${options.extension}`;

    const computedChecksum = crypto
      .createHash("sha256")
      .update(buffer)
      .digest("hex");

    const uploadResult = await cloudinaryService.uploadDocument(buffer, {
      publicId: serverPublicId,
      filename: options.originalName,
    });

    return {
      storageProvider: this.name,
      storageKey: uploadResult.publicId,
      storagePath: uploadResult.secureUrl,
      bytes: uploadResult.bytes,
      checksum: computedChecksum,
      metadata: {
        cloudinary: {
          assetId: uploadResult.assetId,
          publicId: uploadResult.publicId,
          resourceType: uploadResult.resourceType,
          deliveryType: uploadResult.deliveryType,
          format: uploadResult.format,
          bytes: uploadResult.bytes,
          version: uploadResult.version,
        },
      },
    };
  }

  /**
   * Reads the document from Cloudinary using documentDownloaderService.
   */
  public async read(
    storageKey: string,
    options?: ReadDocumentOptions
  ): Promise<Buffer> {
    const extension = storageKey.includes(".")
      ? `.${storageKey.split(".").pop()}`
      : "";

    return documentDownloaderService.downloadDocument(
      {
        storageKey,
        extension,
        checksum: options?.checksum,
        expectedSize: options?.expectedSize,
        storageProvider: "cloudinary",
      },
      {
        timeoutMs: options?.timeoutMs,
        signal: options?.signal,
      }
    );
  }

  /**
   * Deletes an asset from Cloudinary storage.
   */
  public async delete(
    storageKey: string,
    options?: DeleteDocumentOptions
  ): Promise<DeleteDocumentResult> {
    const result = await cloudinaryService.deleteAsset(storageKey, {
      resourceType: options?.resourceType,
      deliveryType: options?.deliveryType,
    });

    return {
      success: result.success,
      result: result.result,
    };
  }

  /**
   * Checks whether the asset exists in Cloudinary.
   */
  public async exists(
    storageKey: string,
    _options?: ExistsDocumentOptions
  ): Promise<boolean> {
    try {
      const result = cloudinaryService.generateDownloadUrl(storageKey);
      return Boolean(result?.downloadUrl);
    } catch {
      return false;
    }
  }

  /**
   * Generates a signed temporary Cloudinary download URL.
   */
  public async getDownloadReference(
    storageKey: string,
    options?: DownloadReferenceOptions
  ): Promise<StorageDownloadReferenceResult> {
    const result = cloudinaryService.generateDownloadUrl(
      storageKey,
      options?.format,
      options?.expiresInSeconds
    );

    return {
      type: "url",
      downloadUrl: result.downloadUrl,
      expiresAt: result.expiresAt,
      expiresInSeconds: result.expiresInSeconds,
      storageKey,
    };
  }

  /**
   * Returns a readable stream of the Cloudinary document.
   */
  public async getDownloadStream(
    storageKey: string,
    options?: DownloadStreamOptions
  ): Promise<StorageDownloadStreamResult> {
    const buffer = await this.read(storageKey, { signal: options?.signal });
    const stream = new Readable({
      read() {
        this.push(buffer);
        this.push(null);
      },
    });

    return {
      stream,
      size: buffer.length,
    };
  }
}

export const cloudinaryStorageProvider = new CloudinaryStorageProvider();
