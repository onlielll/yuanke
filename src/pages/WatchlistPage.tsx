import React from "react";
import { CommunityKeyGuide } from "@/components/CommunityKeyGuide";
import { LazyOverlay, LazyRegion } from "@/components/LazyOverlay";
import { prefetchChunk } from "@/lib/webVersionCheck";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import {
  BookmarkCheck,
  Bot,
  Calendar,
  ChevronDown,
  ChevronRight,
  GitCompare,
  GraduationCap,
  List,
  ListChecks,
  ListOrdered,
  Loader2,
  MoreHorizontal,
  Plus,
  RefreshCw,
  RotateCcw,
  Search,
  Star,
  Trash2,
  Upload,
  Wand2,
  X,
  XCircle,
} from "lucide-react";
import { api, isTauriRuntime } from "@/lib/tauri";
import type { WeekScope } from "@/lib/timetable";
import { computeReviewOverlapGroups } from "@/lib/planReview";
import { pruneDismissedPreviewPatterns } from "@/lib/dismissedPreviewPatterns";
import { isUnrecognizedCourse } from "@/lib/scheduleEngine";
import { jwImportNotice, withRatingResult, type JwImportNotice } from "@/lib/jwPasteParser";
import { ratingRecoveryKey, type useWatchlistSchedule } from "@/lib/watchlistQueries";
import { cn, extractErrorMessage, formatScore } from "@/lib/utils";
import type {
  BlockPlaceholder,
  CourseItem,
  RemovedCourseSnapshot as ApiRemovedCourseSnapshot,
  SyncProgressEvent,
  WatchlistCodeGroup,
  WatchlistSummary,
} from "@/types/ipc";
import {
  ActionTooltip,
  Badge,
  Button,
  Card,
  Input,
  SegmentedControl,
  Select,
} from "@/components/ui/primitives";
import { MiniDistributionBar, RatingBadge } from "@/components/RatingBadge";
import { TimetableExportButtons } from "@/components/TimetableExportButtons";
import type { ImportTab } from "@/components/ImportWatchlistDialog";
import type { ScheduleToolTab } from "@/components/ScheduleToolsModal";
import type { RemovedCourseSnapshot } from "@/components/OverlapGuideInspector";

const loadImportWatchlistDialog = () =>
  import("@/components/ImportWatchlistDialog").then(m => ({ default: m.ImportWatchlistDialog }));
const loadScheduleToolsModal = () =>
  import("@/components/ScheduleToolsModal").then(m => ({ default: m.ScheduleToolsModal }));
const loadExportDialog = () =>
  import("@/components/ExportDialog").then(m => ({ default: m.ExportDialog }));
const loadTrialAuditModal = () =>
  import("@/components/TrialAuditModal").then(m => ({ default: m.TrialAuditModal }));
const loadRushListPanel = () =>
  import("@/components/RushListPanel").then(m => ({ default: m.RushListPanel }));

const WeeklyTimetable = React.lazy(() =>
  import("@/components/WeeklyTimetable").then(m => ({ default: m.WeeklyTimetable }))
);
const ImportWatchlistDialog = React.lazy(loadImportWatchlistDialog);
const ScheduleToolsModal = React.lazy(loadScheduleToolsModal);
const ExportDialog = React.lazy(loadExportDialog);
const TrialAuditModal = React.lazy(loadTrialAuditModal);
const RushListPanel = React.lazy(loadRushListPanel);

export function WatchlistPage({
  onInspectorOpenChange,
  catalogQuery,
  recovering,
  schedule,
  activeWatchlistId,
  plans,
  onSelectPlan,
  hasJcourseKey,
  loadingRatingCode,
  syncProgress,
  onOpenCourse,
  onOpenTeacher,
  onRequestCourseRating,
  onRequestSyncWithKey,
  onCompareCourses,
  onOpenSettings,
  onGoSearch,
}: ReturnType<typeof useWatchlistSchedule> & {
  onInspectorOpenChange?: (open: boolean) => void;
  activeWatchlistId: string | null;
  plans: WatchlistSummary[];
  onSelectPlan: (id: string) => void;
  hasJcourseKey: boolean;
  loadingRatingCode?: string | null;
  syncProgress: SyncProgressEvent | null;
  onOpenCourse: (courseId: number) => void;
  onOpenTeacher?: (name: string, teacherId?: number | null, department?: string | null) => void;
  onRequestCourseRating?: (code: string, teacherName: string, jxbId: string) => void;
  onRequestSyncWithKey?: (codes: string[] | null, forceRefresh: boolean) => void;
  onCompareCourses: (courses: CourseItem[]) => void;
  onOpenSettings: () => void;
  onGoSearch: () => void;
}) {
  const queryClient = useQueryClient();
  const desktop = isTauriRuntime();
  const [viewMode, setViewMode] = React.useState<"grid" | "list" | "rush">("grid");
  const [onlyPicked, setOnlyPicked] = React.useState(false);
  const [weekScope, setWeekScope] = React.useState<WeekScope>("all");
  const [moreMenuOpen, setMoreMenuOpen] = React.useState(false);
  const moreMenuRef = React.useRef<HTMLDivElement>(null);
  const [undoToast, setUndoToast] = React.useState<
    | {
        id: number;
        label: string;
        watchlistId: string;
        termId: string;
        kind: "courses";
        items: ApiRemovedCourseSnapshot[];
      }
    | {
        id: number;
        label: string;
        watchlistId: string;
        termId: string;
        kind: "block";
        block: BlockPlaceholder;
      }
    | null
  >(null);
  const [undoBusy, setUndoBusy] = React.useState(false);
  const undoTimerRef = React.useRef<number | null>(null);
  const [guideOpen, setGuideOpen] = React.useState(false);
  const [guideRequestSeq, setGuideRequestSeq] = React.useState(0);
  const [pendingAutoReviewTarget, setPendingAutoReviewTarget] = React.useState<string | null>(null);
  const [importTip, setImportTip] = React.useState<{ count: number; groupName: string; overlapCount: number } | null>(null);
  const [trialAuditOpen, setTrialAuditOpen] = React.useState(false);
  const [filterText, setFilterText] = React.useState("");
  const [sortBy, setSortBy] = React.useState<"default" | "score" | "reviews" | "code">("default");
  const [onlyStarred, setOnlyStarred] = React.useState(false);
  const [onlyMultiTeacher, setOnlyMultiTeacher] = React.useState(false);
  const [onlyRecent, setOnlyRecent] = React.useState(false);

  const [expandedCodes, setExpandedCodes] = React.useState<Record<string, boolean>>({});
  const [selectedIds, setSelectedIds] = React.useState<Set<number>>(new Set());
  const [importOpen, setImportOpen] = React.useState(false);
  const [importInitialTab, setImportInitialTab] = React.useState<ImportTab>("paste");
  const [isOnboardingImport, setIsOnboardingImport] = React.useState(false);
  const [exportOpen, setExportOpen] = React.useState(false);
  const [exportInitialTab, setExportInitialTab] = React.useState<"ai_pack" | "excel">("ai_pack");
  const [toolsOpen, setToolsOpen] = React.useState(false);
  const [toolsTab, setToolsTab] = React.useState<ScheduleToolTab>("smart_pick");
  const [toolsCategory, setToolsCategory] = React.useState<string>("人文学科");
  const [toolsSlotFilter, setToolsSlotFilter] = React.useState<{
    day: number;
    period: number;
    endPeriod?: number;
    weekMask?: number;
    initialQuery?: string;
  } | null>(null);
  const [initialBuddyToken, setInitialBuddyToken] = React.useState("");
  const [showKeyGuide, setShowKeyGuide] = React.useState(false);
  const [busySync, setBusySync] = React.useState(false);

  const syncRequest = React.useRef<AbortController | null>(null);
  const lastLiveRefreshRef = React.useRef(0);
  React.useEffect(() => () => syncRequest.current?.abort(), [activeWatchlistId]);

  // Stream newly synced ratings onto the timetable & list progressively instead of waiting for 100%.
  React.useEffect(() => {
    if (!syncProgress || syncProgress.status !== "running" || syncProgress.phase !== "codes") return;
    if (syncProgress.current <= 0) return;
    const now = Date.now();
    if (now - lastLiveRefreshRef.current < 400) return;
    lastLiveRefreshRef.current = now;
    void queryClient.invalidateQueries({ queryKey: ["watchlist-schedule"] });
    void queryClient.invalidateQueries({ queryKey: ["watchlist-detail"] });
  }, [syncProgress?.current, syncProgress?.status, syncProgress?.phase, queryClient]);

  // Auto-open buddy matcher when user opens a #buddy=YK1:... share link
  React.useEffect(() => {
    if (typeof window === "undefined") return;
    const hash = window.location.hash || "";
    const match = hash.match(/buddy=(YK1:[A-Za-z0-9_-]+)/);
    if (match) {
      setInitialBuddyToken(match[1]);
      setToolsTab("buddy");
      setToolsOpen(true);
    }
  }, []);
  const [banner, setBanner] = React.useState<{ tone: "ok" | "warn" | "bad"; text: string } | null>(
    null
  );
  const pendingBannerRef = React.useRef<{ id: string; banner: { tone: "ok" | "warn" | "bad"; text: string } } | null>(null);

  const dismissUndo = React.useCallback(() => {
    if (undoTimerRef.current !== null) {
      window.clearTimeout(undoTimerRef.current);
      undoTimerRef.current = null;
    }
    setUndoToast(null);
  }, []);

  const showUndo = React.useCallback(
    (next: NonNullable<typeof undoToast>) => {
      if (undoTimerRef.current !== null) window.clearTimeout(undoTimerRef.current);
      setUndoToast(next);
      undoTimerRef.current = window.setTimeout(() => {
        undoTimerRef.current = null;
        setUndoToast((cur) => (cur?.id === next.id ? null : cur));
      }, 5000);
    },
    []
  );

  React.useEffect(() => () => {
    if (undoTimerRef.current !== null) window.clearTimeout(undoTimerRef.current);
  }, []);

  React.useEffect(() => {
    if (!moreMenuOpen) return;
    const onPointerDown = (e: PointerEvent) => {
      if (e.target instanceof Node && !moreMenuRef.current?.contains(e.target)) {
        setMoreMenuOpen(false);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") setMoreMenuOpen(false);
    };
    document.addEventListener("pointerdown", onPointerDown);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [moreMenuOpen]);

  // Reset local selection when switching watchlist from sidebar
  React.useEffect(() => {
    setShowKeyGuide(false);
    setSelectedIds(new Set());
    setExpandedCodes({});
    const pendingBanner = pendingBannerRef.current;
    if (pendingBanner && pendingBanner.id === activeWatchlistId) {
      pendingBannerRef.current = null;
      setBanner(pendingBanner.banner);
    } else {
      setBanner(null);
    }
    setOnlyPicked(false);
    setWeekScope("all");
    setMoreMenuOpen(false);
    dismissUndo();
    setGuideOpen(false);
    setPendingAutoReviewTarget(null);
    setImportTip(null);
    setTrialAuditOpen(false);
  }, [activeWatchlistId, dismissUndo]);

  const overlapGroups = React.useMemo(
    () => (schedule ? computeReviewOverlapGroups(schedule) : []),
    [schedule]
  );

  React.useEffect(() => {
    if (!schedule?.watchlistId) return;
    pruneDismissedPreviewPatterns(
      schedule.watchlistId,
      schedule.termId,
      schedule.entries,
      schedule.groupName,
      schedule.catalogSynced
    );
  }, [schedule]);

  React.useEffect(() => {
    if (!pendingAutoReviewTarget || !schedule) return;
    if (schedule.watchlistId !== pendingAutoReviewTarget || activeWatchlistId !== pendingAutoReviewTarget) {
      return;
    }
    if (schedule.entries.length === 0) {
      setPendingAutoReviewTarget(null);
      return;
    }
    setPendingAutoReviewTarget(null);
    const isDesktopSide =
      typeof window !== "undefined" && window.matchMedia("(width >= 80rem)").matches;
    if (overlapGroups.length > 0 && isDesktopSide) {
      setViewMode("grid");
      setImportTip(null);
      setGuideOpen(true);
    } else {
      setImportTip({
        count: schedule.entries.length,
        groupName: schedule.groupName || "",
        overlapCount: overlapGroups.length,
      });
    }
  }, [pendingAutoReviewTarget, schedule, activeWatchlistId, overlapGroups.length]);

  const detailQuery = useQuery({
    queryKey: ["watchlist-detail", activeWatchlistId],
    queryFn: () => api.getWatchlistDetail(activeWatchlistId!),
    enabled: !!activeWatchlistId,
  });

  const detail = detailQuery.data;
  const emptyPlanSnapshot = useQuery({
    queryKey: ["trial-snapshot", activeWatchlistId],
    queryFn: () => api.getTrialSnapshot(activeWatchlistId!),
    enabled: !!activeWatchlistId && detail?.totalCodes === 0,
  });
  const term = detail?.termId;

  const scheduleEntries = React.useMemo(
    () => new Map(schedule?.entries.map((entry) => [entry.code, entry])),
    [schedule]
  );

  const openImportDialog = (tab: ImportTab, onboarding = false) => {
    setImportInitialTab(tab);
    setIsOnboardingImport(onboarding);
    setImportOpen(true);
  };

  React.useEffect(() => {
    if (!detail) return;
    setExpandedCodes((prev) => {
      if (Object.keys(prev).length > 0) return prev;
      const next: Record<string, boolean> = {};
      detail.groups.slice(0, 3).forEach((g) => {
        if (g.courses.length > 0) next[g.code] = true;
      });
      return next;
    });
  }, [detail?.id, detail?.groups.length]);

  const allCoursesMap = React.useMemo(() => {
    const map = new Map<number, CourseItem>();
    detail?.groups.forEach((g) => g.courses.forEach((c) => map.set(c.id, c)));
    return map;
  }, [detail]);

  const allCourseIds = React.useMemo(() => Array.from(allCoursesMap.keys()), [allCoursesMap]);
  const isRecentSemester = (sem: string) => {
    const m = sem.match(/^(\d{4})/);
    if (!m) return false;
    return Number(m[1]) >= new Date().getFullYear() - 2;
  };

  const filteredGroups = React.useMemo(() => {
    if (!detail) return [];
    const q = filterText.trim().toLowerCase();
    const list = detail.groups
      .map((g) => {
        const filteredTeachers = g.courses.filter((c) => {
          if (onlyStarred && !c.starred) return false;
          if (onlyRecent && !isRecentSemester(c.lastSemester)) return false;
          return true;
        });
        return { ...g, courses: filteredTeachers };
      })
      .filter((g) => {
        if (onlyStarred && g.courses.length === 0) return false;
        if (onlyRecent && g.courses.length === 0) return false;
        if (onlyMultiTeacher && g.courses.length < 2) return false;
        if (!q) return true;
        if (g.code.toLowerCase().includes(q)) return true;
        if (g.courseName?.toLowerCase().includes(q)) return true;
        if (scheduleEntries.get(g.code)?.courseName?.toLowerCase().includes(q)) return true;
        return g.courses.some(
          (c) =>
            c.name.toLowerCase().includes(q) ||
            c.mainTeacher?.name.toLowerCase().includes(q) ||
            c.department.toLowerCase().includes(q)
        );
      });

    if (sortBy === "score") {
      return [...list].sort((a, b) => (b.bestScore ?? -1) - (a.bestScore ?? -1));
    }
    if (sortBy === "reviews") {
      return [...list].sort((a, b) => b.totalReviews - a.totalReviews);
    }
    if (sortBy === "code") {
      return [...list].sort((a, b) => a.code.localeCompare(b.code));
    }
    return list;
  }, [detail, filterText, onlyStarred, onlyRecent, onlyMultiTeacher, sortBy, scheduleEntries]);

  const refreshAll = async () => {
    await Promise.all([
      queryClient.invalidateQueries({ queryKey: ["watchlists"] }),
      queryClient.invalidateQueries({ queryKey: ["watchlist-detail"] }),
      queryClient.invalidateQueries({ queryKey: ["watchlist-schedule"] }),
      queryClient.invalidateQueries({ queryKey: ["starred-courses"] }),
      queryClient.invalidateQueries({ queryKey: ["cache-stats"] }),
      queryClient.invalidateQueries({ queryKey: ["rush-plan"] }),
      queryClient.invalidateQueries({ queryKey: ["trial-snapshot"] }),
      queryClient.invalidateQueries({ queryKey: ["lottery-audit"] }),
    ]);
  };

  const runSyncCodes = async (codes: string[] | null, forceRefresh: boolean, notice?: JwImportNotice) => {
    if (!activeWatchlistId) return;
    if (!hasJcourseKey) {
      if (onRequestSyncWithKey) {
        onRequestSyncWithKey(codes, forceRefresh);
      } else {
        setShowKeyGuide(true);
      }
      return;
    }
    queryClient.removeQueries({ queryKey: [...ratingRecoveryKey, activeWatchlistId], exact: true });
    setBusySync(true);
    if (!notice) setBanner(null);
    const report = (result: JwImportNotice) =>
      setBanner(previous => withRatingResult(previous === notice ? previous : null, result));
    try {
      const controller = new AbortController();
      syncRequest.current = controller;
      const res = await api.syncWatchlistCodes(activeWatchlistId, codes, forceRefresh, controller.signal, false);
      if (controller.signal.aborted) return;
      await refreshAll();
      if (res.pausedByRateLimit) {
        report({
          tone: "warn",
          text: res.errorMessage || "请求较频繁，已暂停同步，请稍后再试。",
        });
      } else if (res.cancelled) {
        report({ tone: "warn", text: `已停止同步（已完成 ${res.processed}/${res.total} 门）。` });
      } else if (res.errorMessage) {
        report({ tone: "bad", text: res.errorMessage });
      } else {
        report({
          tone: "ok",
          text:
            res.processed > 0
              ? `已更新 ${res.processed} 门课评分`
              : "评分已是最新",
        });
      }
    } catch (e) {
      report({ tone: "bad", text: extractErrorMessage(e) });
    } finally {
      setBusySync(false);
    }
  };

  const pendingImportSync = React.useRef<{ id: string; codes: string[]; notice?: JwImportNotice } | null>(null);
  React.useEffect(() => {
    const pending = pendingImportSync.current;
    if (!pending || pending.id !== activeWatchlistId) return;
    pendingImportSync.current = null;
    void runSyncCodes(pending.codes, false, pending.notice);
  }, [activeWatchlistId]);

  const runFetchReviews = async (courseIds: number[]) => {
    if (courseIds.length === 0) return;
    if (!hasJcourseKey) {
      if (onRequestSyncWithKey) {
        onRequestSyncWithKey(null, false);
      } else {
        setShowKeyGuide(true);
      }
      return;
    }
    setBusySync(true);
    setBanner(null);
    try {
      const controller = new AbortController();
      syncRequest.current = controller;
      const res = await api.fetchReviewsForCourses(courseIds, false, controller.signal);
      if (controller.signal.aborted) return;
      await refreshAll();
      setBanner({
        tone: res.pausedByRateLimit || res.errorMessage ? "warn" : "ok",
        text:
          (res.cancelled ? "已停止获取评价" : res.errorMessage) ||
          (res.processed > 0 ? `已更新 ${res.processed} 门课评价` : "评价已是最新"),
      });
    } catch (e) {
      setBanner({ tone: "bad", text: extractErrorMessage(e) });
    } finally {
      setBusySync(false);
    }
  };

  const handleToggleStar = async (courseId: number) => {
    try {
      await api.toggleStarCourse(courseId);
      await Promise.all([
        refreshAll(),
        queryClient.invalidateQueries({ queryKey: ["course-detail", courseId] }),
      ]);
    } catch (e) {
      setBanner({ tone: "bad", text: extractErrorMessage(e) });
    }
  };

  const handlePickClass = async (code: string, jxbId: string | null) => {
    if (!activeWatchlistId || !schedule?.termId) return;
    try {
      await api.setWatchlistPick(activeWatchlistId, code, schedule.termId, jxbId);
      if (importTip) setImportTip(null);
      // Keep Rush List #1 first choice synchronized whenever the user picks a class on the timetable
      if (jxbId) {
        try {
          const prevPicked = schedule.entries.find((e) => e.code === code)?.pickedJxbId ?? null;
          const rush = await api.getRushPlan(activeWatchlistId, schedule.termId);
          const existing = rush.classRanks[code];
          const wasLocked = rush.lockedCodes.includes(code);
          const rankChanged = existing ? existing[0] !== jxbId : false;
          const shouldUnlock = wasLocked && (prevPicked !== jxbId || rankChanged);
          if (rankChanged || shouldUnlock) {
            await api.saveRushPlan({
              ...rush,
              classRanks: existing
                ? {
                    ...rush.classRanks,
                    [code]: [jxbId, ...existing.filter((id) => id !== jxbId)],
                  }
                : rush.classRanks,
              lockedCodes: shouldUnlock
                ? rush.lockedCodes.filter((c) => c !== code)
                : rush.lockedCodes,
              updatedAt: new Date().toISOString(),
            });
            await queryClient.invalidateQueries({ queryKey: ["rush-plan"] });
          }
        } catch {
          // Non-fatal: RushListPanel also derives #1 from entry.pickedJxbId
        }
      }
      await queryClient.invalidateQueries({ queryKey: ["watchlist-schedule"] });
    } catch (e) {
      setBanner({ tone: "bad", text: extractErrorMessage(e) });
    }
  };

  const handleRemoveCode = async (code: string, removedCourseIds?: number[]) => {
    if (!activeWatchlistId) return;
    const norm = code.trim().toUpperCase();
    const entry = schedule?.entries.find((e) => e.code.trim().toUpperCase() === norm);
    const group = detail?.groups.find((g) => g.code.trim().toUpperCase() === norm);
    const snapshot: ApiRemovedCourseSnapshot = {
      code: entry?.code ?? code,
      note: group?.note ?? "",
      pickedJxbId: entry?.pickedJxbId ?? null,
      recommendedJxbIds: entry?.recommendedJxbIds,
    };
    const courseLabel = entry?.courseName || group?.courseName || code;
    try {
      await api.removeCodeFromWatchlist(activeWatchlistId, code);
      if (removedCourseIds && removedCourseIds.length > 0) {
        const removed = new Set(removedCourseIds);
        setSelectedIds((prev) => {
          const next = new Set(prev);
          removed.forEach((id) => next.delete(id));
          return next;
        });
      }
      await refreshAll();
      showUndo({
        id: Date.now(),
        label: `已移出「${courseLabel}」`,
        watchlistId: activeWatchlistId,
        termId: schedule?.termId || detail?.termId || "",
        kind: "courses",
        items: [snapshot],
      });
    } catch (e) {
      setBanner({ tone: "bad", text: extractErrorMessage(e) });
    }
  };

  const handleRemoveCodes = async (codes: string[]) => {
    if (!activeWatchlistId || codes.length === 0) return;
    const normSet = new Set(codes.map((c) => c.trim().toUpperCase()));
    const snapshots: ApiRemovedCourseSnapshot[] = codes.map((raw) => {
      const norm = raw.trim().toUpperCase();
      const entry = schedule?.entries.find((e) => e.code.trim().toUpperCase() === norm);
      const group = detail?.groups.find((g) => g.code.trim().toUpperCase() === norm);
      return {
        code: entry?.code ?? raw,
        note: group?.note ?? "",
        pickedJxbId: entry?.pickedJxbId ?? null,
        recommendedJxbIds: entry?.recommendedJxbIds,
      };
    });
    try {
      await api.removeCodesFromWatchlist(activeWatchlistId, codes, schedule?.termId ?? null);
      setSelectedIds((prev) => {
        const next = new Set(prev);
        for (const [id, course] of allCoursesMap) {
          if (normSet.has(course.code.trim().toUpperCase())) next.delete(id);
        }
        return next;
      });
      await refreshAll();
      if (!guideOpen) {
        showUndo({
          id: Date.now(),
          label: `已移出 ${snapshots.length} 门课程`,
          watchlistId: activeWatchlistId,
          termId: schedule?.termId || detail?.termId || "",
          kind: "courses",
          items: snapshots,
        });
      }
    } catch (e) {
      setBanner({ tone: "bad", text: extractErrorMessage(e) });
      throw e;
    }
  };

  const handleUndoToast = async () => {
    if (!undoToast || undoBusy) return;
    const target = undoToast;
    setUndoBusy(true);
    try {
      if (target.kind === "courses") {
        await api.restoreWatchlistCourses(target.watchlistId, target.termId, target.items);
      } else {
        await api.restoreJwBlock(target.watchlistId, target.termId, target.block);
      }
      dismissUndo();
      await refreshAll();
    } catch (e) {
      setBanner({ tone: "bad", text: extractErrorMessage(e) });
    } finally {
      setUndoBusy(false);
    }
  };
  const handleRestoreCodes = async (snapshots: RemovedCourseSnapshot[]) => {
    if (!activeWatchlistId || snapshots.length === 0) return;
    try {
      await api.addCodesToWatchlist(
        activeWatchlistId,
        snapshots.map((s) => s.code)
      );
      if (schedule?.termId) {
        for (const s of snapshots) {
          if (s.pickedJxbId) {
            await api.setWatchlistPick(activeWatchlistId, s.code, schedule.termId, s.pickedJxbId);
          }
        }
        const hasRush = snapshots.some(
          (s) =>
            s.rushClassRanks ||
            s.rushOrderIdx !== undefined ||
            s.rushLocked ||
            s.rushDone ||
            s.rushExcluded
        );
        if (hasRush) {
          const rush = await api.getRushPlan(activeWatchlistId, schedule.termId);
          const nextOrder = [...rush.courseOrder];
          const nextRanks = { ...rush.classRanks };
          const nextLocked = new Set(rush.lockedCodes);
          const nextDone = new Set(rush.doneCodes);
          const nextExcluded = new Set(rush.excludedCodes ?? []);
          for (const s of snapshots) {
            if (s.rushClassRanks) nextRanks[s.code] = [...s.rushClassRanks];
            if (s.rushOrderIdx !== undefined && !nextOrder.includes(s.code)) {
              nextOrder.splice(Math.min(s.rushOrderIdx, nextOrder.length), 0, s.code);
            }
            if (s.rushLocked) nextLocked.add(s.code);
            if (s.rushDone) nextDone.add(s.code);
            if (s.rushExcluded) nextExcluded.add(s.code);
          }
          await api.saveRushPlan({
            ...rush,
            courseOrder: nextOrder,
            classRanks: nextRanks,
            lockedCodes: [...nextLocked],
            doneCodes: [...nextDone],
            excludedCodes: [...nextExcluded],
            updatedAt: new Date().toISOString(),
          });
        }
      }
      await refreshAll();
    } catch (e) {
      setBanner({ tone: "bad", text: extractErrorMessage(e) });
      throw e;
    }
  };
  const toggleGroupExpand = (code: string) => {
    setExpandedCodes((prev) => ({ ...prev, [code]: !prev[code] }));
  };

  const toggleCourseSelect = (id: number) => {
    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const toggleGroupSelectAll = (group: WatchlistCodeGroup) => {
    const ids = group.courses.map((c) => c.id);
    const allSelected = ids.length > 0 && ids.every((id) => selectedIds.has(id));
    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (allSelected) ids.forEach((id) => next.delete(id));
      else ids.forEach((id) => next.add(id));
      return next;
    });
  };

  const selectedCourses = Array.from(selectedIds)
    .map((id) => allCoursesMap.get(id))
    .filter((c): c is CourseItem => !!c);
  const selectedCourseCodeCount = new Set(selectedCourses.map((course) => course.code)).size;

  const isSyncRunning = busySync || syncProgress?.status === "running";

  return (
    <div className="space-y-4 pb-20">
      {/* Keep audit and export accessible after removing the last course. */}
      {detail && (detail.totalCodes > 0 || !!schedule?.blockPlaceholders?.length || !!emptyPlanSnapshot.data) && (
        <div className="flex flex-col gap-2 md:flex-row md:items-center md:justify-between">
          <div className="flex items-center justify-between gap-2 min-w-0 shrink-0">
            <SegmentedControl
              value={viewMode}
              onChange={(next) => {
                if (next === "rush") prefetchChunk(loadRushListPanel, __APP_BUILD_ID__);
                setViewMode(next);
              }}
              options={[
                { value: "grid", label: "周课表", tip: "直观排课、挑老师、看撞课", icon: Calendar },
                { value: "list", label: "课程列表", tip: "按课程展开，横向看每位老师的评分", icon: List },
                { value: "rush", label: "抢选清单", tip: "拖动排好 1、2、3 顺位备选，抢课时一键复制课号", icon: ListOrdered },
              ]}
            />
            <Button
              variant="primary"
              size="sm"
              className="md:hidden shrink-0"
              onMouseEnter={() => prefetchChunk(loadImportWatchlistDialog, __APP_BUILD_ID__)}
              onFocus={() => prefetchChunk(loadImportWatchlistDialog, __APP_BUILD_ID__)}
              onClick={() => openImportDialog("paste")}
            >
              <Upload className="h-3.5 w-3.5" />
              导入课表
            </Button>
          </div>

          <div className="flex min-w-0 flex-wrap items-center gap-1.5">
            <ActionTooltip tip="粘贴教务课表、课号，或按专业载入" className="hidden md:inline-flex">
              <Button
                variant="primary"
                size="sm"
                className="shrink-0"
                onMouseEnter={() => prefetchChunk(loadImportWatchlistDialog, __APP_BUILD_ID__)}
                onFocus={() => prefetchChunk(loadImportWatchlistDialog, __APP_BUILD_ID__)}
                onClick={() => openImportDialog("paste")}
              >
                <Upload className="h-3.5 w-3.5" />
                导入课表
              </Button>
            </ActionTooltip>

            <ActionTooltip tip="挑通识和体育、一键排课、找搭子共同空档">
              <Button
                variant="outline"
                size="sm"
                className="shrink-0"
                onMouseEnter={() => prefetchChunk(loadScheduleToolsModal, __APP_BUILD_ID__)}
                onFocus={() => prefetchChunk(loadScheduleToolsModal, __APP_BUILD_ID__)}
                onClick={() => {
                  setToolsTab("smart_pick");
                  setToolsCategory("人文学科");
                  setToolsSlotFilter(null);
                  setToolsOpen(true);
                }}
              >
                <Wand2 className="h-3.5 w-3.5 text-accent" />
                选课助手
              </Button>
            </ActionTooltip>

            {overlapGroups.length > 0 && (
              <ActionTooltip tip="挑出同时间多选一的课，一边看周课表一边筛掉不上的">
                <Button
                  variant="outline"
                  size="sm"
                  className={cn(
                    "shrink-0 border-bad/40 bg-bad-soft/50 text-bad hover:border-bad/60 hover:bg-bad-soft",
                    guideOpen && viewMode === "grid" && "ring-2 ring-bad/35"
                  )}
                  disabled={!schedule}
                  onClick={() => {
                    setViewMode("grid");
                    setImportTip(null);
                    setGuideOpen(true);
                    setGuideRequestSeq((n) => n + 1);
                  }}
                >
                  <ListChecks className="h-3.5 w-3.5" />
                  处理撞课（{overlapGroups.length}）
                </Button>
              </ActionTooltip>
            )}

            <TimetableExportButtons
              key={`${activeWatchlistId}-${schedule?.termId ?? ""}`}
              plan={detail.name || "选课方案"}
              schedule={schedule ?? null}
              onlyPicked={onlyPicked}
              weekScope={weekScope}
              canExportExcel={!!detail.totalCodes}
              onOpenExcel={() => {
                setExportInitialTab("excel");
                setExportOpen(true);
              }}
              canExportAiPack={allCourseIds.length > 0}
              onOpenAiPack={() => {
                setExportInitialTab("ai_pack");
                setExportOpen(true);
              }}
            />

            <div ref={moreMenuRef} className="relative shrink-0">
              <ActionTooltip align="right" disabled={moreMenuOpen} tip="海选留档对比、刷新评分">
                <Button
                  variant="ghost"
                  size="icon"
                  aria-label="更多操作"
                  aria-expanded={moreMenuOpen}
                  className="h-7.5 w-7.5 shrink-0 border border-border bg-surface text-secondary hover:text-foreground"
                  onClick={() => setMoreMenuOpen((v) => !v)}
                >
                  <MoreHorizontal className="h-4 w-4" />
                </Button>
              </ActionTooltip>
              {moreMenuOpen && (
                <div
                  role="menu"
                  className="absolute right-0 top-full z-30 mt-1.5 w-56 rounded-xl border border-border bg-surface p-1.5 shadow-lg"
                >
                  <button
                    type="button"
                    role="menuitem"
                    disabled={!schedule}
                    onMouseEnter={() => prefetchChunk(loadTrialAuditModal, __APP_BUILD_ID__)}
                    onClick={() => {
                      setMoreMenuOpen(false);
                      setTrialAuditOpen(true);
                    }}
                    className="flex w-full items-start gap-2.5 rounded-lg px-2.5 py-2 text-left text-xs transition-colors hover:bg-surface-subtle disabled:opacity-50 cursor-pointer"
                  >
                    <BookmarkCheck className="mt-0.5 h-3.5 w-3.5 shrink-0 text-accent" />
                    <div className="min-w-0">
                      <div className="font-medium text-foreground">海选 · 对比</div>
                      <div className="text-[11px] text-muted">留档快照、核对中签或对比方案</div>
                    </div>
                  </button>
                  {hasJcourseKey && (
                    <button
                      type="button"
                      role="menuitem"
                      disabled={recovering || isSyncRunning}
                      onClick={() => {
                        setMoreMenuOpen(false);
                        void runSyncCodes(null, false);
                      }}
                      className="flex w-full items-start gap-2.5 rounded-lg px-2.5 py-2 text-left text-xs transition-colors hover:bg-surface-subtle disabled:opacity-50 cursor-pointer"
                    >
                      <RefreshCw
                        className={cn(
                          "mt-0.5 h-3.5 w-3.5 shrink-0 text-secondary",
                          (isSyncRunning || recovering) && "animate-spin text-accent"
                        )}
                      />
                      <div className="min-w-0">
                        <div className="font-medium text-foreground">
                          {recovering || isSyncRunning ? "正在同步最新评分…" : "重新拉取最新评分"}
                        </div>
                        <div className="text-[11px] text-muted">更新当前方案所有课程的社区评分</div>
                      </div>
                    </button>
                  )}
                </div>
              )}
            </div>
          </div>
        </div>
      )}

      {showKeyGuide && !hasJcourseKey && <CommunityKeyGuide onOpenSettings={onOpenSettings} />}

      {/* Sync Progress */}
      {syncProgress && syncProgress.status === "running" && (
        <Card className="border-accent/25 px-4 py-3">
          <div className="flex items-center justify-between gap-3 text-xs">
            <div className="flex items-center gap-2 font-medium text-foreground">
              <Loader2 className="h-3.5 w-3.5 animate-spin text-accent" />
              <span>
                {syncProgress.phase === "codes" ? "实时同步评分中" : "正在加载课程评价"}：
                <span className="font-mono text-accent">{syncProgress.label}</span>
              </span>
              <span className="font-mono text-muted">
                {syncProgress.current} / {syncProgress.total}
                {syncProgress.total > 0
                  ? `（${Math.round((syncProgress.current / syncProgress.total) * 100)}%）`
                  : ""}
              </span>
            </div>
            <Button variant="danger" size="sm" onClick={() => api.cancelSync(syncProgress.jobId)}>
              <XCircle className="h-3.5 w-3.5" />
              停止
            </Button>
          </div>
          <div className="mt-2 h-1.5 w-full overflow-hidden rounded-full bg-surface-subtle">
            <div
              className="h-full rounded-full bg-accent transition-[width] duration-200"
              style={{
                width: `${syncProgress.total > 0 ? Math.round((syncProgress.current / syncProgress.total) * 100) : 0}%`,
              }}
            />
          </div>
        </Card>
      )}

      {detailQuery.isError && (
        <Card className="p-4 text-sm text-secondary">
          {extractErrorMessage(detailQuery.error)}
          <Button variant="ghost" size="sm" onClick={() => detailQuery.refetch()}>重新读取方案</Button>
        </Card>
      )}

      {/* Status banner */}
      {catalogQuery.isError && !schedule?.catalogSynced && (
        <div className="rounded-xl border border-warn/30 bg-warn-soft px-3.5 py-2.5 text-xs text-warn">
          暂时无法载入本学期开课目录。{extractErrorMessage(catalogQuery.error)}
          <Button variant="ghost" size="sm" onClick={() => catalogQuery.refetch()}>重新载入</Button>
        </div>
      )}
      {banner && (
        <div
          className={cn(
            "flex items-center justify-between rounded-xl border px-3.5 py-2.5 text-xs",
            banner.tone === "ok" && "border-ok/30 bg-ok-soft text-ok",
            banner.tone === "warn" && "border-warn/30 bg-warn-soft text-warn",
            banner.tone === "bad" && "border-bad/30 bg-bad-soft text-bad"
          )}
        >
          <span>{banner.text}</span>
          <button
            type="button"
            onClick={() => setBanner(null)}
            className="ml-3 opacity-70 hover:opacity-100 cursor-pointer"
          >
            ✕
          </button>
        </div>
      )}

      {/* Post-import non-blocking 1-line tip bar (suppressed when banner is visible so at most 1 strip shows) */}
      {!banner && importTip && detail && detail.totalCodes > 0 && viewMode === "grid" && (
        <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-accent/25 bg-accent-soft/45 px-3.5 py-2 text-xs text-foreground">
          <span>
            已载入 <strong>{importTip.count}</strong> 门课
            {importTip.groupName ? `（${importTip.groupName}）` : ""}
            {importTip.overlapCount > 0
              ? `，含 ${importTip.overlapCount} 组时间重叠课；点课卡挑老师、点空白格找通识，选完去「抢选清单」排顺位。`
              : " — 点课卡挑老师、点空白格找通识，排好后去「抢选清单」排顺位。"}
          </span>
          <div className="flex items-center gap-1.5 shrink-0">
            {importTip.overlapCount > 0 ? (
              <Button
                size="sm"
                variant="primary"
                onClick={() => {
                  setImportTip(null);
                  setGuideOpen(true);
                }}
              >
                挑出要上的课
              </Button>
            ) : (
              <Button
                size="sm"
                variant="outline"
                onClick={() => openImportDialog("paste")}
              >
                <Plus className="h-3.5 w-3.5" />
                补课
              </Button>
            )}
            <button
              type="button"
              aria-label="关闭提示"
              onClick={() => setImportTip(null)}
              className="rounded-md p-1 text-muted hover:bg-surface hover:text-foreground cursor-pointer"
            >
              <X className="h-3.5 w-3.5" />
            </button>
          </div>
        </div>
      )}

      {/* Welcome Empty State — one obvious primary action + clean secondary entries */}
      {detail && detail.totalCodes === 0 && !schedule?.blockPlaceholders?.length && (
        <Card className="mx-auto mt-10 max-w-xl p-7 sm:p-9 view-enter">
          <div className="text-center">
            <div className="mx-auto flex h-12 w-12 items-center justify-center rounded-2xl bg-accent-soft text-accent">
              <GraduationCap className="h-6 w-6" />
            </div>
            <h2 className="mt-4 text-base font-semibold text-foreground">
              先导入这学期的课表
            </h2>
            <p className="mt-1.5 text-xs leading-relaxed text-muted">
              可直接粘贴教务课表，也可按专业载入。
            </p>
          </div>

          <div className="mt-6 space-y-3">
            <button
              type="button"
              onClick={() => openImportDialog("paste", true)}
              className="group flex w-full items-center justify-between gap-4 rounded-xl bg-accent px-5 py-4 text-left text-white shadow-sm transition-[filter,transform] duration-150 hover:-translate-y-0.5 hover:brightness-105 cursor-pointer"
            >
              <div className="flex items-center gap-3 min-w-0">
                <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg bg-white/15">
                  <GraduationCap className="h-5 w-5" />
                </div>
                <div className="min-w-0">
                  <div className="text-sm font-semibold">粘贴教务课表（推荐）</div>
                  <div className="mt-0.5 text-xs text-white/80">
                    从推荐课表或个人课表同步班次
                  </div>
                </div>
              </div>
              <ChevronRight className="h-4 w-4 shrink-0 text-white/80 transition-transform duration-150 group-hover:translate-x-0.5" />
            </button>

            <div className={cn("grid grid-cols-1 gap-2.5", desktop ? "sm:grid-cols-3" : "sm:grid-cols-2")}>
              {desktop && (
                <button
                  type="button"
                  onClick={() => openImportDialog("jw")}
                  className="flex flex-col items-start gap-1 rounded-xl border border-border bg-surface-subtle/45 p-3.5 text-left transition-[background-color,border-color] duration-150 hover:border-accent/40 hover:bg-surface-subtle cursor-pointer"
                >
                  <div className="flex items-center gap-1.5 text-xs font-semibold text-foreground">
                    <Upload className="h-3.5 w-3.5 text-accent" />
                    从教务系统读取
                  </div>
                  <p className="text-[11px] leading-relaxed text-muted">
                    内置窗口一键读取已选课表
                  </p>
                </button>
              )}

              <button
                type="button"
                onClick={() => openImportDialog("catalog")}
                className="flex flex-col items-start gap-1 rounded-xl border border-border bg-surface-subtle/45 p-3.5 text-left transition-[background-color,border-color] duration-150 hover:border-accent/40 hover:bg-surface-subtle cursor-pointer"
              >
                <div className="flex items-center gap-1.5 text-xs font-semibold text-foreground">
                  <List className="h-3.5 w-3.5 text-accent" />
                  按专业载入
                </div>
                <p className="text-[11px] leading-relaxed text-muted">
                  选学院与专业，载入本学期课程
                </p>
              </button>

              <button
                type="button"
                onClick={onGoSearch}
                className="flex flex-col items-start gap-1 rounded-xl border border-border bg-surface-subtle/45 p-3.5 text-left transition-[background-color,border-color] duration-150 hover:border-accent/40 hover:bg-surface-subtle cursor-pointer"
              >
                <div className="flex items-center gap-1.5 text-xs font-semibold text-foreground">
                  <Search className="h-3.5 w-3.5 text-accent" />
                  浏览全校开课
                </div>
                <p className="text-[11px] leading-relaxed text-muted">
                  按课名、院系或老师搜课加入
                </p>
              </button>
            </div>
          </div>
        </Card>
      )}

      {/* VIEW 1: Weekly Timetable Grid */}
      {detail && (detail.totalCodes > 0 ? viewMode === "grid" : !!schedule?.blockPlaceholders?.length) && (
        <div key="view-grid" className="view-enter">
          {schedule ? (
            <LazyRegion fallback={<p role="status" className="text-sm text-muted">正在打开周课表…</p>}>
              <WeeklyTimetable
                onInspectorOpenChange={onInspectorOpenChange}
                key={detail.id}
                schedule={schedule}
                hasJcourseKey={hasJcourseKey}
                loadingRatingCode={loadingRatingCode}
                onlyPicked={onlyPicked}
                onToggleOnlyPicked={() => setOnlyPicked((v) => !v)}
                weekScope={weekScope}
                onChangeWeekScope={setWeekScope}
                guideOpen={guideOpen}
                guideRequestSeq={guideRequestSeq}
                overlapGroups={overlapGroups}
                onCloseGuide={() => setGuideOpen(false)}
                onRestoreCodes={handleRestoreCodes}
                onAddCourse={() => openImportDialog("paste")}
                onPickClass={handlePickClass}
                onToggleStar={handleToggleStar}
                onOpenCourse={onOpenCourse}
                onOpenTeacher={onOpenTeacher}
                onRequestRating={onRequestCourseRating}
                onRemoveBlock={async id => {
                  const targetBlock = schedule.blockPlaceholders?.find((b) => b.id === id);
                  try {
                    await api.removeJwBlock(detail.id, schedule.termId, id);
                    await refreshAll();
                    if (targetBlock) {
                      showUndo({
                        id: Date.now(),
                        label: `已隐藏「${targetBlock.title}」占位`,
                        watchlistId: detail.id,
                        termId: schedule.termId,
                        kind: "block",
                        block: targetBlock,
                      });
                    }
                  } catch (e) {
                    setBanner({ tone: "bad", text: extractErrorMessage(e) });
                  }
                }}
                onBrowseSlot={(day, period, block) => {
                  setToolsTab("smart_pick");
                  setToolsCategory(block?.codePrefix ? "__PE__" : "");
                  setToolsSlotFilter({ day, period, endPeriod: block?.endPeriod, weekMask: block?.weekMask, initialQuery: block?.codePrefix });
                  setToolsOpen(true);
                }}
                onCompareCourses={onCompareCourses}
                onRemoveCode={(code) => handleRemoveCode(code)}
                onRemoveCodes={handleRemoveCodes}
              />
            </LazyRegion>
          ) : (
            <Card className="flex h-56 items-center justify-center gap-2 text-xs text-muted">
              <Loader2 className="h-4 w-4 animate-spin text-accent" />
              {term && catalogQuery.isPending ? "正在恢复本学期开课目录…" : "正在生成周课表视图…"}
            </Card>
          )}
        </div>
      )}

      {/* VIEW 2: Grouped Course & Teacher List */}
      {detail && detail.totalCodes > 0 && viewMode === "list" && (
        <div key="view-list" className="space-y-3 view-enter">
          <div className="flex flex-wrap items-center justify-between gap-2.5">
            <div className="relative flex-1 min-w-[200px] max-w-sm">
              <Search className="pointer-events-none absolute left-3 top-2.5 h-3.5 w-3.5 text-muted" />
              <Input
                value={filterText}
                onChange={(e) => setFilterText(e.target.value)}
                placeholder="筛选课号、课程名、教师…"
                className="pl-8.5"
              />
            </div>

            <div className="flex flex-wrap items-center gap-2 text-xs">
              <Select
                value={sortBy}
                onChange={(e) => setSortBy(e.target.value as typeof sortBy)}
                className="h-8 text-xs"
              >
                <option value="default">按添加顺序</option>
                <option value="score">按最高分排序</option>
                <option value="reviews">按评价数排序</option>
                <option value="code">按课号排序</option>
              </Select>

              <button
                type="button"
                onClick={() => setOnlyStarred((v) => !v)}
                className={cn(
                  "inline-flex h-8 items-center gap-1 rounded-lg border px-2.5 cursor-pointer transition-colors",
                  onlyStarred
                    ? "border-warn/50 bg-warn-soft text-warn font-medium"
                    : "border-border bg-surface text-secondary hover:text-foreground"
                )}
              >
                <Star className={cn("h-3.5 w-3.5", onlyStarred && "fill-warn")} />
                仅看星标
              </button>

              <button
                type="button"
                onClick={() => setOnlyRecent((v) => !v)}
                className={cn(
                  "inline-flex h-8 items-center rounded-lg border px-2.5 cursor-pointer transition-colors",
                  onlyRecent
                    ? "border-accent bg-accent-soft text-accent font-medium"
                    : "border-border bg-surface text-secondary hover:text-foreground"
                )}
              >
                仅看近期开课
              </button>

              <button
                type="button"
                onClick={() => setOnlyMultiTeacher((v) => !v)}
                className={cn(
                  "inline-flex h-8 items-center rounded-lg border px-2.5 cursor-pointer transition-colors",
                  onlyMultiTeacher
                    ? "border-accent bg-accent-soft text-accent font-medium"
                    : "border-border bg-surface text-secondary hover:text-foreground"
                )}
              >
                多老师课程
              </button>

              <Button
                variant="ghost"
                size="sm"
                onClick={() => {
                  const allExpanded = filteredGroups.every((g) => expandedCodes[g.code]);
                  const next: Record<string, boolean> = {};
                  if (!allExpanded) filteredGroups.forEach((g) => (next[g.code] = true));
                  setExpandedCodes(next);
                }}
              >
                {filteredGroups.every((g) => expandedCodes[g.code]) ? "全部折叠" : "全部展开"}
              </Button>
            </div>
          </div>

          {filteredGroups.length === 0 ? (
            <Card className="p-10 text-center text-xs text-muted">
              当前筛选条件下没有匹配的课程或老师
            </Card>
          ) : (
            <div className="space-y-2">
              {filteredGroups.map((group) => {
                const expanded = !!expandedCodes[group.code];
                const sortedTeachers = [...group.courses].sort((a, b) => {
                  if (a.starred !== b.starred) return a.starred ? -1 : 1;
                  if (b.rating.score !== a.rating.score) return b.rating.score - a.rating.score;
                  return b.rating.count - a.rating.count;
                });
                const allChecked =
                  sortedTeachers.length > 0 && sortedTeachers.every((c) => selectedIds.has(c.id));
                const entry = scheduleEntries.get(group.code);
                const courseName = group.courseName && group.courseName !== group.code
                  ? group.courseName : entry?.courseName;
                const unrecognized = entry && isUnrecognizedCourse(entry) &&
                  (schedule?.catalogSynced || !detail.termId);

                return (
                  <Card key={group.code} className="overflow-hidden">
                    <div
                      className={cn(
                        "flex flex-wrap items-center justify-between gap-3 px-4 py-3 transition-colors cursor-pointer",
                        expanded
                          ? "bg-surface-subtle/50 border-b border-border"
                          : "hover:bg-surface-subtle/35"
                      )}
                      onClick={() => toggleGroupExpand(group.code)}
                    >
                      <div className="flex min-w-0 items-center gap-2.5">
                        <span className="text-muted">
                          {expanded ? (
                            <ChevronDown className="h-4 w-4" />
                          ) : (
                            <ChevronRight className="h-4 w-4" />
                          )}
                        </span>
                        <span className="font-mono text-[13px] font-semibold text-accent">
                          {group.code}
                        </span>
                        {unrecognized ? (
                          <Badge tone="neutral">未识别课号</Badge>
                        ) : (
                          <span className="truncate text-[13.5px] font-semibold text-foreground">
                            {courseName && courseName !== group.code ? courseName : group.synced ? "未查到社区记录" : "待同步评分"}
                          </span>
                        )}
                        {group.credit !== null && group.credit > 0 && (
                          <Badge tone="neutral">{group.credit} 学分</Badge>
                        )}
                      </div>

                      <div
                        className="flex items-center gap-2"
                        onClick={(e) => e.stopPropagation()}
                      >
                        {group.courses.length > 0 ? (
                          <>
                            <Badge tone="neutral">{group.courses.length} 位老师</Badge>
                            <div className="flex items-center gap-1 text-xs text-muted">
                              <span>最高</span>
                              <RatingBadge
                                score={group.bestScore}
                                count={group.totalReviews}
                                size="sm"
                              />
                            </div>
                            <span className="hidden font-mono text-xs text-muted sm:inline">
                              均分 {formatScore(group.avgScore, group.totalReviews)} ·{" "}
                              {group.totalReviews} 评
                            </span>
                            {group.courses.length >= 2 && (
                              <Button
                                variant="outline"
                                size="sm"
                                onClick={() => onCompareCourses(sortedTeachers.slice(0, 8))}
                              >
                                <GitCompare className="h-3.5 w-3.5 text-accent" />
                                对比
                              </Button>
                            )}
                          </>
                        ) : (
                          <Button
                            variant="outline"
                            size="sm"
                            disabled={isSyncRunning}
                            onClick={() => runSyncCodes([group.code], true)}
                          >
                            <RefreshCw className="h-3 w-3" />
                            获取评分
                          </Button>
                        )}
                        <Button
                          variant="ghost"
                          size="icon"
                          title="移出课表"
                          className="text-muted hover:text-bad"
                          onClick={() =>
                            handleRemoveCode(
                              group.code,
                              group.courses.map((c) => c.id)
                            )
                          }
                        >
                          <Trash2 className="h-3.5 w-3.5" />
                        </Button>
                      </div>
                    </div>

                    {expanded && (
                      <div className="overflow-x-auto overflow-y-hidden">
                        {sortedTeachers.length === 0 ? (
                          <div className="px-6 py-4 text-xs text-muted">
                            点击「同步评分」查看老师评分。
                          </div>
                        ) : (
                          <>
                            <div className="space-y-2.5 p-3 lg:hidden">
                              <label className="flex min-h-8 items-center gap-2 px-1 text-xs text-secondary">
                                <input
                                  type="checkbox"
                                  checked={allChecked}
                                  onChange={() => toggleGroupSelectAll(group)}
                                  className="accent-accent"
                                />
                                全选本课教师记录
                              </label>
                              {sortedTeachers.map((course) => (
                                <div
                                  key={course.id}
                                  className={cn(
                                    "space-y-2 rounded-xl border border-border bg-surface px-3 py-2.5 text-xs",
                                    selectedIds.has(course.id) && "border-accent/40 bg-accent-soft/25"
                                  )}
                                >
                                  <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-2">
                                    <label className="flex min-w-0 flex-1 items-center gap-2 text-foreground">
                                      <input
                                        type="checkbox"
                                        checked={selectedIds.has(course.id)}
                                        onChange={() => toggleCourseSelect(course.id)}
                                        className="shrink-0 accent-accent"
                                      />
                                      <span className="min-w-0 font-medium wrap-anywhere">
                                        {course.mainTeacher?.name || "未知教师"}
                                        {course.mainTeacher?.title && (
                                          <span className="ml-1 font-normal text-muted">{course.mainTeacher.title}</span>
                                        )}
                                      </span>
                                    </label>
                                    <RatingBadge score={course.rating.score} count={course.rating.count} size="sm" />
                                  </div>
                                  <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-muted">
                                    {course.rating.count > 0 && (
                                      <span>均分 {course.rating.avg.toFixed(2)} · {course.rating.count} 条评价</span>
                                    )}
                                    {course.lastSemester && <span>{course.lastSemester}</span>}
                                    {course.hasAiSummary && <Badge tone="accent">AI</Badge>}
                                  </div>
                                  <div className="flex flex-wrap items-center justify-between gap-2">
                                    <MiniDistributionBar rating={course.rating} />
                                    <div className="ml-auto flex items-center gap-1">
                                      <Button
                                        variant="ghost"
                                        size="icon"
                                        aria-label={course.starred ? "取消星标" : "标星收藏"}
                                        onClick={() => handleToggleStar(course.id)}
                                      >
                                        <Star className={cn("h-4 w-4", course.starred && "fill-warn text-warn")} />
                                      </Button>
                                      <Button variant="outline" size="sm" onClick={() => onOpenCourse(course.id)}>
                                        评价与总结
                                      </Button>
                                    </div>
                                  </div>
                                </div>
                              ))}
                            </div>
                            <table className="hidden w-full border-collapse text-xs lg:table">
                              <thead>
                                <tr className="border-b border-border bg-surface-subtle/25 text-left text-muted">
                                  <th className="w-9 px-4 py-2">
                                    <input
                                      type="checkbox"
                                      checked={allChecked}
                                      onChange={() => toggleGroupSelectAll(group)}
                                      className="accent-accent cursor-pointer"
                                    />
                                  </th>
                                  <th className="px-3 py-2 font-medium">授课教师</th>
                                  <th className="px-3 py-2 font-medium">综合分</th>
                                  <th className="px-3 py-2 font-medium">均分 / 评价数</th>
                                  <th className="px-3 py-2 font-medium">星级分布</th>
                                  <th className="px-3 py-2 font-medium">最近开课</th>
                                  <th className="px-4 py-2 text-right font-medium">操作</th>
                                </tr>
                              </thead>
                              <tbody>
                                {sortedTeachers.map((course) => {
                                  const checked = selectedIds.has(course.id);
                                  return (
                                    <tr
                                      key={course.id}
                                      className={cn(
                                        "border-b border-border/60 last:border-b-0 transition-colors hover:bg-surface-subtle/35",
                                        checked && "bg-accent-soft/25"
                                      )}
                                    >
                                      <td className="px-4 py-2.5">
                                        <input
                                          type="checkbox"
                                          checked={checked}
                                          onChange={() => toggleCourseSelect(course.id)}
                                          className="accent-accent cursor-pointer"
                                        />
                                      </td>
                                      <td className="px-3 py-2.5">
                                        <div className="flex items-center gap-1.5">
                                          <button
                                            type="button"
                                            onClick={() => handleToggleStar(course.id)}
                                            className="text-muted hover:text-warn cursor-pointer"
                                            title={course.starred ? "取消星标" : "标星收藏"}
                                          >
                                            <Star
                                              className={cn(
                                                "h-3.5 w-3.5",
                                                course.starred && "fill-warn text-warn"
                                              )}
                                            />
                                          </button>
                                          <button
                                            type="button"
                                            onClick={() => onOpenCourse(course.id)}
                                            className="text-left font-medium text-foreground hover:text-accent cursor-pointer"
                                          >
                                            {course.mainTeacher?.name || "未知教师"}
                                          </button>
                                          {course.mainTeacher?.title && (
                                            <span className="text-[11px] text-muted">
                                              {course.mainTeacher.title}
                                            </span>
                                          )}
                                          {course.hasAiSummary && <Badge tone="accent">AI</Badge>}
                                        </div>
                                      </td>
                                      <td className="px-3 py-2.5">
                                        <RatingBadge
                                          score={course.rating.score}
                                          count={course.rating.count}
                                          size="sm"
                                        />
                                      </td>
                                      <td className="px-3 py-2.5 font-mono text-secondary tabular-nums">
                                        {course.rating.count > 0
                                          ? `${course.rating.avg.toFixed(2)} · ${course.rating.count} 条`
                                          : "暂无"}
                                      </td>
                                      <td className="px-3 py-2.5">
                                        <MiniDistributionBar rating={course.rating} />
                                      </td>
                                      <td className="px-3 py-2.5 text-muted">
                                        {course.lastSemester || "—"}
                                      </td>
                                      <td className="px-4 py-2.5 text-right">
                                        <Button
                                          variant="ghost"
                                          size="sm"
                                          onClick={() => onOpenCourse(course.id)}
                                        >
                                          评价与总结 →
                                        </Button>
                                      </td>
                                    </tr>
                                  );
                                })}
                              </tbody>
                            </table>
                          </>
                        )}
                      </div>
                    )}
                  </Card>
                );
              })}
            </div>
          )}
        </div>
      )}

      {/* VIEW 3: Rush List Battle HUD */}
      {detail && detail.totalCodes > 0 && viewMode === "rush" && (
        <div key="view-rush" className="view-enter">
          {schedule ? (
            <LazyRegion fallback={<p role="status" className="text-sm text-muted">正在打开抢选清单…</p>}>
              <RushListPanel
                key={JSON.stringify([schedule.watchlistId, schedule.termId])}
                schedule={schedule}
                hasJcourseKey={hasJcourseKey}
                loadingRatingCode={loadingRatingCode}
                onOpenCourse={onOpenCourse}
                onOpenTeacher={onOpenTeacher}
                onRequestRating={onRequestCourseRating}
              />
            </LazyRegion>
          ) : (
            <Card className="flex h-56 items-center justify-center gap-2 text-xs text-muted">
              <Loader2 className="h-4 w-4 animate-spin text-accent" />
              正在加载抢选清单…
            </Card>
          )}
        </div>
      )}

      {/* Floating selection bar */}
      {selectedCourses.length > 0 && (
        <div className="view-enter fixed bottom-20 lg:bottom-5 left-1/2 z-35 flex max-w-[calc(100vw-1.5rem)] -translate-x-1/2 flex-wrap items-center justify-center gap-1.5 md:gap-2 rounded-2xl border border-border bg-surface px-3 md:px-4 py-2 shadow-[0_12px_36px_rgba(0,0,0,0.2)]">
          <span className="text-xs font-medium text-foreground whitespace-nowrap">
            已选 {selectedCourseCodeCount} 门课 · {selectedCourses.length} 条记录
          </span>
          <div className="h-4 w-px bg-border" />
          {selectedCourses.length >= 2 && (
            <Button
              variant="primary"
              size="sm"
              onClick={() => onCompareCourses(selectedCourses.slice(0, 8))}
            >
              <GitCompare className="h-3.5 w-3.5" />
              横向对比
            </Button>
          )}
          <Button
            variant="outline"
            size="sm"
            onClick={() => {
              setExportInitialTab("ai_pack");
              setExportOpen(true);
            }}
          >
            <Bot className="h-3.5 w-3.5 text-accent" />
            生成 AI 对比包
          </Button>
          <Button
            variant="outline"
            size="sm"
            disabled={isSyncRunning}
            onClick={() => runFetchReviews(selectedCourses.map((c) => c.id))}
          >
            <RefreshCw className="h-3.5 w-3.5" />
            更新评价
          </Button>
          <Button variant="ghost" size="sm" onClick={() => setSelectedIds(new Set())}>
            取消
          </Button>
        </div>
      )}

      {/* Dialogs */}
      {activeWatchlistId && detail && (
        <>
          {importOpen && (
            <LazyOverlay
              onClose={() => {
                setImportOpen(false);
                setIsOnboardingImport(false);
              }}
            >
              <ImportWatchlistDialog
                open
                onClose={() => {
                  setImportOpen(false);
                  setIsOnboardingImport(false);
                }}
                watchlistId={activeWatchlistId}
                watchlistName={detail.name}
                initialTermId={detail.termId ?? undefined}
                initialTab={importInitialTab}
                isOnboarding={isOnboardingImport}
                hasJcourseKey={hasJcourseKey}
                onImported={async (addedCodes, autoSync, source, importedWatchlistId = activeWatchlistId, calibrated) => {
                  setViewMode("grid");
                  setOnlyPicked(false);
                  setImportTip(null);
                  // Only suppress automatic rating recovery when the user explicitly opted out.
                  if (!autoSync) {
                    queryClient.setQueryData([...ratingRecoveryKey, importedWatchlistId], true);
                  } else {
                    queryClient.removeQueries({
                      queryKey: [...ratingRecoveryKey, importedWatchlistId],
                      exact: true,
                    });
                  }
                  await refreshAll();
                  const notice = source === "paste" || source === "jw"
                    ? jwImportNotice(importedWatchlistId !== activeWatchlistId, addedCodes.length, calibrated)
                    : undefined;
                  if (notice) {
                    if (typeof calibrated === "number" && calibrated > 0) setWeekScope("all");
                    if (importedWatchlistId !== activeWatchlistId) {
                      pendingBannerRef.current = { id: importedWatchlistId, banner: notice };
                    } else {
                      setBanner(notice);
                    }
                  }
                  const shouldSync = hasJcourseKey && autoSync && addedCodes.length > 0;
                  if (importedWatchlistId !== activeWatchlistId) {
                    if (shouldSync) pendingImportSync.current = { id: importedWatchlistId, codes: addedCodes, notice };
                    onSelectPlan(importedWatchlistId);
                  } else if (shouldSync) {
                    void runSyncCodes(addedCodes, false, notice);
                  }
                  if (source === "catalog" && addedCodes.length > 0) {
                    setPendingAutoReviewTarget(importedWatchlistId);
                  }
                }}
              />
            </LazyOverlay>
          )}
          {trialAuditOpen && (
            <LazyOverlay onClose={() => setTrialAuditOpen(false)}>
              <TrialAuditModal
                open
                schedule={schedule ?? null}
                plans={plans}
                onClose={() => setTrialAuditOpen(false)}
                onOpenPlan={(id) => {
                  setTrialAuditOpen(false);
                  onSelectPlan(id);
                }}
                onApplied={async (switchToRush) => {
                  await refreshAll();
                  if (switchToRush) {
                    setTrialAuditOpen(false);
                    setViewMode("rush");
                  }
                }}
              />
            </LazyOverlay>
          )}
          {exportOpen && (
            <LazyOverlay onClose={() => setExportOpen(false)}>
              <ExportDialog
                open
                onClose={() => setExportOpen(false)}
                watchlistId={activeWatchlistId}
                watchlistName={detail.name}
                selectedCourseIds={selectedCourses.map((c) => c.id)}
                allCourseIds={allCourseIds}
                selectedCourseCodeCount={selectedCourseCodeCount}
                allCourseCodeCount={detail.totalCodes}
                initialTab={exportInitialTab}
              />
            </LazyOverlay>
          )}
          {toolsOpen && (
            <LazyOverlay onClose={() => setToolsOpen(false)}>
              <ScheduleToolsModal
                open
                hasJcourseKey={hasJcourseKey}
                initialTab={toolsTab}
                initialCategory={toolsCategory}
                initialSlotFilter={toolsSlotFilter}
                initialBuddyToken={initialBuddyToken}
                onClose={() => setToolsOpen(false)}
                watchlistId={activeWatchlistId}
                watchlistName={detail.name}
                schedule={schedule}
                onApplied={refreshAll}
                onOpenTeacher={onOpenTeacher}
              />
            </LazyOverlay>
          )}
          {undoToast && (
            <div
              role="status"
              aria-live="polite"
              className="fixed bottom-[calc(4.5rem+env(safe-area-inset-bottom))] left-1/2 z-50 flex max-w-[calc(100vw-1.5rem)] -translate-x-1/2 items-center gap-2.5 rounded-xl border border-border bg-foreground px-3.5 py-2 text-xs text-background shadow-xl lg:bottom-5"
            >
              <span className="min-w-0 truncate">{undoToast.label}</span>
              <button
                type="button"
                disabled={undoBusy}
                onClick={() => void handleUndoToast()}
                className="inline-flex shrink-0 items-center gap-1 whitespace-nowrap rounded-md bg-background/15 px-2.5 py-1 font-semibold text-background hover:bg-background/25 disabled:opacity-50 cursor-pointer"
              >
                <RotateCcw className="h-3 w-3 shrink-0" />
                撤销
              </button>
              <button
                type="button"
                aria-label="关闭撤销提示"
                onClick={dismissUndo}
                className="shrink-0 opacity-70 hover:opacity-100 cursor-pointer"
              >
                <X className="h-3.5 w-3.5" />
              </button>
            </div>
          )}
        </>
      )}
    </div>
  );
}
