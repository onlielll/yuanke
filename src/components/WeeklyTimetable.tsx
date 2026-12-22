import { removeLessonTimeOverride } from "@/lib/lessonTimeOverrides";
import {
  dismissPreviewPatterns,
  pruneDismissedPreviewPatterns,
  readDismissedPreviewPatterns,
  restorePreviewPatterns,
  subscribeDismissedPreviewPatterns,
} from "@/lib/dismissedPreviewPatterns";
import type { BlockPlaceholder } from "@/types/ipc";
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
  Loader2,
  MapPin,
  Search,
  Star,
  Users,
  X,
} from "lucide-react";
import {
  DAYS,
  PERIOD_TIMES,
  nextStableCourseColors,
  layoutDayItems,
  buildScheduleGridBlocks,
  countCourseTimePatterns,
  focusForBlock,
  getConflictingCodesFor,
  matchesGroupName,
  matchesHoveredBlock,
  matchesHoveredStack,
  conflictsWithHoveredBlock,
  conflictsWithHoveredStack,
  parityBadge,
  visiblePlaceholders,
  selectComparableCourses,
  weekScopeLabel,
  type WeekScope,
  type ConflictStack,
  type DayRenderItem,
  type GridBlock,
} from "@/lib/timetable";
import type { ReviewOverlapGroup } from "@/lib/planReview";
import { api } from "@/lib/tauri";
import {
  OverlapGuideInspector,
  type GuideUndoStep,
  type RemovedCourseSnapshot,
} from "@/components/OverlapGuideInspector";
import { cn } from "@/lib/utils";
import { effectiveConflictsForClass, isUnrecognizedCourse, ownMajorClasses, timePattern } from "@/lib/scheduleEngine";
import { LOW_REVIEW_THRESHOLD } from "@/lib/teacherReference";
import type {
  CourseItem,
  OfferedClassView,
  ScheduleCourseEntry,
  TimeSlot,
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

interface HoveredOptionTarget {
  source: "card" | "block";
  code: string;
  jxbId: string | null;
  patternKey: string | null;
  timeSlots: TimeSlot[];
}

export const WeeklyTimetable = React.memo(function WeeklyTimetable({
  onInspectorOpenChange,
  schedule,
  hasJcourseKey = false,
  loadingRatingCode = null,
  onlyPicked = false,
  onToggleOnlyPicked,
  weekScope = "all",
  onChangeWeekScope,
  guideOpen = false,
  guideRequestSeq = 0,
  overlapGroups = [],
  onCloseGuide,
  onRestoreCodes,
  onAddCourse,
  onPickClass,
  onToggleStar,
  onOpenCourse,
  onOpenTeacher,
  onRequestRating,
  onRemoveBlock,
  onBrowseSlot,
  onCompareCourses,
  onRemoveCode,
  onRemoveCodes,
}: {
  onInspectorOpenChange?: (open: boolean) => void;
  schedule: WatchlistSchedulePayload;
  hasJcourseKey?: boolean;
  loadingRatingCode?: string | null;
  onlyPicked?: boolean;
  onToggleOnlyPicked?: (value: boolean) => void;
  weekScope?: WeekScope;
  onChangeWeekScope?: (scope: WeekScope) => void;
  guideOpen?: boolean;
  guideRequestSeq?: number;
  overlapGroups?: ReviewOverlapGroup[];
  onCloseGuide?: () => void;
  onRestoreCodes?: (snapshots: RemovedCourseSnapshot[]) => Promise<void>;
  onAddCourse?: () => void;
  onPickClass: (code: string, jxbId: string | null) => Promise<void>;
  onToggleStar: (courseId: number) => Promise<void>;
  onOpenCourse: (courseId: number) => void;
  onOpenTeacher?: (name: string, teacherId?: number | null, department?: string | null) => void;
  onRequestRating?: (code: string, teacherName: string, jxbId: string) => void;
  onRemoveBlock?: (id: string) => void;
  onBrowseSlot?: (day: number, period: number, block?: BlockPlaceholder) => void;
  onCompareCourses: (courses: CourseItem[]) => void;
  onRemoveCode: (code: string) => Promise<void>;
  onRemoveCodes?: (codes: string[]) => Promise<void>;
}) {
  const [focus, setFocus] = React.useState<{ activeCode: string | null; candidateJxbId?: string }>({ activeCode: null });
  const [activeStackId, setActiveStackId] = React.useState<string | null>(null);
  const [hoveredTarget, setHoveredTarget] = React.useState<HoveredOptionTarget | null>(null);
  const { activeCode } = focus;
  const setActiveCode = (code: string | null) => {
    if (code !== null) setActiveStackId(null);
    setHoveredTarget(null);
    setFocus({ activeCode: code });
  };
  const focusBlock = (block: GridBlock) => {
    setActiveStackId(null);
    setHoveredTarget(null);
    setFocus(previous => focusForBlock(previous, block));
  };
  const [busyJxb, setBusyJxb] = React.useState<string | null>(null);
  const [resolvingStack, setResolvingStack] = React.useState(false);
  const [guideSkippedIds, setGuideSkippedIds] = React.useState<string[]>([]);
  const [guideUndoStack, setGuideUndoStack] = React.useState<GuideUndoStep[]>([]);
  const [guideHoveredCode, setGuideHoveredCode] = React.useState<string | null>(null);
  const [guideBusy, setGuideBusy] = React.useState(false);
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

  const hoveredCardJxbId = hoveredTarget?.source === "card" ? hoveredTarget.jxbId : null;

  const placeholders = React.useMemo(
    () => visiblePlaceholders(schedule, onlyPicked, weekScope),
    [schedule, onlyPicked, weekScope]
  );

  const creditSummary = React.useMemo(() => {
    let picked = 0;
    let total = 0;
    let pickedCount = 0;
    for (const entry of schedule.entries) {
      const credit = entry.credit || entry.offeredClasses[0]?.lesson.credit || 0;
      total += credit;
      if (entry.pickedJxbId) {
        picked += credit;
        pickedCount += 1;
      }
    }
    const fmt = (n: number) => Number(n.toFixed(1));
    if (pickedCount > 0 && picked > 0) return `已定 ${fmt(picked)} 学分`;
    if (total > 0) return `共 ${fmt(total)} 学分`;
    return "";
  }, [schedule.entries]);

  const renderPlaceholder = (b: BlockPlaceholder, grid: boolean, overlapsCard = false) => {
    const style = grid
      ? overlapsCard
        ? { top: b.endPeriod * ROW_HEIGHT - 22, height: 20 }
        : { top: (b.startPeriod - 1) * ROW_HEIGHT + 2, height: (b.endPeriod - b.startPeriod + 1) * ROW_HEIGHT - 4 }
      : undefined;
    return (
      <div
        key={b.id}
        className={cn(
          "rounded-lg border border-dashed border-warn/70 bg-warn-soft/95 text-warn shadow-2xs",
          grid ? (overlapsCard ? "absolute inset-x-1 z-20" : "absolute inset-x-1 z-[8]") : "relative"
        )}
        style={style}
      >
        <button
          type="button"
          title={`点击查找${DAYS[b.day - 1] ?? ""}第${b.startPeriod}–${b.endPeriod}节${b.codePrefix ? "体育专项" : "课程"}`}
          className={cn(
            "h-full w-full cursor-pointer text-left text-[11px] leading-tight",
            overlapsCard ? "flex items-center gap-1 truncate px-1.5 pr-5 text-[10px]" : "px-2 py-1 pr-5"
          )}
          onClick={() => onBrowseSlot?.(b.day, b.startPeriod, b)}
        >
          <strong className="truncate">{b.title} · 待选专项</strong>
          {!overlapsCard && (!grid || b.endPeriod > b.startPeriod) && (
            <span className="mt-1 block text-[10.5px] opacity-90">
              {!grid && `第${b.startPeriod}–${b.endPeriod}节 · `}点此挑该时段{b.codePrefix ? "体育" : ""}课
            </span>
          )}
        </button>
        <button
          type="button"
          title={`隐藏${b.title}占位`}
          aria-label={`移除${b.title}占位`}
          className={cn(
            "absolute right-0 cursor-pointer opacity-75 hover:opacity-100",
            overlapsCard ? "top-1/2 -translate-y-1/2 p-0.5" : "top-0 p-1"
          )}
          onClick={() => onRemoveBlock?.(b.id)}
        >
          <X className="h-3 w-3" />
        </button>
      </div>
    );
  };

  const [dismissedVersion, setDismissedVersion] = React.useState(0);
  React.useEffect(() => subscribeDismissedPreviewPatterns(() => setDismissedVersion((v) => v + 1)), []);
  React.useEffect(() => {
    if (!schedule.watchlistId) return;
    pruneDismissedPreviewPatterns(
      schedule.watchlistId,
      schedule.termId,
      schedule.entries,
      schedule.groupName,
      schedule.catalogSynced
    );
  }, [schedule.watchlistId, schedule.termId, schedule.entries, schedule.groupName, schedule.catalogSynced]);
  const dismissedPatterns = React.useMemo(
    () => readDismissedPreviewPatterns(schedule.watchlistId, schedule.termId),
    [schedule.watchlistId, schedule.termId, dismissedVersion]
  );

  const handleDismissPatterns = React.useCallback(
    (code: string, patterns: readonly string[]) => {
      if (!schedule.watchlistId || patterns.length === 0) return;
      dismissPreviewPatterns(schedule.watchlistId, schedule.termId, code, patterns);
      const patternSet = new Set(patterns);
      setHoveredTarget((cur) => (cur && cur.code === code ? null : cur));
      setFocus((prev) => {
        if (prev.activeCode !== code || !prev.candidateJxbId) return prev;
        const entry = schedule.entries.find((e) => e.code === code);
        const focusedCls = entry?.offeredClasses.find((c) => c.lesson.jxbId === prev.candidateJxbId);
        if (!focusedCls || patternSet.has(timePattern(focusedCls))) {
          return { activeCode: code };
        }
        return prev;
      });
    },
    [schedule.watchlistId, schedule.termId, schedule.entries]
  );

  const handleRestorePatterns = React.useCallback(
    (code?: string) => {
      if (!schedule.watchlistId) return;
      restorePreviewPatterns(schedule.watchlistId, schedule.termId, code);
    },
    [schedule.watchlistId, schedule.termId]
  );

  const { gridBlocks, flexibleEntries, visibleDays, dayItemsByDay, stacksById } = React.useMemo(() => {
    const gridBlocks = buildScheduleGridBlocks(schedule, activeCode, {
      onlyPicked,
      hoveredJxbId: hoveredCardJxbId,
      weekScope,
      dismissedPatterns,
    });
    // Derive pending/unplaced shelf membership from full-term, unhovered placement state so clicking
    // a 4+ slot course or switching weekScope/hover never makes the amber shelf flicker.
    const targetGroup = schedule.groupName?.trim() || "";
    const flexibleEntries = onlyPicked
      ? []
      : schedule.entries.filter((entry) => {
          const picked = entry.offeredClasses.find((c) => c.picked);
          if (picked) return picked.lesson.timeSlots.length === 0;
          const candidates = ownMajorClasses(entry, targetGroup, true);
          const allPatterns = new Set(candidates.map(timePattern));
          if (allPatterns.size === 0 || allPatterns.size >= 4) return true;
          if (allPatterns.size >= 2) {
            const dismissed = new Set(dismissedPatterns[entry.code] ?? []);
            return [...allPatterns].every((p) => dismissed.has(p));
          }
          return false;
        });
    const visibleDays = Math.min(7, Math.max(5, ...placeholders.map(b => b.day), gridBlocks.reduce((max, block) => Math.max(max, block.day), 5)));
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
      flexibleEntries,
      visibleDays,
      dayItemsByDay,
      stacksById,
    };
  }, [schedule, activeCode, onlyPicked, hoveredCardJxbId, placeholders, weekScope, dismissedPatterns]);

  const activeDismissedPatterns = React.useMemo(() => {
    if (!activeEntry || activeEntry.pickedJxbId) return [];
    const stored = dismissedPatterns[activeEntry.code];
    if (!stored || stored.length === 0) return [];
    const candidates = ownMajorClasses(activeEntry, schedule.groupName?.trim() || "", true);
    const eligible = new Set(candidates.map(timePattern));
    if (eligible.size < 2) return [];
    return stored.filter((p) => eligible.has(p));
  }, [activeEntry, dismissedPatterns, schedule.groupName]);

  const activeConflictingPreviewPatterns = React.useMemo(() => {
    if (onlyPicked || !activeEntry || activeEntry.pickedJxbId) return [];
    const set = new Set<string>();
    for (const b of gridBlocks) {
      if (
        b.code === activeEntry.code &&
        b.slotMode === "multi_preview" &&
        b.previewKind !== "hover" &&
        b.hasConflict &&
        b.patternKey
      ) {
        set.add(b.patternKey);
      }
    }
    return Array.from(set);
  }, [onlyPicked, activeEntry, gridBlocks]);

  React.useEffect(() => {
    setHoveredTarget(null);
  }, [onlyPicked, schedule.watchlistId, schedule.entries]);

  React.useEffect(() => {
    if (guideOpen) {
      setFocus({ activeCode: null });
      setActiveStackId(null);
      setHoveredTarget(null);
    } else {
      setGuideSkippedIds([]);
      setGuideUndoStack([]);
      setGuideHoveredCode(null);
    }
  }, [guideOpen, guideRequestSeq, schedule.watchlistId]);

  const activeStack = activeStackId ? (stacksById.get(activeStackId) ?? null) : null;
  const activeStackIdRef = React.useRef<string | null>(null);
  activeStackIdRef.current = activeStackId;
  React.useEffect(() => {
    if (activeStackId && !stacksById.has(activeStackId)) {
      setActiveStackId(null);
    }
  }, [activeStackId, stacksById]);
  const guideActive = Boolean(guideOpen && !activeEntry && !activeStack);
  const pendingGuideGroups = React.useMemo(() => {
    if (guideSkippedIds.length === 0) return overlapGroups;
    const skipped = new Set(guideSkippedIds);
    return overlapGroups.filter((g) => !skipped.has(g.id));
  }, [overlapGroups, guideSkippedIds]);
  const activeGuideGroup = guideActive ? (pendingGuideGroups[0] ?? null) : null;
  const guideHighlightCodes = React.useMemo(
    () => new Set(activeGuideGroup?.entries.map((e) => e.code) ?? []),
    [activeGuideGroup]
  );

  const handleGuideChooseCourse = async (
    groupId: string,
    keepCode: string,
    removeCodes: string[]
  ) => {
    const targets = removeCodes.filter((c) => c !== keepCode);
    if (guideBusy || targets.length === 0) return;
    setGuideBusy(true);
    try {
      let rush: Awaited<ReturnType<typeof api.getRushPlan>> | null = null;
      if (schedule.termId) {
        try {
          rush = await api.getRushPlan(schedule.watchlistId, schedule.termId);
        } catch {
          rush = null;
        }
      }
      const entryByCode = new Map(schedule.entries.map((e) => [e.code, e]));
      const snapshots: RemovedCourseSnapshot[] = targets.map((code) => {
        const ent = entryByCode.get(code);
        const orderIdx = rush ? rush.courseOrder.indexOf(code) : -1;
        return {
          code,
          pickedJxbId: ent?.pickedJxbId ?? null,
          rushClassRanks: rush?.classRanks[code] ? [...rush.classRanks[code]] : undefined,
          rushOrderIdx: orderIdx >= 0 ? orderIdx : undefined,
          rushLocked: rush?.lockedCodes.includes(code) || undefined,
          rushDone: rush?.doneCodes.includes(code) || undefined,
          rushExcluded: rush?.excludedCodes?.includes(code) || undefined,
        };
      });
      if (onRemoveCodes) {
        await onRemoveCodes(targets);
      } else {
        for (const code of targets) await onRemoveCode(code);
      }
      setGuideUndoStack((prev) => [
        ...prev.slice(-29),
        { kind: "choose", groupId, keptCode: keepCode, removedCodes: targets, snapshots },
      ]);
    } finally {
      setGuideBusy(false);
    }
  };

  const handleGuideSkipGroup = (groupId: string) => {
    setGuideSkippedIds((prev) => (prev.includes(groupId) ? prev : [...prev, groupId]));
    setGuideUndoStack((prev) => [
      ...prev.slice(-29),
      { kind: "keep_all", groupId, removedCodes: [] },
    ]);
  };

  const handleGuideUndo = async () => {
    if (guideBusy || guideUndoStack.length === 0) return;
    const last = guideUndoStack[guideUndoStack.length - 1];
    setGuideBusy(true);
    try {
      if (last.kind === "keep_all") {
        setGuideSkippedIds((prev) => prev.filter((id) => id !== last.groupId));
      } else if (last.removedCodes.length > 0 && onRestoreCodes) {
        const snaps =
          last.snapshots ??
          last.removedCodes.map((code) => ({ code, pickedJxbId: null }));
        await onRestoreCodes(snaps);
      }
      setGuideUndoStack((prev) => prev.slice(0, -1));
    } finally {
      setGuideBusy(false);
    }
  };

  const hasInspector = Boolean(activeEntry || activeStack || guideActive);
  const desktopInspectorOpen = hasInspector && !compact;
  React.useLayoutEffect(() => {
    onInspectorOpenChange?.(desktopInspectorOpen);
    return () => onInspectorOpenChange?.(false);
  }, [desktopInspectorOpen, onInspectorOpenChange]);

  const closeInspector = () => {
    setActiveCode(null);
    setActiveStackId(null);
    if (guideActive) onCloseGuide?.();
  };
  const sheetRef = useOverlay(hasInspector && compact, closeInspector);

  const handleKeepOnlyFromStack = async (keepCode: string, removeCodes: string[]) => {
    if (resolvingStack || removeCodes.length === 0) return;
    const expectedStackId = activeStackId;
    setResolvingStack(true);
    try {
      const targets = removeCodes.filter((c) => c !== keepCode);
      if (onRemoveCodes) {
        await onRemoveCodes(targets);
      } else {
        for (const code of targets) {
          await onRemoveCode(code);
        }
      }
      if (activeStackIdRef.current === expectedStackId) {
        setActiveStackId(null);
        setActiveCode(keepCode);
      }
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

  const shelfRef = React.useRef<HTMLDivElement | null>(null);

  const handleHeaderFlexibleClick = () => {
    if (flexibleEntries.length === 1) {
      const only = flexibleEntries[0];
      setActiveCode(activeCode === only.code ? null : only.code);
      return;
    }
    setMobileShelfOpen(true);
    requestAnimationFrame(() => {
      shelfRef.current?.scrollIntoView({ behavior: "smooth", block: "start" });
    });
  };

  return (
    <div>
      {/* Flexible / Multi-slot courses shelf (single-row on desktop + smooth collapse so deleting never snaps the grid) */}
      <div
        ref={shelfRef}
        className={cn(
          "scroll-mt-14 grid transition-[grid-template-rows,opacity,margin] duration-180 ease-out",
          flexibleEntries.length > 0 ? "mb-4 grid-rows-[1fr] opacity-100" : "mb-0 grid-rows-[0fr] opacity-0 pointer-events-none"
        )}
        aria-hidden={flexibleEntries.length === 0}
      >
        <div className="overflow-hidden">
          <Card className="border-warn/40 bg-warn-soft/55 p-3 md:p-3.5 shadow-xs">
            <button
              type="button"
              tabIndex={flexibleEntries.length === 0 ? -1 : undefined}
              onClick={() => setMobileShelfOpen((v) => !v)}
              className="flex w-full items-center justify-between gap-2 text-left md:cursor-default"
            >
              <div className="flex flex-wrap items-center gap-2 min-w-0">
                <span className="inline-flex items-center gap-1.5 rounded-md bg-warn/15 px-2 py-0.5 text-[11.5px] font-semibold text-warn whitespace-nowrap">
                  <Clock className="h-3.5 w-3.5 shrink-0" />
                  待选时段 · {flexibleEntries.length} 门
                </span>
                <span className="text-[11.5px] leading-snug text-foreground/80">
                  可选时段较多，点卡片可在课表上预览并选班
                </span>
              </div>
              <span className="lg:hidden inline-flex items-center gap-1 text-[11px] font-medium text-warn shrink-0">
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
                const { patternCount, classCount } = countCourseTimePatterns(entry, schedule.groupName);
                const hiddenPreviewCount = dismissedPatterns[entry.code]?.length ?? 0;
                const slotLabel = entry.offeredClasses.some(c => c.picked && !c.lesson.timeSlots.length)
                  ? "已选班次时间待定"
                  : patternCount >= 2 && patternCount <= 3 && hiddenPreviewCount > 0
                    ? "已隐藏全部备选 · 点此选班或恢复"
                    : patternCount > 0
                      ? `${patternCount} 个可选时段`
                      : classCount > 0
                        ? "时间待定"
                        : null;
                return (
                  <button
                    key={entry.code}
                    type="button"
                    onClick={() => setActiveCode(selected ? null : entry.code)}
                    className={cn(
                      "group inline-flex shrink-0 items-center gap-2 rounded-lg border px-3 py-1.5 text-left text-xs transition-colors cursor-pointer",
                      selected
                        ? "border-accent bg-accent-soft text-accent shadow-xs"
                        : "border-warn/30 bg-surface text-foreground hover:border-warn/60 hover:bg-warn-soft/30"
                    )}
                  >
                    <span className={cn("font-mono text-[11px] font-semibold", selected ? "text-accent" : "text-warn")}>
                      {entry.code}
                    </span>
                    {canIdentifyCodes && isUnrecognizedCourse(entry) ? (
                      <Badge tone="neutral">未识别课号</Badge>
                    ) : entry.courseName && entry.courseName !== entry.code ? (
                      <span className="max-w-[160px] truncate font-medium">{entry.courseName}</span>
                    ) : null}
                    {slotLabel && (
                      <span className={cn("text-[11px]", selected ? "text-accent/80" : "text-muted")}>
                        {slotLabel}
                      </span>
                    )}
                    {score != null && count > 0 && (
                      <RatingBadge
                        score={score}
                        count={count}
                        size="sm"
                      />
                    )}
                    <span className={cn("text-[11px] font-medium", selected ? "text-accent" : "text-warn")}>
                      {selected ? "预览中" : "选时段 →"}
                    </span>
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
          "grid items-start overflow-x-clip transition-[grid-template-columns,column-gap] duration-220 ease-[cubic-bezier(0.22,1,0.36,1)] motion-reduce:transition-none",
          desktopInspectorOpen ? "grid-cols-[minmax(0,1fr)_320px] gap-x-4" : "grid-cols-[minmax(0,1fr)_0px] gap-x-0"
        )}
      >
        {/* Timetable Card (overflow-x-clip preserves rounded corners while allowing sticky header below top bar) */}
        <Card className="overflow-x-clip">
          <div className="sticky top-12 z-10 flex flex-wrap items-center justify-between gap-2 rounded-t-2xl border-b border-border bg-surface/95 px-3.5 md:px-4 py-2.5">
            <div className="flex flex-wrap items-center gap-2 text-xs min-w-0">
              <Calendar className="h-3.5 w-3.5 shrink-0 text-accent" />
              <span className="font-semibold text-foreground whitespace-nowrap">
                {schedule.termId ? `${schedule.termId.replace("_", " 第")}学期` : "周课表"}
              </span>
              {creditSummary && (
                <span className="text-[11.5px] text-muted whitespace-nowrap">
                  · {creditSummary}
                </span>
              )}
              {schedule.groupName && <Badge tone="accent">{schedule.groupName}</Badge>}
              {flexibleEntries.length > 0 && (
                <button
                  type="button"
                  onClick={handleHeaderFlexibleClick}
                  title={
                    flexibleEntries.length === 1
                      ? `点击在课表上展开「${flexibleEntries[0].courseName || flexibleEntries[0].code}」的可选时段`
                      : "点击查看上方待选时段课程"
                  }
                  className={cn(
                    "inline-flex max-w-full min-w-0 items-center gap-1 rounded-full border px-2 py-0.5 text-[11px] font-medium transition-colors cursor-pointer whitespace-normal text-left break-words leading-snug",
                    flexibleEntries.length === 1 && activeCode === flexibleEntries[0].code
                      ? "border-accent bg-accent-soft text-accent"
                      : "border-warn/40 bg-warn-soft text-warn hover:border-warn/70 hover:bg-warn/15"
                  )}
                >
                  <Clock className="h-3 w-3 shrink-0" />
                  {flexibleEntries.length === 1
                    ? `+1 门待选时段：${flexibleEntries[0].courseName || flexibleEntries[0].code}`
                    : `+${flexibleEntries.length} 门待选时段`}
                </button>
              )}
            </div>

            {/* Mobile right controls: Only-Picked + Day / Week Switcher */}
            <div className="flex md:hidden items-center gap-2 shrink-0">
              {onToggleOnlyPicked && (
                <button
                  type="button"
                  aria-pressed={onlyPicked}
                  onClick={() => onToggleOnlyPicked(!onlyPicked)}
                  className={cn(
                    "inline-flex items-center gap-1 rounded-lg border px-2 py-1 text-[11px] font-medium transition-colors cursor-pointer",
                    onlyPicked
                      ? "border-accent bg-accent-soft text-accent"
                      : "border-border bg-surface-subtle text-secondary"
                  )}
                >
                  仅看已定
                </button>
              )}
              <div className="flex items-center rounded-lg border border-border bg-surface-subtle p-0.5 text-[11px]">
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
            </div>

            {/* Mobile week-scope pill bar */}
            {onChangeWeekScope && (
              <div className="flex md:hidden w-full items-center gap-1 rounded-lg border border-border bg-surface-subtle/70 p-0.5 text-[11px]">
                {(
                  [
                    ["all", "全部"],
                    ["odd", "单周"],
                    ["even", "双周"],
                    ["first_half", "前8周"],
                    ["second_half", "后8周"],
                  ] as const
                ).map(([value, label]) => (
                  <button
                    key={value}
                    type="button"
                    aria-pressed={weekScope === value}
                    onClick={() => onChangeWeekScope(value)}
                    className={cn(
                      "flex-1 rounded-md py-1 font-medium transition-colors cursor-pointer",
                      weekScope === value
                        ? "bg-surface text-foreground shadow-xs"
                        : "text-muted hover:text-foreground"
                    )}
                  >
                    {label}
                  </button>
                ))}
              </div>
            )}

            <div className="hidden md:flex shrink-0 items-center gap-2 text-[11.5px] text-muted whitespace-nowrap">
              {activeCode && (
                <button
                  type="button"
                  onClick={() => setActiveCode(null)}
                  className="hidden lg:inline text-accent hover:underline cursor-pointer mr-1"
                >
                  已聚焦 {activeCode} · 取消
                </button>
              )}
              {onChangeWeekScope && (
                <div
                  role="group"
                  aria-label="按周次查看"
                  className="inline-flex items-center rounded-lg border border-border bg-surface-subtle/70 p-0.5 text-[11px]"
                >
                  {(
                    [
                      ["all", "全部"],
                      ["odd", "单周"],
                      ["even", "双周"],
                      ["first_half", "前8周"],
                      ["second_half", "后8周"],
                    ] as const
                  ).map(([value, label]) => (
                    <button
                      key={value}
                      type="button"
                      aria-pressed={weekScope === value}
                      onClick={() => onChangeWeekScope(value)}
                      className={cn(
                        "rounded-md px-2 py-0.5 font-medium transition-colors cursor-pointer select-none",
                        weekScope === value
                          ? "bg-surface text-foreground shadow-xs"
                          : "text-muted hover:text-foreground"
                      )}
                    >
                      {label}
                    </button>
                  ))}
                </div>
              )}
              {onToggleOnlyPicked && (
                <button
                  type="button"
                  aria-pressed={onlyPicked}
                  onClick={() => onToggleOnlyPicked(!onlyPicked)}
                  className={cn(
                    "inline-flex items-center gap-1.5 rounded-lg border px-2.5 py-1 text-[11px] font-medium transition-colors cursor-pointer select-none",
                    onlyPicked
                      ? "border-accent/60 bg-accent-soft text-accent"
                      : "border-border bg-surface-subtle/60 text-secondary hover:border-accent/40 hover:text-foreground"
                  )}
                >
                  <span
                    className={cn(
                      "h-1.5 w-1.5 rounded-full transition-colors",
                      onlyPicked ? "bg-accent" : "bg-muted/60"
                    )}
                  />
                  仅看已定
                </button>
              )}
            </div>
          </div>
          {weekScope !== "all" && gridBlocks.length === 0 && placeholders.length === 0 && (
            <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border bg-surface-subtle/40 px-4 py-2 text-xs text-secondary">
              <span>当前「{weekScopeLabel(weekScope)}」视图下暂无排课。</span>
              {onChangeWeekScope && (
                <button
                  type="button"
                  onClick={() => onChangeWeekScope("all")}
                  className="font-medium text-accent hover:underline cursor-pointer"
                >
                  切回全部周次
                </button>
              )}
            </div>
          )}

          {/* Mobile Apple-Calendar Style Day View */}
          {mobileViewMode === "day" && (
            <div className="md:hidden p-3 space-y-3">
              {/* Day selector pills */}
              <div className="grid gap-1.5" style={{ gridTemplateColumns: `repeat(${visibleDays}, minmax(0, 1fr))` }}>
                {Array.from({ length: visibleDays }, (_, idx) => {
                  const dayNum = idx + 1;
                  const count = new Set(gridBlocks.filter((b) => b.day === dayNum).map((b) => b.code)).size + placeholders.filter(b => b.day === dayNum).length;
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

              {placeholders.filter(b => b.day === selectedDay).map(b => renderPlaceholder(b, false))}
              {/* Day courses list */}
              {(() => {
                const dayList = gridBlocks
                  .filter((b) => b.day === selectedDay)
                  .sort((a, b) => a.startPeriod - b.startPeriod || a.endPeriod - b.endPeriod);
                if (!dayList.length && placeholders.some(b => b.day === selectedDay)) return null;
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
            <div
              className="max-lg:min-w-[var(--week-width)]"
              style={{ "--week-width": `${Math.max(760, visibleDays * 145)}px` } as React.CSSProperties}
            >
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

              {/* Grid Body (isolated stacking context so z-10/z-15/z-20 blocks never paint over sticky timetable header) */}
              <div
                className="relative isolate grid"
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
                            if (activeCode || activeStack) {
                              closeInspector();
                              return;
                            }
                            onBrowseSlot?.(dayNum, pIdx + 1);
                          }}
                          title={
                            activeCode || activeStack
                              ? "点击空白格取消聚焦"
                              : onBrowseSlot
                                ? `查找${DAYS[dayIdx]}第 ${pIdx + 1} 节附近课程`
                                : undefined
                          }
                          style={{ height: `${ROW_HEIGHT}px` }}
                          className={cn(
                            "group/cell relative flex w-full items-center justify-center border-b border-border/50 text-left transition-colors",
                            (onBrowseSlot || activeCode || activeStack) && "hover:bg-accent-soft/35 cursor-pointer",
                            (pIdx === 3 || pIdx === 7 || pIdx === 9) && "period-band-divider"
                          )}
                        >
                          {!activeCode && !activeStack && onBrowseSlot && (
                            <span className="pointer-events-none select-none text-[10px] font-medium text-accent/70 opacity-0 transition-opacity duration-150 group-hover/cell:opacity-100">
                              + 挑通识
                            </span>
                          )}
                        </button>
                      ))}

                      {placeholders
                        .filter((b) => b.day === dayNum)
                        .map((b) => {
                          const overlapsCard = dayItems.some((item) => {
                            const s = item.kind === "stack" ? item.startPeriod : item.block.startPeriod;
                            const e = item.kind === "stack" ? item.endPeriod : item.block.endPeriod;
                            return s <= b.endPeriod && b.startPeriod <= e;
                          });
                          return renderPlaceholder(b, true, overlapsCard);
                        })}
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
                          const stackMatchesHover =
                            hoveredTarget !== null && matchesHoveredStack(hoveredTarget, item);
                          const stackConflictsHover =
                            hoveredTarget !== null && conflictsWithHoveredStack(hoveredTarget, item);
                          const stackInGuideGroup =
                            hoveredTarget === null &&
                            guideHighlightCodes.size > 0 &&
                            item.blocks.some((b) => guideHighlightCodes.has(b.code));
                          const stackMatchesGuideHover =
                            hoveredTarget === null &&
                            guideHoveredCode !== null &&
                            item.blocks.some((b) => b.code === guideHoveredCode);
                          if (stackMatchesHover && hoveredTarget) {
                            uniqueBlocks.sort((a, b) =>
                              a.code === hoveredTarget.code ? -1 : b.code === hoveredTarget.code ? 1 : 0
                            );
                          } else if (stackMatchesGuideHover && guideHoveredCode) {
                            uniqueBlocks.sort((a, b) =>
                              a.code === guideHoveredCode ? -1 : b.code === guideHoveredCode ? 1 : 0
                            );
                          } else if (stackInGuideGroup) {
                            uniqueBlocks.sort((a, b) =>
                              guideHighlightCodes.has(a.code) && !guideHighlightCodes.has(b.code)
                                ? -1
                                : !guideHighlightCodes.has(a.code) && guideHighlightCodes.has(b.code)
                                  ? 1
                                  : 0
                            );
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
                          const stackHasPreview = item.blocks.some((b) => b.slotMode === "multi_preview");
                          const stackLabel = item.hasConflict
                            ? `${item.uniqueCourseCount} 门撞课`
                            : stackHasPreview
                              ? `${item.uniqueCourseCount} 门待选重叠`
                              : `${item.uniqueCourseCount} 门错周`;

                          return (
                            <button
                              key={item.id}
                              type="button"
                              aria-pressed={isStackSelected}
                              title={`${DAYS[dayIdx]} 第 ${start}–${end} 节有 ${item.uniqueCourseCount} 门${item.hasConflict ? "撞课冲突" : stackHasPreview ? "待选时段重叠" : "错周重叠"}，点击展开${item.hasConflict ? "处理" : "查看"}`}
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
                                "group absolute z-10 flex flex-col overflow-hidden rounded-lg p-1.5 text-left cursor-pointer transition-[opacity,box-shadow] duration-150",
                                item.hasConflict ? "course-card-conflict" : "course-stack-split",
                                isStackSelected && "course-card-selected",
                                hoveredTarget !== null
                                  ? stackMatchesHover && stackConflictsHover
                                    ? "z-20 opacity-100 ring-2 ring-bad shadow-lg"
                                    : stackMatchesHover
                                      ? "z-20 opacity-100 ring-2 ring-foreground shadow-lg"
                                      : stackConflictsHover
                                        ? "z-15 opacity-100 ring-2 ring-bad shadow-md"
                                        : item.hasConflict
                                          ? "opacity-100"
                                          : "opacity-35"
                                  : guideHighlightCodes.size > 0
                                    ? stackMatchesGuideHover
                                      ? "z-20 opacity-100 ring-2 ring-foreground shadow-lg"
                                      : stackInGuideGroup
                                        ? guideHoveredCode
                                          ? "z-15 opacity-75 ring-1 ring-accent/50"
                                          : "z-15 opacity-100 ring-2 ring-accent/80 shadow-md"
                                        : "opacity-35"
                                    : null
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
                                  const isRowHoverMatched =
                                    stackMatchesHover && hoveredTarget?.code === b.code;
                                  return (
                                    <div
                                      key={b.code}
                                      className={cn(
                                        "flex items-center gap-1.5 rounded px-1.5 py-0.5 text-[10.5px] leading-tight",
                                        isRowHoverMatched
                                          ? "bg-foreground text-background font-semibold"
                                          : "bg-surface/85 dark:bg-surface/70 text-foreground"
                                      )}
                                    >
                                      <span
                                        className="h-1.5 w-1.5 shrink-0 rounded-full"
                                        style={{ backgroundColor: `var(--course-${cIdx}-fill)` }}
                                      />
                                      <span className="truncate font-medium">{b.courseName}</span>
                                      {isRowHoverMatched ? (
                                        <span className="ml-auto shrink-0 rounded bg-background/20 px-1 text-[9px] font-semibold">
                                          本班时段
                                        </span>
                                      ) : b.isPicked ? (
                                        <span className="ml-auto shrink-0 rounded bg-ok-soft px-1 text-[9px] font-semibold text-ok">
                                          已选
                                        </span>
                                      ) : null}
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
                        const isHoverActive = hoveredTarget !== null;
                        const isHoverMatch =
                          isHoverActive && matchesHoveredBlock(hoveredTarget, block);
                        const isHoverSibling =
                          isHoverActive && block.code === hoveredTarget.code && !isHoverMatch;
                        const isHoverConflict =
                          isHoverActive &&
                          !isHoverMatch &&
                          conflictsWithHoveredBlock(hoveredTarget, block);
                        const isGuideGroupBlock =
                          !isHoverActive &&
                          guideHighlightCodes.size > 0 &&
                          guideHighlightCodes.has(block.code);
                        const isGuideHoverBlock =
                          !isHoverActive &&
                          guideHoveredCode !== null &&
                          block.code === guideHoveredCode;
                        const isDimmed =
                          !isHoverActive &&
                          guideHighlightCodes.size === 0 &&
                          ((activeCode !== null && !isSelected && !block.hasConflict) ||
                            (activeStack !== null && !block.hasConflict));
                        const colorIdx = colors.get(block.code) ?? 0;
                        const widthPct = 100 / block.colCount;
                        const leftPct = block.colIndex * widthPct;
                        const parity = parityBadge(block.weekMask);
                        const isSolid = block.slotMode === "picked" && !block.hasConflict;
                        const isRealConflict =
                          block.hasConflict && block.slotMode !== "multi_preview";
                        const hasBadges =
                          block.hasConflict ||
                          !!parity ||
                          !!(block.optionIndex && block.optionCount) ||
                          (block.slotMode === "multi_preview" && !block.hasConflict && block.colCount < 2);
                        const stackBadges = block.colCount >= 2 && hasBadges;
                        const canHoverSpotlight =
                          block.optionCount != null || block.slotMode === "multi_preview";

                        return (
                          <div
                            key={block.key}
                            role="button"
                            tabIndex={0}
                            aria-pressed={isSelected}
                            title={`${block.courseName} · ${block.pickedTeacher || `${block.teacherCount}位老师可选`}${block.weeksText ? ` · ${block.weeksText}` : ""}${block.location ? ` · ${block.location}` : ""}`}
                            onClick={() => focusBlock(block)}
                            onMouseEnter={
                              canHoverSpotlight
                                ? () => {
                                    const matchedCls = block.candidateJxbId
                                      ? block.entry.offeredClasses.find(
                                          (c) => c.lesson.jxbId === block.candidateJxbId
                                        )
                                      : undefined;
                                    setHoveredTarget({
                                      source: "block",
                                      code: block.code,
                                      jxbId: block.candidateJxbId ?? null,
                                      patternKey: block.patternKey ?? null,
                                      timeSlots: matchedCls?.lesson.timeSlots ?? (block.rawSlots ?? []),
                                    });
                                  }
                                : undefined
                            }
                            onMouseLeave={
                              canHoverSpotlight
                                ? () => {
                                    setHoveredTarget((cur) =>
                                      cur && cur.source === "block" && cur.code === block.code
                                        ? null
                                        : cur
                                    );
                                  }
                                : undefined
                            }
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
                              "group absolute overflow-hidden rounded-lg p-1.5 text-left cursor-pointer flex flex-col justify-between transition-[opacity,box-shadow] duration-150",
                              block.hasConflict
                                ? "course-card-conflict"
                                : block.slotMode === "picked"
                                  ? "course-card-picked"
                                  : "course-card-pending",
                              isSelected && !isHoverActive && "course-card-selected",
                              isDimmed && "course-card-dimmed",
                              isHoverMatch && "z-20 opacity-100 ring-2 ring-foreground shadow-lg",
                              isHoverConflict && "z-15 opacity-100 ring-2 ring-bad ring-offset-1 ring-offset-surface shadow-md",
                              isHoverSibling && "opacity-20",
                              isHoverActive && !isHoverMatch && !isHoverConflict && !isHoverSibling && !isRealConflict && "opacity-35",
                              !isHoverActive && guideHighlightCodes.size > 0 &&
                                (isGuideHoverBlock
                                  ? "z-20 opacity-100 ring-2 ring-foreground shadow-lg"
                                  : isGuideGroupBlock
                                    ? guideHoveredCode
                                      ? "z-15 opacity-75 ring-1 ring-accent/50"
                                      : "z-15 opacity-100 ring-2 ring-accent/80 shadow-md"
                                    : "opacity-35")
                            )}
                          >
                            {block.previewKind !== "hover" &&
                              (block.slotMode !== "multi_preview" || Boolean(block.patternKey)) && (
                                <button
                                  type="button"
                                  title={
                                    block.slotMode === "multi_preview"
                                      ? "仅隐藏此备选时段（选班面板可恢复）"
                                      : "移出当前课表"
                                  }
                                  aria-label={
                                    block.slotMode === "multi_preview"
                                      ? `隐藏${block.courseName}此备选时段`
                                      : `移出${block.courseName}`
                                  }
                                  onClick={(e) => {
                                    e.stopPropagation();
                                    if (block.slotMode === "multi_preview") {
                                      if (block.patternKey) {
                                        handleDismissPatterns(block.code, [block.patternKey]);
                                      }
                                      return;
                                    }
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
                              )}
                            <div className="min-w-0 pr-2">
                              {stackBadges ? (
                                <>
                                  <div className="mb-0.5 flex flex-wrap items-center gap-1">
                                    {block.hasConflict && (
                                      <span className="shrink-0 rounded course-conflict-badge px-1 text-[9.5px] font-semibold leading-tight">
                                        ! 撞课
                                      </span>
                                    )}
                                    {parity && (
                                      <span
                                        className={cn(
                                          "shrink-0 rounded px-1 text-[9.5px] font-semibold leading-tight",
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
                                    {block.optionIndex && block.optionCount ? (
                                      <span className="shrink-0 rounded bg-surface/85 px-1 text-[9.5px] font-semibold leading-tight text-accent">
                                        选项 {block.optionIndex}/{block.optionCount}
                                      </span>
                                    ) : null}
                                  </div>
                                  <span className="block line-clamp-2 break-words text-[11px] font-semibold leading-tight">
                                    {block.courseName}
                                  </span>
                                </>
                              ) : (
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
                                  {block.optionIndex && block.optionCount ? (
                                    <span className="mt-0.5 shrink-0 rounded bg-surface/85 px-1 text-[9.5px] font-semibold leading-tight text-accent">
                                      选项 {block.optionIndex}/{block.optionCount}
                                    </span>
                                  ) : block.slotMode === "multi_preview" && !block.hasConflict && block.colCount < 2 ? (
                                    <span className="mt-0.5 shrink-0 rounded bg-surface/80 px-1 text-[9.5px] font-semibold leading-tight opacity-90">
                                      多时段
                                    </span>
                                  ) : null}
                                  <span className="line-clamp-2 break-words text-[11px] font-semibold leading-tight">
                                    {block.courseName}
                                  </span>
                                </div>
                              )}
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
          <div className="sticky top-14 w-[320px] self-start view-enter">
            <CourseSlotInspector
              entry={activeEntry}
              scheduleEntries={schedule.entries}
              hasJcourseKey={hasJcourseKey}
              loadingRatingCode={loadingRatingCode}
              focus={focus}
              canIdentifyCodes={canIdentifyCodes}
              groupName={schedule.groupName}
              busyJxb={busyJxb}
              conflictingPreviewPatterns={activeConflictingPreviewPatterns}
              dismissedPatterns={activeDismissedPatterns}
              onDismissPatterns={(patterns) => handleDismissPatterns(activeEntry.code, patterns)}
              onRestorePatterns={() => handleRestorePatterns(activeEntry.code)}
              onClose={() => setActiveCode(null)}
              onPick={(jxbId) => handlePick(activeEntry.code, jxbId)}
              onToggleStar={onToggleStar}
              onOpenCourse={onOpenCourse}
              onOpenTeacher={onOpenTeacher}
              onRequestRating={onRequestRating}
              onBrowseSlot={onBrowseSlot}
              onCompareCourses={onCompareCourses}
              onHoverClass={(oc) => {
                if (!oc) {
                  setHoveredTarget((cur) => (cur?.source === "card" ? null : cur));
                  return;
                }
                setHoveredTarget({
                  source: "card",
                  code: activeEntry.code,
                  jxbId: oc.lesson.jxbId,
                  patternKey: timePattern(oc),
                  timeSlots: oc.lesson.timeSlots,
                });
              }}
              onRemoveCode={async () => {
                const code = activeEntry.code;
                setActiveCode(null);
                await onRemoveCode(code);
              }}
            />
          </div>
        )}

        {!compact && !activeEntry && activeStack && (
          <div className="sticky top-14 w-[320px] self-start view-enter">
            <ConflictStackInspector
              stack={activeStack}
              colors={colors}
              busy={resolvingStack}
              onClose={() => setActiveStackId(null)}
              onInspectCourse={(code) => setActiveCode(code)}
              onKeepOnly={handleKeepOnlyFromStack}
              onDismissPatterns={handleDismissPatterns}
              onRemoveOne={onRemoveCode}
            />
          </div>
        )}

        {!compact && guideActive && (
          <div className="sticky top-14 w-[320px] self-start view-enter">
            <OverlapGuideInspector
              groupName={schedule.groupName}
              groups={overlapGroups}
              skippedGroupIds={guideSkippedIds}
              colors={colors}
              busy={guideBusy}
              undoStack={guideUndoStack}
              onSkipGroup={handleGuideSkipGroup}
              onChooseCourse={handleGuideChooseCourse}
              onUndo={handleGuideUndo}
              onHoverCode={setGuideHoveredCode}
              onAddCourse={onAddCourse}
              onClose={() => onCloseGuide?.()}
            />
          </div>
        )}
      </div>

      {/* Mobile / Tablet Bottom Sheet via Portal (single scroll container — prevents nested scroll trap on 1200x720) */}
      {hasInspector && compact &&
        typeof document !== "undefined" &&
        createPortal(
          <div
            className="backdrop-enter fixed inset-0 z-39 flex items-end bg-black/40"
            onMouseDown={(e) => {
              if (e.target === e.currentTarget) closeInspector();
            }}
          >
            <div ref={sheetRef} role="dialog" aria-modal="true" aria-label={activeEntry ? "选择教学班" : guideActive ? "挑出这学期要上的课" : "处理撞课冲突"} tabIndex={-1} className="sheet-enter max-h-[82dvh] w-full overflow-y-auto overscroll-contain rounded-t-2xl bg-background pb-[env(safe-area-inset-bottom)] shadow-2xl">
              {activeEntry ? (
                <CourseSlotInspector
                  inSheet
                  entry={activeEntry}
                  scheduleEntries={schedule.entries}
                  hasJcourseKey={hasJcourseKey}
                  loadingRatingCode={loadingRatingCode}
                  focus={focus}
                  canIdentifyCodes={canIdentifyCodes}
                  groupName={schedule.groupName}
                  busyJxb={busyJxb}
                  conflictingPreviewPatterns={activeConflictingPreviewPatterns}
                  dismissedPatterns={activeDismissedPatterns}
                  onDismissPatterns={(patterns) => handleDismissPatterns(activeEntry.code, patterns)}
                  onRestorePatterns={() => handleRestorePatterns(activeEntry.code)}
                  onClose={() => setActiveCode(null)}
                  onPick={(jxbId) => handlePick(activeEntry.code, jxbId)}
                  onToggleStar={onToggleStar}
                  onOpenCourse={onOpenCourse}
                  onOpenTeacher={onOpenTeacher}
                  onRequestRating={onRequestRating}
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
                  inSheet
                  stack={activeStack}
                  colors={colors}
                  busy={resolvingStack}
                  onClose={() => setActiveStackId(null)}
                  onInspectCourse={(code) => setActiveCode(code)}
                  onKeepOnly={handleKeepOnlyFromStack}
                  onDismissPatterns={handleDismissPatterns}
                  onRemoveOne={onRemoveCode}
                />
              ) : guideActive ? (
                <OverlapGuideInspector
                  inSheet
                  groupName={schedule.groupName}
                  groups={overlapGroups}
                  skippedGroupIds={guideSkippedIds}
                  colors={colors}
                  busy={guideBusy}
                  undoStack={guideUndoStack}
                  onSkipGroup={handleGuideSkipGroup}
                  onChooseCourse={handleGuideChooseCourse}
                  onUndo={handleGuideUndo}
                  onHoverCode={setGuideHoveredCode}
                  onAddCourse={onAddCourse}
                  onClose={() => onCloseGuide?.()}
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
  inSheet = false,
  stack,
  colors,
  busy,
  onClose,
  onInspectCourse,
  onKeepOnly,
  onDismissPatterns,
  onRemoveOne,
}: {
  inSheet?: boolean;
  stack: ConflictStack;
  colors: Map<string, number>;
  busy: boolean;
  onClose: () => void;
  onInspectCourse: (code: string) => void;
  onKeepOnly: (keepCode: string, removeCodes: string[]) => Promise<void>;
  onDismissPatterns?: (code: string, patterns: readonly string[]) => void;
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

  const dayName = DAYS[stack.day - 1] ?? `周${stack.day}`;
  const hasMultiPreview = stack.blocks.some((b) => b.slotMode === "multi_preview");

  return (
    <Card className={cn("flex flex-col overflow-hidden", !inSheet && "max-h-[min(640px,calc(100dvh-4.25rem))]")}>
      <div className="flex items-start justify-between gap-2 border-b border-border px-4 py-3">
        <div className="min-w-0">
          <div className="flex items-center gap-1.5">
            {stack.hasConflict ? (
              <AlertTriangle className="h-4 w-4 shrink-0 text-bad" />
            ) : (
              <Clock className="h-4 w-4 shrink-0 text-accent" />
            )}
            <h3 className="text-sm font-semibold text-foreground">
              {dayName} 第 {stack.startPeriod}–{stack.endPeriod} 节 · {uniqueBlocks.length} 门{stack.hasConflict ? "撞课" : hasMultiPreview ? "待选重叠" : "错周重叠"}
            </h3>
          </div>
          <p className="mt-0.5 text-[11px] leading-relaxed text-muted">
            {stack.hasConflict
              ? "只移出真正撞课的课程，错周课不受影响"
              : hasMultiPreview
                ? "含尚未选定班次的待选时段，点「选班 / 详情」挑好老师后会避开冲突"
                : "这几门课在不同周上课，互不冲突，点「选班 / 详情」可分别调整"}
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

      <div className={cn("divide-y divide-border/70", !inSheet && "min-h-0 flex-1 overflow-y-auto overscroll-contain")}>
        {uniqueBlocks.map((b) => {
          const cIdx = colors.get(b.code) ?? 0;
          const conflictingOthers = getConflictingCodesFor(stack, b.code);
          const previewPatterns = [
            ...new Set(
              stack.rawBlocks
                .filter((rb) => rb.code === b.code && rb.slotMode === "multi_preview" && rb.patternKey)
                .map((rb) => rb.patternKey!)
            ),
          ];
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
                {stack.hasConflict && conflictingOthers.length > 0 && (
                  <Button
                    size="sm"
                    variant="primary"
                    disabled={busy}
                    onClick={() => onKeepOnly(b.code, conflictingOthers)}
                  >
                    <Check className="h-3 w-3" />
                    保留此课（移出 {conflictingOthers.length} 门冲突）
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
                {previewPatterns.length > 0 && onDismissPatterns && (
                  <Button
                    size="sm"
                    variant="outline"
                    disabled={busy}
                    onClick={() => onDismissPatterns(b.code, previewPatterns)}
                    title={
                      previewPatterns.length > 1
                        ? `仅从课表隐藏该课在此处重叠的 ${previewPatterns.length} 个备选时段，不移除整门课`
                        : "仅从课表隐藏该冲突备选时段，不移除整门课"
                    }
                  >
                    {previewPatterns.length > 1 ? `隐藏 ${previewPatterns.length} 个备选` : "隐藏此时段"}
                  </Button>
                )}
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
  inSheet = false,
  entry,
  scheduleEntries,
  hasJcourseKey = false,
  loadingRatingCode = null,
  focus,
  canIdentifyCodes,
  groupName,
  busyJxb,
  conflictingPreviewPatterns = [],
  dismissedPatterns = [],
  onDismissPatterns,
  onRestorePatterns,
  onClose,
  onPick,
  onToggleStar,
  onOpenCourse,
  onOpenTeacher,
  onRequestRating,
  onBrowseSlot,
  onCompareCourses,
  onHoverClass,
  onRemoveCode,
}: {
  inSheet?: boolean;
  entry: ScheduleCourseEntry;
  scheduleEntries: ScheduleCourseEntry[];
  hasJcourseKey?: boolean;
  loadingRatingCode?: string | null;
  focus: { candidateJxbId?: string };
  canIdentifyCodes: boolean;
  groupName: string;
  busyJxb: string | null;
  conflictingPreviewPatterns?: readonly string[];
  dismissedPatterns?: readonly string[];
  onDismissPatterns?: (patterns: readonly string[]) => void;
  onRestorePatterns?: () => void;
  onClose: () => void;
  onPick: (jxbId: string | null) => void;
  onToggleStar: (courseId: number) => Promise<void>;
  onOpenCourse: (courseId: number) => void;
  onOpenTeacher?: (name: string, teacherId?: number | null, department?: string | null) => void;
  onRequestRating?: (code: string, teacherName: string, jxbId: string) => void;
  onBrowseSlot?: (day: number, period: number) => void;
  onCompareCourses: (courses: CourseItem[]) => void;
  onHoverClass?: (oc: OfferedClassView | null) => void;
  onRemoveCode: () => Promise<void>;
}) {
  const scoped = !!entry.recommendedJxbIds?.length;
  const isRecommended = React.useCallback((oc: OfferedClassView) => scoped
    ? entry.recommendedJxbIds!.includes(oc.lesson.jxbId)
    : matchesGroupName(oc.lesson.jxbzc, groupName), [entry.recommendedJxbIds, scoped, groupName]);
  const unrecognized = canIdentifyCodes && isUnrecognizedCourse(entry);
  const [onlyNonConflicting, setOnlyNonConflicting] = React.useState(false);
  const [showOtherGroups, setShowOtherGroups] = React.useState(false);
  const prevCodeRef = React.useRef<string | null>(null);

  const listContainerRef = React.useRef<HTMLDivElement>(null);
  const highlighted = React.useRef<HTMLDivElement>(null);

  // Enrich each offered class with live grid conflicts (picked + fixed own-major courses)
  // so conflict badges and "隐藏冲突时段" stay 100% consistent with the weekly timetable.
  const enrichedOffered = React.useMemo(() => {
    return entry.offeredClasses.map((oc) => {
      const liveConflicts = effectiveConflictsForClass(oc.lesson, scheduleEntries, groupName);
      if (liveConflicts.length === 0) return oc;
      const merged = [...new Set([...oc.conflictsWith, ...liveConflicts])];
      return merged.length === oc.conflictsWith.length ? oc : { ...oc, conflictsWith: merged };
    });
  }, [entry.offeredClasses, scheduleEntries, groupName]);

  const focusedTarget = React.useMemo(
    () => (focus.candidateJxbId ? enrichedOffered.find(c => c.lesson.jxbId === focus.candidateJxbId) ?? null : null),
    [enrichedOffered, focus.candidateJxbId]
  );
  const focusedPattern = React.useMemo(
    () => (focusedTarget ? timePattern(focusedTarget) : null),
    [focusedTarget]
  );

  React.useLayoutEffect(() => {
    const codeChanged = prevCodeRef.current !== entry.code;
    prevCodeRef.current = entry.code;
    if (focusedTarget) {
      if (focusedTarget.conflictsWith.length) setOnlyNonConflicting(false);
      if ((groupName || scoped) && !isRecommended(focusedTarget)) {
        setShowOtherGroups(true);
        return;
      }
    }
    if (codeChanged) {
      setShowOtherGroups(false);
    }
  }, [entry.code, focusedTarget, groupName, scoped, isRecommended]);

  React.useLayoutEffect(() => {
    const el = highlighted.current;
    if (!el || !el.getClientRects().length) return;
    const container = listContainerRef.current;
    if (!inSheet && container) {
      const targetTop = el.getBoundingClientRect().top - container.getBoundingClientRect().top + container.scrollTop;
      container.scrollTop = Math.max(0, targetTop - 12);
    } else {
      el.scrollIntoView({ block: "nearest", inline: "nearest" });
    }
  }, [focus, showOtherGroups, onlyNonConflicting, inSheet]);

  const { majorOffered, otherOffered, hasGroupSplit } = React.useMemo(() => {
    const filtered = [...enrichedOffered].filter(
      (c) => !onlyNonConflicting || c.conflictsWith.length === 0 || c.picked
    );
    const sortFn = (a: OfferedClassView, b: OfferedClassView) => {
      if (a.picked !== b.picked) return a.picked ? -1 : 1;
      if (focus.candidateJxbId) {
        const aExact = a.lesson.jxbId === focus.candidateJxbId ? 1 : 0;
        const bExact = b.lesson.jxbId === focus.candidateJxbId ? 1 : 0;
        if (bExact !== aExact) return bExact - aExact;
      }
      if (focusedPattern) {
        const aPat = timePattern(a) === focusedPattern ? 1 : 0;
        const bPat = timePattern(b) === focusedPattern ? 1 : 0;
        if (bPat !== aPat) return bPat - aPat;
      }
      const aConf = a.conflictsWith.length > 0 ? 1 : 0;
      const bConf = b.conflictsWith.length > 0 ? 1 : 0;
      if (aConf !== bConf) return aConf - bConf;
      const sa = a.matchedCourse?.rating.score ?? -1;
      const sb = b.matchedCourse?.rating.score ?? -1;
      if (sb !== sa) return sb - sa;
      return (b.matchedCourse?.rating.count ?? 0) - (a.matchedCourse?.rating.count ?? 0);
    };

    if (!groupName && !scoped) {
      return {
        majorOffered: filtered.sort(sortFn),
        otherOffered: [] as OfferedClassView[],
        hasGroupSplit: false,
      };
    }

    const major: OfferedClassView[] = [];
    const other: OfferedClassView[] = [];
    for (const oc of filtered) {
      if (oc.picked || isRecommended(oc)) {
        major.push(oc);
      } else {
        other.push(oc);
      }
    }
    if (!scoped && major.length === 0) {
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
  }, [enrichedOffered, isRecommended, scoped, groupName, onlyNonConflicting, focus.candidateJxbId, focusedPattern]);

  const firstSlot = React.useMemo(() => {
    const picked = entry.offeredClasses.find((c) => c.picked);
    if (picked) return picked.lesson.timeSlots[0] ?? null;
    const first = majorOffered.find((c) => c.lesson.timeSlots.length > 0);
    return first?.lesson.timeSlots[0] ?? null;
  }, [entry.offeredClasses, majorOffered]);

  const comparableCourses = React.useMemo(
    () => selectComparableCourses(entry, majorOffered, otherOffered, showOtherGroups),
    [entry, majorOffered, otherOffered, showOtherGroups]
  );

  const canDismissFocusedPattern = Boolean(
    !entry.pickedJxbId &&
      focusedPattern &&
      countCourseTimePatterns(entry, groupName).patternCount >= 2 &&
      !dismissedPatterns.includes(focusedPattern)
  );

  const communityCategories = React.useMemo(() => {
    const set = new Set<string>();
    for (const c of entry.allCachedCourses) {
      for (const cat of c.categories ?? []) {
        if (cat.trim()) set.add(cat.trim());
      }
    }
    return Array.from(set);
  }, [entry.allCachedCourses]);

  const focusedInOther = Boolean(
    hasGroupSplit &&
      focusedTarget &&
      !focusedTarget.picked &&
      !isRecommended(focusedTarget)
  );

  const majorSection = (
    <>
      {(scoped || hasGroupSplit) && (
        <div className="bg-accent-soft/35 px-4 py-1.5 text-[11px] font-semibold text-accent border-b border-border/60">
          {scoped ? "教务推荐班次" : "本专业推荐班次"}（{majorOffered.filter(isRecommended).length}）
        </div>
      )}
      <div className="divide-y divide-border/70">
        {scoped && majorOffered.length === 0 && (
          <div className="px-4 py-3 text-xs leading-relaxed text-muted">
            当前筛选下暂无教务推荐班次，可取消勾选「隐藏冲突时段」或展开下方其他学院班次查看。
          </div>
        )}
        {majorOffered.map((oc) => (
          <OfferedClassCard
            key={oc.lesson.jxbId}
            oc={oc}
            hasJcourseKey={hasJcourseKey}
            loadingRating={loadingRatingCode === entry.code}
            highlightRef={focus.candidateJxbId === oc.lesson.jxbId ? highlighted : undefined}
            matchesClickedSlot={Boolean(focusedPattern && timePattern(oc) === focusedPattern)}
            courseSynced={entry.allCachedCourses.length > 0}
            courseDepartment={entry.department || oc.lesson.department}
            isMajorGroup={isRecommended(oc)}
            majorBadgeLabel={scoped ? "教务推荐" : "本专业"}
            outsideRecommendation={scoped && oc.picked && !isRecommended(oc)}
            busy={busyJxb !== null}
            onPick={() => onPick(oc.picked ? null : oc.lesson.jxbId)}
            onToggleStar={onToggleStar}
            onOpenCourse={onOpenCourse}
            onOpenTeacher={onOpenTeacher}
            onRequestRating={onRequestRating}
            onHover={(active) => onHoverClass?.(active ? oc : null)}
          />
        ))}
      </div>
    </>
  );

  const otherSection = hasGroupSplit && otherOffered.length > 0 && (
    <div className={cn(!focusedInOther && "border-t border-border", focusedInOther && "border-b border-border")}>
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
          {scoped ? "查看其他学院/非推荐班次" : "其他学院 / 全校班次"}（{otherOffered.length} 个）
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
              hasJcourseKey={hasJcourseKey}
              loadingRating={loadingRatingCode === entry.code}
              highlightRef={focus.candidateJxbId === oc.lesson.jxbId ? highlighted : undefined}
              matchesClickedSlot={Boolean(focusedPattern && timePattern(oc) === focusedPattern)}
              courseSynced={entry.allCachedCourses.length > 0}
              courseDepartment={entry.department || oc.lesson.department}
              isMajorGroup={false}
              busy={busyJxb !== null}
              onPick={() => onPick(oc.picked ? null : oc.lesson.jxbId)}
              onToggleStar={onToggleStar}
              onOpenCourse={onOpenCourse}
              onOpenTeacher={onOpenTeacher}
              onRequestRating={onRequestRating}
              onHover={(active) => onHoverClass?.(active ? oc : null)}
            />
          ))}
        </div>
      )}
    </div>
  );

  return (
    <Card className={cn("flex flex-col overflow-hidden", !inSheet && "max-h-[min(640px,calc(100dvh-4.25rem))]")}>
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
      {!entry.pickedJxbId &&
        (conflictingPreviewPatterns.length > 0 || canDismissFocusedPattern || dismissedPatterns.length > 0) && (
          <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border bg-surface-subtle/20 px-4 py-1.5 text-[11px] text-secondary">
            <div className="flex flex-wrap items-center gap-2">
              {conflictingPreviewPatterns.length > 0 && onDismissPatterns && (
                <button
                  type="button"
                  onClick={() => onDismissPatterns(conflictingPreviewPatterns)}
                  className="font-medium text-accent hover:underline cursor-pointer"
                >
                  隐藏课表冲突备选（{conflictingPreviewPatterns.length}）
                </button>
              )}
              {canDismissFocusedPattern && focusedPattern && onDismissPatterns && (
                <button
                  type="button"
                  onClick={() => onDismissPatterns([focusedPattern])}
                  className="font-medium text-secondary hover:text-accent hover:underline cursor-pointer"
                >
                  隐藏所选时段
                </button>
              )}
              {dismissedPatterns.length > 0 && (
                <span className="text-muted">已隐藏 {dismissedPatterns.length} 个备选时段</span>
              )}
            </div>
            {dismissedPatterns.length > 0 && onRestorePatterns && (
              <button
                type="button"
                onClick={onRestorePatterns}
                className="font-medium text-secondary hover:text-accent hover:underline cursor-pointer"
              >
                恢复显示
              </button>
            )}
          </div>
        )}

      {/* Offered teachers list */}
      <div
        ref={listContainerRef}
        className={cn(!inSheet && "min-h-0 flex-1 overflow-y-auto overscroll-contain")}
      >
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
            {focusedInOther ? (
              <>
                {otherSection}
                {majorSection}
              </>
            ) : (
              <>
                {majorSection}
                {otherSection}
              </>
            )}
          </>
        )}
      </div>
    </Card>
  );
}

function OfferedClassCard({
  oc,
  hasJcourseKey = false,
  loadingRating = false,
  highlightRef,
  matchesClickedSlot = false,
  courseSynced,
  courseDepartment,
  outsideRecommendation,
  isMajorGroup,
  majorBadgeLabel = "本专业",
  busy,
  onPick,
  onToggleStar,
  onOpenCourse,
  onOpenTeacher,
  onRequestRating,
  onHover,
}: {
  oc: OfferedClassView;
  hasJcourseKey?: boolean;
  loadingRating?: boolean;
  highlightRef?: React.RefObject<HTMLDivElement | null>;
  matchesClickedSlot?: boolean;
  courseSynced: boolean;
  courseDepartment?: string;
  outsideRecommendation?: boolean;
  isMajorGroup: boolean;
  majorBadgeLabel?: string;
  busy: boolean;
  onPick: () => void;
  onToggleStar: (courseId: number) => Promise<void>;
  onOpenCourse: (courseId: number) => void;
  onOpenTeacher?: (name: string, teacherId?: number | null, department?: string | null) => void;
  onRequestRating?: (code: string, teacherName: string, jxbId: string) => void;
  onHover?: (active: boolean) => void;
}) {
  const [restoreFailed, setRestoreFailed] = React.useState(false);
  const course = oc.matchedCourse;
  const hasConflict = oc.conflictsWith.length > 0;
  const teacherDisplay = oc.lesson.mainTeacher || oc.lesson.teachers || "待定教师";
  const authoritativeTeacherId =
    course?.mainTeacher?.id && course.mainTeacher.id > 0
      ? course.mainTeacher.id
      : oc.lesson.mainTeacherId && oc.lesson.mainTeacherId > 0
        ? oc.lesson.mainTeacherId
        : null;

  return (
    <div
      ref={highlightRef}
      onMouseEnter={() => onHover?.(true)}
      onMouseLeave={() => onHover?.(false)}
      className={cn(
        "p-3.5 transition-colors hover:bg-surface-subtle/55",
        highlightRef
          ? "bg-accent-soft ring-2 ring-inset ring-accent"
          : matchesClickedSlot && "bg-accent-soft/45 ring-1 ring-inset ring-accent/45",
        oc.picked && "bg-accent-soft/45"
      )}
    >
      <div className="flex items-start justify-between gap-2">
        <div className="min-w-0">
          <div className="flex flex-wrap items-center gap-1.5">
            {onOpenTeacher && teacherDisplay !== "待定教师" ? (
              <button
                type="button"
                onClick={() => onOpenTeacher(teacherDisplay, authoritativeTeacherId, courseDepartment)}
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
            {outsideRecommendation && <Badge tone="warn">非本专业推荐班</Badge>}
            {isMajorGroup && <Badge tone="accent">{majorBadgeLabel}</Badge>}
            {matchesClickedSlot && !oc.picked && <Badge tone="warn">所点时段</Badge>}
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
          ) : hasJcourseKey ? (
            <Badge tone="neutral">{courseSynced ? "暂无此课评分" : "待同步评分"}</Badge>
          ) : null}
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
              {oc.lesson.enrolledCount > 0 ? `${oc.lesson.enrolledCount}/${oc.lesson.capacity}` : `容量 ${oc.lesson.capacity} 人`}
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

      {/* Low-review cross-course teacher reference cue (0 extra bulk requests) */}
      {course &&
        course.rating.count < LOW_REVIEW_THRESHOLD &&
        hasJcourseKey &&
        onOpenTeacher &&
        teacherDisplay !== "待定教师" && (
          <button
            type="button"
            onClick={() => onOpenTeacher(teacherDisplay, authoritativeTeacherId, courseDepartment)}
            className="mt-2 inline-flex items-center gap-1 rounded-md border border-warn/30 bg-warn-soft/45 px-2 py-0.5 text-[11px] font-medium text-warn hover:border-warn/60 hover:bg-warn-soft cursor-pointer transition-colors"
          >
            {course.rating.count === 0
              ? "本课暂无评价 · 查该老师其他课 →"
              : `本课仅 ${course.rating.count} 条评价 · 查该老师其他课 →`}
          </button>
        )}

      {oc.timeOverridden && (
        <div className="mt-2 flex items-center gap-2 text-[11px]">
          <span className="rounded bg-accent-soft px-1.5 py-0.5 text-accent">已按教务校准</span>
          <button type="button" disabled={busy} className="cursor-pointer text-secondary hover:text-accent"
            title="恢复本学期所有方案中的课程库时间"
            onClick={() => {
              const removed = removeLessonTimeOverride(oc.lesson.termId, oc.lesson.jxbId);
              setRestoreFailed(!removed);
            }}>
            恢复默认
          </button>
          {restoreFailed && <span className="text-bad">恢复失败，请检查本地存储</span>}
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
        {course ? (
          <Button variant="ghost" size="sm" onClick={() => onOpenCourse(course.id)}>
            评价与 AI 总结 →
          </Button>
        ) : onRequestRating && (!hasJcourseKey || !courseSynced) ? (
          <Button
            variant="ghost"
            size="sm"
            disabled={loadingRating}
            className="text-secondary hover:text-accent"
            onClick={() => onRequestRating(oc.lesson.code, teacherDisplay, oc.lesson.jxbId)}
          >
            {loadingRating && <Loader2 className="h-3.5 w-3.5 animate-spin text-accent" />}
            {loadingRating
              ? "读取中…"
              : hasJcourseKey
                ? "获取此课评分 →"
                : "看评分与趋势 →"}
          </Button>
        ) : hasJcourseKey && courseSynced && onOpenTeacher && teacherDisplay !== "待定教师" ? (
          <Button
            variant="ghost"
            size="sm"
            className="text-warn hover:bg-warn-soft/50 hover:text-warn"
            onClick={() => onOpenTeacher(teacherDisplay, authoritativeTeacherId, courseDepartment)}
          >
            查老师其他课 →
          </Button>
        ) : null}
      </div>
    </div>
  );
}
