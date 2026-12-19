import type { CatalogLesson, LotteryAuditState, TrialSnapshot as TrialPlanSnapshot } from "../types/ipc.ts";
import { auditClipboardText } from "./jwPasteParser.ts";
import { previewExtractCourseCodes } from "./courseParser.ts";

interface ParsedAudit {
  matchedCodes: { code: string; exactClass: boolean }[];
  switchedItems: { code: string; actualJxbId: string; teacher: string; scheduleText: string }[];
  missingCodes: string[];
  extraCodes: string[];
  droppedCodes?: string[];
  unresolvedCodes?: string[];
}

// Consume the whole identifier before extracting bare codes, including graduate class suffixes.
const CLASS_NAME = /(?:\(\d{4}-\d{4}-\d+\)-|\b)([A-Z]{2,6}\d{3,4}[A-Z0-9]{0,4})-[A-Z0-9_]+(?:[-=][A-Z0-9_]*)*\p{Script=Han}*/gu;
const normalize = (value: string) => value.normalize("NFKC").toUpperCase();

export function parseLotteryAuditText(
  rawText: string, snapshot: TrialPlanSnapshot, catalogLessons: CatalogLesson[],
): ParsedAudit {
  const byName = new Map<string, CatalogLesson | null>();
  const byId = new Map<string, CatalogLesson>();
  const knownCodes = new Set<string>();
  for (const lesson of catalogLessons) {
    if (lesson.termId && lesson.termId !== snapshot.termId) continue;
    const name = normalize(lesson.jxbmc.trim());
    for (const alias of [name, name.replace(/^\(\d{4}-\d{4}-\d+\)-/, "")]) {
      if (!byName.has(alias)) byName.set(alias, lesson);
      else if (byName.get(alias)?.jxbId !== lesson.jxbId) byName.set(alias, null);
    }
    byId.set(normalize(lesson.jxbId), lesson);
    knownCodes.add(normalize(lesson.code));
  }

  const snapshotIds = new Map(snapshot.entries.flatMap(({ pickedJxbId, code }) =>
    pickedJxbId ? [[normalize(pickedJxbId), normalize(code)] as const] : []));
  const results = new Map<string, {
    wins: Set<CatalogLesson>; explicit: boolean; bare: boolean; unknown: boolean; pending: boolean; lost: Set<string>;
  }>();
  const text = normalize(/<[a-z][^>]*>/i.test(rawText) ? auditClipboardText(rawText) : rawText);
  const status = /待筛选|待审核|待定|未选[上中]?|没选上|落选|已退选?|退选|已选[上中]?(?!课)|选上/g;
  const rows = text.split(/[\r\n;；]+/).map(row => row.trim()).filter(Boolean);
  for (let i = 0; i < rows.length; i++) {
    let row = rows[i];
    // A standalone status cell can land on its own clipboard line.
    const next = rows[i + 1];
    if (next && (row.match(status)?.[0] === row ||
        (/[A-Z0-9]/.test(row) && !row.match(status) && next.match(status)?.[0] === next))) {
      row += " " + rows[++i];
    }
    // Split consecutive records only when there are several status fields.
    const labels = row.match(status) ?? [];
    const parts = labels.length < 2 ? [row] :
      row.search(status) === 0 ? row.replace(status, "\n$&").split("\n") : row.replace(status, "$&\n").split("\n");
    for (const part of parts) {
      const label = part.match(status)?.[0] ?? "";
      const found = new Map<string, Set<CatalogLesson>>();
      const unknown = new Set<string>();
      const foreign = new Set<string>();
      const add = (lesson: CatalogLesson) => {
        const key = normalize(lesson.code);
        if (!found.has(key)) found.set(key, new Set());
        found.get(key)!.add(lesson);
      };
      const remaining = part.replace(/[\w=-]+/g, token => {
        const lesson = byId.get(token);
        if (!lesson) {
          const saved = snapshotIds.get(token);
          if (!saved) return token;
          unknown.add(saved);
        } else add(lesson);
        return " ";
      }).replace(/\(\d{4}-\d{4}-\d+\)-[A-Z]{2,6}\d{3,4}[A-Z0-9]{0,4}(?![\w-])/g, name => {
        // Some cross-listed sections omit the suffix and even display another course's code.
        const lesson = byName.get(name);
        if (!lesson) return name;
        add(lesson);
        return " ";
      }).replace(CLASS_NAME, (name, code: string) => {
        const term = name.match(/^\((\d{4}-\d{4})-(\d+)\)/);
        if (term && term[1] + "_" + term[2] !== snapshot.termId) {
          // Ignore a misprinted term only when the exact catalog ID confirms that label.
          const named = byName.get(name);
          if (!named || !found.get(code)?.has(named)) foreign.add(code);
          return " ";
        }
        const lesson = byName.get(name) ?? byName.get(name.replace(/\p{Script=Han}+$/u, ""));
        if (lesson) add(lesson);
        else if (previewExtractCourseCodes(code).length) unknown.add(code);
        return " ";
      });
      const codes = new Set([...previewExtractCourseCodes(remaining), ...found.keys(), ...unknown, ...foreign]);
      for (const key of codes) {
        const result = results.get(key) ?? {
          wins: new Set<CatalogLesson>(), explicit: false, bare: false, pending: false, unknown: false, lost: new Set<string>(),
        };
        results.set(key, result);
        const lessons = found.get(key);
        if (foreign.has(key) || label.startsWith("待") || (label && codes.size > 1)) result.pending = true;
        else if (/未选|没选|退|落选/.test(label)) {
          if (!lessons) result.lost.add("");
          else for (const lesson of lessons) result.lost.add(lesson.jxbId);
        } else if (lessons) {
          if (label) result.explicit = true;
          for (const lesson of lessons) result.wins.add(lesson);
        } else if (unknown.has(key)) result.unknown = true;
        else result.bare = true;
      }
    }
  }

  const parsed: ParsedAudit = { matchedCodes: [], switchedItems: [], missingCodes: [], extraCodes: [] };
  for (const { code, pickedJxbId } of snapshot.entries) {
    const key = normalize(code);
    const result = results.get(key);
    results.delete(key);
    if (!result) {
      if (pickedJxbId) parsed.missingCodes.push(code);
      continue;
    }
    const { wins, lost, pending, unknown, bare } = result;
    const [lesson] = wins;
    if (wins.size === 1 && (!pending || result.explicit) && !unknown && !lost.has(lesson.jxbId) && !lost.has("")) {
      if (lesson.jxbId === pickedJxbId) parsed.matchedCodes.push({ code, exactClass: true });
      else parsed.switchedItems.push({
        code, actualJxbId: lesson.jxbId, teacher: lesson.mainTeacher || lesson.teachers,
        scheduleText: lesson.scheduleText,
      });
    } else if (!wins.size && !pending && !unknown && !bare && lost.size) {
      (parsed.droppedCodes ??= []).push(code);
    } else if (!wins.size && bare && pickedJxbId && !pending && !unknown && !lost.size) {
      parsed.matchedCodes.push({ code, exactClass: false });
    } else {
      (parsed.unresolvedCodes ??= []).push(code);
    }
  }
  parsed.extraCodes = [...results].filter(([code, result]) =>
    (result.bare || result.wins.size || result.unknown) && !result.pending && !result.lost.size &&
    (knownCodes.has(code) || /^[A-Z]{2,6}\d{3,4}(?:[A-Z]\d{0,2})?$/.test(code))
  ).map(([code]) => code).sort();
  return parsed;
}

export function applyParsedAuditToDraft(
  draft: LotteryAuditState, parsed: ParsedAudit, options: { markMissingAsDropped: boolean },
): LotteryAuditState {
  const items = { ...draft.items };
  for (const { code } of parsed.matchedCodes) {
    items[code] = { ...items[code], status: "matched", actualJxbId: null };
  }
  for (const { code, actualJxbId } of parsed.switchedItems) {
    items[code] = { ...items[code], status: "switched", actualJxbId };
  }
  for (const code of [...(parsed.droppedCodes ?? []), ...(options.markMissingAsDropped ? parsed.missingCodes : [])]) {
    items[code] = { ...items[code], status: "dropped", actualJxbId: null };
  }
  return {
    ...draft, items, updatedAt: new Date().toISOString(),
    extraCodes: [...new Set([...draft.extraCodes, ...parsed.extraCodes])],
  };
}
