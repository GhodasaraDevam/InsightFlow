import type { Readable } from "node:stream";

export type StorageProviderType = "local" | "cloudinary";

export interface StoreDocumentOptions {
  userId: string;
  documentId: string;
  originalName: string;
  extension: string;
  mimeType: string;
  checksum?: string;
  expectedSize?: number;
}

export interface StoredDocumentResult {
  storageProvider: StorageProviderType;
  storageKey: string;
  storagePath: string;
  bytes: number;
  checksum: string;
  metadata?: Record<string, unknown>;
}

export interface ReadDocumentOptions {
  userId?: string;
  documentId?: string;
  checksum?: string;
  expectedSize?: number;
  timeoutMs?: number;
  signal?: AbortSignal;
}

export interface DeleteDocumentOptions {
  userId?: string;
  documentId?: string;
  resourceType?: string;
  deliveryType?: string;
}

export interface DeleteDocumentResult {
  success: boolean;
  result: string;
}

export interface ExistsDocumentOptions {
  userId?: string;
  documentId?: string;
}

export interface DownloadReferenceOptions {
  userId?: string;
  documentId?: string;
  format?: string;
  expiresInSeconds?: number;
}

export interface StorageDownloadReferenceResult {
  type: "url" | "stream";
  downloadUrl?: string;
  expiresAt?: Date;
  expiresInSeconds?: number;
  storageKey?: string;
}

export interface DownloadStreamOptions {
  userId?: string;
  documentId?: string;
  signal?: AbortSignal;
}

export interface StorageDownloadStreamResult {
  stream: Readable;
  size: number;
  mimeType?: string;
}

export interface IStorageProvider {
  readonly name: StorageProviderType;

  /**
   * Uploads and stores a document payload atomically.
   */
  store(buffer: Buffer, options: StoreDocumentOptions): Promise<StoredDocumentResult>;

  /**
   * Reads the document bytes, optionally enforcing checksum and size checks.
   */
  read(storageKey: string, options?: ReadDocumentOptions): Promise<Buffer>;

  /**
   * Deletes the stored document object idempotently.
   */
  delete(storageKey: string, options?: DeleteDocumentOptions): Promise<DeleteDocumentResult>;

  /**
   * Checks whether the stored document object exists.
   */
  exists(storageKey: string, options?: ExistsDocumentOptions): Promise<boolean>;

  /**
   * Generates or resolves a secure download reference.
   */
  getDownloadReference(
    storageKey: string,
    options?: DownloadReferenceOptions
  ): Promise<StorageDownloadReferenceResult>;

  /**
   * Returns a readable stream to download the stored document object directly.
   */
  getDownloadStream(
    storageKey: string,
    options?: DownloadStreamOptions
  ): Promise<StorageDownloadStreamResult>;
}
