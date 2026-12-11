const WINDOWS_RESERVED_NAME = /^(?:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])$/i;

/**
 * Sanitize a base filename (without extension) so it is safe on Windows NTFS,
 * macOS APFS, and browser downloads (strips illegal chars, trailing dots/spaces,
 * and avoids Windows reserved device names).
 */
export function sanitizeFilenameBase(raw: string, fallback = "我的课表", maxLen = 64): string {
  const cleaned = raw
    .replace(/[\\/:*?"<>|\p{Cc}]/gu, " ")
    .replace(/\s+/g, " ")
    .replace(/^[.\s]+|[.\s]+$/g, "")
    .slice(0, maxLen)
    .replace(/[.\s]+$/g, "");
  if (!cleaned) return fallback;
  return WINDOWS_RESERVED_NAME.test(cleaned) ? `${cleaned}_` : cleaned;
}
