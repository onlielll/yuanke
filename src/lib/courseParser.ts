const CODE_REGEX = /\b([A-Za-z]{2,6}\d{3,4}[A-Za-z0-9]{0,4})\b/g;

/**
 * Lightweight client-side preview extractor matching the Rust parser rules
 * so users see instant feedback while pasting timetable text.
 */
export function previewExtractCourseCodes(rawText: string): string[] {
  const set = new Set<string>();
  for (const match of rawText.matchAll(CODE_REGEX)) {
    const token = match[1].toUpperCase();
    // Skip common year-like or non-course tokens
    if (/^(UTF|ISO|HTTP|HTML|XLSX|DOCX)\d+$/.test(token)) continue;
    set.add(token);
  }
  return Array.from(set).sort();
}
