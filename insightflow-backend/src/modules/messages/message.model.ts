import mongoose, { Schema } from "mongoose";
import type { IMessageSchemaFields } from "./message.types.js";
import { MESSAGE_ROLES, MESSAGE_STATUSES, MessageStatus } from "./message.constants.js";

const citationSchema = new Schema(
  {
    documentId: {
      type: Schema.Types.ObjectId,
      ref: "Document",
      required: true,
    },
    chunkId: {
      type: Schema.Types.ObjectId,
      ref: "DocumentChunk",
      required: true,
    },
    content: {
      type: String,
      required: true,
    },
    sourceId: {
      type: String,
      default: undefined,
    },
    documentName: {
      type: String,
      default: undefined,
    },
    snippet: {
      type: String,
      default: undefined,
    },
    pageNumber: {
      type: Number,
      min: 1,
    },
    pageStart: {
      type: Number,
      min: 1,
    },
    pageEnd: {
      type: Number,
      min: 1,
    },
    section: {
      type: String,
      default: undefined,
    },
    heading: {
      type: String,
      default: undefined,
    },
    relevanceScore: {
      type: Number,
      min: 0,
      max: 1,
    },
  },
  { _id: false }
);

const attachmentSchema = new Schema(
  {
    documentId: {
      type: Schema.Types.ObjectId,
      ref: "Document",
      required: true,
    },
    fileName: {
      type: String,
      required: true,
    },
    mimeType: {
      type: String,
      required: true,
    },
  },
  { _id: false }
);

const tokenUsageSchema = new Schema(
  {
    promptTokens: { type: Number, min: 0 },
    completionTokens: { type: Number, min: 0 },
    totalTokens: { type: Number, min: 0 },
  },
  { _id: false }
);

const messageSchema = new Schema<IMessageSchemaFields>(
  {
    conversationId: {
      type: Schema.Types.ObjectId,
      ref: "Conversation",
      required: [true, "Conversation ID is required"],
    },
    userId: {
      type: Schema.Types.ObjectId,
      ref: "User",
      required: [true, "User ID is required"],
    },
    role: {
      type: String,
      enum: {
        values: MESSAGE_ROLES,
        message: "Invalid message role: {VALUE}",
      },
      required: [true, "Message role is required"],
    },
    sequence: {
      type: Number,
      required: [true, "Message sequence is required"],
      min: [1, "Sequence must be at least 1"],
    },
    requestId: {
      type: String,
      trim: true,
      default: undefined,
    },
    content: {
      type: String,
      required: [true, "Message content is required"],
      maxlength: [50000, "Message content cannot exceed 50,000 characters"],
    },
    citations: {
      type: [citationSchema],
      default: [],
    },
    attachments: {
      type: [attachmentSchema],
      default: [],
    },
    model: {
      type: String,
      default: undefined,
    },
    tokenUsage: {
      type: tokenUsageSchema,
      default: undefined,
    },
    processingTime: {
      type: Number,
      min: [0, "Processing time cannot be negative"],
      default: undefined,
    },
    metadata: {
      type: Schema.Types.Mixed,
      default: undefined,
    },
    status: {
      type: String,
      enum: {
        values: MESSAGE_STATUSES,
        message: "Invalid message status: {VALUE}",
      },
      default: MessageStatus.COMPLETED,
    },
  },
  {
    timestamps: true,
    collection: "messages",
  }
);

// Indexes for pagination, ordering, idempotency, and querying
messageSchema.index({ conversationId: 1, sequence: 1 }, { unique: true });
messageSchema.index(
  { conversationId: 1, requestId: 1 },
  {
    unique: true,
    partialFilterExpression: { requestId: { $type: "string" } },
  }
);
messageSchema.index({ conversationId: 1, createdAt: 1 });
messageSchema.index({ userId: 1, createdAt: -1 });

export const Message = mongoose.model<IMessageSchemaFields>("Message", messageSchema);

export function toSafeMessage(doc: any) {
  return {
    id: doc._id.toString(),
    conversationId: doc.conversationId.toString(),
    role: doc.role,
    content: doc.content,
    sequence: doc.sequence,
    requestId: doc.requestId,
    citations: Array.isArray(doc.citations)
      ? doc.citations.map((c: any) => ({
          documentId: c.documentId?.toString?.() ?? String(c.documentId),
          chunkId: c.chunkId?.toString?.() ?? String(c.chunkId),
          content: c.content,
          sourceId: c.sourceId,
          documentName: c.documentName,
          snippet: c.snippet,
          pageNumber: c.pageNumber,
          pageStart: c.pageStart,
          pageEnd: c.pageEnd,
          section: c.section,
          heading: c.heading,
          relevanceScore: c.relevanceScore,
        }))
      : [],
    attachments: Array.isArray(doc.attachments)
      ? doc.attachments.map((a: any) => ({
          documentId: a.documentId?.toString?.() ?? String(a.documentId),
          fileName: a.fileName,
          mimeType: a.mimeType,
        }))
      : [],
    model: doc.model,
    tokenUsage: doc.tokenUsage,
    processingTime: doc.processingTime,
    metadata: doc.metadata,
    status: doc.status,
    createdAt: doc.createdAt,
    updatedAt: doc.updatedAt,
  };
}
