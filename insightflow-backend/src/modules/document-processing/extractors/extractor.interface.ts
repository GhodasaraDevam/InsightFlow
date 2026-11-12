import type { RawExtractionOutput } from "../document-extraction.types.js";

export interface IDocumentExtractor {
  readonly format: string;
  readonly mimeTypes: readonly string[];
  readonly extractorName: string;
  readonly extractorVersion: string;

  extract(buffer: Buffer, signal?: AbortSignal): Promise<RawExtractionOutput>;
}

