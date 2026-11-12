import type { IDocumentExtractor } from "./extractor.interface.js";
import { PdfExtractor } from "./pdf-extractor.js";
import { DocxExtractor } from "./docx-extractor.js";
import { UnsupportedFormatError } from "../document-extraction.errors.js";

export class ExtractorFactory {
  private readonly pdfExtractor = new PdfExtractor();
  private readonly docxExtractor = new DocxExtractor();

  /**
   * Resolves the corresponding extractor based on MIME type and file extension.
   */
  public getExtractor(mimeType: string, extension?: string): IDocumentExtractor {
    const normalizedMime = mimeType.toLowerCase().trim();
    const normalizedExt = extension?.toLowerCase().trim().replace(/^\./, "");

    if (
      normalizedMime === "application/pdf" ||
      normalizedExt === "pdf"
    ) {
      return this.pdfExtractor;
    }

    if (
      normalizedMime === "application/vnd.openxmlformats-officedocument.wordprocessingml.document" ||
      normalizedExt === "docx"
    ) {
      return this.docxExtractor;
    }

    throw new UnsupportedFormatError(mimeType || extension || "unknown");
  }
}

export const extractorFactory = new ExtractorFactory();

