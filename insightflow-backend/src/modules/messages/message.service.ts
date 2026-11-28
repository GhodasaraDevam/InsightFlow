import { Types } from "mongoose";
import { Message, toSafeMessage } from "./message.model.js";
import { conversationService } from "../conversations/conversation.service.js";
import type {
  ListMessagesQuery,
  PaginatedMessagesResponse,
} from "./message.types.js";
import { MessageStatus } from "./message.constants.js";
import { isValidObjectId } from "../../utils/objectid.util.js";
import { AppError } from "../../utils/app-error.util.js";

export class MessageService {
  /**
   * Retrieves a paginated list of messages for a conversation, validating ownership.
   */
  public async listMessages(
    userId: string,
    conversationId: string,
    query: ListMessagesQuery
  ): Promise<PaginatedMessagesResponse> {
    if (!isValidObjectId(conversationId)) {
      throw new AppError("Invalid conversation ID format", 400);
    }

    // Enforce ownership: confirms conversation exists and belongs to the authenticated user
    await conversationService.validateConversationOwnership(userId, conversationId);

    const convObjectId = new Types.ObjectId(conversationId);
    const filter = { conversationId: convObjectId };

    const page = query.page;
    const limit = query.limit;
    const skip = (page - 1) * limit;
    const sortDirection = query.sortOrder === "desc" ? -1 : 1;

    const [totalMessages, messages] = await Promise.all([
      Message.countDocuments(filter),
      Message.find(filter)
        .sort({ sequence: sortDirection })
        .skip(skip)
        .limit(limit)
        .lean(),
    ]);

    const totalPages = Math.ceil(totalMessages / limit) || 1;

    return {
      messages: messages.map((m) => toSafeMessage(m)),
      pagination: {
        page,
        limit,
        totalMessages,
        totalPages,
        hasNextPage: page < totalPages,
        hasPrevPage: page > 1,
      },
    };
  }

  /**
   * Retrieves bounded recent messages for a conversation for query rewriting.
   * Returns them in chronological order.
   */
  public async getRecentHistory(
    conversationId: Types.ObjectId,
    maxTurns: number = 6
  ): Promise<Array<{ role: "user" | "assistant"; content: string; sequence: number }>> {
    const rawMessages = await Message.find({
      conversationId,
      status: MessageStatus.COMPLETED,
    })
      .sort({ sequence: -1 })
      .limit(maxTurns)
      .select("role content sequence")
      .lean();

    // Reverse to chronological order (oldest to newest)
    const chronological = rawMessages.reverse();

    return chronological.map((m) => ({
      role: m.role === "assistant" ? "assistant" : "user",
      content: m.content,
      sequence: m.sequence,
    }));
  }
}

export const messageService = new MessageService();
