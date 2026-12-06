import React from "react";
import { LazyOverlay } from "@/components/LazyOverlay";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import {
  AlertTriangle,
  ArrowRightLeft,
  ArrowUpCircle,
  BookMarked,
  Check,
  FolderKanban,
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
import { cn } from "@/lib/utils";
import { useWatchlistSchedule } from "@/lib/watchlistQueries";
import type { CourseItem, SyncProgressEvent, UpdateCheckResult } from "@/types/ipc";
import { WatchlistPage } from "@/pages/WatchlistPage";
import type { TeacherLookupTarget } from "@/components/TeacherProfileModal";
import { Button, Input, Modal, YuanKeLogo } from "@/components/ui/primitives";

const SearchPage = React.lazy(() =>
  import("@/pages/SearchPage").then(m => ({ default: m.SearchPage }))
);
const StarredPage = React.lazy(() =>
  import("@/pages/StarredPage").then(m => ({ default: m.StarredPage }))
);
const SettingsPage = React.lazy(() =>
  import("@/pages/SettingsPage").then(m => ({ default: m.SettingsPage }))
);
const CourseDetailDrawer = React.lazy(() =>
  import("@/components/CourseDetailDrawer").then(m => ({ default: m.CourseDetailDrawer }))
);
const CompareModal = React.lazy(() =>
  import("@/components/CompareModal").then(m => ({ default: m.CompareModal }))
);
const TeacherProfileModal = React.lazy(() =>
  import("@/components/TeacherProfileModal").then(m => ({ default: m.TeacherProfileModal }))
);
const SyncTransferModal = React.lazy(() =>
  import("@/components/SyncTransferModal").then(m => ({ default: m.SyncTransferModal }))
);

type NavTab = "watchlist" | "search" | "starred" | "settings";
const ACTIVE_WATCHLIST_KEY = "yuanke_active_watchlist_v1";

export default function App() {
  const queryClient = useQueryClient();
  const [tab, setTab] = React.useState<NavTab>("watchlist");
  const [dark, setDark] = React.useState(() => {
    if (typeof window === "undefined") return false;
    return window.matchMedia("(prefers-color-scheme: dark)").matches;
  });
  const [sidebarCollapsed, setSidebarCollapsed] = React.useState(false);
  const [activeWatchlistId, setActiveWatchlistId] = React.useState<string | null>(() => {
    try {
      return localStorage.getItem(ACTIVE_WATCHLIST_KEY);
    } catch {
      return null;
    }
  });
  const [detailCourseId, setDetailCourseId] = React.useState<number | null>(null);
  const [teacherTarget, setTeacherTarget] = React.useState<TeacherLookupTarget | null>(null);
  const [compareCourses, setCompareCourses] = React.useState<CourseItem[]>([]);
  const [syncProgress, setSyncProgress] = React.useState<SyncProgressEvent | null>(null);

  // Sidebar watchlist create / rename state
  const [creatingList, setCreatingList] = React.useState(false);
  const [newListName, setNewListName] = React.useState("");
  const [renamingId, setRenamingId] = React.useState<string | null>(null);
  const [renameText, setRenameText] = React.useState("");

  // Silent startup update check
  const [updateResult, setUpdateResult] = React.useState<UpdateCheckResult | null>(null);
  const [updateModalOpen, setUpdateModalOpen] = React.useState(false);

  // Zero-server cross-device sync modal
  const [syncModalOpen, setSyncModalOpen] = React.useState(false);
  const [initialSyncToken, setInitialSyncToken] = React.useState("");

  React.useEffect(() => {
    if (typeof window === "undefined") return;
    const match = (window.location.hash || "").match(/^#sync=(YKS1:.*)$/);
    if (match) {
      setInitialSyncToken(match[1]);
      setSyncModalOpen(true);
      try {
        window.history.replaceState(null, "", `${window.location.pathname}${window.location.search}`);
      } catch {
        // ignore history error
      }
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
    // Non-blocking silent check for GitHub Releases once on launch
    api
      .checkForUpdates()
      .then((res) => {
        if (res.hasUpdate) setUpdateResult(res);
      })
      .catch(() => {});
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

  const planLabel = (plan: { id: string; name: string; termId?: string | null }) =>
    watchlistsQuery.data?.some(w => w.id !== plan.id && w.name === plan.name)
      ? `${plan.name}（${plan.termId ? plan.termId.replace("_", " 第") + "学期" : "未选学期"}）` : plan.name;
  const activeWatchlist = watchlistsQuery.data?.find((w) => w.id === activeWatchlistId) ?? null;
  React.useEffect(() => {
    try {
      if (activeWatchlist) localStorage.setItem(ACTIVE_WATCHLIST_KEY, activeWatchlist.id);
      else if (watchlistsQuery.data?.length === 0) localStorage.removeItem(ACTIVE_WATCHLIST_KEY);
    } catch {
      // The plan can still be selected when storage is unavailable.
    }
  }, [activeWatchlist, watchlistsQuery.data]);

  const { catalogQuery, schedule } = useWatchlistSchedule(activeWatchlist);

  // Compute live sidebar plan stats (credits, picked courses, conflicts)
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
    return {
      totalCodes: activeWatchlist?.codeCount ?? 0,
      pickedCount,
      totalCredits,
      conflictCount,
    };
  }, [schedule, activeWatchlist?.codeCount]);

  const handleCreateWatchlist = async () => {
    const name = newListName.trim();
    if (!name) return;
    try {
      const created = await api.createWatchlist(name);
      setNewListName("");
      setCreatingList(false);
      await queryClient.invalidateQueries({ queryKey: ["watchlists"] });
      setActiveWatchlistId(created.id);
      setTab("watchlist");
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

  const hasJcourseKey = !!statusQuery.data?.jcourseKey.configured;
  const ratingStatus = isTauriRuntime()
    ? (hasJcourseKey ? statusQuery.data?.username || "已连接社区" : "评分已就绪")
    : hasJcourseKey ? "评分已就绪" : statusQuery.isPending ? "正在连接评分服务" : "评分服务暂不可用";
  const activeAiConfigured = !!aiConfigQuery.data?.providers.find(
    (p) => p.provider === aiConfigQuery.data?.activeProvider
  )?.keyStatus.configured;
  const starredCount = starredQuery.data?.length ?? 0;

  const pageTitle =
    tab === "watchlist"
      ? activeWatchlist?.name || "我的课表"
      : tab === "search"
        ? "选课检索"
        : tab === "starred"
          ? "意向星标"
          : "偏好设置";

  return (
    <div className="flex h-screen w-screen overflow-hidden bg-background text-foreground">
      {/* Native-Style Rich macOS Sidebar (collapsible on desktop, bottom tab bar on mobile) */}
      {!sidebarCollapsed && (
      <aside className="hidden md:flex w-58 shrink-0 flex-col border-r border-border bg-sidebar select-none">
        {/* Top macOS traffic-light drag bar */}
        <div data-tauri-drag-region className="h-10 shrink-0" />

        {/* Brand Header */}
        <div data-tauri-drag-region className="mb-4 flex items-center gap-2.5 px-4">
          <YuanKeLogo size={30} />
          <div className="min-w-0">
            <div className="truncate text-[14px] font-semibold tracking-tight text-foreground">
              源课
            </div>
            <div className="truncate text-[11px] text-muted">YuanKe</div>
          </div>
        </div>

        {/* Scrollable Sidebar Middle */}
        <div className="flex-1 overflow-y-auto px-2.5 space-y-5">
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
                dot: !hasJcourseKey,
              },
            ].map((item) => {
              const Icon = item.icon;
              const active = tab === item.id;
              return (
                <button
                  key={item.id}
                  type="button"
                  onClick={() => setTab(item.id)}
                  className={cn(
                    "flex w-full items-center justify-between rounded-lg px-2.5 py-2 text-[13px] font-medium transition-colors duration-150 cursor-pointer",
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
                  {item.dot && <span className="h-1.5 w-1.5 rounded-full bg-accent" />}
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
                return (
                  <div
                    key={w.id}
                    className={cn(
                      "group flex items-center justify-between rounded-lg px-2.5 py-1.5 text-xs transition-colors",
                      isActive && tab === "watchlist"
                        ? "bg-surface text-foreground font-medium shadow-[0_1px_2px_rgba(0,0,0,0.05)]"
                        : "text-secondary hover:bg-black/5 dark:hover:bg-white/5 hover:text-foreground"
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
                            setTab("watchlist");
                          }}
                          className="flex min-w-0 flex-1 items-center gap-2 text-left cursor-pointer"
                        >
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
                {!schedule?.catalogSynced && activeWatchlist?.termId ? (
                  <span className="text-muted">等待课程目录</span>
                ) : planStats.conflictCount > 0 ? (
                  <span className="inline-flex items-center gap-1 text-bad">
                    <AlertTriangle className="h-3 w-3" />
                    {planStats.conflictCount} 门课冲突
                  </span>
                ) : (
                  <span className="text-ok">无时间冲突</span>
                )}
              </div>
              <div className="grid grid-cols-2 gap-2">
                <div>
                  <div className="font-mono text-sm font-semibold text-foreground">
                    {planStats.totalCredits.toFixed(1)}
                  </div>
                  <div className="text-[10.5px] text-muted">已排学分</div>
                </div>
                <div>
                  <div className="font-mono text-sm font-semibold text-foreground">
                    {planStats.pickedCount}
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
          {updateResult?.hasUpdate && (
            <button
              type="button"
              onClick={() => setUpdateModalOpen(true)}
              className="flex w-full items-center justify-between rounded-lg bg-accent-soft px-2.5 py-1.5 text-xs font-medium text-accent hover:brightness-95 cursor-pointer transition-all"
            >
              <span className="flex items-center gap-1.5">
                <ArrowUpCircle className="h-3.5 w-3.5" />
                新版本 v{updateResult.latestVersion}
              </span>
              <span>查看</span>
            </button>
          )}

          <button
            type="button"
            onClick={() => setTab("settings")}
            className="flex w-full items-center justify-between rounded-lg px-2 py-1.5 text-xs text-secondary hover:bg-black/5 dark:hover:bg-white/5 cursor-pointer transition-colors"
          >
            <span className="flex items-center gap-2 truncate">
              <span
                className={cn(
                  "h-2 w-2 shrink-0 rounded-full",
                  hasJcourseKey ? "bg-ok" : "bg-accent"
                )}
              />
              <span className="truncate">
                {ratingStatus}
              </span>
            </span>
            <span className="font-mono text-[10.5px] text-muted">v0.3.0</span>
          </button>

          <button
            type="button"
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
        </div>
      </aside>
      )}

      {/* Main Content Stage */}
      <main className="flex min-w-0 flex-1 flex-col overflow-hidden bg-background">
        {/* Draggable macOS Title Bar / Mobile Header */}
        <header
          data-tauri-drag-region
          className="flex h-12 shrink-0 items-center justify-between border-b border-border bg-surface/75 px-3.5 md:px-5 backdrop-blur-md"
        >
          <div className="flex min-w-0 items-center gap-2">
            <button
              type="button"
              onClick={() => setSidebarCollapsed((v) => !v)}
              title={sidebarCollapsed ? "展开左侧边栏" : "收起左侧边栏以扩大课表视野"}
              className="hidden md:inline-flex rounded-lg p-1.5 text-secondary hover:bg-black/5 dark:hover:bg-white/10 hover:text-foreground transition-colors cursor-pointer"
            >
              {sidebarCollapsed ? (
                <PanelLeftOpen className="h-4 w-4" />
              ) : (
                <PanelLeftClose className="h-4 w-4" />
              )}
            </button>
            <div className="md:hidden shrink-0">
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
          {/* Mobile quick actions */}
          <div className="flex md:hidden shrink-0 items-center gap-1">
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

        {/* Scroll container with scrollbar-gutter: stable so content NEVER shifts horizontally */}
        <div className="stable-scroll flex-1 overflow-y-auto px-3.5 py-4 pb-20 md:px-6 md:py-5 md:pb-5">
          {tab === "watchlist" && (
            <WatchlistPage
              catalogQuery={catalogQuery}
              schedule={schedule}
              activeWatchlistId={activeWatchlist?.id ?? null}
              hasJcourseKey={hasJcourseKey}
              syncProgress={syncProgress}
              onOpenCourse={setDetailCourseId}
              onOpenTeacher={(name, teacherId) => setTeacherTarget({ name, teacherId })}
              onCompareCourses={setCompareCourses}
              onOpenSettings={() => setTab("settings")}
              onGoSearch={() => setTab("search")}
            />
          )}

          <React.Suspense fallback={<div role="status" className="min-h-full text-sm text-muted">正在打开页面…</div>}>
            {tab === "search" && (
              <SearchPage
                activeWatchlistId={activeWatchlist?.id ?? null}
                hasJcourseKey={hasJcourseKey}
                onOpenCourse={setDetailCourseId}
                onCompareCourses={setCompareCourses}
                onOpenSettings={() => setTab("settings")}
              />
            )}

            {tab === "starred" && (
              <StarredPage
                onOpenCourse={setDetailCourseId}
                onCompareCourses={setCompareCourses}
              />
            )}

            {tab === "settings" && <SettingsPage />}
          </React.Suspense>
        </div>

        {/* Mobile Bottom Tab Bar */}
        <nav
          aria-label="主导航"
          className="md:hidden fixed inset-x-0 bottom-0 z-30 flex items-center justify-around border-t border-border bg-surface/92 px-2 py-1.5 backdrop-blur-md pb-[max(0.375rem,env(safe-area-inset-bottom))]"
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
                onClick={() => setTab(item.id)}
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
        <LazyOverlay>
          <CourseDetailDrawer
            courseId={detailCourseId}
            onClose={() => setDetailCourseId(null)}
            onSelectCourse={setDetailCourseId}
            onOpenTeacher={(name, teacherId) => setTeacherTarget({ name, teacherId })}
            onCompareCourses={(list) => {
              setDetailCourseId(null);
              setCompareCourses(list);
            }}
            hasAiKey={activeAiConfigured}
            hasJcourseKey={hasJcourseKey}
            onOpenSettings={() => {
              setDetailCourseId(null);
              setTab("settings");
            }}
          />
        </LazyOverlay>
      )}

      {teacherTarget && (
        <LazyOverlay>
          <TeacherProfileModal
            target={teacherTarget}
            hasJcourseKey={hasJcourseKey}
            onClose={() => setTeacherTarget(null)}
            onOpenCourse={(id) => {
              setTeacherTarget(null);
              setDetailCourseId(id);
            }}
            onOpenSettings={() => {
              setTeacherTarget(null);
              setTab("settings");
            }}
          />
        </LazyOverlay>
      )}

      {compareCourses.length > 0 && (
        <LazyOverlay>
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
              setTab("settings");
            }}
          />
        </LazyOverlay>
      )}

      {syncModalOpen && (
        <LazyOverlay>
          <SyncTransferModal
            open
            initialToken={initialSyncToken}
            onClose={() => setSyncModalOpen(false)}
            onSynced={async () => {
              await Promise.all([
                queryClient.invalidateQueries({ queryKey: ["watchlists"] }),
                queryClient.invalidateQueries({ queryKey: ["watchlist-detail"] }),
                queryClient.invalidateQueries({ queryKey: ["watchlist-schedule"] }),
                queryClient.invalidateQueries({ queryKey: ["starred-courses"] }),
              ]);
            }}
          />
        </LazyOverlay>
      )}

      {/* Update Release Modal */}
      {updateResult && (
        <Modal
          open={updateModalOpen}
          onClose={() => setUpdateModalOpen(false)}
          title={`发现新版本 v${updateResult.latestVersion}`}
          subtitle={`当前版本 v${updateResult.currentVersion}`}
          maxWidth="max-w-lg"
          footer={
            <>
              <Button variant="ghost" onClick={() => setUpdateModalOpen(false)}>
                稍后再说
              </Button>
              <Button
                variant="primary"
                onClick={() => openExternalSafe(updateResult.releaseUrl)}
              >
                前往 GitHub 下载更新
              </Button>
            </>
          }
        >
          <div className="whitespace-pre-wrap text-xs leading-relaxed text-secondary">
            {updateResult.releaseNotes || "前往 GitHub Releases 查看更新内容并下载最新版安装包。"}
          </div>
        </Modal>
      )}
    </div>
  );
}
