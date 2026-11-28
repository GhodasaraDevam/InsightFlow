import { z } from "zod";
import mongoose from "mongoose";
import { CONVERSATION_STATUSES, ConversationStatus } from "./conversation.constants.js";

const objectIdString = z
  .string()
  .trim()
  .refine((val) => mongoose.isValidObjectId(val) && /^[0-9a-fA-F]{24}$/.test(val), {
    message: "Invalid document ID format; must be a 24-character hexadecimal ObjectId",
  });

export const createConversationSchema = z.object({
  title: z
    .string()
    .trim()
    .min(1, "Conversation title is required and cannot be empty")
    .max(300, "Conversation title cannot exceed 300 characters"),

  description: z
    .string()
    .trim()
    .max(1000, "Conversation description cannot exceed 1000 characters")
    .optional(),

  documentIds: z
    .array(objectIdString)
    .max(50, "A conversation cannot reference more than 50 documents")
    .optional(),
});

export const updateConversationSchema = z
  .object({
    title: z
      .string()
      .trim()
      .min(1, "Conversation title cannot be empty")
      .max(300, "Conversation title cannot exceed 300 characters")
      .optional(),

    description: z
      .string()
      .trim()
      .max(1000, "Conversation description cannot exceed 1000 characters")
      .nullable()
      .optional(),

    documentIds: z
      .array(objectIdString)
      .max(50, "A conversation cannot reference more than 50 documents")
      .optional(),

    status: z
      .enum(CONVERSATION_STATUSES as [ConversationStatus, ...ConversationStatus[]])
      .optional(),
  })
  .refine(
    (data) =>
      data.title !== undefined ||
      data.description !== undefined ||
      data.documentIds !== undefined ||
      data.status !== undefined,
    {
      message: "At least one field (title, description, documentIds, status) must be provided for update",
    }
  );

export const listConversationsQuerySchema = z.object({
  page: z.coerce.number().int("Page must be an integer").min(1, "Page must be at least 1").default(1),
  limit: z.coerce
    .number()
    .int("Limit must be an integer")
    .min(1, "Limit must be at least 1")
    .max(100, "Limit cannot exceed 100")
    .default(20),
  status: z
    .enum(CONVERSATION_STATUSES as [ConversationStatus, ...ConversationStatus[]])
    .default(ConversationStatus.ACTIVE),
});

export const conversationIdParamSchema = z.object({
  conversationId: z
    .string()
    .trim()
    .refine((val) => mongoose.isValidObjectId(val) && /^[0-9a-fA-F]{24}$/.test(val), {
      message: "Invalid conversation ID format; must be a 24-character hexadecimal ObjectId",
    }),
});
