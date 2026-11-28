import { SearchError } from "./search.types.js";

export const DEFAULT_BM25_K1 = 1.2;
export const DEFAULT_BM25_B = 0.75;

/**
 * Standard English stop words set for optional lexical filtering.
 */
export const DEFAULT_STOP_WORDS: ReadonlySet<string> = new Set([
  "a", "about", "above", "after", "again", "against", "all", "am", "an", "and", "any", "are",
  "aren't", "as", "at", "be", "because", "been", "before", "being", "below", "between", "both",
  "but", "by", "can", "can't", "cannot", "could", "couldn't", "did", "didn't", "do", "does",
  "doesn't", "doing", "don't", "down", "during", "each", "few", "for", "from", "further", "had",
  "hadn't", "has", "hasn't", "have", "haven't", "having", "he", "he'd", "he'll", "he's", "her",
  "here", "here's", "hers", "herself", "him", "himself", "his", "how", "how's", "i", "i'd",
  "i'll", "i'm", "i've", "if", "in", "into", "is", "isn't", "it", "it's", "its", "itself",
  "just", "let's", "me", "more", "most", "mustn't", "my", "myself", "no", "nor", "not", "now",
  "of", "off", "on", "once", "only", "or", "other", "ought", "our", "ours", "ourselves", "out",
  "over", "own", "same", "shan't", "she", "she'd", "she'll", "she's", "should", "shouldn't",
  "so", "some", "such", "than", "that", "that's", "the", "their", "theirs", "them", "themselves",
  "then", "there", "there's", "these", "they", "they'd", "they'll", "they're", "they've", "this",
  "those", "through", "to", "too", "under", "until", "up", "very", "was", "wasn't", "we",
  "we'd", "we'll", "we're", "we've", "were", "weren't", "what", "what's", "when", "when's",
  "where", "where's", "which", "while", "who", "who's", "whom", "why", "why's", "will", "with",
  "won't", "would", "wouldn't", "you", "you'd", "you'll", "you're", "you've", "your", "yours",
  "yourself", "yourselves",
]);

export interface TokenizeOptions {
  /**
   * Whether to remove stop words from tokens (default: true).
   */
  removeStopWords?: boolean;
  /**
   * Custom stop words set to use if removeStopWords is true.
   */
  stopWords?: ReadonlySet<string>;
  /**
   * If true and all tokens are stop words, fallback to keeping all tokens
   * rather than returning an empty array (default: true).
   */
  preserveAllIfOnlyStopWords?: boolean;
}

/**
 * Tokenizes text with consistent lowercase normalization, Unicode NFKC normalization,
 * punctuation stripping, and configurable stop-word filtering.
 */
export function tokenize(text: string, options: TokenizeOptions = {}): string[] {
  if (!text || typeof text !== "string") {
    return [];
  }

  const removeStopWords = options.removeStopWords ?? true;
  const stopWords = options.stopWords ?? DEFAULT_STOP_WORDS;
  const preserveAllIfOnlyStopWords = options.preserveAllIfOnlyStopWords ?? true;

  // Unicode normalization & lowercase
  const normalized = text.normalize("NFKC").toLowerCase();

  // Split on any non-letter, non-digit Unicode characters
  const rawTokens = normalized
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim()
    .split(/\s+/)
    .filter((t) => t.length > 0);

  if (rawTokens.length === 0) {
    return [];
  }

  if (!removeStopWords) {
    return rawTokens;
  }

  const filtered = rawTokens.filter((token) => !stopWords.has(token));

  // If stop words removed everything, fallback to raw tokens if preserveAllIfOnlyStopWords is enabled
  if (filtered.length === 0 && preserveAllIfOnlyStopWords) {
    return rawTokens;
  }

  return filtered;
}

/**
 * Computes the Inverse Document Frequency (IDF) for a term using the standard Lucene non-negative BM25 formula:
 *   IDF(q) = ln(1 + (N - df + 0.5) / (df + 0.5))
 *
 * Guarantees IDF >= 0.0 for all inputs without negative score anomalies when df > N/2.
 */
export function computeBM25IDF(df: number, totalDocs: number): number {
  if (typeof df !== "number" || typeof totalDocs !== "number") {
    throw new SearchError("df and totalDocs must be numbers", 400);
  }
  if (!Number.isFinite(df) || !Number.isFinite(totalDocs)) {
    throw new SearchError("df and totalDocs must be finite numbers", 400);
  }
  if (totalDocs <= 0 || df <= 0) {
    return 0;
  }

  const clampedDf = Math.min(df, totalDocs);
  return Math.log(1 + (totalDocs - clampedDf + 0.5) / (clampedDf + 0.5));
}

/**
 * Computes BM25 score contribution for a single term in a document:
 *   Score(q, D) = IDF(q) * [f(q, D) * (k1 + 1)] / [f(q, D) + k1 * (1 - b + b * (|D| / avgdl))]
 */
export function computeTermBM25(
  tf: number,
  idf: number,
  docLen: number,
  avgDocLen: number,
  k1 = DEFAULT_BM25_K1,
  b = DEFAULT_BM25_B
): number {
  if (typeof tf !== "number" || typeof idf !== "number" || typeof docLen !== "number" || typeof avgDocLen !== "number") {
    throw new SearchError("BM25 inputs must be numbers", 400);
  }
  if (!Number.isFinite(tf) || !Number.isFinite(idf) || !Number.isFinite(docLen) || !Number.isFinite(avgDocLen)) {
    throw new SearchError("BM25 inputs must be finite numbers", 400);
  }
  if (k1 < 0) {
    throw new SearchError("BM25 parameter k1 must be non-negative", 400);
  }
  if (b < 0 || b > 1) {
    throw new SearchError("BM25 parameter b must be between 0.0 and 1.0", 400);
  }

  if (tf <= 0 || idf <= 0) {
    return 0;
  }

  const lenRatio = avgDocLen > 0 ? docLen / avgDocLen : 1;
  const numerator = tf * (k1 + 1);
  const denominator = tf + k1 * (1 - b + b * lenRatio);

  if (denominator <= 0) {
    return 0;
  }

  return idf * (numerator / denominator);
}

/**
 * Computes full BM25 score for a document against tokenized query terms:
 *   BM25(D, Q) = sum_{q in unique(Q)} Score(q, D)
 */
export function scoreDocumentBM25(
  queryTokens: string[],
  docTokens: string[],
  idfMap: Map<string, number>,
  avgDocLen: number,
  k1 = DEFAULT_BM25_K1,
  b = DEFAULT_BM25_B
): number {
  if (!Array.isArray(queryTokens) || !Array.isArray(docTokens)) {
    throw new SearchError("Query tokens and document tokens must be arrays", 400);
  }
  if (queryTokens.length === 0 || docTokens.length === 0) {
    return 0;
  }

  // Count term frequencies in document
  const tfMap = new Map<string, number>();
  for (const token of docTokens) {
    tfMap.set(token, (tfMap.get(token) ?? 0) + 1);
  }

  const docLen = docTokens.length;
  const uniqueQueryTerms = new Set(queryTokens);
  let totalScore = 0;

  for (const term of uniqueQueryTerms) {
    const tf = tfMap.get(term) ?? 0;
    if (tf > 0) {
      const idf = idfMap.get(term) ?? 0;
      if (idf > 0) {
        totalScore += computeTermBM25(tf, idf, docLen, avgDocLen, k1, b);
      }
    }
  }

  return totalScore;
}
