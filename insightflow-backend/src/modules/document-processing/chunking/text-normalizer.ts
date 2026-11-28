import type { ExtractedPageInput } from "./document-chunker.types.js";
import { countCodePoints } from "./unicode-utils.js";

export interface NormalizedPage {
  pageNumber: number;
  text: string;
  codePointCount: number;
  originalText: string;
  normToOrigStartMap: number[];
  normToOrigEndMap: number[];
}

function isHorizontalWhitespace(ch: string): boolean {
  return (
    ch === " " ||
    ch === "\t" ||
    ch === "\u00A0" ||
    (ch !== "\n" && ch !== "\r" && /^\s$/.test(ch))
  );
}

/**
 * Normalizes text and tracks an exact 1-to-1 span mapping from each normalized code point
 * to its original source code-point interval [origStart, origEnd) in unnormalized text.
 *
 * Guarantees:
 * 1. Collapsed horizontal spaces ("A   B" -> "A B"): the space's raw interval covers all original spaces.
 * 2. Normalized line breaks ("A\r\nB" -> "A\nB"): the newline's raw interval covers both CR and LF.
 * 3. Leading and trailing whitespace trimming: offsets strictly identify actual retained content.
 * 4. Repeated blank lines & tabs: mapping is strictly monotonic and contiguous.
 * 5. Boundaries immediately before/after collapsed whitespace: adjacent spans neither omit nor misattribute characters.
 */
export function normalizeTextWithMap(text: string): {
  text: string;
  startMap: number[];
  endMap: number[];
} {
  if (!text) {
    return { text: "", startMap: [], endMap: [] };
  }
  const origCPs = Array.from(text);
  const total = origCPs.length;
  const normChars: string[] = [];
  const startMap: number[] = [];
  const endMap: number[] = [];
  let p = 0;

  // Skip leading whitespace of document
  while (p < total && /^\s$/.test(origCPs[p])) {
    p++;
  }

  while (p < total) {
    const ch = origCPs[p];
    if (isHorizontalWhitespace(ch) || ch === "\r" || ch === "\n") {
      const wsStart = p;
      let lineBreaks = 0;
      let midBreakPos = -1;

      while (p < total && /^\s$/.test(origCPs[p])) {
        if (origCPs[p] === "\r" && p + 1 < total && origCPs[p + 1] === "\n") {
          lineBreaks++;
          p += 2;
          if (lineBreaks === 1) {
            midBreakPos = p;
          }
        } else if (origCPs[p] === "\n" || origCPs[p] === "\r") {
          lineBreaks++;
          p++;
          if (lineBreaks === 1) {
            midBreakPos = p;
          }
        } else {
          p++;
        }
      }
      const wsEnd = p;

      // If at end of document, trailing whitespace is discarded
      if (p >= total) {
        break;
      }

      if (lineBreaks >= 2) {
        normChars.push("\n", "\n");
        const splitPoint = midBreakPos !== -1 ? midBreakPos : Math.floor((wsStart + wsEnd) / 2);
        startMap.push(wsStart, splitPoint);
        endMap.push(splitPoint, wsEnd);
      } else if (lineBreaks === 1) {
        normChars.push("\n");
        startMap.push(wsStart);
        endMap.push(wsEnd);
      } else {
        // Pure horizontal whitespace between tokens on same line
        normChars.push(" ");
        startMap.push(wsStart);
        endMap.push(wsEnd);
      }
    } else {
      normChars.push(ch);
      startMap.push(p);
      endMap.push(p + 1);
      p++;
    }
  }

  return { text: normChars.join(""), startMap, endMap };
}

/**
 * Normalizes text consistently:
 * 1. Line endings: \r\n and \r normalized to \n.
 * 2. Horizontal whitespace: consecutive spaces and tabs collapsed to a single space per line; line ends trimmed.
 * 3. Blank lines: 3 or more consecutive newlines collapsed to \n\n, preserving distinct paragraph boundaries.
 * 4. Outer boundaries: leading and trailing whitespace trimmed.
 */
export function normalizeText(text: string): string {
  return normalizeTextWithMap(text).text;
}

/**
 * Normalizes all pages in order, preserving original page numbers, raw text, and code-point offset maps.
 */
export function normalizePages(pages: ExtractedPageInput[]): NormalizedPage[] {
  if (!pages || !Array.isArray(pages)) {
    return [];
  }
  return pages.map((page) => {
    const rawText = page.text ?? "";
    const { text, startMap, endMap } = normalizeTextWithMap(rawText);
    return {
      pageNumber: page.pageNumber,
      text,
      codePointCount: countCodePoints(text),
      originalText: rawText,
      normToOrigStartMap: startMap,
      normToOrigEndMap: endMap,
    };
  });
}
