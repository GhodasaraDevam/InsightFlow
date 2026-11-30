import React, { useState } from 'react';
import { Link } from 'react-router-dom';
import { Search, FileText, AlertCircle, RefreshCw, ExternalLink } from 'lucide-react';
import { searchApi } from '@/services/api';
import { extractApiError } from '@/lib/utils';
import {
  Button,
  Card,
  Badge,
  Skeleton,
  EmptyState,
  TruncatedText,
} from '@/components/ui';
import type { SearchResult } from '@/types';
import toast from 'react-hot-toast';

export default function SearchPage() {
  const [query, setQuery] = useState('');
  const [mode, setMode] = useState<'hybrid' | 'vector'>('hybrid');
  const [rerank, setRerank] = useState(true);
  const [topK, setTopK] = useState(10);
  const [results, setResults] = useState<SearchResult[]>([]);
  const [isLoading, setIsLoading] = useState(false);
  const [searched, setSearched] = useState(false);
  const [searchError, setSearchError] = useState<string | null>(null);
  const [lastSearchMeta, setLastSearchMeta] = useState<{
    query: string;
    mode: 'hybrid' | 'vector';
    rerank: boolean;
  } | null>(null);

  const executeSearch = async () => {
    const trimmedQuery = query.trim();
    if (!trimmedQuery) return;

    setIsLoading(true);
    setSearched(true);
    setSearchError(null);
    setLastSearchMeta({ query: trimmedQuery, mode, rerank });

    try {
      const res = await searchApi.search({
        query: trimmedQuery,
        mode,
        rerank,
        topK,
      });
      setResults(res.data.data.results || []);
    } catch (err) {
      const msg = extractApiError(err);
      setSearchError(msg);
      toast.error(msg);
      setResults([]);
    } finally {
      setIsLoading(false);
    }
  };

  const handleSearch = (e: React.FormEvent) => {
    e.preventDefault();
    executeSearch();
  };

  return (
    <div className="mx-auto max-w-4xl space-y-6">
      {/* Search Header */}
      <div>
        <h2 className="text-xl font-bold tracking-tight text-[hsl(var(--foreground))] sm:text-2xl">
          Search Your Knowledge
        </h2>
        <p className="mt-0.5 text-sm text-[hsl(var(--muted-foreground))]">
          Find relevant information across your uploaded documents using intelligent semantic and hybrid search.
        </p>
      </div>

      {/* Search Form */}
      <form onSubmit={handleSearch} className="space-y-3">
        <div className="relative flex items-center">
          <Search
            className="pointer-events-none absolute left-4 h-4 w-4 text-[hsl(var(--muted-foreground))]"
            aria-hidden="true"
          />
          <input
            type="text"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="Search for concepts, questions, keywords, or information in your documents..."
            aria-label="Search query"
            className="block w-full rounded-[var(--radius-lg)] border border-[hsl(var(--input))] bg-[hsl(var(--card))] py-3 pl-11 pr-28 text-sm text-[hsl(var(--foreground))] placeholder:text-[hsl(var(--muted-foreground))] shadow-[var(--shadow-xs)] focus:border-[hsl(var(--ring))] focus:outline-hidden focus:ring-2 focus:ring-[hsl(var(--ring))]/20"
          />
          <div className="absolute right-2">
            <Button
              type="submit"
              variant="primary"
              size="sm"
              disabled={!query.trim()}
              isLoading={isLoading}
            >
              Search
            </Button>
          </div>
        </div>

        {/* Search Options */}
        <Card className="p-3.5 sm:px-4">
          <div className="flex flex-wrap items-center gap-x-6 gap-y-3 text-xs">
            <div className="flex items-center gap-3">
              <span className="font-medium text-[hsl(var(--foreground))]">Mode:</span>
              <label className="inline-flex items-center gap-1.5 cursor-pointer text-[hsl(var(--muted-foreground))] hover:text-[hsl(var(--foreground))]">
                <input
                  type="radio"
                  name="mode"
                  value="hybrid"
                  checked={mode === 'hybrid'}
                  onChange={() => setMode('hybrid')}
                  className="accent-[hsl(var(--primary))]"
                />
                Hybrid (BM25 + Vector)
              </label>
              <label className="inline-flex items-center gap-1.5 cursor-pointer text-[hsl(var(--muted-foreground))] hover:text-[hsl(var(--foreground))]">
                <input
                  type="radio"
                  name="mode"
                  value="vector"
                  checked={mode === 'vector'}
                  onChange={() => setMode('vector')}
                  className="accent-[hsl(var(--primary))]"
                />
                Vector Only
              </label>
            </div>

            <label className="inline-flex items-center gap-1.5 cursor-pointer">
              <input
                type="checkbox"
                checked={rerank}
                onChange={(e) => setRerank(e.target.checked)}
                className="rounded-sm accent-[hsl(var(--primary))]"
              />
              <span className="font-medium text-[hsl(var(--foreground))]">Apply Reranking</span>
            </label>

            <div className="flex items-center gap-2">
              <label htmlFor="top-k-select" className="font-medium text-[hsl(var(--foreground))]">
                Top Results:
              </label>
              <select
                id="top-k-select"
                value={topK}
                onChange={(e) => setTopK(Number(e.target.value))}
                className="rounded-[var(--radius-sm)] border border-[hsl(var(--input))] bg-[hsl(var(--background))] px-2 py-1 text-xs text-[hsl(var(--foreground))] focus-ring"
              >
                <option value={5}>5</option>
                <option value={10}>10</option>
                <option value={20}>20</option>
              </select>
            </div>
          </div>
        </Card>
      </form>

      {/* Results Section */}
      <div className="space-y-4">
        {isLoading ? (
          <div className="space-y-4">
            {[...Array(3)].map((_, i) => (
              <Card key={i} className="p-5 space-y-3">
                <div className="flex items-center justify-between">
                  <Skeleton className="h-4 w-48" />
                  <Skeleton className="h-5 w-24 rounded-full" />
                </div>
                <Skeleton className="h-16 w-full rounded-[var(--radius)]" />
              </Card>
            ))}
          </div>
        ) : searchError ? (
          <Card>
            <EmptyState
              icon={<AlertCircle className="h-6 w-6 text-[hsl(var(--destructive))]" />}
              title="Search failed"
              description={searchError}
              action={
                <Button variant="outline" size="sm" onClick={executeSearch}>
                  <RefreshCw className="h-3.5 w-3.5" />
                  Retry
                </Button>
              }
            />
          </Card>
        ) : !searched ? (
          <Card>
            <EmptyState
              icon={<Search className="h-6 w-6" />}
              title="Discover insights inside your documents"
              description="Enter a keyword, concept, or question above to locate matching passages and jump directly to their source documents."
            />
          </Card>
        ) : results.length === 0 ? (
          <Card>
            <EmptyState
              icon={<Search className="h-6 w-6" />}
              title="No matching passages found"
              description="Try broader keywords, rephrasing your question, or switching between Hybrid (Keyword + Semantic) and Semantic Vector modes."
            />
          </Card>
        ) : (
          <>
            <div className="flex flex-wrap items-center justify-between gap-2">
              <p className="text-xs font-medium text-[hsl(var(--muted-foreground))]">
                Showing {results.length} matching passage{results.length === 1 ? '' : 's'}
                {lastSearchMeta && (
                  <>
                    {' '}for &ldquo;{lastSearchMeta.query}&rdquo;
                  </>
                )}
              </p>
              {lastSearchMeta && (
                <div className="flex flex-wrap items-center gap-1.5">
                  <Badge variant="secondary">
                    {lastSearchMeta.mode === 'hybrid'
                      ? 'Hybrid Retrieval (Keyword + Semantic)'
                      : 'Semantic Vector Retrieval'}
                  </Badge>
                  {lastSearchMeta.rerank && (
                    <Badge variant="secondary">Reranked</Badge>
                  )}
                </div>
              )}
            </div>
            {results.map((r, idx) => (
              <Card key={r.chunkId || idx} className="p-5 space-y-3">
                <div className="flex flex-wrap items-start justify-between gap-3">
                  <div className="flex flex-wrap items-center gap-2 min-w-0 flex-1">
                    <FileText className="h-4 w-4 shrink-0 text-[hsl(var(--primary))]" />
                    <Link
                      to={`/documents/${r.documentId}`}
                      className="inline-flex items-center gap-1 text-sm font-semibold text-[hsl(var(--foreground))] hover:text-[hsl(var(--primary))] hover:underline min-w-0 max-w-full"
                    >
                      <TruncatedText text={r.documentName} interactive />
                      <ExternalLink className="h-3 w-3 shrink-0 opacity-60" />
                    </Link>
                    {r.pageStart !== undefined && r.pageStart !== null && (
                      <Badge variant="secondary">
                        Page {r.pageStart}
                        {r.pageEnd && r.pageEnd !== r.pageStart ? `–${r.pageEnd}` : ''}
                      </Badge>
                    )}
                    {typeof r.chunkIndex === 'number' && (
                      <Badge variant="secondary">Chunk #{r.chunkIndex + 1}</Badge>
                    )}
                  </div>

                  <div className="flex flex-wrap items-center gap-1.5 shrink-0">
                    {r.rerankScore !== undefined && (
                      <Badge variant="success">
                        Rerank: {(r.rerankScore * 100).toFixed(1)}%
                      </Badge>
                    )}
                    <Badge variant="default">Score: {r.score.toFixed(3)}</Badge>
                  </div>
                </div>

                {(r.section || r.heading) && (
                  <p className="text-xs font-medium text-[hsl(var(--muted-foreground))]">
                    Section: {r.section || r.heading}
                  </p>
                )}

                <p className="rounded-[var(--radius)] border border-[hsl(var(--border))] bg-[hsl(var(--muted))]/40 p-3.5 text-sm leading-relaxed text-[hsl(var(--foreground))]">
                  {r.text}
                </p>
              </Card>
            ))}
          </>
        )}
      </div>
    </div>
  );
}
