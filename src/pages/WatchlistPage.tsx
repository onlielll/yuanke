import React from "react";
import { CommunityKeyGuide } from "@/components/CommunityKeyGuide";
import { LazyOverlay, LazyRegion } from "@/components/LazyOverlay";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import {
  Bot,
  Calendar,
  ChevronDown,
  ChevronRight,
  GitCompare,
  GraduationCap,
  List,
  Loader2,
  RefreshCw,
  Search,
  Star,
  Trash2,
  Upload,
  Wand2,
  XCircle,
} from "lucide-react";
import { api, isTauriRuntime } from "@/lib/tauri";
import { isUnrecognizedCourse } from "@/lib/scheduleEngine";
import { ratingRecoveryKey, type useWatchlistSchedule } from "@/lib/watchlistQueries";
import { cn, extractErrorMessage, formatScore } from "@/lib/utils";
import type { CourseItem, SyncProgressEvent, WatchlistCodeGroup } from "@/types/ipc";
import {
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

const loadImportWatchlistDialog = () =>
  import("@/components/ImportWatchlistDialog").then(m => ({ default: m.ImportWatchlistDialog }));
const loadScheduleToolsModal = () =>
  import("@/components/ScheduleToolsModal").then(m => ({ default: m.ScheduleToolsModal }));
const loadExportDialog = () =>
  import("@/components/ExportDialog").then(m => ({ default: m.ExportDialog }));

const WeeklyTimetable = React.lazy(() =>
  import("@/components/WeeklyTimetable").then(m => ({ default: m.WeeklyTimetable }))
);
const ImportWatchlistDialog = React.lazy(loadImportWatchlistDialog);
const ScheduleToolsModal = React.lazy(loadScheduleToolsModal);
const ExportDialog = React.lazy(loadExportDialog);

export function WatchlistPage({
  catalogQuery,
  recovering,
  schedule,
  activeWatchlistId,
  hasJcourseKey,
  syncProgress,
  onOpenCourse,
  onOpenTeacher,
  onCompareCourses,
  onOpenSettings,
  onGoSearch,
}: ReturnType<typeof useWatchlistSchedule> & {
  activeWatchlistId: string | null;
  hasJcourseKey: boolean;
  syncProgress: SyncProgressEvent | null;
  onOpenCourse: (courseId: number) => void;
  onOpenTeacher?: (name: string, teacherId?: number | null) => void;
  onCompareCourses: (courses: CourseItem[]) => void;
  onOpenSettings: () => void;
  onGoSearch: () => void;
}) {
  const queryClient = useQueryClient();
  const desktop = isTauriRuntime();
  const [viewMode, setViewMode] = React.useState<"grid" | "list">("grid");
  const [filterText, setFilterText] = React.useState("");
  const [sortBy, setSortBy] = React.useState<"default" | "score" | "reviews" | "code">("default");
  const [onlyStarred, setOnlyStarred] = React.useState(false);
  const [onlyMultiTeacher, setOnlyMultiTeacher] = React.useState(false);
  const [onlyRecent, setOnlyRecent] = React.useState(false);

  const [expandedCodes, setExpandedCodes] = React.useState<Record<string, boolean>>({});
  const [selectedIds, setSelectedIds] = React.useState<Set<number>>(new Set());
  const [importOpen, setImportOpen] = React.useState(false);
  const [importInitialTab, setImportInitialTab] = React.useState<ImportTab>("catalog");
  const [isOnboardingImport, setIsOnboardingImport] = React.useState(false);
  const [exportOpen, setExportOpen] = React.useState(false);
  const [exportInitialTab, setExportInitialTab] = React.useState<"ai_pack" | "excel">("ai_pack");
  const [toolsOpen, setToolsOpen] = React.useState(false);
  const [toolsTab, setToolsTab] = React.useState<ScheduleToolTab>("smart_pick");
  const [toolsCategory, setToolsCategory] = React.useState<string>("人文学科");
  const [toolsSlotFilter, setToolsSlotFilter] = React.useState<{
    day: number;
    period: number;
  } | null>(null);
  const [initialBuddyToken, setInitialBuddyToken] = React.useState("");
  const [showKeyGuide, setShowKeyGuide] = React.useState(false);
  const [busySync, setBusySync] = React.useState(false);

  const syncRequest = React.useRef<AbortController | null>(null);
  React.useEffect(() => () => syncRequest.current?.abort(), [activeWatchlistId]);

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

  // Reset local selection when switching watchlist from sidebar
  React.useEffect(() => {
    setShowKeyGuide(false);
    setSelectedIds(new Set());
    setExpandedCodes({});
    setBanner(null);
  }, [activeWatchlistId]);

  const detailQuery = useQuery({
    queryKey: ["watchlist-detail", activeWatchlistId],
    queryFn: () => api.getWatchlistDetail(activeWatchlistId!),
    enabled: !!activeWatchlistId,
  });

  const detail = detailQuery.data;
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
  const allCourseCodeCount = React.useMemo(
    () => new Set(Array.from(allCoursesMap.values(), (course) => course.code)).size,
    [allCoursesMap]
  );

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
    ]);
  };

  const runSyncCodes = async (codes: string[] | null, forceRefresh: boolean) => {
    if (!activeWatchlistId) return;
    if (!hasJcourseKey) {
      setShowKeyGuide(true);
      return;
    }
    setBusySync(true);
    setBanner(null);
    try {
      const controller = new AbortController();
      syncRequest.current = controller;
      const res = await api.syncWatchlistCodes(activeWatchlistId, codes, forceRefresh, controller.signal, false);
      if (controller.signal.aborted) return;
      await refreshAll();
      if (res.pausedByRateLimit) {
        setBanner({
          tone: "warn",
          text: res.errorMessage || "请求较频繁，已暂停同步，请稍后再试。",
        });
      } else if (res.cancelled) {
        setBanner({ tone: "warn", text: `已停止同步（已完成 ${res.processed}/${res.total} 门）。` });
      } else if (res.errorMessage) {
        setBanner({ tone: "bad", text: res.errorMessage });
      } else {
        setBanner({
          tone: "ok",
          text:
            res.processed > 0
              ? `已更新 ${res.processed} 门课评分`
              : "评分已是最新",
        });
      }
    } catch (e) {
      setBanner({ tone: "bad", text: extractErrorMessage(e) });
    } finally {
      setBusySync(false);
    }
  };

  const runFetchReviews = async (courseIds: number[]) => {
    if (courseIds.length === 0) return;
    if (!hasJcourseKey) {
      setShowKeyGuide(true);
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
      await refreshAll();
    } catch (e) {
      setBanner({ tone: "bad", text: extractErrorMessage(e) });
    }
  };

  const handlePickClass = async (code: string, jxbId: string | null) => {
    if (!activeWatchlistId || !schedule?.termId) return;
    try {
      await api.setWatchlistPick(activeWatchlistId, code, schedule.termId, jxbId);
      await queryClient.invalidateQueries({ queryKey: ["watchlist-schedule"] });
    } catch (e) {
      setBanner({ tone: "bad", text: extractErrorMessage(e) });
    }
  };

  const handleRemoveCode = async (code: string, removedCourseIds?: number[]) => {
    if (!activeWatchlistId) return;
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
    } catch (e) {
      setBanner({ tone: "bad", text: extractErrorMessage(e) });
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
      {/* Responsive Toolbar */}
      <div className="flex flex-col gap-2.5 xl:flex-row xl:items-center xl:justify-between">
        <div className="flex items-center justify-between gap-2 min-w-0 shrink-0">
          {detail && detail.totalCodes > 0 ? (
            <SegmentedControl
              value={viewMode}
              onChange={setViewMode}
              options={[
                { value: "grid", label: "周课表", icon: Calendar },
                { value: "list", label: "课程列表", icon: List },
              ]}
            />
          ) : (
            <span className="text-xs text-muted">
              {detail ? `${detail.name}` : "加载中…"}
            </span>
          )}
          <Button
            variant="primary"
            size="sm"
            className="xl:hidden shrink-0"
            onMouseEnter={() => void loadImportWatchlistDialog()}
            onFocus={() => void loadImportWatchlistDialog()}
            onClick={() => openImportDialog("catalog")}
          >
            <Upload className="h-3.5 w-3.5" />
            导入课表
          </Button>
        </div>

        <div className="flex min-w-0 flex-wrap items-center gap-2 xl:flex-nowrap xl:shrink-0">
          <Button
            variant="primary"
            className="hidden xl:inline-flex shrink-0"
            onMouseEnter={() => void loadImportWatchlistDialog()}
            onFocus={() => void loadImportWatchlistDialog()}
            onClick={() => openImportDialog("catalog")}
          >
            <Upload className="h-3.5 w-3.5" />
            导入课表
          </Button>
          <Button
            variant="outline"
            className="shrink-0"
            onMouseEnter={() => void loadScheduleToolsModal()}
            onFocus={() => void loadScheduleToolsModal()}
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
          <Button
            variant="outline"
            className="shrink-0"
            onMouseEnter={() => void loadScheduleToolsModal()}
            onFocus={() => void loadScheduleToolsModal()}
            onClick={() => {
              setToolsTab("smart_pick");
              setToolsCategory("__PE__");
              setToolsSlotFilter(null);
              setToolsOpen(true);
            }}
          >
            选体育课
          </Button>
          <Button
            variant="outline"
            className="shrink-0"
            disabled={recovering || isSyncRunning || !detail || detail.totalCodes === 0}
            onClick={() => runSyncCodes(null, false)}
          >
            <RefreshCw className={cn("h-3.5 w-3.5", (isSyncRunning || recovering) && "animate-spin")} />
            {recovering ? "恢复中…" : "同步评分"}
          </Button>
          <Button
            variant="outline"
            className="shrink-0"
            disabled={allCourseIds.length === 0}
            onMouseEnter={() => void loadExportDialog()}
            onFocus={() => void loadExportDialog()}
            onClick={() => {
              setExportInitialTab("ai_pack");
              setExportOpen(true);
            }}
          >
            <Bot className="h-3.5 w-3.5 text-accent" />
            AI 选课包
          </Button>
          <TimetableExportButtons
            key={`${activeWatchlistId}-${schedule?.termId ?? ""}`}
            plan={detail?.name || "选课方案"}
            schedule={schedule ?? null}
            canExportExcel={desktop ? allCourseIds.length > 0 : !!detail?.totalCodes}
            onOpenExcel={() => {
              setExportInitialTab("excel");
              setExportOpen(true);
            }}
          />
        </div>
      </div>

      {showKeyGuide && !hasJcourseKey && <CommunityKeyGuide onOpenSettings={onOpenSettings} />}

      {/* Sync Progress */}
      {syncProgress && syncProgress.status === "running" && (
        <Card className="border-accent/25 px-4 py-3">
          <div className="flex items-center justify-between gap-3 text-xs">
            <div className="flex items-center gap-2 font-medium text-foreground">
              <Loader2 className="h-3.5 w-3.5 animate-spin text-accent" />
              <span>
                {syncProgress.phase === "codes" ? "正在获取老师评分" : "正在加载课程评价"}：
                <span className="font-mono text-accent">{syncProgress.label}</span>
              </span>
              <span className="font-mono text-muted">
                {syncProgress.current} / {syncProgress.total}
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

      {/* Welcome Empty State */}
      {detail && detail.totalCodes === 0 && (
        <Card className="mx-auto mt-6 max-w-2xl p-8 view-enter">
          <div className="text-center">
            <div className="mx-auto flex h-12 w-12 items-center justify-center rounded-2xl bg-accent-soft text-accent">
              <GraduationCap className="h-6 w-6" />
            </div>
            <h2 className="mt-4 text-base font-semibold text-foreground">
              欢迎使用源课，先导入你的本学期课表
            </h2>
            <p className="mt-1.5 text-xs leading-relaxed text-muted">
              选好专业，把本学期的课程加入课表。
            </p>
          </div>

          <div className="mt-6 grid grid-cols-1 gap-2.5 sm:grid-cols-2">
            <button
              type="button"
              onClick={() => openImportDialog("catalog", true)}
              className="group relative flex flex-col items-start gap-1 rounded-xl border border-accent/40 bg-accent-soft/45 p-4 text-left transition-[background-color,border-color,transform] duration-150 hover:-translate-y-0.5 hover:border-accent hover:bg-accent-soft/75 cursor-pointer shadow-[inset_0_1px_0_rgba(255,255,255,0.22)]"
            >
              <div className="flex w-full items-center justify-between gap-2">
                <div className="flex items-center gap-2 text-xs font-semibold text-accent">
                  <GraduationCap className="h-4 w-4" />
                  按专业一键载入（推荐）
                </div>
                <span className="font-mono text-[10px] font-semibold text-accent/60">01</span>
              </div>
              <p className="text-[11.5px] leading-relaxed text-secondary">
                选择你的学院与专业，查看本学期的推荐课表
              </p>
            </button>

            {desktop && (
              <button
                type="button"
                onClick={() => openImportDialog("jw")}
                className="group relative flex flex-col items-start gap-1 rounded-xl border border-border bg-surface-subtle/50 p-4 text-left transition-[background-color,border-color,transform] duration-150 hover:-translate-y-0.5 hover:border-accent/40 hover:bg-surface-subtle cursor-pointer"
              >
                <div className="flex w-full items-center justify-between gap-2">
                  <div className="flex items-center gap-2 text-xs font-semibold text-foreground">
                    <Upload className="h-4 w-4 text-accent" />
                    从交大教务系统读取
                  </div>
                  <span className="font-mono text-[10px] font-semibold text-muted/60">02</span>
                </div>
                <p className="text-[11.5px] leading-relaxed text-muted">
                  在内置教务窗口中打开已选或推荐课表，一键读取全部课号
                </p>
              </button>
            )}

            <button
              type="button"
              onClick={() => openImportDialog("paste")}
              className="group relative flex flex-col items-start gap-1 rounded-xl border border-border bg-surface-subtle/50 p-4 text-left transition-[background-color,border-color,transform] duration-150 hover:-translate-y-0.5 hover:border-accent/40 hover:bg-surface-subtle cursor-pointer"
            >
              <div className="flex w-full items-center justify-between gap-2">
                <div className="flex items-center gap-2 text-xs font-semibold text-foreground">
                  <List className="h-4 w-4 text-accent" />
                  {desktop ? "粘贴课表文本 / 导入文件" : "粘贴课号"}
                </div>
                <span className="font-mono text-[10px] font-semibold text-muted/60">{desktop ? "03" : "02"}</span>
              </div>
              <p className="text-[11.5px] leading-relaxed text-muted">
                {desktop ? "直接粘贴整段课表文字，或导入教务导出的 .xlsx / .csv 文件" : "粘贴课号或包含课号的课表文本"}
              </p>
            </button>

            <button
              type="button"
              onClick={onGoSearch}
              className="group relative flex flex-col items-start gap-1 rounded-xl border border-border bg-surface-subtle/50 p-4 text-left transition-[background-color,border-color,transform] duration-150 hover:-translate-y-0.5 hover:border-accent/40 hover:bg-surface-subtle cursor-pointer"
            >
              <div className="flex w-full items-center justify-between gap-2">
                <div className="flex items-center gap-2 text-xs font-semibold text-foreground">
                  <Search className="h-4 w-4 text-accent" />
                  浏览全校开课与自由检索
                </div>
                <span className="font-mono text-[10px] font-semibold text-muted/60">{desktop ? "04" : "03"}</span>
              </div>
              <p className="text-[11.5px] leading-relaxed text-muted">
                按课号、课名、院系或教师搜索全校课程并逐门加入方案
              </p>
            </button>
          </div>
        </Card>
      )}

      {/* VIEW 1: Weekly Timetable Grid */}
      {detail && detail.totalCodes > 0 && viewMode === "grid" && (
        <div key="view-grid" className="view-enter">
          {schedule ? (
            <LazyRegion fallback={<p role="status" className="text-sm text-muted">正在打开周课表…</p>}>
              <WeeklyTimetable
                key={detail.id}
                schedule={schedule}
                onPickClass={handlePickClass}
                onToggleStar={handleToggleStar}
                onOpenCourse={onOpenCourse}
                onOpenTeacher={onOpenTeacher}
                onBrowseSlot={(day, period) => {
                  setToolsTab("smart_pick");
                  setToolsCategory("");
                  setToolsSlotFilter({ day, period });
                  setToolsOpen(true);
                }}
                onCompareCourses={onCompareCourses}
                onRemoveCode={(code) => handleRemoveCode(code)}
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

      {/* Floating selection bar */}
      {selectedCourses.length > 0 && (
        <div className="view-enter fixed bottom-18 md:bottom-5 left-1/2 z-35 flex max-w-[calc(100vw-1.5rem)] -translate-x-1/2 flex-wrap items-center justify-center gap-1.5 md:gap-2 rounded-2xl border border-border bg-surface px-3 md:px-4 py-2 shadow-[0_12px_36px_rgba(0,0,0,0.2)]">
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
            <LazyOverlay>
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
                onImported={async (addedCodes, autoSync) => {
                  // The import dialog already lets the student choose whether to fetch ratings.
                  queryClient.setQueryData([...ratingRecoveryKey, activeWatchlistId], true);
                  await refreshAll();
                  if (hasJcourseKey && autoSync && addedCodes.length > 0) {
                    runSyncCodes(addedCodes, false);
                  }
                }}
              />
            </LazyOverlay>
          )}
          {exportOpen && (
            <LazyOverlay>
              <ExportDialog
                open
                onClose={() => setExportOpen(false)}
                watchlistId={activeWatchlistId}
                watchlistName={detail.name}
                selectedCourseIds={selectedCourses.map((c) => c.id)}
                allCourseIds={allCourseIds}
                selectedCourseCodeCount={selectedCourseCodeCount}
                allCourseCodeCount={desktop ? allCourseCodeCount : detail.totalCodes}
                initialTab={exportInitialTab}
              />
            </LazyOverlay>
          )}
          {toolsOpen && (
            <LazyOverlay>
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
        </>
      )}
    </div>
  );
}
