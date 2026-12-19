import type { CatalogLesson, JwTimeDiff, TimeSlot, WatchlistSchedulePayload } from "../types/ipc.ts";
import { lessonConflictsWithSlots, slotsSignature } from "./scheduleEngine.ts";
import { weekRanges } from "./timetable.ts";

const storageKey = "yuanke_lesson_time_overrides_v1";
const keyFor = (termId: string, jxbId: string) => `${termId}::${jxbId}`;

export interface LessonTimeOverride {
  termId: string;
  jxbId: string;
  slots: TimeSlot[];
  scheduleText: string;
  updatedAt: number;
}
type Overrides = Record<string, LessonTimeOverride>;

function formatWeeks(mask: number) {
  const weeks: number[] = [];
  for (let i = 0; i < 32; i++) {
    if (mask & (1 << i)) weeks.push(i + 1);
  }
  if (weeks.length > 1 && weeks.every((n, i) => n === weeks[0] + 2 * i)) {
    return `${weeks[0]}-${weeks.at(-1)}周(${weeks[0] % 2 ? "单" : "双"})`;
  }
  return weekRanges(mask);
}

export function formatSlotsScheduleText(slots: TimeSlot[]): string {
  return slots.map(({ day, startPeriod, endPeriod, weeksText, weekMask }) => {
    const periods = startPeriod === endPeriod ? startPeriod : `${startPeriod}-${endPeriod}`;
    const weeks = weeksText || formatWeeks(weekMask);
    return `星期${" 一二三四五六日"[day]}第${periods}节${weeks ? "{" + weeks + "}" : ""}`;
  }).join("; ");
}

export { slotsSignature };

const listeners = new Set<() => void>();
export function subscribeLessonTimes(listener: () => void) {
  listeners.add(listener);
  const onStorage = (event: StorageEvent) => {
    if (event.key === null || event.key === storageKey) listener();
  };
  window.addEventListener("storage", onStorage);
  return () => {
    listeners.delete(listener);
    window.removeEventListener("storage", onStorage);
  };
}

export function lessonTimeSnapshot() {
  try { return localStorage.getItem(storageKey) ?? ""; } catch { return ""; }
}

function validOverride(entry: LessonTimeOverride) {
  return typeof entry?.termId === "string" && !!entry.termId.trim() &&
    typeof entry.jxbId === "string" && !!entry.jxbId.trim() &&
    typeof entry.scheduleText === "string" && Array.isArray(entry.slots) && entry.slots.length > 0 &&
    entry.slots.every(s => s && typeof s.location === "string" && typeof s.weeksText === "string" &&
      Number.isInteger(s.day) && s.day >= 1 && s.day <= 7 &&
      Number.isInteger(s.startPeriod) && Number.isInteger(s.endPeriod) &&
      s.startPeriod >= 1 && s.startPeriod <= s.endPeriod && s.endPeriod <= 14 &&
      Number.isInteger(s.weekMask) && s.weekMask > 0 && s.weekMask <= 0xffffffff);
}

export function readLessonTimeOverrides(): Overrides {
  try {
    const data: Overrides = JSON.parse(lessonTimeSnapshot() || "{}");
    return Object.fromEntries(Object.entries(data).filter(([key, entry]) =>
      validOverride(entry) && key === keyFor(entry.termId, entry.jxbId)));
  } catch {
    return {};
  }
}

function writeOverrides(data: Overrides): boolean {
  try {
    if (Object.keys(data).length) localStorage.setItem(storageKey, JSON.stringify(data));
    else localStorage.removeItem(storageKey);
  } catch {
    return false;
  }
  for (const listener of listeners) listener();
  return true;
}

export function saveLessonTimeOverrides(entries: LessonTimeOverride[]) {
  const data = readLessonTimeOverrides();
  if (!entries.every(validOverride)) return false;
  for (const entry of entries) data[keyFor(entry.termId, entry.jxbId)] = entry;
  return writeOverrides(data);
}

// Check again after the plan write. Another tab may have edited these times
// while the preview was open. Commit resets and replacements in a single write.
export function saveJwTimeDiffs(termId: string, diffs: JwTimeDiff[]) {
  const data = readLessonTimeOverrides();
  for (const diff of diffs) {
    const key = keyFor(termId, diff.jxbId);
    const previous = data[key];
    if ((previous ? slotsSignature(previous.slots) : undefined) !== diff.previousOverride) return "stale";
    if (diff.restoreCatalog) delete data[key];
    else {
      const entry = { termId, jxbId: diff.jxbId, slots: diff.newSlots,
        scheduleText: diff.newScheduleText, updatedAt: Date.now() };
      if (!validOverride(entry)) return "failed";
      data[key] = entry;
    }
  }
  return writeOverrides(data) ? "saved" : "failed";
}

export function removeLessonTimeOverride(termId: string, jxbId: string) {
  const data = readLessonTimeOverrides();
  delete data[keyFor(termId, jxbId)];
  return writeOverrides(data);
}

export function clearLessonTimeOverrides(termId?: string) {
  if (termId === undefined) return writeOverrides({});
  const data = readLessonTimeOverrides();
  for (const [key, entry] of Object.entries(data)) {
    if (entry.termId === termId) delete data[key];
  }
  return writeOverrides(data);
}

export function getLessonTimeOverrideCount() {
  return Object.keys(readLessonTimeOverrides()).length;
}

export function reconcileAndApplyToLessons(termId: string, lessons: CatalogLesson[]): CatalogLesson[] {
  return applyToLessons(termId, lessons, readLessonTimeOverrides(), true);
}

export function applyToLessons(termId: string, lessons: CatalogLesson[], data = readLessonTimeOverrides(), prune = false) {
  if (!Object.keys(data).length && !lessons.some(l => l.catalogTime)) return lessons;
  let pruned = false;
  const result = lessons.map(lesson => {
    const key = keyFor(termId, lesson.jxbId);
    const entry = data[key];
    if (lesson.termId !== termId || (!entry && !lesson.catalogTime)) return lesson;
    const { catalogTime, timeOverridden, ...rest } = lesson;
    const base = catalogTime ? { ...rest, ...catalogTime } : lesson;
    if (!entry || (timeOverridden && !catalogTime)) return base;
    const original = base.timeSlots;
    if (slotsSignature(original) === slotsSignature(entry.slots)) {
      if (prune && !catalogTime) {
        delete data[key];
        pruned = true;
      }
      return base;
    }
    // A moved meeting can sort before an unchanged one in the new grid.
    // Reserve the unchanged rooms before inferring rooms for moved meetings.
    const remaining = original.filter(s => !entry.slots.some(slot =>
      s.day === slot.day && s.startPeriod === slot.startPeriod && s.endPeriod === slot.endPeriod));
    const timeSlots = entry.slots.flatMap(slot => {
      const samePosition = original.filter(s => s.day === slot.day && s.startPeriod === slot.startPeriod &&
        s.endPeriod === slot.endPeriod);
      // Keep room changes between odd and even weeks when a different meeting moves.
      if (!slot.location && samePosition.length > 1 && slotsSignature(samePosition) === slotsSignature([slot])) {
        return samePosition;
      }
      const match = samePosition.find(s => s.weekMask === slot.weekMask)
        ?? (samePosition.length === 1 ? samePosition[0] : undefined);
      const sameWeeks = remaining.filter(s => s.weekMask === slot.weekMask);
      const candidates = sameWeeks.length ? sameWeeks : remaining.length ? remaining : original;
      const rooms = new Set(candidates.map(s => s.location).filter(Boolean));
      const location = slot.location || match?.location ||
        (rooms.size === 1 ? [...rooms][0] : rooms.size ? "" : lesson.location || "");
      return { ...slot, location };
    });
    return { ...base, timeSlots, scheduleText: entry.scheduleText, timeOverridden: true,
      catalogTime: { timeSlots: original, scheduleText: base.scheduleText } };
  });
  if (pruned) writeOverrides(data);
  return result;
}

export function applyOverridesToSchedule(schedule: WatchlistSchedulePayload, prune = true): WatchlistSchedulePayload {
  const data = readLessonTimeOverrides();
  const offered = schedule.entries.flatMap(e => e.offeredClasses ?? []);
  const lessons = applyToLessons(schedule.termId, offered.map(o => o.lesson), data, prune);
  if (!lessons.some((l, i) => l !== offered[i].lesson)) return schedule;

  // Moving a picked lesson can change conflicts even for untouched classes.
  const picked = lessons.filter((_, i) => offered[i].picked);
  let index = 0;
  const entries = schedule.entries.map(entry => ({
    ...entry,
    offeredClasses: entry.offeredClasses.map(oc => {
      const lesson = lessons[index++];
      const conflictsWith = picked.filter(other =>
        other.code !== entry.code && lessonConflictsWithSlots(lesson, other.timeSlots)
      ).map(other => `${other.code} ${other.name}`);
      return { ...oc, lesson, timeOverridden: !!lesson.timeOverridden, conflictsWith };
    }),
  }));
  return { ...schedule, entries };
}
