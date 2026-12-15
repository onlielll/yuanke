import type { OfferedClassView, ScheduleCourseEntry } from "../types/ipc.ts";

import { ownMajorClasses } from "./scheduleEngine.ts";

/**
 * Default ranked classes for a course before the user saves a custom order:
 * picked class (if any) always takes #1, followed by own-major non-conflicting backups,
 * then highest-rated non-conflicting backups.
 */
export function defaultRankedClasses(
  entry: ScheduleCourseEntry,
  groupName?: string | null
): OfferedClassView[] {
  const picked = entry.offeredClasses.find((o) => o.picked);
  const candidatePool = ownMajorClasses(entry, groupName?.trim() || "");
  const rest = candidatePool
    .filter((o) => !picked || o.lesson.jxbId !== picked.lesson.jxbId)
    .sort((a, b) => {
      const aConf = a.conflictsWith.length > 0 ? 1 : 0;
      const bConf = b.conflictsWith.length > 0 ? 1 : 0;
      if (aConf !== bConf) return aConf - bConf;
      const sa = a.matchedCourse?.rating.score ?? -1;
      const sb = b.matchedCourse?.rating.score ?? -1;
      if (sb !== sa) return sb - sa;
      return (b.matchedCourse?.rating.count ?? 0) - (a.matchedCourse?.rating.count ?? 0);
    });
  if (picked) return [picked, ...rest.slice(0, 2)];
  return rest.slice(0, 3);
}

/**
 * Resolve the displayed ranked classes for a course while enforcing the core invariant:
 * whenever the weekly timetable has a picked class for this course, that class is ALWAYS #1.
 */
export function resolveRankedClasses(
  entry: ScheduleCourseEntry,
  savedRankIds: string[] | undefined,
  groupName?: string | null
): OfferedClassView[] {
  const byId = new Map(entry.offeredClasses.map((o) => [o.lesson.jxbId, o]));
  let list: OfferedClassView[];
  if (savedRankIds !== undefined) {
    const seen = new Set<string>();
    list = [];
    for (const id of savedRankIds) {
      if (seen.has(id)) continue;
      const oc = byId.get(id);
      if (oc) {
        seen.add(id);
        list.push(oc);
      }
    }
  } else {
    list = defaultRankedClasses(entry, groupName);
  }

  const picked = entry.offeredClasses.find((o) => o.picked);
  if (picked) {
    list = [picked, ...list.filter((o) => o.lesson.jxbId !== picked.lesson.jxbId)];
  }
  return list;
}

/**
 * Pure reorder helper for drag-and-drop & keyboard sorting.
 * When `lockedFirst` is true, rank #1 (index 0) cannot be moved or displaced.
 */
export function reorderRankedIds(
  ids: string[],
  fromIdx: number,
  toIdx: number,
  lockedFirst = false
): string[] {
  if (fromIdx < 0 || fromIdx >= ids.length) return ids;
  const minIdx = lockedFirst ? 1 : 0;
  const clampedTo = Math.max(minIdx, Math.min(ids.length - 1, toIdx));
  if (lockedFirst && fromIdx === 0) return ids;
  if (fromIdx === clampedTo) return ids;
  const next = [...ids];
  const [moved] = next.splice(fromIdx, 1);
  next.splice(clampedTo, 0, moved);
  return next;
}

/**
 * Decide whether changing a course's Rush List ranking should update the weekly timetable pick.
 * Keeps #1 First Choice bidirectionally synchronized with the timetable unless locked.
 */
export function computeFirstChoicePickSync(
  prevPickedJxbId: string | null,
  nextIds: string[],
  lockedFirst: boolean,
  explicitlyPromotedFirst = false
): { shouldUpdatePick: boolean; nextPickJxbId: string | null } {
  if (lockedFirst) {
    return { shouldUpdatePick: false, nextPickJxbId: prevPickedJxbId };
  }
  const nextFirst = nextIds[0] ?? null;
  if (nextFirst === prevPickedJxbId) {
    return { shouldUpdatePick: false, nextPickJxbId: prevPickedJxbId };
  }
  // Update timetable when #1 changed from an existing pick, or user explicitly dragged/promoted #1
  if (prevPickedJxbId !== null || explicitlyPromotedFirst) {
    return { shouldUpdatePick: true, nextPickJxbId: nextFirst };
  }
  return { shouldUpdatePick: false, nextPickJxbId: prevPickedJxbId };
}
