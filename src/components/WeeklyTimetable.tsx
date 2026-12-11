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
import { DAYS, PERIOD_TIMES, nextStableCourseColors, layoutDayItems, buildScheduleGridBlocks, focusForBlock, matchesGroupName, parityBadge, type ConflictStack, type DayRenderItem, type GridBlock } from "@/lib/timetable";
import { cn } from "@/lib/utils";
import { isUnrecognizedCourse } from "@/lib/scheduleEngine";
import type {
  CourseItem,
  OfferedClassView,
  ScheduleCourseEntry,
  WatchlistSchedulePayload,
} from "@/types/ipc";
import { Badge, Button, Card, useOverlay } from "@/components/ui/primitives";
import { MiniDistributionBar, RatingBadge } from "@/components/RatingBadge";

const ROW_HEIGHT = 44;

function coursePaletteStyle(idx: number): React.CSSProperties {
  return {
    "--c-fill": `var(--course-${idx}-fill)`,
    "--c-tint": `var(--course-${idx}-tint)`,
    "--c-dash": `var(--course-${idx}-dash)`,
    "--c-ink": `var(--course-${idx}-ink)`,
    "--c-text": `var(--course-${idx}-text)`,
    "--c-ring": `var(--course-${idx}-ring)`,
  } as React.CSSProperties;
}

export const WeeklyTimetable = React.memo(function WeeklyTimetable({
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
  const [focus, setFocus] = React.useState<{ activeCode: string | null; candidateJxbId?: string }>({ activeCode: null });
  const [activeStackId, setActiveStackId] = React.useState<string | null>(null);
  const { activeCode } = focus;
  const setActiveCode = (code: string | null) => {
    if (code !== null) setActiveStackId(null);
    setFocus({ activeCode: code });
  };
  const focusBlock = (block: GridBlock) => {
    setActiveStackId(null);
    setFocus(previous => focusForBlock(previous.activeCode, block));
  };
  const [busyJxb, setBusyJxb] = React.useState<string | null>(null);
  const [resolvingStack, setResolvingStack] = React.useState(false);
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

  const [compact, setCompact] = React.useState(() =>
    typeof window !== "undefined" && window.matchMedia("(width < 80rem)").matches);
  React.useEffect(() => {
    const media = window.matchMedia("(width < 80rem)");
    const resize = () => setCompact(media.matches);
    media.addEventListener("change", resize);
    return () => media.removeEventListener("change", resize);
  }, []);
  const stableColorsRef = React.useRef<{ watchlistId: string; map: Map<string, number> }>({
    watchlistId: "",
    map: new Map(),
  });
  const colors = React.useMemo(() => {
    stableColorsRef.current = nextStableCourseColors(
      stableColorsRef.current,
      schedule.watchlistId,
      schedule.entries
    );
    return stableColorsRef.current.map;
  }, [schedule.watchlistId, schedule.entries]);

  const { gridBlocks, flexibleEntries, visibleDays, dayItemsByDay, stacksById } = React.useMemo(() => {
    const gridBlocks = buildScheduleGridBlocks(schedule, activeCode);
    const fixedCodes = new Set(gridBlocks.filter(block => block.slotMode !== "multi_preview").map(block => block.code));
    const visibleDays = Math.min(7, gridBlocks.reduce((max, block) => Math.max(max, block.day), 5));
    const dayItemsByDay = new Map<number, DayRenderItem[]>();
    const stacksById = new Map<string, ConflictStack>();
    for (let day = 1; day <= visibleDays; day++) {
      const items = layoutDayItems(gridBlocks.filter((b) => b.day === day));
      dayItemsByDay.set(day, items);
      for (const item of items) {
        if (item.kind === "stack") stacksById.set(item.id, item);
      }
    }
    return {
      gridBlocks,
      flexibleEntries: schedule.entries.filter(entry => !fixedCodes.has(entry.code)),
      visibleDays,
      dayItemsByDay,
      stacksById,
    };
  }, [schedule, activeCode]);

  const activeStack = activeStackId ? (stacksById.get(activeStackId) ?? null) : null;
  const hasInspector = Boolean(activeEntry || activeStack);
  const closeInspector = () => {
    setActiveCode(null);
    setActiveStackId(null);
  };
  const sheetRef = useOverlay(hasInspector && compact, closeInspector);

  const handleKeepOnlyFromStack = async (keepCode: string, removeCodes: string[]) => {
    if (resolvingStack) return;
    setResolvingStack(true);
    try {
      for (const code of removeCodes) {
        if (code !== keepCode) await onRemoveCode(code);
      }
      setActiveStackId(null);
      setActiveCode(keepCode);
    } finally {
      setResolvingStack(false);
    }
  };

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
    <div>
      {/* Flexible / Multi-slot courses shelf (single-row on desktop + smooth collapse so deleting never snaps the grid) */}
      <div
        className={cn(
          "grid transition-[grid-template-rows,opacity,margin] duration-180 ease-out",
          flexibleEntries.length > 0 ? "mb-4 grid-rows-[1fr] opacity-100" : "mb-0 grid-rows-[0fr] opacity-0 pointer-events-none"
        )}
        aria-hidden={flexibleEntries.length === 0}
      >
        <div className="overflow-hidden">
          <Card className="p-3 md:p-3.5">
            <button
              type="button"
              tabIndex={flexibleEntries.length === 0 ? -1 : undefined}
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
                "mt-2.5 flex-wrap gap-2 lg:flex-nowrap lg:overflow-x-auto lg:overflow-y-hidden lg:pb-0.5",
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
                      "group inline-flex shrink-0 items-center gap-2 rounded-lg border px-3 py-1.5 text-left text-xs transition-colors cursor-pointer",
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
        </div>
      </div>

      {/* Main Split: Weekly Grid / Mobile Day View + Inspector */}
      <div
        className={cn(
          "grid gap-4 items-start",
          hasInspector && !compact ? "grid-cols-[minmax(0,1fr)_340px]" : "grid-cols-1"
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
                        "flex flex-col items-center justify-center rounded-xl border py-2 text-xs transition-colors",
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
                      const parity = parityBadge(block.weekMask);
                      const startTime = PERIOD_TIMES[Math.max(0, block.startPeriod - 1)] || "";
                      const colorIdx = colors.get(block.code) ?? 0;
                      const isSelected = activeCode === block.code;
                      const isDimmed = activeCode !== null && !isSelected && !block.hasConflict;
                      const isSolid = block.slotMode === "picked" && !block.hasConflict;
                      return (
                        <button
                          key={block.key}
                          type="button"
                          onClick={() => focusBlock(block)}
                          style={coursePaletteStyle(colorIdx)}
                          className={cn(
                            "flex w-full items-stretch gap-3 rounded-xl p-3 text-left transition-colors cursor-pointer",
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
                                  <span className="course-score-badge shrink-0 rounded-md px-1.5 py-0.5 font-mono text-[11px] font-semibold">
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
                                <span className="course-conflict-badge rounded-md px-2 py-0.5 text-[11px] font-semibold">! 撞课冲突</span>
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

          <div className={cn("overflow-x-auto overflow-y-hidden", mobileViewMode === "day" && "hidden md:block")}>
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
                  const dayItems = dayItemsByDay.get(dayNum) ?? [];
                  return (
                    <div key={dayNum} className="relative border-l border-border">
                      {/* Background period cells (clickable to clear focus or search courses in this slot) */}
                      {PERIOD_TIMES.map((_, pIdx) => (
                        <button
                          key={pIdx}
                          type="button"
                          onClick={() => {
                            if (activeCode || activeStackId) {
                              closeInspector();
                              return;
                            }
                            onBrowseSlot?.(dayNum, pIdx + 1);
                          }}
                          title={
                            activeCode || activeStackId
                              ? "点击空白格取消聚焦"
                              : onBrowseSlot
                                ? `查找${DAYS[dayIdx]}第 ${pIdx + 1} 节附近课程`
                                : undefined
                          }
                          style={{ height: `${ROW_HEIGHT}px` }}
                          className={cn(
                            "group/cell relative flex w-full items-center justify-center border-b border-border/50 text-left transition-colors",
                            (onBrowseSlot || activeCode || activeStackId) && "hover:bg-accent-soft/35 cursor-pointer",
                            (pIdx === 3 || pIdx === 7 || pIdx === 9) && "period-band-divider"
                          )}
                        >
                          {!activeCode && !activeStackId && onBrowseSlot && (
                            <span className="pointer-events-none select-none text-[10px] font-medium text-accent/70 opacity-0 transition-opacity duration-150 group-hover/cell:opacity-100">
                              + 挑通识
                            </span>
                          )}
                        </button>
                      ))}

                      {/* Course blocks (1–2 side-by-side; 3+ collapsed into a readable full-width Conflict Stack) */}
                      {dayItems.map((item) => {
                        const maxP = PERIOD_TIMES.length;
                        if (item.kind === "stack") {
                          const start = Math.max(1, Math.min(maxP, item.startPeriod));
                          const end = Math.max(start, Math.min(maxP, item.endPeriod));
                          const top = (start - 1) * ROW_HEIGHT + 2;
                          const height = (end - start + 1) * ROW_HEIGHT - 4;
                          const spanRows = end - start + 1;
                          const isStackSelected = activeStackId === item.id;
                          const uniqueBlocks: GridBlock[] = [];
                          const seenCodes = new Set<string>();
                          for (const b of item.blocks) {
                            if (!seenCodes.has(b.code)) {
                              seenCodes.add(b.code);
                              uniqueBlocks.push(b);
                            }
                          }
                          // Reserve 1 line for "+ 还有 N 门" whenever more courses exist than rows fit,
                          // so 2-period stack cards never clip the remaining-course indicator.
                          const maxLines = spanRows <= 1 ? 1 : spanRows === 2 ? 2 : spanRows === 3 ? 3 : 5;
                          const needsMoreLine = uniqueBlocks.length > maxLines;
                          const shownCount = spanRows <= 1
                            ? 0
                            : needsMoreLine
                              ? Math.max(1, maxLines - 1)
                              : uniqueBlocks.length;
                          const shown = uniqueBlocks.slice(0, shownCount);
                          const hiddenBlocks = uniqueBlocks.slice(shownCount);
                          const hiddenCount = hiddenBlocks.length;
                          const stackLabel = item.hasConflict
                            ? `${item.uniqueCourseCount} 门撞课`
                            : `${item.uniqueCourseCount} 门错周`;

                          return (
                            <button
                              key={item.id}
                              type="button"
                              aria-pressed={isStackSelected}
                              title={`${DAYS[dayIdx]} 第 ${start}–${end} 节有 ${item.uniqueCourseCount} 门${item.hasConflict ? "撞课冲突" : "错周重叠"}，点击展开处理`}
                              onClick={() => {
                                setActiveCode(null);
                                setActiveStackId((cur) => (cur === item.id ? null : item.id));
                              }}
                              style={{
                                top: `${top}px`,
                                height: `${height}px`,
                                left: "2px",
                                width: "calc(100% - 4px)",
                              }}
                              className={cn(
                                "group absolute z-10 flex flex-col overflow-hidden rounded-lg p-1.5 text-left cursor-pointer",
                                item.hasConflict ? "course-card-conflict" : "course-stack-split",
                                isStackSelected && "course-card-selected"
                              )}
                            >
                              <div className="flex items-center justify-between gap-1 shrink-0">
                                {item.hasConflict ? (
                                  <span className="inline-flex items-center gap-1 rounded course-conflict-badge px-1.5 py-0.5 text-[10px] font-semibold leading-none">
                                    <AlertTriangle className="h-2.5 w-2.5" />
                                    {stackLabel}
                                  </span>
                                ) : (
                                  <span className="inline-flex items-center gap-1 rounded bg-surface/90 px-1.5 py-0.5 text-[10px] font-semibold leading-none text-secondary border border-border">
                                    <Clock className="h-2.5 w-2.5 text-accent" />
                                    {stackLabel}
                                  </span>
                                )}
                                <span className="inline-flex items-center gap-0.5 text-[10px] font-medium opacity-85">
                                  {item.hasConflict ? "处理" : "查看"}
                                  <ChevronRight className="h-2.5 w-2.5" />
                                </span>
                              </div>
                              <div className="mt-1 flex-1 min-h-0 space-y-0.5 overflow-hidden">
                                {shown.map((b) => {
                                  const cIdx = colors.get(b.code) ?? 0;
                                  return (
                                    <div
                                      key={b.code}
                                      className="flex items-center gap-1.5 rounded bg-surface/85 dark:bg-surface/70 px-1.5 py-0.5 text-[10.5px] leading-tight text-foreground"
                                    >
                                      <span
                                        className="h-1.5 w-1.5 shrink-0 rounded-full"
                                        style={{ backgroundColor: `var(--course-${cIdx}-fill)` }}
                                      />
                                      <span className="truncate font-medium">{b.courseName}</span>
                                      {b.isPicked && (
                                        <span className="ml-auto shrink-0 rounded bg-ok-soft px-1 text-[9px] font-semibold text-ok">
                                          已选
                                        </span>
                                      )}
                                    </div>
                                  );
                                })}
                                {hiddenCount > 0 && (
                                  <div className="truncate px-1 py-0.5 text-[10px] font-medium leading-tight opacity-85">
                                    + 还有 {hiddenCount} 门{hiddenBlocks[0] ? ` · ${hiddenBlocks[0].courseName}${hiddenCount > 1 ? " 等" : ""}` : ""}
                                  </div>
                                )}
                              </div>
                            </button>
                          );
                        }

                        const block = item.block;
                        const start = Math.max(1, Math.min(maxP, block.startPeriod));
                        const end = Math.max(start, Math.min(maxP, block.endPeriod));
                        const top = (start - 1) * ROW_HEIGHT + 2;
                        const height = (end - start + 1) * ROW_HEIGHT - 4;
                        const isSelected = activeCode === block.code;
                        const isDimmed = (activeCode !== null && !isSelected && !block.hasConflict) || (activeStackId !== null && !block.hasConflict);
                        const colorIdx = colors.get(block.code) ?? 0;
                        const widthPct = 100 / block.colCount;
                        const leftPct = block.colIndex * widthPct;
                        const parity = parityBadge(block.weekMask);
                        const isSolid = block.slotMode === "picked" && !block.hasConflict;

                        return (
                          <div
                            key={block.key}
                            role="button"
                            tabIndex={0}
                            aria-pressed={isSelected}
                            title={`${block.courseName} · ${block.pickedTeacher || `${block.teacherCount}位老师可选`}${block.weeksText ? ` · ${block.weeksText}` : ""}${block.location ? ` · ${block.location}` : ""}`}
                            onClick={() => focusBlock(block)}
                            onKeyDown={(e) => {
                              if (e.target === e.currentTarget && (e.key === "Enter" || e.key === " ")) {
                                e.preventDefault();
                                focusBlock(block);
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
                              "group absolute overflow-hidden rounded-lg p-1.5 text-left cursor-pointer flex flex-col justify-between",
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
                                "hidden group-hover:flex group-focus-within:flex absolute right-1 top-1 h-4 w-4 items-center justify-center rounded-full transition-colors cursor-pointer",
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
                                  <span className="mt-0.5 shrink-0 rounded course-conflict-badge px-1 text-[9.5px] font-semibold leading-tight">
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
                                        ? "course-score-badge"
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

        {/* Desktop Right-Side Panel (!compact — gated identically to mobile sheet to avoid DPI mismatch) */}
        {!compact && activeEntry && (
          <div className="sticky top-16 self-start view-enter">
            <CourseSlotInspector
              entry={activeEntry}
              focus={focus}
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

        {!compact && !activeEntry && activeStack && (
          <div className="sticky top-16 self-start view-enter">
            <ConflictStackInspector
              stack={activeStack}
              colors={colors}
              busy={resolvingStack}
              onClose={() => setActiveStackId(null)}
              onInspectCourse={(code) => setActiveCode(code)}
              onKeepOnly={handleKeepOnlyFromStack}
              onRemoveOne={onRemoveCode}
            />
          </div>
        )}
      </div>

      {/* Mobile / Tablet Bottom Sheet via Portal (avoids CSS transform containing-block traps) */}
      {hasInspector && compact &&
        typeof document !== "undefined" &&
        createPortal(
          <div
            className="backdrop-enter fixed inset-0 z-39 flex items-end bg-black/40"
            onMouseDown={(e) => {
              if (e.target === e.currentTarget) closeInspector();
            }}
          >
            <div ref={sheetRef} role="dialog" aria-modal="true" aria-label={activeEntry ? "选择教学班" : "处理撞课冲突"} tabIndex={-1} className="sheet-enter max-h-[82dvh] w-full overflow-y-auto overscroll-contain rounded-t-2xl bg-background pb-[env(safe-area-inset-bottom)] shadow-2xl">
              {activeEntry ? (
                <CourseSlotInspector
                  entry={activeEntry}
                  focus={focus}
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
              ) : activeStack ? (
                <ConflictStackInspector
                  stack={activeStack}
                  colors={colors}
                  busy={resolvingStack}
                  onClose={() => setActiveStackId(null)}
                  onInspectCourse={(code) => setActiveCode(code)}
                  onKeepOnly={handleKeepOnlyFromStack}
                  onRemoveOne={onRemoveCode}
                />
              ) : null}
            </div>
          </div>,
          document.body
        )}
    </div>
  );
});

function ConflictStackInspector({
  stack,
  colors,
  busy,
  onClose,
  onInspectCourse,
  onKeepOnly,
  onRemoveOne,
}: {
  stack: ConflictStack;
  colors: Map<string, number>;
  busy: boolean;
  onClose: () => void;
  onInspectCourse: (code: string) => void;
  onKeepOnly: (keepCode: string, removeCodes: string[]) => Promise<void>;
  onRemoveOne: (code: string) => Promise<void>;
}) {
  const uniqueBlocks = React.useMemo(() => {
    const out: GridBlock[] = [];
    const seen = new Set<string>();
    for (const b of stack.blocks) {
      if (!seen.has(b.code)) {
        seen.add(b.code);
        out.push(b);
      }
    }
    return out;
  }, [stack.blocks]);

  const allCodes = React.useMemo(() => uniqueBlocks.map((b) => b.code), [uniqueBlocks]);
  const dayName = DAYS[stack.day - 1] ?? `周${stack.day}`;

  return (
    <Card className="flex max-h-[min(650px,calc(100dvh-5.5rem))] flex-col overflow-hidden">
      <div className="flex items-start justify-between gap-2 border-b border-border px-4 py-3">
        <div className="min-w-0">
          <div className="flex items-center gap-1.5">
            {stack.hasConflict ? (
              <AlertTriangle className="h-4 w-4 shrink-0 text-bad" />
            ) : (
              <Clock className="h-4 w-4 shrink-0 text-accent" />
            )}
            <h3 className="text-sm font-semibold text-foreground">
              {dayName} 第 {stack.startPeriod}–{stack.endPeriod} 节 · {uniqueBlocks.length} 门{stack.hasConflict ? "撞课" : "错周重叠"}
            </h3>
          </div>
          <p className="mt-0.5 text-[11px] leading-relaxed text-muted">
            {stack.hasConflict
              ? "可一键「只保留这门」清理其余重叠课，或点「选班 / 详情」切换时段"
              : "这几门课在不同周次占用同一节次，无时间冲突；点「选班 / 详情」可分别调整"}
          </p>
        </div>
        <button
          type="button"
          aria-label="关闭重叠课程面板"
          onClick={onClose}
          className="rounded-md p-1 text-muted hover:bg-surface-subtle hover:text-foreground transition-colors cursor-pointer"
        >
          <X className="h-4 w-4" />
        </button>
      </div>

      <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain divide-y divide-border/70">
        {uniqueBlocks.map((b) => {
          const cIdx = colors.get(b.code) ?? 0;
          const others = allCodes.filter((c) => c !== b.code);
          return (
            <div key={b.code} className="px-4 py-3 space-y-2">
              <div className="flex items-start justify-between gap-2">
                <div className="min-w-0">
                  <div className="flex items-center gap-1.5">
                    <span
                      className="h-2 w-2 shrink-0 rounded-full"
                      style={{ backgroundColor: `var(--course-${cIdx}-fill)` }}
                    />
                    <span className="truncate text-xs font-semibold text-foreground">
                      {b.courseName}
                    </span>
                    {b.isPicked && <Badge tone="ok">已选定</Badge>}
                  </div>
                  <div className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-0.5 text-[11px] text-muted">
                    <span className="font-mono text-accent">{b.code}</span>
                    {b.pickedTeacher && <span>{b.pickedTeacher}</span>}
                    {b.location && <span>{b.location}</span>}
                    {b.weeksText && <span>{b.weeksText}</span>}
                  </div>
                </div>
                {b.bestScore !== null && (
                  <RatingBadge score={b.bestScore} count={b.totalReviews} size="sm" />
                )}
              </div>

              <div className="flex flex-wrap items-center gap-1.5">
                {others.length > 0 && (
                  <Button
                    size="sm"
                    variant="primary"
                    disabled={busy}
                    onClick={() => onKeepOnly(b.code, others)}
                  >
                    <Check className="h-3 w-3" />
                    只保留这门
                  </Button>
                )}
                <Button
                  size="sm"
                  variant="outline"
                  disabled={busy}
                  onClick={() => onInspectCourse(b.code)}
                >
                  选班 / 详情
                </Button>
                <Button
                  size="sm"
                  variant="ghost"
                  disabled={busy}
                  onClick={() => onRemoveOne(b.code)}
                  className="text-muted hover:text-bad"
                >
                  移出
                </Button>
              </div>
            </div>
          );
        })}
      </div>
    </Card>
  );
}

function CourseSlotInspector({
  entry,
  focus,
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
  focus: { candidateJxbId?: string };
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

  React.useLayoutEffect(() => {
    const target = entry.offeredClasses.find(c => c.lesson.jxbId === focus.candidateJxbId);
    if (!target) return;
    if (target.conflictsWith.length) setOnlyNonConflicting(false);
    if (groupName && !matchesGroupName(target.lesson.jxbzc, groupName)) setShowOtherGroups(true);
  }, [entry, focus, groupName]);

  const highlighted = React.useRef<HTMLDivElement>(null);
  React.useLayoutEffect(() => {
    if (highlighted.current?.getClientRects().length) {
      highlighted.current.scrollIntoView({ block: "nearest", inline: "nearest" });
    }
  }, [focus, showOtherGroups, onlyNonConflicting]);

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
    <Card className="flex max-h-[min(650px,calc(100dvh-5.5rem))] flex-col overflow-hidden">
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
          aria-label="关闭选班面板"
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
        <div className="flex flex-wrap items-center gap-1.5">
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
      <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain">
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
                  highlightRef={focus.candidateJxbId === oc.lesson.jxbId ? highlighted : undefined}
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
                        highlightRef={focus.candidateJxbId === oc.lesson.jxbId ? highlighted : undefined}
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
  highlightRef,
  courseSynced,
  isMajorGroup,
  busy,
  onPick,
  onToggleStar,
  onOpenCourse,
  onOpenTeacher,
}: {
  oc: OfferedClassView;
  highlightRef?: React.RefObject<HTMLDivElement | null>;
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
      ref={highlightRef}
      className={cn(
        "p-3.5 transition-colors",
        highlightRef && "bg-accent-soft ring-2 ring-inset ring-accent",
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
