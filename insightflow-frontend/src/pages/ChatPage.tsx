import React, { useState, useEffect, useRef } from 'react';
import { useParams, useNavigate } from 'react-router-dom';
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import ReactMarkdown from 'react-markdown';
import {
  MessageSquare,
  Loader2,
  BookOpen,
  PanelLeft,
  Plus,
  AlertCircle,
  RefreshCw,
} from 'lucide-react';
import { conversationApi, streamConversationMessage, documentApi } from '@/services/api';
import { extractApiError } from '@/lib/utils';
import { Button, EmptyState, Skeleton, ConfirmDialog } from '@/components/ui';
import { ChatSidebar } from '@/components/chat/ChatSidebar';
import { ChatMessage, markdownComponents } from '@/components/chat/ChatMessage';
import { ChatComposer } from '@/components/chat/ChatComposer';
import type { Conversation, Message, Citation } from '@/types';
import toast from 'react-hot-toast';

export default function ChatPage() {
  const { conversationId } = useParams<{ conversationId?: string }>();
  const navigate = useNavigate();
  const queryClient = useQueryClient();

  const [inputContent, setInputContent] = useState('');
  const [isStreaming, setIsStreaming] = useState(false);
  const [pendingUserPrompt, setPendingUserPrompt] = useState<string | null>(null);
  const [streamingContent, setStreamingContent] = useState('');
  const [streamingCitations, setStreamingCitations] = useState<Citation[]>([]);
  const [streamError, setStreamError] = useState<{ message: string; prompt: string } | null>(null);
  const [selectedDocIds, setSelectedDocIds] = useState<string[]>([]);
  const [showDocSelector, setShowDocSelector] = useState(false);
  const [mobileSidebarOpen, setMobileSidebarOpen] = useState(false);
  const [deleteTarget, setDeleteTarget] = useState<Conversation | null>(null);

  const messagesEndRef = useRef<HTMLDivElement>(null);
  const abortControllerRef = useRef<AbortController | null>(null);
  const activeStreamConvIdRef = useRef<string | null>(null);

  // Fetch conversations list
  const { data: convData, isLoading: convsLoading } = useQuery({
    queryKey: ['conversations'],
    queryFn: async () => {
      const res = await conversationApi.list({ limit: 50 });
      return res.data.data;
    },
  });

  // Fetch available documents for filtering RAG context
  const { data: docsData } = useQuery({
    queryKey: ['documents', 'ready'],
    queryFn: async () => {
      const res = await documentApi.list({ status: 'completed', limit: 50 });
      return res.data.data.documents;
    },
  });

  // Fetch messages for active conversation
  const {
    data: messagesData,
    isLoading: messagesLoading,
    refetch: refetchMessages,
  } = useQuery({
    queryKey: ['messages', conversationId],
    queryFn: async () => {
      if (!conversationId) return [];
      const res = await conversationApi.listMessages(conversationId, {
        limit: 100,
        sortOrder: 'asc',
      });
      return res.data.data.messages;
    },
    enabled: !!conversationId,
  });

  // Create conversation mutation
  const createConvMutation = useMutation({
    mutationFn: async (initialTitle?: string) => {
      const res = await conversationApi.create({
        title: initialTitle || 'New Conversation',
        documentIds: selectedDocIds.length > 0 ? selectedDocIds : undefined,
      });
      return res.data.data.conversation;
    },
    onSuccess: (newConv) => {
      queryClient.invalidateQueries({ queryKey: ['conversations'] });
      navigate(`/chat/${newConv.id}`);
    },
    onError: (err) => {
      toast.error(extractApiError(err));
    },
  });

  // Delete conversation mutation
  const deleteConvMutation = useMutation({
    mutationFn: async (id: string) => {
      await conversationApi.delete(id);
    },
    onSuccess: (_, deletedId) => {
      queryClient.invalidateQueries({ queryKey: ['conversations'] });
      toast.success('Conversation deleted');
      setDeleteTarget(null);
      if (conversationId === deletedId) {
        navigate('/chat');
      }
    },
    onError: (err) => {
      toast.error(extractApiError(err));
    },
  });

  // Scroll to bottom when messages or streaming text updates
  useEffect(() => {
    messagesEndRef.current?.scrollIntoView({ behavior: 'smooth' });
  }, [messagesData, streamingContent, pendingUserPrompt]);

  // Clean up streaming on unmount or when switching to a different conversation
  useEffect(() => {
    return () => {
      if (
        abortControllerRef.current &&
        activeStreamConvIdRef.current &&
        activeStreamConvIdRef.current !== conversationId
      ) {
        abortControllerRef.current.abort();
      }
    };
  }, [conversationId]);

  useEffect(() => {
    return () => {
      if (abortControllerRef.current) {
        abortControllerRef.current.abort();
      }
    };
  }, []);

  const sendPrompt = async (promptText: string) => {
    const trimmed = promptText.trim();
    if (!trimmed || isStreaming) return;

    setStreamError(null);
    let targetConvId = conversationId;

    // If no conversation active, create one first
    if (!targetConvId) {
      try {
        const titleSnippet = trimmed.slice(0, 36) + (trimmed.length > 36 ? '...' : '');
        const newConv = await conversationApi.create({
          title: titleSnippet,
          documentIds: selectedDocIds.length > 0 ? selectedDocIds : undefined,
        });
        targetConvId = newConv.data.data.conversation.id;
        queryClient.invalidateQueries({ queryKey: ['conversations'] });
        navigate(`/chat/${targetConvId}`);
      } catch (err) {
        toast.error(extractApiError(err));
        return;
      }
    }

    setInputContent('');
    setPendingUserPrompt(trimmed);
    setIsStreaming(true);
    setStreamingContent('');
    setStreamingCitations([]);

    const controller = new AbortController();
    abortControllerRef.current = controller;
    activeStreamConvIdRef.current = targetConvId;

    try {
      await streamConversationMessage(
        targetConvId,
        trimmed,
        {
          onStart: () => {},
          onMetadata: () => {},
          onDelta: (delta: string) => {
            setStreamingContent((prev) => prev + delta);
          },
          onCitation: (citation: Citation) => {
            setStreamingCitations((prev) => [...prev, citation]);
          },
          onCompleted: async () => {
            await refetchMessages();
            setIsStreaming(false);
            setPendingUserPrompt(null);
            setStreamingContent('');
            setStreamingCitations([]);
            queryClient.invalidateQueries({ queryKey: ['conversations'] });
          },
          onError: async (errPayload) => {
            const msg = errPayload.message || 'Streaming failed';
            toast.error(msg);
            setStreamError({ message: msg, prompt: trimmed });
            setIsStreaming(false);
            setPendingUserPrompt(null);
            setStreamingContent('');
            setStreamingCitations([]);
            await refetchMessages();
          },
        },
        selectedDocIds.length > 0 ? selectedDocIds : undefined,
        controller.signal
      );
    } catch (err: unknown) {
      if (!controller.signal.aborted) {
        const msg = extractApiError(err);
        toast.error(msg);
        setStreamError({ message: msg, prompt: trimmed });
        setPendingUserPrompt(null);
        setStreamingContent('');
        setStreamingCitations([]);
        refetchMessages();
      }
    } finally {
      setIsStreaming(false);
      abortControllerRef.current = null;
      activeStreamConvIdRef.current = null;
    }
  };

  const handleSendMessage = (e?: React.FormEvent) => {
    if (e) e.preventDefault();
    sendPrompt(inputContent);
  };

  const conversations = convData?.conversations || [];
  const messages = messagesData || [];
  const activeConversation = conversations.find((c) => c.id === conversationId);

  return (
    <div className="flex h-[calc(100vh-var(--header-height)-2rem)] sm:h-[calc(100vh-var(--header-height)-3rem)] w-full gap-4 overflow-hidden">
      {/* Conversations Sidebar */}
      <ChatSidebar
        conversations={conversations}
        activeConversationId={conversationId}
        isLoading={convsLoading}
        isCreating={createConvMutation.isPending}
        mobileOpen={mobileSidebarOpen}
        onCloseMobile={() => setMobileSidebarOpen(false)}
        onNewChat={() => createConvMutation.mutate(undefined)}
        onSelectConversation={(id) => navigate(`/chat/${id}`)}
        onRequestDelete={(conv) => setDeleteTarget(conv)}
      />

      {/* Main Chat Panel */}
      <div className="flex min-w-0 flex-1 flex-col rounded-[var(--radius-lg)] border border-[hsl(var(--border))] bg-[hsl(var(--card))] shadow-[var(--shadow-xs)] overflow-hidden">
        {/* Mobile Chat Sub-header */}
        <div className="flex items-center justify-between border-b border-[hsl(var(--border))] px-4 py-2.5 md:hidden">
          <button
            type="button"
            onClick={() => setMobileSidebarOpen(true)}
            className="inline-flex items-center gap-2 rounded-[var(--radius-sm)] px-2 py-1 text-xs font-medium text-[hsl(var(--foreground))] hover:bg-[hsl(var(--accent))] focus-ring cursor-pointer"
          >
            <PanelLeft className="h-4 w-4 text-[hsl(var(--muted-foreground))]" />
            <span className="truncate max-w-[180px]">
              {activeConversation?.title || 'Conversations'}
            </span>
          </button>
          <Button
            variant="ghost"
            size="sm"
            onClick={() => createConvMutation.mutate(undefined)}
            isLoading={createConvMutation.isPending}
          >
            <Plus className="h-3.5 w-3.5" />
            New
          </Button>
        </div>

        {/* Message Stream Display */}
        <div className="flex-1 overflow-y-auto p-4 sm:p-6 space-y-6" aria-live="polite">
          {!conversationId && messages.length === 0 && !isStreaming ? (
            <div className="flex h-full items-center justify-center">
              <EmptyState
                icon={<MessageSquare className="h-6 w-6 text-[hsl(var(--primary))]" />}
                title="InsightFlow AI Chat"
                description="Ask questions about your uploaded documents. Every answer is grounded in your indexed files with expandable source citations."
              />
            </div>
          ) : messagesLoading ? (
            <div className="space-y-6">
              <div className="flex justify-end">
                <Skeleton className="h-12 w-56 rounded-2xl" />
              </div>
              <div className="flex justify-start">
                <Skeleton className="h-28 w-80 sm:w-96 rounded-2xl" />
              </div>
              <div className="flex justify-end">
                <Skeleton className="h-10 w-44 rounded-2xl" />
              </div>
            </div>
          ) : (
            <>
              {messages.map((m: Message) => (
                <ChatMessage
                  key={m.id}
                  message={m}
                  onRetry={
                    m.status === 'failed' && streamError?.prompt
                      ? () => sendPrompt(streamError.prompt)
                      : undefined
                  }
                />
              ))}

              {/* Pending user prompt while streaming */}
              {isStreaming && pendingUserPrompt && (
                <div className="flex flex-col items-end">
                  <div className="max-w-[90%] sm:max-w-2xl rounded-2xl rounded-br-sm bg-[hsl(var(--primary))] px-4 py-3 text-sm text-[hsl(var(--primary-foreground))] shadow-[var(--shadow-xs)]">
                    <p className="whitespace-pre-wrap break-words leading-relaxed">
                      {pendingUserPrompt}
                    </p>
                  </div>
                </div>
              )}

              {/* Streaming Assistant Response */}
              {isStreaming && (
                <div className="flex flex-col items-start">
                  <div className="max-w-[90%] sm:max-w-2xl rounded-2xl rounded-bl-sm border border-[hsl(var(--border))] bg-[hsl(var(--card))] px-4 py-3 text-sm text-[hsl(var(--card-foreground))] shadow-[var(--shadow-xs)]">
                    {streamingContent ? (
                      <div className="prose dark:prose-invert max-w-none text-sm leading-relaxed break-words overflow-x-auto">
                        <ReactMarkdown components={markdownComponents}>
                          {streamingContent}
                        </ReactMarkdown>
                      </div>
                    ) : (
                      <div className="flex items-center gap-2 text-[hsl(var(--muted-foreground))]">
                        <Loader2 className="h-4 w-4 animate-spin text-[hsl(var(--primary))]" />
                        <span>Retrieving context & generating answer...</span>
                      </div>
                    )}
                  </div>

                  {streamingCitations.length > 0 && (
                    <div className="mt-2 flex items-center gap-1.5 text-xs font-medium text-[hsl(var(--primary))]">
                      <BookOpen className="h-3.5 w-3.5" />
                      <span>{streamingCitations.length} citation(s) received</span>
                    </div>
                  )}
                </div>
              )}

              {/* Stream error recovery banner */}
              {!isStreaming && streamError && (
                <div
                  role="alert"
                  className="flex items-center justify-between gap-3 rounded-[var(--radius)] border border-red-500/20 bg-red-500/10 p-3 text-xs text-red-700 dark:text-red-300"
                >
                  <div className="flex items-center gap-2 min-w-0">
                    <AlertCircle className="h-4 w-4 shrink-0" />
                    <span className="truncate">{streamError.message}</span>
                  </div>
                  <Button
                    variant="outline"
                    size="sm"
                    onClick={() => sendPrompt(streamError.prompt)}
                  >
                    <RefreshCw className="h-3.5 w-3.5" />
                    Retry
                  </Button>
                </div>
              )}

              <div ref={messagesEndRef} />
            </>
          )}
        </div>

        {/* Composer */}
        <ChatComposer
          value={inputContent}
          onChange={setInputContent}
          onSend={handleSendMessage}
          isStreaming={isStreaming}
          documents={docsData}
          selectedDocIds={selectedDocIds}
          onToggleDocId={(id) =>
            setSelectedDocIds((prev) =>
              prev.includes(id) ? prev.filter((item) => item !== id) : [...prev, id]
            )
          }
          onClearDocIds={() => setSelectedDocIds([])}
          showDocSelector={showDocSelector}
          onToggleDocSelector={() => setShowDocSelector((s) => !s)}
        />
      </div>

      {/* Delete Conversation Confirmation */}
      <ConfirmDialog
        open={!!deleteTarget}
        onClose={() => setDeleteTarget(null)}
        onConfirm={() => deleteTarget && deleteConvMutation.mutate(deleteTarget.id)}
        title="Delete conversation?"
        message={`Are you sure you want to delete "${deleteTarget?.title || 'this conversation'}"? All messages will be permanently removed.`}
        confirmLabel="Delete"
        variant="destructive"
        isLoading={deleteConvMutation.isPending}
      />
    </div>
  );
}
