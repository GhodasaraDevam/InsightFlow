import crypto from "node:crypto";
import mongoose, { Types } from "mongoose";
import type { Request } from "express";
import { conversationService } from "../conversations/conversation.service.js";
import { Message, toSafeMessage } from "../messages/message.model.js";
import { Conversation } from "../conversations/conversation.model.js";
import { ConversationStatus } from "../conversations/conversation.constants.js";
import { MessageRole, MessageStatus } from "../messages/message.constants.js";
import type { Citation, SafeMessageResponse } from "../messages/message.types.js";
import { queryRewriterService, QueryRewriterService } from "./query-rewriter/query-rewriter.service.js";
import {
  groundedAnswerService,
  GroundedAnswerService,
  GROUNDED_ANSWER_SYSTEM_PROMPT,
  INSUFFICIENT_EVIDENCE_DEFAULT_MESSAGE,
} from "./grounded-answer.service.js";
import {
  CitationValidationError,
  type ValidatedCitation,
  type GenerateAnswerResponseData,
} from "./rag.types.js";
import {
  LLMRateLimitError,
  LLMTimeoutError,
  LLMAbortError,
  LLMTransientError,
  LLMOutputValidationError,
} from "./llm/llm.types.js";
import { SSEWriter } from "./sse/sse-writer.js";
import { env } from "../../config/env.js";
import { AppError } from "../../utils/app-error.util.js";

export interface PostConversationMessageInput {
  content: string;
  documentIds?: string[];
  topK?: number;
  minScore?: number;
  profileId?: string | null;
  requestId?: string;
  signal?: AbortSignal;
}

export interface PostConversationMessageResponseData {
  userMessage: SafeMessageResponse;
  assistantMessage: SafeMessageResponse;
  answer: string;
  citations: ValidatedCitation[];
  insufficientEvidence: boolean;
  rewrittenQuery: string;
  rewriteApplied: boolean;
  retrieval: {
    retrievedChunks: number;
    usedChunks: number;
  };
}

export interface ConversationRAGServiceOptions {
  groundedAnswerService?: GroundedAnswerService;
  queryRewriterService?: QueryRewriterService;
  turnLockTimeoutMs?: number;
  turnLockTtlMs?: number;
  turnLockRenewalIntervalMs?: number;
}

export class ConversationRAGService {
  private readonly answerService: GroundedAnswerService;
  private readonly rewriterService: QueryRewriterService;
  private readonly turnLockTimeoutMs: number;
  private readonly turnLockTtlMs: number;
  private readonly turnLockRenewalIntervalMs: number;

  constructor(options: ConversationRAGServiceOptions = {}) {
    this.answerService = options.groundedAnswerService ?? groundedAnswerService;
    this.rewriterService = options.queryRewriterService ?? queryRewriterService;
    this.turnLockTimeoutMs = options.turnLockTimeoutMs ?? 5000;
    this.turnLockTtlMs = options.turnLockTtlMs ?? 30000;
    this.turnLockRenewalIntervalMs = options.turnLockRenewalIntervalMs ?? 5000;
  }

  /**
   * Acquires a durable conversation-level turn lock in MongoDB.
   * Serializes turns within the same conversation without affecting other conversations.
   */
  public async acquireTurnLock(
    conversationId: Types.ObjectId,
    userId: Types.ObjectId,
    turnToken: string
  ): Promise<boolean> {
    const startTime = Date.now();
    const pollIntervalMs = 100;

    while (Date.now() - startTime <= this.turnLockTimeoutMs) {
      const now = new Date();
      const lockExpiresAt = new Date(now.getTime() + this.turnLockTtlMs);

      const locked = await Conversation.findOneAndUpdate(
        {
          _id: conversationId,
          userId,
          status: ConversationStatus.ACTIVE,
          $or: [
            { "activeTurn.expiresAt": { $exists: false } },
            { "activeTurn.expiresAt": null },
            { "activeTurn.expiresAt": { $lte: now } },
          ],
        },
        {
          $set: {
            "activeTurn.lockedAt": now,
            "activeTurn.lockedBy": turnToken,
            "activeTurn.expiresAt": lockExpiresAt,
          },
        },
        { returnDocument: "after" }
      );

      if (locked) {
        return true;
      }

      await new Promise((resolve) => setTimeout(resolve, pollIntervalMs));
    }

    return false;
  }

  /**
   * Extends the expiration of an active turn lock if still owned by turnToken and unexpired.
   */
  public async renewTurnLock(
    conversationId: Types.ObjectId,
    userId: Types.ObjectId,
    turnToken: string
  ): Promise<boolean> {
    const now = new Date();
    const newExpiresAt = new Date(now.getTime() + this.turnLockTtlMs);

    const renewed = await Conversation.findOneAndUpdate(
      {
        _id: conversationId,
        userId,
        status: ConversationStatus.ACTIVE,
        "activeTurn.lockedBy": turnToken,
        "activeTurn.expiresAt": { $gt: now },
      },
      {
        $set: {
          "activeTurn.expiresAt": newExpiresAt,
        },
      },
      { returnDocument: "after" }
    );

    return Boolean(renewed);
  }

  /**
   * Checks whether the turn lock is still validly held by turnToken.
   */
  public async verifyLockStillValid(
    conversationId: Types.ObjectId,
    userId: Types.ObjectId,
    turnToken: string
  ): Promise<boolean> {
    const now = new Date();
    const conv = await Conversation.findOne({
      _id: conversationId,
      userId,
      status: ConversationStatus.ACTIVE,
      "activeTurn.lockedBy": turnToken,
      "activeTurn.expiresAt": { $gt: now },
    }).lean();

    return Boolean(conv);
  }

  /**
   * Releases the durable conversation turn lock if still owned by turnToken.
   */
  public async releaseTurnLock(
    conversationId: Types.ObjectId,
    turnToken: string
  ): Promise<void> {
    try {
      await Conversation.updateOne(
        { _id: conversationId, "activeTurn.lockedBy": turnToken },
        {
          $set: {
            "activeTurn.lockedBy": null,
            "activeTurn.expiresAt": null,
          },
        }
      );
    } catch (err) {
      console.error("[ConversationRAGService] Error releasing turn lock:", err);
    }
  }

  /**
   * Starts a background renewal heartbeat for the turn lock.
   */
  private startLockRenewalHeartbeat(
    conversationId: Types.ObjectId,
    userId: Types.ObjectId,
    turnToken: string,
    onLockLost: () => void
  ): { stop: () => Promise<void> } {
    let stopped = false;
    let timer: NodeJS.Timeout | null = null;

    const renew = async () => {
      if (stopped) return;
      try {
        const renewed = await this.renewTurnLock(conversationId, userId, turnToken);
        if (!renewed && !stopped) {
          stopped = true;
          onLockLost();
        }
      } catch (err) {
        if (!stopped) {
          console.warn("[ConversationRAGService] Turn lock renewal error:", err);
        }
      }

      if (!stopped) {
        timer = setTimeout(renew, this.turnLockRenewalIntervalMs);
        if (typeof timer.unref === "function") {
          timer.unref();
        }
      }
    };

    timer = setTimeout(renew, this.turnLockRenewalIntervalMs);
    if (typeof timer.unref === "function") {
      timer.unref();
    }

    return {
      stop: async () => {
        stopped = true;
        if (timer) {
          clearTimeout(timer);
          timer = null;
        }
      },
    };
  }

  /**
   * Helper to format an already persisted user/assistant turn pair for idempotent responses.
   */
  private buildIdempotentResponse(
    userMsg: any,
    asstMsg: any
  ): PostConversationMessageResponseData {
    return {
      userMessage: toSafeMessage(userMsg),
      assistantMessage: toSafeMessage(asstMsg),
      answer: asstMsg.content,
      citations: Array.isArray(asstMsg.citations)
        ? asstMsg.citations.map((c: any) => ({
            sourceId: c.sourceId || "S1",
            documentId: c.documentId?.toString?.() || String(c.documentId),
            documentName: c.documentName || "Document",
            chunkId: c.chunkId?.toString?.() || String(c.chunkId),
            snippet: c.snippet || c.content || "",
            pageStart: c.pageStart,
            pageEnd: c.pageEnd,
            section: c.section,
            heading: c.heading,
          }))
        : [],
      insufficientEvidence: Boolean(asstMsg.metadata?.insufficientEvidence),
      rewrittenQuery:
        (asstMsg.metadata?.rewrittenQuery as string) || userMsg.content,
      rewriteApplied: Boolean(asstMsg.metadata?.rewriteApplied),
      retrieval: {
        retrievedChunks:
          (asstMsg.metadata?.retrievedChunks as number) || 0,
        usedChunks: (asstMsg.metadata?.usedChunks as number) || 0,
      },
    };
  }

  /**
   * Processes a new user message within an existing conversation:
   * 1. Validates conversation ownership and active state.
   * 2. Resolves and validates document scope (request override or conversation scope).
   * 3. Checks request idempotency (replaying previously completed assistant message if retried).
   * 4. Acquires durable database turn lock to serialize turns within the conversation.
   * 5. Starts heartbeat renewal timer to prevent premature lock expiration during long generation.
   * 6. Atomically assigns a sequence number and persists the user message.
   * 7. Retrieves bounded conversation history and performs query rewriting.
   * 8. Runs semantic retrieval and grounded answer generation.
   * 9. Fencing check: verifies turn lock is still validly held before persisting assistant response.
   * 10. Persists assistant message (or updates previously failed assistant message on retry).
   * 11. Stops renewal timer and releases the turn lock in a finally block.
   */
  public async processMessage(
    userId: string,
    conversationId: string,
    input: PostConversationMessageInput
  ): Promise<PostConversationMessageResponseData> {
    const userObjectId = new Types.ObjectId(userId);
    const convObjectId = new Types.ObjectId(conversationId);

    // 1. Validate conversation ownership and active status
    const conversation = await conversationService.validateConversationOwnership(
      userObjectId,
      conversationId
    );

    // 2. Resolve document scope (fail-fast validation before locking)
    let effectiveDocumentIds: string[] | undefined;
    if (input.documentIds && input.documentIds.length > 0) {
      await conversationService.validateDocumentIds(userObjectId, input.documentIds);
      effectiveDocumentIds = input.documentIds;
    } else if (conversation.documentIds && conversation.documentIds.length > 0) {
      effectiveDocumentIds = conversation.documentIds.map((id) => id.toString());
    }

    const requestId = input.requestId?.trim() || undefined;

    // 3. Fast pre-lock Idempotency Check: if request already completed, return immediately
    if (requestId) {
      const existingUserMsg = await Message.findOne({
        conversationId: convObjectId,
        userId: userObjectId,
        requestId,
      });

      if (existingUserMsg) {
        const existingAsstMsg = await Message.findOne({
          conversationId: convObjectId,
          userId: userObjectId,
          role: MessageRole.ASSISTANT,
          sequence: existingUserMsg.sequence + 1,
        });

        if (existingAsstMsg && existingAsstMsg.status === MessageStatus.COMPLETED) {
          return this.buildIdempotentResponse(existingUserMsg, existingAsstMsg);
        }
      }
    }

    // 4. Acquire durable conversation-level turn lock
    const turnToken = crypto.randomUUID();
    const acquired = await this.acquireTurnLock(convObjectId, userObjectId, turnToken);
    if (!acquired) {
      throw new AppError(
        "Another message in this conversation is currently being processed. Please wait a moment and try again.",
        409
      );
    }

    // Lock renewal heartbeat state
    let isLockLost = false;
    const heartbeat = this.startLockRenewalHeartbeat(
      convObjectId,
      userObjectId,
      turnToken,
      () => {
        isLockLost = true;
      }
    );

    try {
      // 5. Post-lock Idempotency Check (in case previous request finished while waiting for lock)
      if (requestId) {
        const existingUserMsg = await Message.findOne({
          conversationId: convObjectId,
          userId: userObjectId,
          requestId,
        });

        if (existingUserMsg) {
          const existingAsstMsg = await Message.findOne({
            conversationId: convObjectId,
            userId: userObjectId,
            role: MessageRole.ASSISTANT,
            sequence: existingUserMsg.sequence + 1,
          });

          if (existingAsstMsg && existingAsstMsg.status === MessageStatus.COMPLETED) {
            return this.buildIdempotentResponse(existingUserMsg, existingAsstMsg);
          }
        }
      }

      // 6. User Message Sequence Allocation & Persistence
      let userMessage = requestId
        ? await Message.findOne({
            conversationId: convObjectId,
            userId: userObjectId,
            requestId,
          })
        : null;

      let userSequence: number;

      if (!userMessage) {
        const updatedConvForUser = await Conversation.findOneAndUpdate(
          { _id: convObjectId, userId: userObjectId },
          { $inc: { messageCount: 1 } },
          { returnDocument: "after" }
        );

        userSequence = updatedConvForUser?.messageCount ?? 1;

        try {
          userMessage = await Message.create({
            conversationId: convObjectId,
            userId: userObjectId,
            role: MessageRole.USER,
            content: input.content.trim(),
            sequence: userSequence,
            requestId, // Only user messages carry the top-level requestId
            status: MessageStatus.COMPLETED,
            citations: [],
            attachments: [],
          });
        } catch (err: any) {
          // Handle potential unique constraint race on (conversationId, requestId)
          if (err?.code === 11000 && requestId) {
            const duplicate = await Message.findOne({
              conversationId: convObjectId,
              userId: userObjectId,
              requestId,
            });
            if (duplicate) {
              userMessage = duplicate;
              userSequence = duplicate.sequence;
            } else {
              throw err;
            }
          } else {
            throw err;
          }
        }
      } else {
        userSequence = userMessage.sequence;
      }

      // 7. Retrieve bounded prior history for query rewriting (strictly prior to current turn)
      const rawPriorHistory = await Message.find({
        conversationId: convObjectId,
        status: MessageStatus.COMPLETED,
        sequence: { $lt: userSequence },
      })
        .sort({ sequence: -1 })
        .limit(Math.max(env.REWRITE_MAX_TURNS ?? 6, 12))
        .select("role content sequence")
        .lean();

      const chronologicalHistory = rawPriorHistory.reverse().map((m) => ({
        role: (m.role === "assistant" ? "assistant" : "user") as "user" | "assistant",
        content: m.content,
        sequence: m.sequence,
      }));

      // 8. Query Rewriting
      const rewriteResult = await this.rewriterService.rewriteQuery({
        query: input.content.trim(),
        history: chronologicalHistory,
        signal: input.signal,
      });

      // 9. Grounded Answer Generation
      const startTime = Date.now();
      let answerResult: GenerateAnswerResponseData;
      try {
        answerResult = await this.answerService.generateAnswer(
          userObjectId,
          {
            query: rewriteResult.rewrittenQuery,
            documentIds: effectiveDocumentIds,
            topK: input.topK,
            minScore: input.minScore,
            profileId: input.profileId,
          },
          input.signal
        );
      } catch (generationError) {
        await this.persistFailedAssistantMessage({
          convObjectId,
          userObjectId,
          userSequence,
          error: generationError,
          rewriteResult,
          requestId,
          turnToken,
        });

        throw generationError;
      }

      const processingTime = Date.now() - startTime;

      // 10. Fencing Check & Assistant Message Persistence
      if (
        isLockLost ||
        !(await this.verifyLockStillValid(convObjectId, userObjectId, turnToken))
      ) {
        throw new AppError(
          "Turn lock expired or was lost during processing; aborting stale persistence",
          409
        );
      }

      const assistantMessage = await this.persistCompletedAssistantMessage({
        convObjectId,
        userObjectId,
        userSequence,
        answerResult,
        rewriteResult,
        processingTime,
        requestId,
        turnToken,
      });

      return {
        userMessage: toSafeMessage(userMessage),
        assistantMessage: toSafeMessage(assistantMessage),
        answer: answerResult.answer,
        citations: answerResult.citations,
        insufficientEvidence: answerResult.insufficientEvidence,
        rewrittenQuery: rewriteResult.rewrittenQuery,
        rewriteApplied: rewriteResult.rewriteApplied,
        retrieval: answerResult.retrieval,
      };
    } finally {
      // 11. Always stop renewal heartbeat and release the conversation turn lock
      await heartbeat.stop();
      await this.releaseTurnLock(convObjectId, turnToken);
    }
  }

  /**
   * Helper to persist a completed assistant message under strict conditional lock fencing.
   * All mutations occur within a MongoDB transaction to ensure atomicity.
   */
  private async persistCompletedAssistantMessage(params: {
    convObjectId: Types.ObjectId;
    userObjectId: Types.ObjectId;
    userSequence: number;
    answerResult: GenerateAnswerResponseData;
    rewriteResult: { rewrittenQuery: string; rewriteApplied: boolean };
    processingTime: number;
    requestId?: string;
    turnToken: string;
  }): Promise<any> {
    const {
      convObjectId,
      userObjectId,
      userSequence,
      answerResult,
      rewriteResult,
      processingTime,
      requestId,
      turnToken,
    } = params;

    const now = new Date();

    const citations: Citation[] = answerResult.citations.map((c) => ({
      documentId: new Types.ObjectId(c.documentId),
      chunkId: new Types.ObjectId(c.chunkId),
      content: c.snippet,
      sourceId: c.sourceId,
      documentName: c.documentName,
      snippet: c.snippet,
      pageStart: c.pageStart,
      pageEnd: c.pageEnd,
      pageNumber: c.pageStart,
      section: c.section,
      heading: c.heading,
    }));

    const session = await mongoose.startSession();
    try {
      let assistantMessage: any;
      await session.withTransaction(async () => {
        const existingAssistantMessage = await Message.findOne({
          conversationId: convObjectId,
          userId: userObjectId,
          role: MessageRole.ASSISTANT,
          sequence: userSequence + 1,
        }).session(session);

        if (existingAssistantMessage) {
          const updatedConv = await Conversation.findOneAndUpdate(
            {
              _id: convObjectId,
              userId: userObjectId,
              "activeTurn.lockedBy": turnToken,
              "activeTurn.expiresAt": { $gt: now },
            },
            { $set: { lastMessageAt: now } },
            { session, returnDocument: "after" }
          );

          if (!updatedConv) {
            throw new AppError(
              "Turn lock expired or was lost during processing; aborting stale persistence",
              409
            );
          }

          existingAssistantMessage.content = answerResult.answer;
          existingAssistantMessage.status = MessageStatus.COMPLETED;
          existingAssistantMessage.citations = citations;
          existingAssistantMessage.set("model", answerResult.model);
          existingAssistantMessage.tokenUsage = answerResult.tokenUsage;
          existingAssistantMessage.processingTime = processingTime;
          existingAssistantMessage.metadata = {
            rewrittenQuery: rewriteResult.rewrittenQuery,
            rewriteApplied: rewriteResult.rewriteApplied,
            retrievedChunks: answerResult.retrieval.retrievedChunks,
            usedChunks: answerResult.retrieval.usedChunks,
            insufficientEvidence: answerResult.insufficientEvidence,
            requestId,
          };
          await existingAssistantMessage.save({ session });
          assistantMessage = existingAssistantMessage;
        } else {
          const updatedConvForAssistant = await Conversation.findOneAndUpdate(
            {
              _id: convObjectId,
              userId: userObjectId,
              "activeTurn.lockedBy": turnToken,
              "activeTurn.expiresAt": { $gt: now },
            },
            {
              $inc: { messageCount: 1 },
              $set: { lastMessageAt: now },
            },
            { session, returnDocument: "after" }
          );

          if (!updatedConvForAssistant) {
            throw new AppError(
              "Turn lock expired or was lost during processing; aborting stale persistence",
              409
            );
          }

          const assistantSequence =
            updatedConvForAssistant.messageCount ?? userSequence + 1;

          const created = await Message.create(
            [
              {
                conversationId: convObjectId,
                userId: userObjectId,
                role: MessageRole.ASSISTANT,
                content: answerResult.answer,
                sequence: assistantSequence,
                status: MessageStatus.COMPLETED,
                citations,
                attachments: [],
                model: answerResult.model,
                tokenUsage: answerResult.tokenUsage,
                processingTime,
                metadata: {
                  rewrittenQuery: rewriteResult.rewrittenQuery,
                  rewriteApplied: rewriteResult.rewriteApplied,
                  retrievedChunks: answerResult.retrieval.retrievedChunks,
                  usedChunks: answerResult.retrieval.usedChunks,
                  insufficientEvidence: answerResult.insufficientEvidence,
                  requestId,
                },
              },
            ],
            { session }
          );
          assistantMessage = created[0];
        }
      });
      return assistantMessage;
    } finally {
      await session.endSession();
    }
  }

  /**
   * Helper to persist a failed assistant message record under active lock ownership.
   * All mutations occur within a MongoDB transaction to ensure atomicity.
   */
  private async persistFailedAssistantMessage(params: {
    convObjectId: Types.ObjectId;
    userObjectId: Types.ObjectId;
    userSequence: number;
    error: unknown;
    rewriteResult?: { rewrittenQuery: string; rewriteApplied: boolean };
    requestId?: string;
    turnToken: string;
  }): Promise<void> {
    const {
      convObjectId,
      userObjectId,
      userSequence,
      error,
      rewriteResult,
      requestId,
      turnToken,
    } = params;

    const now = new Date();

    const session = await mongoose.startSession();
    try {
      await session.withTransaction(async () => {
        const existingFailedAsst = await Message.findOne({
          conversationId: convObjectId,
          userId: userObjectId,
          role: MessageRole.ASSISTANT,
          sequence: userSequence + 1,
        }).session(session);

        const errorMessage =
          error instanceof Error ? error.message : "Unknown generation error";

        if (existingFailedAsst) {
          const validLockConv = await Conversation.findOneAndUpdate(
            {
              _id: convObjectId,
              userId: userObjectId,
              "activeTurn.lockedBy": turnToken,
              "activeTurn.expiresAt": { $gt: now },
            },
            { $set: { lastMessageAt: now } },
            { session, returnDocument: "after" }
          );

          if (!validLockConv) {
            return;
          }

          existingFailedAsst.status = MessageStatus.FAILED;
          existingFailedAsst.content = "Failed to generate answer";
          existingFailedAsst.metadata = {
            error: errorMessage,
            rewrittenQuery: rewriteResult?.rewrittenQuery,
            rewriteApplied: rewriteResult?.rewriteApplied,
            requestId,
          };
          await existingFailedAsst.save({ session });
        } else {
          const failConv = await Conversation.findOneAndUpdate(
            {
              _id: convObjectId,
              userId: userObjectId,
              "activeTurn.lockedBy": turnToken,
              "activeTurn.expiresAt": { $gt: now },
            },
            { $inc: { messageCount: 1 } },
            { session, returnDocument: "after" }
          );

          if (!failConv) return;

          await Message.create(
            [
              {
                conversationId: convObjectId,
                userId: userObjectId,
                role: MessageRole.ASSISTANT,
                content: "Failed to generate answer",
                sequence: failConv?.messageCount ?? userSequence + 1,
                status: MessageStatus.FAILED,
                citations: [],
                attachments: [],
                metadata: {
                  error: errorMessage,
                  rewrittenQuery: rewriteResult?.rewrittenQuery,
                  rewriteApplied: rewriteResult?.rewriteApplied,
                  requestId,
                },
              },
            ],
            { session }
          );
        }
      });
    } catch (logErr) {
      console.error(
        "[ConversationRAGService] Failed to persist failed assistant message record:",
        logErr
      );
    } finally {
      await session.endSession();
    }
  }

  /**
   * Replays an already completed answer as SSE events without re-invoking the LLM.
   */
  private replayCompletedStream(
    userMsg: any,
    asstMsg: any,
    sseWriter: SSEWriter,
    requestId?: string
  ): void {
    sseWriter.writeStart({
      requestId,
      conversationId: userMsg.conversationId.toString(),
      userMessageId: userMsg._id.toString(),
      assistantMessageId: asstMsg._id.toString(),
    });

    sseWriter.writeMetadata({
      rewrittenQuery:
        (asstMsg.metadata?.rewrittenQuery as string) || userMsg.content,
      rewriteApplied: Boolean(asstMsg.metadata?.rewriteApplied),
      insufficientEvidence: Boolean(asstMsg.metadata?.insufficientEvidence),
      retrieval: {
        retrievedChunks:
          (asstMsg.metadata?.retrievedChunks as number) || 0,
        usedChunks: (asstMsg.metadata?.usedChunks as number) || 0,
      },
    });

    sseWriter.writeDelta(asstMsg.content);

    if (Array.isArray(asstMsg.citations)) {
      for (const c of asstMsg.citations) {
        sseWriter.writeCitation({
          sourceId: c.sourceId || "S1",
          documentId: c.documentId?.toString?.() || String(c.documentId),
          documentName: c.documentName || "Document",
          chunkId: c.chunkId?.toString?.() || String(c.chunkId),
          snippet: c.snippet || c.content || "",
          pageStart: c.pageStart,
          pageEnd: c.pageEnd,
          section: c.section,
          heading: c.heading,
        });
      }
    }

    sseWriter.writeCompleted({
      assistantMessageId: asstMsg._id.toString(),
      content: asstMsg.content,
      citations: Array.isArray(asstMsg.citations)
        ? asstMsg.citations.map((c: any) => ({
            sourceId: c.sourceId || "S1",
            documentId: c.documentId?.toString?.() || String(c.documentId),
            documentName: c.documentName || "Document",
            chunkId: c.chunkId?.toString?.() || String(c.chunkId),
            snippet: c.snippet || c.content || "",
            pageStart: c.pageStart,
            pageEnd: c.pageEnd,
            section: c.section,
            heading: c.heading,
          }))
        : [],
      insufficientEvidence: Boolean(asstMsg.metadata?.insufficientEvidence),
      model: asstMsg.model,
      tokenUsage: asstMsg.tokenUsage,
      processingTime: asstMsg.processingTime,
    });

    sseWriter.close();
  }

  /**
   * Classifies error into stable SSE error payload.
   */
  private classifySSEError(
    err: unknown
  ): { code: string; message: string; retryable: boolean } {
    if (err instanceof LLMRateLimitError) {
      return {
        code: "RATE_LIMIT_EXCEEDED",
        message: "LLM provider rate limit exceeded. Please try again shortly.",
        retryable: true,
      };
    }
    if (err instanceof LLMAbortError) {
      return {
        code: "CLIENT_DISCONNECTED",
        message: err.message,
        retryable: true,
      };
    }
    if (err instanceof LLMTimeoutError) {
      return {
        code: "TIMEOUT",
        message: "LLM generation request timed out or was cancelled.",
        retryable: true,
      };
    }
    if (err instanceof CitationValidationError) {
      return {
        code: "CITATION_VALIDATION_FAILED",
        message:
          "Generated answer failed citation validation against verified sources.",
        retryable: false,
      };
    }
    if (err instanceof LLMTransientError) {
      return {
        code: "SERVICE_UNAVAILABLE",
        message: "LLM provider service is temporarily unavailable. Please retry.",
        retryable: true,
      };
    }
    if (err instanceof LLMOutputValidationError) {
      return {
        code: "MODEL_OUTPUT_INVALID",
        message: "Model generated invalid or malformed output.",
        retryable: true,
      };
    }
    if (err instanceof AppError) {
      if (err.statusCode === 409) {
        return {
          code: "CONVERSATION_LOCKED",
          message: err.message,
          retryable: true,
        };
      }
      return {
        code: "APP_ERROR",
        message: err.message,
        retryable: err.statusCode >= 500,
      };
    }
    const isAbort =
      err instanceof Error &&
      (err.name === "AbortError" ||
        err.message.toLowerCase().includes("abort") ||
        err.message.toLowerCase().includes("cancelled"));
    if (isAbort) {
      return {
        code: "CLIENT_DISCONNECTED",
        message: "Request was cancelled or client disconnected.",
        retryable: true,
      };
    }
    return {
      code: "INTERNAL_ERROR",
      message: "An internal server error occurred while streaming the response.",
      retryable: false,
    };
  }

  /**
   * Real-time streaming conversation RAG pipeline via Server-Sent Events (SSE).
   */
  public async processMessageStream(
    userId: string,
    conversationId: string,
    input: PostConversationMessageInput,
    sseWriter: SSEWriter,
    _req?: Request
  ): Promise<void> {
    const userObjectId = new Types.ObjectId(userId);
    const convObjectId = new Types.ObjectId(conversationId);

    // Setup client disconnect and cancellation abort controller.
    // Client disconnect detection relies strictly on response/socket premature closure (res.on("close") while !res.writableEnded).
    // Incoming request close ('req.on("close")') is NOT used as it fires upon normal request body arrival.
    const abortController = new AbortController();
    const unregisterPrematureClose =
      typeof sseWriter.onPrematureClose === "function"
        ? sseWriter.onPrematureClose(() => {
            abortController.abort();
          })
        : () => {};

    if (input.signal) {
      if (input.signal.aborted) {
        abortController.abort();
      } else {
        input.signal.addEventListener("abort", () => {
          abortController.abort();
        });
      }
    }

    // 1. Validate conversation ownership and active status
    const conversation = await conversationService.validateConversationOwnership(
      userObjectId,
      conversationId
    );

    // 2. Resolve document scope (fail-fast validation)
    let effectiveDocumentIds: string[] | undefined;
    if (input.documentIds && input.documentIds.length > 0) {
      await conversationService.validateDocumentIds(userObjectId, input.documentIds);
      effectiveDocumentIds = input.documentIds;
    } else if (conversation.documentIds && conversation.documentIds.length > 0) {
      effectiveDocumentIds = conversation.documentIds.map((id) => id.toString());
    }

    // Preflight checks succeeded; initialize SSE headers and keep-alive heartbeat
    sseWriter.init();
    const sseHeartbeat = sseWriter.startHeartbeat();

    const requestId = input.requestId?.trim() || undefined;

    // 3. Fast pre-lock Idempotency Check: if request already completed, replay stream
    if (requestId) {
      const existingUserMsg = await Message.findOne({
        conversationId: convObjectId,
        userId: userObjectId,
        requestId,
      });

      if (existingUserMsg) {
        const existingAsstMsg = await Message.findOne({
          conversationId: convObjectId,
          userId: userObjectId,
          role: MessageRole.ASSISTANT,
          sequence: existingUserMsg.sequence + 1,
        });

        if (existingAsstMsg && existingAsstMsg.status === MessageStatus.COMPLETED) {
          await sseHeartbeat.stop();
          this.replayCompletedStream(
            existingUserMsg,
            existingAsstMsg,
            sseWriter,
            requestId
          );
          return;
        }
      }
    }

    // 4. Acquire durable conversation-level turn lock
    const turnToken = crypto.randomUUID();
    const acquired = await this.acquireTurnLock(convObjectId, userObjectId, turnToken);
    if (!acquired) {
      const err = new AppError(
        "Another message in this conversation is currently being processed. Please wait a moment and try again.",
        409
      );
      sseWriter.writeError({
        code: "CONVERSATION_LOCKED",
        message: err.message,
        retryable: true,
      });
      await sseHeartbeat.stop();
      sseWriter.close();
      return;
    }

    let isLockLost = false;
    const heartbeat = this.startLockRenewalHeartbeat(
      convObjectId,
      userObjectId,
      turnToken,
      () => {
        isLockLost = true;
        abortController.abort();
      }
    );

    let userMessage: any = null;
    let userSequence = 0;
    let rewriteResult: { rewrittenQuery: string; rewriteApplied: boolean } = {
      rewrittenQuery: input.content.trim(),
      rewriteApplied: false,
    };

    try {
      // 5. Post-lock Idempotency Check
      if (requestId) {
        const existingUserMsg = await Message.findOne({
          conversationId: convObjectId,
          userId: userObjectId,
          requestId,
        });

        if (existingUserMsg) {
          const existingAsstMsg = await Message.findOne({
            conversationId: convObjectId,
            userId: userObjectId,
            role: MessageRole.ASSISTANT,
            sequence: existingUserMsg.sequence + 1,
          });

          if (existingAsstMsg && existingAsstMsg.status === MessageStatus.COMPLETED) {
            this.replayCompletedStream(
              existingUserMsg,
              existingAsstMsg,
              sseWriter,
              requestId
            );
            return;
          }
        }
      }

      // 6. User Message Sequence Allocation & Persistence
      userMessage = requestId
        ? await Message.findOne({
            conversationId: convObjectId,
            userId: userObjectId,
            requestId,
          })
        : null;

      if (!userMessage) {
        const updatedConvForUser = await Conversation.findOneAndUpdate(
          { _id: convObjectId, userId: userObjectId },
          { $inc: { messageCount: 1 } },
          { returnDocument: "after" }
        );

        userSequence = updatedConvForUser?.messageCount ?? 1;

        try {
          userMessage = await Message.create({
            conversationId: convObjectId,
            userId: userObjectId,
            role: MessageRole.USER,
            content: input.content.trim(),
            sequence: userSequence,
            requestId,
            status: MessageStatus.COMPLETED,
            citations: [],
            attachments: [],
          });
        } catch (err: any) {
          if (err?.code === 11000 && requestId) {
            const duplicate = await Message.findOne({
              conversationId: convObjectId,
              userId: userObjectId,
              requestId,
            });
            if (duplicate) {
              userMessage = duplicate;
              userSequence = duplicate.sequence;
            } else {
              throw err;
            }
          } else {
            throw err;
          }
        }
      } else {
        userSequence = userMessage.sequence;
      }

      // 7. Emit 'start' event
      sseWriter.writeStart({
        requestId,
        conversationId,
        userMessageId: userMessage._id.toString(),
      });

      // 8. Retrieve bounded prior history & Query Rewriting
      const rawPriorHistory = await Message.find({
        conversationId: convObjectId,
        status: MessageStatus.COMPLETED,
        sequence: { $lt: userSequence },
      })
        .sort({ sequence: -1 })
        .limit(Math.max(env.REWRITE_MAX_TURNS ?? 6, 12))
        .select("role content sequence")
        .lean();

      const chronologicalHistory = rawPriorHistory.reverse().map((m) => ({
        role: (m.role === "assistant" ? "assistant" : "user") as "user" | "assistant",
        content: m.content,
        sequence: m.sequence,
      }));

      rewriteResult = await this.rewriterService.rewriteQuery({
        query: input.content.trim(),
        history: chronologicalHistory,
        signal: abortController.signal,
      });

      // 9. Prepare Grounded Context & Early Insufficient Evidence Gate
      const prep = await this.answerService.prepareGroundedContext(userObjectId, {
        query: rewriteResult.rewrittenQuery,
        documentIds: effectiveDocumentIds,
        topK: input.topK,
        minScore: input.minScore,
        profileId: input.profileId,
      });

      // 10. Emit 'metadata' event
      sseWriter.writeMetadata({
        rewrittenQuery: rewriteResult.rewrittenQuery,
        rewriteApplied: rewriteResult.rewriteApplied,
        insufficientEvidence: prep.isInsufficientEvidence,
        retrieval: prep.retrieval,
      });

      const startTime = Date.now();

      if (prep.isInsufficientEvidence) {
        // Emit provisional delta for insufficient evidence message
        sseWriter.writeDelta(INSUFFICIENT_EVIDENCE_DEFAULT_MESSAGE);

        const processingTime = Date.now() - startTime;

        if (
          isLockLost ||
          !(await this.verifyLockStillValid(convObjectId, userObjectId, turnToken))
        ) {
          throw new AppError(
            "Turn lock expired or was lost during processing; aborting stale persistence",
            409
          );
        }

        const assistantMessage = await this.persistCompletedAssistantMessage({
          convObjectId,
          userObjectId,
          userSequence,
          answerResult: prep.insufficientResult,
          rewriteResult,
          processingTime,
          requestId,
          turnToken,
        });

        sseWriter.writeCompleted({
          assistantMessageId: assistantMessage._id.toString(),
          content: prep.insufficientResult.answer,
          citations: [],
          insufficientEvidence: true,
          processingTime,
        });

        sseWriter.close();
        return;
      }

      // 11. Stream LLM Generation (with single non-streaming fallback if stream terminates malformed before any delta)
      let emittedDelta = false;
      let generationResult;
      try {
        generationResult = await this.answerService
          .getLLM()
          .generateAnswerStream({
            systemPrompt: GROUNDED_ANSWER_SYSTEM_PROMPT,
            userPrompt: prep.userPrompt,
            temperature: 0.0,
            signal: abortController.signal,
            onDelta: (delta: string) => {
              if (delta.length > 0) {
                emittedDelta = true;
              }
              if (!sseWriter.closed && !abortController.signal.aborted) {
                sseWriter.writeDelta(delta);
              }
            },
          });
      } catch (streamErr) {
        if (
          streamErr instanceof LLMOutputValidationError &&
          !emittedDelta &&
          !abortController.signal.aborted
        ) {
          generationResult = await this.answerService.getLLM().generateAnswer({
            systemPrompt: GROUNDED_ANSWER_SYSTEM_PROMPT,
            userPrompt: prep.userPrompt,
            temperature: 0.0,
            signal: abortController.signal,
          });
          const fallbackAnswer =
            typeof generationResult.parsedOutput?.answer === "string"
              ? generationResult.parsedOutput.answer
              : "";
          if (fallbackAnswer && !sseWriter.closed && !abortController.signal.aborted) {
            sseWriter.writeDelta(fallbackAnswer);
          }
        } else {
          throw streamErr;
        }
      }

      // 12. Validate citations strictly against assembled source registry
      const answerResult = this.answerService.validateAndFormatAnswer(
        generationResult,
        prep.assembled,
        prep.retrieval,
        rewriteResult.rewrittenQuery
      );

      // 13. Emit verified citations
      for (const citation of answerResult.citations) {
        if (!sseWriter.closed) {
          sseWriter.writeCitation(citation);
        }
      }

      const processingTime = Date.now() - startTime;

      // 14. Lock Fencing & Final Persistence
      if (
        isLockLost ||
        !(await this.verifyLockStillValid(convObjectId, userObjectId, turnToken))
      ) {
        throw new AppError(
          "Turn lock expired or was lost during processing; aborting stale persistence",
          409
        );
      }

      const assistantMessage = await this.persistCompletedAssistantMessage({
        convObjectId,
        userObjectId,
        userSequence,
        answerResult,
        rewriteResult,
        processingTime,
        requestId,
        turnToken,
      });

      // 15. Emit 'completed' event
      sseWriter.writeCompleted({
        assistantMessageId: assistantMessage._id.toString(),
        content: answerResult.answer,
        citations: answerResult.citations,
        insufficientEvidence: answerResult.insufficientEvidence,
        model: answerResult.model,
        tokenUsage: answerResult.tokenUsage,
        processingTime,
      });

      sseWriter.close();
    } catch (err: unknown) {
      if (userMessage && userSequence > 0) {
        await this.persistFailedAssistantMessage({
          convObjectId,
          userObjectId,
          userSequence,
          error: err,
          rewriteResult,
          requestId,
          turnToken,
        });
      }

      if (!sseWriter.closed) {
        const errorInfo = this.classifySSEError(err);
        sseWriter.writeError(errorInfo);
        sseWriter.close();
      }
    } finally {
      unregisterPrematureClose();
      await sseHeartbeat?.stop();
      await heartbeat.stop();
      await this.releaseTurnLock(convObjectId, turnToken);
    }
  }
}

export const conversationRAGService = new ConversationRAGService();
