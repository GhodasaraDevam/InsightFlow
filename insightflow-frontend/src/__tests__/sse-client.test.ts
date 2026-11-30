import { describe, it, expect, vi, beforeEach } from 'vitest';
import { streamConversationMessage, type SSEEventCallbacks } from '@/services/api/sse-client';
import * as apiClientModule from '@/services/api/api-client';

describe('SSE Streaming Client', () => {
  beforeEach(() => {
    apiClientModule.setAccessToken('test-token');
    vi.restoreAllMocks();
  });

  it('correctly parses event stream blocks split across chunks with CRLF and LF', async () => {
    const sseDataChunks = [
      'event: start\r\ndata: {"conversationId":"c1","userMessageId":"m1"}\r\n\r\n',
      'event: delta\ndata: {"delta":"Hello "}\n\n',
      'event: delta\ndata: {"delta":"world"}\n', // split across chunks
      '\nevent: citation\ndata: {"citation":{"sourceId":"S1","documentId":"d1","documentName":"doc.pdf","chunkId":"chk1","snippet":"Sample text"}}\n\n',
      'event: completed\ndata: {"assistantMessageId":"m2","content":"Hello world","citations":[],"insufficientEvidence":false}\n\n',
    ];

    let chunkIdx = 0;
    const customReadableStream = new ReadableStream({
      pull(controller) {
        if (chunkIdx < sseDataChunks.length) {
          controller.enqueue(new TextEncoder().encode(sseDataChunks[chunkIdx]));
          chunkIdx++;
        } else {
          controller.close();
        }
      },
    });

    vi.spyOn(globalThis, 'fetch').mockResolvedValue({
      ok: true,
      status: 200,
      body: customReadableStream,
    } as unknown as Response);

    const callbacks: SSEEventCallbacks = {
      onStart: vi.fn(),
      onDelta: vi.fn(),
      onCitation: vi.fn(),
      onCompleted: vi.fn(),
      onError: vi.fn(),
    };

    await streamConversationMessage('c1', 'Test prompt', callbacks);

    expect(callbacks.onStart).toHaveBeenCalledWith(
      expect.objectContaining({ conversationId: 'c1', userMessageId: 'm1' })
    );
    expect(callbacks.onDelta).toHaveBeenCalledWith('Hello ');
    expect(callbacks.onDelta).toHaveBeenCalledWith('world');
    expect(callbacks.onCitation).toHaveBeenCalledWith(
      expect.objectContaining({ sourceId: 'S1', documentName: 'doc.pdf' })
    );
    expect(callbacks.onCompleted).toHaveBeenCalledWith(
      expect.objectContaining({ assistantMessageId: 'm2', content: 'Hello world' })
    );
  });

  it('handles server HTTP error responses', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue({
      ok: false,
      status: 409,
      json: async () => ({ message: 'Active turn in progress' }),
    } as unknown as Response);

    const callbacks: SSEEventCallbacks = {
      onError: vi.fn(),
    };

    await expect(
      streamConversationMessage('c1', 'Test prompt', callbacks)
    ).rejects.toThrow('Active turn in progress');
  });

  it('refreshes token once on 401 and retries stream successfully', async () => {
    const refreshSpy = vi
      .spyOn(apiClientModule, 'refreshTokens')
      .mockImplementation(async () => {
        apiClientModule.setAccessToken('refreshed-token');
        return { data: { data: { accessToken: 'refreshed-token' } } } as any;
      });

    const sseStream = new ReadableStream({
      start(controller) {
        controller.enqueue(
          new TextEncoder().encode(
            'event: completed\ndata: {"assistantMessageId":"m2","content":"Done","citations":[],"insufficientEvidence":false}\n\n'
          )
        );
        controller.close();
      },
    });

    const fetchSpy = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce({
        ok: false,
        status: 401,
        json: async () => ({ message: 'Unauthorized' }),
      } as unknown as Response)
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        body: sseStream,
      } as unknown as Response);

    const onCompleted = vi.fn();
    await streamConversationMessage('c1', 'Retry test', { onCompleted });

    expect(refreshSpy).toHaveBeenCalledTimes(1);
    expect(fetchSpy).toHaveBeenCalledTimes(2);
    expect((fetchSpy.mock.calls[1][1]?.headers as Record<string, string>).Authorization).toBe(
      'Bearer refreshed-token'
    );
    expect(onCompleted).toHaveBeenCalledWith(
      expect.objectContaining({ assistantMessageId: 'm2', content: 'Done' })
    );
  });

  it('throws an error if stream closes prematurely without completed or error event', async () => {
    const partialStream = new ReadableStream({
      start(controller) {
        controller.enqueue(
          new TextEncoder().encode('event: delta\ndata: {"delta":"Partial "}\n\n')
        );
        controller.close();
      },
    });

    vi.spyOn(globalThis, 'fetch').mockResolvedValue({
      ok: true,
      status: 200,
      body: partialStream,
    } as unknown as Response);

    const onDelta = vi.fn();
    await expect(
      streamConversationMessage('c1', 'Test prompt', { onDelta })
    ).rejects.toThrow('Connection closed before response completed');
    expect(onDelta).toHaveBeenCalledWith('Partial ');
  });
});
