import type { Request, Response, NextFunction } from "express";
import { conversationService, ConversationService } from "./conversation.service.js";
import { messageService, MessageService } from "../messages/message.service.js";
import {
  conversationRAGService,
  ConversationRAGService,
} from "../rag/conversation-rag.service.js";
import { SSEWriter } from "../rag/sse/sse-writer.js";
import {
  createConversationSchema,
  updateConversationSchema,
  listConversationsQuerySchema,
  conversationIdParamSchema,
} from "./conversation.validator.js";
import {
  postMessageSchema,
  listMessagesQuerySchema,
} from "../messages/message.validator.js";
import { AppError } from "../../utils/app-error.util.js";

export class ConversationController {
  constructor(
    private readonly convService: ConversationService = conversationService,
    private readonly msgService: MessageService = messageService,
    private readonly ragService: ConversationRAGService = conversationRAGService
  ) {}

  public create = async (
    req: Request,
    res: Response,
    next: NextFunction
  ): Promise<void> => {
    try {
      const userId = req.user?.id;
      if (!userId) {
        throw new AppError("Authentication required", 401);
      }

      const input = createConversationSchema.parse(req.body);
      const conversation = await this.convService.createConversation(userId, input);

      res.status(201).json({
        success: true,
        message: "Conversation created successfully",
        data: {
          conversation,
        },
      });
    } catch (error) {
      next(error);
    }
  };

  public list = async (
    req: Request,
    res: Response,
    next: NextFunction
  ): Promise<void> => {
    try {
      const userId = req.user?.id;
      if (!userId) {
        throw new AppError("Authentication required", 401);
      }

      const query = listConversationsQuerySchema.parse(req.query);
      const result = await this.convService.listConversations(userId, query);

      res.status(200).json({
        success: true,
        message: "Conversations retrieved successfully",
        data: result,
      });
    } catch (error) {
      next(error);
    }
  };

  public getById = async (
    req: Request,
    res: Response,
    next: NextFunction
  ): Promise<void> => {
    try {
      const userId = req.user?.id;
      if (!userId) {
        throw new AppError("Authentication required", 401);
      }

      const { conversationId } = conversationIdParamSchema.parse(req.params);
      const conversation = await this.convService.getConversationById(
        userId,
        conversationId
      );

      res.status(200).json({
        success: true,
        message: "Conversation retrieved successfully",
        data: {
          conversation,
        },
      });
    } catch (error) {
      next(error);
    }
  };

  public update = async (
    req: Request,
    res: Response,
    next: NextFunction
  ): Promise<void> => {
    try {
      const userId = req.user?.id;
      if (!userId) {
        throw new AppError("Authentication required", 401);
      }

      const { conversationId } = conversationIdParamSchema.parse(req.params);
      const input = updateConversationSchema.parse(req.body);
      const conversation = await this.convService.updateConversation(
        userId,
        conversationId,
        input
      );

      res.status(200).json({
        success: true,
        message: "Conversation updated successfully",
        data: {
          conversation,
        },
      });
    } catch (error) {
      next(error);
    }
  };

  public delete = async (
    req: Request,
    res: Response,
    next: NextFunction
  ): Promise<void> => {
    try {
      const userId = req.user?.id;
      if (!userId) {
        throw new AppError("Authentication required", 401);
      }

      const { conversationId } = conversationIdParamSchema.parse(req.params);
      await this.convService.deleteConversation(userId, conversationId);

      res.status(200).json({
        success: true,
        message: "Conversation deleted successfully",
        data: {
          id: conversationId,
          status: "archived",
        },
      });
    } catch (error) {
      next(error);
    }
  };

  public listMessages = async (
    req: Request,
    res: Response,
    next: NextFunction
  ): Promise<void> => {
    try {
      const userId = req.user?.id;
      if (!userId) {
        throw new AppError("Authentication required", 401);
      }

      const { conversationId } = conversationIdParamSchema.parse(req.params);
      const query = listMessagesQuerySchema.parse(req.query);
      const result = await this.msgService.listMessages(
        userId,
        conversationId,
        query
      );

      res.status(200).json({
        success: true,
        message: "Messages retrieved successfully",
        data: result,
      });
    } catch (error) {
      next(error);
    }
  };

  public postMessage = async (
    req: Request,
    res: Response,
    next: NextFunction
  ): Promise<void> => {
    try {
      const userId = req.user?.id;
      if (!userId) {
        throw new AppError("Authentication required", 401);
      }

      const { conversationId } = conversationIdParamSchema.parse(req.params);
      const input = postMessageSchema.parse(req.body);
      const result = await this.ragService.processMessage(
        userId,
        conversationId,
        input
      );

      res.status(200).json({
        success: true,
        message: "Message processed successfully",
        data: result,
      });
    } catch (error) {
      next(error);
    }
  };

  public postMessageStream = async (
    req: Request,
    res: Response,
    next: NextFunction
  ): Promise<void> => {
    let sseWriter: SSEWriter | null = null;
    try {
      const userId = req.user?.id;
      if (!userId) {
        throw new AppError("Authentication required", 401);
      }

      const { conversationId } = conversationIdParamSchema.parse(req.params);
      const input = postMessageSchema.parse(req.body);

      sseWriter = new SSEWriter(res);

      await this.ragService.processMessageStream(
        userId,
        conversationId,
        input,
        sseWriter
      );
    } catch (error) {
      if (res.headersSent && sseWriter && !sseWriter.closed) {
        const code =
          error instanceof AppError && error.statusCode === 409
            ? "CONVERSATION_LOCKED"
            : error instanceof AppError && error.statusCode === 429
            ? "RATE_LIMIT_EXCEEDED"
            : "INTERNAL_ERROR";
        sseWriter.writeError({
          code,
          message: error instanceof Error ? error.message : "Internal streaming error",
          retryable:
            error instanceof AppError
              ? error.statusCode >= 500 ||
                error.statusCode === 429 ||
                error.statusCode === 409
              : false,
        });
        sseWriter.close();
      } else {
        next(error);
      }
    }
  };
}

export const conversationController = new ConversationController();
