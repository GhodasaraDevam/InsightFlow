import { useState } from 'react';
import { useParams, useNavigate, Link } from 'react-router-dom';
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import {
  ArrowLeft,
  FileText,
  Download,
  Trash2,
  AlertTriangle,
  Loader2,
} from 'lucide-react';
import { documentApi } from '@/services/api';
import {
  formatFileSize,
  formatDate,
  getDocumentStatusLabel,
  extractApiError,
} from '@/lib/utils';
import {
  Button,
  Card,
  CardHeader,
  CardTitle,
  CardContent,
  Skeleton,
  EmptyState,
  StatusBadge,
  ConfirmDialog,
  TruncatedText,
} from '@/components/ui';
import type { Document } from '@/types';
import toast from 'react-hot-toast';

export default function DocumentDetailPage() {
  const { id } = useParams<{ id: string }>();
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const [deleteConfirmOpen, setDeleteConfirmOpen] = useState(false);

  const { data, isLoading, isError, error } = useQuery({
    queryKey: ['documents', id],
    queryFn: async () => {
      if (!id) throw new Error('Missing ID');
      const res = await documentApi.getById(id);
      return res.data.data.document;
    },
    enabled: !!id,
    refetchInterval: (query) => {
      const doc = query.state.data as Document | undefined;
      if (!doc) return false;
      const isProcessing = ['uploaded', 'queued', 'processing', 'extracting', 'chunking', 'embedding'].includes(
        doc.processingStatus
      );
      return isProcessing ? 3000 : false;
    },
  });

  const deleteMutation = useMutation({
    mutationFn: async () => {
      if (!id) return;
      await documentApi.delete(id);
    },
    onSuccess: () => {
      toast.success('Document deleted');
      queryClient.invalidateQueries({ queryKey: ['documents'] });
      navigate('/documents');
    },
    onError: (err) => {
      toast.error(extractApiError(err));
    },
  });

  const handleDownload = async () => {
    if (!id || !data) return;
    try {
      const res = await documentApi.download(id);
      if (!(res.data instanceof Blob) && res.data?.data?.downloadUrl) {
        window.open(res.data.data.downloadUrl, '_blank', 'noopener,noreferrer');
        return;
      }
      const blob = res.data instanceof Blob ? res.data : new Blob([JSON.stringify(res.data)]);
      const url = window.URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = data.displayName || data.originalName;
      document.body.appendChild(a);
      a.click();
      window.URL.revokeObjectURL(url);
      document.body.removeChild(a);
    } catch (err) {
      toast.error(extractApiError(err));
    }
  };

  if (isLoading) {
    return (
      <div className="mx-auto max-w-4xl space-y-6">
        <Skeleton className="h-5 w-36" />
        <Card className="p-6 space-y-4">
          <div className="flex items-center gap-4">
            <Skeleton className="h-12 w-12 rounded-[var(--radius-lg)]" />
            <div className="space-y-2 flex-1">
              <Skeleton className="h-6 w-64" />
              <Skeleton className="h-3 w-40" />
            </div>
          </div>
        </Card>
        <div className="grid grid-cols-1 gap-6 sm:grid-cols-2">
          <Card className="p-6 space-y-3">
            <Skeleton className="h-5 w-32" />
            <Skeleton className="h-4 w-full" />
            <Skeleton className="h-4 w-full" />
            <Skeleton className="h-4 w-full" />
          </Card>
          <Card className="p-6 space-y-3">
            <Skeleton className="h-5 w-32" />
            <Skeleton className="h-4 w-full" />
            <Skeleton className="h-4 w-full" />
            <Skeleton className="h-4 w-full" />
          </Card>
        </div>
      </div>
    );
  }

  if (isError || !data) {
    return (
      <div className="mx-auto max-w-4xl">
        <Card>
          <EmptyState
            icon={<AlertTriangle className="h-6 w-6 text-[hsl(var(--destructive))]" />}
            title="Document not found"
            description={error ? extractApiError(error) : 'The document does not exist or has been deleted.'}
            action={
              <Link to="/documents">
                <Button variant="primary" size="sm">
                  <ArrowLeft className="h-4 w-4" /> Back to Documents
                </Button>
              </Link>
            }
          />
        </Card>
      </div>
    );
  }

  const isProcessing = ['uploaded', 'queued', 'processing', 'extracting', 'chunking', 'embedding'].includes(
    data.processingStatus
  );

  return (
    <div className="mx-auto max-w-4xl space-y-6">
      {/* Top Breadcrumb and Actions */}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <Link
          to="/documents"
          className="inline-flex items-center gap-1.5 text-sm font-medium text-[hsl(var(--muted-foreground))] hover:text-[hsl(var(--foreground))] transition-colors focus-ring rounded-[var(--radius-sm)] px-1 py-0.5"
        >
          <ArrowLeft className="h-4 w-4" />
          Back to Documents
        </Link>

        <div className="flex items-center gap-2">
          <Button variant="outline" size="sm" onClick={handleDownload}>
            <Download className="h-4 w-4" />
            Download
          </Button>
          <Button
            variant="destructive"
            size="sm"
            onClick={() => setDeleteConfirmOpen(true)}
            disabled={deleteMutation.isPending}
          >
            <Trash2 className="h-4 w-4" />
            Delete
          </Button>
        </div>
      </div>

      {/* Main Header Card */}
      <Card className="p-6">
        <div className="flex items-start gap-4">
          <div className="flex h-12 w-12 shrink-0 items-center justify-center rounded-[var(--radius-lg)] bg-[hsl(var(--primary))]/10 text-[hsl(var(--primary))]">
            <FileText className="h-6 w-6" />
          </div>
          <div className="min-w-0 flex-1">
            <div className="flex flex-wrap items-center gap-2.5">
              <h2 className="text-lg sm:text-xl font-bold text-[hsl(var(--foreground))] break-words">
                {data.displayName || data.originalName}
              </h2>
              <StatusBadge status={data.processingStatus} />
            </div>
            <p className="mt-1 text-xs font-mono text-[hsl(var(--muted-foreground))]">
              ID: {data.id}
            </p>
          </div>
        </div>

        {/* Processing Banner */}
        {isProcessing && (
          <div
            role="status"
            aria-live="polite"
            className="mt-5 flex items-center gap-3 rounded-[var(--radius)] border border-blue-500/20 bg-blue-500/10 p-4 text-sm text-blue-700 dark:text-blue-300"
          >
            <Loader2 className="h-4 w-4 animate-spin shrink-0" />
            <div>
              <p className="font-semibold">Document processing in progress</p>
              <p className="mt-0.5 text-xs opacity-90">
                Current stage: {getDocumentStatusLabel(data.processingStatus)}. This page refreshes automatically.
              </p>
            </div>
          </div>
        )}

        {/* Failure Banner */}
        {data.processingStatus === 'failed' && (
          <div
            role="alert"
            className="mt-5 flex items-start gap-3 rounded-[var(--radius)] border border-red-500/20 bg-red-500/10 p-4 text-sm text-red-700 dark:text-red-300"
          >
            <AlertTriangle className="h-4 w-4 shrink-0 mt-0.5" />
            <div>
              <p className="font-semibold">Processing Failed</p>
              <p className="mt-0.5 text-xs opacity-90">
                {data.processingError || 'An error occurred during extraction or embedding.'}
              </p>
            </div>
          </div>
        )}
      </Card>

      {/* Details Grid */}
      <div className="grid grid-cols-1 gap-6 sm:grid-cols-2">
        <Card>
          <CardHeader className="border-b border-[hsl(var(--border))] pb-3">
            <CardTitle className="text-sm">File Details</CardTitle>
          </CardHeader>
          <CardContent className="pt-4 space-y-3 text-sm">
            <div className="flex items-center justify-between gap-4">
              <span className="text-[hsl(var(--muted-foreground))] shrink-0">Original Name</span>
              <TruncatedText
                text={data.originalName}
                className="font-medium text-[hsl(var(--foreground))] max-w-[200px]"
              />
            </div>
            <div className="flex items-center justify-between gap-4">
              <span className="text-[hsl(var(--muted-foreground))]">File Size</span>
              <span className="font-medium text-[hsl(var(--foreground))]">
                {formatFileSize(data.fileSize)}
              </span>
            </div>
            <div className="flex items-center justify-between gap-4">
              <span className="text-[hsl(var(--muted-foreground))] shrink-0">MIME Type</span>
              <TruncatedText
                text={data.mimeType}
                className="font-medium text-[hsl(var(--foreground))] max-w-[200px]"
              />
            </div>
            <div className="flex items-center justify-between gap-4">
              <span className="text-[hsl(var(--muted-foreground))]">Storage Provider</span>
              <span className="font-medium text-[hsl(var(--foreground))] capitalize">
                {data.storageProvider}
              </span>
            </div>
          </CardContent>
        </Card>

        <Card>
          <CardHeader className="border-b border-[hsl(var(--border))] pb-3">
            <CardTitle className="text-sm">Extraction & Metrics</CardTitle>
          </CardHeader>
          <CardContent className="pt-4 space-y-3 text-sm">
            <div className="flex items-center justify-between gap-4">
              <span className="text-[hsl(var(--muted-foreground))]">Pages</span>
              <span className="font-medium text-[hsl(var(--foreground))]">
                {data.pageCount !== undefined && data.pageCount !== null ? data.pageCount : 'N/A'}
              </span>
            </div>
            <div className="flex items-center justify-between gap-4">
              <span className="text-[hsl(var(--muted-foreground))]">Word Count</span>
              <span className="font-medium text-[hsl(var(--foreground))]">
                {data.wordCount !== undefined ? data.wordCount.toLocaleString() : '—'}
              </span>
            </div>
            <div className="flex items-center justify-between gap-4">
              <span className="text-[hsl(var(--muted-foreground))]">Character Count</span>
              <span className="font-medium text-[hsl(var(--foreground))]">
                {data.characterCount !== undefined ? data.characterCount.toLocaleString() : '—'}
              </span>
            </div>
            <div className="flex items-center justify-between gap-4">
              <span className="text-[hsl(var(--muted-foreground))]">Uploaded</span>
              <span className="font-medium text-[hsl(var(--foreground))]">
                {formatDate(data.createdAt)}
              </span>
            </div>
          </CardContent>
        </Card>
      </div>

      <ConfirmDialog
        open={deleteConfirmOpen}
        onClose={() => setDeleteConfirmOpen(false)}
        onConfirm={() => deleteMutation.mutate()}
        title="Delete document?"
        message={`Are you sure you want to delete "${data.displayName || data.originalName}"? This action cannot be undone.`}
        confirmLabel="Delete"
        variant="destructive"
        isLoading={deleteMutation.isPending}
      />
    </div>
  );
}
