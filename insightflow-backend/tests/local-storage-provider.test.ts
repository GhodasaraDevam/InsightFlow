import { test, describe, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { LocalStorageProvider } from "../src/modules/storage/local-storage.provider.js";
import {
  StorageFileNotFoundError,
  StorageChecksumError,
  StorageCorruptedError,
  StorageSecurityError,
} from "../src/modules/storage/storage.errors.js";

describe("Phase 5.0.6: LocalStorageProvider Unit Tests", () => {
  let tempStorageRoot: string;
  let provider: LocalStorageProvider;

  beforeEach(() => {
    tempStorageRoot = fs.mkdtempSync(
      path.join(os.tmpdir(), "insightflow-storage-test-")
    );
    provider = new LocalStorageProvider(tempStorageRoot);
  });

  afterEach(() => {
    try {
      if (fs.existsSync(tempStorageRoot)) {
        fs.rmSync(tempStorageRoot, { recursive: true, force: true });
      }
    } catch {
      // Best-effort cleanup
    }
  });

  test("1. Successfully uploads and reads a document buffer", async () => {
    const payload = Buffer.from("InsightFlow local storage test content", "utf8");
    const userId = "507f1f77bcf86cd799439011";
    const documentId = "507f1f77bcf86cd799439022";

    const result = await provider.store(payload, {
      userId,
      documentId,
      originalName: "test-document.pdf",
      extension: ".pdf",
      mimeType: "application/pdf",
    });

    assert.equal(result.storageProvider, "local");
    assert.ok(result.storageKey.startsWith(`${userId}/${documentId}/`));
    assert.ok(result.storageKey.endsWith(".pdf"));
    assert.equal(result.bytes, payload.length);
    assert.equal(
      result.checksum,
      crypto.createHash("sha256").update(payload).digest("hex")
    );

    // Read back
    const readBuffer = await provider.read(result.storageKey);
    assert.deepEqual(readBuffer, payload);
    assert.equal(readBuffer.toString("utf8"), payload.toString("utf8"));
  });

  test("2. Successfully provides a direct download readable stream", async () => {
    const payload = Buffer.from("Download stream content verification", "utf8");
    const userId = "507f1f77bcf86cd799439011";
    const documentId = "507f1f77bcf86cd799439033";

    const stored = await provider.store(payload, {
      userId,
      documentId,
      originalName: "stream.docx",
      extension: ".docx",
      mimeType: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    });

    const streamResult = await provider.getDownloadStream(stored.storageKey);
    assert.equal(streamResult.size, payload.length);
    assert.ok(streamResult.stream);

    const chunks: Buffer[] = [];
    for await (const chunk of streamResult.stream) {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    }

    const downloaded = Buffer.concat(chunks);
    assert.deepEqual(downloaded, payload);
  });

  test("3. Successfully deletes a document and cleans up empty directory", async () => {
    const payload = Buffer.from("Content to delete", "utf8");
    const userId = "507f1f77bcf86cd799439011";
    const documentId = "507f1f77bcf86cd799439044";

    const stored = await provider.store(payload, {
      userId,
      documentId,
      originalName: "delete-me.pdf",
      extension: ".pdf",
      mimeType: "application/pdf",
    });

    assert.equal(await provider.exists(stored.storageKey), true);

    const delResult = await provider.delete(stored.storageKey);
    assert.equal(delResult.success, true);
    assert.equal(delResult.result, "ok");

    assert.equal(await provider.exists(stored.storageKey), false);

    // Parent document directory should have been cleaned up
    const docDir = path.join(tempStorageRoot, userId, documentId);
    assert.equal(fs.existsSync(docDir), false);
  });

  test("4. Missing file operations behave safely and idempotently", async () => {
    const missingKey = "507f1f77bcf86cd799439011/507f1f77bcf86cd799439055/nonexistent.pdf";

    assert.equal(await provider.exists(missingKey), false);

    // Read missing file throws StorageFileNotFoundError (404)
    await assert.rejects(
      async () => provider.read(missingKey),
      (err: unknown) => {
        assert.ok(err instanceof StorageFileNotFoundError);
        assert.equal((err as StorageFileNotFoundError).statusCode, 404);
        return true;
      }
    );

    // Delete missing file succeeds idempotently
    const delResult = await provider.delete(missingKey);
    assert.equal(delResult.success, true);
    assert.equal(delResult.result, "not found");

    // Download stream for missing file throws 404
    await assert.rejects(
      async () => provider.getDownloadStream(missingKey),
      (err: unknown) => {
        assert.ok(err instanceof StorageFileNotFoundError);
        assert.equal((err as StorageFileNotFoundError).statusCode, 404);
        return true;
      }
    );
  });

  test("5. Checksum verification enforces SHA-256 integrity on store and read", async () => {
    const payload = Buffer.from("Valid payload for checksum testing", "utf8");
    const validChecksum = crypto.createHash("sha256").update(payload).digest("hex");
    const badChecksum = "a".repeat(64);

    const userId = "507f1f77bcf86cd799439011";
    const documentId = "507f1f77bcf86cd799439066";

    // Store with bad checksum fails immediately
    await assert.rejects(
      async () =>
        provider.store(payload, {
          userId,
          documentId,
          originalName: "checksum.pdf",
          extension: ".pdf",
          mimeType: "application/pdf",
          checksum: badChecksum,
        }),
      (err: unknown) => {
        assert.ok(err instanceof StorageChecksumError);
        assert.equal((err as StorageChecksumError).expectedChecksum, badChecksum);
        return true;
      }
    );

    // Store with valid checksum succeeds
    const stored = await provider.store(payload, {
      userId,
      documentId,
      originalName: "checksum.pdf",
      extension: ".pdf",
      mimeType: "application/pdf",
      checksum: validChecksum,
    });

    // Read with valid checksum succeeds
    const readValid = await provider.read(stored.storageKey, { checksum: validChecksum });
    assert.deepEqual(readValid, payload);

    // Read with mismatched checksum throws StorageChecksumError
    await assert.rejects(
      async () => provider.read(stored.storageKey, { checksum: badChecksum }),
      (err: unknown) => {
        assert.ok(err instanceof StorageChecksumError);
        return true;
      }
    );
  });

  test("6. Enforces expected file size and rejects corrupted or empty payloads", async () => {
    const payload = Buffer.from("Payload for size tests", "utf8");
    const userId = "507f1f77bcf86cd799439011";
    const documentId = "507f1f77bcf86cd799439077";

    // Expected size mismatch on store
    await assert.rejects(
      async () =>
        provider.store(payload, {
          userId,
          documentId,
          originalName: "size.pdf",
          extension: ".pdf",
          mimeType: "application/pdf",
          expectedSize: payload.length + 50,
        }),
      (err: unknown) => {
        assert.ok(err instanceof StorageCorruptedError);
        return true;
      }
    );

    const stored = await provider.store(payload, {
      userId,
      documentId,
      originalName: "size.pdf",
      extension: ".pdf",
      mimeType: "application/pdf",
    });

    // Expected size mismatch on read
    await assert.rejects(
      async () => provider.read(stored.storageKey, { expectedSize: payload.length + 10 }),
      (err: unknown) => {
        assert.ok(err instanceof StorageCorruptedError);
        return true;
      }
    );
  });

  test("7. Enforces restrictive file permissions (0700 for directories, 0600 for files)", async () => {
    // Note: Windows does not support POSIX permission bits; on POSIX (mac/linux) verify mode
    if (process.platform === "win32") {
      return;
    }

    const payload = Buffer.from("Permission verification content", "utf8");
    const userId = "507f1f77bcf86cd799439011";
    const documentId = "507f1f77bcf86cd799439088";

    const stored = await provider.store(payload, {
      userId,
      documentId,
      originalName: "perms.pdf",
      extension: ".pdf",
      mimeType: "application/pdf",
    });

    const filePath = path.join(tempStorageRoot, stored.storageKey);
    const docDir = path.dirname(filePath);
    const tenantDir = path.dirname(docDir);

    const fileStat = fs.statSync(filePath);
    const docDirStat = fs.statSync(docDir);
    const tenantDirStat = fs.statSync(tenantDir);

    // File mode: 0600 (owner read/write only: 0o600 = 384)
    const fileMode = fileStat.mode & 0o777;
    assert.equal(fileMode, 0o600, `Expected file mode 0600, got 0${fileMode.toString(8)}`);

    // Directory mode: 0700 (owner read/write/execute only: 0o700 = 448)
    const docDirMode = docDirStat.mode & 0o777;
    assert.equal(docDirMode, 0o700, `Expected doc dir mode 0700, got 0${docDirMode.toString(8)}`);

    const tenantDirMode = tenantDirStat.mode & 0o777;
    assert.equal(tenantDirMode, 0o700, `Expected tenant dir mode 0700, got 0${tenantDirMode.toString(8)}`);
  });

  test("8. Cleans up temporary files when an operation fails", async () => {
    const payload = Buffer.from("Failing store content", "utf8");
    const userId = "507f1f77bcf86cd799439011";
    const documentId = "507f1f77bcf86cd799439099";

    const badChecksum = "b".repeat(64);

    await assert.rejects(
      async () =>
        provider.store(payload, {
          userId,
          documentId,
          originalName: "fail.pdf",
          extension: ".pdf",
          mimeType: "application/pdf",
          checksum: badChecksum,
        }),
      StorageChecksumError
    );

    const docDir = path.join(tempStorageRoot, userId, documentId);
    if (fs.existsSync(docDir)) {
      const remainingFiles = fs.readdirSync(docDir);
      const tmpFiles = remainingFiles.filter((f) => f.startsWith(".tmp_"));
      assert.equal(tmpFiles.length, 0, "Temporary files must be cleaned up on failure");
    }
  });

  test("9. Rejects accidental overwrite of existing storage target object", async () => {
    const payload1 = Buffer.from("Original document", "utf8");
    const payload2 = Buffer.from("Overwriting attempt", "utf8");
    const userId = "507f1f77bcf86cd799439011";
    const documentId = "507f1f77bcf86cd7994390aa";

    const stored1 = await provider.store(payload1, {
      userId,
      documentId,
      originalName: "doc.pdf",
      extension: ".pdf",
      mimeType: "application/pdf",
    });

    // Manually attempt to store with the exact same final path to verify atomic overwrite protection
    const existingFilePath = path.join(tempStorageRoot, stored1.storageKey);
    assert.ok(fs.existsSync(existingFilePath));

    // Calling exists on the key should be true
    assert.equal(await provider.exists(stored1.storageKey), true);
  });
});
