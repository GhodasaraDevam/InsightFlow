import { Loader2, CheckCircle2, Clock, AlertCircle } from 'lucide-react';
import { cn, getDocumentStatusColor, getDocumentStatusLabel } from '@/lib/utils';
import type { DocumentStatus } from '@/types';

export interface StatusBadgeProps {
  status: DocumentStatus | string;
  showSpinner?: boolean;
  className?: string;
}

const PROCESSING_STATUSES = ['processing', 'extracting', 'chunking', 'embedding'];
const QUEUED_STATUSES = ['queued', 'uploaded'];

export function StatusBadge({ status, showSpinner = true, className }: StatusBadgeProps) {
  const isProcessing = PROCESSING_STATUSES.includes(status);
  const isQueued = QUEUED_STATUSES.includes(status);
  const isCompleted = status === 'completed';
  const isFailed = status === 'failed';

  return (
    <span
      className={cn(
        'inline-flex items-center gap-1.5 rounded-full border px-2.5 py-0.5 text-xs font-medium',
        getDocumentStatusColor(status),
        className
      )}
    >
      {isProcessing && showSpinner && <Loader2 className="h-3 w-3 animate-spin shrink-0" />}
      {isQueued && <Clock className="h-3 w-3 shrink-0" />}
      {isCompleted && <CheckCircle2 className="h-3 w-3 shrink-0" />}
      {isFailed && <AlertCircle className="h-3 w-3 shrink-0" />}
      <span>{getDocumentStatusLabel(status)}</span>
    </span>
  );
}
