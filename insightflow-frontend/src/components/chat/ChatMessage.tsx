import React from 'react';
import ReactMarkdown from 'react-markdown';
import { motion } from 'framer-motion';
import { AlertCircle, RefreshCw } from 'lucide-react';
import { CopyButton, Button } from '@/components/ui';
import { CitationPanel } from './CitationPanel';
import { cn } from '@/lib/utils';
import type { Message } from '@/types';

export interface ChatMessageProps {
  message: Message;
  onRetry?: () => void;
}

function CodeBlock({
  className,
  children,
}: {
  className?: string;
  children: React.ReactNode;
}) {
  const match = /language-(\w+)/.exec(className || '');
  const language = match ? match[1] : '';
  const codeString = String(children).replace(/\n$/, '');

  return (
    <div className="my-3 overflow-hidden rounded-[var(--radius)] border border-[hsl(var(--border))] bg-[hsl(var(--muted))]/60">
      <div className="flex items-center justify-between border-b border-[hsl(var(--border))] bg-[hsl(var(--muted))] px-3 py-1.5">
        <span className="text-[11px] font-mono font-medium uppercase text-[hsl(var(--muted-foreground))]">
          {language || 'code'}
        </span>
        <CopyButton text={codeString} label="Copy" />
      </div>
      <pre className="!m-0 !border-0 !bg-transparent p-3 overflow-x-auto text-xs leading-relaxed">
        <code className={className}>{children}</code>
      </pre>
    </div>
  );
}

export const markdownComponents = {
  pre: ({ children }: { children?: React.ReactNode }) => <>{children}</>,
  code: ({
    className,
    children,
    ...props
  }: React.HTMLAttributes<HTMLElement> & { className?: string; children?: React.ReactNode }) => {
    const isBlock = Boolean(className) || String(children).includes('\n');
    if (isBlock) {
      return <CodeBlock className={className}>{children}</CodeBlock>;
    }
    return (
      <code className={className} {...props}>
        {children}
      </code>
    );
  },
};

export function ChatMessage({ message, onRetry }: ChatMessageProps) {
  const isUser = message.role === 'user';
  const isFailed = message.status === 'failed';

  return (
    <motion.div
      initial={{ opacity: 0, y: 6 }}
      animate={{ opacity: 1, y: 0 }}
      transition={{ duration: 0.16, ease: 'easeOut' }}
      className={cn('flex flex-col', isUser ? 'items-end' : 'items-start')}
    >
      <div
        className={cn(
          'max-w-[90%] sm:max-w-2xl rounded-2xl px-4 py-3 text-sm shadow-[var(--shadow-xs)]',
          isUser
            ? 'bg-[hsl(var(--primary))] text-[hsl(var(--primary-foreground))] rounded-br-sm'
            : isFailed
            ? 'border border-red-500/30 bg-red-500/10 text-[hsl(var(--foreground))] rounded-bl-sm'
            : 'border border-[hsl(var(--border))] bg-[hsl(var(--card))] text-[hsl(var(--card-foreground))] rounded-bl-sm'
        )}
      >
        {isUser ? (
          <p className="whitespace-pre-wrap break-words leading-relaxed">{message.content}</p>
        ) : isFailed ? (
          <div className="flex items-start gap-2.5">
            <AlertCircle className="h-4 w-4 shrink-0 text-[hsl(var(--destructive))] mt-0.5" />
            <div className="space-y-2">
              <p className="text-sm text-[hsl(var(--foreground))]">
                {message.content || 'Failed to generate a response.'}
              </p>
              {onRetry && (
                <Button variant="outline" size="sm" onClick={onRetry}>
                  <RefreshCw className="h-3.5 w-3.5" />
                  Retry
                </Button>
              )}
            </div>
          </div>
        ) : (
          <div className="prose dark:prose-invert max-w-none text-sm leading-relaxed break-words overflow-x-auto">
            <ReactMarkdown components={markdownComponents}>{message.content}</ReactMarkdown>
          </div>
        )}
      </div>

      {/* Assistant actions & citations */}
      {!isUser && !isFailed && message.content && (
        <div className="mt-1.5 flex flex-col items-start w-full max-w-2xl">
          <div className="flex items-center gap-2">
            <CopyButton text={message.content} label="Copy response" />
          </div>
          {message.citations && message.citations.length > 0 && (
            <CitationPanel citations={message.citations} />
          )}
        </div>
      )}
    </motion.div>
  );
}
