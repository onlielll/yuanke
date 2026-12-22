import type { BlockPlaceholder, CourseItem, OfferedClassView, ScheduleCourseEntry, TimeSlot, WatchlistSchedulePayload } from "../types/ipc.ts";
import { lessonMatchesGroup, ownMajorClasses, addSlotsToBoard, lessonConflictsWithBoard, slotsOverlap, timePattern } from "./scheduleEngine.ts";

export type WeekScope = "all" | "odd" | "even" | "first_half" | "second_half";

const scopes = {
  all: [0xffffffff, ""],
  odd: [0x55555555, "单周"],
  even: [0xaaaaaaaa, "双周"],
  first_half: [0x000000ff, "前8周"],
  second_half: [0xffffff00, "后8周"],
} as const;

export function weekScopeMask(scope: WeekScope): number {
  return scopes[scope][0];
}

export function weekScopeLabel(scope: WeekScope): string {
  return scopes[scope][1];
}

export function slotMatchesWeekScope(weekMask: number, scope: WeekScope): boolean {
  return scope === "all" || weekMask === 0 || (weekMask & weekScopeMask(scope)) !== 0;
}

export function placeholderMatchesWeekScope(block: BlockPlaceholder, scope: WeekScope): boolean {
  return slotMatchesWeekScope(block.weekMask, scope);
}

export function visiblePlaceholders(schedule: WatchlistSchedulePayload, onlyPicked: boolean, scope: WeekScope) {
  return onlyPicked ? [] : (schedule.blockPlaceholders ?? []).filter(block =>
    placeholderMatchesWeekScope(block, scope) && (!block.codePrefix ||
      !schedule.entries.some(e => e.pickedJxbId && e.code.startsWith(block.codePrefix))));
}

/**
 * Pick courses to pass into CompareModal from the timetable inspector:
 * strictly prefer the visible eligible classes (`majorOffered`), keeping their
 * sorted order so recommended/own-major teachers are never displaced by other-college
 * teachers. Only append `otherOffered` when the user explicitly expanded them, and
 * only fall back to `allCachedCourses` when the term has no offered classes at all.
 */
export function selectComparableCourses(
  entry: Pick<ScheduleCourseEntry, "offeredClasses" | "allCachedCourses">,
  majorOffered: OfferedClassView[],
  otherOffered: OfferedClassView[],
  includeOtherGroups: boolean,
  limit = 8
): CourseItem[] {
  const map = new Map<number, CourseItem>();
  const sources = includeOtherGroups ? [...majorOffered, ...otherOffered] : majorOffered;
  for (const oc of sources) {
    if (oc.matchedCourse && !map.has(oc.matchedCourse.id)) {
      map.set(oc.matchedCourse.id, oc.matchedCourse);
      if (map.size >= limit) break;
    }
  }
  if (map.size === 0 && entry.offeredClasses.length === 0) {
    const sorted = [...entry.allCachedCourses].sort(
      (a, b) => (b.rating.score - a.rating.score) || (b.rating.count - a.rating.count)
    );
    for (const c of sorted) {
      if (!map.has(c.id)) {
        map.set(c.id, c);
        if (map.size >= limit) break;
      }
    }
  }
  return Array.from(map.values());
}

export function shouldAutoCollapseSidebar(viewportWidth: number, inspectorOpen: boolean): boolean {
  return inspectorOpen && viewportWidth >= 1280 && viewportWidth < 1440;
}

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
  previewKind?: "persistent" | "focused" | "hover";
  patternCount?: number;
  optionIndex?: number;
  optionCount?: number;
  rawSlots?: TimeSlot[];
  isAlternative?: boolean;
  candidateJxbId?: string;
  patternKey?: string;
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
  rawBlocks: GridBlock[];
  uniqueCourseCount: number;
  hasConflict: boolean;
  pickedCount: number;
}

export interface HoverSpotlightTarget {
  code: string;
  jxbId: string | null;
  patternKey: string | null;
  timeSlots: TimeSlot[];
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
  // Opening a stack clears focus. Never let a transient focus-only preview (4+ patterns)
  // create, join, or bridge stacks: its disappearance would invalidate the selected stack ID.
  // Persistent 2-3 option blocks (optionCount != null) stay on the grid regardless of focus,
  // so they participate in normal stack collapsing and never squeeze a day into 4-6 skinny columns.
  const previews = blocks.filter(isTransientPreview);
  if (previews.length) {
    const stable = layoutDayItems(blocks.filter(b => !isTransientPreview(b)), maxSideBySide);
    const stacks = stable.filter((item): item is ConflictStack => item.kind === "stack");
    const singles = stable.flatMap(item => item.kind === "single" ? [item.block] : []);
    const cards = layoutDayBlocks([...singles, ...previews]);
    const items: DayRenderItem[] = [...stacks];
    for (const block of cards) {
      if (stacks.some(s => s.startPeriod <= block.endPeriod && block.startPeriod <= s.endPeriod)) {
        // Keep the left side of the full-width stack available for inspection.
        block.colCount++;
        block.colIndex++;
      }
      items.push({ kind: "single", block });
    }
    return items;
  }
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
    // Keep all time slices behind each course summary.
    const summaries = new Map<string, GridBlock>();
    for (const block of group) {
      const identity = block.code;
      const prev = summaries.get(identity);
      const parts = block.rawSlots ?? [block];
      if (!prev) {
        summaries.set(identity, { ...block, rawSlots: [...parts] });
        continue;
      }
      prev.rawSlots!.push(...parts);
      prev.startPeriod = Math.min(prev.startPeriod, block.startPeriod);
      prev.endPeriod = Math.max(prev.endPeriod, block.endPeriod);
      prev.weekMask = (prev.weekMask | block.weekMask) >>> 0;
      prev.weeksText = weekRanges(prev.weekMask);
      prev.hasConflict ||= block.hasConflict;
      prev.location = [...new Set(prev.rawSlots!.map(s => s.location).filter(Boolean))].join(" / ");
    }
    if (uniqueCodes.size <= maxSideBySide) {
      // Preserve separate persistent option blocks (e.g. Option 1/3..3/3 of one course) when <= maxSideBySide courses share the slot;
      // merge non-option sub-slots of the same course (e.g. PE4401P Fri 1-4) into one summary block.
      const nonStackBlocks: GridBlock[] = [];
      const nonOptionSummaries = new Map<string, GridBlock>();
      for (const block of group) {
        if (block.optionCount != null) {
          nonStackBlocks.push(block);
          continue;
        }
        const prev = nonOptionSummaries.get(block.code);
        const parts = block.rawSlots ?? [block];
        if (!prev) {
          nonOptionSummaries.set(block.code, { ...block, rawSlots: [...parts] });
          continue;
        }
        prev.rawSlots!.push(...parts);
        prev.startPeriod = Math.min(prev.startPeriod, block.startPeriod);
        prev.endPeriod = Math.max(prev.endPeriod, block.endPeriod);
        prev.weekMask = (prev.weekMask | block.weekMask) >>> 0;
        prev.weeksText = weekRanges(prev.weekMask);
        prev.hasConflict ||= block.hasConflict;
        prev.location = [...new Set(prev.rawSlots!.map(s => s.location).filter(Boolean))].join(" / ");
      }
      for (const block of layoutDayBlocks([...nonOptionSummaries.values(), ...nonStackBlocks])) {
        items.push({ kind: "single", block });
      }
      continue;
    }
    const sorted = [...summaries.values()].sort((a, b) => {
      if (a.isPicked !== b.isPicked) return a.isPicked ? -1 : 1;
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
      rawBlocks: [...group],
      uniqueCourseCount: uniqueCodes.size,
      hasConflict: group.some((b) => !isPreview(b) && b.hasConflict),
      pickedCount: sorted.filter((b) => b.isPicked).length,
    });
  }
  return items;
}

function isPreview(block: GridBlock) {
  return block.isAlternative || block.slotMode === "multi_preview";
}

function isTransientPreview(block: GridBlock) {
  if (!isPreview(block)) return false;
  if (block.previewKind) return block.previewKind !== "persistent";
  return block.optionCount == null;
}

/**
 * Pure hover-spotlight predicates ensuring hovered options highlight ALL of their own
 * weekly sessions (including inside stacks) while red conflict rings ONLY fire on
 * genuinely occupied (picked or fixed) courses — never on other unpicked options.
 */
export function matchesHoveredBlock(
  hovered: HoverSpotlightTarget,
  block: GridBlock
): boolean {
  if (block.code !== hovered.code) return false;
  if (hovered.jxbId && block.candidateJxbId === hovered.jxbId) return true;
  if (hovered.patternKey && block.patternKey === hovered.patternKey) return true;
  return !block.optionCount && block.slotMode !== "multi_preview" && !hovered.jxbId;
}

export function conflictsWithHoveredBlock(
  hovered: HoverSpotlightTarget,
  block: GridBlock
): boolean {
  if (isPreview(block)) return false;
  if (block.code === hovered.code) return false;
  if (hovered.timeSlots.length === 0) return false;
  return (block.rawSlots ?? [block]).some((a) =>
    hovered.timeSlots.some((t) => slotsOverlap(a, t))
  );
}

export function matchesHoveredStack(
  hovered: HoverSpotlightTarget,
  stack: ConflictStack
): boolean {
  const pool = stack.rawBlocks ?? stack.blocks;
  return pool.some((b) => matchesHoveredBlock(hovered, b));
}

export function conflictsWithHoveredStack(
  hovered: HoverSpotlightTarget,
  stack: ConflictStack
): boolean {
  const pool = stack.rawBlocks ?? stack.blocks;
  return pool.some((b) => conflictsWithHoveredBlock(hovered, b));
}

export function getConflictingCodesFor(stack: ConflictStack, keepCode: string): string[] {
  const real = stack.blocks.filter(b => !isPreview(b));
  const kept = real.filter(b => b.code === keepCode).flatMap(b => b.rawSlots ?? [b]);
  return [...new Set(real.filter(b => b.code !== keepCode &&
    (b.rawSlots ?? [b]).some(slot => kept.some(other => slotsOverlap(slot, other)))).map(b => b.code))];
}

/**
 * Assign side-by-side columns to overlapping blocks on the same day
 * (e.g. odd-week / even-week classes sharing the same period) so cards never overlap.
 */
export function layoutDayBlocks<T extends Pick<GridBlock, "code" | "startPeriod" | "endPeriod">>(blocks: T[]) {
  if (blocks.length === 0) return [];
  const sorted = [...blocks].sort((a, b) => {
    if (a.startPeriod !== b.startPeriod) return a.startPeriod - b.startPeriod;
    if (b.endPeriod !== a.endPeriod) return b.endPeriod - a.endPeriod;
    return a.code.localeCompare(b.code);
  });

  // Group into connected overlap clusters
  const result: Array<T & { colIndex: number; colCount: number }> = [];
  let cluster: T[] = [];
  let clusterEnd = -1;

  const flushCluster = () => {
    if (cluster.length === 0) return;
    const colEnds: number[] = [];
    const assigned: Array<{ block: T; colIndex: number }> = [];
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

export const matchesGroupName = lessonMatchesGroup;

export function weekRanges(mask: number) {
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
  const merged: GridBlock[] = [];
  for (const slot of slots) {
    const prev = merged.find(b => b.day === slot.day && b.location === slot.location &&
      b.startPeriod <= slot.endPeriod && b.endPeriod >= slot.startPeriod && (
        b.weekMask === slot.weekMask ||
        (b.startPeriod <= slot.startPeriod && b.endPeriod >= slot.endPeriod &&
          ((b.weekMask & slot.weekMask) >>> 0) === slot.weekMask) ||
        (slot.startPeriod <= b.startPeriod && slot.endPeriod >= b.endPeriod &&
          ((b.weekMask & slot.weekMask) >>> 0) === b.weekMask)
      ));
    if (prev) {
      prev.startPeriod = Math.min(prev.startPeriod, slot.startPeriod);
      prev.endPeriod = Math.max(prev.endPeriod, slot.endPeriod);
      prev.weekMask = (prev.weekMask | slot.weekMask) >>> 0;
      prev.weeksText = weekRanges(prev.weekMask);
      prev.rawSlots!.push(slot);
    } else {
      merged.push({ ...base, ...slot, rawSlots: [slot], key: "", weeksText: slot.weeksText || weekRanges(slot.weekMask) });
    }
  }
  for (const block of merged) {
    block.key = JSON.stringify([keyPrefix, slotKey(block), block.location, blocks.length]);
    blocks.push(block);
  }
}

/**
 * Count distinct time patterns and class count for a course, scoped to the student's
 * own major (`groupName`) when own-major classes exist, otherwise falling back to all classes.
 */
export function countCourseTimePatterns(
  entry: ScheduleCourseEntry,
  groupName?: string | null
): { patternCount: number; classCount: number } {
  const targetGroup = groupName?.trim() || "";
  const candidates = ownMajorClasses(entry, targetGroup, true);
  if (!candidates.length) return { patternCount: 0, classCount: ownMajorClasses(entry, targetGroup).length };
  const patterns = new Set(candidates.map(timePattern));
  return { patternCount: patterns.size, classCount: candidates.length };
}

/**
 * Compute standard weekly timetable blocks from a WatchlistSchedulePayload
 * (used by PNG image export from any tab without duplicating component state).
 */
export function buildScheduleGridBlocks(
  schedule: WatchlistSchedulePayload,
  activeCode?: string | null,
  options?: {
    onlyPicked?: boolean;
    hoveredJxbId?: string | null;
    weekScope?: WeekScope;
    dismissedPatterns?: Readonly<Record<string, readonly string[]>>;
  }
): GridBlock[] {
  const blocks: GridBlock[] = [];
  // Preserve full-term pattern identities and major restrictions for the inspector.
  const scope = options?.weekScope ?? "all";
  const mask = weekScopeMask(scope);
  function visibleSlots(cls: OfferedClassView) {
    const slots = cls.lesson.timeSlots;
    if (scope === "all") return slots;
    return slots.filter(s => slotMatchesWeekScope(s.weekMask, scope))
      .map(s => ({ ...s, weekMask: (s.weekMask & mask) >>> 0 }));
  }
  const occupiedBoard = new Uint32Array(98);
  const groupName = schedule.groupName?.trim() || "";
  const multiPending: Array<{
    entry: ScheduleCourseEntry;
    candidates: OfferedClassView[];
    patternCount: number;
  }> = [];

  for (const entry of schedule.entries) {
    const picked = entry.offeredClasses.find((c) => c.picked);
    if (picked) {
      const pickedSlots = visibleSlots(picked);
      if (scope !== "all" && !pickedSlots.length) continue;
      if (pickedSlots.length) {
        addSlotsToBoard(occupiedBoard, pickedSlots);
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
            candidateJxbId: picked.lesson.jxbId,
            patternKey: timePattern(picked),
            hasConflict: false,
            entry,
          },
          pickedSlots,
          `${entry.code}-picked`
        );
      }
      // If user hovers a different candidate class of this picked course, render a transient live preview
      const hoveredId = options?.hoveredJxbId ?? null;
      if (hoveredId && activeCode === entry.code && hoveredId !== picked.lesson.jxbId) {
        const hoveredCls = entry.offeredClasses.find(
          (c) => c.lesson.jxbId === hoveredId && c.lesson.timeSlots.length > 0
        );
        if (hoveredCls && timePattern(hoveredCls) !== timePattern(picked)) {
          const teacher = hoveredCls.lesson.mainTeacher || hoveredCls.lesson.teachers;
          pushMergedBlocks(blocks, {
            code: entry.code,
            courseName: entry.courseName || entry.code,
            pickedTeacher: teacher ? `${teacher} · 预览时段` : "预览时段",
            teacherCount: entry.offeredClasses.length,
            bestScore: hoveredCls.matchedCourse?.rating.score ?? null,
            totalReviews: hoveredCls.matchedCourse?.rating.count ?? 0,
            isPicked: false,
            slotMode: "multi_preview",
            previewKind: "hover",
            isAlternative: true,
            candidateJxbId: hoveredCls.lesson.jxbId,
            patternKey: timePattern(hoveredCls),
            hasConflict: false,
            entry,
          }, visibleSlots(hoveredCls), `${entry.code}-hover-${hoveredCls.lesson.jxbId}`);
        }
      }
      continue;
    }

    if (options?.onlyPicked) continue;
    const candidateClasses = ownMajorClasses(entry, groupName, true);
    if (candidateClasses.length > 0) {
      const patterns = new Set(candidateClasses.map(timePattern));
      if (patterns.size === 1) {
        const rep = candidateClasses[0];
        const singleTeacher =
          candidateClasses.length === 1
            ? rep.lesson.mainTeacher || rep.lesson.teachers || null
            : null;
        const fixedSlots = visibleSlots(rep);
        if (!fixedSlots.length) continue;
        addSlotsToBoard(occupiedBoard, fixedSlots);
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
            patternKey: timePattern(rep),
            hasConflict: false,
            entry,
          },
          fixedSlots,
          `${entry.code}-fixed`
        );
        // If user hovers an other-college class with a different schedule in CourseSlotInspector,
        // still render its transient live preview without cluttering the default timetable.
        const hoveredId = options?.hoveredJxbId ?? null;
        if (hoveredId && activeCode === entry.code) {
          const hoveredCls = entry.offeredClasses.find((c) => c.lesson.timeSlots.length && c.lesson.jxbId === hoveredId);
          if (hoveredCls && timePattern(hoveredCls) !== timePattern(rep)) {
            const teacher = hoveredCls.lesson.mainTeacher || hoveredCls.lesson.teachers;
            pushMergedBlocks(blocks, {
              code: entry.code,
              courseName: entry.courseName || entry.code,
              pickedTeacher: teacher ? `${teacher} · 预览时段` : "预览时段",
              teacherCount: entry.offeredClasses.length,
              bestScore: hoveredCls.matchedCourse?.rating.score ?? null,
              totalReviews: hoveredCls.matchedCourse?.rating.count ?? 0,
              isPicked: false,
              slotMode: "multi_preview",
              previewKind: "hover",
              isAlternative: true,
              candidateJxbId: hoveredCls.lesson.jxbId,
              patternKey: timePattern(hoveredCls),
              hasConflict: false,
              entry,
            }, visibleSlots(hoveredCls), `${entry.code}-hover-${hoveredCls.lesson.jxbId}`);
          }
        }
        continue;
      }
      if (patterns.size >= 4 && activeCode !== entry.code) continue;
      multiPending.push({ entry, candidates: candidateClasses, patternCount: patterns.size });
    }
  }

  for (const item of multiPending) {
    const ranked = item.candidates.flatMap(cls => {
      const slots = visibleSlots(cls);
      if (!slots.length) return [];
      const lesson = scope === "all" ? cls.lesson : { ...cls.lesson, timeSlots: slots };
      return [{
        cls, slots,
        conflict: lessonConflictsWithBoard(lesson, occupiedBoard) ? 1 : 0,
        inGroup: item.entry.recommendedJxbIds?.length || groupName && matchesGroupName(lesson.jxbzc, groupName) ? 1 : 0,
        score: cls.matchedCourse?.rating.score ?? 0,
        count: cls.matchedCourse?.rating.count ?? 0,
      }];
    });
    ranked.sort((a, b) => {
      if (a.conflict !== b.conflict) return a.conflict - b.conflict;
      if (b.inGroup !== a.inGroup) return b.inGroup - a.inGroup;
      if (b.score !== a.score) return b.score - a.score;
      return b.count - a.count;
    });
    const seen = new Set<string>();
    const dismissedSet = new Set(options?.dismissedPatterns?.[item.entry.code] ?? []);
    const hoveredId = options?.hoveredJxbId ?? null;
    if (hoveredId) {
      const hoveredIdx = ranked.findIndex(r => r.cls.lesson.jxbId === hoveredId);
      if (hoveredIdx > 0 && !dismissedSet.has(timePattern(ranked[hoveredIdx].cls))) {
        const [hoveredItem] = ranked.splice(hoveredIdx, 1);
        // Keep hovered class inside the preview set (for 4+ pattern courses, always render it even if beyond the first 7 patterns)
        if (item.patternCount >= 4) ranked.unshift(hoveredItem);
        else ranked.splice(hoveredIdx, 0, hoveredItem);
      }
    }
    const selected: Array<{ candidate: OfferedClassView; slots: TimeSlot[]; key: string }> = [];
    for (const { cls: candidate, slots } of ranked) {
      const key = timePattern(candidate);
      if (dismissedSet.has(key) || seen.has(key)) continue;
      seen.add(key);
      selected.push({ candidate, slots, key });
      if (selected.length === 7) break;
    }
    for (let idx = 0; idx < selected.length; idx++) {
      const { candidate, slots, key } = selected[idx];
      const isAlternative = idx > 0;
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
        previewKind: item.patternCount <= 3 ? "persistent" : "focused",
        patternCount: item.patternCount,
        ...(item.patternCount <= 3 && selected.length > 1
          ? { optionCount: selected.length, optionIndex: idx + 1 }
          : {}),
        isAlternative,
        candidateJxbId: candidate.lesson.jxbId,
        patternKey: key,
        hasConflict: false,
        entry: item.entry,
      }, slots, `${item.entry.code}-preview-${candidate.lesson.jxbId}`);
    }
    // If user hovers an other-college class (outside own-major candidates) or a class beyond the 7-pattern cap
    // while inspecting this multi-pattern course, append its transient live preview block too.
    if (hoveredId && activeCode === item.entry.code) {
      const hoveredCls = item.entry.offeredClasses.find(
        (c) => c.lesson.jxbId === hoveredId && c.lesson.timeSlots.length > 0
      );
      if (hoveredCls && !seen.has(timePattern(hoveredCls))) {
        const teacher = hoveredCls.lesson.mainTeacher || hoveredCls.lesson.teachers;
        pushMergedBlocks(blocks, {
          code: item.entry.code,
          courseName: item.entry.courseName || item.entry.code,
          pickedTeacher: teacher ? `${teacher} · 预览时段` : "预览时段",
          teacherCount: item.entry.offeredClasses.length,
          bestScore: hoveredCls.matchedCourse?.rating.score ?? null,
          totalReviews: hoveredCls.matchedCourse?.rating.count ?? 0,
          isPicked: false,
          slotMode: "multi_preview",
          previewKind: "hover",
          patternCount: item.patternCount,
          isAlternative: true,
          candidateJxbId: hoveredCls.lesson.jxbId,
          patternKey: timePattern(hoveredCls),
          hasConflict: false,
          entry: item.entry,
        }, visibleSlots(hoveredCls), `${item.entry.code}-hover-${hoveredCls.lesson.jxbId}`);
      }
    }
  }

  // Exploring an alternative does not change which classes occupy the timetable.
  // Compare exact underlying raw TimeSlots so merging visual sub-blocks never introduces false conflicts.
  const scheduled = blocks.filter(block => block.slotMode !== "multi_preview");
  for (const block of blocks) {
    const aParts = block.rawSlots ?? [block];
    block.hasConflict = scheduled.some((other) => {
      if (other.code === block.code) return false;
      const bParts = other.rawSlots ?? [other];
      return aParts.some((a) => bParts.some((b) => slotsOverlap(a, b)));
    });
  }
  return blocks;
}

export function focusForBlock(
  previous: { activeCode: string | null; candidateJxbId?: string } | string | null,
  block: GridBlock
): { activeCode: string | null; candidateJxbId?: string } {
  const prevCode =
    typeof previous === "string" || previous === null ? previous : previous.activeCode;
  const prevCandidate =
    typeof previous === "object" && previous !== null ? previous.candidateJxbId : undefined;
  const isCandidateBlock = Boolean(
    (block.isAlternative || block.slotMode === "multi_preview") && block.candidateJxbId
  );

  if (prevCode !== block.code) {
    return {
      activeCode: block.code,
      candidateJxbId: isCandidateBlock ? block.candidateJxbId : undefined,
    };
  }
  // Same course clicked again: switch to the clicked option if it differs from current candidate
  if (
    typeof previous === "object" &&
    previous !== null &&
    isCandidateBlock &&
    prevCandidate !== block.candidateJxbId
  ) {
    return {
      activeCode: block.code,
      candidateJxbId: block.candidateJxbId,
    };
  }
  if (block.isAlternative && typeof previous === "string") {
    return {
      activeCode: block.code,
      candidateJxbId: block.candidateJxbId,
    };
  }
  return { activeCode: null, candidateJxbId: undefined };
}
