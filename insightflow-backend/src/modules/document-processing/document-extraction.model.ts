import mongoose, { Schema, type Document } from "mongoose";
import type { IDocumentExtraction } from "./document-extraction.types.js";

export interface IDocumentExtractionDocument
  extends Omit<IDocumentExtraction, "_id">,
    Document {}

const extractedPageSchema = new Schema(
  {
    pageNumber: {
      type: Number,
      required: true,
      min: [1, "Page number must be at least 1"],
    },
    text: {
      type: String,
      required: true,
    },
    characterCount: {
      type: Number,
      required: true,
      min: [0, "Character count cannot be negative"],
    },
    wordCount: {
      type: Number,
      required: true,
      min: [0, "Word count cannot be negative"],
    },
  },
  { _id: false }
);

const extractionMetadataSchema = new Schema(
  {
    title: { type: String },
    author: { type: String },
    subject: { type: String },
    language: { type: String },
  },
  { _id: false, strict: false }
);

const documentExtractionSchema = new Schema<IDocumentExtractionDocument>(
  {
    userId: {
      type: Schema.Types.ObjectId,
      ref: "User",
      required: [true, "User ID is required"],
    },
    documentId: {
      type: Schema.Types.ObjectId,
      ref: "Document",
      required: [true, "Document ID is required"],
    },
    jobId: {
      type: Schema.Types.ObjectId,
      ref: "ProcessingJob",
      default: undefined,
    },
    pages: {
      type: [extractedPageSchema],
      default: () => [],
    },
    pageCount: {
      type: Number,
      required: [true, "Page count is required"],
      min: [1, "Page count must be at least 1"],
    },
    wordCount: {
      type: Number,
      required: [true, "Word count is required"],
      min: [0, "Word count cannot be negative"],
    },
    characterCount: {
      type: Number,
      required: [true, "Character count is required"],
      min: [0, "Character count cannot be negative"],
    },
    extractor: {
      type: String,
      required: [true, "Extractor identifier is required"],
      trim: true,
    },
    extractorVersion: {
      type: String,
      required: [true, "Extractor version is required"],
      trim: true,
    },
    extractionVersion: {
      type: Number,
      default: 1,
      min: [1, "Extraction version must be at least 1"],
    },
    metadata: {
      type: extractionMetadataSchema,
      default: () => ({}),
    },
    extractedAt: {
      type: Date,
      default: () => new Date(),
    },
  },
  {
    timestamps: true,
    collection: "document_extractions",
    toObject: { virtuals: true },
    toJSON: { virtuals: true },
  }
);

/**
 * Virtual getter reconstructs the complete continuous extracted text in page order.
 * Avoids 100% duplicate storage in MongoDB while providing full compatibility for Phase 4.3 chunking.
 */
documentExtractionSchema.virtual("extractedText").get(function (this: IDocumentExtractionDocument) {
  if (!this.pages || this.pages.length === 0) {
    return "";
  }
  return this.pages
    .map((p) => p.text?.trim() ?? "")
    .filter((t) => t.length > 0)
    .join("\n\n");
});

// Indexes
documentExtractionSchema.index(
  { documentId: 1, extractionVersion: 1 },
  { unique: true }
);
documentExtractionSchema.index({ userId: 1, documentId: 1 });

export const DocumentExtraction = mongoose.model<IDocumentExtractionDocument>(
  "DocumentExtraction",
  documentExtractionSchema
);

