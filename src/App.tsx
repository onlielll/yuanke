import React from "react";
import { LazyOverlay, LazyRegion } from "@/components/LazyOverlay";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import {
  AlertTriangle,
  ArrowRightLeft,
  BookMarked,
  Check,
  FolderKanban,
  GripVertical,
  Loader2,
  Moon,
  PanelLeftClose,
  PanelLeftOpen,
  Pencil,
  Plus,
  Search,
  Settings,
  Star,
  Sun,
  Trash2,
  X,
} from "lucide-react";
import { api, isTauriRuntime, onSyncProgress, openExternalSafe } from "@/lib/tauri";
import { buildDisambiguatedPlanLabels, shouldAutoCollapseSidebar } from "@/lib/timetable";
import { computeReviewOverlapGroups } from "@/lib/planReview";
import { cn } from "@/lib/utils";
import { onWebConnectionChange, hasWebJcourseKey } from "@/lib/webApi";
import { refreshCommunityQueries, useWatchlistSchedule } from "@/lib/watchlistQueries";
import type { CourseItem, SyncProgressEvent } from "@/types/ipc";
import { WatchlistPage } from "@/pages/WatchlistPage";
import { CommunityKeyModal } from "@/components/CommunityKeyGuide";
import type { TeacherLookupTarget } from "@/components/TeacherProfileModal";
import { Input, YuanKeLogo } from "@/components/ui/primitives";
import { checkWebVersion, onWebUpdateAvailable, prefetchChunk, startWebVersionMonitor } from "@/lib/webVersionCheck";
import type { DesktopUpdater } from "@/lib/updater";

const loadSearchPage = () => import("@/pages/SearchPage").then(m => ({ default: m.SearchPage }));
const loadStarredPage = () => import("@/pages/StarredPage").then(m => ({ default: m.StarredPage }));
const loadSettingsPage = () => import("@/pages/SettingsPage").then(m => ({ default: m.SettingsPage }));
const loadSyncTransferModal = () => import("@/components/SyncTransferModal").then(m => ({ default: m.SyncTransferModal }));

const DesktopUpdates = React.lazy(() => import("@/components/DesktopUpdates"));
const SearchPage = React.lazy(loadSearchPage);
const StarredPage = React.lazy(loadStarredPage);
const SettingsPage = React.lazy(loadSettingsPage);
const CourseDetailDrawer = React.lazy(() =>
  import("@/components/CourseDetailDrawer").then(m => ({ default: m.CourseDetailDrawer }))
);
const CompareModal = React.lazy(() =>
  import("@/components/CompareModal").then(m => ({ default: m.CompareModal }))
);
const TeacherProfileModal = React.lazy(() =>
  import("@/components/TeacherProfileModal").then(m => ({ default: m.TeacherProfileModal }))
);
const SyncTransferModal = React.lazy(loadSyncTransferModal);

type PendingCommunityAction =
  | { kind: "none" }
  | { kind: "course"; courseId: number }
  | { kind: "teacher"; target: TeacherLookupTarget }
  | { kind: "code"; watchlistId: string; termId: string | null; code: string; teacherName: string; jxbId: string }
  | { kind: "sync"; watchlistId: string; codes: string[] | null; forceRefresh: boolean };

const prefetchTab = (id: NavTab) => {
  if (id === "search") prefetchChunk(loadSearchPage, __APP_BUILD_ID__);
  else if (id === "starred") prefetchChunk(loadStarredPage, __APP_BUILD_ID__);
  else if (id === "settings") prefetchChunk(loadSettingsPage, __APP_BUILD_ID__);
};

type NavTab = "watchlist" | "search" | "starred" | "settings";
const ACTIVE_WATCHLIST_KEY = "yuanke_active_watchlist_v1";

function subscribeViewport(notify: () => void) {
  window.addEventListener("resize", notify);
  return () => window.removeEventListener("resize", notify);
}

export default function App() {
  const queryClient = useQueryClient();
  const [tab, setTab] = React.useState<NavTab>("watchlist");
  const [keyReturn, setKeyReturn] = React.useState<{ tab: NavTab; course: number | null; teacher: TeacherLookupTarget | null } | null>(null);
  const [searchMode, setSearchMode] = React.useState<"catalog" | "course" | "teacher">("catalog");
  function navigate(next: NavTab) {
    setKeyReturn(null);
    if (next !== tab && typeof window !== "undefined") window.scrollTo(0, 0);
    setTab(next);
  }
  function openKeySettings() {
    if (tab === "settings") {
      document.getElementById("jcourse-key")?.focus();
      return;
    }
    setKeyReturn({ tab, course: detailCourseId, teacher: teacherTarget });
    setTeacherTarget(null);
    setDetailCourseId(null);
    setDetailCourseHistory([]);
    setTab("settings");
  }
  function returnFromSettings() {
    if (!keyReturn) return;
    setDetailCourseId(keyReturn.course);
    setTeacherTarget(keyReturn.teacher);
    navigate(keyReturn.tab);
  }
  const [dark, setDark] = React.useState(() => {
    if (typeof window === "undefined") return false;
    return window.matchMedia("(prefers-color-scheme: dark)").matches;
  });
  const [sidebarCollapsed, setSidebarCollapsed] = React.useState(false);
  const autoCollapsedSidebarRef = React.useRef(false);
  const [inspectorOpen, setInspectorOpen] = React.useState(false);
  const shouldYield = React.useSyncExternalStore(
    subscribeViewport,
    () => tab === "watchlist" && shouldAutoCollapseSidebar(window.innerWidth, inspectorOpen),
  );
  const previousYieldRef = React.useRef(false);

  React.useLayoutEffect(() => {
    // Manual toggles take ownership until the next entry into the range.
    if (previousYieldRef.current === shouldYield) return;
    previousYieldRef.current = shouldYield;
    if (shouldYield && !sidebarCollapsed) {
      autoCollapsedSidebarRef.current = true;
      setSidebarCollapsed(true);
    } else if (!shouldYield && autoCollapsedSidebarRef.current) {
      autoCollapsedSidebarRef.current = false;
      setSidebarCollapsed(false);
    }
  }, [shouldYield, sidebarCollapsed]);

  const toggleSidebar = React.useCallback(() => {
    autoCollapsedSidebarRef.current = false;
    setSidebarCollapsed((collapsed) => !collapsed);
  }, []);

  const sidebarToggleRef = React.useRef<HTMLButtonElement | null>(null);
  const [activeWatchlistId, setActiveWatchlistId] = React.useState<string | null>(() => {
    try {
      return localStorage.getItem(ACTIVE_WATCHLIST_KEY);
    } catch {
      return null;
    }
  });
  const [detailCourseId, setDetailCourseId] = React.useState<number | null>(null);
  const [detailCourseHistory, setDetailCourseHistory] = React.useState<Array<{ id: number; label: string }>>([]);
  const [teacherTarget, setTeacherTarget] = React.useState<TeacherLookupTarget | null>(null);
  const [compareCourses, setCompareCourses] = React.useState<CourseItem[]>([]);
  const [syncProgress, setSyncProgress] = React.useState<SyncProgressEvent | null>(null);

  // Sidebar watchlist create / rename state
  const [creatingList, setCreatingList] = React.useState(false);
  const [newListName, setNewListName] = React.useState("");
  const [renamingId, setRenamingId] = React.useState<string | null>(null);
  const [renameText, setRenameText] = React.useState("");
  const [draggingPlanId, setDraggingPlanId] = React.useState<string | null>(null);
  const [dropPlanTarget, setDropPlanTarget] = React.useState<{ id: string; position: "before" | "after" } | null>(null);

  const [updater, setUpdater] = React.useState<DesktopUpdater | null>(null);
  const [webUpdate, setWebUpdate] = React.useState(false);

  // Zero-server cross-device sync modal
  const [syncModalOpen, setSyncModalOpen] = React.useState(false);
  const [initialSyncToken, setInitialSyncToken] = React.useState("");

  // On-demand in-place community key connect modal
  const [keyModal, setKeyModal] = React.useState<{
    courseId?: number;
    teacherId?: number | null;
    searchQuery?: string;
    contextLabel?: string;
    pending: PendingCommunityAction;
  } | null>(null);
  const [keyToast, setKeyToast] = React.useState<{
    tone: "ok" | "loading" | "warn";
    text: string;
  } | null>(null);
  const [loadingRatingCode, setLoadingRatingCode] = React.useState<string | null>(null);
  const keyToastTimerRef = React.useRef<number | null>(null);
  const ratingReqSeqRef = React.useRef(0);

  const showKeyToast = React.useCallback(
    (tone: "ok" | "loading" | "warn", text: string, autoHideMs?: number) => {
      if (keyToastTimerRef.current) {
        window.clearTimeout(keyToastTimerRef.current);
        keyToastTimerRef.current = null;
      }
      setKeyToast({ tone, text });
      if (autoHideMs && typeof window !== "undefined") {
        keyToastTimerRef.current = window.setTimeout(() => {
          setKeyToast(null);
          keyToastTimerRef.current = null;
        }, autoHideMs);
      }
    },
    []
  );
  React.useEffect(
    () => () => {
      if (keyToastTimerRef.current) window.clearTimeout(keyToastTimerRef.current);
    },
    []
  );

  React.useEffect(() => {
    if (typeof window === "undefined") return;
    const match = (window.location.hash || "").match(/^#sync=(YKS1:.*)$/);
    if (match) {
      setInitialSyncToken(match[1]);
      setSyncModalOpen(true);
    }
  }, []);

  React.useEffect(() => {
    document.documentElement.classList.toggle("dark", dark);
  }, [dark]);

  React.useEffect(() => {
    let disposed = false;
    let unlisten: (() => void) | null = null;
    onSyncProgress((ev) => {
      if (!disposed) {
        setSyncProgress(ev.status === "running" ? ev : null);
      }
    }).then((fn) => {
      if (disposed) fn();
      else unlisten = fn;
    });
    return () => {
      disposed = true;
      unlisten?.();
    };
  }, []);

  React.useEffect(() => {
    if (!isTauriRuntime()) {
      const stopMonitor = startWebVersionMonitor(document, () => checkWebVersion(__APP_BUILD_ID__), () => setWebUpdate(true));
      const stopNotify = onWebUpdateAvailable(() => setWebUpdate(true));
      return () => {
        stopMonitor();
        stopNotify();
      };
    }
    let disposed = false;
    let timer: number | undefined;
    void import("@/lib/updater").then(({ createDesktopUpdater }) => {
      if (disposed) return;
      const desktop = createDesktopUpdater({ checkFallback: api.checkForUpdates });
      setUpdater(desktop);
      void desktop.check();
      timer = window.setInterval(desktop.check, 4 * 60 * 60_000);
    });
    return () => {
      disposed = true;
      window.clearInterval(timer);
    };
  }, []);

  const statusQuery = useQuery({
    queryKey: ["app-status"],
    queryFn: () => api.getAppStatus(),
  });
  const aiConfigQuery = useQuery({
    queryKey: ["ai-config"],
    queryFn: () => api.getAiConfig(),
  });
  const watchlistsQuery = useQuery({
    queryKey: ["watchlists"],
    queryFn: () => api.listWatchlists(),
  });
  const starredQuery = useQuery({
    queryKey: ["starred-courses"],
    queryFn: () => api.listStarredCourses(),
  });

  React.useEffect(() => {
    const watchlists = watchlistsQuery.data;
    if (!watchlists) return;
    setActiveWatchlistId((current) =>
      watchlists.some((w) => w.id === current) ? current : watchlists[0]?.id ?? null
    );
  }, [watchlistsQuery.data]);

  const planLabels = React.useMemo(
    () => buildDisambiguatedPlanLabels(watchlistsQuery.data ?? []),
    [watchlistsQuery.data]
  );
  const planLabel = (plan: { id: string; name: string; termId?: string | null }) =>
    planLabels.get(plan.id) ?? plan.name;
  const activeWatchlist = watchlistsQuery.data?.find((w) => w.id === activeWatchlistId) ?? null;
  React.useEffect(() => {
    try {
      if (activeWatchlist) localStorage.setItem(ACTIVE_WATCHLIST_KEY, activeWatchlist.id);
      else if (watchlistsQuery.data?.length === 0) localStorage.removeItem(ACTIVE_WATCHLIST_KEY);
    } catch {
      // The plan can still be selected when storage is unavailable.
    }
  }, [activeWatchlist, watchlistsQuery.data]);

  const [connectionVersion, connectionChanged] = React.useReducer((n: number) => n + 1, 0);
  React.useEffect(() => {
    if (!isTauriRuntime()) return onWebConnectionChange(() => {
      setCompareCourses([]);
      refreshCommunityQueries(queryClient);
      connectionChanged();
    });
  }, [queryClient]);
  const hasJcourseKey = isTauriRuntime() ? !!statusQuery.data?.jcourseKey.configured : hasWebJcourseKey();
  const keyModalRef = React.useRef(keyModal);
  keyModalRef.current = keyModal;
  const prevHasJcourseKeyRef = React.useRef(hasJcourseKey);
  const keyConnectHandledRef = React.useRef(false);
  const { catalogQuery, schedule, recovering } = useWatchlistSchedule(activeWatchlist, hasJcourseKey);

  // Compute live sidebar plan stats (credits, picked courses, conflicts & unpicked overlaps)
  const planStats = React.useMemo(() => {
    const entries = schedule?.entries ?? [];
    let pickedCount = 0;
    let totalCredits = 0;
    let conflictCount = 0;
    for (const e of entries) {
      const picked = e.offeredClasses.find((c) => c.picked);
      if (picked) {
        pickedCount += 1;
        totalCredits += e.credit || picked.lesson.credit || 0;
        if (picked.conflictsWith.length > 0) conflictCount += 1;
      }
    }
    const overlapGroupCount = schedule ? computeReviewOverlapGroups(schedule).length : 0;
    return {
      totalCodes: activeWatchlist?.codeCount ?? 0,
      pickedCount,
      totalCredits,
      conflictCount,
      overlapGroupCount,
    };
  }, [schedule, activeWatchlist?.codeCount]);

  const statsUnavailable = recovering || !schedule || (!!activeWatchlist?.termId && !schedule.catalogSynced);

  const handleCreateWatchlist = async () => {
    const name = newListName.trim();
    if (!name) return;
    try {
      const created = await api.createWatchlist(name);
      setNewListName("");
      setCreatingList(false);
      await queryClient.invalidateQueries({ queryKey: ["watchlists"] });
      setActiveWatchlistId(created.id);
      navigate("watchlist");
    } catch {
      // handled cleanly by user retrying
    }
  };

  const handleRenameWatchlist = async (id: string) => {
    const name = renameText.trim();
    if (!name) {
      setRenamingId(null);
      return;
    }
    try {
      await api.renameWatchlist(id, name);
      setRenamingId(null);
      await queryClient.invalidateQueries({ queryKey: ["watchlists"] });
      await queryClient.invalidateQueries({ queryKey: ["watchlist-detail"] });
    } catch {
      setRenamingId(null);
    }
  };

  const handleDeleteWatchlist = async (id: string) => {
    if (!watchlistsQuery.data || watchlistsQuery.data.length <= 1) return;
    const target = watchlistsQuery.data.find((w) => w.id === id);
    if (
      target &&
      target.codeCount > 0 &&
      typeof window !== "undefined" &&
      !window.confirm(`确定删除选课方案「${target.name}」（含 ${target.codeCount} 门课）吗？此操作无法撤销。`)
    ) {
      return;
    }
    try {
      await api.deleteWatchlist(id);
      const remaining = watchlistsQuery.data.filter((w) => w.id !== id);
      if (activeWatchlistId === id) {
        setActiveWatchlistId(remaining[0]?.id ?? null);
      }
      await queryClient.invalidateQueries({ queryKey: ["watchlists"] });
    } catch {
      // ignore
    }
  };

  const handleReorderWatchlists = async (sourceId: string, targetId: string, position: "before" | "after") => {
    const list = watchlistsQuery.data;
    if (!list || list.length < 2 || sourceId === targetId) return;
    const fromIdx = list.findIndex((w) => w.id === sourceId);
    const rawTargetIdx = list.findIndex((w) => w.id === targetId);
    if (fromIdx < 0 || rawTargetIdx < 0) return;
    const next = [...list];
    const [moved] = next.splice(fromIdx, 1);
    const adjustedTargetIdx = next.findIndex((w) => w.id === targetId);
    if (adjustedTargetIdx < 0) return;
    const insertIdx = position === "before" ? adjustedTargetIdx : adjustedTargetIdx + 1;
    next.splice(insertIdx, 0, moved);
    if (next.every((w, i) => w.id === list[i].id)) return;
    queryClient.setQueryData(["watchlists"], next);
    try {
      await api.reorderWatchlists(next.map((w) => w.id));
    } catch {
      await queryClient.invalidateQueries({ queryKey: ["watchlists"] });
    }
  };

  const ratingStatus = hasJcourseKey ? "评分已就绪" : "连接选课社区";
  const activeAiConfigured = !!aiConfigQuery.data?.providers.find(
    (p) => p.provider === aiConfigQuery.data?.activeProvider
  )?.keyStatus.configured;
  const starredCount = starredQuery.data?.length ?? 0;

  const invalidatePlanRatings = React.useCallback(
    () =>
      Promise.all([
        queryClient.invalidateQueries({ queryKey: ["watchlists"] }),
        queryClient.invalidateQueries({ queryKey: ["watchlist-detail"] }),
        queryClient.invalidateQueries({ queryKey: ["watchlist-schedule"] }),
        queryClient.invalidateQueries({ queryKey: ["cache-stats"] }),
      ]),
    [queryClient]
  );

  const syncPlanRatingsInBackground = React.useCallback(
    (watchlistId: string, codes: string[] | null = null, forceRefresh = false) => {
      void api
        .syncWatchlistCodes(watchlistId, codes, forceRefresh)
        .then(async (res) => {
          await invalidatePlanRatings();
          if (res.pausedByRateLimit) {
            showKeyToast("warn", res.errorMessage || "请求较频繁，已暂停同步，请稍后重试。", 4500);
          } else if (res.cancelled) {
            showKeyToast("warn", "已停止同步评分", 2400);
          } else if (res.processed > 0) {
            showKeyToast("ok", `已同步 ${res.processed} 门课评分，课表已更新`, 3200);
          } else if (res.failed > 0) {
            showKeyToast("warn", res.errorMessage || "部分评分暂未同步完成，可点击「同步评分」重试。", 4000);
          } else if (res.skippedCached > 0) {
            showKeyToast("ok", "已连接选课社区，评分已就绪", 2600);
          } else {
            showKeyToast("ok", "已连接选课社区，当前课表暂无社区评分记录", 3200);
          }
        })
        .catch(() => {
          showKeyToast("warn", "部分评分暂未同步完成，可点击「同步评分」重试。", 4000);
        });
    },
    [invalidatePlanRatings, showKeyToast]
  );

  const syncSingleCourseAndOpen = React.useCallback(
    async (
      watchlistId: string,
      termId: string | null,
      code: string,
      teacherName: string,
      jxbId: string,
      alsoSyncRest = false
    ) => {
      const reqSeq = ++ratingReqSeqRef.current;
      setLoadingRatingCode(code);
      showKeyToast(
        "loading",
        alsoSyncRest
          ? `已连接选课社区 · 正在打开 ${code} 评分与评价…`
          : `正在读取 ${code} 的评分与评价…`
      );
      try {
        const res = await api.syncWatchlistCodes(watchlistId, [code], false);
        await invalidatePlanRatings();
        if (ratingReqSeqRef.current !== reqSeq) return;
        const fresh = await api.getWatchlistSchedule(watchlistId, termId);
        if (ratingReqSeqRef.current !== reqSeq) return;
        const entry = fresh.entries.find((e) => e.code === code);
        const hasSpecificTeacher = Boolean(teacherName && teacherName !== "待定教师");
        const matchedByLesson = entry?.offeredClasses.find((oc) => oc.lesson.jxbId === jxbId)?.matchedCourse ?? null;
        const matched =
          matchedByLesson ??
          (hasSpecificTeacher
            ? (entry?.allCachedCourses.find((c) => c.mainTeacher?.name === teacherName) ?? null)
            : (entry?.allCachedCourses[0] ?? null));
        if (matched) {
          setDetailCourseId(matched.id);
          showKeyToast(
            "ok",
            alsoSyncRest ? `已打开 ${code} · 其余课程评分正在后台同步` : `已加载 ${code} 评分`,
            2600
          );
        } else if (hasSpecificTeacher) {
          setTeacherTarget({ name: teacherName, teacherId: null });
          showKeyToast("ok", `已打开 ${teacherName} 老师主页`, 2400);
        } else if (res.errorMessage) {
          showKeyToast("warn", res.errorMessage, 4000);
        } else {
          showKeyToast("warn", `选课社区暂未收录 ${code} 的评分记录`, 3500);
        }
        if (alsoSyncRest) {
          syncPlanRatingsInBackground(watchlistId, null, false);
        }
      } catch {
        if (ratingReqSeqRef.current === reqSeq) {
          showKeyToast("warn", `暂时无法读取 ${code} 的评分，请稍后重试。`, 4000);
        }
      } finally {
        if (ratingReqSeqRef.current === reqSeq) {
          setLoadingRatingCode((cur) => (cur === code ? null : cur));
        }
      }
    },
    [invalidatePlanRatings, showKeyToast, syncPlanRatingsInBackground]
  );

  const handleOpenCourseGuarded = (courseId: number) => {
    if (hasJcourseKey) {
      setDetailCourseId(courseId);
      return;
    }
    setKeyModal({
      courseId,
      contextLabel: "这门课的评分与评价",
      pending: { kind: "course", courseId },
    });
  };

  const handleOpenTeacherGuarded = (name: string, teacherId?: number | null, department?: string | null) => {
    const target: TeacherLookupTarget = { name, teacherId, department };
    if (hasJcourseKey) {
      setTeacherTarget(target);
      return;
    }
    setKeyModal({
      teacherId,
      searchQuery: name,
      contextLabel: `${name} 老师的评分与历史课程`,
      pending: { kind: "teacher", target },
    });
  };

  const handleRequestCourseRating = (code: string, teacherName: string, jxbId: string) => {
    if (!activeWatchlist) return;
    if (hasJcourseKey) {
      void syncSingleCourseAndOpen(
        activeWatchlist.id,
        schedule?.termId ?? activeWatchlist.termId ?? null,
        code,
        teacherName,
        jxbId
      );
      return;
    }
    setKeyModal({
      searchQuery: teacherName && teacherName !== "待定教师" ? `${code} ${teacherName}` : code,
      contextLabel: `${code}${teacherName && teacherName !== "待定教师" ? `（${teacherName}）` : ""}的评分与趋势`,
      pending: {
        kind: "code",
        watchlistId: activeWatchlist.id,
        termId: schedule?.termId ?? activeWatchlist.termId ?? null,
        code,
        teacherName,
        jxbId,
      },
    });
  };

  const handleRequestSyncWithKey = (codes: string[] | null, forceRefresh: boolean) => {
    if (!activeWatchlist) return;
    setKeyModal({
      searchQuery: codes?.length === 1 ? codes[0] : undefined,
      contextLabel: "课程评分与评价",
      pending: { kind: "sync", watchlistId: activeWatchlist.id, codes, forceRefresh },
    });
  };

  const handleKeyConnected = () => {
    const action = keyModal?.pending;
    keyConnectHandledRef.current = true;
    setKeyModal(null);
    const activeId = activeWatchlist?.id ?? null;
    const activeHasCourses = (activeWatchlist?.codeCount ?? 0) > 0;
    if (!action || action.kind === "none") {
      if (activeId && activeHasCourses) {
        showKeyToast("loading", "已连接选课社区 · 正在同步本学期课表评分…");
        syncPlanRatingsInBackground(activeId, null, false);
      } else {
        showKeyToast("ok", "已连接选课社区 · 评分与评价已开启", 3000);
      }
      return;
    }
    if (action.kind === "course") {
      setDetailCourseId(action.courseId);
      showKeyToast("ok", "已连接选课社区 · 正在打开课程评价", 2800);
      if (activeId && activeHasCourses) syncPlanRatingsInBackground(activeId, null, false);
    } else if (action.kind === "teacher") {
      setTeacherTarget(action.target);
      showKeyToast("ok", "已连接选课社区 · 正在打开老师评分", 2800);
      if (activeId && activeHasCourses) syncPlanRatingsInBackground(activeId, null, false);
    } else if (action.kind === "code") {
      void syncSingleCourseAndOpen(
        action.watchlistId,
        action.termId,
        action.code,
        action.teacherName,
        action.jxbId,
        true
      );
    } else if (action.kind === "sync") {
      showKeyToast("loading", "已连接选课社区 · 正在同步课表评分…");
      syncPlanRatingsInBackground(action.watchlistId, action.codes, action.forceRefresh);
    }
  };

  // When the user saves their API key from SettingsPage or inline CommunityKeyGuide (outside CommunityKeyModal),
  // immediately confirm connection and kick off live rating sync for the active timetable.
  React.useEffect(() => {
    const prev = prevHasJcourseKeyRef.current;
    prevHasJcourseKeyRef.current = hasJcourseKey;
    if (!hasJcourseKey) {
      keyConnectHandledRef.current = false;
      return;
    }
    if (!prev && hasJcourseKey) {
      if (keyConnectHandledRef.current || keyModalRef.current) {
        keyConnectHandledRef.current = false;
        return;
      }
      if (activeWatchlist && activeWatchlist.codeCount > 0) {
        showKeyToast("loading", "已连接选课社区 · 正在同步本学期课表评分…");
        syncPlanRatingsInBackground(activeWatchlist.id, null, false);
      } else {
        showKeyToast("ok", "已连接选课社区 · 评分与评价已开启", 3000);
      }
    }
  }, [hasJcourseKey, activeWatchlist, showKeyToast, syncPlanRatingsInBackground]);

  React.useEffect(() => {
    if (!sidebarCollapsed || typeof document === "undefined") return;
    const active = document.activeElement;
    if (active instanceof HTMLElement && active.closest("[data-plan-sidebar]")) {
      sidebarToggleRef.current?.focus();
    }
  }, [sidebarCollapsed]);

  React.useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.repeat) return;
      if ((e.metaKey || e.ctrlKey) && !e.shiftKey && !e.altKey && e.key.toLowerCase() === "b") {
        if (window.innerWidth < 1024) return;
        if (document.documentElement.classList.contains("yuanke-overlay-open")) return;
        const el = e.target as HTMLElement | null;
        if (el && (el.tagName === "INPUT" || el.tagName === "TEXTAREA" || el.tagName === "SELECT" || el.isContentEditable)) {
          return;
        }
        e.preventDefault();
        toggleSidebar();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [toggleSidebar]);

  const pageTitle =
    tab === "watchlist"
      ? activeWatchlist?.name || "我的课表"
      : tab === "search"
        ? "选课检索"
        : tab === "starred"
          ? "意向星标"
          : "偏好设置";

  return (
    <div className="flex min-h-dvh w-full bg-background text-foreground">
      {/* Native-Style Rich macOS Sidebar (smooth animated collapse/expand on lg+, bottom tab bar on mobile) */}
      <aside
        data-plan-sidebar
        aria-hidden={sidebarCollapsed}
        inert={sidebarCollapsed}
        className={cn(
          "hidden lg:flex sticky top-0 h-dvh shrink-0 flex-col border-r bg-sidebar select-none overflow-hidden transition-[width,border-color] duration-220 ease-[cubic-bezier(0.22,1,0.36,1)] motion-reduce:transition-none",
          sidebarCollapsed ? "w-0 border-transparent pointer-events-none" : "w-58 border-border"
        )}
      >
        <div
          className={cn(
            "flex h-full w-58 shrink-0 flex-col transition-[transform,opacity] duration-220 ease-[cubic-bezier(0.22,1,0.36,1)] motion-reduce:transition-none",
            sidebarCollapsed ? "-translate-x-3 opacity-0" : "translate-x-0 opacity-100"
          )}
        >
        {/* Top macOS traffic-light drag bar (only full height on macOS desktop; compact on Windows/Web) */}
        <div
          data-tauri-drag-region
          className={cn(
            "shrink-0",
            isTauriRuntime() && typeof navigator !== "undefined" && /Mac/i.test(navigator.userAgent)
              ? "h-10"
              : "h-4"
          )}
        />

        {/* Brand Header */}
        <div data-tauri-drag-region className="mb-5 flex items-center justify-between gap-2 px-4">
          <div className="flex min-w-0 items-center gap-3">
            <YuanKeLogo size={38} />
            <div className="min-w-0">
              <div className="truncate text-[16px] font-semibold tracking-tight leading-tight text-foreground">
                源课
              </div>
              <div className="mt-0.5 truncate text-[11px] font-medium tracking-[0.06em] text-muted">
                YuanKe
              </div>
            </div>
          </div>
          <button
            type="button"
            tabIndex={sidebarCollapsed ? -1 : 0}
            onClick={toggleSidebar}
            title="收起侧边栏（Ctrl / ⌘ + B）"
            aria-label="收起侧边栏"
            className="rounded-lg border border-transparent p-1.5 text-muted hover:border-border hover:bg-surface hover:text-foreground transition-colors cursor-pointer"
          >
            <PanelLeftClose className="h-4 w-4" />
          </button>
        </div>

        {/* Scrollable Sidebar Middle */}
        <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain px-2.5 space-y-5">
          {/* Primary Navigation */}
          <nav className="space-y-0.5">
            {[
              { id: "watchlist" as const, label: "我的课表", icon: BookMarked, badge: null },
              { id: "search" as const, label: "选课检索", icon: Search, badge: null },
              {
                id: "starred" as const,
                label: "意向星标",
                icon: Star,
                badge: starredCount > 0 ? starredCount : null,
              },
              {
                id: "settings" as const,
                label: "偏好设置",
                icon: Settings,
                badge: null,
              },
            ].map((item) => {
              const Icon = item.icon;
              const active = tab === item.id;
              return (
                <button
                  key={item.id}
                  type="button"
                  onMouseEnter={() => prefetchTab(item.id)}
                  onFocus={() => prefetchTab(item.id)}
                  onClick={() => navigate(item.id)}
                  className={cn(
                    "flex w-full items-center justify-between rounded-lg px-2.5 py-2 text-[13px] font-medium transition-[background-color,color,transform] duration-150 active:scale-[0.985] cursor-pointer",
                    active
                      ? "bg-accent-soft text-accent font-semibold"
                      : "text-secondary hover:bg-black/5 dark:hover:bg-white/5 hover:text-foreground"
                  )}
                >
                  <span className="flex items-center gap-2.5">
                    <Icon className="h-4 w-4 shrink-0" />
                    {item.label}
                  </span>
                  {item.badge !== null && (
                    <span className="rounded-md bg-black/6 dark:bg-white/10 px-1.5 py-0.2 font-mono text-[11px] text-secondary">
                      {item.badge}
                    </span>
                  )}
                </button>
              );
            })}
          </nav>

          {/* Watchlist Plans Section */}
          <div>
            <div className="mb-1.5 flex items-center justify-between px-2.5">
              <span className="text-[11px] font-semibold tracking-wide text-muted">
                选课方案
              </span>
              <button
                type="button"
                onClick={() => setCreatingList((v) => !v)}
                className="rounded p-0.5 text-muted hover:bg-black/5 dark:hover:bg-white/10 hover:text-foreground cursor-pointer transition-colors"
                title="新建选课方案"
              >
                <Plus className="h-3.5 w-3.5" />
              </button>
            </div>

            {creatingList && (
              <div className="mb-1.5 flex items-center gap-1 px-1">
                <Input
                  value={newListName}
                  onChange={(e) => setNewListName(e.target.value)}
                  placeholder="方案名称…"
                  className="h-7 text-xs px-2"
                  autoFocus
                  onKeyDown={(e) => {
                    if (e.key === "Enter") handleCreateWatchlist();
                    if (e.key === "Escape") setCreatingList(false);
                  }}
                />
                <button
                  type="button"
                  onClick={handleCreateWatchlist}
                  className="rounded-md bg-accent p-1.5 text-white hover:brightness-110 cursor-pointer"
                >
                  <Check className="h-3 w-3" />
                </button>
              </div>
            )}

            <div className="space-y-0.5">
              {watchlistsQuery.data?.map((w) => {
                const isActive = w.id === activeWatchlistId;
                const isRenaming = renamingId === w.id;
                const canDrag = !isRenaming && (watchlistsQuery.data?.length ?? 0) > 1;
                const isDragging = draggingPlanId === w.id;
                const dropBefore = dropPlanTarget?.id === w.id && dropPlanTarget.position === "before" && draggingPlanId !== w.id;
                const dropAfter = dropPlanTarget?.id === w.id && dropPlanTarget.position === "after" && draggingPlanId !== w.id;
                return (
                  <div
                    key={w.id}
                    draggable={canDrag}
                    onDragStart={(e) => {
                      if (!canDrag) return;
                      setDraggingPlanId(w.id);
                      e.dataTransfer.effectAllowed = "move";
                      try {
                        e.dataTransfer.setData("text/plain", w.id);
                      } catch {
                        // ignore restricted drag data
                      }
                    }}
                    onDragOver={(e) => {
                      if (!draggingPlanId || draggingPlanId === w.id) return;
                      e.preventDefault();
                      e.dataTransfer.dropEffect = "move";
                      const rect = e.currentTarget.getBoundingClientRect();
                      const position = e.clientY - rect.top < rect.height / 2 ? "before" : "after";
                      setDropPlanTarget((prev) =>
                        prev?.id === w.id && prev.position === position ? prev : { id: w.id, position }
                      );
                    }}
                    onDrop={(e) => {
                      if (!draggingPlanId) return;
                      e.preventDefault();
                      const pos = dropPlanTarget?.id === w.id ? dropPlanTarget.position : "after";
                      const src = draggingPlanId;
                      setDraggingPlanId(null);
                      setDropPlanTarget(null);
                      void handleReorderWatchlists(src, w.id, pos);
                    }}
                    onDragEnd={() => {
                      setDraggingPlanId(null);
                      setDropPlanTarget(null);
                    }}
                    className={cn(
                      "group relative flex items-center justify-between rounded-lg px-2 py-1.5 text-xs transition-colors",
                      isActive && tab === "watchlist"
                        ? "bg-surface text-foreground font-medium shadow-[0_1px_2px_rgba(0,0,0,0.05)]"
                        : "text-secondary hover:bg-black/5 dark:hover:bg-white/5 hover:text-foreground",
                      isDragging && "opacity-45",
                      dropBefore && "before:pointer-events-none before:absolute before:inset-x-1 before:-top-0.5 before:h-0.5 before:rounded-full before:bg-accent",
                      dropAfter && "after:pointer-events-none after:absolute after:inset-x-1 after:-bottom-0.5 after:h-0.5 after:rounded-full after:bg-accent"
                    )}
                  >
                    {isRenaming ? (
                      <div className="flex w-full items-center gap-1">
                        <Input
                          value={renameText}
                          onChange={(e) => setRenameText(e.target.value)}
                          className="h-6 text-xs px-1.5"
                          autoFocus
                          onKeyDown={(e) => {
                            if (e.key === "Enter") handleRenameWatchlist(w.id);
                            if (e.key === "Escape") setRenamingId(null);
                          }}
                        />
                        <button
                          type="button"
                          onClick={() => handleRenameWatchlist(w.id)}
                          className="p-0.5 text-ok cursor-pointer"
                        >
                          <Check className="h-3 w-3" />
                        </button>
                        <button
                          type="button"
                          onClick={() => setRenamingId(null)}
                          className="p-0.5 text-muted cursor-pointer"
                        >
                          <X className="h-3 w-3" />
                        </button>
                      </div>
                    ) : (
                      <>
                        <button
                          type="button"
                          onClick={() => {
                            setActiveWatchlistId(w.id);
                            navigate("watchlist");
                          }}
                          title={canDrag ? `${planLabel(w)}（可拖动调整顺序）` : planLabel(w)}
                          className="flex min-w-0 flex-1 items-center gap-1.5 text-left cursor-pointer"
                        >
                          {canDrag && (
                            <GripVertical className="h-3 w-3 shrink-0 text-muted/40 opacity-0 transition-opacity group-hover:opacity-100 cursor-grab active:cursor-grabbing" />
                          )}
                          <FolderKanban
                            className={cn(
                              "h-3.5 w-3.5 shrink-0",
                              isActive ? "text-accent" : "text-muted"
                            )}
                          />
                          <span className="truncate">{planLabel(w)}</span>
                        </button>

                        <div className="flex shrink-0 items-center gap-0.5">
                          <span className="font-mono text-[10.5px] text-muted group-hover:hidden">
                            {w.codeCount}
                          </span>
                          <div className="hidden items-center gap-0.5 group-hover:flex">
                            <button
                              type="button"
                              onClick={() => {
                                setRenamingId(w.id);
                                setRenameText(w.name);
                              }}
                              className="rounded p-0.5 text-muted hover:text-foreground cursor-pointer"
                              title="重命名"
                            >
                              <Pencil className="h-3 w-3" />
                            </button>
                            {(watchlistsQuery.data?.length ?? 0) > 1 && (
                              <button
                                type="button"
                                onClick={() => handleDeleteWatchlist(w.id)}
                                className="rounded p-0.5 text-muted hover:text-bad cursor-pointer"
                                title="删除方案"
                              >
                                <Trash2 className="h-3 w-3" />
                              </button>
                            )}
                          </div>
                        </div>
                      </>
                    )}
                  </div>
                );
              })}
            </div>
          </div>

          {/* Live Plan Summary Card */}
          {planStats.totalCodes > 0 && (
            <div className="mx-1 rounded-xl border border-border bg-surface/75 p-3 text-xs space-y-2">
              <div className="flex items-center justify-between text-[11px] font-medium text-muted">
                <span>当前方案速览</span>
                {recovering ? (
                  <span role="status">恢复中…</span>
                ) : !schedule?.catalogSynced && activeWatchlist?.termId ? (
                  <span className="text-muted">等待课程目录</span>
                ) : planStats.conflictCount > 0 ? (
                  <span className="inline-flex items-center gap-1 text-bad">
                    <AlertTriangle className="h-3 w-3" />
                    {planStats.conflictCount} 门已定冲突
                  </span>
                ) : planStats.overlapGroupCount > 0 ? (
                  <span className="inline-flex items-center gap-1 text-warn">
                    <AlertTriangle className="h-3 w-3" />
                    {planStats.overlapGroupCount} 组撞课
                  </span>
                ) : (
                  <span className="text-ok">无时间冲突</span>
                )}
              </div>
              <div className="grid grid-cols-2 gap-2">
                <div>
                  <div className="font-mono text-sm font-semibold text-foreground">
                    {statsUnavailable ? "—" : planStats.totalCredits.toFixed(1)}
                  </div>
                  <div className="text-[10.5px] text-muted">已排学分</div>
                </div>
                <div>
                  <div className="font-mono text-sm font-semibold text-foreground">
                    {statsUnavailable ? "—" : planStats.pickedCount}
                    <span className="text-[11px] font-normal text-muted">
                      /{planStats.totalCodes}
                    </span>
                  </div>
                  <div className="text-[10.5px] text-muted">已定老师</div>
                </div>
              </div>
            </div>
          )}
        </div>

        {/* Clean Sidebar Footer */}
        <div className="mt-auto border-t border-border p-3 space-y-1.5">
          <button
            type="button"
            onClick={() => {
              if (hasJcourseKey) openKeySettings();
              else setKeyModal({ contextLabel: "老师评分、评价与趋势", pending: { kind: "none" } });
            }}
            className="flex w-full items-center justify-between rounded-lg px-2 py-1.5 text-xs text-secondary hover:bg-black/5 dark:hover:bg-white/5 cursor-pointer transition-colors"
          >
            <span className="flex items-center gap-2 truncate">
              <span
                className={cn(
                  "h-2 w-2 shrink-0 rounded-full",
                  hasJcourseKey ? "bg-ok" : "bg-muted/45"
                )}
              />
              <span className="truncate">
                {ratingStatus}
              </span>
            </span>
            <span className="font-mono text-[10.5px] text-muted">v{__APP_VERSION__}</span>
          </button>

          <button
            type="button"
            onMouseEnter={() => prefetchChunk(loadSyncTransferModal, __APP_BUILD_ID__)}
            onFocus={() => prefetchChunk(loadSyncTransferModal, __APP_BUILD_ID__)}
            onClick={() => {
              setInitialSyncToken("");
              setSyncModalOpen(true);
            }}
            className="flex w-full items-center gap-2 rounded-lg px-2 py-1.5 text-xs text-secondary hover:bg-black/5 dark:hover:bg-white/5 hover:text-foreground cursor-pointer transition-colors"
          >
            <ArrowRightLeft className="h-3.5 w-3.5" />
            <span>跨设备同步</span>
          </button>

          <button
            type="button"
            onClick={() => setDark((d) => !d)}
            className="flex w-full items-center gap-2 rounded-lg px-2 py-1.5 text-xs text-secondary hover:bg-black/5 dark:hover:bg-white/5 hover:text-foreground cursor-pointer transition-colors"
          >
            {dark ? <Sun className="h-3.5 w-3.5" /> : <Moon className="h-3.5 w-3.5" />}
            <span>{dark ? "浅色外观" : "深色外观"}</span>
          </button>

          <button
            type="button"
            onClick={() => openExternalSafe("https://github.com/onlielll/yuanke")}
            className="flex w-full items-center gap-2 rounded-lg px-2 py-1.5 text-xs text-secondary hover:bg-black/5 dark:hover:bg-white/5 hover:text-foreground cursor-pointer transition-colors"
          >
            <svg
              viewBox="0 0 24 24"
              fill="currentColor"
              className="h-3.5 w-3.5 shrink-0"
              aria-hidden="true"
            >
              <path d="M12 .297c-6.63 0-12 5.373-12 12 0 5.303 3.438 9.8 8.205 11.385.6.113.82-.258.82-.577 0-.285-.01-1.04-.015-2.04-3.338.724-4.042-1.61-4.042-1.61C4.422 18.07 3.633 17.7 3.633 17.7c-1.087-.744.084-.729.084-.729 1.205.084 1.838 1.236 1.838 1.236 1.07 1.835 2.809 1.305 3.495.998.108-.776.417-1.305.76-1.605-2.665-.3-5.466-1.332-5.466-5.93 0-1.31.465-2.38 1.235-3.22-.135-.303-.54-1.523.105-3.176 0 0 1.005-.322 3.3 1.23.96-.267 1.98-.399 3-.405 1.02.006 2.04.138 3 .405 2.28-1.552 3.285-1.23 3.285-1.23.645 1.653.24 2.873.12 3.176.765.84 1.23 1.91 1.23 3.22 0 4.61-2.805 5.625-5.475 5.92.42.36.81 1.096.81 2.22 0 1.606-.015 2.896-.015 3.286 0 .315.21.69.825.57C20.565 22.092 24 17.592 24 12.297c0-6.627-5.373-12-12-12" />
            </svg>
            <span>GitHub</span>
          </button>
        </div>
        </div>
      </aside>

      {/* Main Content Stage (uses native document scrolling so Windows Edge wheel/autoscroll always works) */}
      <main className="flex min-w-0 flex-1 flex-col bg-background">
        {/* Sticky macOS Title Bar / Mobile Header */}
        <header
          data-tauri-drag-region
          className="sticky top-0 z-20 flex h-12 shrink-0 items-center justify-between border-b border-border bg-surface/95 px-3.5 lg:px-5"
        >
          <div className="flex min-w-0 items-center gap-2.5">
            {sidebarCollapsed && (
              <button
                ref={sidebarToggleRef}
                type="button"
                onClick={toggleSidebar}
                aria-expanded={false}
                title="展开侧边栏（Ctrl / ⌘ + B）"
                className="hidden lg:inline-flex items-center gap-1.5 rounded-lg border border-border bg-surface-subtle px-2.5 py-1 text-xs font-medium text-foreground shadow-[var(--shadow-control)] transition-[background-color,border-color,color,transform] duration-150 hover:border-accent/45 hover:bg-accent-soft/40 hover:text-accent active:scale-[0.98] cursor-pointer"
              >
                <YuanKeLogo size={18} />
                <PanelLeftOpen className="h-3.5 w-3.5" />
                <span>展开侧栏</span>
              </button>
            )}
            <div className="lg:hidden shrink-0">
              <YuanKeLogo size={24} />
            </div>
            <h1
              data-tauri-drag-region
              className="truncate text-[15px] font-semibold tracking-tight text-foreground"
            >
              {pageTitle}
            </h1>
          </div>
          <div data-tauri-drag-region className="flex-1 h-full" />
          {webUpdate && (
            <button
              type="button"
              onClick={() => window.location.reload()}
              className="hidden lg:block shrink-0 rounded-lg bg-accent-soft px-2 py-1 text-xs text-accent hover:brightness-95"
            >
              发现新版本 · 点击刷新
            </button>
          )}
          {updater && (
            <LazyRegion fallback={null}>
              <DesktopUpdates updater={updater} />
            </LazyRegion>
          )}
          {/* Mobile quick actions */}
          <div className="flex lg:hidden shrink-0 items-center gap-1">
            {tab === "watchlist" && (
              <div className="flex items-center gap-1">
                {(watchlistsQuery.data?.length ?? 0) > 1 && (
                  <select
                    aria-label="切换选课方案"
                    value={activeWatchlistId || ""}
                    onChange={(e) => setActiveWatchlistId(e.target.value)}
                    className="max-w-[100px] truncate rounded-lg border border-border bg-surface-subtle px-2 py-1 text-xs text-foreground"
                  >
                    {(watchlistsQuery.data ?? []).map((w) => (
                      <option key={w.id} value={w.id}>
                        {planLabel(w)}
                      </option>
                    ))}
                  </select>
                )}
                <button
                  type="button"
                  onClick={async () => {
                    const name = window.prompt("新建选课方案名称：", `方案 ${(watchlistsQuery.data?.length ?? 0) + 1}`)?.trim();
                    if (!name) return;
                    const created = await api.createWatchlist(name);
                    await queryClient.invalidateQueries({ queryKey: ["watchlists"] });
                    setActiveWatchlistId(created.id);
                  }}
                  aria-label="新建选课方案"
                  title="新建选课方案"
                  className="rounded-lg p-1.5 text-secondary hover:bg-black/5 dark:hover:bg-white/10"
                >
                  <Plus className="h-4 w-4" />
                </button>
              </div>
            )}
            <button
              type="button"
              onClick={() => {
                setInitialSyncToken("");
                setSyncModalOpen(true);
              }}
              aria-label="跨设备同步"
              className="rounded-lg p-1.5 text-secondary hover:bg-black/5 dark:hover:bg-white/10"
            >
              <ArrowRightLeft className="h-4 w-4" />
            </button>
            <button
              type="button"
              onClick={() => setDark((d) => !d)}
              aria-label={dark ? "切换浅色外观" : "切换深色外观"}
              className="rounded-lg p-1.5 text-secondary hover:bg-black/5 dark:hover:bg-white/10"
            >
              {dark ? <Sun className="h-4 w-4" /> : <Moon className="h-4 w-4" />}
            </button>
          </div>
        </header>
        {webUpdate && (
          <button type="button" onClick={() => window.location.reload()}
            className="shrink-0 bg-accent-soft px-3 py-1 text-center text-xs text-accent lg:hidden">
            有更新 · 点此刷新
          </button>
        )}

        {/* Main document content (native root scroll with html scrollbar-gutter: stable) */}
        <div className="flex-1 px-3.5 py-4 pb-20 lg:px-6 lg:py-5 lg:pb-5">
          {tab === "watchlist" && watchlistsQuery.isError && (
            <div role="status" className="p-4 text-sm text-secondary">
              暂时无法读取本机课表，请重试或检查浏览器存储权限。
              <button className="ml-2 text-accent" onClick={() => watchlistsQuery.refetch()}>重新读取</button>
            </div>
          )}
          {tab === "watchlist" && !watchlistsQuery.isError && (
            <WatchlistPage
              onInspectorOpenChange={setInspectorOpen}
              key={connectionVersion}
              catalogQuery={catalogQuery}
              recovering={recovering}
              schedule={schedule}
              activeWatchlistId={activeWatchlist?.id ?? null}
              plans={watchlistsQuery.data ?? []}
              onSelectPlan={setActiveWatchlistId}
              hasJcourseKey={hasJcourseKey}
              loadingRatingCode={loadingRatingCode}
              syncProgress={syncProgress}
              onOpenCourse={handleOpenCourseGuarded}
              onOpenTeacher={handleOpenTeacherGuarded}
              onRequestCourseRating={handleRequestCourseRating}
              onRequestSyncWithKey={handleRequestSyncWithKey}
              onCompareCourses={setCompareCourses}
              onOpenSettings={openKeySettings}
              onGoSearch={() => setTab("search")}
            />
          )}

          <LazyRegion key={tab} fallback={<div role="status" className="min-h-full text-sm text-muted">正在打开页面…</div>}>
            {tab === "search" && (
              <SearchPage
                key={connectionVersion}
                mode={searchMode}
                onModeChange={setSearchMode}
                schedule={activeWatchlist?.codeCount ? schedule : undefined}
                activeWatchlistId={activeWatchlist?.id ?? null}
                hasJcourseKey={hasJcourseKey}
                onOpenCourse={handleOpenCourseGuarded}
                onCompareCourses={setCompareCourses}
                onOpenSettings={openKeySettings}
              />
            )}

            {tab === "starred" && (
              <StarredPage
                hasJcourseKey={hasJcourseKey}
                onOpenSettings={openKeySettings}
                onOpenCourse={handleOpenCourseGuarded}
                onCompareCourses={setCompareCourses}
              />
            )}

            {tab === "settings" && (
              <SettingsPage
                onReturn={keyReturn ? returnFromSettings : undefined}
                focusKey={!!keyReturn}
                desktopUpdates={updater && <DesktopUpdates updater={updater} settings />}
                onWebUpdate={() => setWebUpdate(true)}
              />
            )}
          </LazyRegion>
        </div>

        {/* Mobile Bottom Tab Bar */}
        <nav
          aria-label="主导航"
          className="lg:hidden fixed inset-x-0 bottom-0 z-30 flex items-center justify-around border-t border-border bg-surface/96 px-2 py-1.5 pb-[max(0.375rem,env(safe-area-inset-bottom))]"
        >
          {[
            { id: "watchlist" as const, label: "课表", icon: BookMarked, badge: null },
            { id: "search" as const, label: "检索", icon: Search, badge: null },
            {
              id: "starred" as const,
              label: "星标",
              icon: Star,
              badge: starredCount > 0 ? starredCount : null,
            },
            { id: "settings" as const, label: "设置", icon: Settings, badge: null },
          ].map((item) => {
            const Icon = item.icon;
            const active = tab === item.id;
            return (
              <button
                key={item.id}
                type="button"
                onClick={() => navigate(item.id)}
                className={cn(
                  "relative flex flex-1 flex-col items-center justify-center gap-0.5 rounded-lg py-1 text-[11px] font-medium transition-colors",
                  active ? "text-accent" : "text-muted"
                )}
              >
                <span className="relative">
                  <Icon className="h-4.5 w-4.5" />
                  {item.badge !== null && (
                    <span className="absolute -right-2.5 -top-1 rounded-full bg-accent px-1 text-[9px] font-mono leading-tight text-white">
                      {item.badge}
                    </span>
                  )}
                </span>
                <span>{item.label}</span>
              </button>
            );
          })}
        </nav>
      </main>

      {/* Global Overlays */}
      {detailCourseId !== null && (
        <LazyOverlay
          onClose={() => {
            setDetailCourseId(null);
            setDetailCourseHistory([]);
          }}
        >
          <CourseDetailDrawer
            key={`${connectionVersion}-${detailCourseId}`}
            courseId={detailCourseId}
            backCourseLabel={
              detailCourseHistory.length > 0
                ? detailCourseHistory[detailCourseHistory.length - 1].label
                : null
            }
            onClose={() => {
              setDetailCourseId(null);
              setDetailCourseHistory([]);
            }}
            onSelectCourse={(id) => {
              setDetailCourseHistory([]);
              setDetailCourseId(id);
            }}
            onJumpOtherCourse={(targetId, currentLabel) => {
              setDetailCourseHistory((prev) => [...prev, { id: detailCourseId, label: currentLabel }]);
              setDetailCourseId(targetId);
            }}
            onReturnPreviousCourse={() => {
              if (detailCourseHistory.length === 0) return;
              const prev = detailCourseHistory[detailCourseHistory.length - 1];
              setDetailCourseHistory((stack) => stack.slice(0, -1));
              setDetailCourseId(prev.id);
            }}
            onOpenTeacher={(name, teacherId, department) =>
              setTeacherTarget({ name, teacherId, department })
            }
            onCompareCourses={setCompareCourses}
            hasAiKey={activeAiConfigured}
            hasJcourseKey={hasJcourseKey}
            onOpenKeySettings={openKeySettings}
            onOpenSettings={() => {
              setDetailCourseId(null);
              setDetailCourseHistory([]);
              navigate("settings");
            }}
          />
        </LazyOverlay>
      )}

      {teacherTarget && (
        <LazyOverlay onClose={() => setTeacherTarget(null)}>
          <TeacherProfileModal
            key={`${connectionVersion}-${teacherTarget.teacherId ?? teacherTarget.name}-${teacherTarget.department ?? ""}`}
            target={teacherTarget}
            hasJcourseKey={hasJcourseKey}
            onClose={() => setTeacherTarget(null)}
            onOpenCourse={(id) => {
              setTeacherTarget(null);
              setDetailCourseHistory([]);
              setDetailCourseId(id);
            }}
            onOpenSettings={openKeySettings}
          />
        </LazyOverlay>
      )}

      {compareCourses.length > 0 && (
        <LazyOverlay onClose={() => setCompareCourses([])}>
          <CompareModal
            open
            onClose={() => setCompareCourses([])}
            courses={compareCourses}
            hasAiKey={activeAiConfigured}
            onOpenCourse={(id) => {
              setCompareCourses([]);
              setDetailCourseId(id);
            }}
            onOpenSettings={() => {
              setCompareCourses([]);
              setDetailCourseId(null);
              setTab("settings");
            }}
          />
        </LazyOverlay>
      )}

      {syncModalOpen && (
        <LazyOverlay onClose={() => setSyncModalOpen(false)}>
          <SyncTransferModal
            open
            initialToken={initialSyncToken}
            onClose={() => setSyncModalOpen(false)}
            onSynced={async () => {
              await Promise.all([
                queryClient.invalidateQueries({ queryKey: ["rush-plan"] }),
                queryClient.invalidateQueries({ queryKey: ["watchlists"] }),
                queryClient.invalidateQueries({ queryKey: ["watchlist-detail"] }),
                queryClient.invalidateQueries({ queryKey: ["watchlist-schedule"] }),
                queryClient.invalidateQueries({ queryKey: ["starred-courses"] }),
              ]);
            }}
          />
        </LazyOverlay>
      )}

      {keyToast && (
        <div
          role="status"
          aria-live="polite"
          className={cn(
            "view-enter fixed top-14 left-1/2 z-45 flex max-w-[calc(100vw-2rem)] -translate-x-1/2 items-center gap-2 rounded-full border px-4 py-2 text-xs font-medium shadow-lg",
            keyToast.tone === "ok" && "border-ok/35 bg-surface text-ok",
            keyToast.tone === "loading" && "border-accent/35 bg-surface text-foreground",
            keyToast.tone === "warn" && "border-warn/35 bg-surface text-warn"
          )}
        >
          {keyToast.tone === "loading" ? (
            <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin text-accent" />
          ) : keyToast.tone === "ok" ? (
            <Check className="h-3.5 w-3.5 shrink-0 text-ok" />
          ) : (
            <AlertTriangle className="h-3.5 w-3.5 shrink-0 text-warn" />
          )}
          <span className="truncate">{keyToast.text}</span>
          <button
            type="button"
            aria-label="关闭提示"
            onClick={() => setKeyToast(null)}
            className="ml-1 rounded-full p-0.5 text-muted hover:text-foreground cursor-pointer"
          >
            <X className="h-3 w-3" />
          </button>
        </div>
      )}

      {keyModal && (
        <CommunityKeyModal
          open
          courseId={keyModal.courseId}
          teacherId={keyModal.teacherId}
          searchQuery={keyModal.searchQuery}
          contextLabel={keyModal.contextLabel}
          onClose={() => setKeyModal(null)}
          onConnected={handleKeyConnected}
          onOpenSettings={() => {
            setKeyModal(null);
            openKeySettings();
          }}
        />
      )}

    </div>
  );
}
