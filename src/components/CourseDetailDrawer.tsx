import { useViewSignal } from "@/lib/useViewSignal";
import React from "react";
import { CommunityKeyGuide } from "@/components/CommunityKeyGuide";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import {
  AlertTriangle,
  Bot,
  Check,
  Copy,
  ExternalLink,
  GitCompare,
  Loader2,
  RefreshCw,
  Search,
  Sparkles,
  Star,
  ThumbsDown,
  ThumbsUp,
  X,
} from "lucide-react";
import {
  api,
  copyTextSafe,
  onAiChunk,
  openExternalSafe,
} from "@/lib/tauri";
import { extractCourseInsights } from "@/lib/courseInsights";
import { cn, extractErrorMessage, formatRelativeTime } from "@/lib/utils";
import type { CourseItem } from "@/types/ipc";
import { Badge, Button, Card, Input, Select, useOverlay } from "@/components/ui/primitives";
import { RatingBadge, RatingDistributionBars } from "@/components/RatingBadge";
import { MarkdownView } from "@/components/MarkdownView";

const TrendChart = React.lazy(() =>
  import("@/components/TrendChart").then(m => ({ default: m.TrendChart }))
);

const REVIEW_KEYWORDS = ["给分", "作业", "点名", "考勤", "考试", "开卷", "水"];

function HighlightText({ text, keyword }: { text: string; keyword: string }) {
  const q = keyword.trim();
  if (!q) return <>{text}</>;
  const escaped = q.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const parts = text.split(new RegExp(`(${escaped})`, "gi"));
  return (
    <>
      {parts.map((p, i) =>
        p.toLowerCase() === q.toLowerCase() ? (
          <mark
            key={i}
            className="rounded bg-warn-soft px-0.5 text-foreground font-medium"
          >
            {p}
          </mark>
        ) : (
          <React.Fragment key={i}>{p}</React.Fragment>
        )
      )}
    </>
  );
}

export function CourseDetailDrawer({
  courseId,
  onClose,
  onSelectCourse,
  onOpenTeacher,
  onCompareCourses,
  hasAiKey,
  hasJcourseKey = false,
  onOpenKeySettings,
  onOpenSettings,
}: {
  courseId: number | null;
  onClose: () => void;
  onSelectCourse: (id: number) => void;
  onOpenTeacher?: (name: string, teacherId?: number | null) => void;
  onCompareCourses: (courses: CourseItem[]) => void;
  hasAiKey: boolean;
  hasJcourseKey?: boolean;
  onOpenKeySettings: () => void;
  onOpenSettings: () => void;
}) {
  const viewSignal = useViewSignal();
  const queryClient = useQueryClient();
  const [sortBy, setSortBy] = React.useState<"likes" | "latest">("likes");
  const [starFilter, setStarFilter] = React.useState<"all" | "5" | "4" | "low">("all");
  const [semesterFilter, setSemesterFilter] = React.useState<string>("all");
  const [keyword, setKeyword] = React.useState("");

  const [aiContent, setAiContent] = React.useState("");
  const [aiModelLabel, setAiModelLabel] = React.useState<string | null>(null);
  const [aiSampleCount, setAiSampleCount] = React.useState<number | null>(null);
  const [aiFromCache, setAiFromCache] = React.useState(false);
  const [streaming, setStreaming] = React.useState(false);
  const [aiError, setAiError] = React.useState<string | null>(null);
  const [copiedPack, setCopiedPack] = React.useState(false);
  const [packBusy, setPackBusy] = React.useState(false);
  const [refreshing, setRefreshing] = React.useState(false);
  const [refreshError, setRefreshError] = React.useState<string | null>(null);
  const refreshRequest = React.useRef<AbortController | null>(null);
  React.useEffect(() => () => refreshRequest.current?.abort(), [courseId, hasJcourseKey]);
  const activeReqRef = React.useRef<string | null>(null);

  const { data: result, isLoading, isFetching, error, refetch } = useQuery({
    queryKey: ["course-detail", courseId],
    queryFn: async ({ signal }) => {
      const detail = await api.getCourseDetail(courseId!, false, signal);
      if (detail.course.starred) void queryClient.invalidateQueries({ queryKey: ["starred-courses"] });
      return detail;
    },
    enabled: courseId !== null && hasJcourseKey,
  });

  const data = hasJcourseKey ? result : undefined;

  React.useEffect(() => {
    activeReqRef.current = null;
    setStreaming(false);
    setAiError(null);
    setRefreshError(null);
    setSemesterFilter("all");
    setStarFilter("all");
    setKeyword("");
  }, [courseId]);

  React.useEffect(() => {
    if (data?.aiSummary) {
      setAiContent(data.aiSummary.content);
      setAiModelLabel(data.aiSummary.model);
      setAiSampleCount(data.aiSummary.sampleCount);
      setAiFromCache(true);
    } else if (!streaming) {
      setAiContent("");
      setAiModelLabel(null);
      setAiSampleCount(null);
      setAiFromCache(false);
    }
  }, [courseId, data?.aiSummary?.cacheKey]);

  React.useEffect(() => {
    if (courseId === null) return;
    let disposed = false;
    let unlisten: (() => void) | null = null;
    onAiChunk((chunk) => {
      if (disposed || chunk.requestId !== activeReqRef.current) return;
      if (chunk.error) {
        setAiError(chunk.error);
        setStreaming(false);
        return;
      }
      if (chunk.delta) {
        setAiContent((prev) => prev + chunk.delta);
      }
      if (chunk.done) {
        setStreaming(false);
      }
    }).then((fn) => {
      if (disposed) fn();
      else unlisten = fn;
    });
    return () => {
      disposed = true;
      unlisten?.();
    };
  }, [courseId]);

  const drawerRef = useOverlay(courseId !== null, onClose);

  const handleForceRefresh = async () => {
    if (!courseId || refreshing) return;
    const targetId = courseId;
    setRefreshing(true);
    setRefreshError(null);
    try {
      const controller = new AbortController();
      refreshRequest.current = controller;
      const fresh = await api.getCourseDetail(targetId, true, controller.signal);
      if (controller.signal.aborted) return;
      queryClient.setQueryData(["course-detail", targetId], fresh);
      queryClient.invalidateQueries({ queryKey: ["watchlist-detail"] });
      queryClient.invalidateQueries({ queryKey: ["watchlist-schedule"] });
      queryClient.invalidateQueries({ queryKey: ["starred-courses"] });
    } catch (e) {
      if (!refreshRequest.current?.signal.aborted) setRefreshError(extractErrorMessage(e));
    } finally {
      setRefreshing(false);
    }
  };

  const handleToggleStar = async () => {
    if (!courseId) return;
    try {
      const next = await api.toggleStarCourse(courseId);
      queryClient.setQueryData(["course-detail", courseId], (prev: typeof data) =>
        prev ? { ...prev, course: { ...prev.course, starred: next } } : prev
      );
      queryClient.invalidateQueries({ queryKey: ["watchlist-detail"] });
      queryClient.invalidateQueries({ queryKey: ["watchlist-schedule"] });
      queryClient.invalidateQueries({ queryKey: ["starred-courses"] });
    } catch {
      // ignore transient toggle error
    }
  };

  const handleSummarize = async (forceRefresh: boolean) => {
    if (!courseId) return;
    setAiError(null);
    setAiContent("");
    setStreaming(true);
    const reqId = `sum-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    activeReqRef.current = reqId;
    try {
      const rec = await api.summarizeCourseAi(reqId, courseId, forceRefresh, viewSignal.current);
      if (activeReqRef.current !== reqId) return;
      setAiContent(rec.content);
      setAiModelLabel(rec.model);
      setAiSampleCount(rec.sampleCount);
      setAiFromCache(rec.fromCache);
      queryClient.invalidateQueries({ queryKey: ["watchlist-detail"] });
    } catch (e) {
      if (activeReqRef.current !== reqId) return;
      setAiError(extractErrorMessage(e));
    } finally {
      if (activeReqRef.current === reqId) setStreaming(false);
    }
  };

  const handleCopyWebAiPack = async () => {
    if (!courseId || !data) return;
    setPackBusy(true);
    try {
      const pack = await api.generateAiChatPack({
        courseIds: [courseId],
        title: `${data.course.code} ${data.course.name}（${data.course.mainTeacher?.name || "未知教师"}）`,
        userPreference: "请总结这门课的优缺点、给分、工作量和适合人群",
        ensureReviews: false,
      }, viewSignal.current);
      viewSignal.current?.throwIfAborted();
      await copyTextSafe(pack.markdown);
      setCopiedPack(true);
      setTimeout(() => setCopiedPack(false), 2500);
    } catch (e) {
      setAiError(extractErrorMessage(e));
    } finally {
      setPackBusy(false);
    }
  };

  const insights = React.useMemo(() => {
    if (!data) return null;
    return extractCourseInsights(data.course, data.reviews, data.trends);
  }, [data]);



  const semesters = React.useMemo(() => {
    if (!data) return [];
    const set = new Set<string>();
    data.reviews.forEach((r) => {
      if (r.semester) set.add(r.semester);
    });
    return Array.from(set).sort().reverse();
  }, [data]);

  const filteredReviews = React.useMemo(() => {
    if (!data) return [];
    const kw = keyword.trim().toLowerCase();
    return [...data.reviews]
      .filter((r) => {
        if (semesterFilter !== "all" && r.semester !== semesterFilter) return false;
        if (starFilter === "5" && r.rating !== 5) return false;
        if (starFilter === "4" && r.rating !== 4) return false;
        if (starFilter === "low" && r.rating > 3) return false;
        if (
          kw &&
          !r.content.toLowerCase().includes(kw) &&
          !r.score.toLowerCase().includes(kw)
        ) {
          return false;
        }
        return true;
      })
      .sort((a, b) => {
        if (sortBy === "likes") {
          if (b.likeCount !== a.likeCount) return b.likeCount - a.likeCount;
          return b.createdAt.localeCompare(a.createdAt);
        }
        return b.createdAt.localeCompare(a.createdAt);
      });
  }, [data, semesterFilter, starFilter, sortBy, keyword]);

  if (courseId === null) return null;

  return (
    <div
      className="backdrop-enter fixed inset-0 z-40 flex justify-end bg-black/35 backdrop-blur-[2px]"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div ref={drawerRef} role="dialog" aria-modal="true" aria-label="课程详情" tabIndex={-1} className="drawer-enter flex h-full w-full max-w-3xl flex-col border-l border-border bg-background shadow-2xl">
        {/* Header */}
        <div className="flex shrink-0 flex-wrap items-start justify-between gap-2.5 border-b border-border bg-surface px-4 py-3 md:px-6 md:py-4">
          <div className="min-w-[min(12rem,100%)] flex-1">
            {data ? (
              <>
                <div className="flex flex-wrap items-center gap-1.5">
                  <Badge tone="accent" className="font-mono">
                    {data.course.code}
                  </Badge>
                  <Badge tone="neutral">{data.course.credit} 学分</Badge>
                  {data.course.department && <Badge tone="neutral">{data.course.department}</Badge>}
                  {data.course.lastSemester && (
                    <span className="text-xs text-muted">最近开课 {data.course.lastSemester}</span>
                  )}
                </div>
                <h2 className="mt-1.5 text-[16px] md:text-[17px] font-semibold leading-snug tracking-tight text-foreground break-words text-balance">
                  {data.course.name}
                </h2>
                <div className="mt-0.5 text-xs md:text-[13px] text-secondary">
                  {onOpenTeacher && data.course.mainTeacher?.name ? (
                    <button
                      type="button"
                      onClick={() =>
                        onOpenTeacher(data.course.mainTeacher!.name, data.course.mainTeacher!.id)
                      }
                      title="查看该老师全部历史课程评分"
                      className="text-left font-normal text-secondary hover:text-accent hover:underline cursor-pointer"
                    >
                      {data.course.mainTeacher.name}
                      {data.course.mainTeacher.title ? ` · ${data.course.mainTeacher.title}` : ""}
                    </button>
                  ) : (
                    <span>
                      {data.course.mainTeacher?.name || "未知教师"}
                      {data.course.mainTeacher?.title ? ` · ${data.course.mainTeacher.title}` : ""}
                    </span>
                  )}
                </div>
              </>
            ) : (
              <h2 className="text-[15px] font-semibold text-foreground">{isLoading ? "正在加载课程详情…" : "课程详情"}</h2>
            )}
          </div>

          <div className="flex shrink-0 items-center gap-1.5">
            {data && (
              <>
                <Button
                  variant="ghost"
                  size="icon"
                  onClick={handleToggleStar}
                  title={data.course.starred ? "取消星标" : "标星收藏"}
                >
                  <Star
                    className={cn(
                      "h-4 w-4",
                      data.course.starred ? "fill-warn text-warn" : "text-muted"
                    )}
                  />
                </Button>
                <Button
                  variant="ghost"
                  size="sm"
                  onClick={() => openExternalSafe(`https://course.sjtu.plus/course/${data.course.id}`)}
                >
                  <ExternalLink className="h-3.5 w-3.5" />
                  原站
                </Button>
                <Button
                  variant="outline"
                  size="sm"
                  disabled={isFetching || refreshing}
                  onClick={handleForceRefresh}
                >
                  <RefreshCw className={cn("h-3.5 w-3.5", (isFetching || refreshing) && "animate-spin")} />
                  刷新
                </Button>
              </>
            )}
            <Button variant="ghost" size="icon" onClick={onClose} aria-label="关闭">
              <X className="h-4 w-4" />
            </Button>
          </div>
        </div>

        {/* Body */}
        <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain px-4 py-4 md:px-6 md:py-5 space-y-5">
          {!hasJcourseKey && <CommunityKeyGuide onOpenSettings={onOpenKeySettings} courseId={courseId} />}
          {isLoading && (
            <div className="flex h-64 flex-col items-center justify-center gap-2 text-xs text-muted">
              <Loader2 className="h-5 w-5 animate-spin text-accent" />
              正在加载评分与学生评价…
            </div>
          )}

          {hasJcourseKey && error && (
            <Card className="border-bad/30 bg-bad-soft/40 p-4 text-xs text-bad">
              <p className="font-semibold">加载失败：{extractErrorMessage(error)}</p>
              <Button variant="outline" size="sm" className="mt-2" onClick={() => refetch()}>
                重试
              </Button>
            </Card>
          )}

          {hasJcourseKey && (refreshError || data?.reviewError) && (
            <div className="rounded-lg border border-bad/30 bg-bad-soft px-3 py-2 text-xs text-bad">
              评价暂未更新：{refreshError || data?.reviewError}
            </div>
          )}

          {data && (
            <>
              {/* Rating + Trend */}
              <div className="grid grid-cols-1 gap-4 md:grid-cols-2">
                <Card className="p-4">
                  <div className="mb-3 flex items-baseline gap-2.5">
                    <RatingBadge
                      score={data.course.rating.score}
                      count={data.course.rating.count}
                      size="lg"
                    />
                    <div>
                      <div className="text-xs font-medium text-foreground">
                        均分 {data.course.rating.count > 0 ? data.course.rating.avg.toFixed(2) : "—"}
                      </div>
                      <div className="text-[11px] text-muted">
                        共 {data.course.rating.count} 条评分 · 更新于{" "}
                        {formatRelativeTime(data.course.reviewsFetchedAt || data.course.detailFetchedAt)}
                      </div>
                    </div>
                  </div>
                  <RatingDistributionBars rating={data.course.rating} />
                </Card>

                <Card className="p-4">
                  <div className="mb-2 flex items-center justify-between">
                    <h3 className="text-xs font-semibold text-foreground">学期评分趋势</h3>
                    <span className="text-[11px] text-muted">
                      {data.trends.length > 0 ? `${data.trends.length} 个学期` : ""}
                    </span>
                  </div>
                  {data.trends.length === 0 ? (
                    <div className="grid h-36 place-items-center rounded-xl border border-dashed border-border text-xs text-muted">
                      暂无学期评分趋势数据
                    </div>
                  ) : (
                    <React.Suspense fallback={<div role="status" className="grid h-44 place-items-center text-xs text-muted">正在绘制评分趋势…</div>}>
                      <TrendChart trends={data.trends} />
                    </React.Suspense>
                  )}
                </Card>
              </div>

              {/* Structured Course Insights & Recent Change Alert */}
              {insights && (insights.badges.length > 0 || insights.recentAlert) && (
                <Card className="p-4 space-y-2.5">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <span className="text-xs font-semibold text-foreground">课程速览标签</span>
                    <span className="text-[11px] text-muted">
                      由过往点评自动归纳，仅供参考
                    </span>
                  </div>
                  {insights.badges.length > 0 && (
                    <div className="flex flex-wrap gap-2">
                      {insights.badges.map((b) => (
                        <div
                          key={b.label}
                          title={b.detail}
                          className="inline-flex items-center gap-1.5 rounded-lg border border-border bg-surface-subtle/60 px-2.5 py-1 text-xs"
                        >
                          <span className="text-muted">{b.label}</span>
                          <Badge tone={b.tone}>{b.value}</Badge>
                        </div>
                      ))}
                    </div>
                  )}
                  {insights.recentAlert && (
                    <div className="flex items-start gap-2 rounded-lg border border-warn/30 bg-warn-soft/50 px-3 py-2 text-xs text-warn">
                      <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                      <span>{insights.recentAlert}</span>
                    </div>
                  )}
                </Card>
              )}

              {/* Same-code teachers switcher */}
              {(() => {
                const otherTeachers = data.sameCodeCourses.filter((c) => c.id !== data.course.id);
                if (otherTeachers.length === 0) return null;
                const allTeachers = [data.course, ...otherTeachers].sort(
                  (a, b) => b.rating.score - a.rating.score
                );
                return (
                  <Card className="p-3.5">
                    <div className="mb-2 flex items-center justify-between gap-2">
                      <span className="text-xs font-semibold text-foreground">
                        同课其他老师（共 {allTeachers.length} 位）
                      </span>
                      <Button
                        variant="outline"
                        size="sm"
                        onClick={event => {
                          event.currentTarget.focus({ preventScroll: true });
                          onCompareCourses(allTeachers.slice(0, 8));
                        }}
                      >
                        <GitCompare className="h-3.5 w-3.5 text-accent" />
                        横向对比
                      </Button>
                    </div>
                    <div className="flex flex-wrap gap-1.5">
                      {allTeachers.map((item) => {
                        const active = item.id === data.course.id;
                        return (
                          <button
                            key={item.id}
                            type="button"
                            onClick={() => !active && onSelectCourse(item.id)}
                            className={cn(
                              "inline-flex items-center gap-1.5 rounded-lg border px-2.5 py-1 text-xs transition-all cursor-pointer",
                              active
                                ? "border-accent bg-accent-soft text-accent font-semibold"
                                : "border-border bg-surface-subtle/50 text-secondary hover:border-accent/40 hover:text-foreground"
                            )}
                          >
                            <span>{item.mainTeacher?.name || "未知"}</span>
                            <span className="font-mono text-[11px] opacity-80">
                              {item.rating.count > 0 ? item.rating.score.toFixed(1) : "—"}
                            </span>
                          </button>
                        );
                      })}
                    </div>
                  </Card>
                );
              })()}

              {/* AI Summary card */}
              <Card className="overflow-hidden">
                <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border bg-surface-subtle/40 px-4 py-3">
                  <div className="flex items-center gap-2">
                    <Sparkles className="h-4 w-4 text-accent" />
                    <span className="text-[13.5px] font-semibold text-foreground">AI 评价总结</span>
                    {aiModelLabel && (
                      <Badge tone="neutral">
                        {aiModelLabel}
                        {aiSampleCount !== null ? ` · ${aiSampleCount} 条样本` : ""}
                        {aiFromCache ? " · 已缓存" : ""}
                      </Badge>
                    )}
                  </div>
                  <div className="flex items-center gap-1.5">
                    <Button
                      variant="outline"
                      size="sm"
                      disabled={packBusy || data.reviews.length === 0}
                      onClick={handleCopyWebAiPack}
                    >
                      {packBusy ? (
                        <Loader2 className="h-3.5 w-3.5 animate-spin" />
                      ) : copiedPack ? (
                        <Check className="h-3.5 w-3.5 text-ok" />
                      ) : (
                        <Copy className="h-3.5 w-3.5" />
                      )}
                      {copiedPack ? "已复制" : "复制给网页 AI"}
                    </Button>
                    {hasAiKey ? (
                      <>
                        {aiContent && (
                          <Button
                            variant="ghost"
                            size="sm"
                            disabled={streaming}
                            onClick={() => handleSummarize(true)}
                          >
                            <RefreshCw className="h-3.5 w-3.5" />
                            重新生成
                          </Button>
                        )}
                        <Button
                          variant="primary"
                          size="sm"
                          disabled={streaming || data.reviews.length === 0}
                          onClick={() => handleSummarize(false)}
                        >
                          {streaming ? (
                            <Loader2 className="h-3.5 w-3.5 animate-spin" />
                          ) : (
                            <Bot className="h-3.5 w-3.5" />
                          )}
                          {streaming ? "生成中…" : aiContent ? "刷新" : "生成总结"}
                        </Button>
                      </>
                    ) : (
                      <Button variant="ghost" size="sm" onClick={onOpenSettings}>
                        配置 AI
                      </Button>
                    )}
                  </div>
                </div>

                <div className="p-4">
                  {data.reviews.length === 0 ? (
                    <p className="text-xs text-muted">
                      有学生评价后可生成总结。
                    </p>
                  ) : aiContent ? (
                    <MarkdownView content={aiContent} />
                  ) : (
                    <p className="text-xs text-muted leading-relaxed">
                      点右上角「复制给 AI」，发给 DeepSeek、豆包、Kimi 等帮你分析给分和作业量。
                    </p>
                  )}
                  {aiError && (
                    <div className="mt-2.5 rounded-lg border border-bad/30 bg-bad-soft px-3 py-2 text-xs text-bad">
                      {aiError}
                    </div>
                  )}
                </div>
              </Card>

              {/* Reviews section with Keyword Search */}
              <div className="space-y-3">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <h3 className="text-sm font-semibold text-foreground">
                    学生评价{data.reviews.length > 0 && `（${filteredReviews.length} / ${data.reviews.length}）`}
                  </h3>
                  {data.reviews.length > 0 && (
                    <div className="flex flex-wrap items-center gap-2">
                      <Select
                        value={semesterFilter}
                        onChange={(e) => setSemesterFilter(e.target.value)}
                        className="h-7.5 text-xs"
                      >
                        <option value="all">全部学期</option>
                        {semesters.map((s) => (
                          <option key={s} value={s}>
                            {s}
                          </option>
                        ))}
                      </Select>

                      <div className="flex rounded-lg border border-border bg-surface p-0.5 text-xs">
                        {[
                          { id: "all" as const, label: "全部" },
                          { id: "5" as const, label: "5★" },
                          { id: "4" as const, label: "4★" },
                          { id: "low" as const, label: "≤3★" },
                        ].map((f) => (
                          <button
                            key={f.id}
                            type="button"
                            onClick={() => setStarFilter(f.id)}
                            className={cn(
                              "rounded-md px-2 py-0.5 cursor-pointer transition-colors",
                              starFilter === f.id
                                ? "bg-accent text-white font-medium"
                                : "text-secondary hover:text-foreground"
                            )}
                          >
                            {f.label}
                          </button>
                        ))}
                      </div>

                      <div className="flex rounded-lg border border-border bg-surface p-0.5 text-xs">
                        <button
                          type="button"
                          onClick={() => setSortBy("likes")}
                          className={cn(
                            "rounded-md px-2 py-0.5 cursor-pointer",
                            sortBy === "likes" ? "bg-surface-subtle font-medium text-foreground" : "text-muted"
                          )}
                        >
                          最有用
                        </button>
                        <button
                          type="button"
                          onClick={() => setSortBy("latest")}
                          className={cn(
                            "rounded-md px-2 py-0.5 cursor-pointer",
                            sortBy === "latest" ? "bg-surface-subtle font-medium text-foreground" : "text-muted"
                          )}
                        >
                          最新
                        </button>
                      </div>
                    </div>
                  )}
                </div>

                {/* Keyword search + quick chips */}
                {data.reviews.length > 0 && (
                  <div className="flex flex-wrap items-center gap-2">
                    <div className="relative flex-1 min-w-[180px]">
                      <Search className="pointer-events-none absolute left-2.5 top-2.5 h-3.5 w-3.5 text-muted" />
                      <Input
                        value={keyword}
                        onChange={(e) => setKeyword(e.target.value)}
                        placeholder="搜索评价关键词（如 给分、点名、作业、期中）…"
                        className="h-8 pl-8 text-xs"
                      />
                    </div>
                    <div className="flex flex-wrap items-center gap-1">
                      {REVIEW_KEYWORDS.map((kw) => {
                        const active = keyword === kw;
                        return (
                          <button
                            key={kw}
                            type="button"
                            onClick={() => setKeyword(active ? "" : kw)}
                            className={cn(
                              "rounded-md border px-2 py-1 text-[11px] cursor-pointer transition-colors",
                              active
                                ? "border-accent bg-accent-soft text-accent font-medium"
                                : "border-border bg-surface text-secondary hover:text-foreground"
                            )}
                          >
                            {kw}
                          </button>
                        );
                      })}
                    </div>
                  </div>
                )}

                {filteredReviews.length === 0 ? (
                    <Card className="p-8 text-center text-xs text-muted">
                      {data.reviews.length > 0 ? "当前筛选条件下暂无评价" : "暂无学生评价"}
                    </Card>
                ) : (
                  <div className="space-y-2.5">
                    {filteredReviews.map((rev) => (
                      <Card key={rev.id} className="p-4">
                        <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
                          <div className="flex flex-wrap items-center gap-1.5">
                            <RatingBadge score={rev.rating} count={1} size="sm" />
                            {rev.semester && <Badge tone="neutral">{rev.semester}</Badge>}
                            {rev.score && (
                              <Badge tone="accent" className="font-mono">
                                成绩 {rev.score}
                              </Badge>
                            )}
                          </div>
                          <div className="flex items-center gap-3 text-xs text-muted">
                            <span className="inline-flex items-center gap-1">
                              <ThumbsUp className="h-3 w-3" />
                              {rev.likeCount}
                            </span>
                            {rev.dislikeCount > 0 && (
                              <span className="inline-flex items-center gap-1">
                                <ThumbsDown className="h-3 w-3" />
                                {rev.dislikeCount}
                              </span>
                            )}
                            <span>{rev.createdAt.slice(0, 10)}</span>
                          </div>
                        </div>
                        <p className="whitespace-pre-wrap text-[13px] leading-relaxed text-foreground/90">
                          <HighlightText text={rev.content} keyword={keyword} />
                        </p>
                        {rev.moderatorRemark && (
                          <div className="mt-2.5 rounded-lg bg-warn-soft/50 px-3 py-1.5 text-xs text-warn">
                            备注：{rev.moderatorRemark}
                          </div>
                        )}
                      </Card>
                    ))}
                  </div>
                )}
              </div>
            </>
          )}
        </div>
      </div>
    </div>
  );
}
