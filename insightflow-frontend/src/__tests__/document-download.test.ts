import { describe, it, expect, vi, beforeEach } from 'vitest';
import { documentApi } from '@/services/api/document-api';
import { apiClient } from '@/services/api/api-client';

describe('Document Download API Contract', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  it('parses JSON signed downloadUrl payload when backend returns application/json blob', async () => {
    const payload = {
      success: true,
      message: 'Temporary download URL generated successfully',
      data: {
        downloadUrl: 'https://api.cloudinary.com/v1_1/demo/raw/download?signature=abc',
        expiresAt: '2026-11-30T12:05:00.000Z',
        expiresInSeconds: 300,
      },
    };
    const jsonBlob = new Blob([JSON.stringify(payload)], { type: 'application/json' });

    const getSpy = vi.spyOn(apiClient, 'get').mockResolvedValueOnce({
      data: jsonBlob,
      status: 200,
      statusText: 'OK',
      headers: { 'content-type': 'application/json; charset=utf-8' },
      config: {} as never,
    });

    const result = await documentApi.download('doc-123');

    expect(getSpy).toHaveBeenCalledWith('/documents/doc-123/download', {
      responseType: 'blob',
    });
    expect(result.data).not.toBeInstanceOf(Blob);
    expect(result.data).toEqual(payload);
  });

  it('preserves binary Blob payload when backend streams a file directly', async () => {
    const pdfBlob = new Blob(['%PDF-1.4 mock content'], { type: 'application/pdf' });

    vi.spyOn(apiClient, 'get').mockResolvedValueOnce({
      data: pdfBlob,
      status: 200,
      statusText: 'OK',
      headers: { 'content-type': 'application/pdf' },
      config: {} as never,
    });

    const result = await documentApi.download('doc-456');

    expect(result.data).toBeInstanceOf(Blob);
    expect((result.data as Blob).type).toBe('application/pdf');
  });
});
