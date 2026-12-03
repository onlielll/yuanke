const CODE_REGEX = /\b([A-Za-z]{2,6}\d{3,4}[A-Za-z0-9]{0,4})\b/g;

function normalizeFullwidthAscii(text: string): string {
  return text.replace(/[\uFF01-\uFF5E]/g, (ch) =>
    String.fromCharCode(ch.charCodeAt(0) - 0xfee0)
  );
}

/**
 * Lightweight client-side preview extractor matching the Rust parser rules
 * so users see instant feedback while pasting timetable text.
 */
export function previewExtractCourseCodes(rawText: string): string[] {
  const normalized = normalizeFullwidthAscii(rawText);
  const set = new Set<string>();
  for (const match of normalized.matchAll(CODE_REGEX)) {
    const token = match[1].toUpperCase();
    // Skip common year-like or non-course tokens
    if (/^(UTF|ISO|HTTP|HTML|XLSX|DOCX)\d+$/.test(token)) continue;
    set.add(token);
  }
  return Array.from(set).sort();
}
