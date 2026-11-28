import path from "node:path";
import fs from "node:fs";
import { StorageSecurityError, StorageFileNotFoundError } from "./storage.errors.js";

export interface ParsedStorageKey {
  tenantId: string;
  documentId: string;
  filename: string;
  relativePath: string;
}

/**
 * Validates the configured storage root path.
 * Rejects filesystem root, application root directory, and public/static directories.
 */
export const validateStorageRoot = (configuredPath: string): string => {
  if (!configuredPath || typeof configuredPath !== "string" || configuredPath.trim().length === 0) {
    throw new StorageSecurityError("Configured storage root cannot be empty");
  }

  const normalized = path.normalize(configuredPath.trim());
  const resolved = path.resolve(process.cwd(), normalized);
  const parsed = path.parse(resolved);
  const rootDir = path.resolve(process.cwd());

  // Reject filesystem root (e.g. '/' on Unix or 'C:\' on Windows)
  if (resolved === parsed.root) {
    throw new StorageSecurityError(
      "LOCAL_STORAGE_PATH cannot resolve to filesystem root directory"
    );
  }

  // Reject application working directory
  if (resolved === rootDir) {
    throw new StorageSecurityError(
      "LOCAL_STORAGE_PATH cannot resolve to application root directory"
    );
  }

  // Reject public or static directories
  const relativeFromAppRoot = path.relative(rootDir, resolved);
  const isInsidePublicOrStatic =
    /(?:^|[\\/])(public|static)(?:[\\/]|$)/i.test(relativeFromAppRoot) ||
    /(?:^|[\\/])(public|static)(?:[\\/]|$)/i.test(resolved);

  if (isInsidePublicOrStatic) {
    throw new StorageSecurityError(
      "LOCAL_STORAGE_PATH cannot resolve inside a public or static directory"
    );
  }

  return resolved;
};

/**
 * Validates a storage key to ensure it adheres to secure naming rules.
 * Rejects path traversal sequences, null bytes, URL encoded escape sequences,
 * absolute paths, and invalid segment characters.
 */
export const validateStorageKey = (storageKey: string): ParsedStorageKey => {
  if (!storageKey || typeof storageKey !== "string" || storageKey.trim().length === 0) {
    throw new StorageSecurityError("Storage key cannot be empty");
  }

  const rawKey = storageKey.trim();

  // 1. Reject null bytes
  if (rawKey.includes("\0")) {
    throw new StorageSecurityError("Storage key contains illegal null bytes");
  }

  // 2. Reject encoded traversal sequences (e.g., %2e, %2f, %5c)
  if (/%[0-9a-fA-F]{2}/.test(rawKey)) {
    throw new StorageSecurityError(
      "Storage key contains illegal URL-encoded characters"
    );
  }

  // 3. Reject absolute paths (POSIX '/' or Windows drive letters 'C:\')
  if (path.isAbsolute(rawKey) || /^[a-zA-Z]:[\\/]/.test(rawKey) || rawKey.startsWith("/") || rawKey.startsWith("\\")) {
    throw new StorageSecurityError("Absolute file paths are strictly prohibited in storage keys");
  }

  // 4. Split by path separators (both POSIX and Windows)
  const segments = rawKey.split(/[\\/]+/);

  if (segments.length === 0) {
    throw new StorageSecurityError("Storage key contains no valid path segments");
  }

  // 5. Inspect each segment
  const SAFE_SEGMENT_REGEX = /^[a-zA-Z0-9_.-]+$/;

  for (const segment of segments) {
    if (!segment || segment.length === 0) {
      throw new StorageSecurityError("Storage key contains empty path segments");
    }

    if (segment === "." || segment === "..") {
      throw new StorageSecurityError("Path traversal sequences are strictly prohibited");
    }

    if (!SAFE_SEGMENT_REGEX.test(segment)) {
      throw new StorageSecurityError(
        `Storage key segment '${segment}' contains disallowed characters`
      );
    }
  }

  // Enforce expected 3-part layout: tenantId/documentId/filename
  if (segments.length !== 3) {
    throw new StorageSecurityError(
      `Invalid storage key layout: expected 'tenantId/documentId/filename', got '${rawKey}'`
    );
  }

  const [tenantId, documentId, filename] = segments;

  return {
    tenantId,
    documentId,
    filename,
    relativePath: path.join(...segments),
  };
};

/**
 * Resolves a storage key to an absolute canonical path within the storage root.
 * Validates lexical containment and verifies against symlink escapes.
 */
export const resolveSecurePath = async (
  storageRoot: string,
  storageKey: string
): Promise<string> => {
  const validatedRoot = validateStorageRoot(storageRoot);
  const { relativePath } = validateStorageKey(storageKey);

  // Determine canonical storage root (if it exists, use realpath)
  const canonicalRoot = fs.existsSync(validatedRoot)
    ? await fs.promises.realpath(validatedRoot)
    : validatedRoot;

  // Lexical path resolution
  const resolvedPath = path.resolve(canonicalRoot, relativePath);

  // Check lexical containment
  const rootWithSep = canonicalRoot.endsWith(path.sep)
    ? canonicalRoot
    : canonicalRoot + path.sep;

  if (!resolvedPath.startsWith(rootWithSep)) {
    throw new StorageSecurityError(
      "Resolved file path escapes the configured storage root"
    );
  }

  // Symlink protection: verify each intermediate path component from canonicalRoot to target
  await assertNoSymlinksInPath(canonicalRoot, resolvedPath);

  return resolvedPath;
};

/**
 * Synchronous version of resolveSecurePath.
 */
export const resolveSecurePathSync = (
  storageRoot: string,
  storageKey: string
): string => {
  const validatedRoot = validateStorageRoot(storageRoot);
  const { relativePath } = validateStorageKey(storageKey);

  const canonicalRoot = fs.existsSync(validatedRoot)
    ? fs.realpathSync(validatedRoot)
    : validatedRoot;

  const resolvedPath = path.resolve(canonicalRoot, relativePath);

  const rootWithSep = canonicalRoot.endsWith(path.sep)
    ? canonicalRoot
    : canonicalRoot + path.sep;

  if (!resolvedPath.startsWith(rootWithSep)) {
    throw new StorageSecurityError(
      "Resolved file path escapes the configured storage root"
    );
  }

  assertNoSymlinksInPathSync(canonicalRoot, resolvedPath);

  return resolvedPath;
};

/**
 * Traverses every existing segment of the path starting from canonicalRoot to targetPath,
 * asserting that no segment is a symbolic link.
 */
export const assertNoSymlinksInPath = async (
  canonicalRoot: string,
  targetPath: string
): Promise<void> => {
  const relative = path.relative(canonicalRoot, targetPath);
  const parts = relative.split(path.sep);

  let current = canonicalRoot;

  for (const part of parts) {
    current = path.join(current, part);
    if (fs.existsSync(current)) {
      const stat = await fs.promises.lstat(current);
      if (stat.isSymbolicLink()) {
        throw new StorageSecurityError(
          `Symbolic link detected in storage path: '${current}' is not allowed`
        );
      }
    }
  }

  // If the target path exists, also check realpath containment
  if (fs.existsSync(targetPath)) {
    const realTarget = await fs.promises.realpath(targetPath);
    const rootWithSep = canonicalRoot.endsWith(path.sep)
      ? canonicalRoot
      : canonicalRoot + path.sep;

    if (!realTarget.startsWith(rootWithSep)) {
      throw new StorageSecurityError(
        `Canonical path '${realTarget}' escapes storage root '${canonicalRoot}'`
      );
    }
  }
};

/**
 * Synchronous symlink verification.
 */
export const assertNoSymlinksInPathSync = (
  canonicalRoot: string,
  targetPath: string
): void => {
  const relative = path.relative(canonicalRoot, targetPath);
  const parts = relative.split(path.sep);

  let current = canonicalRoot;

  for (const part of parts) {
    current = path.join(current, part);
    if (fs.existsSync(current)) {
      const stat = fs.lstatSync(current);
      if (stat.isSymbolicLink()) {
        throw new StorageSecurityError(
          `Symbolic link detected in storage path: '${current}' is not allowed`
        );
      }
    }
  }

  if (fs.existsSync(targetPath)) {
    const realTarget = fs.realpathSync(targetPath);
    const rootWithSep = canonicalRoot.endsWith(path.sep)
      ? canonicalRoot
      : canonicalRoot + path.sep;

    if (!realTarget.startsWith(rootWithSep)) {
      throw new StorageSecurityError(
        `Canonical path '${realTarget}' escapes storage root '${canonicalRoot}'`
      );
    }
  }
};

/**
 * Asserts that an existing file is a regular file, rejecting directories, sockets, FIFOs, etc.
 */
export const assertIsRegularFile = async (filePath: string): Promise<void> => {
  if (!fs.existsSync(filePath)) {
    throw new StorageFileNotFoundError(`Document file not found at path: ${filePath}`);
  }

  const stat = await fs.promises.lstat(filePath);

  if (stat.isSymbolicLink()) {
    throw new StorageSecurityError("Target storage object is a symbolic link");
  }

  if (!stat.isFile()) {
    throw new StorageSecurityError("Target storage object is not a regular file");
  }
};
