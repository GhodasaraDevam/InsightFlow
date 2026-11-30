import { AnimatePresence, motion } from 'framer-motion';
import { MessageSquare, Plus, Trash2, X } from 'lucide-react';
import { Button, Skeleton, EmptyState, TruncatedText } from '@/components/ui';
import { formatRelativeTime, cn } from '@/lib/utils';
import type { Conversation } from '@/types';

export interface ChatSidebarProps {
  conversations: Conversation[];
  activeConversationId?: string;
  isLoading: boolean;
  isCreating: boolean;
  mobileOpen: boolean;
  onCloseMobile: () => void;
  onNewChat: () => void;
  onSelectConversation: (id: string) => void;
  onRequestDelete: (conv: Conversation) => void;
}

function ConversationListContent({
  conversations,
  activeConversationId,
  isLoading,
  isCreating,
  onNewChat,
  onSelectConversation,
  onRequestDelete,
  onCloseMobile,
}: Omit<ChatSidebarProps, 'mobileOpen'>) {
  return (
    <div className="flex h-full flex-col bg-[hsl(var(--card))] text-[hsl(var(--card-foreground))]">
      <div className="flex items-center justify-between gap-2 border-b border-[hsl(var(--border))] p-3">
        <Button
          variant="primary"
          size="sm"
          onClick={onNewChat}
          isLoading={isCreating}
          className="flex-1"
        >
          <Plus className="h-4 w-4" />
          New Chat
        </Button>
        {onCloseMobile && (
          <button
            type="button"
            onClick={onCloseMobile}
            aria-label="Close conversations list"
            className="rounded-[var(--radius-sm)] p-1.5 text-[hsl(var(--muted-foreground))] hover:bg-[hsl(var(--accent))] hover:text-[hsl(var(--foreground))] md:hidden focus-ring cursor-pointer"
          >
            <X className="h-4 w-4" />
          </button>
        )}
      </div>

      <div className="flex-1 overflow-y-auto p-2 space-y-1">
        {isLoading ? (
          <div className="space-y-2 p-2">
            {[...Array(5)].map((_, i) => (
              <div key={i} className="space-y-1.5 rounded-[var(--radius)] p-2">
                <Skeleton className="h-3.5 w-4/5" />
                <Skeleton className="h-2.5 w-1/3" />
              </div>
            ))}
          </div>
        ) : conversations.length === 0 ? (
          <EmptyState
            icon={<MessageSquare className="h-5 w-5" />}
            title="No conversations"
            description="Start a new chat to ask questions."
            className="py-8 px-3"
          />
        ) : (
          conversations.map((c) => {
            const isActive = c.id === activeConversationId;
            return (
              <div
                key={c.id}
                role="button"
                tabIndex={0}
                onClick={() => {
                  onSelectConversation(c.id);
                  onCloseMobile?.();
                }}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' || e.key === ' ') {
                    e.preventDefault();
                    onSelectConversation(c.id);
                    onCloseMobile?.();
                  }
                }}
                className={cn(
                  'group flex items-center justify-between gap-2 rounded-[var(--radius)] px-3 py-2.5 cursor-pointer transition-colors focus-ring',
                  isActive
                    ? 'bg-[hsl(var(--primary))]/10 text-[hsl(var(--primary))]'
                    : 'text-[hsl(var(--foreground))] hover:bg-[hsl(var(--accent))]'
                )}
              >
                <div className="flex items-center gap-2.5 min-w-0 flex-1">
                  <MessageSquare
                    className={cn(
                      'h-4 w-4 shrink-0',
                      isActive
                        ? 'text-[hsl(var(--primary))]'
                        : 'text-[hsl(var(--muted-foreground))]'
                    )}
                  />
                  <div className="min-w-0 flex-1">
                    <TruncatedText
                      as="p"
                      text={c.title || 'Untitled Chat'}
                      interactive
                      className={cn(
                        'text-xs font-medium',
                        isActive ? 'font-semibold' : ''
                      )}
                    />
                    <p className="text-[11px] text-[hsl(var(--muted-foreground))]">
                      {formatRelativeTime(c.lastMessageAt || c.updatedAt)}
                    </p>
                  </div>
                </div>
                <button
                  type="button"
                  onClick={(e) => {
                    e.stopPropagation();
                    onRequestDelete(c);
                  }}
                  aria-label={`Delete ${c.title || 'conversation'}`}
                  title="Delete conversation"
                  className="rounded-[var(--radius-sm)] p-1 text-[hsl(var(--muted-foreground))] opacity-100 md:opacity-0 md:group-hover:opacity-100 focus:opacity-100 hover:bg-red-500/10 hover:text-red-500 transition-opacity focus-ring cursor-pointer"
                >
                  <Trash2 className="h-3.5 w-3.5" />
                </button>
              </div>
            );
          })
        )}
      </div>
    </div>
  );
}

export function ChatSidebar(props: ChatSidebarProps) {
  return (
    <>
      {/* Desktop Panel */}
      <div className="hidden md:flex w-72 shrink-0 flex-col rounded-[var(--radius-lg)] border border-[hsl(var(--border))] overflow-hidden shadow-[var(--shadow-xs)]">
        <ConversationListContent {...props} onCloseMobile={undefined as never} />
      </div>

      {/* Mobile Drawer */}
      <AnimatePresence>
        {props.mobileOpen && (
          <div className="fixed inset-0 z-50 flex md:hidden">
            <motion.div
              initial={{ opacity: 0 }}
              animate={{ opacity: 1 }}
              exit={{ opacity: 0 }}
              transition={{ duration: 0.15 }}
              className="fixed inset-0 bg-black/50 backdrop-blur-xs"
              onClick={props.onCloseMobile}
              aria-hidden="true"
            />
            <motion.div
              initial={{ x: '-100%' }}
              animate={{ x: 0 }}
              exit={{ x: '-100%' }}
              transition={{ duration: 0.2, ease: 'easeOut' }}
              className="relative z-10 flex w-72 max-w-[85vw] flex-col border-r border-[hsl(var(--border))] shadow-[var(--shadow-md)]"
            >
              <ConversationListContent {...props} />
            </motion.div>
          </div>
        )}
      </AnimatePresence>
    </>
  );
}
