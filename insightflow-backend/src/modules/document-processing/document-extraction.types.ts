import type { Types } from "mongoose";

export interface ExtractedPage {
  pageNumber: number;
  text: string;
  characterCount: number;
  wordCount: number;
}

export interface ExtractionMetadata {
  title?: string;
  author?: string;
  subject?: string;
  language?: string;
  [key: string]: unknown;
}

export interface RawExtractionOutput {
  rawText: string;
  pages: ExtractedPage[];
  pageCount: number;
  /** False when the source format (e.g. DOCX) does not have fixed pagination. */
  pageCountAvailable?: boolean;
  wordCount: number;
  characterCount: number;
  extractor: string;
  extractorVersion: string;
  metadata?: ExtractionMetadata;
}

export interface IDocumentExtraction {
  _id: Types.ObjectId;
  userId: Types.ObjectId;
  documentId: Types.ObjectId;
  jobId?: Types.ObjectId;
  extractedText: string;
  pages: ExtractedPage[];
  pageCount: number;
  wordCount: number;
  characterCount: number;
  extractor: string;
  extractorVersion: string;
  extractionVersion: number;
  metadata: ExtractionMetadata;
  extractedAt: Date;
  createdAt: Date;
  updatedAt: Date;
}

