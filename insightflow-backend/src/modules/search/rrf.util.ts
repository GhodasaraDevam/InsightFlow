export interface RRFCandidateItem {
  chunkId: string;
  documentId?: string;
  chunkIndex?: number;
}

export interface RRFOptions {
  /**
   * Rank constant k (default: 60).
   * Must be a positive finite number.
   */
  k?: number;
}

export interface RRFScoreContribution {
  vectorRank?: number;
  lexicalRank?: number;
  vectorContribution?: number;
  lexicalContribution?: number;
}

export interface RRFResult<T extends RRFCandidateItem> {
  item: T;
  score: number;
  ranks: RRFScoreContribution;
}

/**
 * Pure Reciprocal Rank Fusion (RRF) implementation.
 *
 * Combines two ranked lists (e.g. vector search and lexical BM25 search) using:
 *   RRF(d) = sum_{c in channels} 1 / (k + rank_c(d))
 *
 * where rank_c(d) is the one-based rank of candidate d in channel c.
 *
 * Requirements:
 * - 1-based ranks (1, 2, ...).
 * - Deduplicates by authoritative chunkId; if a candidate appears multiple times
 *   within a single channel, its best (lowest 1-based) rank in that channel is used.
 * - Supports candidates appearing in one or both channels.
 * - Deterministic tie-breaking:
 *     1. Primary: fused score descending
 *     2. Secondary: documentId ascending (lexicographical)
 *     3. Tertiary: chunkIndex ascending (numerical)
 *     4. Quaternary: chunkId ascending (lexicographical)
 * - Independent of MongoDB, database drivers, or external network services.
 */
export function reciprocalRankFusion<T extends RRFCandidateItem>(
  vectorList: T[],
  lexicalList: T[],
  options: RRFOptions = {}
): RRFResult<T>[] {
  const k = options.k ?? 60;
  if (typeof k !== "number" || !Number.isFinite(k) || k <= 0) {
    throw new Error(`RRF: rank constant k must be a positive number, received ${k}`);
  }

  // Deduplicate and record best 1-based rank in vectorList
  const vectorRanks = new Map<string, { rank: number; item: T }>();
  let vRank = 1;
  for (const item of vectorList) {
    if (!item || typeof item.chunkId !== "string" || item.chunkId.trim().length === 0) {
      continue;
    }
    const id = item.chunkId.trim();
    if (!vectorRanks.has(id)) {
      vectorRanks.set(id, { rank: vRank, item });
      vRank++;
    }
  }

  // Deduplicate and record best 1-based rank in lexicalList
  const lexicalRanks = new Map<string, { rank: number; item: T }>();
  let lRank = 1;
  for (const item of lexicalList) {
    if (!item || typeof item.chunkId !== "string" || item.chunkId.trim().length === 0) {
      continue;
    }
    const id = item.chunkId.trim();
    if (!lexicalRanks.has(id)) {
      lexicalRanks.set(id, { rank: lRank, item });
      lRank++;
    }
  }

  // Union of all candidate chunk IDs
  const allChunkIds = new Set<string>([
    ...vectorRanks.keys(),
    ...lexicalRanks.keys(),
  ]);

  const fused: RRFResult<T>[] = [];

  for (const chunkId of allChunkIds) {
    const vEntry = vectorRanks.get(chunkId);
    const lEntry = lexicalRanks.get(chunkId);

    const vRankNum = vEntry?.rank;
    const lRankNum = lEntry?.rank;

    const vContrib = vRankNum !== undefined ? 1 / (k + vRankNum) : 0;
    const lContrib = lRankNum !== undefined ? 1 / (k + lRankNum) : 0;
    const score = vContrib + lContrib;

    // Prefer vector item if present (carries embedding metadata), otherwise lexical item
    const baseItem = vEntry ? vEntry.item : lEntry!.item;

    fused.push({
      item: baseItem,
      score,
      ranks: {
        vectorRank: vRankNum,
        lexicalRank: lRankNum,
        vectorContribution: vContrib > 0 ? vContrib : undefined,
        lexicalContribution: lContrib > 0 ? lContrib : undefined,
      },
    });
  }

  // Deterministic tie-breaking sort
  fused.sort((a, b) => {
    if (b.score !== a.score) {
      return b.score - a.score;
    }
    const docA = a.item.documentId ?? "";
    const docB = b.item.documentId ?? "";
    const docCmp = docA.localeCompare(docB);
    if (docCmp !== 0) return docCmp;

    const idxA = a.item.chunkIndex ?? 0;
    const idxB = b.item.chunkIndex ?? 0;
    if (idxA !== idxB) {
      return idxA - idxB;
    }

    return a.item.chunkId.localeCompare(b.item.chunkId);
  });

  return fused;
}
