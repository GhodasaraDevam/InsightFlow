import { test, describe } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { DocxExtractor } from "../src/modules/document-processing/extractors/docx-extractor.js";
import {
  DocxPaginator,
  resolveLibreOfficeBinary,
} from "../src/modules/document-processing/extractors/docx-paginator.js";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const FIXTURES_DIR = path.join(__dirname, "fixtures");

const onePageDocx = fs.readFileSync(path.join(FIXTURES_DIR, "one-page.docx"));
const threePageDocx = fs.readFileSync(path.join(FIXTURES_DIR, "three-page.docx"));
const fivePageDocx = fs.readFileSync(path.join(FIXTURES_DIR, "five-page.docx"));
const longMultiSectionDocx = fs.readFileSync(
  path.join(FIXTURES_DIR, "long-multi-section.docx")
);

async function isLibreOfficeInstalled(): Promise<boolean> {
  const binary = await resolveLibreOfficeBinary();
  if (binary !== "soffice") {
    return true;
  }
  const pathDirs = (process.env.PATH || "").split(path.delimiter).filter(Boolean);
  for (const dir of pathDirs) {
    try {
      await fsp.access(path.join(dir, "soffice"), fs.constants.X_OK);
      return true;
    } catch {
      // continue searching PATH
    }
  }
  return false;
}

describe("DOCX Pagination (DocxPaginator & DocxExtractor)", () => {
  test("1. Disabled paginator preserves text extraction and marks pageCountAvailable=false", async () => {
    const paginator = new DocxPaginator({ enabled: false });
    const extractor = new DocxExtractor({ paginator });

    const result = await extractor.extract(threePageDocx);
    assert.strictEqual(result.pageCountAvailable, false);
    assert.strictEqual(result.pageCount, 1);
    assert.ok(result.rawText.includes("Three-Page DOCX Fixture"));
    assert.ok(result.wordCount > 0);
  });

  test("2. Missing LibreOffice binary fails gracefully and preserves DOCX text extraction", async () => {
    const paginator = new DocxPaginator({
      enabled: true,
      libreOfficePath: "/nonexistent/path/to/soffice-missing",
    });
    const extractor = new DocxExtractor({ paginator });

    const result = await extractor.extract(threePageDocx);
    assert.strictEqual(result.pageCountAvailable, false);
    assert.strictEqual(result.pageCount, 1);
    assert.ok(result.rawText.includes("Three-Page DOCX Fixture"));
  });

  test("3. Conversion failure and malformed PDF output are handled gracefully without temp dir leaks", async () => {
    const beforeDirs = new Set(
      (await fsp.readdir(os.tmpdir())).filter((d) => d.startsWith("insightflow-docx-"))
    );

    const failingPaginator = new DocxPaginator({
      enabled: true,
      convertToPdf: async () => {
        throw new Error("Simulated LibreOffice crash");
      },
    });
    const failingExtractor = new DocxExtractor({ paginator: failingPaginator });
    const res1 = await failingExtractor.extract(onePageDocx);
    assert.strictEqual(res1.pageCountAvailable, false);
    assert.ok(res1.rawText.includes("One-Page DOCX Fixture"));

    const corruptPdfPaginator = new DocxPaginator({
      enabled: true,
      convertToPdf: async (_input, outputDir) => {
        await fsp.writeFile(path.join(outputDir, "document.pdf"), Buffer.from("not-a-pdf"));
      },
    });
    const corruptExtractor = new DocxExtractor({ paginator: corruptPdfPaginator });
    const res2 = await corruptExtractor.extract(onePageDocx);
    assert.strictEqual(res2.pageCountAvailable, false);
    assert.ok(res2.rawText.includes("One-Page DOCX Fixture"));

    const afterDirs = (await fsp.readdir(os.tmpdir())).filter((d) =>
      d.startsWith("insightflow-docx-")
    );
    const leaked = afterDirs.filter((d) => !beforeDirs.has(d));
    assert.deepStrictEqual(leaked, []);
  });

  test("4. Enforces concurrency limit for simultaneous DOCX conversions", async () => {
    let active = 0;
    let maxObserved = 0;

    const paginator = new DocxPaginator({
      enabled: true,
      concurrency: 2,
      convertToPdf: async () => {
        active++;
        maxObserved = Math.max(maxObserved, active);
        await new Promise((r) => setTimeout(r, 30));
        active--;
        throw new Error("Simulated completion");
      },
    });

    await Promise.all([
      paginator.countPages(onePageDocx),
      paginator.countPages(onePageDocx),
      paginator.countPages(onePageDocx),
      paginator.countPages(onePageDocx),
    ]);

    assert.ok(maxObserved <= 2, `Expected max 2 concurrent conversions, got ${maxObserved}`);
    assert.strictEqual(maxObserved, 2);
  });

  test("5. Actual LibreOffice headless conversion computes exact page counts for 1, 3, 5, and multi-section DOCX fixtures", async (t) => {
    const available = await isLibreOfficeInstalled();
    if (!available) {
      t.skip("LibreOffice (soffice) is not installed in this environment");
      return;
    }

    const beforeDirs = new Set(
      (await fsp.readdir(os.tmpdir())).filter((d) => d.startsWith("insightflow-docx-"))
    );

    const extractor = new DocxExtractor({
      paginator: new DocxPaginator({ enabled: true, timeoutMs: 20000, concurrency: 2 }),
    });

    const oneRes = await extractor.extract(onePageDocx);
    assert.strictEqual(oneRes.pageCountAvailable, true);
    assert.strictEqual(oneRes.pageCount, 1);
    assert.ok(oneRes.rawText.includes("One-Page DOCX Fixture"));

    const threeRes = await extractor.extract(threePageDocx);
    assert.strictEqual(threeRes.pageCountAvailable, true);
    assert.strictEqual(threeRes.pageCount, 3);
    assert.ok(threeRes.rawText.includes("Page 3 content"));

    const fiveRes = await extractor.extract(fivePageDocx);
    assert.strictEqual(fiveRes.pageCountAvailable, true);
    assert.strictEqual(fiveRes.pageCount, 5);
    assert.ok(fiveRes.rawText.includes("Page 5 content"));

    const longRes = await extractor.extract(longMultiSectionDocx);
    assert.strictEqual(longRes.pageCountAvailable, true);
    assert.ok(longRes.pageCount >= 5, `Expected multi-page count >= 5, got ${longRes.pageCount}`);
    assert.ok(longRes.rawText.includes("Section 4: Architecture and Verification"));

    const afterDirs = (await fsp.readdir(os.tmpdir())).filter((d) =>
      d.startsWith("insightflow-docx-")
    );
    const leaked = afterDirs.filter((d) => !beforeDirs.has(d));
    assert.deepStrictEqual(leaked, []);
  });
});
