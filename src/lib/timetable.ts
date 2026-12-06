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

function matchesGroupName(jxbzc: string, groupName: string): boolean {
  const target = groupName.trim();
  if (!target || !jxbzc) return false;
  return jxbzc
    .split(/[;；]/)
    .map((s) => s.trim())
    .some((name) => name === target);
}

/**
 * Compute standard weekly timetable blocks from a WatchlistSchedulePayload
 * (used by PNG image export from any tab without duplicating component state).
 */
export function buildScheduleGridBlocks(schedule: WatchlistSchedulePayload): GridBlock[] {
  const blocks: GridBlock[] = [];
  const occupiedSlots: TimeSlot[] = [];
  const multiPending: Array<{
    entry: ScheduleCourseEntry;
    candidates: OfferedClassView[];
    patternCount: number;
  }> = [];

  const pushMergedBlocks = (
    base: Omit<GridBlock, "key" | "day" | "startPeriod" | "endPeriod" | "weeksText" | "weekMask" | "location">,
    slots: TimeSlot[],
    fallbackLocation: string,
    keyPrefix: string
  ) => {
    const grouped = new Map<
      string,
      { day: number; startPeriod: number; endPeriod: number; weeks: string[]; mask: number; locations: string[] }
    >();
    for (const s of slots) {
      const gKey = `${s.day}-${s.startPeriod}-${s.endPeriod}`;
      const prev = grouped.get(gKey);
      const wt = (s.weeksText || "").trim();
      const loc = (s.location || fallbackLocation || "").trim();
      if (prev) {
        if (wt && !prev.weeks.includes(wt)) prev.weeks.push(wt);
        prev.mask |= s.weekMask;
        if (loc && !prev.locations.includes(loc)) prev.locations.push(loc);
      } else {
        grouped.set(gKey, {
          day: s.day,
          startPeriod: s.startPeriod,
          endPeriod: s.endPeriod,
          weeks: wt ? [wt] : [],
          mask: s.weekMask,
          locations: loc ? [loc] : [],
        });
      }
    }
    let idx = 0;
    for (const g of grouped.values()) {
      blocks.push({
        ...base,
        key: `${keyPrefix}-${idx++}`,
        day: g.day,
        startPeriod: g.startPeriod,
        endPeriod: g.endPeriod,
        weeksText: g.weeks.join("，"),
        weekMask: g.mask >>> 0,
        location: g.locations.join(" / "),
      });
    }
  };

  for (const entry of schedule.entries) {
    const picked = entry.offeredClasses.find((c) => c.picked);
    if (picked) {
      if (!picked.lesson.timeSlots.length) continue;
      occupiedSlots.push(...picked.lesson.timeSlots);
      pushMergedBlocks(
        {
          code: entry.code,
          courseName: entry.courseName || entry.code,
          pickedTeacher: picked.lesson.mainTeacher || picked.lesson.teachers || "已选班",
          teacherCount: entry.offeredClasses.length,
          bestScore: picked.matchedCourse?.rating.score ?? null,
          totalReviews: picked.matchedCourse?.rating.count ?? 0,
          isPicked: true,
          slotMode: "picked",
          hasConflict: picked.conflictsWith.length > 0,
          entry,
        },
        picked.lesson.timeSlots,
        picked.lesson.location,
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
        const hasConflict =
          rep.conflictsWith.length > 0 ||
          rep.lesson.timeSlots.some((s) => occupiedSlots.some((o) => slotsOverlap(s, o)));
        occupiedSlots.push(...rep.lesson.timeSlots);
        pushMergedBlocks(
          {
            code: entry.code,
            courseName: entry.courseName || entry.code,
            pickedTeacher: singleTeacher ? `${singleTeacher}（推荐）` : null,
            teacherCount: candidateClasses.length,
            bestScore: singleTeacher ? rep.matchedCourse?.rating.score ?? null : entry.bestOfferedScore,
            totalReviews: singleTeacher ? rep.matchedCourse?.rating.count ?? 0 : entry.totalReviews,
            isPicked: false,
            slotMode: "fixed",
            hasConflict,
            entry,
          },
          rep.lesson.timeSlots,
          singleTeacher ? rep.lesson.location : "",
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
    const hasConflict = hasOccupiedConflict(preview);
    occupiedSlots.push(...preview.lesson.timeSlots);
    const previewTeacher = preview.lesson.mainTeacher || preview.lesson.teachers || "";
    pushMergedBlocks(
      {
        code: item.entry.code,
        courseName: item.entry.courseName || item.entry.code,
        pickedTeacher: previewTeacher
          ? `${previewTeacher} · ${item.candidates.length}班可换`
          : `${item.candidates.length} 个班次可选`,
        teacherCount: item.candidates.length,
        bestScore: preview.matchedCourse?.rating.score ?? null,
        totalReviews: preview.matchedCourse?.rating.count ?? 0,
        isPicked: false,
        slotMode: "multi_preview",
        patternCount: item.patternCount,
        hasConflict,
        entry: item.entry,
      },
      preview.lesson.timeSlots,
      preview.lesson.location,
      `${item.entry.code}-preview-${preview.lesson.jxbId}`
    );
  }

  return blocks;
}
