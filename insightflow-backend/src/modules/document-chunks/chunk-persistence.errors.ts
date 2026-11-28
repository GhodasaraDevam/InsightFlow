/**
 * Base error for all document chunk persistence and cutover operations.
 */
export class ChunkPersistenceError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ChunkPersistenceError";
    Object.setPrototypeOf(this, new.target.prototype);
  }
}

/**
 * Thrown when a worker's authoritative lease check fails because the lease
 * has expired, was reclaimed by another worker, or the lease token mismatched.
 */
export class WorkerLeaseLostError extends ChunkPersistenceError {
  constructor(message: string) {
    super(message);
    this.name = "WorkerLeaseLostError";
  }
}

/**
 * Thrown when pre-cutover or in-transaction verification checks fail
 * (e.g., generation is not in staging, chunk count mismatch, or claim assertion failed).
 */
export class CutoverVerificationError extends ChunkPersistenceError {
  constructor(message: string) {
    super(message);
    this.name = "CutoverVerificationError";
  }
}

/**
 * Thrown when an atomic Compare-And-Swap (CAS) update fails because another
 * generation was concurrently activated or the document pointer changed.
 */
export class ConcurrentGenerationConflictError extends ChunkPersistenceError {
  constructor(message: string) {
    super(message);
    this.name = "ConcurrentGenerationConflictError";
  }
}

/**
 * Thrown when an existing chunk payload conflicts with an incoming chunk
 * attempt at the same (documentId, generationId, chunkIndex).
 */
export class PayloadHashMismatchError extends ChunkPersistenceError {
  public readonly isPermanent = true;
  constructor(message: string) {
    super(message);
    this.name = "PayloadHashMismatchError";
  }
}

/**
 * Thrown when the actual in-database persisted chunk count does not match
 * the expected chunk count before cutover.
 */
export class ChunkCompletenessError extends ChunkPersistenceError {
  constructor(message: string) {
    super(message);
    this.name = "ChunkCompletenessError";
  }
}

/**
 * Thrown when extraction lineage cannot be established or mismatched.
 */
export class ExtractionLineageMismatchError extends ChunkPersistenceError {
  public readonly isPermanent = true;
  constructor(message: string) {
    super(message);
    this.name = "ExtractionLineageMismatchError";
  }
}
