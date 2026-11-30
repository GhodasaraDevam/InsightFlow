import { describe, it, expect } from 'vitest';
import {
  formatFileSize,
  formatDate,
  formatRelativeTime,
  getDocumentStatusColor,
  getDocumentStatusLabel,
  extractApiError,
  cn,
} from '@/lib/utils';

describe('Utility Functions', () => {
  it('formats file sizes accurately', () => {
    expect(formatFileSize(0)).toBe('0 B');
    expect(formatFileSize(1024)).toBe('1 KB');
    expect(formatFileSize(1024 * 1024 * 2.5)).toBe('2.5 MB');
  });

  it('formats dates properly', () => {
    const formatted = formatDate('2026-11-28T10:00:00.000Z');
    expect(formatted).toContain('2026');
  });

  it('provides friendly labels for document statuses', () => {
    expect(getDocumentStatusLabel('uploaded')).toBe('Uploaded');
    expect(getDocumentStatusLabel('queued')).toBe('Queued');
    expect(getDocumentStatusLabel('processing')).toBe('Processing');
    expect(getDocumentStatusLabel('extracting')).toBe('Extracting');
    expect(getDocumentStatusLabel('chunking')).toBe('Chunking');
    expect(getDocumentStatusLabel('embedding')).toBe('Embedding');
    expect(getDocumentStatusLabel('completed')).toBe('Ready');
    expect(getDocumentStatusLabel('failed')).toBe('Failed');
  });

  it('provides appropriate color classes for statuses', () => {
    expect(getDocumentStatusColor('completed')).toContain('green');
    expect(getDocumentStatusColor('processing')).toContain('blue');
    expect(getDocumentStatusColor('failed')).toContain('red');
    expect(getDocumentStatusColor('queued')).toContain('amber');
  });

  it('extracts API errors correctly', () => {
    const axiosErrorWithFields = {
      response: {
        data: {
          message: 'Validation failed',
          errors: [{ field: 'email', message: 'Email must be valid' }],
        },
      },
    };
    expect(extractApiError(axiosErrorWithFields)).toBe('Email must be valid');

    const axiosErrorWithMessage = {
      response: {
        data: {
          message: 'Invalid credentials',
        },
      },
    };
    expect(extractApiError(axiosErrorWithMessage)).toBe('Invalid credentials');

    const genericError = new Error('Network failure');
    expect(extractApiError(genericError)).toBe('Network failure');

    const networkDownError = { code: 'ERR_NETWORK', message: 'Network Error' };
    expect(extractApiError(networkDownError)).toContain('Unable to reach the server');
  });

  it('combines css classes correctly with cn', () => {
    expect(cn('base-class', false && 'conditional', 'final')).toBe('base-class final');
  });
});
