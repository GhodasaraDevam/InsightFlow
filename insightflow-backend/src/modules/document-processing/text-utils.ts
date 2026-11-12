/**
 * Text analysis utilities for consistent word and character counting across formats.
 */

export const countCharacters = (text: string): number => {
  return text.length;
};

/**
 * Accurately measures text size in UTF-8 bytes rather than JavaScript UTF-16 code units.
 */
export const countUtf8Bytes = (text: string): number => {
  return Buffer.byteLength(text, "utf8");
};

/**
 * Reconstructs continuous full text from page records in strict sequential order.
 */
export const reconstructText = (
  pages: Array<{ pageNumber: number; text: string }>
): string => {
  if (!pages || pages.length === 0) {
    return "";
  }
  return [...pages]
    .sort((a, b) => a.pageNumber - b.pageNumber)
    .map((p) => p.text?.trim() ?? "")
    .filter((t) => t.length > 0)
    .join("\n\n");
};

export const countWords = (text: string): number => {
  const trimmed = text.trim();
  if (trimmed.length === 0) {
    return 0;
  }
  return trimmed.split(/\s+/).filter(Boolean).length;
};

export const hasMeaningfulText = (text: string): boolean => {
  // Strip whitespace and common zero-width/control characters
  const stripped = text.replace(/[\s\u200B-\u200D\uFEFF]/g, "");
  return stripped.length > 0;
};

