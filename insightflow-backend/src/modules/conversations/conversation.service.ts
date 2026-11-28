import { Types } from "mongoose";
import { Conversation, toSafeConversation } from "./conversation.model.js";
import { ConversationStatus } from "./conversation.constants.js";
import type {
  CreateConversationInput,
  UpdateConversationInput,
  ListConversationsQuery,
  PaginatedConversationsResponse,
  SafeConversationResponse,
  IConversationDocument,
} from "./conversation.types.js";
import { DocumentModel } from "../documents/document.model.js";
import { AppError } from "../../utils/app-error.util.js";
import { isValidObjectId } from "../../utils/objectid.util.js";

export class ConversationService {
  /**
   * Validates document IDs to ensure they exist, are owned by the authenticated user, and are not soft-deleted.
   */
  public async validateDocumentIds(
    userId: string | Types.ObjectId,
    documentIds: string[]
  ): Promise<Types.ObjectId[]> {
    if (!documentIds || documentIds.length === 0) {
      return [];
    }

    const userObjectId =
      typeof userId === "string" ? new Types.ObjectId(userId) : userId;

    // Deduplicate IDs
    const uniqueStringIds = Array.from(new Set(documentIds));
    const objectIds = uniqueStringIds.map((id) => new Types.ObjectId(id));

    const matchedDocs = await DocumentModel.find({
      _id: { $in: objectIds },
      userId: userObjectId,
      isDeleted: false,
    })
      .select("_id")
      .lean();

    if (matchedDocs.length !== uniqueStringIds.length) {
      throw new AppError("One or more specified documents not found or inaccessible", 404);
    }

    return objectIds;
  }

  /**
   * Creates a new conversation for the authenticated user.
   */
  public async createConversation(
    userId: string,
    input: CreateConversationInput
  ): Promise<SafeConversationResponse> {
    const userObjectId = new Types.ObjectId(userId);

    const docObjectIds = input.documentIds
      ? await this.validateDocumentIds(userObjectId, input.documentIds)
      : [];

    const conversation = await Conversation.create({
      userId: userObjectId,
      title: input.title.trim(),
      description: input.description?.trim(),
      documentIds: docObjectIds,
      status: ConversationStatus.ACTIVE,
      messageCount: 0,
    });

    return toSafeConversation(conversation);
  }

  /**
   * Retrieves a paginated list of conversations belonging to the authenticated user.
   */
  public async listConversations(
    userId: string,
    query: ListConversationsQuery
  ): Promise<PaginatedConversationsResponse> {
    const userObjectId = new Types.ObjectId(userId);
    const filter: Record<string, unknown> = {
      userId: userObjectId,
    };

    if (query.status) {
      filter.status = query.status;
    }

    const page = query.page;
    const limit = query.limit;
    const skip = (page - 1) * limit;

    const [totalConversations, conversations] = await Promise.all([
      Conversation.countDocuments(filter),
      Conversation.find(filter)
        .sort({ updatedAt: -1 })
        .skip(skip)
        .limit(limit)
        .lean(),
    ]);

    const totalPages = Math.ceil(totalConversations / limit) || 1;

    return {
      conversations: conversations.map((c) => toSafeConversation(c)),
      pagination: {
        page,
        limit,
        totalConversations,
        totalPages,
        hasNextPage: page < totalPages,
        hasPrevPage: page > 1,
      },
    };
  }

  /**
   * Retrieves a single active conversation by ID, enforcing user ownership.
   */
  public async getConversationById(
    userId: string,
    conversationId: string
  ): Promise<SafeConversationResponse> {
    if (!isValidObjectId(conversationId)) {
      throw new AppError("Invalid conversation ID format", 400);
    }

    const conversation = await Conversation.findOne({
      _id: new Types.ObjectId(conversationId),
      userId: new Types.ObjectId(userId),
      status: { $ne: ConversationStatus.ARCHIVED },
    }).lean();

    if (!conversation) {
      throw new AppError("Conversation not found", 404);
    }

    return toSafeConversation(conversation);
  }

  /**
   * Updates an existing active conversation owned by the authenticated user.
   */
  public async updateConversation(
    userId: string,
    conversationId: string,
    input: UpdateConversationInput
  ): Promise<SafeConversationResponse> {
    if (!isValidObjectId(conversationId)) {
      throw new AppError("Invalid conversation ID format", 400);
    }

    const userObjectId = new Types.ObjectId(userId);
    const conversation = await Conversation.findOne({
      _id: new Types.ObjectId(conversationId),
      userId: userObjectId,
      status: { $ne: ConversationStatus.ARCHIVED },
    });

    if (!conversation) {
      throw new AppError("Conversation not found", 404);
    }

    if (input.documentIds !== undefined) {
      conversation.documentIds = await this.validateDocumentIds(
        userObjectId,
        input.documentIds
      );
    }

    if (input.title !== undefined) {
      conversation.title = input.title.trim();
    }

    if (input.description !== undefined) {
      conversation.description = input.description?.trim() ?? undefined;
    }

    if (input.status !== undefined) {
      conversation.status = input.status;
    }

    await conversation.save();
    return toSafeConversation(conversation);
  }

  /**
   * Deletes (archives) a conversation owned by the authenticated user.
   */
  public async deleteConversation(
    userId: string,
    conversationId: string
  ): Promise<void> {
    if (!isValidObjectId(conversationId)) {
      throw new AppError("Invalid conversation ID format", 400);
    }

    const conversation = await Conversation.findOne({
      _id: new Types.ObjectId(conversationId),
      userId: new Types.ObjectId(userId),
      status: { $ne: ConversationStatus.ARCHIVED },
    });

    if (!conversation) {
      throw new AppError("Conversation not found", 404);
    }

    conversation.status = ConversationStatus.ARCHIVED;
    await conversation.save();
  }

  /**
   * Validates conversation ownership and returns the active conversation document.
   */
  public async validateConversationOwnership(
    userId: string | Types.ObjectId,
    conversationId: string | Types.ObjectId
  ): Promise<IConversationDocument> {
    const userObjectId =
      typeof userId === "string" ? new Types.ObjectId(userId) : userId;
    const convObjectId =
      typeof conversationId === "string"
        ? new Types.ObjectId(conversationId)
        : conversationId;

    const conversation = await Conversation.findOne({
      _id: convObjectId,
      userId: userObjectId,
      status: ConversationStatus.ACTIVE,
    });

    if (!conversation) {
      throw new AppError("Conversation not found", 404);
    }

    return conversation;
  }
}

export const conversationService = new ConversationService();
