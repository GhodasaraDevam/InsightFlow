import { clsx, type ClassValue } from 'clsx';

export function cn(...inputs: ClassValue[]): string {
  return clsx(inputs);
}

export function formatFileSize(bytes: number): string {
  if (bytes === 0) return '0 B';
  const k = 1024;
  const sizes = ['B', 'KB', 'MB', 'GB'];
  const i = Math.floor(Math.log(bytes) / Math.log(k));
  return `${parseFloat((bytes / Math.pow(k, i)).toFixed(1))} ${sizes[i]}`;
}

export function formatDate(dateStr: string): string {
  const d = new Date(dateStr);
  return d.toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' });
}

export function formatRelativeTime(dateStr: string): string {
  const now = Date.now();
  const then = new Date(dateStr).getTime();
  const diff = now - then;

  const minutes = Math.floor(diff / 60000);
  if (minutes < 1) return 'just now';
  if (minutes < 60) return `${minutes}m ago`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h ago`;
  const days = Math.floor(hours / 24);
  if (days < 30) return `${days}d ago`;
  return formatDate(dateStr);
}

export function getDocumentStatusColor(status: string): string {
  switch (status) {
    case 'completed':
      return 'text-green-600 bg-green-50 border-green-200 dark:text-green-400 dark:bg-green-950 dark:border-green-800';
    case 'processing':
    case 'extracting':
    case 'chunking':
    case 'embedding':
      return 'text-blue-600 bg-blue-50 border-blue-200 dark:text-blue-400 dark:bg-blue-950 dark:border-blue-800';
    case 'queued':
    case 'uploaded':
      return 'text-amber-600 bg-amber-50 border-amber-200 dark:text-amber-400 dark:bg-amber-950 dark:border-amber-800';
    case 'failed':
      return 'text-red-600 bg-red-50 border-red-200 dark:text-red-400 dark:bg-red-950 dark:border-red-800';
    default:
      return 'text-gray-600 bg-gray-50 border-gray-200 dark:text-gray-400 dark:bg-gray-900 dark:border-gray-700';
  }
}

export function getDocumentStatusLabel(status: string): string {
  switch (status) {
    case 'uploaded': return 'Uploaded';
    case 'queued': return 'Queued';
    case 'processing': return 'Processing';
    case 'extracting': return 'Extracting';
    case 'chunking': return 'Chunking';
    case 'embedding': return 'Embedding';
    case 'completed': return 'Ready';
    case 'failed': return 'Failed';
    default: return status;
  }
}

export function getFileIcon(mimeType: string): string {
  if (mimeType.includes('pdf')) return 'file-text';
  if (mimeType.includes('word') || mimeType.includes('docx')) return 'file-type';
  return 'file';
}

export function extractApiError(error: unknown): string {
  if (typeof error === 'object' && error !== null) {
    const axiosErr = error as {
      code?: string;
      response?: {
        data?: {
          message?: string;
          errors?: Array<{ message: string }>;
        };
      };
      message?: string;
    };

    if (axiosErr.code === 'ERR_NETWORK' || (!axiosErr.response && axiosErr.message === 'Network Error')) {
      return 'Unable to reach the server. Please verify the backend is running and try again.';
    }

    if (axiosErr.response?.data?.errors?.length) {
      return axiosErr.response.data.errors.map((e) => e.message).join('. ');
    }
    if (axiosErr.response?.data?.message) {
      return axiosErr.response.data.message;
    }
    if (axiosErr.message) {
      return axiosErr.message;
    }
  }
  return 'An unexpected error occurred';
}

export const ACCEPTED_FILE_TYPES = {
  'application/pdf': ['.pdf'],
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document': ['.docx'],
};

export const MAX_FILE_SIZE = 20 * 1024 * 1024; // 20 MB
