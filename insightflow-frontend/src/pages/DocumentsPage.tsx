import React, { useState, useRef } from 'react';
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import { Link } from 'react-router-dom';
import {
  Upload,
  FileText,
  Trash2,
  Download,
  AlertCircle,
  Filter,
  ArrowUpDown,
  ArrowUp,
  ArrowDown,
  FileUp,
  Eye,
  RefreshCw,
} from 'lucide-react';
import { documentApi } from '@/services/api';
import {
  formatFileSize,
  formatRelativeTime,
  extractApiError,
  MAX_FILE_SIZE,
  cn,
} from '@/lib/utils';
import {
  Button,
  Card,
  Dialog,
  ConfirmDialog,
  Skeleton,
  EmptyState,
  StatusBadge,
  TruncatedText,
} from '@/components/ui';
import type { Document, DocumentStatus } from '@/types';
import toast from 'react-hot-toast';

export default function DocumentsPage() {
  const queryClient = useQueryClient();
  const fileInputRef = useRef<HTMLInputElement>(null);

  const [page, setPage] = useState(1);
  const [statusFilter, setStatusFilter] = useState<DocumentStatus | ''>('');
  const [sortBy, setSortBy] = useState<'createdAt' | 'originalName' | 'fileSize'>('createdAt');
  const [sortOrder, setSortOrder] = useState<'asc' | 'desc'>('desc');
  const [uploadModalOpen, setUploadModalOpen] = useState(false);
  const [selectedFile, setSelectedFile] = useState<File | null>(null);
  const [isDragging, setIsDragging] = useState(false);
  const [isUploading, setIsUploading] = useState(false);
  const [deleteTarget, setDeleteTarget] = useState<Document | null>(null);

  // Fetch document list with polling for processing items
  const { data, isLoading, isError, error, refetch } = useQuery({
    queryKey: ['documents', { page, status: statusFilter || undefined, sortBy, sortOrder }],
    queryFn: async () => {
      const res = await documentApi.list({
        page,
        limit: 10,
        status: statusFilter || undefined,
        sortBy,
        sortOrder,
      });
      return res.data.data;
    },
    refetchInterval: (query) => {
      const docs = query.state.data?.documents || [];
      const hasProcessing = docs.some((d: Document) =>
        ['uploaded', 'queued', 'processing', 'extracting', 'chunking', 'embedding'].includes(
          d.processingStatus
        )
      );
      return hasProcessing ? 3000 : false;
    },
  });

  // Delete mutation
  const deleteMutation = useMutation({
    mutationFn: async (id: string) => {
      await documentApi.delete(id);
    },
    onSuccess: () => {
      toast.success('Document deleted');
      queryClient.invalidateQueries({ queryKey: ['documents'] });
      setDeleteTarget(null);
    },
    onError: (err) => {
      toast.error(extractApiError(err));
    },
  });

  const validateAndSelectFile = (file: File) => {
    if (file.size > MAX_FILE_SIZE) {
      toast.error('File size exceeds 20 MB limit');
      return;
    }
    const validExtensions = ['.pdf', '.docx'];
    const hasValidExt = validExtensions.some((ext) => file.name.toLowerCase().endsWith(ext));
    if (!hasValidExt) {
      toast.error('Only PDF and DOCX files are supported');
      return;
    }
    setSelectedFile(file);
  };

  // File upload handler
  const handleUpload = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!selectedFile) return;

    setIsUploading(true);
    try {
      await documentApi.upload(selectedFile);
      toast.success('Document uploaded and queued for processing');
      setSelectedFile(null);
      setUploadModalOpen(false);
      queryClient.invalidateQueries({ queryKey: ['documents'] });
    } catch (err) {
      toast.error(extractApiError(err));
    } finally {
      setIsUploading(false);
    }
  };

  // Drag-and-drop handlers
  const handleDragOver = (e: React.DragEvent) => {
    e.preventDefault();
    e.stopPropagation();
    setIsDragging(true);
  };

  const handleDragLeave = (e: React.DragEvent) => {
    e.preventDefault();
    e.stopPropagation();
    setIsDragging(false);
  };

  const handleDrop = (e: React.DragEvent) => {
    e.preventDefault();
    e.stopPropagation();
    setIsDragging(false);
    const file = e.dataTransfer.files?.[0];
    if (file) {
      validateAndSelectFile(file);
    }
  };

  // Download handler
  const handleDownload = async (doc: Document) => {
    try {
      const res = await documentApi.download(doc.id);
      if (!(res.data instanceof Blob) && res.data?.data?.downloadUrl) {
        window.open(res.data.data.downloadUrl, '_blank', 'noopener,noreferrer');
        return;
      }
      const blob = res.data instanceof Blob ? res.data : new Blob([JSON.stringify(res.data)]);
      const url = window.URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = doc.displayName || doc.originalName;
      document.body.appendChild(a);
      a.click();
      window.URL.revokeObjectURL(url);
      document.body.removeChild(a);
    } catch (err) {
      toast.error(extractApiError(err));
    }
  };

  const documents = data?.documents || [];
  const pagination = data?.pagination;

  return (
    <div className="mx-auto max-w-6xl space-y-6">
      {/* Page Header */}
      <div className="flex flex-col gap-4 sm:flex-row sm:items-center sm:justify-between">
        <div>
          <h2 className="text-xl font-bold tracking-tight text-[hsl(var(--foreground))] sm:text-2xl">
            Documents
          </h2>
          <p className="mt-0.5 text-sm text-[hsl(var(--muted-foreground))]">
            Upload and manage PDF and DOCX files for grounded search and AI chat
          </p>
        </div>
        <Button variant="primary" size="md" onClick={() => setUploadModalOpen(true)}>
          <Upload className="h-4 w-4" />
          Upload Document
        </Button>
      </div>

      {/* Filters and Controls */}
      <Card className="p-3.5 sm:p-4">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-center gap-2">
            <Filter className="h-4 w-4 text-[hsl(var(--muted-foreground))]" aria-hidden="true" />
            <label htmlFor="status-filter" className="text-xs sm:text-sm font-medium text-[hsl(var(--muted-foreground))]">
              Status:
            </label>
            <select
              id="status-filter"
              value={statusFilter}
              onChange={(e) => {
                setStatusFilter(e.target.value as DocumentStatus | '');
                setPage(1);
              }}
              className="rounded-[var(--radius-sm)] border border-[hsl(var(--input))] bg-[hsl(var(--background))] px-2.5 py-1.5 text-xs sm:text-sm text-[hsl(var(--foreground))] focus-ring"
            >
              <option value="">All Statuses</option>
              <option value="completed">Ready</option>
              <option value="processing">Processing</option>
              <option value="queued">Queued</option>
              <option value="uploaded">Uploaded</option>
              <option value="failed">Failed</option>
            </select>
          </div>

          <div className="flex items-center gap-2">
            <ArrowUpDown className="h-4 w-4 text-[hsl(var(--muted-foreground))]" aria-hidden="true" />
            <label htmlFor="sort-select" className="text-xs sm:text-sm font-medium text-[hsl(var(--muted-foreground))]">
              Sort by:
            </label>
            <select
              id="sort-select"
              value={sortBy}
              onChange={(e) => {
                const nextSortBy = e.target.value as 'createdAt' | 'originalName' | 'fileSize';
                setSortBy(nextSortBy);
                setSortOrder(nextSortBy === 'originalName' ? 'asc' : 'desc');
                setPage(1);
              }}
              className="rounded-[var(--radius-sm)] border border-[hsl(var(--input))] bg-[hsl(var(--background))] px-2.5 py-1.5 text-xs sm:text-sm text-[hsl(var(--foreground))] focus-ring"
            >
              <option value="createdAt">Date Uploaded</option>
              <option value="originalName">File Name</option>
              <option value="fileSize">File Size</option>
            </select>
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={() => {
                setSortOrder((prev) => (prev === 'asc' ? 'desc' : 'asc'));
                setPage(1);
              }}
              aria-label={`Sort direction: ${sortOrder === 'asc' ? 'Ascending' : 'Descending'}. Click to switch.`}
              title={sortOrder === 'asc' ? 'Ascending (click to reverse)' : 'Descending (click to reverse)'}
              className="min-w-[5rem] shrink-0 justify-center gap-1.5"
            >
              {sortOrder === 'asc' ? (
                <>
                  <ArrowUp className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                  <span className="text-xs">Asc</span>
                </>
              ) : (
                <>
                  <ArrowDown className="h-3.5 w-3.5 shrink-0" aria-hidden="true" />
                  <span className="text-xs">Desc</span>
                </>
              )}
            </Button>
          </div>
        </div>
      </Card>

      {/* Document List */}
      <Card className="overflow-hidden">
        {isLoading ? (
          <div className="divide-y divide-[hsl(var(--border))] p-4 sm:p-6 space-y-4">
            {[...Array(5)].map((_, i) => (
              <div key={i} className="flex items-center justify-between pt-4 first:pt-0">
                <div className="flex items-center gap-3">
                  <Skeleton className="h-9 w-9 rounded-[var(--radius)]" />
                  <div className="space-y-1.5">
                    <Skeleton className="h-4 w-48 sm:w-64" />
                    <Skeleton className="h-3 w-32" />
                  </div>
                </div>
                <Skeleton className="h-6 w-20 rounded-full" />
              </div>
            ))}
          </div>
        ) : isError ? (
          <EmptyState
            icon={<AlertCircle className="h-6 w-6 text-[hsl(var(--destructive))]" />}
            title="Failed to load documents"
            description={extractApiError(error)}
            action={
              <Button variant="outline" size="sm" onClick={() => refetch()}>
                <RefreshCw className="h-3.5 w-3.5" />
                Try Again
              </Button>
            }
          />
        ) : documents.length === 0 ? (
          <EmptyState
            icon={<FileText className="h-6 w-6" />}
            title="No documents found"
            description={
              statusFilter
                ? 'No documents match the selected status filter.'
                : 'Upload your first PDF or DOCX file to get started.'
            }
            action={
              statusFilter ? (
                <Button variant="outline" size="sm" onClick={() => setStatusFilter('')}>
                  Clear Filter
                </Button>
              ) : (
                <Button variant="primary" size="sm" onClick={() => setUploadModalOpen(true)}>
                  <Upload className="h-3.5 w-3.5" />
                  Upload Document
                </Button>
              )
            }
          />
        ) : (
          <>
            {/* Desktop Table */}
            <div className="hidden md:block overflow-x-auto">
              <table className="w-full text-left text-sm">
                <thead className="border-b border-[hsl(var(--border))] bg-[hsl(var(--muted))]/50 text-xs uppercase text-[hsl(var(--muted-foreground))] font-medium">
                  <tr>
                    <th className="px-6 py-3.5">Document</th>
                    <th className="px-6 py-3.5">Size</th>
                    <th className="px-6 py-3.5">Status</th>
                    <th className="px-6 py-3.5">Uploaded</th>
                    <th className="px-6 py-3.5 text-right">Actions</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-[hsl(var(--border))]">
                  {documents.map((doc) => (
                    <tr
                      key={doc.id}
                      className="hover:bg-[hsl(var(--accent))]/40 transition-colors"
                    >
                      <td className="px-6 py-4">
                        <div className="flex items-center gap-3 min-w-0">
                          <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-[var(--radius)] bg-[hsl(var(--primary))]/10 text-[hsl(var(--primary))]">
                            <FileText className="h-4 w-4" />
                          </div>
                          <div className="min-w-0">
                            <Link
                              to={`/documents/${doc.id}`}
                              className="block max-w-xs lg:max-w-md font-medium text-[hsl(var(--foreground))] hover:text-[hsl(var(--primary))] hover:underline"
                            >
                              <TruncatedText text={doc.displayName || doc.originalName} interactive />
                            </Link>
                            <span className="text-xs uppercase text-[hsl(var(--muted-foreground))]">
                              {doc.extension?.replace('.', '') || 'FILE'}
                            </span>
                          </div>
                        </div>
                      </td>
                      <td className="px-6 py-4 text-[hsl(var(--muted-foreground))]">
                        {formatFileSize(doc.fileSize)}
                      </td>
                      <td className="px-6 py-4">
                        <StatusBadge status={doc.processingStatus} />
                      </td>
                      <td className="px-6 py-4 text-[hsl(var(--muted-foreground))]">
                        {formatRelativeTime(doc.createdAt)}
                      </td>
                      <td className="px-6 py-4 text-right">
                        <div className="flex items-center justify-end gap-1">
                          <Link
                            to={`/documents/${doc.id}`}
                            aria-label={`View ${doc.displayName || doc.originalName}`}
                            title="View details"
                            className="inline-flex h-8 w-8 items-center justify-center rounded-[var(--radius-sm)] text-[hsl(var(--muted-foreground))] hover:bg-[hsl(var(--accent))] hover:text-[hsl(var(--foreground))] transition-colors focus-ring"
                          >
                            <Eye className="h-4 w-4" />
                          </Link>
                          <Button
                            variant="ghost"
                            size="sm"
                            iconOnly
                            onClick={() => handleDownload(doc)}
                            aria-label={`Download ${doc.displayName || doc.originalName}`}
                            title="Download"
                          >
                            <Download className="h-4 w-4" />
                          </Button>
                          <Button
                            variant="ghost"
                            size="sm"
                            iconOnly
                            onClick={() => setDeleteTarget(doc)}
                            aria-label={`Delete ${doc.displayName || doc.originalName}`}
                            title="Delete"
                            className="text-red-500 hover:bg-red-500/10 hover:text-red-600 dark:hover:text-red-400"
                          >
                            <Trash2 className="h-4 w-4" />
                          </Button>
                        </div>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>

            {/* Mobile Card List */}
            <div className="divide-y divide-[hsl(var(--border))] md:hidden">
              {documents.map((doc) => (
                <div key={doc.id} className="p-4 space-y-3">
                  <div className="flex items-start justify-between gap-3">
                    <div className="flex items-center gap-3 min-w-0">
                      <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-[var(--radius)] bg-[hsl(var(--primary))]/10 text-[hsl(var(--primary))]">
                        <FileText className="h-4 w-4" />
                      </div>
                      <div className="min-w-0">
                        <Link
                          to={`/documents/${doc.id}`}
                          className="block text-sm font-medium text-[hsl(var(--foreground))] hover:text-[hsl(var(--primary))]"
                        >
                          <TruncatedText text={doc.displayName || doc.originalName} interactive />
                        </Link>
                        <p className="text-xs text-[hsl(var(--muted-foreground))]">
                          {formatFileSize(doc.fileSize)} • {formatRelativeTime(doc.createdAt)}
                        </p>
                      </div>
                    </div>
                    <StatusBadge status={doc.processingStatus} className="shrink-0" />
                  </div>

                  <div className="flex items-center justify-end gap-2">
                    <Link to={`/documents/${doc.id}`}>
                      <Button variant="outline" size="sm">
                        <Eye className="h-3.5 w-3.5" />
                        Details
                      </Button>
                    </Link>
                    <Button variant="outline" size="sm" onClick={() => handleDownload(doc)}>
                      <Download className="h-3.5 w-3.5" />
                      Download
                    </Button>
                    <Button
                      variant="ghost"
                      size="sm"
                      onClick={() => setDeleteTarget(doc)}
                      className="text-red-500 hover:bg-red-500/10"
                    >
                      <Trash2 className="h-3.5 w-3.5" />
                    </Button>
                  </div>
                </div>
              ))}
            </div>
          </>
        )}

        {/* Pagination */}
        {pagination && pagination.totalPages > 1 && (
          <div className="flex items-center justify-between border-t border-[hsl(var(--border))] px-4 sm:px-6 py-3.5">
            <span className="text-xs text-[hsl(var(--muted-foreground))]">
              Page {pagination.page} of {pagination.totalPages}
            </span>
            <div className="flex gap-2">
              <Button
                variant="outline"
                size="sm"
                disabled={!pagination.hasPrevPage}
                onClick={() => setPage((p) => Math.max(1, p - 1))}
              >
                Previous
              </Button>
              <Button
                variant="outline"
                size="sm"
                disabled={!pagination.hasNextPage}
                onClick={() => setPage((p) => p + 1)}
              >
                Next
              </Button>
            </div>
          </div>
        )}
      </Card>

      {/* Upload Modal */}
      <Dialog
        open={uploadModalOpen}
        onClose={() => {
          if (!isUploading) {
            setUploadModalOpen(false);
            setSelectedFile(null);
          }
        }}
        title="Upload Document"
        description="PDF or DOCX files up to 20 MB"
      >
        <form onSubmit={handleUpload} className="space-y-4">
          <div
            onDragOver={handleDragOver}
            onDragEnter={handleDragOver}
            onDragLeave={handleDragLeave}
            onDrop={handleDrop}
            onClick={() => fileInputRef.current?.click()}
            role="button"
            tabIndex={0}
            onKeyDown={(e) => {
              if (e.key === 'Enter' || e.key === ' ') {
                e.preventDefault();
                fileInputRef.current?.click();
              }
            }}
            aria-label="Drop a PDF or DOCX file here or click to browse"
            className={cn(
              'flex flex-col items-center justify-center rounded-[var(--radius-lg)] border-2 border-dashed p-6 text-center transition-colors cursor-pointer focus-ring',
              isDragging
                ? 'border-[hsl(var(--primary))] bg-[hsl(var(--primary))]/5'
                : 'border-[hsl(var(--border))] hover:border-[hsl(var(--primary))]/60'
            )}
          >
            <div className="flex h-11 w-11 items-center justify-center rounded-full bg-[hsl(var(--primary))]/10 text-[hsl(var(--primary))]">
              <FileUp className="h-5 w-5" />
            </div>
            <p className="mt-3 text-sm font-medium text-[hsl(var(--foreground))]">
              {selectedFile ? selectedFile.name : 'Drop your file here, or browse'}
            </p>
            <p className="mt-1 text-xs text-[hsl(var(--muted-foreground))]">
              Supports PDF and DOCX up to 20 MB
            </p>
            <input
              ref={fileInputRef}
              id="file-upload-input"
              type="file"
              accept=".pdf,.docx,application/pdf,application/vnd.openxmlformats-officedocument.wordprocessingml.document"
              onChange={(e) => {
                const file = e.target.files?.[0];
                if (file) validateAndSelectFile(file);
              }}
              className="hidden"
            />
          </div>

          {selectedFile && (
            <div className="flex items-center justify-between rounded-[var(--radius)] border border-[hsl(var(--border))] bg-[hsl(var(--muted))]/50 px-3.5 py-2.5 text-xs">
              <div className="flex items-center gap-2 min-w-0">
                <FileText className="h-4 w-4 shrink-0 text-[hsl(var(--primary))]" />
                <span className="truncate font-medium text-[hsl(var(--foreground))]">
                  {selectedFile.name}
                </span>
              </div>
              <span className="shrink-0 ml-2 text-[hsl(var(--muted-foreground))]">
                {formatFileSize(selectedFile.size)}
              </span>
            </div>
          )}

          <div className="flex justify-end gap-2 pt-2">
            <Button
              type="button"
              variant="outline"
              onClick={() => {
                setUploadModalOpen(false);
                setSelectedFile(null);
              }}
              disabled={isUploading}
            >
              Cancel
            </Button>
            <Button type="submit" variant="primary" disabled={!selectedFile} isLoading={isUploading}>
              {isUploading ? 'Uploading...' : 'Upload'}
            </Button>
          </div>
        </form>
      </Dialog>

      {/* Delete Confirmation Modal */}
      <ConfirmDialog
        open={!!deleteTarget}
        onClose={() => setDeleteTarget(null)}
        onConfirm={() => deleteTarget && deleteMutation.mutate(deleteTarget.id)}
        title="Delete document?"
        message={`Are you sure you want to delete "${deleteTarget?.displayName || deleteTarget?.originalName}"? This will remove the file and its indexed chunks permanently.`}
        confirmLabel="Delete"
        variant="destructive"
        isLoading={deleteMutation.isPending}
      />
    </div>
  );
}
