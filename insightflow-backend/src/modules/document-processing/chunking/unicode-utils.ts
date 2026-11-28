/**
 * Unicode-aware text utilities using Unicode code points and grapheme clusters.
 * Ensures metrics and slicing do not rely on raw JavaScript UTF-16 code units (.length).
 */

const graphemeSegmenter = new Intl.Segmenter(undefined, { granularity: "grapheme" });

/**
 * Counts the exact number of Unicode code points in a string.
 * Treats surrogate pairs as a single code point (unlike string.length).
 */
export function countCodePoints(text: string): number {
  if (!text) {
    return 0;
  }
  let count = 0;
  for (const _ of text) {
    count++;
  }
  return count;
}

/**
 * Slices a string based on Unicode code-point indices [start, end).
 */
export function sliceByCodePoints(text: string, start: number, end?: number): string {
  if (!text) {
    return "";
  }
  const codePoints = Array.from(text);
  return codePoints.slice(start, end).join("");
}

/**
 * Segments text into user-perceived characters (grapheme clusters).
 * Prevents splitting combining marks or multi-codepoint emojis (e.g. 👨‍👩‍👧‍👦, é).
 */
export function segmentGraphemes(text: string): string[] {
  if (!text) {
    return [];
  }
  const segments: string[] = [];
  for (const { segment } of graphemeSegmenter.segment(text)) {
    segments.push(segment);
  }
  return segments;
}

/**
 * Fallback handler for pathological grapheme clusters (e.g. Zalgo text or massive
 * combining mark sequences) that exceed the hard maximum chunk size.
 * Slices the cluster strictly at maxCodePoints boundaries without throwing or corrupting.
 */
export function splitPathologicalGrapheme(grapheme: string, maxCodePoints: number): string[] {
  const total = countCodePoints(grapheme);
  if (total <= maxCodePoints) {
    return [grapheme];
  }
  const parts: string[] = [];
  for (let i = 0; i < total; i += maxCodePoints) {
    parts.push(sliceByCodePoints(grapheme, i, i + maxCodePoints));
  }
  return parts;
}
