import { JwLink } from "./JwLink";
import React from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import {
  AlertTriangle,
  ArrowDown,
  ArrowUp,
  Check,
  Copy,
  GripVertical,
  Loader2,
  Lock,
  Plus,
  RotateCcw,
  Search,
  SlidersHorizontal,
  Star,
  Trash2,
  Unlock,
  X,
} from "lucide-react";
import { api, copyTextSafe } from "@/lib/tauri";
import { effectiveConflictsForClass } from "@/lib/scheduleEngine";
import {
  computeFirstChoicePickSync,
  reorderRankedIds,
  resolveRankedClasses,
} from "@/lib/rushOrder";
import { cn, extractErrorMessage } from "@/lib/utils";
import type {
  RushPlanState,
  ScheduleCourseEntry,
  WatchlistSchedulePayload,
} from "@/types/ipc";
import { ActionTooltip, Badge, Button, Card, Input } from "@/components/ui/primitives";
import { RatingBadge } from "@/components/RatingBadge";

interface ActiveDragState {
  pointerId: number;
  code: string;
  fromIdx: number;
  overIdx: number;
  startY: number;
  dy: number;
  rowHeights: number[];
  lockedFirst: boolean;
  rankedIds: string[];
  prevPickedJxbId: string | null;
}

export function RushListPanel({
  schedule,
  hasJcourseKey = false,
  loadingRatingCode = null,
  onOpenCourse,
  onOpenTeacher,
  onRequestRating,
}: {
  schedule: WatchlistSchedulePayload;
  hasJcourseKey?: boolean;
  loadingRatingCode?: string | null;
  onOpenCourse?: (courseId: number) => void;
  onOpenTeacher?: (name: string, teacherId?: number | null) => void;
  onRequestRating?: (code: string, teacherName: string, jxbId: string) => void;
}) {
  const queryClient = useQueryClient();
  const [query, setQuery] = React.useState("");
  const [onlyPending, setOnlyPending] = React.useState(false);
  const [editingOrder, setEditingOrder] = React.useState(false);
  const [copiedCode, setCopiedCode] = React.useState<string | null>(null);
  const [copyErrorCode, setCopyErrorCode] = React.useState<string | null>(null);
  const [saveError, setSaveError] = React.useState<string | null>(null);
  const [addingBackupFor, setAddingBackupFor] = React.useState<string | null>(null);
  const [addingCourseOpen, setAddingCourseOpen] = React.useState(false);
  const [drag, setDrag] = React.useState<ActiveDragState | null>(null);
  const dragRef = React.useRef<ActiveDragState | null>(null);
  const dragCleanupRef = React.useRef<(() => void) | null>(null);
  React.useEffect(() => () => { dragCleanupRef.current?.(); }, []);
  const listRefs = React.useRef<Map<string, HTMLOListElement>>(new Map());

  const rushQuery = useQuery({
    queryKey: ["rush-plan", schedule.watchlistId, schedule.termId],
    queryFn: () => api.getRushPlan(schedule.watchlistId, schedule.termId || null),
    enabled: Boolean(schedule.watchlistId),
  });

  const [pending, setPending] = React.useState<RushPlanState | null>(null);
  const [savingPicks, setSavingPicks] = React.useState(new Set<string>());
  const revision = React.useRef(0);
  const rushState: RushPlanState = React.useMemo(
    () =>
      pending ?? rushQuery.data ?? {
        watchlistId: schedule.watchlistId,
        termId: schedule.termId,
        courseOrder: [],
        classRanks: {},
        lockedCodes: [],
        doneCodes: [],
        excludedCodes: [],
        updatedAt: "",
      },
    [pending, rushQuery.data, schedule.watchlistId, schedule.termId]
  );

  const rushReady = rushQuery.isSuccess && Boolean(rushQuery.data);

  const persistRush = React.useCallback(
    async (next: RushPlanState, pickCode?: string) => {
      if (!rushReady) return;
      const key = ["rush-plan", schedule.watchlistId, schedule.termId];
      const current = ++revision.current;
      setSaveError(null);
      setPending(next);
      if (pickCode) setSavingPicks(prev => new Set(prev).add(pickCode));
      void queryClient.cancelQueries({ queryKey: key });
      queryClient.setQueryData(key, next);
      try {
        const saved = await api.saveRushPlan(next, pickCode);
        if (revision.current === current) queryClient.setQueryData(key, saved);
        if (pickCode) await queryClient.invalidateQueries({ queryKey: ["watchlist-schedule", schedule.watchlistId] });
      } catch (e) {
        setSaveError(extractErrorMessage(e));
        if (revision.current === current) await queryClient.invalidateQueries({ queryKey: key });
      } finally {
        if (revision.current === current) setPending(null);
        if (pickCode) setSavingPicks(prev => {
          const remaining = new Set(prev);
          remaining.delete(pickCode);
          return remaining;
        });
      }
    },
    [rushReady, queryClient, schedule.watchlistId, schedule.termId]
  );

  // Enrich offered classes with live fixed-plus-picked grid conflicts so Rush List default
  // ranking and conflict warnings stay 100% consistent with the weekly timetable.
  const enrichedEntries = React.useMemo(() => {
    return schedule.entries.map((entry) => ({
      ...entry,
      offeredClasses: entry.offeredClasses.map((oc) => {
        const live = effectiveConflictsForClass(oc.lesson, schedule.entries, schedule.groupName);
        if (live.length === 0) return oc;
        const merged = [...new Set([...oc.conflictsWith, ...live])];
        return merged.length === oc.conflictsWith.length ? oc : { ...oc, conflictsWith: merged };
      }),
    }));
  }, [schedule.entries, schedule.groupName]);

  const entryByCode = React.useMemo(
    () => new Map(enrichedEntries.map((e) => [e.code, e])),
    [enrichedEntries]
  );

  const excludedSet = React.useMemo(
    () => new Set(rushState.excludedCodes ?? []),
    [rushState.excludedCodes]
  );

  // Smart default: include courses explicitly in courseOrder (e.g. lottery-dropped or manually added)
  // plus any course with >= 2 offered classes, minus explicitly excluded codes.
  const orderedCodes = React.useMemo(() => {
    const seen = new Set(rushState.courseOrder.filter(
      (c) => entryByCode.has(c) && !excludedSet.has(c)
    ));
    const valid = [...seen];
    for (const e of schedule.entries) {
      if (seen.has(e.code) || excludedSet.has(e.code)) continue;
      if (e.offeredClasses.length >= 2) {
        valid.push(e.code);
        seen.add(e.code);
      }
    }
    return valid;
  }, [rushState.courseOrder, schedule.entries, entryByCode, excludedSet]);

  const orderedSet = React.useMemo(() => new Set(orderedCodes), [orderedCodes]);

  // Plan courses not currently shown in the Rush List (e.g. 1-class compulsories or manually removed)
  const addablePlanEntries = React.useMemo(
    () => schedule.entries.filter((e) => !orderedSet.has(e.code)),
    [schedule.entries, orderedSet]
  );

  const doneSet = React.useMemo(() => new Set(rushState.doneCodes), [rushState.doneCodes]);
  const lockedSet = React.useMemo(() => new Set(rushState.lockedCodes), [rushState.lockedCodes]);

  const doneCount = orderedCodes.filter((c) => doneSet.has(c)).length;

  const visibleCodes = React.useMemo(() => {
    const q = query.trim().toLowerCase();
    return orderedCodes.filter((code) => {
      if (onlyPending && doneSet.has(code)) return false;
      if (!q) return true;
      const e = entryByCode.get(code);
      if (!e) return false;
      const hay = `${e.code} ${e.courseName} ${e.offeredClasses.map((o) => o.lesson.mainTeacher || o.lesson.teachers).join(" ")}`.toLowerCase();
      return hay.includes(q);
    });
  }, [orderedCodes, onlyPending, doneSet, query, entryByCode]);

  const getRankedClasses = (entry: ScheduleCourseEntry) => {
    const saved = Object.prototype.hasOwnProperty.call(rushState.classRanks, entry.code)
      ? rushState.classRanks[entry.code]
      : undefined;
    return resolveRankedClasses(entry, saved, schedule.groupName);
  };

  const commitClassRanks = React.useCallback(
    async (
      code: string,
      nextIds: string[],
      prevPickedJxbId: string | null,
      lockedFirst: boolean,
      explicitlyPromotedFirst = false
    ) => {
      const sync = computeFirstChoicePickSync(
        prevPickedJxbId,
        nextIds,
        lockedFirst,
        explicitlyPromotedFirst
      );
      await persistRush({
        ...rushState,
        courseOrder: orderedCodes,
        classRanks: { ...rushState.classRanks, [code]: nextIds },
      }, sync.shouldUpdatePick ? code : undefined);
    },
    [persistRush, rushState, orderedCodes]
  );

  const handleCopy = async (code: string) => {
    setCopyErrorCode(null);
    try {
      await copyTextSafe(code);
      setCopiedCode(code);
      window.setTimeout(() => setCopiedCode((cur) => (cur === code ? null : cur)), 1800);
    } catch {
      setCopyErrorCode(code);
    }
  };

  const toggleDone = (code: string) => {
    const nextDone = doneSet.has(code)
      ? rushState.doneCodes.filter((c) => c !== code)
      : [...rushState.doneCodes, code];
    void persistRush({ ...rushState, courseOrder: orderedCodes, doneCodes: nextDone });
  };

  const toggleLock = (code: string) => {
    const nextLocked = lockedSet.has(code)
      ? rushState.lockedCodes.filter((c) => c !== code)
      : [...rushState.lockedCodes, code];
    void persistRush({ ...rushState, courseOrder: orderedCodes, lockedCodes: nextLocked });
  };

  const handleExcludeCourse = (code: string) => {
    const nextOrder = orderedCodes.filter((c) => c !== code);
    const nextExcluded = Array.from(new Set([...(rushState.excludedCodes ?? []), code]));
    void persistRush({
      ...rushState,
      courseOrder: nextOrder,
      excludedCodes: nextExcluded,
      lockedCodes: rushState.lockedCodes.filter((c) => c !== code),
      doneCodes: rushState.doneCodes.filter((c) => c !== code),
    });
  };

  const handleIncludeCourse = (code: string) => {
    const nextOrder = orderedCodes.includes(code) ? orderedCodes : [...orderedCodes, code];
    const nextExcluded = (rushState.excludedCodes ?? []).filter((c) => c !== code);
    void persistRush({
      ...rushState,
      courseOrder: nextOrder,
      excludedCodes: nextExcluded,
    });
    setAddingCourseOpen(false);
  };

  const moveCourse = (code: string, dir: -1 | 1) => {
    const visIdx = visibleCodes.indexOf(code);
    const targetCode = visibleCodes[visIdx + dir];
    if (visIdx === -1 || !targetCode) return;
    const fromIdx = orderedCodes.indexOf(code);
    const toIdx = orderedCodes.indexOf(targetCode);
    if (fromIdx === -1 || toIdx === -1) return;
    const nextOrder = [...orderedCodes];
    [nextOrder[fromIdx], nextOrder[toIdx]] = [nextOrder[toIdx], nextOrder[fromIdx]];
    void persistRush({ ...rushState, courseOrder: nextOrder });
  };

  const startRowDrag = (
    e: React.PointerEvent<HTMLLIElement>,
    entry: ScheduleCourseEntry,
    fromIdx: number,
    rankedIds: string[],
    lockedFirst: boolean
  ) => {
    if (e.button !== 0 || rankedIds.length <= 1) return;
    if (lockedFirst && fromIdx === 0) return;
    const targetEl = e.target as HTMLElement | null;
    if (targetEl?.closest("button, a, input, label")) return;
    // On touch devices, require grabbing the drag handle so vertical page scrolling stays natural
    if (e.pointerType === "touch" && !targetEl?.closest("[data-drag-handle]")) return;

    const ol = listRefs.current.get(entry.code);
    if (!ol) return;
    const items = Array.from(ol.children) as HTMLElement[];
    if (items.length !== rankedIds.length) return;
    const rowHeights = items.map((el) => el.getBoundingClientRect().height);
    const activePointerId = e.pointerId;
    const captureEl = e.currentTarget;
    dragCleanupRef.current?.();
    const startY = e.clientY;
    let activated = false;

    const minIdx = lockedFirst ? 1 : 0;
    const maxIdx = rankedIds.length - 1;

    const computeOverIdx = (dy: number) => {
      // Walk cumulative midpoints relative to fromIdx
      let idx = fromIdx;
      if (dy > 0) {
        let acc = 0;
        for (let i = fromIdx + 1; i <= maxIdx; i++) {
          acc += rowHeights[i];
          if (dy > acc - rowHeights[i] * 0.45) idx = i;
          else break;
        }
      } else if (dy < 0) {
        let acc = 0;
        for (let i = fromIdx - 1; i >= minIdx; i--) {
          acc -= rowHeights[i];
          if (dy < acc + rowHeights[i] * 0.45) idx = i;
          else break;
        }
      }
      return idx;
    };

    const startRevision = revision.current;
    const onMove = (ev: PointerEvent) => {
      if (ev.pointerId !== activePointerId) return;
      const dy = ev.clientY - startY;
      if (!activated) {
        if (Math.abs(dy) < 4) return;
        activated = true;
        try { captureEl.setPointerCapture(activePointerId); } catch { /* ignore */ }
      }
      ev.preventDefault();
      const overIdx = computeOverIdx(dy);
      const nextDrag: ActiveDragState = {
        pointerId: activePointerId,
        code: entry.code,
        fromIdx,
        overIdx,
        startY,
        dy,
        rowHeights,
        lockedFirst,
        rankedIds,
        prevPickedJxbId: entry.pickedJxbId,
      };
      dragRef.current = nextDrag;
      setDrag(nextDrag);
    };

    const detach = () => {
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
      window.removeEventListener("pointercancel", onCancel);
      try {
        if (captureEl.hasPointerCapture?.(activePointerId)) {
          captureEl.releasePointerCapture(activePointerId);
        }
      } catch { /* ignore */ }
      if (dragCleanupRef.current === detach) dragCleanupRef.current = null;
    };

    const finish = (cancelled: boolean, endClientY?: number) => {
      detach();
      const current = dragRef.current;
      dragRef.current = null;
      setDrag(null);
      if (cancelled || !activated || !current || revision.current !== startRevision) return;
      const finalOverIdx =
        typeof endClientY === "number"
          ? computeOverIdx(endClientY - startY)
          : current.overIdx;
      if (finalOverIdx !== current.fromIdx) {
        const nextIds = reorderRankedIds(
          current.rankedIds,
          current.fromIdx,
          finalOverIdx,
          current.lockedFirst
        );
        const promotedFirst = finalOverIdx === 0 || current.fromIdx === 0;
        void commitClassRanks(
          current.code,
          nextIds,
          current.prevPickedJxbId,
          current.lockedFirst,
          promotedFirst
        );
      }
    };

    const onUp = (ev: PointerEvent) => {
      if (ev.pointerId !== activePointerId) return;
      finish(false, ev.clientY);
    };
    const onCancel = (ev: PointerEvent) => {
      if (ev.pointerId !== activePointerId) return;
      finish(true);
    };

    dragCleanupRef.current = () => {
      detach();
      dragRef.current = null;
      setDrag(null);
    };
    window.addEventListener("pointermove", onMove, { passive: false });
    window.addEventListener("pointerup", onUp);
    window.addEventListener("pointercancel", onCancel);
  };

  if (schedule.entries.length === 0) {
    return (
      <Card className="p-8 text-center text-xs text-muted">
        先导入课表，就能在这里排好抢选备选顺位。
      </Card>
    );
  }

  if (rushQuery.isPending) {
    return (
      <Card className="p-8 text-center text-xs text-muted">
        正在读取抢选清单…
      </Card>
    );
  }

  if (rushQuery.isError) {
    return (
      <Card className="p-6 text-center text-xs text-secondary space-y-2">
        <p>暂时无法读取抢选清单：{extractErrorMessage(rushQuery.error)}</p>
        <Button size="sm" variant="outline" onClick={() => void rushQuery.refetch()}>
          重新读取
        </Button>
      </Card>
    );
  }

  return (
    <div className="space-y-3">
      {/* Header Controls */}
      <Card className="p-3 md:p-3.5 space-y-2.5">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex flex-wrap items-center gap-2.5 w-full sm:w-auto sm:flex-1 sm:min-w-[200px]">
            <div className="relative w-full sm:flex-1 sm:max-w-xs">
              <Search className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-muted" />
              <Input
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                placeholder="搜课号、课名或老师…"
                className="h-8 pl-8 text-xs"
              />
            </div>
            <span className="font-mono text-xs font-semibold text-foreground">
              已排序 {doneCount}/{orderedCodes.length}
            </span>
            <label className="inline-flex items-center gap-1.5 text-xs text-secondary cursor-pointer select-none">
              <input
                type="checkbox"
                checked={onlyPending}
                onChange={(e) => setOnlyPending(e.target.checked)}
                className="accent-accent"
              />
              只看未排序
            </label>
          </div>

          <div className="flex flex-wrap items-center gap-1.5">
            <JwLink />
            {addablePlanEntries.length > 0 && (
              <ActionTooltip tip="把单班必修或之前移出的课加入抢选清单">
                <Button
                  size="sm"
                  variant={addingCourseOpen ? "primary" : "outline"}
                  onClick={() => setAddingCourseOpen((v) => !v)}
                >
                  <Plus className="h-3.5 w-3.5" />
                  从课表加入（{addablePlanEntries.length}）
                </Button>
              </ActionTooltip>
            )}
            {orderedCodes.length > 1 && (
              <ActionTooltip align="right" tip="调整不同课程的抢课先后顺序">
                <Button
                  size="sm"
                  variant={editingOrder ? "primary" : "outline"}
                  onClick={() => setEditingOrder((v) => !v)}
                >
                  <SlidersHorizontal className="h-3.5 w-3.5" />
                  {editingOrder ? "完成排课序" : "调整课程顺序"}
                </Button>
              </ActionTooltip>
            )}
            {doneCount > 0 && (
              <Button
                size="sm"
                variant="ghost"
                onClick={() =>
                  void persistRush({ ...rushState, courseOrder: orderedCodes, doneCodes: [] })
                }
              >
                <RotateCcw className="h-3.5 w-3.5" />
                重置已排序
              </Button>
            )}
          </div>
        </div>

        <p className="text-[11.5px] leading-relaxed text-muted">
          上下拖动老师就能排 1、2、3 顺位，排在 <strong className="font-medium text-foreground">#1 首选</strong> 的老师会自动同步到周课表；抢课时一键复制课号，首选满班直接换下一个。
        </p>

        {addingCourseOpen && addablePlanEntries.length > 0 && (
          <div className="rounded-xl border border-border bg-surface-subtle/45 p-2 space-y-1">
            <div className="flex items-center justify-between px-1.5 py-0.5 text-[11px] font-medium text-secondary">
              <span>选择要加入抢选清单的课程</span>
              <button
                type="button"
                onClick={() => setAddingCourseOpen(false)}
                className="text-muted hover:text-foreground cursor-pointer"
                aria-label="关闭添加列表"
              >
                <X className="h-3.5 w-3.5" />
              </button>
            </div>
            <div className="max-h-44 overflow-y-auto overscroll-contain divide-y divide-border/70 rounded-lg border border-border bg-surface">
              {addablePlanEntries.map((entry) => (
                <button
                  key={entry.code}
                  type="button"
                  onClick={() => handleIncludeCourse(entry.code)}
                  className="flex w-full items-center justify-between gap-2 px-2.5 py-2 text-left text-xs hover:bg-surface-subtle cursor-pointer"
                >
                  <div className="min-w-0 flex items-center gap-2">
                    <span className="font-mono font-semibold text-accent">{entry.code}</span>
                    <span className="truncate text-foreground">{entry.courseName || entry.code}</span>
                    <span className="shrink-0 text-[11px] text-muted">
                      {entry.offeredClasses.length > 0
                        ? `${entry.offeredClasses.length} 个班`
                        : "暂无目录"}
                    </span>
                  </div>
                  <Plus className="h-3.5 w-3.5 shrink-0 text-accent" />
                </button>
              ))}
            </div>
          </div>
        )}
      </Card>

      {saveError && (
        <div className="rounded-xl border border-bad/30 bg-bad-soft px-3.5 py-2 text-xs text-bad">
          {saveError}
        </div>
      )}

      {/* Course Rush Cards */}
      <div className="space-y-2.5">
        {visibleCodes.map((code, idx) => {
          const entry = entryByCode.get(code);
          if (!entry) return null;
          const isDone = doneSet.has(code);
          const isLocked = lockedSet.has(code);
          const ranked = getRankedClasses(entry);
          const rankedIds = ranked.map((r) => r.lesson.jxbId);
          const rankedIdSet = new Set(rankedIds);
          const addable = entry.offeredClasses.filter((o) => !rankedIdSet.has(o.lesson.jxbId));
          const activeCardDrag = drag?.code === code ? drag : null;

          return (
            <Card
              key={code}
              className={cn(
                "p-3.5 transition-opacity duration-150",
                isDone && "opacity-75"
              )}
            >
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex flex-wrap items-center gap-2 min-w-0">
                  {editingOrder && (
                    <div className="flex items-center gap-0.5">
                      <button
                        type="button"
                        disabled={idx === 0}
                        onClick={() => moveCourse(code, -1)}
                        className="rounded p-1 text-muted hover:bg-surface-subtle hover:text-foreground disabled:opacity-30 cursor-pointer"
                        title="上移课程"
                      >
                        <ArrowUp className="h-3.5 w-3.5" />
                      </button>
                      <button
                        type="button"
                        disabled={idx === visibleCodes.length - 1}
                        onClick={() => moveCourse(code, 1)}
                        className="rounded p-1 text-muted hover:bg-surface-subtle hover:text-foreground disabled:opacity-30 cursor-pointer"
                        title="下移课程"
                      >
                        <ArrowDown className="h-3.5 w-3.5" />
                      </button>
                    </div>
                  )}
                  <span className="font-mono text-sm font-semibold text-accent select-all">
                    {entry.code}
                  </span>
                  {entry.courseName && entry.courseName !== entry.code && (
                    <span className="truncate text-sm font-semibold text-foreground">
                      {entry.courseName}
                    </span>
                  )}
                  {entry.offeredClasses.length > 0 && (
                    <Badge tone="neutral">{entry.offeredClasses.length} 班可选</Badge>
                  )}
                  {isLocked && <Badge tone="ok">首选已锁</Badge>}
                </div>

                <div className="flex flex-wrap items-center gap-1.5">
                  {(entry.pickedJxbId || isLocked) && (
                    <ActionTooltip tip={isLocked ? "解锁后可拖动替换 #1 首选" : "锁住 #1 首选，只调整下方备选顺序"}>
                      <Button
                        size="sm"
                        variant={isLocked ? "outline" : "ghost"}
                        onClick={() => toggleLock(code)}
                      >
                        {isLocked ? (
                          <Lock className="h-3.5 w-3.5 text-ok" />
                        ) : (
                          <Unlock className="h-3.5 w-3.5" />
                        )}
                        {isLocked ? "已锁定" : "锁首选"}
                      </Button>
                    </ActionTooltip>
                  )}
                  <Button
                    size="sm"
                    variant="primary"
                    onClick={() => void handleCopy(entry.code)}
                  >
                    {copiedCode === entry.code ? (
                      <>
                        <Check className="h-3.5 w-3.5" />
                        已复制
                      </>
                    ) : (
                      <>
                        <Copy className="h-3.5 w-3.5" />
                        复制课号
                      </>
                    )}
                  </Button>
                  <label className="inline-flex items-center gap-1.5 rounded-lg border border-border bg-surface-subtle/60 px-2.5 py-1 text-xs font-medium text-foreground cursor-pointer select-none">
                    <input
                      type="checkbox"
                      checked={isDone}
                      onChange={() => toggleDone(code)}
                      className="accent-accent"
                    />
                    已排序
                  </label>
                  <button
                    type="button"
                    onClick={() => handleExcludeCourse(code)}
                    className="rounded-lg p-1.5 text-muted hover:bg-surface-subtle hover:text-bad cursor-pointer"
                    title="移出抢选清单（不删课表）"
                    aria-label={`将 ${entry.code} 移出抢选清单`}
                  >
                    <Trash2 className="h-3.5 w-3.5" />
                  </button>
                </div>
              </div>

              {copyErrorCode === entry.code && (
                <p className="mt-1.5 text-[11px] text-warn">
                  剪贴板受限，请直接选中上方课号手动复制。
                </p>
              )}

              {/* Tactile Draggable Ranked Classes (#1 First Choice synced 1:1 with Timetable) */}
              {ranked.length > 0 ? (
                <ol
                  inert={savingPicks.has(code)}
                  ref={(el) => {
                    if (el) listRefs.current.set(code, el);
                    else listRefs.current.delete(code);
                  }}
                  className={cn(
                    "relative mt-2.5 divide-y divide-border/70 rounded-xl border border-border bg-surface-subtle/35",
                    activeCardDrag && "select-none"
                  )}
                >
                  {ranked.map((oc, rIdx) => {
                    const teacher = oc.lesson.mainTeacher || oc.lesson.teachers || "待定教师";
                    const course = oc.matchedCourse;
                    const isRowLocked = isLocked && rIdx === 0;
                    const canDragRow = ranked.length > 1 && !isRowLocked;

                    // Compute smooth GPU translation & live preview rank during drag
                    let isDraggingSelf = false;
                    let translateY = 0;
                    let previewRankIdx = rIdx;
                    if (activeCardDrag) {
                      const { fromIdx, overIdx, dy, rowHeights } = activeCardDrag;
                      const draggedH = rowHeights[fromIdx] ?? 56;
                      if (rIdx === fromIdx) {
                        isDraggingSelf = true;
                        translateY = dy;
                        previewRankIdx = overIdx;
                      } else if (fromIdx < overIdx && rIdx > fromIdx && rIdx <= overIdx) {
                        translateY = -draggedH;
                        previewRankIdx = rIdx - 1;
                      } else if (fromIdx > overIdx && rIdx >= overIdx && rIdx < fromIdx) {
                        translateY = draggedH;
                        previewRankIdx = rIdx + 1;
                      }
                    }

                    const isPreviewFirst = previewRankIdx === 0;
                    const isFirst = rIdx === 0;

                    return (
                      <li
                        key={oc.lesson.jxbId}
                        onPointerDown={(e) =>
                          startRowDrag(e, entry, rIdx, rankedIds, isLocked)
                        }
                        style={
                          activeCardDrag
                            ? {
                                transform: isDraggingSelf
                                  ? `translate3d(0, ${translateY}px, 0) scale(1.012)`
                                  : `translate3d(0, ${translateY}px, 0)`,
                              }
                            : undefined
                        }
                        className={cn(
                          "group/row relative flex flex-col gap-2 px-2.5 py-2.5 text-xs sm:flex-row sm:items-center sm:justify-between",
                          !isDraggingSelf &&
                            "transition-[transform,background-color,box-shadow] duration-180 ease-[cubic-bezier(0.22,1,0.36,1)]",
                          isPreviewFirst && !isDraggingSelf && "bg-accent-soft/20",
                          canDragRow && !isDraggingSelf && "cursor-grab hover:bg-surface/65",
                          isDraggingSelf &&
                            "z-20 rounded-xl bg-surface ring-2 ring-accent/55 shadow-[0_12px_30px_rgba(32,30,28,0.16)] dark:shadow-[0_14px_32px_rgba(0,0,0,0.5)] cursor-grabbing"
                        )}
                      >
                        <div className="flex w-full items-start gap-2 min-w-0 sm:w-auto sm:flex-1">
                          <span
                            data-drag-handle={canDragRow ? "true" : undefined}
                            className={cn(
                              "mt-0.5 flex h-5 w-4 shrink-0 items-center justify-center rounded",
                              canDragRow && "touch-none",
                              isRowLocked
                                ? "text-ok"
                                : canDragRow
                                  ? "text-muted/55 group-hover/row:text-foreground"
                                  : "text-muted/25"
                            )}
                            aria-hidden="true"
                          >
                            {isRowLocked ? (
                              <Lock className="h-3.5 w-3.5" />
                            ) : (
                              <GripVertical className="h-3.5 w-3.5" />
                            )}
                          </span>

                          <span
                            className={cn(
                              "mt-0.5 flex h-5 shrink-0 items-center justify-center rounded-full px-1.5 font-mono text-[10.5px] font-semibold border transition-colors duration-150",
                              isPreviewFirst
                                ? "border-accent/40 bg-accent text-white"
                                : "border-border bg-surface text-secondary"
                            )}
                          >
                            {isPreviewFirst ? "#1 首选" : `#${previewRankIdx + 1}`}
                          </span>

                          <div className="min-w-0 space-y-0.5 flex-1">
                            <div className="flex flex-wrap items-center gap-1.5">
                              {onOpenTeacher && teacher !== "待定教师" ? (
                                <button
                                  type="button"
                                  onClick={() => onOpenTeacher(teacher, course?.mainTeacher?.id ?? null)}
                                  className="font-semibold text-foreground hover:text-accent hover:underline cursor-pointer text-left"
                                >
                                  {teacher}
                                </button>
                              ) : (
                                <span className="font-semibold text-foreground">{teacher}</span>
                              )}
                              {course && course.rating.count > 0 && (
                                <RatingBadge
                                  score={course.rating.score}
                                  count={course.rating.count}
                                  size="sm"
                                />
                              )}
                              {oc.picked && <Badge tone="ok">课表已选</Badge>}
                              {isDraggingSelf && isPreviewFirst && !oc.picked && (
                                <Badge tone="accent">松手同步为课表首选</Badge>
                              )}
                              {oc.lesson.jxbmc && (
                                <span className="font-mono text-[10.5px] text-muted">
                                  {oc.lesson.jxbmc}
                                </span>
                              )}
                            </div>
                            <div className="text-[11px] text-secondary">
                              {oc.lesson.scheduleText || "上课时间待定"}
                              {oc.lesson.location ? ` · ${oc.lesson.location}` : ""}
                            </div>
                            {oc.conflictsWith.length > 0 && (
                              <div className="inline-flex items-center gap-1 text-[11px] text-bad">
                                <AlertTriangle className="h-3 w-3 shrink-0" />
                                与已排冲突：{oc.conflictsWith.join("、")}
                              </div>
                            )}
                          </div>
                        </div>

                        <div className="flex w-full flex-wrap items-center justify-end gap-1.5 border-t border-border/50 pt-2 pl-6 sm:w-auto sm:shrink-0 sm:border-t-0 sm:pt-0 sm:pl-0">
                          {course && onOpenCourse ? (
                            <Button
                              size="sm"
                              variant="ghost"
                              onClick={() => onOpenCourse(course.id)}
                            >
                              看评价 →
                            </Button>
                          ) : onRequestRating && (!hasJcourseKey || entry.allCachedCourses.length === 0) ? (
                            <Button
                              size="sm"
                              variant="ghost"
                              disabled={loadingRatingCode === entry.code}
                              className="text-secondary hover:text-accent"
                              onClick={() => onRequestRating(entry.code, teacher, oc.lesson.jxbId)}
                            >
                              {loadingRatingCode === entry.code && (
                                <Loader2 className="h-3 w-3 animate-spin text-accent" />
                              )}
                              {loadingRatingCode === entry.code
                                ? "读取中…"
                                : hasJcourseKey
                                  ? "查评分 →"
                                  : "看评分 →"}
                            </Button>
                          ) : null}

                          {isFirst && !oc.picked && !isLocked && (
                            <Button
                              size="sm"
                              variant="outline"
                              onClick={() =>
                                void commitClassRanks(
                                  code,
                                  rankedIds,
                                  entry.pickedJxbId,
                                  isLocked,
                                  true
                                )
                              }
                            >
                              同步到课表
                            </Button>
                          )}

                          {!isFirst && !isLocked && (
                            <Button
                              size="sm"
                              variant="ghost"
                              onClick={() =>
                                void commitClassRanks(
                                  code,
                                  reorderRankedIds(rankedIds, rIdx, 0, isLocked),
                                  entry.pickedJxbId,
                                  isLocked,
                                  true
                                )
                              }
                              title="置顶为 #1 首选并同步到周课表"
                            >
                              <Star className="h-3 w-3 text-accent" />
                              设为首选
                            </Button>
                          )}

                          {ranked.length > 1 && !isRowLocked && (
                            <div className="hidden sm:flex items-center">
                              <button
                                type="button"
                                disabled={rIdx <= (isLocked ? 1 : 0)}
                                onClick={() =>
                                  void commitClassRanks(
                                    code,
                                    reorderRankedIds(rankedIds, rIdx, rIdx - 1, isLocked),
                                    entry.pickedJxbId,
                                    isLocked,
                                    rIdx - 1 === 0
                                  )
                                }
                                className="rounded p-1 text-muted hover:bg-surface hover:text-foreground disabled:opacity-25 cursor-pointer"
                                title="上移顺位"
                              >
                                <ArrowUp className="h-3 w-3" />
                              </button>
                              <button
                                type="button"
                                disabled={rIdx === rankedIds.length - 1}
                                onClick={() =>
                                  void commitClassRanks(
                                    code,
                                    reorderRankedIds(rankedIds, rIdx, rIdx + 1, isLocked),
                                    entry.pickedJxbId,
                                    isLocked,
                                    rIdx === 0
                                  )
                                }
                                className="rounded p-1 text-muted hover:bg-surface hover:text-foreground disabled:opacity-25 cursor-pointer"
                                title="下移顺位"
                              >
                                <ArrowDown className="h-3 w-3" />
                              </button>
                            </div>
                          )}

                          {!isRowLocked && (
                            <button
                              type="button"
                              onClick={() => {
                                const nextIds = rankedIds.filter((id) => id !== oc.lesson.jxbId);
                                void commitClassRanks(
                                  code,
                                  nextIds,
                                  entry.pickedJxbId,
                                  isLocked,
                                  isFirst
                                );
                              }}
                              className="rounded p-1 text-muted hover:text-bad cursor-pointer"
                              title="移出备选"
                            >
                              <X className="h-3 w-3" />
                            </button>
                          )}
                        </div>
                      </li>
                    );
                  })}
                </ol>
              ) : (
                <div className="mt-2 text-[11px] text-muted">
                  {entry.offeredClasses.length > 0
                    ? "还没有备选班次，点下方按钮添加。"
                    : "暂无可选班次，可直接复制课号到教务查询。"}
                </div>
              )}

              {addable.length > 0 && !savingPicks.has(code) && (
                <div className="mt-2">
                  {addingBackupFor === code ? (
                    <div className="max-h-44 overflow-y-auto overscroll-contain divide-y divide-border rounded-lg border border-border bg-surface p-1">
                      <div className="flex items-center justify-between px-2 py-1 text-[11px] text-muted">
                        <span>点击添加为备选班次</span>
                        <button
                          type="button"
                          onClick={() => setAddingBackupFor(null)}
                          className="hover:text-foreground cursor-pointer"
                        >
                          收起
                        </button>
                      </div>
                      {addable.map((oc) => (
                        <button
                          key={oc.lesson.jxbId}
                          type="button"
                          onClick={() => {
                            void commitClassRanks(
                              code,
                              [...rankedIds, oc.lesson.jxbId],
                              entry.pickedJxbId,
                              isLocked,
                              false
                            );
                            setAddingBackupFor(null);
                          }}
                          className="flex w-full items-center justify-between gap-2 rounded-md px-2 py-1.5 text-left text-xs hover:bg-surface-subtle cursor-pointer"
                        >
                          <span className="flex items-center gap-2 min-w-0 truncate">
                            <strong className="font-medium text-foreground">
                              {oc.lesson.mainTeacher || oc.lesson.teachers || "待定"}
                            </strong>
                            {oc.matchedCourse && oc.matchedCourse.rating.count > 0 && (
                              <span className="font-mono text-[11px] text-ok">
                                {oc.matchedCourse.rating.score.toFixed(1)}
                              </span>
                            )}
                            <span className="truncate text-muted">{oc.lesson.scheduleText}</span>
                          </span>
                          <Plus className="h-3.5 w-3.5 shrink-0 text-accent" />
                        </button>
                      ))}
                    </div>
                  ) : (
                    <Button
                      size="sm"
                      variant="ghost"
                      onClick={() => setAddingBackupFor(code)}
                    >
                      <Plus className="h-3.5 w-3.5" />
                      添加备选班次（还有 {addable.length} 个班）
                    </Button>
                  )}
                </div>
              )}
            </Card>
          );
        })}

        {visibleCodes.length === 0 && (
          <Card className="p-8 text-center text-xs text-muted space-y-2">
            {orderedCodes.length === 0 ? (
              <>
                <p>当前方案里没有多位老师可选的课程，不需要额外排抢选备选。</p>
                {addablePlanEntries.length > 0 && (
                  <Button
                    size="sm"
                    variant="outline"
                    onClick={() => setAddingCourseOpen(true)}
                  >
                    <Plus className="h-3.5 w-3.5" />
                    从课表手动加入课程
                  </Button>
                )}
              </>
            ) : (
              <p>没有符合筛选条件的课程。</p>
            )}
          </Card>
        )}
      </div>
    </div>
  );
}
