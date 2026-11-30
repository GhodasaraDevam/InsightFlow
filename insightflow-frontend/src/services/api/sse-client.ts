import { getAccessToken, getApiBaseUrl, refreshTokens } from './api-client';
import type {
  SSEStartPayload,
  SSEMetadataPayload,
  SSECompletedPayload,
  SSEErrorPayload,
  SSEHeartbeatPayload,
  Citation,
} from '@/types';

export interface SSEEventCallbacks {
  onStart?: (data: SSEStartPayload) => void;
  onMetadata?: (data: SSEMetadataPayload) => void;
  onDelta?: (delta: string) => void;
  onCitation?: (citation: Citation) => void;
  onCompleted?: (data: SSECompletedPayload) => void;
  onError?: (err: SSEErrorPayload) => void;
  onHeartbeat?: (data: SSEHeartbeatPayload) => void;
}

export async function streamConversationMessage(
  conversationId: string,
  content: string,
  callbacks: SSEEventCallbacks,
  documentIds?: string[],
  abortSignal?: AbortSignal,
): Promise<void> {
  const token = getAccessToken();
  const baseUrl = getApiBaseUrl();

  const body: Record<string, unknown> = { content };
  if (documentIds && documentIds.length > 0) {
    body.documentIds = documentIds;
  }
  body.requestId = `req-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;

  const executeFetch = (authToken: string | null) =>
    fetch(
      `${baseUrl}/conversations/${conversationId}/messages/stream`,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...(authToken ? { Authorization: `Bearer ${authToken}` } : {}),
          Accept: 'text/event-stream',
          'Cache-Control': 'no-cache',
          'X-Requested-With': 'XMLHttpRequest',
        },
        credentials: 'include',
        body: JSON.stringify(body),
        signal: abortSignal,
      },
    );

  let response = await executeFetch(token);

  if (response.status === 401) {
    try {
      await refreshTokens();
      response = await executeFetch(getAccessToken());
    } catch {
      throw new Error('Session expired. Please log in again.');
    }
  }

  if (!response.ok) {
    const errorJson = await response.json().catch(() => ({}));
    const msg = (errorJson as { message?: string }).message || `Streaming failed (HTTP ${response.status})`;
    throw new Error(msg);
  }

  const reader = response.body?.getReader();
  if (!reader) throw new Error('No readable stream body available');

  const decoder = new TextDecoder('utf-8');
  let buffer = '';
  let receivedTerminalEvent = false;

  const dispatchEventBlock = (block: string) => {
    if (!block.trim()) return;

    const lines = block.split(/\r?\n/);
    let eventName = 'message';
    const dataLines: string[] = [];

    for (const line of lines) {
      if (!line || line.startsWith(':')) continue;

      if (line.startsWith('event:')) {
        eventName = line.slice(6).trim();
      } else if (line.startsWith('data:')) {
        const dataPart = line.startsWith('data: ') ? line.slice(6) : line.slice(5);
        dataLines.push(dataPart);
      }
    }

    if (dataLines.length === 0) return;

    const rawData = dataLines.join('\n');
    let parsed: unknown;
    try {
      parsed = JSON.parse(rawData);
    } catch {
      parsed = rawData;
    }

    switch (eventName) {
      case 'start':
        callbacks.onStart?.(parsed as SSEStartPayload);
        break;
      case 'metadata':
        callbacks.onMetadata?.(parsed as SSEMetadataPayload);
        break;
      case 'delta':
        callbacks.onDelta?.((parsed as { delta: string }).delta ?? '');
        break;
      case 'citation':
        callbacks.onCitation?.((parsed as { citation: Citation }).citation);
        break;
      case 'completed':
        receivedTerminalEvent = true;
        callbacks.onCompleted?.(parsed as SSECompletedPayload);
        break;
      case 'heartbeat':
        callbacks.onHeartbeat?.(parsed as SSEHeartbeatPayload);
        break;
      case 'error':
        receivedTerminalEvent = true;
        callbacks.onError?.(parsed as SSEErrorPayload);
        break;
      default:
        break;
    }
  };

  try {
    while (true) {
      if (abortSignal?.aborted) {
        await reader.cancel();
        break;
      }

      const { done, value } = await reader.read();

      if (done) {
        buffer += decoder.decode();
        break;
      }

      buffer += decoder.decode(value, { stream: true });

      let boundaryIndex: number;
      while ((boundaryIndex = buffer.search(/\r?\n\r?\n/)) !== -1) {
        const block = buffer.slice(0, boundaryIndex);
        const match = buffer.slice(boundaryIndex).match(/^(\r?\n\r?\n)/);
        const matchLen = match ? match[0].length : 2;
        buffer = buffer.slice(boundaryIndex + matchLen);
        dispatchEventBlock(block);
      }
    }

    if (buffer.trim()) {
      dispatchEventBlock(buffer);
      buffer = '';
    }

    if (!receivedTerminalEvent && !abortSignal?.aborted) {
      throw new Error('Connection closed before response completed. Checking saved messages...');
    }
  } catch (err: unknown) {
    if (abortSignal?.aborted || (err instanceof Error && err.name === 'AbortError')) {
      return;
    }
    throw err;
  } finally {
    reader.releaseLock();
  }
}
