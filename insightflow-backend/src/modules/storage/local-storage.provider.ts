import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { env } from "../../config/env.js";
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
import {
  StorageError,
  StorageSecurityError,
  StorageFileNotFoundError,
  StorageCorruptedError,
  StorageChecksumError,
} from "./storage.errors.js";
import {
  validateStorageRoot,
  resolveSecurePath,
  assertIsRegularFile,
} from "./local-storage.security.js";

export class LocalStorageProvider implements IStorageProvider {
  public readonly name: StorageProviderType = "local";
  private readonly storageRoot: string;

  constructor(storageRoot?: string) {
    this.storageRoot = validateStorageRoot(storageRoot ?? env.LOCAL_STORAGE_PATH);
  }

  /**
   * Returns the canonical absolute storage root path.
   */
  public getStorageRoot(): string {
    return this.storageRoot;
  }

  /**
   * Safely and atomically stores a document file:
   * 1. Validates options and generates safe internal storage key and filename.
   * 2. Securely creates destination directory with mode 0700.
   * 3. Writes content to temporary file with mode 0600.
   * 4. Verifies size and SHA-256 checksum integrity.
   * 5. Atomically renames temporary file to final target file.
   * 6. Cleans up temporary file on failure.
   */
  public async store(
    buffer: Buffer,
    options: StoreDocumentOptions
  ): Promise<StoredDocumentResult> {
    if (!buffer || !(buffer instanceof Buffer)) {
      throw new StorageCorruptedError("Invalid document buffer: buffer is empty or not a Buffer");
    }

    if (!options.userId || !options.documentId) {
      throw new StorageSecurityError("Missing tenantId or documentId in store options");
    }

    // Sanitize extension (e.g. '.pdf' or '.docx')
    const rawExtension = options.extension ? options.extension.toLowerCase().trim() : "";
    const extension = rawExtension.startsWith(".") ? rawExtension : rawExtension ? `.${rawExtension}` : "";

    // Generate safe internal filename
    const uniqueId = crypto.randomUUID();
    const storedFilename = `${uniqueId}${extension}`;

    // Tenant-isolated storage key
    const storageKey = `${options.userId}/${options.documentId}/${storedFilename}`;

    // Resolve secure canonical path
    const finalFilePath = await resolveSecurePath(this.storageRoot, storageKey);
    const destDir = path.dirname(finalFilePath);

    // Calculate SHA-256 checksum
    const computedChecksum = crypto
      .createHash("sha256")
      .update(buffer)
      .digest("hex");

    if (options.checksum && options.checksum !== computedChecksum) {
      throw new StorageChecksumError(options.checksum, computedChecksum);
    }

    if (options.expectedSize !== undefined && buffer.length !== options.expectedSize) {
      throw new StorageCorruptedError(
        `Buffer length (${buffer.length}) does not match expected size (${options.expectedSize})`
      );
    }

    // 1. Create tenant and document directories securely with restrictive permissions (0700)
    await fs.promises.mkdir(destDir, { recursive: true, mode: 0o700 });
    await fs.promises.chmod(destDir, 0o700);

    // 2. Prevent accidental overwrite
    if (fs.existsSync(finalFilePath)) {
      throw new StorageSecurityError(
        `Storage target object already exists at key: ${storageKey}`
      );
    }

    // 3. Write to a temporary file within the destination directory
    const tempFilename = `.tmp_${crypto.randomUUID()}.upload`;
    const tempFilePath = path.join(destDir, tempFilename);

    try {
      await fs.promises.writeFile(tempFilePath, buffer, {
        mode: 0o600,
        flag: "wx", // Exclusive creation
      });
      await fs.promises.chmod(tempFilePath, 0o600);

      // Verify written file size
      const stat = await fs.promises.stat(tempFilePath);
      if (stat.size !== buffer.length) {
        throw new StorageCorruptedError(
          `Written temporary file size (${stat.size}) does not match buffer length (${buffer.length})`
        );
      }

      // 4. Atomically rename temporary file to final target file
      await fs.promises.rename(tempFilePath, finalFilePath);
      await fs.promises.chmod(finalFilePath, 0o600);
    } catch (writeError) {
      // Clean up temporary file
      await fs.promises.unlink(tempFilePath).catch(() => {});
      throw writeError;
    }

    return {
      storageProvider: this.name,
      storageKey,
      storagePath: storageKey,
      bytes: buffer.length,
      checksum: computedChecksum,
      metadata: {
        originalName: options.originalName,
        extension,
        mimeType: options.mimeType,
      },
    };
  }

  /**
   * Reads stored document bytes securely.
   */
  public async read(
    storageKey: string,
    options?: ReadDocumentOptions
  ): Promise<Buffer> {
    if (options?.signal?.aborted) {
      throw new Error("Document read operation aborted before initiation");
    }

    const finalFilePath = await resolveSecurePath(this.storageRoot, storageKey);

    if (!fs.existsSync(finalFilePath)) {
      throw new StorageFileNotFoundError(
        `Document file not found in local storage: ${storageKey}`
      );
    }

    await assertIsRegularFile(finalFilePath);

    let buffer: Buffer;
    try {
      buffer = await fs.promises.readFile(finalFilePath);
    } catch (readError) {
      if (options?.signal?.aborted) {
        throw new Error("Document read operation aborted during file reading");
      }
      throw new StorageError(
        `Failed to read document from local storage: ${(readError as Error)?.message}`
      );
    }

    if (buffer.length === 0) {
      throw new StorageCorruptedError("Stored document file is empty (0 bytes)");
    }

    if (options?.expectedSize !== undefined && buffer.length !== options.expectedSize) {
      throw new StorageCorruptedError(
        `Document size (${buffer.length} bytes) does not match expected size (${options.expectedSize} bytes)`
      );
    }

    if (options?.checksum) {
      const computedChecksum = crypto
        .createHash("sha256")
        .update(buffer)
        .digest("hex");

      if (computedChecksum !== options.checksum) {
        throw new StorageChecksumError(options.checksum, computedChecksum);
      }
    }

    return buffer;
  }

  /**
   * Deletes a stored document file safely and idempotently.
   */
  public async delete(
    storageKey: string,
    _options?: DeleteDocumentOptions
  ): Promise<DeleteDocumentResult> {
    const finalFilePath = await resolveSecurePath(this.storageRoot, storageKey);

    if (!fs.existsSync(finalFilePath)) {
      return { success: true, result: "not found" };
    }

    await assertIsRegularFile(finalFilePath);

    await fs.promises.unlink(finalFilePath);

    // Clean up empty document directory if no other files remain
    try {
      const docDir = path.dirname(finalFilePath);
      const remainingFiles = await fs.promises.readdir(docDir);
      if (remainingFiles.length === 0) {
        await fs.promises.rmdir(docDir);
      }
    } catch {
      // Non-fatal if directory cleanup cannot be completed
    }

    return { success: true, result: "ok" };
  }

  /**
   * Checks whether the stored document file exists and is a regular file.
   */
  public async exists(
    storageKey: string,
    _options?: ExistsDocumentOptions
  ): Promise<boolean> {
    try {
      const finalFilePath = await resolveSecurePath(this.storageRoot, storageKey);
      if (!fs.existsSync(finalFilePath)) {
        return false;
      }
      const stat = await fs.promises.lstat(finalFilePath);
      return stat.isFile() && !stat.isSymbolicLink();
    } catch {
      return false;
    }
  }

  /**
   * Generates download reference for local storage.
   */
  public async getDownloadReference(
    storageKey: string,
    _options?: DownloadReferenceOptions
  ): Promise<StorageDownloadReferenceResult> {
    const exists = await this.exists(storageKey);
    if (!exists) {
      throw new StorageFileNotFoundError(
        `Document file not found in local storage: ${storageKey}`
      );
    }

    return {
      type: "stream",
      storageKey,
    };
  }

  /**
   * Returns a readable stream to stream the file directly.
   */
  public async getDownloadStream(
    storageKey: string,
    options?: DownloadStreamOptions
  ): Promise<StorageDownloadStreamResult> {
    if (options?.signal?.aborted) {
      throw new Error("Download stream request aborted before initiation");
    }

    const finalFilePath = await resolveSecurePath(this.storageRoot, storageKey);

    if (!fs.existsSync(finalFilePath)) {
      throw new StorageFileNotFoundError(
        `Document file not found in local storage: ${storageKey}`
      );
    }

    await assertIsRegularFile(finalFilePath);

    const stat = await fs.promises.stat(finalFilePath);
    const stream = fs.createReadStream(finalFilePath);

    return {
      stream,
      size: stat.size,
    };
  }
}

export const localStorageProvider = new LocalStorageProvider();
