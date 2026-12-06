import React from "react";
import { createPortal } from "react-dom";
import {
  AlertTriangle,
  Calendar,
  Check,
  ChevronDown,
  ChevronRight,
  Clock,
  GitCompare,
  MapPin,
  Search,
  Star,
  Users,
  X,
} from "lucide-react";
import { cn } from "@/lib/utils";
import { isUnrecognizedCourse, slotsOverlap } from "@/lib/scheduleEngine";
import type {
  CourseItem,
  OfferedClassView,
  ScheduleCourseEntry,
  TimeSlot,
  WatchlistSchedulePayload,
} from "@/types/ipc";
import { Badge, Button, Card } from "@/components/ui/primitives";
import { MiniDistributionBar, RatingBadge } from "@/components/RatingBadge";

const DAYS = ["周一", "周二", "周三", "周四", "周五", "周六", "周日"];
const PERIOD_TIMES = [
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
const ROW_HEIGHT = 44;

interface GridBlock {
  key: string;
  code: string;
  courseName: string;
  day: number;
  startPeriod: number;
  endPeriod: number;
  weeksText: string;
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
function layoutDayBlocks(blocks: GridBlock[]): PositionedBlock[] {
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

function parityBadge(weeksText: string): string | null {
  if (!weeksText) return null;
  const segments = weeksText
    .split(/[,，;；]+/)
    .map((s) => s.trim())
    .filter(Boolean);
  if (segments.length === 0) return null;
  const allOdd = segments.every((s) => s.includes("单") && !s.includes("双"));
  const allEven = segments.every((s) => s.includes("双") && !s.includes("单"));
  if (allOdd) return "单";
  if (allEven) return "双";
  return null;
}

function slotKey(s: TimeSlot): string {
  return `${s.day}-${s.startPeriod}-${s.endPeriod}-${s.weekMask}`;
}

const COURSE_PALETTE_COUNT = 8;

function coursePaletteStyle(colorIndex: number): React.CSSProperties {
  const idx = ((colorIndex % COURSE_PALETTE_COUNT) + COURSE_PALETTE_COUNT) % COURSE_PALETTE_COUNT;
  return {
    "--c-fill": `var(--course-${idx}-fill)`,
    "--c-tint": `var(--course-${idx}-tint)`,
    "--c-dash": `var(--course-${idx}-dash)`,
    "--c-ink": `var(--course-${idx}-ink)`,
    "--c-text": `var(--course-${idx}-text)`,
    "--c-ring": `var(--course-${idx}-ring)`,
  } as React.CSSProperties;
}

function matchesGroupName(jxbzc: string, groupName: string): boolean {
  const target = groupName.trim();
  if (!target || !jxbzc) return false;
  return jxbzc
    .split(/[;；]/)
    .map((s) => s.trim())
    .some((name) => name === target);
}

export function WeeklyTimetable({
  schedule,
  onPickClass,
  onToggleStar,
  onOpenCourse,
  onOpenTeacher,
  onBrowseSlot,
  onCompareCourses,
  onRemoveCode,
}: {
  schedule: WatchlistSchedulePayload;
  onPickClass: (code: string, jxbId: string | null) => Promise<void>;
  onToggleStar: (courseId: number) => Promise<void>;
  onOpenCourse: (courseId: number) => void;
  onOpenTeacher?: (name: string, teacherId?: number | null) => void;
  onBrowseSlot?: (day: number, period: number) => void;
  onCompareCourses: (courses: CourseItem[]) => void;
  onRemoveCode: (code: string) => Promise<void>;
}) {
  const [activeCode, setActiveCode] = React.useState<string | null>(null);
  const [busyJxb, setBusyJxb] = React.useState<string | null>(null);
  const [mobileShelfOpen, setMobileShelfOpen] = React.useState(false);
  const [mobileViewMode, setMobileViewMode] = React.useState<"day" | "week">("day");
  const canIdentifyCodes = schedule.catalogSynced || !schedule.termId;
  const [selectedDay, setSelectedDay] = React.useState<number>(() => {
    const d = new Date().getDay();
    return d >= 1 && d <= 5 ? d : 1;
  });

  const activeEntry = React.useMemo(
    () => schedule.entries.find((e) => e.code === activeCode) ?? null,
    [schedule.entries, activeCode]
  );

  // Assign stable distinct hues (0..7) per unique course code in this watchlist
  const courseColorMap = React.useMemo(() => {
    const map = new Map<string, number>();
    let next = 0;
    for (const entry of schedule.entries) {
      if (!map.has(entry.code)) {
        map.set(entry.code, next % COURSE_PALETTE_COUNT);
        next += 1;
      }
    }
    return map;
  }, [schedule.entries]);

  const toggleCourseFocus = React.useCallback((code: string) => {
    setActiveCode((prev) => (prev === code ? null : code));
  }, []);

  // Build grid blocks:
  // 1. If a course has a picked teaching class -> place its exact slots on the grid (solid accent).
  // 2. If not picked yet, and all offered classes share a single fixed schedule pattern -> place on the grid as "固定时段·待选老师".
  // 3. If a course has multiple schedule patterns -> also place a smart conflict-free highest-rated preview class onto the grid
  //    as a distinct amber dashed card ("多时段可选"), AND keep it in the top quick-switch shelf!
  const { gridBlocks, flexibleEntries, visibleDays } = React.useMemo(() => {
    const blocks: GridBlock[] = [];
    const flexible: ScheduleCourseEntry[] = [];
    const occupiedSlots: TimeSlot[] = [];
    const multiPending: Array<{
      entry: ScheduleCourseEntry;
      candidates: OfferedClassView[];
      patternCount: number;
    }> = [];

    // Helper: merge multiple week-segments of the SAME course at the SAME day+period into 1 card
    const pushMergedBlocks = (
      base: Omit<GridBlock, "key" | "day" | "startPeriod" | "endPeriod" | "weeksText" | "location">,
      slots: TimeSlot[],
      fallbackLocation: string,
      keyPrefix: string
    ) => {
      const merged = new Map<
        string,
        { day: number; startPeriod: number; endPeriod: number; weeks: string[]; location: string }
      >();
      for (const s of slots) {
        const k = `${s.day}-${s.startPeriod}-${s.endPeriod}`;
        const cur = merged.get(k);
        if (cur) {
          if (s.weeksText && !cur.weeks.includes(s.weeksText)) cur.weeks.push(s.weeksText);
          if (!cur.location && s.location) cur.location = s.location;
        } else {
          merged.set(k, {
            day: s.day,
            startPeriod: s.startPeriod,
            endPeriod: s.endPeriod,
            weeks: s.weeksText ? [s.weeksText] : [],
            location: s.location || fallbackLocation,
          });
        }
      }
      for (const [k, m] of merged.entries()) {
        blocks.push({
          ...base,
          key: `${keyPrefix}-${k}`,
          day: m.day,
          startPeriod: m.startPeriod,
          endPeriod: m.endPeriod,
          weeksText: m.weeks.join(", "),
          location: m.location,
        });
      }
    };

    for (const entry of schedule.entries) {
      const picked = entry.offeredClasses.find((c) => c.picked);
      if (picked) {
        if (!picked.lesson.timeSlots.length) {
          flexible.push(entry);
          continue;
        }
        occupiedSlots.push(...picked.lesson.timeSlots);
        pushMergedBlocks(
          {
            code: entry.code,
            courseName: entry.courseName || entry.code,
            pickedTeacher: picked.lesson.mainTeacher || picked.lesson.teachers,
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
          `${entry.code}-${picked.lesson.jxbId}`
        );
        continue;
      }

      // Check if classes (preferring this major's recommended group when bound) share a single fixed schedule pattern
      const classesWithSlots = entry.offeredClasses.filter((c) => c.lesson.timeSlots.length > 0);
      const groupClasses = schedule.groupName
        ? classesWithSlots.filter((c) => matchesGroupName(c.lesson.jxbzc, schedule.groupName))
        : [];
      const candidateClasses = groupClasses.length > 0 ? groupClasses : classesWithSlots;
      if (candidateClasses.length > 0) {
        const patterns = new Set(
          candidateClasses.map((c) =>
            c.lesson.timeSlots
              .map(slotKey)
              .sort()
              .join("|")
          )
        );
        if (patterns.size === 1) {
          const rep = candidateClasses[0];
          const singleTeacher =
            candidateClasses.length === 1
              ? rep.lesson.mainTeacher || rep.lesson.teachers || null
              : null;
          const hasConflict = rep.conflictsWith.length > 0 ||
            rep.lesson.timeSlots.some(s => occupiedSlots.some(o => slotsOverlap(s, o)));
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

        // Multi-slot course: queue for smart preview placement after fixed/picked slots are recorded
        flexible.push(entry);
        multiPending.push({ entry, candidates: candidateClasses, patternCount: patterns.size });
        continue;
      }

      flexible.push(entry);
    }

    // Place a conflict-free highest-rated preview slot onto the grid for each multi-slot course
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
        const aCount = a.matchedCourse?.rating.count ?? 0;
        const bCount = b.matchedCourse?.rating.count ?? 0;
        return bCount - aCount;
      });
      const preview = sorted[0];
      if (!preview) continue;
      const baseOccupied = [...occupiedSlots];
      const hasBaseConflict = (cls: OfferedClassView) =>
        cls.conflictsWith.length > 0 ||
        cls.lesson.timeSlots.some((s) => baseOccupied.some((o) => slotsOverlap(s, o)));
      const hasConflict = hasBaseConflict(preview);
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

      // When the user focuses this multi-slot course, also reveal its other distinct candidate time patterns
      // on the timetable (up to 6 extra patterns) so they can visually compare all options at once.
      if (activeCode === item.entry.code) {
        const seenPatterns = new Set<string>([
          preview.lesson.timeSlots.map(slotKey).sort().join("|"),
        ]);
        let added = 0;
        for (const alt of sorted.slice(1)) {
          if (added >= 6) break;
          if (alt.lesson.timeSlots.length === 0) continue;
          const pKey = alt.lesson.timeSlots.map(slotKey).sort().join("|");
          if (seenPatterns.has(pKey)) continue;
          seenPatterns.add(pKey);
          added += 1;
          const altTeacher = alt.lesson.mainTeacher || alt.lesson.teachers || "";
          pushMergedBlocks(
            {
              code: item.entry.code,
              courseName: item.entry.courseName || item.entry.code,
              pickedTeacher: altTeacher ? `${altTeacher} · 备选时段` : "备选时段",
              teacherCount: item.candidates.length,
              bestScore: alt.matchedCourse?.rating.score ?? null,
              totalReviews: alt.matchedCourse?.rating.count ?? 0,
              isPicked: false,
              slotMode: "multi_preview",
              patternCount: item.patternCount,
              hasConflict: hasBaseConflict(alt),
              entry: item.entry,
            },
            alt.lesson.timeSlots,
            alt.lesson.location,
            `${item.entry.code}-alt-${alt.lesson.jxbId}`
          );
        }
      }
    }

    const maxDay = blocks.reduce((m, b) => Math.max(m, b.day), 5);
    return {
      gridBlocks: blocks,
      flexibleEntries: flexible,
      visibleDays: Math.min(7, Math.max(5, maxDay)),
    };
  }, [schedule.entries, schedule.groupName, activeCode]);

  React.useEffect(() => {
    if (selectedDay > visibleDays) {
      setSelectedDay(1);
    }
  }, [selectedDay, visibleDays]);

  const handlePick = async (code: string, jxbId: string | null) => {
    setBusyJxb(jxbId ?? "__clear__");
    try {
      await onPickClass(code, jxbId);
    } finally {
      setBusyJxb(null);
    }
  };

  return (
    <div className="space-y-4">
      {/* Flexible / Multi-slot courses shelf (collapsed by default on mobile, expanded on desktop) */}
      {flexibleEntries.length > 0 && (
        <Card className="p-3 md:p-3.5">
          <button
            type="button"
            onClick={() => setMobileShelfOpen((v) => !v)}
            className="flex w-full items-center justify-between gap-2 text-left md:cursor-default"
          >
            <div className="flex items-center gap-2 min-w-0">
              <Clock className="h-3.5 w-3.5 shrink-0 text-accent" />
              <span className="text-xs font-semibold text-foreground whitespace-nowrap">
                待定或可换时段的课程（{flexibleEntries.length} 门）
              </span>
              <span className="truncate text-[11.5px] text-muted">点选换时段</span>
            </div>
            <span className="lg:hidden inline-flex items-center gap-1 text-[11px] text-accent shrink-0">
              {mobileShelfOpen ? "收起" : "展开"}
              {mobileShelfOpen ? (
                <ChevronDown className="h-3.5 w-3.5" />
              ) : (
                <ChevronRight className="h-3.5 w-3.5" />
              )}
            </span>
          </button>
          <div
            className={cn(
              "mt-2.5 flex-wrap gap-2",
              mobileShelfOpen ? "flex" : "hidden lg:flex"
            )}
          >
            {flexibleEntries.map((entry) => {
              const selected = activeCode === entry.code;
              const picked = entry.offeredClasses.find(c => c.picked);
              const score = picked ? picked.matchedCourse?.rating.score : entry.bestOfferedScore;
              const count = picked ? picked.matchedCourse?.rating.count ?? 0 : entry.totalReviews;
              return (
                <button
                  key={entry.code}
                  type="button"
                  onClick={() => setActiveCode(selected ? null : entry.code)}
                  className={cn(
                    "group inline-flex items-center gap-2 rounded-lg border px-3 py-1.5 text-left text-xs transition-all cursor-pointer",
                    selected
                      ? "border-accent bg-accent-soft text-accent shadow-xs"
                      : "border-border bg-surface-subtle/50 text-foreground hover:border-accent/40 hover:bg-surface-subtle"
                  )}
                >
                  <span className="font-mono text-[11px] font-semibold text-accent">
                    {entry.code}
                  </span>
                  {canIdentifyCodes && isUnrecognizedCourse(entry) ? (
                    <Badge tone="neutral">未识别课号</Badge>
                  ) : entry.courseName && entry.courseName !== entry.code ? (
                    <span className="max-w-[160px] truncate font-medium">{entry.courseName}</span>
                  ) : null}
                  {entry.offeredClasses.length > 0 && (
                    <span className="text-[11px] text-muted">
                      {entry.offeredClasses.some(c => c.picked && !c.lesson.timeSlots.length) ? "已选班次时间待定" : `${entry.offeredClasses.length} 班`}
                    </span>
                  )}
                  {score != null && count > 0 && (
                    <RatingBadge
                      score={score}
                      count={count}
                      size="sm"
                    />
                  )}
                </button>
              );
            })}
          </div>
        </Card>
      )}

      {/* Main Split: Weekly Grid / Mobile Day View + Inspector */}
      <div
        className={cn(
          "grid gap-4 items-start",
          activeEntry ? "grid-cols-1 xl:grid-cols-[1fr_340px]" : "grid-cols-1"
        )}
      >
        {/* Timetable Card */}
        <Card className="overflow-hidden">
          <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border px-3.5 md:px-4 py-2.5">
            <div className="flex flex-wrap items-center gap-2 text-xs min-w-0">
              <Calendar className="h-3.5 w-3.5 shrink-0 text-accent" />
              <span className="font-semibold text-foreground whitespace-nowrap">
                {schedule.termId ? `${schedule.termId.replace("_", " 第")}学期` : "周课表"}
              </span>
              {schedule.groupName && <Badge tone="accent">{schedule.groupName}</Badge>}
            </div>

            {/* Mobile Day / Week Switcher */}
            <div className="flex md:hidden items-center rounded-lg border border-border bg-surface-subtle p-0.5 text-[11px]">
              <button
                type="button"
                onClick={() => setMobileViewMode("day")}
                className={cn(
                  "rounded-md px-2.5 py-0.5 font-medium transition-colors",
                  mobileViewMode === "day"
                    ? "bg-surface text-foreground shadow-xs"
                    : "text-muted"
                )}
              >
                按天
              </button>
              <button
                type="button"
                onClick={() => setMobileViewMode("week")}
                className={cn(
                  "rounded-md px-2.5 py-0.5 font-medium transition-colors",
                  mobileViewMode === "week"
                    ? "bg-surface text-foreground shadow-xs"
                    : "text-muted"
                )}
              >
                整周
              </button>
            </div>

            <div className="hidden md:flex shrink-0 items-center gap-3 text-[11.5px] text-muted whitespace-nowrap">
              {activeCode ? (
                <button
                  type="button"
                  onClick={() => setActiveCode(null)}
                  className="hidden lg:inline text-accent hover:underline cursor-pointer"
                >
                  已聚焦 {activeCode} · 点此取消
                </button>
              ) : onBrowseSlot ? (
                <span className="hidden lg:inline text-muted/85">点课卡聚焦 · 点空白格找课</span>
              ) : null}
              <span className="inline-flex items-center gap-1.5">
                <span
                  className="h-2.5 w-2.5 rounded-sm"
                  style={{ backgroundColor: "var(--course-0-fill)" }}
                />
                已选定
              </span>
              <span className="inline-flex items-center gap-1.5">
                <span
                  className="h-2.5 w-2.5 rounded-sm border border-dashed"
                  style={{
                    borderColor: "var(--course-1-dash)",
                    backgroundColor: "var(--course-1-tint)",
                  }}
                />
                待选班
              </span>
              <span className="inline-flex items-center gap-1.5">
                <span className="h-2.5 w-2.5 rounded-sm course-card-conflict" />
                撞课冲突
              </span>
            </div>
          </div>

          {/* Mobile Apple-Calendar Style Day View */}
          {mobileViewMode === "day" && (
            <div className="md:hidden p-3 space-y-3">
              {/* Day selector pills */}
              <div className="grid gap-1.5" style={{ gridTemplateColumns: `repeat(${visibleDays}, minmax(0, 1fr))` }}>
                {Array.from({ length: visibleDays }, (_, idx) => {
                  const dayNum = idx + 1;
                  const count = gridBlocks.filter((b) => b.day === dayNum).length;
                  const active = selectedDay === dayNum;
                  return (
                    <button
                      key={dayNum}
                      type="button"
                      onClick={() => setSelectedDay(dayNum)}
                      className={cn(
                        "flex flex-col items-center justify-center rounded-xl border py-2 text-xs transition-all",
                        active
                          ? "border-accent bg-accent text-white font-semibold shadow-xs"
                          : "border-border bg-surface-subtle/60 text-foreground"
                      )}
                    >
                      <span>{DAYS[idx]}</span>
                      <span
                        className={cn(
                          "mt-0.5 text-[10px]",
                          active ? "text-white/80" : "text-muted"
                        )}
                      >
                        {count > 0 ? `${count} 门` : "空"}
                      </span>
                    </button>
                  );
                })}
              </div>

              {/* Day courses list */}
              {(() => {
                const dayList = gridBlocks
                  .filter((b) => b.day === selectedDay)
                  .sort((a, b) => a.startPeriod - b.startPeriod || a.endPeriod - b.endPeriod);
                if (dayList.length === 0) {
                  return (
                    <div className="rounded-xl border border-dashed border-border py-10 text-center text-xs text-muted">
                      {DAYS[selectedDay - 1]}暂无排课
                    </div>
                  );
                }
                return (
                  <div className="space-y-2">
                    {dayList.map((block) => {
                      const parity = parityBadge(block.weeksText);
                      const startTime = PERIOD_TIMES[Math.max(0, block.startPeriod - 1)] || "";
                      const colorIdx = courseColorMap.get(block.code) ?? 0;
                      const isSelected = activeCode === block.code;
                      const isDimmed = activeCode !== null && !isSelected && !block.hasConflict;
                      const isSolid = block.slotMode === "picked" && !block.hasConflict;
                      return (
                        <button
                          key={block.key}
                          type="button"
                          onClick={() => toggleCourseFocus(block.code)}
                          style={coursePaletteStyle(colorIdx)}
                          className={cn(
                            "flex w-full items-stretch gap-3 rounded-xl p-3 text-left transition-all cursor-pointer",
                            block.hasConflict
                              ? "course-card-conflict"
                              : block.slotMode === "picked"
                                ? "course-card-picked"
                                : "course-card-pending",
                            isSelected && "course-card-selected",
                            isDimmed && "course-card-dimmed"
                          )}
                        >
                          <div
                            className={cn(
                              "flex min-w-[3.75rem] shrink-0 flex-col items-center justify-center rounded-lg px-1.5 py-1 text-center",
                              isSolid ? "bg-white/15" : "bg-surface/85"
                            )}
                          >
                            <span
                              className={cn(
                                "font-mono text-xs font-semibold whitespace-nowrap",
                                isSolid ? "text-white" : "text-foreground"
                              )}
                            >
                              {block.startPeriod}-{block.endPeriod}节
                            </span>
                            <span
                              className={cn(
                                "font-mono text-[10px]",
                                isSolid ? "text-white/75" : "text-muted"
                              )}
                            >
                              {startTime}
                            </span>
                          </div>
                          <div className="min-w-0 flex-1 space-y-1">
                            <div className="flex items-start justify-between gap-2">
                              <div className="min-w-0 flex items-center gap-1.5 flex-wrap">
                                <span
                                  className={cn(
                                    "text-[13px] font-semibold leading-snug",
                                    isSolid ? "text-white" : block.hasConflict ? "text-bad" : "text-current"
                                  )}
                                >
                                  {block.courseName}
                                </span>
                                {parity && (
                                  <span
                                    className={cn(
                                      "rounded px-1.5 py-0.5 text-[10.5px] font-semibold",
                                      isSolid
                                        ? "bg-white/20 text-white"
                                        : "bg-surface/80 text-current"
                                    )}
                                  >
                                    {parity}周
                                  </span>
                                )}
                              </div>
                              {block.bestScore !== null && block.totalReviews > 0 && (
                                isSolid ? (
                                  <span className="shrink-0 rounded-md bg-white/20 px-1.5 py-0.5 font-mono text-[11px] font-semibold text-white">
                                    {block.bestScore.toFixed(1)}
                                  </span>
                                ) : (
                                  <RatingBadge
                                    score={block.bestScore}
                                    count={block.totalReviews}
                                    size="sm"
                                  />
                                )
                              )}
                            </div>
                            <div
                              className={cn(
                                "flex flex-wrap items-center gap-x-2.5 gap-y-0.5 text-[11.5px]",
                                isSolid ? "text-white/85" : "opacity-85"
                              )}
                            >
                              <span>
                                {block.pickedTeacher || `${block.teacherCount} 位老师可选`}
                              </span>
                              {block.location && (
                                <span
                                  className={cn(
                                    "inline-flex items-center gap-0.5",
                                    isSolid ? "text-white/75" : "opacity-75"
                                  )}
                                >
                                  <MapPin className="h-3 w-3" />
                                  {block.location}
                                </span>
                              )}
                            </div>
                            <div className="flex items-center gap-1.5 pt-0.5">
                              {block.hasConflict ? (
                                <Badge tone="bad">! 撞课冲突</Badge>
                              ) : block.slotMode === "picked" ? (
                                <span className="inline-flex items-center rounded-md bg-white/18 px-2 py-0.5 text-[11px] font-medium text-white">
                                  已选定
                                </span>
                              ) : block.slotMode === "multi_preview" ? (
                                <Badge tone="warn">多时段 · 点此换班</Badge>
                              ) : (
                                <Badge tone="neutral">固定时段</Badge>
                              )}
                              {block.weeksText && (
                                <span
                                  className={cn(
                                    "truncate text-[10.5px]",
                                    isSolid ? "text-white/70" : "opacity-70"
                                  )}
                                >
                                  {block.weeksText}
                                </span>
                              )}
                            </div>
                          </div>
                        </button>
                      );
                    })}
                  </div>
                );
              })()}
            </div>
          )}

          <div className={cn("overflow-x-auto", mobileViewMode === "day" && "hidden md:block")}>
            <div style={{ minWidth: `${Math.max(760, visibleDays * 145)}px` }}>
              {/* Day headers */}
              <div
                className="grid border-b border-border bg-surface-subtle/50 text-xs font-semibold text-secondary"
                style={{ gridTemplateColumns: `54px repeat(${visibleDays}, minmax(0, 1fr))` }}
              >
                <div className="px-2 py-2 text-center text-[11px] text-muted">节次</div>
                {DAYS.slice(0, visibleDays).map((d) => (
                  <div key={d} className="border-l border-border px-2 py-2 text-center">
                    {d}
                  </div>
                ))}
              </div>

              {/* Grid Body */}
              <div
                className="relative grid"
                style={{
                  gridTemplateColumns: `54px repeat(${visibleDays}, minmax(0, 1fr))`,
                  height: `${PERIOD_TIMES.length * ROW_HEIGHT}px`,
                }}
              >
                {/* Time axis column */}
                <div className="flex flex-col">
                  {PERIOD_TIMES.map((time, idx) => (
                    <div
                      key={idx}
                      style={{ height: `${ROW_HEIGHT}px` }}
                      className={cn(
                        "flex flex-col items-center justify-center border-b border-border/60 text-[10.5px] leading-tight text-muted",
                        (idx === 3 || idx === 7 || idx === 9) && "period-band-divider"
                      )}
                    >
                      <span className="font-mono font-semibold text-secondary">{idx + 1}</span>
                      <span className="font-mono opacity-75">{time}</span>
                    </div>
                  ))}
                </div>

                {/* Day columns */}
                {Array.from({ length: visibleDays }, (_, dayIdx) => {
                  const dayNum = dayIdx + 1;
                  const dayBlocks = layoutDayBlocks(gridBlocks.filter((b) => b.day === dayNum));
                  return (
                    <div key={dayNum} className="relative border-l border-border">
                      {/* Background period cells (clickable to clear focus or search courses in this slot) */}
                      {PERIOD_TIMES.map((_, pIdx) => (
                        <button
                          key={pIdx}
                          type="button"
                          onClick={() => {
                            if (activeCode) {
                              setActiveCode(null);
                              return;
                            }
                            onBrowseSlot?.(dayNum, pIdx + 1);
                          }}
                          title={
                            activeCode
                              ? "点击空白格取消课程聚焦"
                              : onBrowseSlot
                                ? `查找${DAYS[dayIdx]}第 ${pIdx + 1} 节附近课程`
                                : undefined
                          }
                          style={{ height: `${ROW_HEIGHT}px` }}
                          className={cn(
                            "block w-full border-b border-border/50 text-left transition-colors",
                            (onBrowseSlot || activeCode) && "hover:bg-accent-soft/35 cursor-pointer",
                            (pIdx === 3 || pIdx === 7 || pIdx === 9) && "period-band-divider"
                          )}
                        />
                      ))}

                      {/* Course blocks (side-by-side columns when overlapping) */}
                      {dayBlocks.map((block) => {
                        const maxP = PERIOD_TIMES.length;
                        const start = Math.max(1, Math.min(maxP, block.startPeriod));
                        const end = Math.max(start, Math.min(maxP, block.endPeriod));
                        const top = (start - 1) * ROW_HEIGHT + 2;
                        const height = (end - start + 1) * ROW_HEIGHT - 4;
                        const isSelected = activeCode === block.code;
                        const isDimmed = activeCode !== null && !isSelected && !block.hasConflict;
                        const colorIdx = courseColorMap.get(block.code) ?? 0;
                        const widthPct = 100 / block.colCount;
                        const leftPct = block.colIndex * widthPct;
                        const parity = parityBadge(block.weeksText);
                        const isSolid = block.slotMode === "picked" && !block.hasConflict;

                        return (
                          <div
                            key={block.key}
                            role="button"
                            tabIndex={0}
                            aria-pressed={isSelected}
                            title={`${block.courseName} · ${block.pickedTeacher || `${block.teacherCount}位老师可选`}${block.weeksText ? ` · ${block.weeksText}` : ""}${block.location ? ` · ${block.location}` : ""}`}
                            onClick={() => toggleCourseFocus(block.code)}
                            onKeyDown={(e) => {
                              if (e.key === "Enter" || e.key === " ") {
                                e.preventDefault();
                                toggleCourseFocus(block.code);
                              }
                            }}
                            style={{
                              ...coursePaletteStyle(colorIdx),
                              top: `${top}px`,
                              height: `${height}px`,
                              left: `calc(${leftPct}% + 2px)`,
                              width: `calc(${widthPct}% - 4px)`,
                            }}
                            className={cn(
                              "group absolute overflow-hidden rounded-lg p-1.5 text-left transition-all duration-150 cursor-pointer flex flex-col justify-between",
                              block.hasConflict
                                ? "course-card-conflict"
                                : block.slotMode === "picked"
                                  ? "course-card-picked"
                                  : "course-card-pending",
                              isSelected && "course-card-selected",
                              isDimmed && "course-card-dimmed"
                            )}
                          >
                            <button
                              type="button"
                              title="移出当前课表"
                              onClick={(e) => {
                                e.stopPropagation();
                                if (activeCode === block.code) setActiveCode(null);
                                onRemoveCode(block.code);
                              }}
                              className={cn(
                                "hidden group-hover:flex absolute right-1 top-1 h-4 w-4 items-center justify-center rounded-full transition-colors cursor-pointer",
                                isSolid
                                  ? "bg-black/20 text-white hover:bg-black/35"
                                  : "bg-surface/90 text-muted hover:text-bad"
                              )}
                            >
                              <X className="h-2.5 w-2.5" />
                            </button>
                            <div className="min-w-0 pr-2">
                              <div className="flex items-start gap-1 min-w-0">
                                {block.hasConflict && (
                                  <span className="mt-0.5 shrink-0 rounded bg-bad px-1 text-[9.5px] font-semibold leading-tight text-white">
                                    ! 撞课
                                  </span>
                                )}
                                {parity && (
                                  <span
                                    className={cn(
                                      "mt-0.5 shrink-0 rounded px-1 text-[9.5px] font-semibold leading-tight",
                                      isSolid
                                        ? "bg-white/22 text-white"
                                        : block.hasConflict
                                          ? "bg-bad/15 text-bad"
                                          : "bg-surface/80 text-current"
                                    )}
                                  >
                                    {parity}
                                  </span>
                                )}
                                {block.slotMode === "multi_preview" && !block.hasConflict && block.colCount < 2 && (
                                  <span className="mt-0.5 shrink-0 rounded bg-surface/80 px-1 text-[9.5px] font-semibold leading-tight opacity-90">
                                    多时段
                                  </span>
                                )}
                                <span className="line-clamp-2 break-words text-[11px] font-semibold leading-tight">
                                  {block.courseName}
                                </span>
                              </div>
                              <div
                                className={cn(
                                  "truncate text-[10.5px] leading-tight mt-0.5",
                                  isSolid ? "text-white/85" : "opacity-80"
                                )}
                              >
                                {block.isPicked
                                  ? block.pickedTeacher
                                  : block.pickedTeacher || `${block.teacherCount} 位老师可选`}
                              </div>
                            </div>

                            {height >= 64 && (
                              <div className="flex items-center justify-between gap-1 text-[10px]">
                                <span
                                  className={cn(
                                    "truncate font-mono",
                                    isSolid ? "text-white/75" : "opacity-70"
                                  )}
                                >
                                  {block.location || block.code}
                                </span>
                                {block.bestScore !== null && block.totalReviews > 0 && (
                                  <span
                                    className={cn(
                                      "shrink-0 rounded px-1 py-0.2 font-mono font-semibold",
                                      isSolid
                                        ? "bg-white/20 text-white"
                                        : block.hasConflict
                                          ? "bg-surface/90 text-bad"
                                          : "bg-ok-soft text-ok"
                                    )}
                                  >
                                    {block.bestScore.toFixed(1)}
                                  </span>
                                )}
                              </div>
                            )}
                          </div>
                        );
                      })}
                    </div>
                  );
                })}
              </div>
            </div>
          </div>
        </Card>

        {/* Desktop Right-Side Panel (xl+) */}
        {activeEntry && (
          <div className="hidden xl:block">
            <CourseSlotInspector
              entry={activeEntry}
              canIdentifyCodes={canIdentifyCodes}
              groupName={schedule.groupName}
              busyJxb={busyJxb}
              onClose={() => setActiveCode(null)}
              onPick={(jxbId) => handlePick(activeEntry.code, jxbId)}
              onToggleStar={onToggleStar}
              onOpenCourse={onOpenCourse}
              onOpenTeacher={onOpenTeacher}
              onBrowseSlot={onBrowseSlot}
              onCompareCourses={onCompareCourses}
              onRemoveCode={async () => {
                const code = activeEntry.code;
                setActiveCode(null);
                await onRemoveCode(code);
              }}
            />
          </div>
        )}
      </div>

      {/* Mobile / Tablet Bottom Sheet via Portal (avoids CSS transform containing-block traps) */}
      {activeEntry &&
        typeof document !== "undefined" &&
        createPortal(
          <div
            className="xl:hidden fixed inset-0 z-50 flex items-end bg-black/35 backdrop-blur-[2px]"
            onMouseDown={(e) => {
              if (e.target === e.currentTarget) setActiveCode(null);
            }}
          >
            <div className="max-h-[82vh] w-full overflow-y-auto rounded-t-2xl bg-background pb-[env(safe-area-inset-bottom)] shadow-2xl">
              <CourseSlotInspector
                entry={activeEntry}
                canIdentifyCodes={canIdentifyCodes}
                groupName={schedule.groupName}
                busyJxb={busyJxb}
                onClose={() => setActiveCode(null)}
                onPick={(jxbId) => handlePick(activeEntry.code, jxbId)}
                onToggleStar={onToggleStar}
                onOpenCourse={onOpenCourse}
                onOpenTeacher={onOpenTeacher}
                onBrowseSlot={onBrowseSlot}
                onCompareCourses={onCompareCourses}
                onRemoveCode={async () => {
                  const code = activeEntry.code;
                  setActiveCode(null);
                  await onRemoveCode(code);
                }}
              />
            </div>
          </div>,
          document.body
        )}
    </div>
  );
}

function CourseSlotInspector({
  entry,
  canIdentifyCodes,
  groupName,
  busyJxb,
  onClose,
  onPick,
  onToggleStar,
  onOpenCourse,
  onOpenTeacher,
  onBrowseSlot,
  onCompareCourses,
  onRemoveCode,
}: {
  entry: ScheduleCourseEntry;
  canIdentifyCodes: boolean;
  groupName: string;
  busyJxb: string | null;
  onClose: () => void;
  onPick: (jxbId: string | null) => void;
  onToggleStar: (courseId: number) => Promise<void>;
  onOpenCourse: (courseId: number) => void;
  onOpenTeacher?: (name: string, teacherId?: number | null) => void;
  onBrowseSlot?: (day: number, period: number) => void;
  onCompareCourses: (courses: CourseItem[]) => void;
  onRemoveCode: () => Promise<void>;
}) {
  const unrecognized = canIdentifyCodes && isUnrecognizedCourse(entry);
  const [onlyNonConflicting, setOnlyNonConflicting] = React.useState(false);
  const [showOtherGroups, setShowOtherGroups] = React.useState(false);

  React.useEffect(() => {
    setShowOtherGroups(false);
  }, [entry.code]);

  const { majorOffered, otherOffered, hasGroupSplit } = React.useMemo(() => {
    const filtered = [...entry.offeredClasses].filter(
      (c) => !onlyNonConflicting || c.conflictsWith.length === 0 || c.picked
    );
    const sortFn = (a: OfferedClassView, b: OfferedClassView) => {
      if (a.picked !== b.picked) return a.picked ? -1 : 1;
      const aConf = a.conflictsWith.length > 0 ? 1 : 0;
      const bConf = b.conflictsWith.length > 0 ? 1 : 0;
      if (aConf !== bConf) return aConf - bConf;
      const sa = a.matchedCourse?.rating.score ?? -1;
      const sb = b.matchedCourse?.rating.score ?? -1;
      if (sb !== sa) return sb - sa;
      return (b.matchedCourse?.rating.count ?? 0) - (a.matchedCourse?.rating.count ?? 0);
    };

    if (!groupName) {
      return {
        majorOffered: filtered.sort(sortFn),
        otherOffered: [] as OfferedClassView[],
        hasGroupSplit: false,
      };
    }

    const major: OfferedClassView[] = [];
    const other: OfferedClassView[] = [];
    for (const oc of filtered) {
      if (oc.picked || matchesGroupName(oc.lesson.jxbzc, groupName)) {
        major.push(oc);
      } else {
        other.push(oc);
      }
    }
    if (major.length === 0) {
      return {
        majorOffered: filtered.sort(sortFn),
        otherOffered: [] as OfferedClassView[],
        hasGroupSplit: false,
      };
    }
    return {
      majorOffered: major.sort(sortFn),
      otherOffered: other.sort(sortFn),
      hasGroupSplit: other.length > 0,
    };
  }, [entry.offeredClasses, groupName, onlyNonConflicting]);

  const firstSlot = React.useMemo(() => {
    const picked = entry.offeredClasses.find((c) => c.picked);
    if (picked) return picked.lesson.timeSlots[0] ?? null;
    const first = majorOffered.find((c) => c.lesson.timeSlots.length > 0);
    return first?.lesson.timeSlots[0] ?? null;
  }, [entry.offeredClasses, majorOffered]);

  const comparableCourses = React.useMemo(() => {
    const map = new Map<number, CourseItem>();
    for (const oc of entry.offeredClasses) {
      if (oc.matchedCourse) map.set(oc.matchedCourse.id, oc.matchedCourse);
    }
    if (map.size === 0) {
      for (const c of entry.allCachedCourses) map.set(c.id, c);
    }
    return Array.from(map.values()).slice(0, 8);
  }, [entry]);

  const communityCategories = React.useMemo(() => {
    const set = new Set<string>();
    for (const c of entry.allCachedCourses) {
      for (const cat of c.categories ?? []) {
        if (cat.trim()) set.add(cat.trim());
      }
    }
    return Array.from(set);
  }, [entry.allCachedCourses]);

  return (
    <Card className="flex max-h-[650px] flex-col overflow-hidden">
      <div className="flex items-start justify-between gap-2 border-b border-border px-4 py-3.5">
        <div className="min-w-0">
          <div className="flex flex-wrap items-center gap-1.5">
            <Badge tone="accent" className="font-mono">
              {entry.code}
            </Badge>
            {unrecognized && <Badge tone="neutral">未识别课号</Badge>}
            {entry.credit > 0 && <Badge tone="neutral">{entry.credit} 学分</Badge>}
            {entry.courseNature && <Badge tone="neutral">{entry.courseNature}</Badge>}
            {communityCategories.map((cat) => (
              <Badge key={cat} tone="warn">
                {cat}
              </Badge>
            ))}
          </div>
          {entry.courseName && entry.courseName !== entry.code && (
            <h3 className="mt-1.5 text-sm font-semibold text-foreground leading-snug">{entry.courseName}</h3>
          )}
          {entry.department && <p className="text-[11.5px] text-muted">{entry.department}</p>}
        </div>
        <button
          type="button"
          onClick={onClose}
          className="rounded-lg p-1 text-muted hover:bg-surface-subtle hover:text-foreground cursor-pointer"
        >
          <X className="h-4 w-4" />
        </button>
      </div>

      {/* Inspector actions */}
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border bg-surface-subtle/35 px-4 py-2 text-xs">
        <label className="flex items-center gap-1.5 text-secondary cursor-pointer select-none">
          <input
            type="checkbox"
            checked={onlyNonConflicting}
            onChange={(e) => setOnlyNonConflicting(e.target.checked)}
            className="accent-accent"
          />
          隐藏冲突时段
        </label>
        <div className="flex items-center gap-1.5">
          {onBrowseSlot && firstSlot && (
            <Button
              variant="ghost"
              size="sm"
              onClick={() => onBrowseSlot(firstSlot.day, firstSlot.startPeriod)}
              title="按此时段筛选全校可选课程"
            >
              <Search className="h-3.5 w-3.5" />
              此时段课程
            </Button>
          )}
          {comparableCourses.length >= 2 && (
            <Button
              variant="outline"
              size="sm"
              onClick={() => onCompareCourses(comparableCourses)}
            >
              <GitCompare className="h-3.5 w-3.5 text-accent" />
              对比老师
            </Button>
          )}
          <Button variant="ghost" size="sm" className="text-muted hover:text-bad" onClick={onRemoveCode}>
            移出课表
          </Button>
        </div>
      </div>

      {/* Offered teachers list */}
      <div className="flex-1 overflow-y-auto">
        {majorOffered.length === 0 && otherOffered.length === 0 ? (
          <div className="p-6 text-center text-xs text-muted">
            {unrecognized
              ? "开课目录与社区评分中均未找到该课号，请检查课号是否正确。"
              : !canIdentifyCodes
                ? "暂未加载本学期开课目录。"
                : entry.offeredClasses.length === 0
                ? "当前学期开课目录中未找到该课号的教学班，可切换到「课程列表」查看历史授课老师。"
                : "所有可选时段均与已选定课程冲突，取消勾选「隐藏冲突时段」可查看全部。"}
          </div>
        ) : (
          <>
            {hasGroupSplit && (
              <div className="bg-accent-soft/35 px-4 py-1.5 text-[11px] font-semibold text-accent border-b border-border/60">
                本专业推荐班次（{majorOffered.length}）
              </div>
            )}
            <div className="divide-y divide-border/70">
              {majorOffered.map((oc) => (
                <OfferedClassCard
                  key={oc.lesson.jxbId}
                  oc={oc}
                  courseSynced={entry.allCachedCourses.length > 0}
                  isMajorGroup={matchesGroupName(oc.lesson.jxbzc, groupName)}
                  busy={busyJxb !== null}
                  onPick={() => onPick(oc.picked ? null : oc.lesson.jxbId)}
                  onToggleStar={onToggleStar}
                  onOpenCourse={onOpenCourse}
                  onOpenTeacher={onOpenTeacher}
                />
              ))}
            </div>

            {hasGroupSplit && otherOffered.length > 0 && (
              <div className="border-t border-border">
                <button
                  type="button"
                  onClick={() => setShowOtherGroups((v) => !v)}
                  className="flex w-full items-center justify-between bg-surface-subtle/50 px-4 py-2.5 text-xs font-medium text-secondary hover:bg-surface-subtle hover:text-foreground cursor-pointer transition-colors"
                >
                  <span className="inline-flex items-center gap-1.5">
                    {showOtherGroups ? (
                      <ChevronDown className="h-3.5 w-3.5" />
                    ) : (
                      <ChevronRight className="h-3.5 w-3.5" />
                    )}
                    其他学院 / 全校班次（{otherOffered.length} 个）
                  </span>
                  <span className="text-[11px] text-muted">
                    {showOtherGroups ? "收起" : "展开查看"}
                  </span>
                </button>
                {showOtherGroups && (
                  <div className="divide-y divide-border/70 border-t border-border/60">
                    {otherOffered.map((oc) => (
                      <OfferedClassCard
                        key={oc.lesson.jxbId}
                        oc={oc}
                        courseSynced={entry.allCachedCourses.length > 0}
                        isMajorGroup={false}
                        busy={busyJxb !== null}
                        onPick={() => onPick(oc.picked ? null : oc.lesson.jxbId)}
                        onToggleStar={onToggleStar}
                        onOpenCourse={onOpenCourse}
                        onOpenTeacher={onOpenTeacher}
                      />
                    ))}
                  </div>
                )}
              </div>
            )}
          </>
        )}
      </div>
    </Card>
  );
}

function OfferedClassCard({
  oc,
  courseSynced,
  isMajorGroup,
  busy,
  onPick,
  onToggleStar,
  onOpenCourse,
  onOpenTeacher,
}: {
  oc: OfferedClassView;
  courseSynced: boolean;
  isMajorGroup: boolean;
  busy: boolean;
  onPick: () => void;
  onToggleStar: (courseId: number) => Promise<void>;
  onOpenCourse: (courseId: number) => void;
  onOpenTeacher?: (name: string, teacherId?: number | null) => void;
}) {
  const course = oc.matchedCourse;
  const hasConflict = oc.conflictsWith.length > 0;
  const teacherDisplay = oc.lesson.mainTeacher || oc.lesson.teachers || "待定教师";

  return (
    <div
      className={cn(
        "p-3.5 transition-colors",
        oc.picked && "bg-accent-soft/45"
      )}
    >
      <div className="flex items-start justify-between gap-2">
        <div className="min-w-0">
          <div className="flex flex-wrap items-center gap-1.5">
            {onOpenTeacher && teacherDisplay !== "待定教师" ? (
              <button
                type="button"
                onClick={() => onOpenTeacher(teacherDisplay, course?.mainTeacher?.id ?? null)}
                title="点击查看该老师全部历史课程评分"
                className="text-[13.5px] font-semibold text-foreground hover:text-accent hover:underline cursor-pointer text-left"
              >
                {teacherDisplay}
              </button>
            ) : (
              <span className="text-[13.5px] font-semibold text-foreground">
                {teacherDisplay}
              </span>
            )}
            {isMajorGroup && <Badge tone="accent">本专业</Badge>}
            {course?.mainTeacher?.title && (
              <span className="text-[11px] text-muted">{course.mainTeacher.title}</span>
            )}
            {course && (
              <button
                type="button"
                onClick={() => onToggleStar(course.id)}
                className="rounded p-0.5 text-muted hover:text-warn cursor-pointer"
                title={course.starred ? "取消星标" : "标记为意向老师"}
              >
                <Star
                  className={cn(
                    "h-3.5 w-3.5",
                    course.starred && "fill-warn text-warn"
                  )}
                />
              </button>
            )}
          </div>
          {oc.lesson.teachers && oc.lesson.teachers !== oc.lesson.mainTeacher && (
            <div className="text-[11px] text-muted truncate">合上：{oc.lesson.teachers}</div>
          )}
        </div>

        <div className="flex shrink-0 items-center gap-1.5">
          {course ? (
            <RatingBadge score={course.rating.score} count={course.rating.count} size="sm" />
          ) : (
            <Badge tone="neutral">{courseSynced ? "暂无此课评分" : "未同步评分"}</Badge>
          )}
        </div>
      </div>

      {/* Schedule & classroom details */}
      <div className="mt-2 space-y-1 text-[11.5px] text-secondary">
        {oc.lesson.scheduleText && (
          <div className="flex items-start gap-1.5">
            <Clock className="mt-0.5 h-3 w-3 shrink-0 text-muted" />
            <span className="leading-snug">{oc.lesson.scheduleText}</span>
          </div>
        )}
        <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-muted">
          {(oc.lesson.location || oc.lesson.campus) && (
            <span className="inline-flex items-center gap-1">
              <MapPin className="h-3 w-3" />
              {oc.lesson.campus ? `${oc.lesson.campus} · ` : ""}
              {oc.lesson.location || "待定"}
            </span>
          )}
          {oc.lesson.capacity > 0 && (
            <span className="inline-flex items-center gap-1 font-mono">
              <Users className="h-3 w-3" />
              {oc.lesson.enrolledCount}/{oc.lesson.capacity}
            </span>
          )}
        </div>
      </div>

      {/* Rating bar if matched */}
      {course && course.rating.count > 0 && (
        <div className="mt-2 flex items-center gap-2 text-[11px] text-muted">
          <MiniDistributionBar rating={course.rating} />
          <span className="font-mono">
            均分 {course.rating.avg.toFixed(2)} · {course.rating.count} 评
          </span>
        </div>
      )}

      {/* Conflict warning */}
      {hasConflict && (
        <div className="mt-2 flex items-start gap-1.5 rounded-lg bg-bad-soft px-2.5 py-1.5 text-[11px] text-bad">
          <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
          <span>与已选课程冲突：{oc.conflictsWith.join("、")}</span>
        </div>
      )}

      {/* Action buttons */}
      <div className="mt-2.5 flex items-center justify-between gap-2">
        <Button
          variant={oc.picked ? "primary" : "outline"}
          size="sm"
          disabled={busy}
          onClick={onPick}
        >
          {oc.picked && <Check className="h-3 w-3" />}
          {oc.picked ? "已选定上表" : "选定此班"}
        </Button>
        {course && (
          <Button variant="ghost" size="sm" onClick={() => onOpenCourse(course.id)}>
            评价与 AI 总结 →
          </Button>
        )}
      </div>
    </div>
  );
}
