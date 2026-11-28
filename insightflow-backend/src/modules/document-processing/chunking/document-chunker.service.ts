import { Types } from "mongoose";
import {
  type ChunkingInput,
  type ChunkOutput,
  type ChunkingConfig,
  type PageSpan,
  ChunkingValidationError,
  ChunkOutputLimitExceededError,
  DEFAULT_CHUNKING_CONFIG,
  DEFAULT_CHUNKER_VERSION,
} from "./document-chunker.types.js";
import { countCodePoints, sliceByCodePoints } from "./unicode-utils.js";
import { normalizePages, type NormalizedPage } from "./text-normalizer.js";
import { splitPageIntoUnits, type SemanticUnit } from "./semantic-splitter.js";

/**
 * Calculates the exact Unicode code-point length of the text formed by a sequence of units.
 * Exactly matches countCodePoints(buildChunkText(units)).
 */
function measureUnitsLength(units: SemanticUnit[]): number {
  if (units.length === 0) {
    return 0;
  }
  const pageRanges = new Map<number, { start: number; end: number }>();
  for (const u of units) {
    const existing = pageRanges.get(u.pageNumber);
    if (!existing) {
      pageRanges.set(u.pageNumber, { start: u.startOffset, end: u.endOffset });
    } else {
      existing.end = u.endOffset;
    }
  }

  let total = 0;
  for (const { start, end } of pageRanges.values()) {
    total += end - start;
  }
  total += (pageRanges.size - 1) * 2; // \n\n between pages
  return total;
}

/**
 * Validates and resolves the chunking configuration.
 */
function resolveAndValidateConfig(partial?: Partial<ChunkingConfig>): ChunkingConfig {
  const config: ChunkingConfig = {
    ...DEFAULT_CHUNKING_CONFIG,
    ...partial,
  };

  if (typeof config.targetSizeChars !== "number" || config.targetSizeChars <= 0) {
    throw new ChunkingValidationError(
      `targetSizeChars must be a positive integer, received: ${config.targetSizeChars}`
    );
  }
  if (typeof config.overlapChars !== "number" || config.overlapChars < 0) {
    throw new ChunkingValidationError(
      `overlapChars must be a non-negative integer, received: ${config.overlapChars}`
    );
  }
  if (typeof config.maxSizeChars !== "number" || config.maxSizeChars <= 0) {
    throw new ChunkingValidationError(
      `maxSizeChars must be a positive integer, received: ${config.maxSizeChars}`
    );
  }
  if (typeof config.minSizeChars !== "number" || config.minSizeChars <= 0) {
    throw new ChunkingValidationError(
      `minSizeChars must be a positive integer, received: ${config.minSizeChars}`
    );
  }

  if (config.overlapChars >= config.targetSizeChars) {
    throw new ChunkingValidationError(
      `overlapChars (${config.overlapChars}) must be strictly less than targetSizeChars (${config.targetSizeChars})`
    );
  }
  if (config.minSizeChars > config.targetSizeChars) {
    throw new ChunkingValidationError(
      `minSizeChars (${config.minSizeChars}) cannot exceed targetSizeChars (${config.targetSizeChars})`
    );
  }
  if (config.targetSizeChars > config.maxSizeChars) {
    throw new ChunkingValidationError(
      `targetSizeChars (${config.targetSizeChars}) cannot exceed maxSizeChars (${config.maxSizeChars})`
    );
  }

  const maxOutputChunks = config.maxOutputChunks ?? 15000;
  if (typeof maxOutputChunks !== "number" || maxOutputChunks <= 0 || !Number.isInteger(maxOutputChunks)) {
    throw new ChunkingValidationError(
      `maxOutputChunks must be a positive integer, received: ${config.maxOutputChunks}`
    );
  }
  config.maxOutputChunks = maxOutputChunks;

  return config;
}

/**
 * Validates the core input contracts for document chunking.
 */
function validateInput(input: ChunkingInput): {
  userId: Types.ObjectId;
  documentId: Types.ObjectId;
  extractionId: Types.ObjectId;
  extractionVersion: number;
  generationId: string;
} {
  if (!input.userId || !Types.ObjectId.isValid(input.userId)) {
    throw new ChunkingValidationError(`Invalid or missing userId: ${String(input.userId)}`);
  }
  if (!input.documentId || !Types.ObjectId.isValid(input.documentId)) {
    throw new ChunkingValidationError(`Invalid or missing documentId: ${String(input.documentId)}`);
  }
  if (!input.extractionId || !Types.ObjectId.isValid(input.extractionId)) {
    throw new ChunkingValidationError(`Invalid or missing extractionId: ${String(input.extractionId)}`);
  }

  if (
    typeof input.generationId !== "string" ||
    input.generationId.trim().length === 0
  ) {
    throw new ChunkingValidationError(
      `generationId must be a non-empty string, received: ${JSON.stringify(input.generationId)}`
    );
  }

  if (
    typeof input.extractionVersion !== "number" ||
    !Number.isInteger(input.extractionVersion) ||
    input.extractionVersion < 1
  ) {
    throw new ChunkingValidationError(
      `extractionVersion must be an integer >= 1, received: ${input.extractionVersion}`
    );
  }

  if (!Array.isArray(input.pages)) {
    throw new ChunkingValidationError(`pages must be an array, received: ${typeof input.pages}`);
  }

  return {
    userId: new Types.ObjectId(input.userId),
    documentId: new Types.ObjectId(input.documentId),
    extractionId: new Types.ObjectId(input.extractionId),
    extractionVersion: input.extractionVersion,
    generationId: input.generationId.trim(),
  };
}

/**
 * Builds a structured ChunkOutput from a list of semantic units.
 */
function buildChunkFromUnits(
  units: SemanticUnit[],
  pagesMap: Map<number, string>,
  pageStartMaps: Map<number, number[]>,
  pageEndMaps: Map<number, number[]>,
  metadata: {
    userId: Types.ObjectId;
    documentId: Types.ObjectId;
    extractionId: Types.ObjectId;
    extractionVersion: number;
    generationId: string;
    chunkerVersion: string;
    chunkIndex: number;
  }
): ChunkOutput {
  const pageUnitsMap = new Map<number, SemanticUnit[]>();
  for (const u of units) {
    let list = pageUnitsMap.get(u.pageNumber);
    if (!list) {
      list = [];
      pageUnitsMap.set(u.pageNumber, list);
    }
    list.push(u);
  }

  const pageSpans: PageSpan[] = [];
  const pageTexts: string[] = [];

  for (const [pageNum, pUnits] of pageUnitsMap.entries()) {
    const pageText = pagesMap.get(pageNum) ?? "";
    const startOffset = pUnits[0].startOffset;
    const endOffset = pUnits[pUnits.length - 1].endOffset;
    const startMap = pageStartMaps.get(pageNum);
    const endMap = pageEndMaps.get(pageNum);

    let originalStartOffset: number | undefined;
    let originalEndOffset: number | undefined;

    if (startMap && endMap && startMap.length > 0) {
      originalStartOffset =
        startOffset < startMap.length ? startMap[startOffset] : startOffset;
      originalEndOffset =
        endOffset > 0 && endOffset - 1 < endMap.length
          ? endMap[endOffset - 1]
          : endOffset;
    }

    pageSpans.push({
      pageNumber: pageNum,
      startOffset,
      endOffset,
      originalStartOffset,
      originalEndOffset,
    });
    const spanText = sliceByCodePoints(pageText, startOffset, endOffset);
    pageTexts.push(spanText);
  }

  const fullText = pageTexts.join("\n\n");
  const characterCount = countCodePoints(fullText);
  const pageStart = pageSpans[0].pageNumber;
  const pageEnd = pageSpans[pageSpans.length - 1].pageNumber;
  const startOffset = pageSpans[0].startOffset;
  const endOffset = pageSpans[pageSpans.length - 1].endOffset;
  const originalStartOffset = pageSpans[0].originalStartOffset;
  const originalEndOffset = pageSpans[pageSpans.length - 1].originalEndOffset;

  return {
    userId: metadata.userId,
    documentId: metadata.documentId,
    extractionId: metadata.extractionId,
    extractionVersion: metadata.extractionVersion,
    generationId: metadata.generationId,
    chunkIndex: metadata.chunkIndex,
    text: fullText,
    content: fullText,
    pageStart,
    pageEnd,
    startOffset,
    endOffset,
    originalStartOffset,
    originalEndOffset,
    chunkerVersion: metadata.chunkerVersion,
    characterCount,
    metadata: {
      pageNumber: pageStart === pageEnd ? pageStart : pageStart,
      pageSpans,
    },
  };
}

/**
 * Pure, deterministic document chunking algorithm.
 * Transforms extracted page content into ordered, metadata-rich chunk objects.
 */
export function chunkDocument(input: ChunkingInput): ChunkOutput[] {
  const { userId, documentId, extractionId, extractionVersion, generationId } = validateInput(input);
  const config = resolveAndValidateConfig(input.config);
  const chunkerVersion = input.chunkerVersion?.trim() || DEFAULT_CHUNKER_VERSION;

  // Normalize pages and filter out whitespace-only input
  const normalizedPages: NormalizedPage[] = normalizePages(input.pages);
  const pagesWithText = normalizedPages.filter((p) => p.codePointCount > 0);

  if (pagesWithText.length === 0) {
    return [];
  }

  const pagesMap = new Map<number, string>();
  const pageStartMaps = new Map<number, number[]>();
  const pageEndMaps = new Map<number, number[]>();
  for (const p of normalizedPages) {
    pagesMap.set(p.pageNumber, p.text);
    pageStartMaps.set(p.pageNumber, p.normToOrigStartMap);
    pageEndMaps.set(p.pageNumber, p.normToOrigEndMap);
  }

  // Decompose pages into atomic semantic units
  const allUnits: SemanticUnit[] = [];
  for (const page of pagesWithText) {
    const units = splitPageIntoUnits(page.pageNumber, page.text, config);
    allUnits.push(...units);
  }

  if (allUnits.length === 0) {
    return [];
  }

  // Assemble units into chunk windows
  interface ChunkRange {
    startIndex: number;
    endIndex: number;
  }
  const chunkRanges: ChunkRange[] = [];

  let currentUnitIndex = 0;
  while (currentUnitIndex < allUnits.length) {
    let lastUnitIndex = currentUnitIndex;

    for (let i = currentUnitIndex + 1; i < allUnits.length; i++) {
      const candidateUnits = allUnits.slice(currentUnitIndex, i + 1);
      const candidateLen = measureUnitsLength(candidateUnits);

      if (candidateLen > config.maxSizeChars) {
        // Hard ceiling reached: cannot add allUnits[i]
        break;
      }

      const currentLen = measureUnitsLength(allUnits.slice(currentUnitIndex, lastUnitIndex + 1));
      if (currentLen < config.targetSizeChars) {
        lastUnitIndex = i;
      } else {
        // Target size already reached; stop at current semantic unit boundary
        break;
      }
    }

    // Early provisional guard: permits at most one extra provisional range (maxOutputChunks + 1)
    // for the final trailing undersized merge. If chunkRanges already holds (maxOutputChunks + 1),
    // pushing this next range would produce (maxOutputChunks + 2) ranges. Even after a merge,
    // the final count would be (maxOutputChunks + 1) > maxOutputChunks.
    if (chunkRanges.length >= (config.maxOutputChunks ?? 15000) + 1) {
      throw new ChunkOutputLimitExceededError(
        `Document chunk count exceeded maximum allowed limit of ${config.maxOutputChunks} chunks`
      );
    }

    chunkRanges.push({
      startIndex: currentUnitIndex,
      endIndex: lastUnitIndex,
    });

    if (lastUnitIndex === allUnits.length - 1) {
      break;
    }

    // Determine overlap starting point for next chunk
    let nextStartUnitIndex = lastUnitIndex + 1; // Default: no overlap, forward progress guaranteed

    if (config.overlapChars > 0) {
      for (let cand = lastUnitIndex; cand > currentUnitIndex; cand--) {
        const overlapUnits = allUnits.slice(cand, lastUnitIndex + 1);
        if (measureUnitsLength(overlapUnits) <= config.overlapChars) {
          nextStartUnitIndex = cand;
        } else {
          break;
        }
      }
    }

    currentUnitIndex = nextStartUnitIndex;
  }

  // Final undersized chunk merge check
  if (chunkRanges.length > 1) {
    const lastRange = chunkRanges[chunkRanges.length - 1];
    const prevRange = chunkRanges[chunkRanges.length - 2];

    const lastUnits = allUnits.slice(lastRange.startIndex, lastRange.endIndex + 1);
    const lastLen = measureUnitsLength(lastUnits);

    if (lastLen < config.minSizeChars) {
      const mergedUnits = allUnits.slice(prevRange.startIndex, lastRange.endIndex + 1);
      const mergedLen = measureUnitsLength(mergedUnits);

      if (mergedLen <= config.maxSizeChars) {
        // Merge into previous chunk safely
        prevRange.endIndex = lastRange.endIndex;
        chunkRanges.pop();
      }
    }
  }

  // Authoritative post-merge guard: verified on true final chunk count before allocating ChunkOutput[]
  if (chunkRanges.length > (config.maxOutputChunks ?? 15000)) {
    throw new ChunkOutputLimitExceededError(
      `Document chunk count exceeded maximum allowed limit of ${config.maxOutputChunks} chunks`
    );
  }

  // Build final ChunkOutput array
  return chunkRanges.map((range, chunkIndex) => {
    const units = allUnits.slice(range.startIndex, range.endIndex + 1);
    return buildChunkFromUnits(units, pagesMap, pageStartMaps, pageEndMaps, {
      userId,
      documentId,
      extractionId,
      extractionVersion,
      generationId,
      chunkerVersion,
      chunkIndex,
    });
  });
}

/**
 * Generator variant of chunkDocument for streaming chunk delivery.
 *
 * NOTE: Currently evaluates chunkDocument in full before yielding chunks.
 * This is an intentional design constraint because final undersized chunk merging
 * (minSizeChars) requires inspecting the last chunk to decide whether to merge it into
 * the preceding chunk.
 */
export function* generateChunks(input: ChunkingInput): Generator<ChunkOutput> {
  const chunks = chunkDocument(input);
  for (const chunk of chunks) {
    yield chunk;
  }
}
