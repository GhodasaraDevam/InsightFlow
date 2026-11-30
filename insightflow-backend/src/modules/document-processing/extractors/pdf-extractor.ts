import { extractText, getMeta, getDocumentProxy } from "unpdf";
import type { IDocumentExtractor } from "./extractor.interface.js";
import type { RawExtractionOutput, ExtractedPage, ExtractionMetadata } from "../document-extraction.types.js";
import {
  CorruptedDocumentError,
  EncryptedDocumentError,
  EmptyExtractableTextError,
  ExtractionSizeLimitExceededError,
  PermanentExtractionError,
} from "../document-extraction.errors.js";
import { countWords, hasMeaningfulText, countUtf8Bytes } from "../text-utils.js";
import { env } from "../../../config/env.js";

export interface PdfExtractorOptions {
  maxPages?: number;
  maxTextSizeBytes?: number;
}

/**
 * Extracts the exact page count from a PDF buffer using unpdf / pdfjs-dist.
 * Reused by DOCX-to-PDF pagination so PDF page counting has a single source of truth.
 */
export async function extractPdfPageCount(buffer: Buffer): Promise<number> {
  if (!buffer || buffer.length === 0) {
    throw new CorruptedDocumentError("PDF buffer is empty or null");
  }

  const uint8Data = new Uint8Array(
    buffer.buffer,
    buffer.byteOffset,
    buffer.byteLength
  );

  const proxy = await getDocumentProxy(uint8Data);
  try {
    const totalPages = proxy.numPages;
    if (!totalPages || totalPages <= 0) {
      throw new CorruptedDocumentError("PDF document has 0 pages or invalid page table");
    }
    return totalPages;
  } finally {
    const maybeDestroyable = proxy as unknown as { destroy?: () => Promise<void> | void };
    if (typeof maybeDestroyable.destroy === "function") {
      await maybeDestroyable.destroy();
    }
  }
}

export class PdfExtractor implements IDocumentExtractor {
  public readonly format = "pdf";
  public readonly mimeTypes = ["application/pdf"] as const;
  public readonly extractorName = "unpdf";
  public readonly extractorVersion = "2.1.0";
  private readonly maxPages: number;
  private readonly maxTextSizeBytes: number;

  constructor(options?: PdfExtractorOptions) {
    this.maxPages = options?.maxPages ?? env.EXTRACTION_MAX_PAGES;
    this.maxTextSizeBytes = options?.maxTextSizeBytes ?? env.EXTRACTION_MAX_TEXT_SIZE_BYTES;
  }

  public async extract(buffer: Buffer, signal?: AbortSignal): Promise<RawExtractionOutput> {
    if (signal?.aborted) {
      throw new Error("PDF extraction aborted before starting");
    }

    if (!buffer || buffer.length === 0) {
      throw new CorruptedDocumentError("PDF buffer is empty or null");
    }

    // unpdf / pdfjs-dist requires Uint8Array rather than Node Buffer
    const uint8Data = new Uint8Array(
      buffer.buffer,
      buffer.byteOffset,
      buffer.byteLength
    );

    let proxy: Awaited<ReturnType<typeof getDocumentProxy>>;
    let metadataResult: Awaited<ReturnType<typeof getMeta>> | null = null;

    try {
      // 1. Preflight page count check: inspect document proxy before running text extraction
      proxy = await getDocumentProxy(uint8Data);
    } catch (error) {
      if (signal?.aborted) {
        throw new Error("PDF extraction aborted during preflight inspection");
      }

      if (error instanceof PermanentExtractionError) {
        throw error;
      }

      const errMessage = (error as Error)?.message || "";
      const lowerMsg = errMessage.toLowerCase();

      if (
        lowerMsg.includes("password") ||
        lowerMsg.includes("encrypted") ||
        lowerMsg.includes("security handler")
      ) {
        throw new EncryptedDocumentError(
          `PDF document is password-protected or encrypted: ${errMessage}`
        );
      }

      throw new CorruptedDocumentError(errMessage || "Failed to parse PDF binary structure");
    }

    if (signal?.aborted) {
      throw new Error("PDF extraction aborted after preflight inspection");
    }

    const totalPages = proxy.numPages;

    if (!totalPages || totalPages <= 0) {
      throw new CorruptedDocumentError("PDF document has 0 pages or invalid page table");
    }

    // Enforce max page count BEFORE extracting page text
    if (totalPages > this.maxPages) {
      throw new ExtractionSizeLimitExceededError(
        `PDF exceeds maximum allowed page count (${totalPages} > ${this.maxPages} pages)`
      );
    }

    // 2. Extract text per page from the inspected proxy
    let extractionResult: { totalPages: number; text: string[] };
    try {
      extractionResult = await extractText(proxy, { mergePages: false });

      // 3. Extract PDF metadata
      try {
        metadataResult = await getMeta(uint8Data);
      } catch {
        // Metadata extraction is non-critical; proceed with empty metadata
        metadataResult = null;
      }
    } catch (error) {
      if (signal?.aborted) {
        throw new Error("PDF extraction aborted during parsing");
      }

      if (error instanceof PermanentExtractionError) {
        throw error;
      }

      const errMessage = (error as Error)?.message || "";
      throw new CorruptedDocumentError(errMessage || "Failed to parse PDF page text");
    }

    if (signal?.aborted) {
      throw new Error("PDF extraction aborted after parsing");
    }

    const { text: pageTexts } = extractionResult;

    if (!Array.isArray(pageTexts)) {
      throw new CorruptedDocumentError("PDF document returned invalid page text structure");
    }

    const pages: ExtractedPage[] = [];
    let combinedText = "";
    let hasAnyMeaningfulText = false;
    let totalUtf8Bytes = 0;

    for (let i = 0; i < pageTexts.length; i++) {
      if (signal?.aborted) {
        throw new Error("PDF extraction aborted during page processing");
      }

      const pageNumber = i + 1;
      const rawPageText = pageTexts[i] ?? "";
      const charCount = rawPageText.length;
      const wordCount = countWords(rawPageText);
      const pageUtf8Bytes = countUtf8Bytes(rawPageText);

      totalUtf8Bytes += pageUtf8Bytes;

      // Enforce aggregate UTF-8 text size ceiling during iteration
      if (totalUtf8Bytes > this.maxTextSizeBytes) {
        throw new ExtractionSizeLimitExceededError(
          `Extracted text size exceeds configured limit (${totalUtf8Bytes} bytes > ${this.maxTextSizeBytes} bytes)`
        );
      }

      if (hasMeaningfulText(rawPageText)) {
        hasAnyMeaningfulText = true;
      }

      pages.push({
        pageNumber,
        text: rawPageText,
        characterCount: charCount,
        wordCount,
      });

      if (rawPageText.trim().length > 0) {
        combinedText = combinedText ? `${combinedText}\n\n${rawPageText.trim()}` : rawPageText.trim();
      }
    }

    // Scanned image PDF detection: if no extractable text was found
    if (!hasAnyMeaningfulText) {
      throw new EmptyExtractableTextError(
        `PDF document contains ${totalPages} page(s) but no extractable text. The file may consist of scanned images or rasterized graphics (OCR is not supported in this phase).`
      );
    }

    const totalCharacters = combinedText.length;
    const totalWords = countWords(combinedText);

    const docMetadata: ExtractionMetadata = {};
    if (metadataResult?.info) {
      const { Title, Author, Subject } = metadataResult.info;
      if (typeof Title === "string" && Title.trim()) {
        docMetadata.title = Title.trim();
      }
      if (typeof Author === "string" && Author.trim()) {
        docMetadata.author = Author.trim();
      }
      if (typeof Subject === "string" && Subject.trim()) {
        docMetadata.subject = Subject.trim();
      }
    }

    return {
      rawText: combinedText,
      pages,
      pageCount: totalPages,
      wordCount: totalWords,
      characterCount: totalCharacters,
      extractor: this.extractorName,
      extractorVersion: this.extractorVersion,
      metadata: docMetadata,
    };
  }
}
