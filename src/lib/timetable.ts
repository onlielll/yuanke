import type { OfferedClassView, ScheduleCourseEntry, TimeSlot, WatchlistSchedulePayload } from "@/types/ipc";
import { slotsOverlap } from "./scheduleEngine.ts";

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

interface PositionedBlock extends GridBlock {
  colIndex: number;
  colCount: number;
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
  base: Omit<GridBlock, "key" | "day" | "startPeriod" | "endPeriod" | "weeksText" | "weekMask" | "location">,
  slots: TimeSlot[], keyPrefix: string,
) {
  const grouped = new Map<string, GridBlock>();
  for (const slot of slots) {
    const key = JSON.stringify([keyPrefix, slot.day, slot.startPeriod, slot.endPeriod, slot.location]);
    const block = grouped.get(key);
    if (block) {
      block.weekMask = (block.weekMask | slot.weekMask) >>> 0;
      block.weeksText = weekRanges(block.weekMask);
    } else {
      grouped.set(key, { ...base, ...slot, key, weeksText: slot.weeksText || weekRanges(slot.weekMask) });
    }
  }
  blocks.push(...grouped.values());
}

/**
 * Compute standard weekly timetable blocks from a WatchlistSchedulePayload
 * (used by PNG image export from any tab without duplicating component state).
 */
export function buildScheduleGridBlocks(schedule: WatchlistSchedulePayload, activeCode?: string | null): GridBlock[] {
  const blocks: GridBlock[] = [];
  const occupiedSlots: TimeSlot[] = [];
  const multiPending: Array<{
    entry: ScheduleCourseEntry;
    candidates: OfferedClassView[];
    patternCount: number;
  }> = [];

  for (const entry of schedule.entries) {
    const picked = entry.offeredClasses.find((c) => c.picked);
    if (picked) {
      if (!picked.lesson.timeSlots.length) continue;
      occupiedSlots.push(...picked.lesson.timeSlots);
      pushMergedBlocks(blocks,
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
        occupiedSlots.push(...rep.lesson.timeSlots);
        pushMergedBlocks(blocks,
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
    const hasOccupiedConflict = (cls: OfferedClassView) =>
      cls.conflictsWith.length > 0 ||
      cls.lesson.timeSlots.some((s) => occupiedSlots.some((o) => slotsOverlap(s, o)));
    const sorted = [...item.candidates].sort((a, b) => {
      const aConf = hasOccupiedConflict(a) ? 1 : 0;
      const bConf = hasOccupiedConflict(b) ? 1 : 0;
      if (aConf !== bConf) return aConf - bConf;
      const aScore = a.matchedCourse?.rating.score ?? 0;
      const bScore = b.matchedCourse?.rating.score ?? 0;
      if (bScore !== aScore) return bScore - aScore;
      return (b.matchedCourse?.rating.count ?? 0) - (a.matchedCourse?.rating.count ?? 0);
    });
    const preview = sorted[0];
    if (!preview) continue;
    occupiedSlots.push(...preview.lesson.timeSlots);
    const addCandidate = (candidate: OfferedClassView, isAlternative: boolean) => {
      const teacher = candidate.lesson.mainTeacher || candidate.lesson.teachers;
      const label = isAlternative ? "备选时段" : `${item.candidates.length} 个班次可选`;
      pushMergedBlocks(blocks, {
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
      for (const candidate of sorted.slice(1)) {
        const pattern = candidate.lesson.timeSlots.map(slotKey).sort().join("|");
        if (seen.has(pattern)) continue;
        addCandidate(candidate, true);
        seen.add(pattern);
        if (seen.size === 7) break;
      }
    }
  }

  // Exploring an alternative does not change which classes occupy the timetable.
  const scheduled = blocks.filter(block => !block.isAlternative);
  for (const block of blocks) {
    block.hasConflict = scheduled.some(other => other.code !== block.code && slotsOverlap(block, other));
  }
  return blocks;
}

export function focusForBlock(activeCode: string | null, block: GridBlock) {
  return {
    activeCode: block.isAlternative || activeCode !== block.code ? block.code : null,
    candidateJxbId: block.isAlternative ? block.candidateJxbId : undefined,
  };
}
