import React, { useRef, useEffect } from 'react';
import { Send, Loader2, FileText, X } from 'lucide-react';
import { cn } from '@/lib/utils';
import type { Document } from '@/types';

export interface ChatComposerProps {
  value: string;
  onChange: (value: string) => void;
  onSend: (e?: React.FormEvent) => void;
  isStreaming: boolean;
  documents?: Document[];
  selectedDocIds: string[];
  onToggleDocId: (id: string) => void;
  onClearDocIds: () => void;
  showDocSelector: boolean;
  onToggleDocSelector: () => void;
}

export function ChatComposer({
  value,
  onChange,
  onSend,
  isStreaming,
  documents,
  selectedDocIds,
  onToggleDocId,
  onClearDocIds,
  showDocSelector,
  onToggleDocSelector,
}: ChatComposerProps) {
  const textareaRef = useRef<HTMLTextAreaElement>(null);

  // Auto-resize textarea up to 6 rows (~144px)
  useEffect(() => {
    const el = textareaRef.current;
    if (!el) return;
    el.style.height = 'auto';
    el.style.height = `${Math.min(el.scrollHeight, 144)}px`;
  }, [value]);

  return (
    <div className="border-t border-[hsl(var(--border))] bg-[hsl(var(--card))]">
      {/* Context Bar */}
      {documents && documents.length > 0 && (
        <div className="flex items-center justify-between border-b border-[hsl(var(--border))] bg-[hsl(var(--muted))]/30 px-4 py-2 text-xs">
          <div className="flex items-center gap-2 min-w-0">
            <FileText className="h-3.5 w-3.5 shrink-0 text-[hsl(var(--muted-foreground))]" />
            <span className="font-medium text-[hsl(var(--muted-foreground))]">Context:</span>
            <span className="truncate text-[hsl(var(--foreground))]">
              {selectedDocIds.length === 0
                ? 'All ready documents'
                : `${selectedDocIds.length} document${selectedDocIds.length > 1 ? 's' : ''} selected`}
            </span>
            {selectedDocIds.length > 0 && (
              <button
                type="button"
                onClick={onClearDocIds}
                className="inline-flex items-center gap-0.5 text-[11px] text-[hsl(var(--muted-foreground))] hover:text-[hsl(var(--foreground))] cursor-pointer"
                title="Clear document filter"
              >
                <X className="h-3 w-3" />
                Clear
              </button>
            )}
          </div>
          <button
            type="button"
            onClick={onToggleDocSelector}
            className="shrink-0 font-medium text-[hsl(var(--primary))] hover:underline focus-ring rounded-[var(--radius-sm)] px-1.5 py-0.5 cursor-pointer"
          >
            {showDocSelector ? 'Done' : 'Filter by Document'}
          </button>
        </div>
      )}

      {/* Document Selector Drawer */}
      {showDocSelector && documents && (
        <div className="max-h-36 overflow-y-auto border-b border-[hsl(var(--border))] bg-[hsl(var(--muted))]/40 p-3">
          <p className="mb-2 text-xs font-medium text-[hsl(var(--muted-foreground))]">
            Restrict retrieval to specific documents:
          </p>
          <div className="flex flex-wrap gap-1.5">
            {documents.map((d) => {
              const isSelected = selectedDocIds.includes(d.id);
              return (
                <button
                  key={d.id}
                  type="button"
                  onClick={() => onToggleDocId(d.id)}
                  aria-pressed={isSelected}
                  className={cn(
                    'rounded-[var(--radius-sm)] border px-2.5 py-1 text-xs transition-colors focus-ring cursor-pointer',
                    isSelected
                      ? 'border-[hsl(var(--primary))] bg-[hsl(var(--primary))]/10 text-[hsl(var(--primary))] font-medium'
                      : 'border-[hsl(var(--border))] bg-[hsl(var(--card))] text-[hsl(var(--muted-foreground))] hover:text-[hsl(var(--foreground))]'
                  )}
                >
                  {d.displayName || d.originalName}
                </button>
              );
            })}
          </div>
        </div>
      )}

      {/* Input Form */}
      <form onSubmit={onSend} className="flex items-end gap-2 p-3">
        <textarea
          ref={textareaRef}
          value={value}
          onChange={(e) => onChange(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && !e.shiftKey) {
              e.preventDefault();
              onSend();
            }
          }}
          placeholder="Ask a question about your documents... (Enter to send, Shift+Enter for newline)"
          rows={1}
          disabled={isStreaming}
          aria-label="Message input"
          className="flex-1 resize-none rounded-[var(--radius-lg)] border border-[hsl(var(--input))] bg-[hsl(var(--background))] px-3.5 py-2.5 text-sm text-[hsl(var(--foreground))] placeholder:text-[hsl(var(--muted-foreground))] focus:border-[hsl(var(--ring))] focus:outline-hidden focus:ring-2 focus:ring-[hsl(var(--ring))]/20 disabled:opacity-50"
        />
        <button
          type="submit"
          disabled={!value.trim() || isStreaming}
          aria-label={isStreaming ? 'Generating response' : 'Send message'}
          className="flex h-10 w-10 shrink-0 items-center justify-center rounded-[var(--radius-lg)] bg-[hsl(var(--primary))] text-[hsl(var(--primary-foreground))] shadow-[var(--shadow-xs)] hover:opacity-90 disabled:opacity-40 transition-opacity focus-ring cursor-pointer"
        >
          {isStreaming ? (
            <Loader2 className="h-4 w-4 animate-spin" />
          ) : (
            <Send className="h-4 w-4" />
          )}
        </button>
      </form>
    </div>
  );
}
