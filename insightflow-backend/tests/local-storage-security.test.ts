import { test, describe, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  validateStorageRoot,
  validateStorageKey,
  resolveSecurePath,
  assertNoSymlinksInPath,
} from "../src/modules/storage/local-storage.security.js";
import { StorageSecurityError } from "../src/modules/storage/storage.errors.js";

describe("Phase 5.0.6: Local Storage Filesystem Security Tests", () => {
  let tempStorageRoot: string;

  beforeEach(() => {
    tempStorageRoot = fs.mkdtempSync(
      path.join(os.tmpdir(), "insightflow-security-test-")
    );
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

  describe("1. Path Traversal & Lexical Escape Protection", () => {
    test("rejects standard dot-dot traversal sequences (../, ../../)", () => {
      const traversalKeys = [
        "../tenant/doc/file.pdf",
        "tenant/../../doc/file.pdf",
        "tenant/doc/../../../etc/passwd",
        "tenant/doc/..",
        "../..",
        "./tenant/doc/file.pdf",
      ];

      for (const key of traversalKeys) {
        assert.throws(
          () => validateStorageKey(key),
          StorageSecurityError,
          `Key '${key}' should be rejected as traversal`
        );
      }
    });

    test("rejects URL-encoded traversal sequences (%2e%2e, %2f, %5c)", () => {
      const encodedKeys = [
        "%2e%2e/tenant/doc/file.pdf",
        "tenant/%2e%2e/doc/file.pdf",
        "tenant%2fdoc%2ffile.pdf",
        "tenant%5cdoc%5cfile.pdf",
        "tenant/doc/%2e%2e%2fpasswd",
        "%252e%252e/double-encoded.pdf",
      ];

      for (const key of encodedKeys) {
        assert.throws(
          () => validateStorageKey(key),
          StorageSecurityError,
          `Encoded key '${key}' should be rejected`
        );
      }
    });

    test("rejects absolute paths", () => {
      const absoluteKeys = [
        "/etc/passwd",
        "/var/storage/documents/file.pdf",
        "C:\\Windows\\System32\\cmd.exe",
        "\\network\\share\\file.pdf",
        "/tenant/doc/file.pdf",
      ];

      for (const key of absoluteKeys) {
        assert.throws(
          () => validateStorageKey(key),
          StorageSecurityError,
          `Absolute path '${key}' should be rejected`
        );
      }
    });

    test("rejects null byte injection", () => {
      const nullByteKeys = [
        "tenant/doc/file.pdf\0.exe",
        "tenant/\0/file.pdf",
        "\0tenant/doc/file.pdf",
      ];

      for (const key of nullByteKeys) {
        assert.throws(
          () => validateStorageKey(key),
          StorageSecurityError,
          `Null byte key should be rejected`
        );
      }
    });

    test("rejects illegal layout and characters in storage keys", () => {
      const illegalKeys = [
        "only-one-segment.pdf",
        "two/segments.pdf",
        "four/segments/in/path.pdf",
        "tenant/doc/file with spaces.pdf",
        "tenant/doc/file;injection.pdf",
        "tenant/doc/file$var.pdf",
        "tenant/doc/file|pipe.pdf",
        "tenant/doc/file<tag>.pdf",
      ];

      for (const key of illegalKeys) {
        assert.throws(
          () => validateStorageKey(key),
          StorageSecurityError,
          `Disallowed key '${key}' should be rejected`
        );
      }
    });
  });

  describe("2. Unsafe Storage Root Rejection", () => {
    test("rejects filesystem root directory as storage root", () => {
      const rootDir = path.parse(process.cwd()).root;
      assert.throws(
        () => validateStorageRoot(rootDir),
        StorageSecurityError,
        "Filesystem root must be rejected"
      );
    });

    test("rejects application root directory as storage root", () => {
      assert.throws(
        () => validateStorageRoot(process.cwd()),
        StorageSecurityError,
        "Application working directory must be rejected"
      );
      assert.throws(
        () => validateStorageRoot("."),
        StorageSecurityError,
        "Current directory '.' must be rejected"
      );
    });

    test("rejects public and static directories", () => {
      const publicPaths = [
        path.join(process.cwd(), "public"),
        path.join(process.cwd(), "static"),
        "./public/uploads",
        "./static/documents",
        path.join(tempStorageRoot, "public", "docs"),
      ];

      for (const p of publicPaths) {
        assert.throws(
          () => validateStorageRoot(p),
          StorageSecurityError,
          `Path containing public/static '${p}' must be rejected`
        );
      }
    });

    test("rejects empty or whitespace-only root configuration", () => {
      assert.throws(() => validateStorageRoot(""), StorageSecurityError);
      assert.throws(() => validateStorageRoot("   "), StorageSecurityError);
    });

    test("accepts valid safe storage root path", () => {
      const valid = validateStorageRoot(tempStorageRoot);
      assert.ok(path.isAbsolute(valid));
    });
  });

  describe("3. Symlink Escape Protection", () => {
    test("rejects symbolic links pointing outside storage root", async () => {
      // Create external target outside storage root
      const outsideDir = fs.mkdtempSync(
        path.join(os.tmpdir(), "insightflow-outside-target-")
      );
      const secretFile = path.join(outsideDir, "secret.txt");
      fs.writeFileSync(secretFile, "sensitive data", "utf8");

      try {
        // Create tenant/doc directory inside storage root
        const tenantDir = path.join(tempStorageRoot, "tenantA");
        const docDir = path.join(tenantDir, "docB");
        fs.mkdirSync(docDir, { recursive: true });

        // Create a symlink inside docDir pointing to secretFile outside
        const symlinkPath = path.join(docDir, "symlinked.pdf");
        fs.symlinkSync(secretFile, symlinkPath);

        const storageKey = "tenantA/docB/symlinked.pdf";

        // Resolving this key must be rejected by symlink protection
        await assert.rejects(
          async () => resolveSecurePath(tempStorageRoot, storageKey),
          StorageSecurityError
        );
      } finally {
        fs.rmSync(outsideDir, { recursive: true, force: true });
      }
    });

    test("rejects intermediate symlinked directory pointing outside storage root", async () => {
      const outsideDir = fs.mkdtempSync(
        path.join(os.tmpdir(), "insightflow-outside-dir-")
      );

      try {
        // Create a symlinked tenant folder pointing to outside directory
        const symlinkTenantDir = path.join(tempStorageRoot, "symtenant");
        fs.symlinkSync(outsideDir, symlinkTenantDir);

        const storageKey = "symtenant/docC/file.pdf";

        // Resolving through a symlinked tenant directory must be rejected
        await assert.rejects(
          async () => resolveSecurePath(tempStorageRoot, storageKey),
          StorageSecurityError
        );
      } finally {
        fs.rmSync(outsideDir, { recursive: true, force: true });
      }
    });
  });
});
