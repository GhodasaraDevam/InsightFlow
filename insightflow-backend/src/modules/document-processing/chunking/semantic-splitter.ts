import type { ChunkingConfig } from "./document-chunker.types.js";
import {
  countCodePoints,
  segmentGraphemes,
  splitPathologicalGrapheme,
} from "./unicode-utils.js";

export interface SemanticUnit {
  pageNumber: number;
  text: string;
  codePointCount: number;
  startOffset: number; // code-point offset in normalized page text
  endOffset: number;   // code-point offset in normalized page text
}

const sentenceSegmenter = new Intl.Segmenter(undefined, { granularity: "sentence" });
const wordSegmenter = new Intl.Segmenter(undefined, { granularity: "word" });

/**
 * Splits normalized page text into atomic semantic units according to boundary precedence:
 * 1. Paragraphs (separated by \n\n)
 * 2. Sentences (multilingual Intl.Segmenter)
 * 3. Words (multilingual Intl.Segmenter)
 * 4. Graphemes (multilingual Intl.Segmenter)
 * 5. Code-point slicing fallback for pathological oversized grapheme clusters
 *
 * Guarantees that:
 * - Every unit has accurate startOffset and endOffset code-point boundaries in the page.
 * - sliceByCodePoints(pageText, unit.startOffset, unit.endOffset) === unit.text.
 * - No unit exceeds config.maxSizeChars.
 */
export function splitPageIntoUnits(
  pageNumber: number,
  pageText: string,
  config: ChunkingConfig
): SemanticUnit[] {
  const codePoints = Array.from(pageText);
  const totalCodePoints = codePoints.length;
  if (totalCodePoints === 0) {
    return [];
  }

  const units: SemanticUnit[] = [];

  // Step 1: Scan for paragraph boundaries (\n\n)
  const paragraphRanges: Array<{ startCP: number; endCP: number }> = [];
  let pStart = 0;
  for (let i = 0; i < totalCodePoints; i++) {
    if (codePoints[i] === "\n" && i + 1 < totalCodePoints && codePoints[i + 1] === "\n") {
      if (i > pStart) {
        paragraphRanges.push({ startCP: pStart, endCP: i });
      }
      while (i < totalCodePoints && codePoints[i] === "\n") {
        i++;
      }
      pStart = i;
      i--;
    }
  }
  if (pStart < totalCodePoints) {
    paragraphRanges.push({ startCP: pStart, endCP: totalCodePoints });
  }

  // Step 2: Process each paragraph
  for (const { startCP: paraStartCP, endCP: paraEndCP } of paragraphRanges) {
    const paraLen = paraEndCP - paraStartCP;
    if (paraLen <= 0) continue;

    // Level 1: Paragraph boundary
    if (paraLen <= config.targetSizeChars) {
      units.push({
        pageNumber,
        text: codePoints.slice(paraStartCP, paraEndCP).join(""),
        codePointCount: paraLen,
        startOffset: paraStartCP,
        endOffset: paraEndCP,
      });
      continue;
    }

    // Level 2: Sentence boundaries within paragraph
    const paraText = codePoints.slice(paraStartCP, paraEndCP).join("");
    const sentenceSegments = Array.from(sentenceSegmenter.segment(paraText));

    let currentSentCP = 0;
    for (const sentSeg of sentenceSegments) {
      const rawSent = sentSeg.segment;
      const sentRawLen = countCodePoints(rawSent);
      const sentStartCPInPara = currentSentCP;
      currentSentCP += sentRawLen;

      if (!rawSent || rawSent.trim().length === 0) {
        continue;
      }

      const leadingWhitespace = rawSent.match(/^\s*/)?.[0] ?? "";
      const trimmedSent = rawSent.trim();
      const leadingWSCP = countCodePoints(leadingWhitespace);
      const sentContentCP = countCodePoints(trimmedSent);

      const sentStartCP = paraStartCP + sentStartCPInPara + leadingWSCP;
      const sentEndCP = sentStartCP + sentContentCP;
      const sentLen = sentEndCP - sentStartCP;

      if (sentLen <= config.targetSizeChars) {
        units.push({
          pageNumber,
          text: codePoints.slice(sentStartCP, sentEndCP).join(""),
          codePointCount: sentLen,
          startOffset: sentStartCP,
          endOffset: sentEndCP,
        });
        continue;
      }

      // Level 3: Word boundaries within long sentence
      const sentText = codePoints.slice(sentStartCP, sentEndCP).join("");
      const wordSegments = Array.from(wordSegmenter.segment(sentText));

      let groupStartCPInSent: number | null = null;
      let groupEndCPInSent = 0;

      const flushWordGroup = () => {
        if (groupStartCPInSent !== null && groupEndCPInSent > groupStartCPInSent) {
          const uStart = sentStartCP + groupStartCPInSent;
          let uEnd = sentStartCP + groupEndCPInSent;
          while (uEnd > uStart && /^\s$/.test(codePoints[uEnd - 1])) {
            uEnd--;
          }
          if (uEnd > uStart) {
            units.push({
              pageNumber,
              text: codePoints.slice(uStart, uEnd).join(""),
              codePointCount: uEnd - uStart,
              startOffset: uStart,
              endOffset: uEnd,
            });
          }
          groupStartCPInSent = null;
        }
      };

      let currentWordCP = 0;
      for (const wSeg of wordSegments) {
        const segRaw = wSeg.segment;
        const segLen = countCodePoints(segRaw);
        const segStartCP = currentWordCP;
        const segEndCP = segStartCP + segLen;
        currentWordCP += segLen;

        const isWhitespaceOnly = segRaw.trim().length === 0;

        // If it's pure whitespace and we have no active group, skip
        if (isWhitespaceOnly && groupStartCPInSent === null) {
          continue;
        }

        // Check if single token exceeds target size
        if (!isWhitespaceOnly && segLen > config.targetSizeChars) {
          flushWordGroup();

          // Level 4: Grapheme clusters for oversized token
          const graphemes = segmentGraphemes(segRaw);
          let gGroupStartCP = segStartCP;
          let gGroupLen = 0;

          for (const grapheme of graphemes) {
            // Level 5: Fallback for pathological single grapheme cluster > maxSizeChars
            const graphemeParts = splitPathologicalGrapheme(grapheme, config.maxSizeChars);

            for (const part of graphemeParts) {
              const partLen = countCodePoints(part);
              if (gGroupLen > 0 && gGroupLen + partLen > config.targetSizeChars) {
                // Flush grapheme group
                const uStart = sentStartCP + gGroupStartCP;
                const uEnd = uStart + gGroupLen;
                units.push({
                  pageNumber,
                  text: codePoints.slice(uStart, uEnd).join(""),
                  codePointCount: gGroupLen,
                  startOffset: uStart,
                  endOffset: uEnd,
                });
                gGroupStartCP = gGroupStartCP + gGroupLen;
                gGroupLen = 0;
              }
              gGroupLen += partLen;
            }
          }

          if (gGroupLen > 0) {
            const uStart = sentStartCP + gGroupStartCP;
            const uEnd = uStart + gGroupLen;
            units.push({
              pageNumber,
              text: codePoints.slice(uStart, uEnd).join(""),
              codePointCount: gGroupLen,
              startOffset: uStart,
              endOffset: uEnd,
            });
          }
          continue;
        }

        // Try adding token to current group
        if (groupStartCPInSent === null) {
          groupStartCPInSent = segStartCP;
          groupEndCPInSent = segEndCP;
        } else {
          const candidateLen = segEndCP - groupStartCPInSent;
          if (candidateLen <= config.targetSizeChars) {
            groupEndCPInSent = segEndCP;
          } else {
            flushWordGroup();
            if (!isWhitespaceOnly) {
              groupStartCPInSent = segStartCP;
              groupEndCPInSent = segEndCP;
            }
          }
        }
      }

      flushWordGroup();
    }
  }

  return units;
}
