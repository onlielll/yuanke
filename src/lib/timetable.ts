import type { OfferedClassView, ScheduleCourseEntry, TimeSlot, WatchlistSchedulePayload } from "@/types/ipc";
import { addSlotsToBoard, lessonConflictsWithBoard, slotsOverlap } from "./scheduleEngine.ts";

export const DAYS = ["周一", "周二", "周三", "周四", "周五", "周六", "周日"];
export const PERIOD_TIMES = [
  "08:00",
  "08:55",
  "10:00",
  "10:55",
  "12:00",
  "12:55",
  "14:00",
  "14:55",
  "16:00",
  "16:55",
  "18:00",
  "18:55",
  "19:50",
  "20:45",
];

export interface GridBlock {
  key: string;
  code: string;
  courseName: string;
  day: number;
  startPeriod: number;
  endPeriod: number;
  weeksText: string;
  weekMask: number;
  location: string;
  pickedTeacher: string | null;
  teacherCount: number;
  bestScore: number | null;
  totalReviews: number;
  isPicked: boolean;
  slotMode: "picked" | "fixed" | "multi_preview";
  patternCount?: number;
  isAlternative?: boolean;
  candidateJxbId?: string;
  hasConflict: boolean;
  entry: ScheduleCourseEntry;
}

export interface PositionedBlock extends GridBlock {
  colIndex: number;
  colCount: number;
}

export interface ConflictStack {
  kind: "stack";
  id: string;
  day: number;
  startPeriod: number;
  endPeriod: number;
  blocks: GridBlock[];
  uniqueCourseCount: number;
  hasConflict: boolean;
  pickedCount: number;
}

export type DayRenderItem =
  | { kind: "single"; block: PositionedBlock }
  | ConflictStack;

/**
 * Group a day's laid-out blocks so 1–2 overlapping courses render side-by-side (50%/50%)
 * while 3+ simultaneous overlapping courses collapse into a single readable full-width ConflictStack
 * instead of unreadable slivers.
 */
export function layoutDayItems(blocks: GridBlock[], maxSideBySide = 2): DayRenderItem[] {
  const positioned = layoutDayBlocks(blocks);
  if (positioned.length === 0) return [];

  // Re-group positioned blocks into connected period-overlap clusters
  const clusters: PositionedBlock[][] = [];
  let cluster: PositionedBlock[] = [];
  let clusterEnd = -1;

  for (const blk of positioned) {
    if (cluster.length === 0 || blk.startPeriod <= clusterEnd) {
      cluster.push(blk);
      clusterEnd = Math.max(clusterEnd, blk.endPeriod);
    } else {
      clusters.push(cluster);
      cluster = [blk];
      clusterEnd = blk.endPeriod;
    }
  }
  if (cluster.length > 0) clusters.push(cluster);

  const items: DayRenderItem[] = [];
  for (const group of clusters) {
    const maxCols = group.reduce((m, b) => Math.max(m, b.colCount), 1);
    if (maxCols <= maxSideBySide) {
      for (const block of group) items.push({ kind: "single", block });
      continue;
    }
    const uniqueCodes = new Set(group.map((b) => b.code));
    // If a cluster has <= maxSideBySide distinct courses (e.g. one course split across
    // multiple classrooms in different weeks), coalesce same-course blocks in this cluster
    // so 1–2 courses render side-by-side instead of forming a misleading 1- or 2-course stack.
    if (uniqueCodes.size <= maxSideBySide) {
      const coalesced = new Map<string, GridBlock>();
      for (const blk of group) {
        const prev = coalesced.get(blk.code);
        if (!prev) {
          coalesced.set(blk.code, { ...blk });
        } else {
          prev.startPeriod = Math.min(prev.startPeriod, blk.startPeriod);
          prev.endPeriod = Math.max(prev.endPeriod, blk.endPeriod);
          prev.weekMask = (prev.weekMask | blk.weekMask) >>> 0;
          prev.weeksText = weekRanges(prev.weekMask);
          prev.hasConflict = prev.hasConflict || blk.hasConflict;
          if (blk.location && blk.location !== prev.location) {
            prev.location = prev.location
              ? prev.location.split(" / ").includes(blk.location)
                ? prev.location
                : `${prev.location} / ${blk.location}`
              : blk.location;
          }
        }
      }
      const relaid = layoutDayBlocks(Array.from(coalesced.values()));
      for (const block of relaid) items.push({ kind: "single", block });
      continue;
    }
    const sorted = [...group].sort((a, b) => {
      if (a.isPicked !== b.isPicked) return a.isPicked ? -1 : 1;
      if (!!a.isAlternative !== !!b.isAlternative) return a.isAlternative ? 1 : -1;
      const sa = a.bestScore ?? -1;
      const sb = b.bestScore ?? -1;
      if (sb !== sa) return sb - sa;
      if (a.startPeriod !== b.startPeriod) return a.startPeriod - b.startPeriod;
      return a.code.localeCompare(b.code);
    });
    const startPeriod = group.reduce((m, b) => Math.min(m, b.startPeriod), 14);
    const endPeriod = group.reduce((m, b) => Math.max(m, b.endPeriod), 1);
    const day = group[0].day;
    items.push({
      kind: "stack",
      id: `stack-d${day}-p${startPeriod}-${endPeriod}-${Array.from(uniqueCodes).sort().join(",")}`,
      day,
      startPeriod,
      endPeriod,
      blocks: sorted,
      uniqueCourseCount: uniqueCodes.size,
      hasConflict: group.some((b) => b.hasConflict),
      pickedCount: group.filter((b) => b.isPicked).length,
    });
  }
  return items;
}

/**
 * Assign side-by-side columns to overlapping blocks on the same day
 * (e.g. odd-week / even-week classes sharing the same period) so cards never overlap.
 */
export function layoutDayBlocks(blocks: GridBlock[]): PositionedBlock[] {
  if (blocks.length === 0) return [];
  const sorted = [...blocks].sort((a, b) => {
    if (a.startPeriod !== b.startPeriod) return a.startPeriod - b.startPeriod;
    if (b.endPeriod !== a.endPeriod) return b.endPeriod - a.endPeriod;
    return a.code.localeCompare(b.code);
  });

  // Group into connected overlap clusters
  const result: PositionedBlock[] = [];
  let cluster: GridBlock[] = [];
  let clusterEnd = -1;

  const flushCluster = () => {
    if (cluster.length === 0) return;
    const colEnds: number[] = [];
    const assigned: Array<{ block: GridBlock; colIndex: number }> = [];
    for (const blk of cluster) {
      let col = colEnds.findIndex((end) => end < blk.startPeriod);
      if (col === -1) {
        col = colEnds.length;
        colEnds.push(blk.endPeriod);
      } else {
        colEnds[col] = blk.endPeriod;
      }
      assigned.push({ block: blk, colIndex: col });
    }
    const colCount = Math.max(1, colEnds.length);
    for (const item of assigned) {
      result.push({ ...item.block, colIndex: item.colIndex, colCount });
    }
    cluster = [];
    clusterEnd = -1;
  };

  for (const blk of sorted) {
    if (cluster.length === 0 || blk.startPeriod <= clusterEnd) {
      cluster.push(blk);
      clusterEnd = Math.max(clusterEnd, blk.endPeriod);
    } else {
      flushCluster();
      cluster.push(blk);
      clusterEnd = blk.endPeriod;
    }
  }
  flushCluster();
  return result;
}

export function parityBadge(weeks: number): string | null {
  if (!weeks || (weeks & (weeks - 1)) === 0) return null;
  if (!(weeks & 0xaaaaaaaa)) return "单";
  if (!(weeks & 0x55555555)) return "双";
  return null;
}

export function courseColorMap(entries: ScheduleCourseEntry[]) {
  const colors = new Map<string, number>();
  for (const { code } of entries) {
    if (!colors.has(code)) colors.set(code, colors.size % 8);
  }
  return colors;
}

export function nextStableCourseColors(
  prev: { watchlistId: string; map: Map<string, number> },
  watchlistId: string,
  entries: Array<{ code: string }>
): { watchlistId: string; map: Map<string, number> } {
  if (prev.watchlistId !== watchlistId) {
    const map = new Map<string, number>();
    for (const { code } of entries) {
      if (!map.has(code)) map.set(code, map.size % 8);
    }
    return { watchlistId, map };
  }
  const map = prev.map;
  for (const { code } of entries) {
    if (!map.has(code)) map.set(code, map.size % 8);
  }
  return prev;
}

export function buildDisambiguatedPlanLabels(
  plans: Array<{ id: string; name: string; termId?: string | null }>
): Map<string, string> {
  const byName = new Map<string, number>();
  const byNameTerm = new Map<string, Array<string>>();
  for (const p of plans) {
    byName.set(p.name, (byName.get(p.name) ?? 0) + 1);
    const ntKey = `${p.name}\0${p.termId || ""}`;
    const arr = byNameTerm.get(ntKey);
    if (arr) arr.push(p.id);
    else byNameTerm.set(ntKey, [p.id]);
  }
  const labels = new Map<string, string>();
  const used = new Set<string>();
  for (const p of plans) {
    let label = p.name;
    if ((byName.get(p.name) ?? 0) > 1) {
      const termText = p.termId ? p.termId.replace("_", " 第") + "学期" : "未选学期";
      const sameTerm = byNameTerm.get(`${p.name}\0${p.termId || ""}`) ?? [];
      if (sameTerm.length <= 1) {
        label = `${p.name}（${termText}）`;
      } else {
        const idx = sameTerm.indexOf(p.id) + 1;
        label = `${p.name}（${termText} #${idx}）`;
      }
    }
    if (used.has(label)) {
      let suffix = 2;
      while (used.has(`${label} #${suffix}`)) suffix++;
      label = `${label} #${suffix}`;
    }
    used.add(label);
    labels.set(p.id, label);
  }
  return labels;
}

function slotKey(s: TimeSlot): string {
  return `${s.day}-${s.startPeriod}-${s.endPeriod}-${s.weekMask}`;
}

export function matchesGroupName(jxbzc: string, groupName: string): boolean {
  const target = groupName.trim();
  if (!target || !jxbzc) return false;
  return jxbzc
    .split(/[;；]/)
    .map((s) => s.trim())
    .some((name) => name === target);
}

function weekRanges(mask: number) {
  const ranges = [];
  for (let start = 1; start <= 32; start++) {
    if (!(mask & (1 << (start - 1)))) continue;
    let end = start;
    while (end < 32 && (mask & (1 << end))) end++;
    ranges.push(start === end ? String(start) : `${start}-${end}`);
    start = end;
  }
  return ranges.length ? ranges.join("、") + "周" : "";
}

function pushMergedBlocks(
  blocks: GridBlock[],
  rawSlotsByBlock: WeakMap<GridBlock, TimeSlot[]>,
  base: Omit<GridBlock, "key" | "day" | "startPeriod" | "endPeriod" | "weeksText" | "weekMask" | "location">,
  slots: TimeSlot[], keyPrefix: string,
) {
  const grouped = new Map<string, { block: GridBlock; parts: TimeSlot[] }>();
  for (const slot of slots) {
    const key = `${keyPrefix}\0${slot.day}\0${slot.startPeriod}\0${slot.endPeriod}\0${slot.location}`;
    const existing = grouped.get(key);
    if (existing) {
      existing.block.weekMask = (existing.block.weekMask | slot.weekMask) >>> 0;
      existing.block.weeksText = weekRanges(existing.block.weekMask);
      existing.parts.push(slot);
    } else {
      grouped.set(key, {
        block: { ...base, ...slot, key, weeksText: slot.weeksText || weekRanges(slot.weekMask) },
        parts: [slot],
      });
    }
  }
  // Merge overlapping period intervals of the same course on the same day when they
  // share the same location AND overlap in weeks (e.g., p1-4 {5-8周} + p1-2 {8周} + p3-4 {6-8周}),
  // while preserving disjoint-week multi-room entries (like ECE2700J switching classrooms).
  const byDayLoc = new Map<string, Array<{ block: GridBlock; parts: TimeSlot[] }>>();
  for (const item of grouped.values()) {
    const dlKey = `${item.block.day}\0${item.block.location}`;
    const list = byDayLoc.get(dlKey);
    if (list) list.push(item);
    else byDayLoc.set(dlKey, [item]);
  }
  for (const list of byDayLoc.values()) {
    list.sort((a, b) => a.block.startPeriod - b.block.startPeriod || b.block.endPeriod - a.block.endPeriod);
    const merged: Array<{ block: GridBlock; parts: TimeSlot[] }> = [];
    for (const item of list) {
      const prev = merged.find(
        (m) =>
          item.block.startPeriod <= m.block.endPeriod &&
          m.block.startPeriod <= item.block.endPeriod &&
          ((m.block.weekMask & item.block.weekMask) >>> 0) !== 0
      );
      if (prev) {
        prev.block.startPeriod = Math.min(prev.block.startPeriod, item.block.startPeriod);
        prev.block.endPeriod = Math.max(prev.block.endPeriod, item.block.endPeriod);
        prev.block.weekMask = (prev.block.weekMask | item.block.weekMask) >>> 0;
        prev.block.weeksText = weekRanges(prev.block.weekMask);
        prev.block.key = `${keyPrefix}\0${prev.block.day}\0${prev.block.startPeriod}\0${prev.block.endPeriod}\0${prev.block.location}`;
        prev.parts.push(...item.parts);
      } else {
        merged.push(item);
      }
    }
    for (const item of merged) {
      rawSlotsByBlock.set(item.block, item.parts);
      blocks.push(item.block);
    }
  }
}

/**
 * Compute standard weekly timetable blocks from a WatchlistSchedulePayload
 * (used by PNG image export from any tab without duplicating component state).
 */
export function buildScheduleGridBlocks(schedule: WatchlistSchedulePayload, activeCode?: string | null): GridBlock[] {
  const blocks: GridBlock[] = [];
  const rawSlotsByBlock = new WeakMap<GridBlock, TimeSlot[]>();
  const occupiedBoard = new Uint32Array(98);
  const multiPending: Array<{
    entry: ScheduleCourseEntry;
    candidates: OfferedClassView[];
    patternCount: number;
  }> = [];

  for (const entry of schedule.entries) {
    const picked = entry.offeredClasses.find((c) => c.picked);
    if (picked) {
      if (!picked.lesson.timeSlots.length) continue;
      addSlotsToBoard(occupiedBoard, picked.lesson.timeSlots);
      pushMergedBlocks(blocks, rawSlotsByBlock,
        {
          code: entry.code,
          courseName: entry.courseName || entry.code,
          pickedTeacher: picked.lesson.mainTeacher || picked.lesson.teachers || "已选班",
          teacherCount: entry.offeredClasses.length,
          bestScore: picked.matchedCourse?.rating.score ?? null,
          totalReviews: picked.matchedCourse?.rating.count ?? 0,
          isPicked: true,
          slotMode: "picked",
          hasConflict: false,
          entry,
        },
        picked.lesson.timeSlots,
        `${entry.code}-picked`
      );
      continue;
    }

    const withSlots = entry.offeredClasses.filter((c) => c.lesson.timeSlots.length > 0);
    if (withSlots.length > 0) {
      const majorMatched = schedule.groupName
        ? withSlots.filter((c) => matchesGroupName(c.lesson.jxbzc, schedule.groupName!))
        : [];
      const candidateClasses = majorMatched.length > 0 ? majorMatched : withSlots;
      const patterns = new Set(
        candidateClasses.map((c) => c.lesson.timeSlots.map(slotKey).sort().join("|"))
      );
      if (patterns.size === 1) {
        const rep = candidateClasses[0];
        const singleTeacher =
          candidateClasses.length === 1
            ? rep.lesson.mainTeacher || rep.lesson.teachers || null
            : null;
        addSlotsToBoard(occupiedBoard, rep.lesson.timeSlots);
        pushMergedBlocks(blocks, rawSlotsByBlock,
          {
            code: entry.code,
            courseName: entry.courseName || entry.code,
            pickedTeacher: singleTeacher ? `${singleTeacher}（推荐）` : null,
            teacherCount: candidateClasses.length,
            bestScore: singleTeacher ? rep.matchedCourse?.rating.score ?? null : entry.bestOfferedScore,
            totalReviews: singleTeacher ? rep.matchedCourse?.rating.count ?? 0 : entry.totalReviews,
            isPicked: false,
            slotMode: "fixed",
            hasConflict: false,
            entry,
          },
          rep.lesson.timeSlots,
          `${entry.code}-fixed`
        );
        continue;
      }
      multiPending.push({ entry, candidates: candidateClasses, patternCount: patterns.size });
    }
  }

  for (const item of multiPending) {
    const ranked = item.candidates.map((cls) => ({
      cls,
      conflict: cls.conflictsWith.length > 0 || lessonConflictsWithBoard(cls.lesson, occupiedBoard) ? 1 : 0,
      score: cls.matchedCourse?.rating.score ?? 0,
      count: cls.matchedCourse?.rating.count ?? 0,
    }));
    ranked.sort((a, b) => {
      if (a.conflict !== b.conflict) return a.conflict - b.conflict;
      if (b.score !== a.score) return b.score - a.score;
      return b.count - a.count;
    });
    const preview = ranked[0]?.cls;
    if (!preview) continue;
    addSlotsToBoard(occupiedBoard, preview.lesson.timeSlots);
    const addCandidate = (candidate: OfferedClassView, isAlternative: boolean) => {
      const teacher = candidate.lesson.mainTeacher || candidate.lesson.teachers;
      const label = isAlternative ? "备选时段" : `${item.candidates.length} 个班次可选`;
      pushMergedBlocks(blocks, rawSlotsByBlock, {
        code: item.entry.code,
        courseName: item.entry.courseName || item.entry.code,
        pickedTeacher: teacher ? `${teacher} · ${label}` : label,
        teacherCount: item.candidates.length,
        bestScore: candidate.matchedCourse?.rating.score ?? null,
        totalReviews: candidate.matchedCourse?.rating.count ?? 0,
        isPicked: false,
        slotMode: "multi_preview",
        patternCount: item.patternCount,
        isAlternative,
        candidateJxbId: candidate.lesson.jxbId,
        hasConflict: false,
        entry: item.entry,
      }, candidate.lesson.timeSlots, `${item.entry.code}-preview-${candidate.lesson.jxbId}`);
    };
    addCandidate(preview, false);
    if (activeCode === item.entry.code) {
      const seen = new Set([preview.lesson.timeSlots.map(slotKey).sort().join("|")]);
      for (let i = 1; i < ranked.length; i++) {
        const candidate = ranked[i].cls;
        const pattern = candidate.lesson.timeSlots.map(slotKey).sort().join("|");
        if (seen.has(pattern)) continue;
        addCandidate(candidate, true);
        seen.add(pattern);
        if (seen.size === 7) break;
      }
    }
  }

  // Exploring an alternative does not change which classes occupy the timetable.
  // Compare exact underlying raw TimeSlots so merging visual sub-blocks never introduces false conflicts.
  const scheduled = blocks.filter(block => !block.isAlternative);
  for (const block of blocks) {
    const aParts = rawSlotsByBlock.get(block) ?? [block];
    block.hasConflict = scheduled.some((other) => {
      if (other.code === block.code) return false;
      const bParts = rawSlotsByBlock.get(other) ?? [other];
      return aParts.some((a) => bParts.some((b) => slotsOverlap(a, b)));
    });
  }
  return blocks;
}

export function focusForBlock(activeCode: string | null, block: GridBlock) {
  return {
    activeCode: block.isAlternative || activeCode !== block.code ? block.code : null,
    candidateJxbId: block.isAlternative ? block.candidateJxbId : undefined,
  };
}
