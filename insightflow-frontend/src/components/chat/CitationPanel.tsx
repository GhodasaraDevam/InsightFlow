import { useState } from 'react';
import { Link } from 'react-router-dom';
import { AnimatePresence, motion } from 'framer-motion';
import { BookOpen, ChevronDown, ChevronUp, FileText, ExternalLink } from 'lucide-react';
import { Badge, TruncatedText } from '@/components/ui';
import type { Citation } from '@/types';

export interface CitationPanelProps {
  citations: Citation[];
  defaultExpanded?: boolean;
}

export function CitationPanel({ citations, defaultExpanded = false }: CitationPanelProps) {
  const [expanded, setExpanded] = useState(defaultExpanded);

  if (!citations || citations.length === 0) return null;

  return (
    <div className="mt-2.5 w-full max-w-2xl">
      <button
        type="button"
        onClick={() => setExpanded((prev) => !prev)}
        aria-expanded={expanded}
        className="inline-flex items-center gap-1.5 rounded-[var(--radius-sm)] px-2 py-1 text-xs font-medium text-[hsl(var(--primary))] hover:bg-[hsl(var(--primary))]/10 transition-colors focus-ring cursor-pointer"
      >
        <BookOpen className="h-3.5 w-3.5" />
        <span>
          {citations.length} Source Citation{citations.length > 1 ? 's' : ''}
        </span>
        {expanded ? (
          <ChevronUp className="h-3.5 w-3.5" />
        ) : (
          <ChevronDown className="h-3.5 w-3.5" />
        )}
      </button>

      <AnimatePresence initial={false}>
        {expanded && (
          <motion.div
            initial={{ opacity: 0, height: 0 }}
            animate={{ opacity: 1, height: 'auto' }}
            exit={{ opacity: 0, height: 0 }}
            transition={{ duration: 0.18, ease: 'easeOut' }}
            className="overflow-hidden"
          >
            <div className="mt-2 space-y-2">
              {citations.map((cit, idx) => {
                const pageLabel =
                  cit.pageStart && cit.pageEnd && cit.pageEnd !== cit.pageStart
                    ? `Pages ${cit.pageStart}–${cit.pageEnd}`
                    : cit.pageStart
                    ? `Page ${cit.pageStart}`
                    : null;

                return (
                  <div
                    key={`${cit.chunkId || idx}`}
                    className="rounded-[var(--radius)] border border-[hsl(var(--border))] bg-[hsl(var(--muted))]/40 p-3 text-xs space-y-2"
                  >
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div className="flex items-center gap-2 min-w-0">
                        <Badge variant="default" className="shrink-0 font-mono text-[11px]">
                          {cit.sourceId || `S${idx + 1}`}
                        </Badge>
                        <Link
                          to={`/documents/${cit.documentId}`}
                          className="inline-flex items-center gap-1 font-medium text-[hsl(var(--foreground))] hover:text-[hsl(var(--primary))] hover:underline min-w-0 max-w-full"
                        >
                          <FileText className="h-3.5 w-3.5 shrink-0 text-[hsl(var(--muted-foreground))]" />
                          <TruncatedText text={cit.documentName} interactive />
                          <ExternalLink className="h-3 w-3 shrink-0 opacity-60" />
                        </Link>
                      </div>
                      {pageLabel && (
                        <Badge variant="secondary" className="shrink-0 text-[11px]">
                          {pageLabel}
                        </Badge>
                      )}
                    </div>

                    {(cit.section || cit.heading) && (
                      <p className="text-[11px] font-medium text-[hsl(var(--muted-foreground))]">
                        {cit.section || cit.heading}
                      </p>
                    )}

                    <blockquote className="rounded-[var(--radius-sm)] border border-[hsl(var(--border))] bg-[hsl(var(--card))] p-2.5 text-xs italic leading-relaxed text-[hsl(var(--muted-foreground))]">
                      "{cit.snippet}"
                    </blockquote>
                  </div>
                );
              })}
            </div>
          </motion.div>
        )}
      </AnimatePresence>
    </div>
  );
}
