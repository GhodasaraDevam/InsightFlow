import { useQuery } from '@tanstack/react-query';
import { Link } from 'react-router-dom';
import { motion } from 'framer-motion';
import {
  FileText,
  CheckCircle2,
  Clock,
  AlertCircle,
  MessageSquare,
  Search,
  Upload,
  ArrowRight,
  RefreshCw,
} from 'lucide-react';
import { useAuthStore } from '@/stores/auth-store';
import { documentApi, conversationApi } from '@/services/api';
import { formatFileSize, formatRelativeTime, extractApiError } from '@/lib/utils';
import {
  Button,
  Card,
  CardHeader,
  CardTitle,
  CardDescription,
  CardContent,
  Skeleton,
  EmptyState,
  StatusBadge,
  TruncatedText,
} from '@/components/ui';
import type { Document } from '@/types';

const containerVariants = {
  hidden: { opacity: 0 },
  visible: {
    opacity: 1,
    transition: { staggerChildren: 0.04 },
  },
};

const itemVariants = {
  hidden: { opacity: 0, y: 8 },
  visible: { opacity: 1, y: 0, transition: { duration: 0.2 } },
};

export default function DashboardPage() {
  const { user } = useAuthStore();

  const {
    data: documentsData,
    isLoading: docsLoading,
    isError: docsError,
    error: docsErrObj,
    refetch: refetchDocs,
  } = useQuery({
    queryKey: ['documents', 'dashboard'],
    queryFn: async () => {
      const res = await documentApi.list({ limit: 100 });
      return res.data.data;
    },
  });

  const {
    data: convsData,
    isLoading: convsLoading,
    isError: convsError,
    refetch: refetchConvs,
  } = useQuery({
    queryKey: ['conversations', 'dashboard'],
    queryFn: async () => {
      const res = await conversationApi.list({ limit: 5 });
      return res.data.data;
    },
  });

  const documents: Document[] = documentsData?.documents || [];
  const totalDocs = documentsData?.pagination?.totalDocuments ?? documents.length;
  const completedDocs = documents.filter((d) => d.processingStatus === 'completed').length;
  const processingDocs = documents.filter((d) =>
    ['queued', 'processing', 'extracting', 'chunking', 'embedding', 'uploaded'].includes(
      d.processingStatus
    )
  ).length;
  const failedDocs = documents.filter((d) => d.processingStatus === 'failed').length;

  const recentDocs = [...documents].slice(0, 5);
  const recentConvs = convsData?.conversations || [];
  const firstName = user?.fullName?.split(' ')[0] || 'there';

  const stats = [
    {
      label: 'Total Documents',
      value: totalDocs,
      icon: FileText,
      iconClass: 'bg-blue-500/10 text-blue-600 dark:text-blue-400',
    },
    {
      label: 'Ready for Search',
      value: completedDocs,
      icon: CheckCircle2,
      iconClass: 'bg-emerald-500/10 text-emerald-600 dark:text-emerald-400',
    },
    {
      label: 'Processing',
      value: processingDocs,
      icon: Clock,
      iconClass: 'bg-amber-500/10 text-amber-600 dark:text-amber-400',
    },
    {
      label: 'Failed',
      value: failedDocs,
      icon: AlertCircle,
      iconClass: 'bg-red-500/10 text-red-600 dark:text-red-400',
    },
  ];

  return (
    <motion.div
      variants={containerVariants}
      initial="hidden"
      animate="visible"
      className="mx-auto max-w-6xl space-y-6"
    >
      {/* Welcome Card */}
      <motion.div variants={itemVariants}>
        <Card className="overflow-hidden">
          <div className="flex flex-col gap-5 p-6 sm:flex-row sm:items-center sm:justify-between">
            <div className="space-y-1.5">
              <h2 className="text-xl font-semibold tracking-tight text-[hsl(var(--foreground))] sm:text-2xl">
                Welcome back, {firstName}
              </h2>
              <p className="max-w-xl text-sm text-[hsl(var(--muted-foreground))]">
                Upload PDF or DOCX files, search across indexed chunks, and ask grounded questions with source citations.
              </p>
            </div>
            <div className="flex flex-wrap items-center gap-2.5 shrink-0">
              <Link to="/documents">
                <Button variant="primary" size="md">
                  <Upload className="h-4 w-4" />
                  Upload
                </Button>
              </Link>
              <Link to="/chat">
                <Button variant="secondary" size="md">
                  <MessageSquare className="h-4 w-4" />
                  New Chat
                </Button>
              </Link>
              <Link to="/search">
                <Button variant="outline" size="md">
                  <Search className="h-4 w-4" />
                  Search
                </Button>
              </Link>
            </div>
          </div>
        </Card>
      </motion.div>

      {/* Stats Grid */}
      <motion.div variants={itemVariants} className="grid grid-cols-2 gap-4 lg:grid-cols-4">
        {stats.map((stat) => {
          const Icon = stat.icon;
          return (
            <Card key={stat.label} className="p-5">
              <div className="flex items-center justify-between gap-2">
                <span className="text-xs sm:text-sm font-medium text-[hsl(var(--muted-foreground))]">
                  {stat.label}
                </span>
                <div
                  className={`flex h-9 w-9 shrink-0 items-center justify-center rounded-[var(--radius)] ${stat.iconClass}`}
                >
                  <Icon className="h-4 w-4" />
                </div>
              </div>
              <div className="mt-3">
                {docsLoading ? (
                  <Skeleton className="h-7 w-14" />
                ) : (
                  <span className="text-2xl font-bold tracking-tight text-[hsl(var(--foreground))]">
                    {stat.value}
                  </span>
                )}
              </div>
            </Card>
          );
        })}
      </motion.div>

      {/* Main Grid */}
      <motion.div variants={itemVariants} className="grid grid-cols-1 gap-6 lg:grid-cols-3">
        {/* Recent Documents (2/3 width) */}
        <Card className="lg:col-span-2 flex flex-col">
          <CardHeader className="flex flex-row items-center justify-between border-b border-[hsl(var(--border))] pb-4">
            <div>
              <CardTitle>Recent Documents</CardTitle>
              <CardDescription className="mt-1">Latest uploaded knowledge files</CardDescription>
            </div>
            <Link
              to="/documents"
              className="inline-flex items-center gap-1 text-xs font-medium text-[hsl(var(--primary))] hover:underline focus-ring rounded-[var(--radius-sm)] px-1.5 py-1"
            >
              View all <ArrowRight className="h-3.5 w-3.5" />
            </Link>
          </CardHeader>

          <CardContent className="flex-1 pt-4">
            {docsLoading ? (
              <div className="space-y-3">
                {[...Array(4)].map((_, i) => (
                  <div key={i} className="flex items-center justify-between py-2">
                    <div className="flex items-center gap-3">
                      <Skeleton className="h-9 w-9 rounded-[var(--radius)]" />
                      <div className="space-y-1.5">
                        <Skeleton className="h-4 w-44" />
                        <Skeleton className="h-3 w-28" />
                      </div>
                    </div>
                    <Skeleton className="h-5 w-16 rounded-full" />
                  </div>
                ))}
              </div>
            ) : docsError ? (
              <EmptyState
                icon={<AlertCircle className="h-5 w-5 text-[hsl(var(--destructive))]" />}
                title="Failed to load documents"
                description={extractApiError(docsErrObj)}
                action={
                  <Button variant="outline" size="sm" onClick={() => refetchDocs()}>
                    <RefreshCw className="h-3.5 w-3.5" />
                    Retry
                  </Button>
                }
              />
            ) : recentDocs.length === 0 ? (
              <EmptyState
                icon={<FileText className="h-5 w-5" />}
                title="No documents yet"
                description="Upload your first PDF or DOCX document to start searching and chatting."
                action={
                  <Link to="/documents">
                    <Button variant="primary" size="sm">
                      <Upload className="h-3.5 w-3.5" />
                      Upload Document
                    </Button>
                  </Link>
                }
              />
            ) : (
              <div className="divide-y divide-[hsl(var(--border))]">
                {recentDocs.map((doc) => (
                  <div
                    key={doc.id}
                    className="flex items-center justify-between gap-3 py-3 first:pt-0 last:pb-0"
                  >
                    <div className="flex items-center gap-3 min-w-0">
                      <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-[var(--radius)] bg-[hsl(var(--muted))] text-[hsl(var(--muted-foreground))]">
                        <FileText className="h-4 w-4" />
                      </div>
                      <div className="min-w-0">
                        <Link
                          to={`/documents/${doc.id}`}
                          className="block text-sm font-medium text-[hsl(var(--foreground))] hover:text-[hsl(var(--primary))] transition-colors"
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
                ))}
              </div>
            )}
          </CardContent>
        </Card>

        {/* Recent Conversations (1/3 width) */}
        <Card className="flex flex-col">
          <CardHeader className="flex flex-row items-center justify-between border-b border-[hsl(var(--border))] pb-4">
            <div>
              <CardTitle>Recent Chats</CardTitle>
              <CardDescription className="mt-1">Continue a conversation</CardDescription>
            </div>
            <Link
              to="/chat"
              className="inline-flex items-center gap-1 text-xs font-medium text-[hsl(var(--primary))] hover:underline focus-ring rounded-[var(--radius-sm)] px-1.5 py-1"
            >
              New chat <ArrowRight className="h-3.5 w-3.5" />
            </Link>
          </CardHeader>

          <CardContent className="flex-1 pt-4">
            {convsLoading ? (
              <div className="space-y-3">
                {[...Array(4)].map((_, i) => (
                  <div key={i} className="space-y-1.5 py-1.5">
                    <Skeleton className="h-4 w-40" />
                    <Skeleton className="h-3 w-20" />
                  </div>
                ))}
              </div>
            ) : convsError ? (
              <EmptyState
                icon={<AlertCircle className="h-5 w-5 text-[hsl(var(--destructive))]" />}
                title="Unable to load chats"
                action={
                  <Button variant="outline" size="sm" onClick={() => refetchConvs()}>
                    Retry
                  </Button>
                }
              />
            ) : recentConvs.length === 0 ? (
              <EmptyState
                icon={<MessageSquare className="h-5 w-5" />}
                title="No conversations yet"
                description="Start an AI chat to ask questions across your documents."
                action={
                  <Link to="/chat">
                    <Button variant="outline" size="sm">
                      Start AI Chat
                    </Button>
                  </Link>
                }
              />
            ) : (
              <div className="space-y-1.5">
                {recentConvs.map((conv) => (
                  <Link
                    key={conv.id}
                    to={`/chat/${conv.id}`}
                    className="flex items-center justify-between gap-2 rounded-[var(--radius)] px-3 py-2.5 hover:bg-[hsl(var(--accent))] transition-colors focus-ring"
                  >
                    <div className="flex items-center gap-2.5 min-w-0 flex-1">
                      <MessageSquare className="h-4 w-4 shrink-0 text-[hsl(var(--muted-foreground))]" />
                      <TruncatedText
                        text={conv.title || 'Untitled Conversation'}
                        interactive
                        className="text-sm font-medium text-[hsl(var(--foreground))]"
                      />
                    </div>
                    <span className="shrink-0 text-xs text-[hsl(var(--muted-foreground))]">
                      {formatRelativeTime(conv.lastMessageAt || conv.updatedAt)}
                    </span>
                  </Link>
                ))}
              </div>
            )}
          </CardContent>
        </Card>
      </motion.div>
    </motion.div>
  );
}
