import { AppError } from "../../utils/app-error.util.js";

export class StorageError extends AppError {
  constructor(message: string, statusCode: number = 500) {
    super(message, statusCode);
    this.name = "StorageError";
  }
}

export class StorageSecurityError extends StorageError {
  constructor(message: string) {
    super(message, 400);
    this.name = "StorageSecurityError";
  }
}

export class StorageFileNotFoundError extends StorageError {
  constructor(message: string = "Document file not found in storage") {
    super(message, 404);
    this.name = "StorageFileNotFoundError";
  }
}

export class StorageCorruptedError extends StorageError {
  constructor(message: string) {
    super(message, 400);
    this.name = "StorageCorruptedError";
  }
}

export class StorageChecksumError extends StorageError {
  public readonly expectedChecksum: string;
  public readonly actualChecksum: string;

  constructor(expectedChecksum: string, actualChecksum: string) {
    super(
      `Document cryptographic checksum mismatch: expected ${expectedChecksum}, computed ${actualChecksum}`,
      400
    );
    this.name = "StorageChecksumError";
    this.expectedChecksum = expectedChecksum;
    this.actualChecksum = actualChecksum;
  }
}
