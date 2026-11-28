import type { Response } from "express";
import type {
  SSEEventType,
  SSEStartPayload,
  SSEMetadataPayload,
  SSEDeltaPayload,
  SSECitationPayload,
  SSECompletedPayload,
  SSEErrorPayload,
  SSEHeartbeatPayload,
} from "./sse.types.js";
import type { ValidatedCitation } from "../rag.types.js";

export interface SSEWriterOptions {
  heartbeatIntervalMs?: number;
}

export class SSEWriter {
  private eventId = 1;
  private isClosed = false;
  private isPrematurelyClosed = false;
  private heartbeatTimer: NodeJS.Timeout | null = null;
  private readonly heartbeatIntervalMs: number;
  private readonly cleanupListeners: Array<() => void> = [];
  private readonly prematureCloseHandlers: Array<() => void> = [];

  constructor(
    private readonly res: Response,
    options: SSEWriterOptions = {}
  ) {
    this.heartbeatIntervalMs = options.heartbeatIntervalMs ?? 15000;

    const onClose = () => {
      // In Node.js / Express, res emits 'close'.
      // If res.writableEnded is false, the response did NOT finish normally via res.end();
      // the client abruptly disconnected or the socket terminated prematurely!
      if (!this.res.writableEnded) {
        this.isPrematurelyClosed = true;
        this.handleClose();
        for (const handler of this.prematureCloseHandlers) {
          try {
            handler();
          } catch {
            // Error swallowed to preserve event loop isolation
          }
        }
      } else {
        this.handleClose();
      }
    };

    const onFinish = () => {
      this.handleClose();
    };

    this.res.on("close", onClose);
    this.res.on("finish", onFinish);

    this.cleanupListeners.push(() => {
      this.res.removeListener("close", onClose);
      this.res.removeListener("finish", onFinish);
    });
  }

  private handleClose(): void {
    this.isClosed = true;
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
  }

  /**
   * Registers a callback triggered strictly on premature client disconnect.
   * Normal completion (res.end) will NOT trigger this handler.
   */
  public onPrematureClose(handler: () => void): () => void {
    if (
      this.isPrematurelyClosed ||
      (!this.res.writableEnded && (this.res.destroyed || this.isClosed))
    ) {
      handler();
      return () => {};
    }

    this.prematureCloseHandlers.push(handler);
    return () => {
      const idx = this.prematureCloseHandlers.indexOf(handler);
      if (idx !== -1) {
        this.prematureCloseHandlers.splice(idx, 1);
      }
    };
  }

  /**
   * Initializes the HTTP response for Server-Sent Events.
   * Sets strict caching, no-transform, connection, and buffering bypass headers.
   */
  public init(): void {
    if (this.res.headersSent) {
      return;
    }

    this.res.status(200);
    this.res.setHeader("Content-Type", "text/event-stream; charset=utf-8");
    this.res.setHeader("Cache-Control", "no-cache, no-transform");
    this.res.setHeader("Connection", "keep-alive");
    this.res.setHeader("X-Accel-Buffering", "no");

    if (typeof this.res.flushHeaders === "function") {
      this.res.flushHeaders();
    }
  }

  /**
   * Starts periodic keep-alive heartbeat events.
   */
  public startHeartbeat(): { stop: () => Promise<void> } {
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
    }

    this.heartbeatTimer = setInterval(() => {
      if (this.isClosed || this.res.writableEnded || this.res.destroyed) {
        if (this.heartbeatTimer) {
          clearInterval(this.heartbeatTimer);
          this.heartbeatTimer = null;
        }
        return;
      }
      this.writeHeartbeat();
    }, this.heartbeatIntervalMs);

    if (typeof this.heartbeatTimer.unref === "function") {
      this.heartbeatTimer.unref();
    }

    return {
      stop: async () => {
        if (this.heartbeatTimer) {
          clearInterval(this.heartbeatTimer);
          this.heartbeatTimer = null;
        }
      },
    };
  }

  /**
   * Formats and writes a single SSE event following the W3C EventSource standard.
   */
  public writeEvent(event: SSEEventType, data: unknown): boolean {
    if (this.isClosed || this.res.writableEnded || this.res.destroyed) {
      return false;
    }

    try {
      const currentId = this.eventId++;
      const serializedData = JSON.stringify(data);
      const payload = `id: ${currentId}\nevent: ${event}\ndata: ${serializedData}\n\n`;

      this.res.write(payload);

      if (typeof (this.res as any).flush === "function") {
        (this.res as any).flush();
      }

      return true;
    } catch {
      this.isClosed = true;
      return false;
    }
  }

  public writeStart(payload: SSEStartPayload): boolean {
    return this.writeEvent("start", payload);
  }

  public writeMetadata(payload: SSEMetadataPayload): boolean {
    return this.writeEvent("metadata", payload);
  }

  public writeDelta(delta: string): boolean {
    const payload: SSEDeltaPayload = { delta };
    return this.writeEvent("delta", payload);
  }

  public writeCitation(citation: ValidatedCitation): boolean {
    const payload: SSECitationPayload = { citation };
    return this.writeEvent("citation", payload);
  }

  public writeCompleted(payload: SSECompletedPayload): boolean {
    return this.writeEvent("completed", payload);
  }

  public writeError(payload: SSEErrorPayload): boolean {
    return this.writeEvent("error", payload);
  }

  public writeHeartbeat(): boolean {
    const payload: SSEHeartbeatPayload = { timestamp: Date.now() };
    return this.writeEvent("heartbeat", payload);
  }

  /**
   * Gracefully ends the SSE stream and stops any active heartbeat.
   * Ensures res.writableEnded is true before socket teardown so it is not treated as a disconnect.
   */
  public close(): void {
    if (!this.res.writableEnded) {
      try {
        this.res.end();
      } catch {
        // Socket closed
      }
    }
    this.handleClose();

    for (const remove of this.cleanupListeners) {
      remove();
    }
    this.cleanupListeners.length = 0;
    this.prematureCloseHandlers.length = 0;
  }

  public get closed(): boolean {
    return this.isClosed || this.res.writableEnded || this.res.destroyed;
  }

  public get prematurelyClosed(): boolean {
    return this.isPrematurelyClosed;
  }
}
