import { PermanentJobError } from "../../queues/job-queue.service.js";

/**
 * Base error for unrecoverable extraction failures.
 * Causes the job queue to immediately transition to FAILED status without retrying.
 */
export class PermanentExtractionError extends PermanentJobError {
  constructor(message: string) {
    super(message);
    this.name = "PermanentExtractionError";
  }
}

export class UnsupportedFormatError extends PermanentExtractionError {
  constructor(mimeTypeOrExtension: string) {
    super(`Unsupported document format: ${mimeTypeOrExtension}`);
    this.name = "UnsupportedFormatError";
  }
}

export class CorruptedDocumentError extends PermanentExtractionError {
  constructor(reason: string) {
    super(`Document file structure is corrupted or invalid: ${reason}`);
    this.name = "CorruptedDocumentError";
  }
}

export class ChecksumMismatchError extends PermanentExtractionError {
  constructor(expected: string, actual: string) {
    super(
      `File integrity verification failed: expected SHA-256 ${expected}, computed ${actual}`
    );
    this.name = "ChecksumMismatchError";
  }
}

export class EncryptedDocumentError extends PermanentExtractionError {
  constructor(reason: string = "Password-protected or encrypted document cannot be extracted") {
    super(reason);
    this.name = "EncryptedDocumentError";
  }
}

export class EmptyExtractableTextError extends PermanentExtractionError {
  constructor(reason: string = "Document contains no extractable text (may be image-only scanned content)") {
    super(reason);
    this.name = "EmptyExtractableTextError";
  }
}

export class ExtractionSizeLimitExceededError extends PermanentExtractionError {
  constructor(message: string) {
    super(message);
    this.name = "ExtractionSizeLimitExceededError";
  }
}

export class WorkerLeaseLostError extends PermanentExtractionError {
  constructor(jobId: string) {
    super(`Aborting persistence: worker lease expired or was reclaimed for job ${jobId}`);
    this.name = "WorkerLeaseLostError";
    Object.setPrototypeOf(this, new.target.prototype);
  }
}

/**
 * Base error for temporary infrastructure or network failures during extraction.
 * Causes the job queue to retry with exponential backoff if attempts remain.
 */
export class RetryableExtractionError extends Error {
  public readonly isPermanent = false;
  constructor(message: string) {
    super(message);
    this.name = "RetryableExtractionError";
    Object.setPrototypeOf(this, new.target.prototype);
  }
}

export class DownloadTimeoutError extends RetryableExtractionError {
  constructor(timeoutMs: number) {
    super(`Document download from storage exceeded timeout limit (${timeoutMs}ms)`);
    this.name = "DownloadTimeoutError";
  }
}

export class StorageNetworkError extends RetryableExtractionError {
  constructor(message: string) {
    super(`Network error retrieving document from storage provider: ${message}`);
    this.name = "StorageNetworkError";
  }
}

export class TransientStorageError extends RetryableExtractionError {
  constructor(statusCode: number, statusText: string) {
    super(`Storage provider returned transient HTTP status ${statusCode} (${statusText})`);
    this.name = "TransientStorageError";
  }
}

