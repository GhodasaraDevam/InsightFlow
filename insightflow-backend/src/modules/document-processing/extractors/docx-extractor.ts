import mammoth from "mammoth";
import zlib from "node:zlib";
import type { IDocumentExtractor } from "./extractor.interface.js";
import type { RawExtractionOutput } from "../document-extraction.types.js";
import {
  CorruptedDocumentError,
  EmptyExtractableTextError,
  ExtractionSizeLimitExceededError,
  PermanentExtractionError,
} from "../document-extraction.errors.js";
import { countCharacters, countWords, hasMeaningfulText, countUtf8Bytes } from "../text-utils.js";
import { env } from "../../../config/env.js";
import { docxPaginator, type DocxPaginator } from "./docx-paginator.js";

export interface DocxExtractorOptions {
  maxTextSizeBytes?: number;
  maxEntryBytes?: number;
  maxAggregateBytes?: number;
  maxEntries?: number;
  paginator?: DocxPaginator;
}

/**
 * Pre-inspects the ZIP Central Directory of a DOCX file to defend against ZIP bombs,
 * memory exhaustion, and path-traversal attacks before Mammoth parses the archive.
 */
export const validateDocxZipArchive = (
  buffer: Buffer,
  limits: { maxEntryBytes: number; maxAggregateBytes: number; maxEntries: number }
): void => {
  if (buffer.length < 22) {
    throw new CorruptedDocumentError("DOCX buffer is too small to be a valid ZIP archive");
  }

  // Verify leading magic bytes: PK\x03\x04 or PK\x05\x06
  if (buffer[0] !== 0x50 || buffer[1] !== 0x4b) {
    throw new CorruptedDocumentError("Invalid DOCX file signature (expected ZIP magic bytes PK)");
  }

  // Find End of Central Directory (EOCD) signature (0x06054b50)
  let eocdOffset = -1;
  const maxSearch = Math.min(buffer.length, 65557);
  for (let i = buffer.length - 22; i >= buffer.length - maxSearch; i--) {
    if (buffer.readUInt32LE(i) === 0x06054b50) {
      eocdOffset = i;
      break;
    }
  }

  if (eocdOffset === -1) {
    throw new CorruptedDocumentError("Invalid DOCX archive: End of Central Directory (EOCD) not found");
  }

  const cdTotalEntries = buffer.readUInt16LE(eocdOffset + 10);
  const cdSize = buffer.readUInt32LE(eocdOffset + 12);
  const cdOffset = buffer.readUInt32LE(eocdOffset + 16);

  if (cdTotalEntries > limits.maxEntries) {
    throw new ExtractionSizeLimitExceededError(
      `DOCX archive exceeds maximum entry count limit (${cdTotalEntries} > ${limits.maxEntries} entries)`
    );
  }

  if (cdOffset + cdSize > buffer.length) {
    throw new CorruptedDocumentError("DOCX central directory extends beyond file boundary");
  }

  let curr = cdOffset;
  let totalDeclaredUncompressedBytes = 0;
  let totalActualDecompressedBytes = 0;

  for (let i = 0; i < cdTotalEntries && curr + 46 <= buffer.length; i++) {
    if (buffer.readUInt32LE(curr) !== 0x02014b50) {
      throw new CorruptedDocumentError("Corrupted central directory entry header in DOCX archive");
    }

    const compMethod = buffer.readUInt16LE(curr + 10);
    const compSize = buffer.readUInt32LE(curr + 20);
    const uncompSize = buffer.readUInt32LE(curr + 24);
    const fnLen = buffer.readUInt16LE(curr + 28);
    const extraLen = buffer.readUInt16LE(curr + 30);
    const commentLen = buffer.readUInt16LE(curr + 32);
    const localHeaderOffset = buffer.readUInt32LE(curr + 42);

    if (curr + 46 + fnLen > buffer.length) {
      throw new CorruptedDocumentError("Truncated file name in DOCX central directory");
    }

    const fileName = buffer.toString("utf8", curr + 46, curr + 46 + fnLen);

    // Defense against path traversal attacks in ZIP entries
    if (fileName.includes("..") || fileName.startsWith("/") || fileName.startsWith("\\")) {
      throw new CorruptedDocumentError(`Suspicious path traversal entry in DOCX archive: ${fileName}`);
    }

    // 1. Central directory declared uncompressed size checks
    if (uncompSize > limits.maxEntryBytes) {
      throw new ExtractionSizeLimitExceededError(
        `DOCX archive entry "${fileName}" exceeds maximum decompressed size (${uncompSize} bytes > ${limits.maxEntryBytes} bytes)`
      );
    }

    totalDeclaredUncompressedBytes += uncompSize;
    if (totalDeclaredUncompressedBytes > limits.maxAggregateBytes) {
      throw new ExtractionSizeLimitExceededError(
        `DOCX aggregate decompressed size exceeds maximum limit (${totalDeclaredUncompressedBytes} bytes > ${limits.maxAggregateBytes} bytes)`
      );
    }

    // 2. Validate Local File Header and perform actual decompressed-byte metering
    if (localHeaderOffset + 30 > buffer.length) {
      throw new CorruptedDocumentError(
        `DOCX local file header extends beyond file boundary for entry: ${fileName}`
      );
    }

    if (buffer.readUInt32LE(localHeaderOffset) !== 0x04034b50) {
      throw new CorruptedDocumentError(
        `Corrupted local file header signature in DOCX archive for entry: ${fileName}`
      );
    }

    const localFnLen = buffer.readUInt16LE(localHeaderOffset + 26);
    const localExtraLen = buffer.readUInt16LE(localHeaderOffset + 28);
    const dataOffset = localHeaderOffset + 30 + localFnLen + localExtraLen;

    if (dataOffset + compSize > buffer.length) {
      throw new CorruptedDocumentError(
        `DOCX entry compressed payload extends beyond file boundary for entry: ${fileName}`
      );
    }

    const compressedPayload = buffer.subarray(dataOffset, dataOffset + compSize);
    let actualEntryBytes = 0;

    if (compMethod === 0) {
      // Stored (no compression)
      actualEntryBytes = compSize;
      if (actualEntryBytes > limits.maxEntryBytes) {
        throw new ExtractionSizeLimitExceededError(
          `DOCX archive entry "${fileName}" actual decompressed size exceeds limit (${actualEntryBytes} bytes > ${limits.maxEntryBytes} bytes)`
        );
      }
    } else if (compMethod === 8) {
      // Deflated: decompress with maxOutputLength to prevent unmetered memory allocation
      try {
        const decompressed = zlib.inflateRawSync(compressedPayload, {
          maxOutputLength: limits.maxEntryBytes,
        });
        actualEntryBytes = decompressed.length;
      } catch (err: unknown) {
        const error = err as Error & { code?: string };
        if (
          error.code === "ERR_BUFFER_TOO_LARGE" ||
          error.message?.includes("larger than") ||
          error.message?.includes("exceeded")
        ) {
          throw new ExtractionSizeLimitExceededError(
            `DOCX archive entry "${fileName}" actual decompressed size exceeds limit (${limits.maxEntryBytes} bytes)`
          );
        }
        throw new CorruptedDocumentError(
          `Failed to decompress DOCX archive entry "${fileName}": ${error.message}`
        );
      }
    } else {
      throw new CorruptedDocumentError(
        `Unsupported compression method (${compMethod}) in DOCX archive for entry: ${fileName}`
      );
    }

    totalActualDecompressedBytes += actualEntryBytes;
    if (totalActualDecompressedBytes > limits.maxAggregateBytes) {
      throw new ExtractionSizeLimitExceededError(
        `DOCX aggregate decompressed size exceeds maximum limit (${totalActualDecompressedBytes} bytes > ${limits.maxAggregateBytes} bytes)`
      );
    }

    curr += 46 + fnLen + extraLen + commentLen;
  }
};

export class DocxExtractor implements IDocumentExtractor {
  public readonly format = "docx";
  public readonly mimeTypes = [
    "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  ] as const;
  public readonly extractorName = "mammoth";
  public readonly extractorVersion = "1.13.0";
  private readonly maxTextSizeBytes: number;
  private readonly maxEntryBytes: number;
  private readonly maxAggregateBytes: number;
  private readonly maxEntries: number;
  private readonly paginator: DocxPaginator;

  constructor(options?: DocxExtractorOptions) {
    this.maxTextSizeBytes = options?.maxTextSizeBytes ?? env.EXTRACTION_MAX_TEXT_SIZE_BYTES;
    this.maxEntryBytes = options?.maxEntryBytes ?? env.EXTRACTION_MAX_DOCX_DECOMPRESSED_ENTRY_BYTES;
    this.maxAggregateBytes = options?.maxAggregateBytes ?? env.EXTRACTION_MAX_DOCX_AGGREGATE_DECOMPRESSED_BYTES;
    this.maxEntries = options?.maxEntries ?? env.EXTRACTION_MAX_DOCX_ENTRY_COUNT;
    this.paginator = options?.paginator ?? docxPaginator;
  }

  public async extract(buffer: Buffer, signal?: AbortSignal): Promise<RawExtractionOutput> {
    if (signal?.aborted) {
      throw new Error("DOCX extraction aborted before starting");
    }

    if (!buffer || buffer.length === 0) {
      throw new CorruptedDocumentError("DOCX buffer is empty or null");
    }

    // 1. Preflight ZIP archive validation to mitigate decompression bombs and malformed files
    validateDocxZipArchive(buffer, {
      maxEntryBytes: this.maxEntryBytes,
      maxAggregateBytes: this.maxAggregateBytes,
      maxEntries: this.maxEntries,
    });

    if (signal?.aborted) {
      throw new Error("DOCX extraction aborted after preflight validation");
    }

    let mammothResult: { value: string; messages: Array<{ type: string; message: string }> };

    try {
      mammothResult = await mammoth.extractRawText({ buffer });
    } catch (error) {
      if (signal?.aborted) {
        throw new Error("DOCX extraction aborted during parsing");
      }

      if (error instanceof PermanentExtractionError) {
        throw error;
      }

      const errMessage = (error as Error)?.message || "";
      throw new CorruptedDocumentError(
        errMessage || "Failed to extract text from DOCX archive"
      );
    }

    if (signal?.aborted) {
      throw new Error("DOCX extraction aborted after parsing");
    }

    const rawText = (mammothResult.value ?? "").trim();

    // Check for empty extractable text
    if (!hasMeaningfulText(rawText)) {
      throw new EmptyExtractableTextError("DOCX document contains no extractable text");
    }

    const characterCount = countCharacters(rawText);
    const wordCount = countWords(rawText);
    const utf8Bytes = countUtf8Bytes(rawText);

    // Enforce max text size in UTF-8 bytes
    if (utf8Bytes > this.maxTextSizeBytes) {
      throw new ExtractionSizeLimitExceededError(
        `Extracted DOCX text size exceeds configured limit (${utf8Bytes} bytes > ${this.maxTextSizeBytes} bytes)`
      );
    }

    // Keep extracted text as a single flow unit for chunking; calculate actual
    // rendered page count via LibreOffice headless PDF conversion when available.
    const pages = [
      {
        pageNumber: 1,
        text: rawText,
        characterCount,
        wordCount,
      },
    ];

    const pagination = await this.paginator.countPages(buffer, signal);

    if (signal?.aborted) {
      throw new Error("DOCX extraction aborted during pagination");
    }

    return {
      rawText,
      pages,
      pageCount: pagination.pageCountAvailable ? pagination.pageCount : 1,
      pageCountAvailable: pagination.pageCountAvailable,
      wordCount,
      characterCount,
      extractor: this.extractorName,
      extractorVersion: this.extractorVersion,
      metadata: {},
    };
  }
}
