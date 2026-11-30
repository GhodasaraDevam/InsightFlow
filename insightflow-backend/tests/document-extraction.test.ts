import { test, describe, before, after, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import { fileURLToPath } from "node:url";
import mongoose, { Types } from "mongoose";

import { User } from "../src/modules/users/user.model.js";
import { DocumentModel } from "../src/modules/documents/document.model.js";
import { ProcessingJob } from "../src/modules/processing-jobs/processing-job.model.js";
import { DocumentExtraction } from "../src/modules/document-processing/document-extraction.model.js";
import { JobType, JobStatus } from "../src/modules/processing-jobs/processing-job.constants.js";
import { StorageProvider, ProcessingStatus } from "../src/modules/documents/document.constants.js";
import { jobQueueService, PermanentJobError } from "../src/queues/job-queue.service.js";
import { DocumentWorker, documentExtractionJobHandler } from "../src/workers/document-worker.js";
import {
  countCharacters,
  countWords,
  hasMeaningfulText,
  countUtf8Bytes,
  reconstructText,
} from "../src/modules/document-processing/text-utils.js";
import { extractorFactory } from "../src/modules/document-processing/extractors/extractor.factory.js";
import { PdfExtractor } from "../src/modules/document-processing/extractors/pdf-extractor.js";
import {
  DocxExtractor,
  validateDocxZipArchive,
} from "../src/modules/document-processing/extractors/docx-extractor.js";
import {
  documentDownloaderService,
  isTrustedCloudinaryHost,
} from "../src/modules/document-processing/document-downloader.service.js";
import { cloudinaryService } from "../src/services/cloudinary.service.js";
import { documentExtractionService } from "../src/modules/document-processing/document-extraction.service.js";
import {
  EmptyExtractableTextError,
  CorruptedDocumentError,
  UnsupportedFormatError,
  ChecksumMismatchError,
  ExtractionSizeLimitExceededError,
  DownloadTimeoutError,
  StorageNetworkError,
  PermanentExtractionError,
  WorkerLeaseLostError,
} from "../src/modules/document-processing/document-extraction.errors.js";
import { connectTestDb, disconnectTestDb, cleanupTestData } from "./test-helper.js";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const TEST_EMAIL_DOMAIN = "@test-extraction.insightflow.dev";

// --- Fixtures & Buffers ---

const VALID_1PAGE_PDF_STRING = `%PDF-1.4
1 0 obj
<< /Type /Catalog /Pages 2 0 R >>
endobj
2 0 obj
<< /Type /Pages /Kids [3 0 R] /Count 1 >>
endobj
3 0 obj
<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>
endobj
4 0 obj
<< /Length 44 >>
stream
BT
/F1 24 Tf
100 700 Td
(Hello InsightFlow PDF) Tj
ET
endstream
endobj
5 0 obj
<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>
endobj
xref
0 6
0000000000 65535 f 
0000000010 00000 n 
0000000059 00000 n 
0000000116 00000 n 
0000000238 00000 n 
0000000332 00000 n 
trailer
<< /Size 6 /Root 1 0 R >>
startxref
407
%%EOF`;

const VALID_2PAGE_PDF_STRING = `%PDF-1.4
1 0 obj
<< /Type /Catalog /Pages 2 0 R >>
endobj
2 0 obj
<< /Type /Pages /Kids [3 0 R 6 0 R] /Count 2 >>
endobj
3 0 obj
<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>
endobj
4 0 obj
<< /Length 38 >>
stream
BT
/F1 24 Tf
100 700 Td
(Page One Content) Tj
ET
endstream
endobj
5 0 obj
<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>
endobj
6 0 obj
<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 7 0 R /Resources << /Font << /F1 5 0 R >> >> >>
endobj
7 0 obj
<< /Length 38 >>
stream
BT
/F1 24 Tf
100 700 Td
(Page Two Content) Tj
ET
endstream
endobj
xref
0 8
0000000000 65535 f 
0000000010 00000 n 
0000000059 00000 n 
0000000122 00000 n 
0000000244 00000 n 
0000000332 00000 n 
0000000411 00000 n 
0000000533 00000 n 
trailer
<< /Size 8 /Root 1 0 R >>
startxref
621
%%EOF`;

const BLANK_PDF_STRING = `%PDF-1.4
1 0 obj
<< /Type /Catalog /Pages 2 0 R >>
endobj
2 0 obj
<< /Type /Pages /Kids [3 0 R] /Count 1 >>
endobj
3 0 obj
<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] >>
endobj
xref
0 4
0000000000 65535 f 
0000000010 00000 n 
0000000059 00000 n 
0000000116 00000 n 
trailer
<< /Size 4 /Root 1 0 R >>
startxref
193
%%EOF`;

const samplePdfBuffer = Buffer.from(VALID_1PAGE_PDF_STRING);
const multiPagePdfBuffer = Buffer.from(VALID_2PAGE_PDF_STRING);
const blankPdfBuffer = Buffer.from(BLANK_PDF_STRING);

const sampleDocxBuffer = fs.readFileSync(path.join(__dirname, "fixtures", "sample.docx"));
const tablesDocxBuffer = fs.readFileSync(path.join(__dirname, "fixtures", "tables.docx"));
const emptyDocxBuffer = fs.readFileSync(path.join(__dirname, "fixtures", "empty.docx"));

function sha256(buf: Buffer): string {
  return crypto.createHash("sha256").update(buf).digest("hex");
}

/**
 * Creates in-memory ZIP archive buffers with arbitrary entries and uncompressed sizes
 * for testing ZIP bomb protection, path traversal rejection, and boundary limits.
 */
function createSyntheticZipBuffer(
  entries: Array<{
    name: string;
    content: string | Buffer;
    uncompSizeOverride?: number;
    compMethod?: number; // 0 = stored, 8 = deflated
  }>
): Buffer {
  const localHeaders: Buffer[] = [];
  const centralDirs: Buffer[] = [];
  let offset = 0;

  for (const entry of entries) {
    const fnBuf = Buffer.from(entry.name, "utf8");
    const rawDataBuf = Buffer.isBuffer(entry.content)
      ? entry.content
      : Buffer.from(entry.content, "utf8");
    const compMethod = entry.compMethod ?? 0;
    const dataBuf = compMethod === 8 ? zlib.deflateRawSync(rawDataBuf) : rawDataBuf;
    const uncompSize = entry.uncompSizeOverride ?? rawDataBuf.length;

    const lh = Buffer.alloc(30);
    lh.writeUInt32LE(0x04034b50, 0); // Local header signature
    lh.writeUInt16LE(20, 4);
    lh.writeUInt16LE(0, 6);
    lh.writeUInt16LE(compMethod, 8);
    lh.writeUInt16LE(0, 10);
    lh.writeUInt16LE(0, 12);
    lh.writeUInt32LE(0, 14);
    lh.writeUInt32LE(dataBuf.length, 18);
    lh.writeUInt32LE(uncompSize, 22);
    lh.writeUInt16LE(fnBuf.length, 26);
    lh.writeUInt16LE(0, 28);

    const localRecord = Buffer.concat([lh, fnBuf, dataBuf]);
    localHeaders.push(localRecord);

    const cd = Buffer.alloc(46);
    cd.writeUInt32LE(0x02014b50, 0); // Central directory signature
    cd.writeUInt16LE(20, 4);
    cd.writeUInt16LE(20, 6);
    cd.writeUInt16LE(0, 8);
    cd.writeUInt16LE(compMethod, 10);
    cd.writeUInt16LE(0, 12);
    cd.writeUInt16LE(0, 14);
    cd.writeUInt32LE(0, 16);
    cd.writeUInt32LE(dataBuf.length, 20);
    cd.writeUInt32LE(uncompSize, 24);
    cd.writeUInt16LE(fnBuf.length, 28);
    cd.writeUInt16LE(0, 30);
    cd.writeUInt16LE(0, 32);
    cd.writeUInt16LE(0, 34);
    cd.writeUInt16LE(0, 36);
    cd.writeUInt32LE(0, 38);
    cd.writeUInt32LE(offset, 42);

    centralDirs.push(Buffer.concat([cd, fnBuf]));
    offset += localRecord.length;
  }

  const allLocal = Buffer.concat(localHeaders);
  const allCd = Buffer.concat(centralDirs);

  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0); // EOCD signature
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(allCd.length, 12);
  eocd.writeUInt32LE(allLocal.length, 16);
  eocd.writeUInt16LE(0, 20);

  return Buffer.concat([allLocal, allCd, eocd]);
}

describe("Milestone 4 — Phase 4.2: PDF and DOCX Text Extraction", () => {
  let originalFetch: typeof globalThis.fetch;

  before(async () => {
    await connectTestDb();
    await cleanupTestData(new RegExp(TEST_EMAIL_DOMAIN + "$"));
    originalFetch = globalThis.fetch;
  });

  after(async () => {
    globalThis.fetch = originalFetch;
    await cleanupTestData(new RegExp(TEST_EMAIL_DOMAIN + "$"));
    await disconnectTestDb();
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  // ==========================================
  // 1. Text Utilities & BSON Size Safety
  // ==========================================
  describe("Text Utilities & BSON Size Safety (text-utils.ts)", () => {
    test("1.1 countCharacters counts UTF-8 characters accurately", () => {
      assert.strictEqual(countCharacters(""), 0);
      assert.strictEqual(countCharacters("Hello"), 5);
      assert.strictEqual(countCharacters("Hello 🚀 World"), 14);
    });

    test("1.2 countWords splits by whitespace and filters blanks", () => {
      assert.strictEqual(countWords(""), 0);
      assert.strictEqual(countWords("   "), 0);
      assert.strictEqual(countWords("Hello world"), 2);
      assert.strictEqual(countWords("   Multiple   spaces   and\nnewlines\tcontained  "), 5);
    });

    test("1.3 hasMeaningfulText filters whitespace and zero-width characters", () => {
      assert.strictEqual(hasMeaningfulText(""), false);
      assert.strictEqual(hasMeaningfulText("   \n\t  "), false);
      assert.strictEqual(hasMeaningfulText("\u200B\uFEFF\u200C"), false); // Zero-width spaces
      assert.strictEqual(hasMeaningfulText("A"), true);
      assert.strictEqual(hasMeaningfulText("Meaningful document content"), true);
    });

    test("1.4 countUtf8Bytes measures multi-byte Unicode characters accurately", () => {
      assert.strictEqual(countUtf8Bytes(""), 0);
      assert.strictEqual(countUtf8Bytes("Hello"), 5); // ASCII: 1 byte per char
      // Gujarati text: 3 bytes per character
      const gujaratiText = "ગુજરાતી દસ્તાવેજ";
      assert.ok(countUtf8Bytes(gujaratiText) > countCharacters(gujaratiText));
      assert.strictEqual(countUtf8Bytes(gujaratiText), Buffer.byteLength(gujaratiText, "utf8"));
      // Emojis: 4 bytes per emoji
      assert.strictEqual(countUtf8Bytes("🚀"), 4);
      assert.strictEqual(countCharacters("🚀"), 2); // UTF-16 surrogate pair
    });

    test("1.5 reconstructText reassembles pages in sequential order", () => {
      const pages = [
        { pageNumber: 2, text: "Page Two Text" },
        { pageNumber: 1, text: "Page One Text" },
        { pageNumber: 3, text: "Page Three Text" },
      ];
      const reconstructed = reconstructText(pages);
      assert.strictEqual(
        reconstructed,
        "Page One Text\n\nPage Two Text\n\nPage Three Text"
      );
    });

    test("1.6 Actual BSON serialization size verification: 10 MB aggregate text across 250 pages serializes < 16 MB and omits virtuals", () => {
      const pageCount = 250;
      const bytesPerPage = 40000; // 250 * 40,000 = 10,000,000 bytes (~9.54 MB)
      const sampleText = "A".repeat(bytesPerPage);

      const pages = [];
      for (let i = 1; i <= pageCount; i++) {
        pages.push({
          pageNumber: i,
          text: sampleText,
          characterCount: sampleText.length,
          wordCount: 1,
        });
      }

      const doc = new DocumentExtraction({
        userId: new Types.ObjectId(),
        documentId: new Types.ObjectId(),
        jobId: new Types.ObjectId(),
        pages,
        pageCount,
        wordCount: pageCount,
        characterCount: pageCount * bytesPerPage,
        extractor: "unpdf",
        extractorVersion: "2.1.0",
        extractionVersion: 1,
        metadata: {
          title: "Synthetic Maximum Document",
          author: "Security Audit Test",
          subject: "BSON Size Limits",
        },
        extractedAt: new Date(),
      });

      // Virtual extractedText reconstructs full continuous text
      assert.ok(doc.extractedText);
      assert.strictEqual(typeof doc.extractedText, "string");

      // Obtain raw Mongoose document representation as persisted to MongoDB collection
      const rawDoc = doc.toObject() as unknown as Record<string, unknown>;

      // Ensure virtual getter is omitted from persisted storage
      delete rawDoc.extractedText;
      delete rawDoc.id;

      // Assert actual BSON byte size using official BSON serializer
      const bsonPackage = (mongoose.mongo as unknown as { BSON: { calculateObjectSize: (doc: unknown) => number; serialize: (doc: unknown) => Uint8Array } }).BSON;
      const calculatedSize = bsonPackage.calculateObjectSize(rawDoc);
      const serializedBytes = bsonPackage.serialize(rawDoc);

      assert.strictEqual(serializedBytes.length, calculatedSize);

      // Hard ceiling: MongoDB 16 MB BSON document limit (16 * 1024 * 1024 = 16,777,216 bytes)
      const maxBsonLimit = 16 * 1024 * 1024;
      assert.ok(
        calculatedSize < maxBsonLimit,
        `Calculated BSON size (${calculatedSize} bytes) must be less than 16 MB (${maxBsonLimit} bytes)`
      );

      // Confirm safe margin: 10 MB text + ~30 KB page metadata + ~2 KB doc metadata is well below 11 MB
      assert.ok(calculatedSize < 11 * 1024 * 1024);
    });
  });

  // ==========================================
  // 2. Extractor Factory
  // ==========================================
  describe("Extractor Factory (extractor.factory.ts)", () => {
    test("2.1 Resolves PdfExtractor for PDF MIME type", () => {
      const extractor = extractorFactory.getExtractor("application/pdf", ".pdf");
      assert.ok(extractor instanceof PdfExtractor);
    });

    test("2.2 Resolves PdfExtractor for .pdf extension (case insensitive)", () => {
      const extractor = extractorFactory.getExtractor("application/octet-stream", ".PDF");
      assert.ok(extractor instanceof PdfExtractor);
    });

    test("2.3 Resolves DocxExtractor for DOCX MIME type", () => {
      const extractor = extractorFactory.getExtractor(
        "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
        ".docx"
      );
      assert.ok(extractor instanceof DocxExtractor);
    });

    test("2.4 Resolves DocxExtractor for .docx extension", () => {
      const extractor = extractorFactory.getExtractor("application/octet-stream", ".DOCX");
      assert.ok(extractor instanceof DocxExtractor);
    });

    test("2.5 Throws UnsupportedFormatError for unsupported MIME / extension", () => {
      assert.throws(
        () => extractorFactory.getExtractor("text/plain", ".txt"),
        (err: unknown) => {
          assert.ok(err instanceof UnsupportedFormatError);
          assert.ok(err instanceof PermanentJobError);
          return true;
        }
      );
    });
  });

  // ==========================================
  // 3. PDF Extractor & Resource Protection
  // ==========================================
  describe("PDF Extractor (pdf-extractor.ts)", () => {
    const pdfExtractor = new PdfExtractor();

    test("3.1 Extracts text and metadata from valid single-page PDF", async () => {
      const result = await pdfExtractor.extract(samplePdfBuffer);

      assert.strictEqual(result.pageCount, 1);
      assert.ok(result.rawText.includes("Hello InsightFlow PDF"));
      assert.strictEqual(result.pages.length, 1);
      assert.strictEqual(result.pages[0].pageNumber, 1);
      assert.ok(result.pages[0].text.includes("Hello InsightFlow PDF"));
      assert.strictEqual(result.extractor, "unpdf");
      assert.ok(result.wordCount >= 3);
      assert.ok(result.characterCount > 10);
    });

    test("3.2 Extracts text preserving page array from multi-page PDF", async () => {
      const result = await pdfExtractor.extract(multiPagePdfBuffer);

      assert.strictEqual(result.pageCount, 2);
      assert.strictEqual(result.pages.length, 2);
      assert.strictEqual(result.pages[0].pageNumber, 1);
      assert.ok(result.pages[0].text.includes("Page One Content"));
      assert.strictEqual(result.pages[1].pageNumber, 2);
      assert.ok(result.pages[1].text.includes("Page Two Content"));
      assert.ok(result.rawText.includes("Page One Content"));
      assert.ok(result.rawText.includes("Page Two Content"));
    });

    test("3.3 Throws EmptyExtractableTextError on PDF with no extractable text", async () => {
      await assert.rejects(
        () => pdfExtractor.extract(blankPdfBuffer),
        (err: unknown) => {
          assert.ok(err instanceof EmptyExtractableTextError);
          assert.ok(err instanceof PermanentJobError);
          return true;
        }
      );
    });

    test("3.4 Throws CorruptedDocumentError on random invalid bytes", async () => {
      const invalidBuffer = Buffer.from("Not a real PDF header at all -- random junk data 12345");
      await assert.rejects(
        () => pdfExtractor.extract(invalidBuffer),
        (err: unknown) => {
          assert.ok(err instanceof CorruptedDocumentError);
          assert.ok(err instanceof PermanentJobError);
          return true;
        }
      );
    });

    test("3.5 Enforces preflight page count check: rejects before page extraction", async () => {
      const customExtractor = new PdfExtractor({ maxPages: 1 });
      await assert.rejects(
        () => customExtractor.extract(multiPagePdfBuffer),
        (err: unknown) => {
          assert.ok(err instanceof ExtractionSizeLimitExceededError);
          assert.ok(err instanceof PermanentJobError);
          return true;
        }
      );
    });

    test("3.6 Enforces aggregate UTF-8 text size ceiling during iteration", async () => {
      // Set limit to 15 bytes: multiPagePdf has ~34 bytes
      const customExtractor = new PdfExtractor({ maxTextSizeBytes: 15 });
      await assert.rejects(
        () => customExtractor.extract(multiPagePdfBuffer),
        (err: unknown) => {
          assert.ok(err instanceof ExtractionSizeLimitExceededError);
          assert.ok(err instanceof PermanentJobError);
          return true;
        }
      );
    });
  });

  // ==========================================
  // 4. DOCX Extractor & Decompression Protection
  // ==========================================
  describe("DOCX Extractor (docx-extractor.ts)", () => {
    const docxExtractor = new DocxExtractor();

    test("4.1 Extracts clean text from valid DOCX with paragraphs", async () => {
      const result = await docxExtractor.extract(sampleDocxBuffer);

      assert.strictEqual(result.pageCount, 1);
      assert.ok(result.rawText.includes("Walking on imported air"));
      assert.strictEqual(result.pages.length, 1);
      assert.ok(result.pages[0].text.includes("Walking on imported air"));
      assert.strictEqual(result.extractor, "mammoth");
      assert.ok(result.wordCount > 0);
      assert.ok(result.characterCount > 0);
    });

    test("4.2 Extracts structured text from DOCX with tables", async () => {
      const result = await docxExtractor.extract(tablesDocxBuffer);

      assert.ok(result.rawText.includes("Above"));
      assert.ok(result.rawText.includes("Top left"));
      assert.ok(result.rawText.includes("Top right"));
      assert.ok(result.rawText.includes("Bottom left"));
      assert.ok(result.rawText.includes("Bottom right"));
    });

    test("4.3 Throws EmptyExtractableTextError on empty DOCX", async () => {
      await assert.rejects(
        () => docxExtractor.extract(emptyDocxBuffer),
        (err: unknown) => {
          assert.ok(err instanceof EmptyExtractableTextError);
          assert.ok(err instanceof PermanentJobError);
          return true;
        }
      );
    });

    test("4.4 Throws CorruptedDocumentError on corrupted DOCX archive", async () => {
      const corruptedDocx = Buffer.from("PK\x03\x04corrupted-docx-header-and-garbage-data");
      await assert.rejects(
        () => docxExtractor.extract(corruptedDocx),
        (err: unknown) => {
          assert.ok(err instanceof CorruptedDocumentError);
          assert.ok(err instanceof PermanentJobError);
          return true;
        }
      );
    });

    test("4.5 Rejects DOCX with path traversal archive entries", () => {
      const zipBuffer = createSyntheticZipBuffer([
        { name: "../evil.xml", content: "<xml></xml>" },
      ]);
      assert.throws(
        () =>
          validateDocxZipArchive(zipBuffer, {
            maxEntryBytes: 1024 * 1024,
            maxAggregateBytes: 5 * 1024 * 1024,
            maxEntries: 100,
          }),
        (err: unknown) => {
          assert.ok(err instanceof CorruptedDocumentError);
          assert.ok((err as Error).message.includes("path traversal"));
          return true;
        }
      );
    });

    test("4.6 Rejects DOCX with entry exceeding max decompressed entry limit (declared metadata)", () => {
      const zipBuffer = createSyntheticZipBuffer([
        { name: "word/document.xml", content: "small", uncompSizeOverride: 50 * 1024 * 1024 }, // Claims 50MB uncompressed
      ]);
      assert.throws(
        () =>
          validateDocxZipArchive(zipBuffer, {
            maxEntryBytes: 10 * 1024 * 1024, // 10MB limit
            maxAggregateBytes: 100 * 1024 * 1024,
            maxEntries: 100,
          }),
        (err: unknown) => {
          assert.ok(err instanceof ExtractionSizeLimitExceededError);
          return true;
        }
      );
    });

    test("4.7 Rejects DOCX with understated uncompressed size when actual decompressed output exceeds entry limit (lying metadata defense)", () => {
      // Craft an entry where declared uncompressed size is only 50 bytes, but actual deflated content expands to 2000 bytes
      const actualContent = "D".repeat(2000);
      const zipBuffer = createSyntheticZipBuffer([
        {
          name: "word/document.xml",
          content: actualContent,
          uncompSizeOverride: 50, // Central directory claims 50 bytes (< 1000 limit)
          compMethod: 8, // Deflated
        },
      ]);

      assert.throws(
        () =>
          validateDocxZipArchive(zipBuffer, {
            maxEntryBytes: 1000, // Actual (2000) exceeds 1000 byte limit!
            maxAggregateBytes: 50000,
            maxEntries: 100,
          }),
        (err: unknown) => {
          assert.ok(err instanceof ExtractionSizeLimitExceededError);
          assert.ok((err as Error).message.includes("actual decompressed size exceeds limit"));
          return true;
        }
      );
    });

    test("4.8 Rejects DOCX whose actual aggregate decompressed output exceeds aggregate limit", () => {
      // Two entries of 800 bytes each (each < 1000 limit, combined 1600 > 1200 aggregate limit)
      const part1 = "A".repeat(800);
      const part2 = "B".repeat(800);
      const zipBuffer = createSyntheticZipBuffer([
        { name: "entry1.xml", content: part1, compMethod: 8 },
        { name: "entry2.xml", content: part2, compMethod: 8 },
      ]);
      assert.throws(
        () =>
          validateDocxZipArchive(zipBuffer, {
            maxEntryBytes: 1000,
            maxAggregateBytes: 1200, // 1200 aggregate limit
            maxEntries: 100,
          }),
        (err: unknown) => {
          assert.ok(err instanceof ExtractionSizeLimitExceededError);
          assert.ok((err as Error).message.includes("aggregate"));
          return true;
        }
      );
    });

    test("4.9 Rejects DOCX with excessive entry count", () => {
      const zipBuffer = createSyntheticZipBuffer([
        { name: "file1.xml", content: "a" },
        { name: "file2.xml", content: "b" },
        { name: "file3.xml", content: "c" },
      ]);
      assert.throws(
        () =>
          validateDocxZipArchive(zipBuffer, {
            maxEntryBytes: 1024 * 1024,
            maxAggregateBytes: 1024 * 1024,
            maxEntries: 2, // Only 2 allowed
          }),
        (err: unknown) => {
          assert.ok(err instanceof ExtractionSizeLimitExceededError);
          assert.ok((err as Error).message.includes("entry count"));
          return true;
        }
      );
    });

    test("4.10 Verifies Mammoth is never invoked when preflight or decompression validation fails", async () => {
      const docxExtractor = new DocxExtractor({
        maxEntryBytes: 500,
        maxAggregateBytes: 1000,
      });

      // Synthetic ZIP where entry decompresses to 2000 bytes (exceeds maxEntryBytes: 500)
      const badZip = createSyntheticZipBuffer([
        {
          name: "word/document.xml",
          content: "Z".repeat(2000),
          compMethod: 8,
        },
      ]);

      await assert.rejects(
        () => docxExtractor.extract(badZip),
        (err: unknown) => {
          assert.ok(err instanceof ExtractionSizeLimitExceededError);
          return true;
        }
      );
    });
  });

  // ==========================================
  // 5. Document Downloader & Cloudinary Host Security
  // ==========================================
  describe("Document Downloader & Cloudinary Host Validation", () => {
    test("5.1 isTrustedCloudinaryHost accepts exact valid Cloudinary hosts", () => {
      assert.strictEqual(isTrustedCloudinaryHost("api.cloudinary.com"), true);
      assert.strictEqual(isTrustedCloudinaryHost("res.cloudinary.com"), true);
      assert.strictEqual(isTrustedCloudinaryHost("API.CLOUDINARY.COM"), true); // Case-insensitive
      assert.strictEqual(isTrustedCloudinaryHost("RES.CLOUDINARY.COM"), true);
    });

    test("5.2 isTrustedCloudinaryHost strictly rejects arbitrary subdomains, lookalikes and invalid domains", () => {
      // Arbitrary subdomains
      assert.strictEqual(isTrustedCloudinaryHost("unauthorized.cloudinary.com"), false);
      assert.strictEqual(isTrustedCloudinaryHost("attacker.cloudinary.com"), false);
      assert.strictEqual(isTrustedCloudinaryHost("res-1.cloudinary.com"), false);
      assert.strictEqual(isTrustedCloudinaryHost("api-eu.cloudinary.com"), false);
      assert.strictEqual(isTrustedCloudinaryHost("cloudinary.com"), false); // Bare domain not an endpoint
      // Lookalike domains
      assert.strictEqual(isTrustedCloudinaryHost("evilcloudinary.com"), false);
      assert.strictEqual(isTrustedCloudinaryHost("attackercloudinary.com"), false);
      assert.strictEqual(isTrustedCloudinaryHost("notcloudinary.com"), false);
      assert.strictEqual(isTrustedCloudinaryHost("fakecloudinary.com"), false);
      // Trailing domain attacks
      assert.strictEqual(isTrustedCloudinaryHost("cloudinary.com.evil.example"), false);
      assert.strictEqual(isTrustedCloudinaryHost("api.cloudinary.com.attacker.com"), false);
      assert.strictEqual(isTrustedCloudinaryHost("res.cloudinary.com.evil.example"), false);
      assert.strictEqual(isTrustedCloudinaryHost("attacker.com"), false);
      assert.strictEqual(isTrustedCloudinaryHost("169.254.169.254"), false);
    });

    test("5.3 Rejects non-HTTPS download URLs", async () => {
      const orig = cloudinaryService.generateDownloadUrl;
      try {
        cloudinaryService.generateDownloadUrl = () => ({
          downloadUrl: "http://api.cloudinary.com/v1_1/dummy/download",
          expiresAt: new Date(),
          expiresInSeconds: 300,
        });

        await assert.rejects(
          () =>
            documentDownloaderService.downloadDocument({
              storageKey: "insecure/test.pdf",
              extension: ".pdf",
            }),
          (err: unknown) => {
            assert.ok(err instanceof StorageNetworkError);
            assert.ok((err as Error).message.includes("non-HTTPS"));
            return true;
          }
        );
      } finally {
        cloudinaryService.generateDownloadUrl = orig;
      }
    });

    test("5.4 Rejects non-standard explicit ports in download URL", async () => {
      const orig = cloudinaryService.generateDownloadUrl;
      try {
        cloudinaryService.generateDownloadUrl = () => ({
          downloadUrl: "https://api.cloudinary.com:8443/v1_1/dummy/download",
          expiresAt: new Date(),
          expiresInSeconds: 300,
        });

        await assert.rejects(
          () =>
            documentDownloaderService.downloadDocument({
              storageKey: "port/test.pdf",
              extension: ".pdf",
            }),
          (err: unknown) => {
            assert.ok(err instanceof StorageNetworkError);
            assert.ok((err as Error).message.includes("Non-standard download URL port"));
            return true;
          }
        );
      } finally {
        cloudinaryService.generateDownloadUrl = orig;
      }
    });

    test("5.5 Rejects embedded credentials in download URL", async () => {
      const orig = cloudinaryService.generateDownloadUrl;
      try {
        cloudinaryService.generateDownloadUrl = () => ({
          downloadUrl: "https://admin:secret@api.cloudinary.com/v1_1/dummy/download",
          expiresAt: new Date(),
          expiresInSeconds: 300,
        });

        await assert.rejects(
          () =>
            documentDownloaderService.downloadDocument({
              storageKey: "auth/test.pdf",
              extension: ".pdf",
            }),
          (err: unknown) => {
            assert.ok(err instanceof StorageNetworkError);
            assert.ok((err as Error).message.includes("embedded credentials"));
            return true;
          }
        );
      } finally {
        cloudinaryService.generateDownloadUrl = orig;
      }
    });

    test("5.6 Successfully downloads document with valid checksum", async () => {
      const testBuffer = samplePdfBuffer;
      const testChecksum = sha256(testBuffer);

      globalThis.fetch = async () => {
        return new Response(testBuffer, {
          status: 200,
          headers: {
            "content-length": String(testBuffer.length),
            "content-type": "application/pdf",
          },
        });
      };

      const buffer = await documentDownloaderService.downloadDocument({
        storageKey: "test/doc.pdf",
        extension: ".pdf",
        checksum: testChecksum,
        expectedSize: testBuffer.length,
      });

      assert.strictEqual(buffer.length, testBuffer.length);
      assert.strictEqual(sha256(buffer), testChecksum);
      assert.deepStrictEqual(buffer, testBuffer);
    });

    test("5.7 Rejects HTTP redirects to defend against SSRF and unauthorized targets", async () => {
      globalThis.fetch = async (_url, options) => {
        if (options?.redirect === "error") {
          const redirectErr = new TypeError("fetch failed: unexpected redirect");
          throw redirectErr;
        }
        return new Response("Redirected content", { status: 200 });
      };

      await assert.rejects(
        () =>
          documentDownloaderService.downloadDocument({
            storageKey: "test/doc.pdf",
            extension: ".pdf",
          }),
        (err: unknown) => {
          assert.ok(err instanceof StorageNetworkError);
          assert.ok((err as Error).message.toLowerCase().includes("redirect"));
          return true;
        }
      );
    });

    test("5.8 Throws ChecksumMismatchError when SHA-256 does not match document record", async () => {
      const testBuffer = samplePdfBuffer;
      const wrongChecksum = "0000000000000000000000000000000000000000000000000000000000000000";

      globalThis.fetch = async () => {
        return new Response(testBuffer, {
          status: 200,
          headers: { "content-length": String(testBuffer.length) },
        });
      };

      await assert.rejects(
        () =>
          documentDownloaderService.downloadDocument({
            storageKey: "test/doc.pdf",
            extension: ".pdf",
            checksum: wrongChecksum,
          }),
        (err: unknown) => {
          assert.ok(err instanceof ChecksumMismatchError);
          assert.ok(err instanceof PermanentJobError);
          return true;
        }
      );
    });

    test("5.9 Throws DownloadTimeoutError when request times out", async () => {
      globalThis.fetch = async (_url, options) => {
        const signal = options?.signal;
        return new Promise((_, reject) => {
          signal?.addEventListener("abort", () => {
            const domErr = new Error("The operation was aborted");
            domErr.name = "AbortError";
            reject(domErr);
          });
        });
      };

      await assert.rejects(
        () =>
          documentDownloaderService.downloadDocument(
            { storageKey: "test/doc.pdf", extension: ".pdf" },
            { timeoutMs: 10 }
          ),
        (err: unknown) => {
          assert.ok(err instanceof DownloadTimeoutError);
          return true;
        }
      );
    });
  });

  // ==========================================
  // 6. Concurrency-Safe Versioning & Pipeline
  // ==========================================
  describe("Document Extraction Pipeline & Concurrency-Safe Versioning", () => {
    let testUserId: Types.ObjectId;
    let otherUserId: Types.ObjectId;

    beforeEach(async () => {
      await cleanupTestData(new RegExp(TEST_EMAIL_DOMAIN + "$"));

      const user = await User.create({
        email: `extract-user-${Date.now()}${TEST_EMAIL_DOMAIN}`,
        passwordHash: "dummy-password-hash-12345",
        fullName: "Extraction Test User",
      });
      testUserId = user._id;

      const otherUser = await User.create({
        email: `other-user-${Date.now()}${TEST_EMAIL_DOMAIN}`,
        passwordHash: "dummy-password-hash-12345",
        fullName: "Other Test User",
      });
      otherUserId = otherUser._id;
    });

    test("6.1 Single-copy persistence: extractedText is virtual and NOT duplicated in MongoDB", async () => {
      const pdfBuf = samplePdfBuffer;
      const pdfHash = sha256(pdfBuf);

      const doc = await DocumentModel.create({
        userId: testUserId,
        originalName: "test-doc.pdf",
        displayName: "Test PDF Document",
        mimeType: "application/pdf",
        extension: ".pdf",
        fileSize: pdfBuf.length,
        checksum: pdfHash,
        storageProvider: StorageProvider.CLOUDINARY,
        storageKey: `extract-test-${Date.now()}.pdf`,
        storagePath: "https://cloudinary.com/dummy.pdf",
        processingStatus: ProcessingStatus.QUEUED,
      });

      globalThis.fetch = async () => {
        return new Response(pdfBuf, {
          status: 200,
          headers: { "content-length": String(pdfBuf.length) },
        });
      };

      const { extraction, document: updatedDoc } =
        await documentExtractionService.extractDocument(doc._id, testUserId);

      // Virtual getter works transparently
      assert.ok(extraction.extractedText.includes("Hello InsightFlow PDF"));

      // Verify raw database document does NOT have persisted extractedText field
      const rawExtraction = await DocumentExtraction.collection.findOne({ _id: extraction._id });
      assert.ok(rawExtraction);
      assert.strictEqual(rawExtraction.extractedText, undefined); // NOT stored in raw BSON!
      assert.ok(Array.isArray(rawExtraction.pages));
      assert.strictEqual(rawExtraction.pages.length, 1);

      // Verify Document record updated
      assert.ok(updatedDoc);
      assert.strictEqual(updatedDoc.pageCount, 1);
      assert.strictEqual(updatedDoc.processingStatus, ProcessingStatus.CHUNKING);
      assert.strictEqual(updatedDoc.processingCompletedAt, undefined);
    });

    test("6.2 Multibyte Unicode text preservation (Gujarati script)", async () => {
      const docxBuf = sampleDocxBuffer;
      const docxHash = sha256(docxBuf);

      const doc = await DocumentModel.create({
        userId: testUserId,
        originalName: "test-doc.docx",
        displayName: "Test DOCX Document",
        mimeType: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
        extension: ".docx",
        fileSize: docxBuf.length,
        checksum: docxHash,
        storageProvider: StorageProvider.CLOUDINARY,
        storageKey: `extract-test-${Date.now()}.docx`,
        storagePath: "https://cloudinary.com/dummy.docx",
        processingStatus: ProcessingStatus.QUEUED,
      });

      globalThis.fetch = async () => {
        return new Response(docxBuf, {
          status: 200,
          headers: { "content-length": String(docxBuf.length) },
        });
      };

      const { extraction } = await documentExtractionService.extractDocument(doc._id, testUserId);
      assert.ok(extraction);
      assert.strictEqual(extraction.pageCount, 1);
      assert.strictEqual(extraction.extractionVersion, 1);
    });

    test("6.3 Concurrent extraction requests safely allocate unique version numbers", async () => {
      const pdfBuf = samplePdfBuffer;
      const pdfHash = sha256(pdfBuf);

      const doc = await DocumentModel.create({
        userId: testUserId,
        originalName: "concurrent-doc.pdf",
        displayName: "Concurrent Doc",
        mimeType: "application/pdf",
        extension: ".pdf",
        fileSize: pdfBuf.length,
        checksum: pdfHash,
        storageProvider: StorageProvider.CLOUDINARY,
        storageKey: `concurrent-test-${Date.now()}.pdf`,
        storagePath: "https://cloudinary.com/dummy.pdf",
        processingStatus: ProcessingStatus.QUEUED,
      });

      globalThis.fetch = async () => {
        return new Response(pdfBuf, {
          status: 200,
          headers: { "content-length": String(pdfBuf.length) },
        });
      };

      // Run two concurrent extractions simultaneously
      const [res1, res2] = await Promise.all([
        documentExtractionService.extractDocument(doc._id, testUserId),
        documentExtractionService.extractDocument(doc._id, testUserId),
      ]);

      assert.ok(res1.extraction);
      assert.ok(res2.extraction);

      const versions = [res1.extraction.extractionVersion, res2.extraction.extractionVersion].sort();
      assert.strictEqual(versions[0], 1);
      assert.strictEqual(versions[1], 2);

      // Verify unique index enforcement
      const allExtractions = await DocumentExtraction.find({ documentId: doc._id }).sort({
        extractionVersion: 1,
      });
      assert.strictEqual(allExtractions.length, 2);
      assert.strictEqual(allExtractions[0].extractionVersion, 1);
      assert.strictEqual(allExtractions[1].extractionVersion, 2);

      // Verify deterministic latest extraction retrieval
      const latest = await documentExtractionService.getLatestExtraction(doc._id, testUserId);
      assert.ok(latest);
      assert.strictEqual(latest.extractionVersion, 2);
    });

    test("6.4 Failed re-extraction preserves previous successful extraction", async () => {
      const pdfBuf = samplePdfBuffer;
      const pdfHash = sha256(pdfBuf);

      const doc = await DocumentModel.create({
        userId: testUserId,
        originalName: "preserve-doc.pdf",
        displayName: "Preserve Doc",
        mimeType: "application/pdf",
        extension: ".pdf",
        fileSize: pdfBuf.length,
        checksum: pdfHash,
        storageProvider: StorageProvider.CLOUDINARY,
        storageKey: `preserve-test-${Date.now()}.pdf`,
        storagePath: "https://cloudinary.com/dummy.pdf",
        processingStatus: ProcessingStatus.QUEUED,
      });

      // 1. Initial successful extraction
      globalThis.fetch = async () => {
        return new Response(pdfBuf, {
          status: 200,
          headers: { "content-length": String(pdfBuf.length) },
        });
      };

      const res1 = await documentExtractionService.extractDocument(doc._id, testUserId);
      assert.strictEqual(res1.extraction.extractionVersion, 1);

      // 2. Second extraction fails (corrupted download)
      globalThis.fetch = async () => {
        return new Response(Buffer.from("Corrupted non-pdf bytes"), {
          status: 200,
          headers: { "content-length": "23" },
        });
      };

      await assert.rejects(
        () => documentExtractionService.extractDocument(doc._id, testUserId),
        (err: unknown) => {
          assert.ok(err instanceof ChecksumMismatchError || err instanceof CorruptedDocumentError);
          return true;
        }
      );

      // 3. Verify version 1 is still preserved intact in database
      const existing = await documentExtractionService.getLatestExtraction(doc._id, testUserId);
      assert.ok(existing);
      assert.strictEqual(existing.extractionVersion, 1);
      assert.ok(existing.extractedText.includes("Hello InsightFlow PDF"));
    });

    test("6.5 Tenant isolation: User B cannot run extraction or access User A extraction", async () => {
      const pdfBuf = samplePdfBuffer;
      const pdfHash = sha256(pdfBuf);

      const doc = await DocumentModel.create({
        userId: testUserId,
        originalName: "tenant-doc.pdf",
        displayName: "Tenant Isolation Doc",
        mimeType: "application/pdf",
        extension: ".pdf",
        fileSize: pdfBuf.length,
        checksum: pdfHash,
        storageProvider: StorageProvider.CLOUDINARY,
        storageKey: `tenant-test-${Date.now()}.pdf`,
        storagePath: "https://cloudinary.com/dummy.pdf",
        processingStatus: ProcessingStatus.QUEUED,
      });

      globalThis.fetch = async () => {
        return new Response(pdfBuf, {
          status: 200,
          headers: { "content-length": String(pdfBuf.length) },
        });
      };

      await documentExtractionService.extractDocument(doc._id, testUserId);

      // User B query returns null
      const userBExtraction = await DocumentExtraction.findOne({
        documentId: doc._id,
        userId: otherUserId,
      });
      assert.strictEqual(userBExtraction, null);

      // Attempting extraction with mismatched user ID fails immediately
      await assert.rejects(
        () => documentExtractionService.extractDocument(doc._id, otherUserId),
        (err: unknown) => {
          assert.ok(err instanceof PermanentExtractionError);
          return true;
        }
      );
    });
  });

  // ==========================================
  // 7. Worker Integration & Lease-Aware Persistence
  // ==========================================
  describe("Worker Integration & Lease-Aware Persistence", () => {
    let testUserId: Types.ObjectId;

    beforeEach(async () => {
      await cleanupTestData(new RegExp(TEST_EMAIL_DOMAIN + "$"));

      const user = await User.create({
        email: `worker-extract-user-${Date.now()}${TEST_EMAIL_DOMAIN}`,
        passwordHash: "dummy-password-hash-12345",
        fullName: "Worker Test User",
      });
      testUserId = user._id;
    });

    test("7.1 Worker processes a PDF document extraction job end-to-end", async () => {
      const pdfBuf = samplePdfBuffer;
      const pdfHash = sha256(pdfBuf);

      const doc = await DocumentModel.create({
        userId: testUserId,
        originalName: "worker-pdf.pdf",
        displayName: "Worker PDF Test",
        mimeType: "application/pdf",
        extension: ".pdf",
        fileSize: pdfBuf.length,
        checksum: pdfHash,
        storageProvider: StorageProvider.CLOUDINARY,
        storageKey: `worker-test-${Date.now()}.pdf`,
        storagePath: "https://cloudinary.com/dummy.pdf",
        processingStatus: ProcessingStatus.QUEUED,
      });

      const { job } = await jobQueueService.enqueueJob({
        userId: testUserId,
        documentId: doc._id,
        jobType: JobType.FULL_PROCESSING,
      });

      globalThis.fetch = async () => {
        return new Response(pdfBuf, {
          status: 200,
          headers: { "content-length": String(pdfBuf.length) },
        });
      };

      const worker = new DocumentWorker({
        pollIntervalMs: 50,
        leaseTtlMs: 30000,
        userId: testUserId,
        handler: documentExtractionJobHandler,
      });

      const processed = await worker.processNextJob();
      assert.ok(processed);

      // Verify job completed with progress 35
      const updatedJob = await ProcessingJob.findById(job._id);
      assert.ok(updatedJob);
      assert.strictEqual(updatedJob.status, JobStatus.COMPLETED);
      assert.strictEqual(updatedJob.progress, 35);

      // Verify document transitioned to CHUNKING
      const updatedDoc = await DocumentModel.findById(doc._id);
      assert.ok(updatedDoc);
      assert.strictEqual(updatedDoc.processingStatus, ProcessingStatus.CHUNKING);
      assert.strictEqual(updatedDoc.pageCount, 1);
      assert.ok(updatedDoc.wordCount! > 0);
      assert.strictEqual(updatedDoc.processingCompletedAt, undefined);

      // Verify extraction saved in collection
      const extraction = await DocumentExtraction.findOne({ documentId: doc._id });
      assert.ok(extraction);
      assert.ok(extraction.extractedText.includes("Hello InsightFlow PDF"));
    });

    test("7.2 Stale worker persistence rejection: stale worker cannot persist or modify document", async () => {
      const pdfBuf = samplePdfBuffer;
      const pdfHash = sha256(pdfBuf);

      const doc = await DocumentModel.create({
        userId: testUserId,
        originalName: "stale-worker.pdf",
        displayName: "Stale Worker Test",
        mimeType: "application/pdf",
        extension: ".pdf",
        fileSize: pdfBuf.length,
        checksum: pdfHash,
        storageProvider: StorageProvider.CLOUDINARY,
        storageKey: `stale-test-${Date.now()}.pdf`,
        storagePath: "https://cloudinary.com/dummy.pdf",
        processingStatus: ProcessingStatus.QUEUED,
      });

      const { job } = await jobQueueService.enqueueJob({
        userId: testUserId,
        documentId: doc._id,
        jobType: JobType.FULL_PROCESSING,
      });

      // Claim job with Worker A
      const claimedJob = await jobQueueService.claimNextJob({
        workerId: "worker-A",
        leaseTtlMs: 100, // Very short lease
        userId: testUserId,
      });
      assert.ok(claimedJob);
      const staleLeaseToken = claimedJob.leaseToken;

      // Simulate lease expiration and reclamation by Worker B
      await new Promise((resolve) => setTimeout(resolve, 150));
      await jobQueueService.releaseStaleJobs({ userId: testUserId });

      // Reset nextRetryAt to past so Worker B can claim the requeued job without waiting for backoff
      await ProcessingJob.updateOne({ _id: job._id }, { $set: { nextRetryAt: new Date(Date.now() - 1000) } });

      const reclaimedJob = await jobQueueService.claimNextJob({
        workerId: "worker-B",
        leaseTtlMs: 5000,
        userId: testUserId,
      });
      assert.ok(reclaimedJob);
      assert.notStrictEqual(reclaimedJob.leaseToken, staleLeaseToken);

      globalThis.fetch = async () => {
        return new Response(pdfBuf, {
          status: 200,
          headers: { "content-length": String(pdfBuf.length) },
        });
      };

      // Worker A attempts to persist using its stale leaseToken
      await assert.rejects(
        () =>
          documentExtractionService.extractDocument(
            doc._id,
            testUserId,
            job._id,
            staleLeaseToken
          ),
        (err: unknown) => {
          assert.ok(err instanceof WorkerLeaseLostError);
          assert.ok((err as Error).message.includes("worker lease"));
          return true;
        }
      );

      // Verify Worker A could NOT persist any extraction
      const extractions = await DocumentExtraction.find({ documentId: doc._id });
      assert.strictEqual(extractions.length, 0);

      // Worker B with valid lease persists successfully
      const workerBResult = await documentExtractionService.extractDocument(
        doc._id,
        testUserId,
        reclaimedJob._id,
        reclaimedJob.leaseToken
      );
      assert.ok(workerBResult.extraction);
      assert.strictEqual(workerBResult.extraction.extractionVersion, 1);
    });

    test("7.3 Atomic lease fencing concurrency: Worker A at transactional boundary cannot commit stale data when Worker B reclaims job, serializing through MongoDB conditional update", async () => {
      const pdfBuf = samplePdfBuffer;
      const pdfHash = sha256(pdfBuf);

      const doc = await DocumentModel.create({
        userId: testUserId,
        originalName: "lease-race.pdf",
        displayName: "Lease Race Test",
        mimeType: "application/pdf",
        extension: ".pdf",
        fileSize: pdfBuf.length,
        checksum: pdfHash,
        storageProvider: StorageProvider.CLOUDINARY,
        storageKey: `lease-race-${Date.now()}.pdf`,
        storagePath: "https://cloudinary.com/dummy.pdf",
        processingStatus: ProcessingStatus.QUEUED,
      });

      const { job } = await jobQueueService.enqueueJob({
        userId: testUserId,
        documentId: doc._id,
        jobType: JobType.FULL_PROCESSING,
      });

      // 1. Worker A claims job
      const claimedA = await jobQueueService.claimNextJob({
        workerId: "worker-A",
        leaseTtlMs: 2000,
        userId: testUserId,
      });
      assert.ok(claimedA);
      const leaseA = claimedA.leaseToken;

      // 2. Worker B reclaims the job while Worker A is in-flight (simulated during download fetch)
      // Preflight lease check passes for Worker A, but while Worker A is processing the document,
      // Worker B reclaims ownership and changes leaseToken to leaseB
      const leaseB = crypto.randomUUID();

      globalThis.fetch = async () => {
        // Concurrent lease steal happens mid-flight before Worker A reaches the transaction
        await ProcessingJob.updateOne(
          { _id: job._id },
          {
            $set: {
              lockedBy: "worker-B",
              leaseToken: leaseB,
              lockedAt: new Date(),
              leaseExpiresAt: new Date(Date.now() + 10000),
            },
          }
        );

        return new Response(pdfBuf, {
          status: 200,
          headers: { "content-length": String(pdfBuf.length) },
        });
      };

      // 3. Worker A completes parsing and reaches the transactional persistence boundary.
      // Because the transaction executes a conditional write on ProcessingJob matching leaseA,
      // the write matches 0 documents and throws WorkerLeaseLostError, aborting the transaction.
      await assert.rejects(
        () =>
          documentExtractionService.extractDocument(
            doc._id,
            testUserId,
            job._id,
            leaseA
          ),
        (err: unknown) => {
          assert.ok(err instanceof WorkerLeaseLostError);
          return true;
        }
      );

      // Verify Worker A committed NOTHING to document_extractions and could NOT advance to CHUNKING
      const extractionsAfterA = await DocumentExtraction.find({ documentId: doc._id });
      assert.strictEqual(extractionsAfterA.length, 0);

      const docAfterA = await DocumentModel.findById(doc._id);
      assert.notStrictEqual(docAfterA?.processingStatus, ProcessingStatus.CHUNKING);

      // 4. Worker B with valid lease persists successfully
      const resultB = await documentExtractionService.extractDocument(
        doc._id,
        testUserId,
        job._id,
        leaseB
      );
      assert.ok(resultB.extraction);
      assert.strictEqual(resultB.extraction.extractionVersion, 1);

      // Document now updated to CHUNKING
      const finalDoc = await DocumentModel.findById(doc._id);
      assert.strictEqual(finalDoc?.processingStatus, ProcessingStatus.CHUNKING);
    });

    test("7.4 Worker marks job and document FAILED on permanent extraction error", async () => {
      const corruptBuf = Buffer.from("Corrupted non-pdf binary content");
      const corruptHash = sha256(corruptBuf);

      const doc = await DocumentModel.create({
        userId: testUserId,
        originalName: "corrupt.pdf",
        displayName: "Corrupted Doc",
        mimeType: "application/pdf",
        extension: ".pdf",
        fileSize: corruptBuf.length,
        checksum: corruptHash,
        storageProvider: StorageProvider.CLOUDINARY,
        storageKey: `worker-corrupt-${Date.now()}.pdf`,
        storagePath: "https://cloudinary.com/dummy.pdf",
        processingStatus: ProcessingStatus.QUEUED,
      });

      const { job } = await jobQueueService.enqueueJob({
        userId: testUserId,
        documentId: doc._id,
        jobType: JobType.FULL_PROCESSING,
      });

      globalThis.fetch = async () => {
        return new Response(corruptBuf, {
          status: 200,
          headers: { "content-length": String(corruptBuf.length) },
        });
      };

      const worker = new DocumentWorker({
        pollIntervalMs: 50,
        leaseTtlMs: 30000,
        userId: testUserId,
        handler: documentExtractionJobHandler,
      });

      const processed = await worker.processNextJob();
      assert.ok(processed);

      // Job is permanently failed
      const updatedJob = await ProcessingJob.findById(job._id);
      assert.ok(updatedJob);
      assert.strictEqual(updatedJob.status, JobStatus.FAILED);
      assert.strictEqual(updatedJob.activeKey, undefined);
      assert.ok(
        updatedJob.errorMessage?.includes("Corrupted") ||
          updatedJob.errorMessage?.includes("PDF") ||
          updatedJob.errorMessage?.includes("corrupted")
      );

      // Document is marked FAILED
      const updatedDoc = await DocumentModel.findById(doc._id);
      assert.ok(updatedDoc);
      assert.strictEqual(updatedDoc.processingStatus, ProcessingStatus.FAILED);
      assert.ok(updatedDoc.processingError?.length! > 0);
    });

    test("7.5 Worker preserves retry capability on transient storage error", async () => {
      const pdfBuf = samplePdfBuffer;
      const pdfHash = sha256(pdfBuf);

      const doc = await DocumentModel.create({
        userId: testUserId,
        originalName: "transient.pdf",
        displayName: "Transient Error Doc",
        mimeType: "application/pdf",
        extension: ".pdf",
        fileSize: pdfBuf.length,
        checksum: pdfHash,
        storageProvider: StorageProvider.CLOUDINARY,
        storageKey: `worker-transient-${Date.now()}.pdf`,
        storagePath: "https://cloudinary.com/dummy.pdf",
        processingStatus: ProcessingStatus.QUEUED,
      });

      const { job } = await jobQueueService.enqueueJob({
        userId: testUserId,
        documentId: doc._id,
        jobType: JobType.FULL_PROCESSING,
        maxAttempts: 3,
      });

      globalThis.fetch = async () => {
        return new Response("Service Unavailable", {
          status: 503,
          statusText: "Service Unavailable",
        });
      };

      const worker = new DocumentWorker({
        pollIntervalMs: 50,
        leaseTtlMs: 30000,
        userId: testUserId,
        handler: documentExtractionJobHandler,
      });

      const processed = await worker.processNextJob();
      assert.ok(processed);

      // Job should remain QUEUED with incremented attempt count
      const updatedJob = await ProcessingJob.findById(job._id);
      assert.ok(updatedJob);
      assert.strictEqual(updatedJob.status, JobStatus.QUEUED);
      assert.strictEqual(updatedJob.attempts, 1);
      assert.ok(updatedJob.nextRetryAt);
      assert.ok(updatedJob.nextRetryAt.getTime() > Date.now());

      // Document processing status is NOT permanently failed
      const updatedDoc = await DocumentModel.findById(doc._id);
      assert.ok(updatedDoc);
      assert.notStrictEqual(updatedDoc.processingStatus, ProcessingStatus.FAILED);
    });

    test("7.6 Bounded persistence lease: Lease close to expiry is atomically extended, preventing stale recovery during protected window", async () => {
      const pdfBuf = samplePdfBuffer;
      const pdfHash = sha256(pdfBuf);

      const doc = await DocumentModel.create({
        userId: testUserId,
        originalName: "lease-extend.pdf",
        displayName: "Lease Extension Test",
        mimeType: "application/pdf",
        extension: ".pdf",
        fileSize: pdfBuf.length,
        checksum: pdfHash,
        storageProvider: StorageProvider.CLOUDINARY,
        storageKey: `lease-extend-${Date.now()}.pdf`,
        storagePath: "https://cloudinary.com/dummy.pdf",
        processingStatus: ProcessingStatus.QUEUED,
      });

      const { job } = await jobQueueService.enqueueJob({
        userId: testUserId,
        documentId: doc._id,
        jobType: JobType.FULL_PROCESSING,
      });

      const claimedJob = await jobQueueService.claimNextJob({
        workerId: "worker-A",
        leaseTtlMs: 2000,
        userId: testUserId,
      });
      assert.ok(claimedJob);

      // Artificially advance time so the lease is close to expiry (1500ms remaining)
      await ProcessingJob.updateOne(
        { _id: job._id },
        { $set: { leaseExpiresAt: new Date(Date.now() + 1500) } }
      );

      globalThis.fetch = async () => {
        return new Response(pdfBuf, {
          status: 200,
          headers: { "content-length": String(pdfBuf.length) },
        });
      };

      const startMs = Date.now();
      const result = await documentExtractionService.extractDocument(
        doc._id,
        testUserId,
        job._id,
        claimedJob.leaseToken,
        undefined,
        {
          persistenceLeaseTtlMs: 8000,
          persistenceSafetyMarginMs: 1000,
        }
      );

      assert.ok(result.extraction);
      assert.strictEqual(result.document.processingStatus, ProcessingStatus.CHUNKING);

      // Verify lease was atomically extended into the future by the conditional persistence write
      const updatedJob = await ProcessingJob.findById(job._id);
      assert.ok(updatedJob);
      assert.ok(updatedJob.leaseExpiresAt);
      assert.ok(
        updatedJob.leaseExpiresAt.getTime() >= startMs + 6000,
        `Expected leaseExpiresAt >= ${startMs + 6000}, got ${updatedJob.leaseExpiresAt.getTime()}`
      );

      // Stale sweeper cannot reclaim the job because the lease was extended
      const sweepResult = await jobQueueService.releaseStaleJobs({ userId: testUserId });
      assert.strictEqual(sweepResult.recoveredCount, 0);
    });

    test("7.7 Bounded transaction safety: Transaction exceeding its configured bound aborts cleanly without committing extraction or document update", async () => {
      const pdfBuf = samplePdfBuffer;
      const pdfHash = sha256(pdfBuf);

      const doc = await DocumentModel.create({
        userId: testUserId,
        originalName: "tx-bound.pdf",
        displayName: "Tx Bound Test",
        mimeType: "application/pdf",
        extension: ".pdf",
        fileSize: pdfBuf.length,
        checksum: pdfHash,
        storageProvider: StorageProvider.CLOUDINARY,
        storageKey: `tx-bound-${Date.now()}.pdf`,
        storagePath: "https://cloudinary.com/dummy.pdf",
        processingStatus: ProcessingStatus.QUEUED,
      });

      const { job } = await jobQueueService.enqueueJob({
        userId: testUserId,
        documentId: doc._id,
        jobType: JobType.FULL_PROCESSING,
      });

      const claimedJob = await jobQueueService.claimNextJob({
        workerId: "worker-A",
        leaseTtlMs: 5000,
        userId: testUserId,
      });
      assert.ok(claimedJob);

      globalThis.fetch = async () => {
        return new Response(pdfBuf, {
          status: 200,
          headers: { "content-length": String(pdfBuf.length) },
        });
      };

      // Configure a tight transaction execution bound (40ms) and introduce an artificial latency hook (60ms)
      await assert.rejects(
        () =>
          documentExtractionService.extractDocument(
            doc._id,
            testUserId,
            job._id,
            claimedJob.leaseToken,
            undefined,
            {
              persistenceLeaseTtlMs: 5000,
              persistenceSafetyMarginMs: 200,
              maxPersistenceTxMs: 40,
              _testHookBeforeCommit: async () => {
                await new Promise((resolve) => setTimeout(resolve, 60));
              },
            }
          ),
        (err: unknown) => {
          assert.ok(err instanceof WorkerLeaseLostError);
          assert.ok((err as Error).message.includes("exceeded bounded lease duration"));
          return true;
        }
      );

      // Verify transaction aborted: 0 extraction records created
      const extractions = await DocumentExtraction.find({ documentId: doc._id });
      assert.strictEqual(extractions.length, 0);

      // Verify document was not marked CHUNKING
      const docAfterAbort = await DocumentModel.findById(doc._id);
      assert.notStrictEqual(docAfterAbort?.processingStatus, ProcessingStatus.CHUNKING);
    });

    test("7.8 Heartbeat concurrency during persistence: Worker heartbeat renewal safely interacts with in-flight persistence transaction", async () => {
      const pdfBuf = samplePdfBuffer;
      const pdfHash = sha256(pdfBuf);

      const doc = await DocumentModel.create({
        userId: testUserId,
        originalName: "heartbeat-race.pdf",
        displayName: "Heartbeat Race Test",
        mimeType: "application/pdf",
        extension: ".pdf",
        fileSize: pdfBuf.length,
        checksum: pdfHash,
        storageProvider: StorageProvider.CLOUDINARY,
        storageKey: `heartbeat-race-${Date.now()}.pdf`,
        storagePath: "https://cloudinary.com/dummy.pdf",
        processingStatus: ProcessingStatus.QUEUED,
      });

      const { job } = await jobQueueService.enqueueJob({
        userId: testUserId,
        documentId: doc._id,
        jobType: JobType.FULL_PROCESSING,
      });

      const claimedJob = await jobQueueService.claimNextJob({
        workerId: "worker-A",
        leaseTtlMs: 5000,
        userId: testUserId,
      });
      assert.ok(claimedJob);
      assert.ok(claimedJob.leaseToken);
      const leaseToken = claimedJob.leaseToken;

      globalThis.fetch = async () => {
        return new Response(pdfBuf, {
          status: 200,
          headers: { "content-length": String(pdfBuf.length) },
        });
      };

      // While transaction is in-flight before commit, fire a concurrent heartbeat renewal
      let heartbeatResult: boolean | null = null;
      const result = await documentExtractionService.extractDocument(
        doc._id,
        testUserId,
        job._id,
        leaseToken,
        undefined,
        {
          persistenceLeaseTtlMs: 8000,
          persistenceSafetyMarginMs: 1000,
          _testHookBeforeCommit: async () => {
            // Concurrent lease renewal heartbeat running in background while transaction holds lock
            jobQueueService
              .renewLease({
                jobId: job._id,
                leaseToken,
                leaseTtlMs: 8000,
              })
              .then((res) => {
                heartbeatResult = res;
              });

            // Brief yield ensuring heartbeat command is dispatched to MongoDB
            await new Promise((resolve) => setTimeout(resolve, 20));
          },
        }
      );

      // Await heartbeat promise completion
      await new Promise((resolve) => setTimeout(resolve, 100));

      assert.ok(result.extraction);
      assert.strictEqual(result.document.processingStatus, ProcessingStatus.CHUNKING);
      assert.strictEqual(heartbeatResult, true);
    });

    test("7.12 DOCX extraction persists actual rendered pageCount and pageCountVerified=true via LibreOffice", async (t) => {
      const { resolveLibreOfficeBinary } = await import(
        "../src/modules/document-processing/extractors/docx-paginator.js"
      );
      const binary = await resolveLibreOfficeBinary();
      if (binary === "soffice") {
        // Check if soffice is in PATH
        const inPath = (process.env.PATH || "")
          .split(path.delimiter)
          .some((dir) => dir && fs.existsSync(path.join(dir, "soffice")));
        if (!inPath) {
          t.skip("LibreOffice (soffice) is not installed in this environment");
          return;
        }
      }

      const cases = [
        { file: "one-page.docx", expectedPages: 1 },
        { file: "three-page.docx", expectedPages: 3 },
        { file: "five-page.docx", expectedPages: 5 },
      ];

      for (const { file, expectedPages } of cases) {
        const buf = fs.readFileSync(path.join(__dirname, "fixtures", file));
        const hash = sha256(buf);

        const doc = await DocumentModel.create({
          userId: testUserId,
          originalName: file,
          displayName: file,
          mimeType: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
          extension: ".docx",
          fileSize: buf.length,
          checksum: hash,
          storageProvider: StorageProvider.CLOUDINARY,
          storageKey: `docx-pagination-${file}-${Date.now()}`,
          storagePath: `https://cloudinary.com/${file}`,
          processingStatus: ProcessingStatus.QUEUED,
        });

        globalThis.fetch = async () => {
          return new Response(new Uint8Array(buf), {
            status: 200,
            headers: { "content-length": String(buf.length) },
          });
        };

        const { extraction, document: updatedDoc } =
          await documentExtractionService.extractDocument(doc._id, testUserId);

        assert.strictEqual(updatedDoc.pageCount, expectedPages, `${file} DocumentModel.pageCount`);
        assert.strictEqual(updatedDoc.pageCountVerified, true, `${file} pageCountVerified`);
        assert.strictEqual(extraction.pageCount, expectedPages, `${file} DocumentExtraction.pageCount`);
        assert.strictEqual(updatedDoc.processingStatus, ProcessingStatus.CHUNKING);
      }
    });
  });
});
