import type { ScheduleCourseEntry } from "../types/ipc.ts";
import { ownMajorClasses, timePattern } from "./scheduleEngine.ts";

const keyPrefix = "yuanke_dismissed_preview_patterns_v1::";

export type PlanDismissedMap = Record<string, string[]>;

const memoryFallback = new Map<string, PlanDismissedMap>();
const memoryDirtyKeys = new Set<string>();
const listeners = new Set<() => void>();

function storageKeyFor(watchlistId: string, termId?: string | null): string {
  return `${keyPrefix}${watchlistId}::${termId?.trim() || "_"}`;
}

function getStorage(): Storage | null {
  try {
    return typeof localStorage === "undefined" ? null : localStorage;
  } catch {
    return null;
  }
}

function notify() {
  for (const listener of listeners) listener();
}

export function subscribeDismissedPreviewPatterns(listener: () => void) {
  listeners.add(listener);
  if (typeof window === "undefined") {
    return () => {
      listeners.delete(listener);
    };
  }
  const onStorage = (event: StorageEvent) => {
    if (event.key === null || event.key.startsWith(keyPrefix)) {
      if (event.key && event.key.startsWith(keyPrefix)) {
        memoryFallback.delete(event.key);
        memoryDirtyKeys.delete(event.key);
      } else if (event.key === null) {
        memoryFallback.clear();
        memoryDirtyKeys.clear();
      }
      listener();
    }
  };
  window.addEventListener("storage", onStorage);
  return () => {
    listeners.delete(listener);
    window.removeEventListener("storage", onStorage);
  };
}

function sanitizePlanMap(parsed: unknown): PlanDismissedMap {
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
  const planMap: PlanDismissedMap = {};
  for (const [code, patterns] of Object.entries(parsed as Record<string, unknown>)) {
    if (!code.trim() || !Array.isArray(patterns)) continue;
    const valid = [...new Set(patterns.filter((p): p is string => typeof p === "string" && p.trim().length > 0))];
    if (valid.length > 0) planMap[code] = valid;
  }
  return planMap;
}

function clonePlanMap(map: PlanDismissedMap): PlanDismissedMap {
  const out: PlanDismissedMap = {};
  for (const [code, patterns] of Object.entries(map)) {
    out[code] = [...patterns];
  }
  return out;
}

function readByKey(key: string): PlanDismissedMap {
  if (memoryDirtyKeys.has(key)) {
    const fallback = memoryFallback.get(key);
    return fallback ? clonePlanMap(fallback) : {};
  }
  const storage = getStorage();
  if (storage) {
    try {
      const raw = storage.getItem(key);
      if (raw !== null) {
        const clean = sanitizePlanMap(JSON.parse(raw));
        if (Object.keys(clean).length > 0) memoryFallback.set(key, clean);
        else memoryFallback.delete(key);
        return clonePlanMap(clean);
      }
    } catch {
      // Fall through to in-memory fallback when storage getter/JSON fails
    }
  }
  const fallback = memoryFallback.get(key);
  return fallback ? clonePlanMap(fallback) : {};
}

function writeByKey(key: string, plan: PlanDismissedMap): boolean {
  const clean = sanitizePlanMap(plan);
  if (Object.keys(clean).length > 0) memoryFallback.set(key, clean);
  else memoryFallback.delete(key);

  let persisted = false;
  const storage = getStorage();
  if (storage) {
    try {
      if (Object.keys(clean).length > 0) {
        storage.setItem(key, JSON.stringify(clean));
      } else {
        storage.removeItem(key);
      }
      persisted = true;
    } catch {
      persisted = false;
    }
  }
  if (persisted) memoryDirtyKeys.delete(key);
  else memoryDirtyKeys.add(key);
  notify();
  return persisted;
}

export function readDismissedPreviewPatterns(
  watchlistId: string,
  termId?: string | null
): PlanDismissedMap {
  if (!watchlistId) return {};
  return readByKey(storageKeyFor(watchlistId, termId));
}

export function dismissPreviewPatterns(
  watchlistId: string,
  termId: string | null | undefined,
  code: string,
  patterns: readonly string[]
): PlanDismissedMap {
  if (!watchlistId || !code) return readDismissedPreviewPatterns(watchlistId, termId);
  const incoming = patterns.filter((p) => typeof p === "string" && p.trim().length > 0);
  if (incoming.length === 0) return readDismissedPreviewPatterns(watchlistId, termId);
  const key = storageKeyFor(watchlistId, termId);
  const plan = readByKey(key);
  plan[code] = [...new Set([...(plan[code] ?? []), ...incoming])];
  writeByKey(key, plan);
  return clonePlanMap(plan);
}

export function restorePreviewPatterns(
  watchlistId: string,
  termId: string | null | undefined,
  code?: string
): PlanDismissedMap {
  if (!watchlistId) return {};
  const key = storageKeyFor(watchlistId, termId);
  const plan = readByKey(key);
  if (Object.keys(plan).length === 0) return {};
  if (code === undefined) {
    writeByKey(key, {});
    return {};
  }
  if (!(code in plan)) return plan;
  delete plan[code];
  writeByKey(key, plan);
  return clonePlanMap(plan);
}

export function pruneDismissedPreviewPatterns(
  watchlistId: string,
  termId: string | null | undefined,
  entries: ReadonlyArray<Pick<ScheduleCourseEntry, "code" | "pickedJxbId" | "offeredClasses" | "recommendedJxbIds">>,
  groupName?: string | null,
  catalogSynced = true
): PlanDismissedMap {
  if (!watchlistId) return {};
  const key = storageKeyFor(watchlistId, termId);
  const current = readByKey(key);
  if (Object.keys(current).length === 0) return {};

  const targetGroup = groupName?.trim() || "";
  const entryByCode = new Map(entries.map((e) => [e.code, e]));
  let changed = false;
  const next: PlanDismissedMap = {};

  for (const [code, patterns] of Object.entries(current)) {
    const entry = entryByCode.get(code);
    if (!entry || entry.pickedJxbId) {
      changed = true;
      continue;
    }
    if (!catalogSynced) {
      if (patterns.length > 0) next[code] = patterns;
      continue;
    }
    const candidates = ownMajorClasses(entry as ScheduleCourseEntry, targetGroup, true);
    const eligible = new Set(candidates.map(timePattern));
    if (eligible.size < 2) {
      changed = true;
      continue;
    }
    const kept = patterns.filter((p) => eligible.has(p));
    if (kept.length !== patterns.length) changed = true;
    if (kept.length > 0) next[code] = kept;
  }

  if (!changed) return current;
  writeByKey(key, next);
  return clonePlanMap(next);
}

export function resetDismissedPreviewMemoryForTests() {
  memoryFallback.clear();
  memoryDirtyKeys.clear();
}
