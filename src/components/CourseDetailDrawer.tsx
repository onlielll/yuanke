import { useViewSignal } from "@/lib/useViewSignal";
import React from "react";
import { CommunityKeyGuide } from "@/components/CommunityKeyGuide";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import {
  AlertTriangle,
  ArrowLeft,
  Bot,
  Check,
  ChevronDown,
  ChevronRight,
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
  User,
  X,
} from "lucide-react";
import {
  api,
  copyTextSafe,
  onAiChunk,
  openExternalSafe,
} from "@/lib/tauri";
import { extractCourseInsights } from "@/lib/courseInsights";
import { LOW_REVIEW_THRESHOLD, summarizeOtherTeacherCourses } from "@/lib/teacherReference";
import { cn, extractErrorMessage, formatRelativeTime } from "@/lib/utils";
import type {
  CourseDetailPayload,
  CourseItem,
  ReviewItem,
  WatchlistDetail,
  WatchlistSchedulePayload,
} from "@/types/ipc";
import { Badge, Button, Card, Input, Select, useOverlay } from "@/components/ui/primitives";
import { LazyRegion } from "@/components/LazyOverlay";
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
  backCourseLabel = null,
  onClose,
  onSelectCourse,
  onJumpOtherCourse,
  onReturnPreviousCourse,
  onOpenTeacher,
  onCompareCourses,
  hasAiKey,
  hasJcourseKey = false,
  onOpenKeySettings,
  onOpenSettings,
}: {
  courseId: number | null;
  backCourseLabel?: string | null;
  onClose: () => void;
  onSelectCourse: (id: number) => void;
  onJumpOtherCourse?: (targetId: number, currentLabel: string) => void;
  onReturnPreviousCourse?: () => void;
  onOpenTeacher?: (name: string, teacherId?: number | null, department?: string | null) => void;
  onCompareCourses: (courses: CourseItem[]) => void;
  hasAiKey: boolean;
  hasJcourseKey?: boolean;
  onOpenKeySettings: () => void;
  onOpenSettings: () => void;
}) {
  const viewSignal = useViewSignal();
  const queryClient = useQueryClient();
  const [sortBy, setSortBy] = React.useState<"likes" | "latest">("likes");
  const [pendingSort, setPendingSort] = React.useState<"likes" | "latest" | null>(null);
  const [starFilter, setStarFilter] = React.useState<"all" | "5" | "4" | "low">("all");
  const [semesterFilter, setSemesterFilter] = React.useState<string>("all");
  const [keyword, setKeyword] = React.useState("");
  const [pagedReviews, setPagedReviews] = React.useState<ReviewItem[] | null>(null);
  const [reviewPage, setReviewPage] = React.useState(1);
  const [hasMoreReviews, setHasMoreReviews] = React.useState(false);
  const [reviewsTotal, setReviewsTotal] = React.useState<number | null>(null);
  const [loadingReviewsPage, setLoadingReviewsPage] = React.useState(false);
  const [reviewsPageError, setReviewsPageError] = React.useState<string | null>(null);
  const reviewsPageReqRef = React.useRef<AbortController | null>(null);

  const [aiContent, setAiContent] = React.useState("");
  const [otherCoursesExpanded, setOtherCoursesExpanded] = React.useState(false);
  const [showAllOtherCourses, setShowAllOtherCourses] = React.useState(false);

  React.useEffect(() => {
    setOtherCoursesExpanded(false);
    setShowAllOtherCourses(false);
  }, [courseId]);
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

  const placeholderPayload = React.useMemo<CourseDetailPayload | undefined>(() => {
    if (courseId === null || !hasJcourseKey) return undefined;
    let found: CourseItem | null = null;
    const sameCode: CourseItem[] = [];
    for (const [, sched] of queryClient.getQueriesData<WatchlistSchedulePayload>({
      queryKey: ["watchlist-schedule"],
    })) {
      if (!sched) continue;
      for (const entry of sched.entries) {
        const match = entry.allCachedCourses.find((c) => c.id === courseId);
        if (match) {
          found = match;
          for (const c of entry.allCachedCourses) {
            if (c.id !== courseId) sameCode.push(c);
          }
          break;
        }
      }
      if (found) break;
    }
    if (!found) {
      for (const [, det] of queryClient.getQueriesData<WatchlistDetail>({
        queryKey: ["watchlist-detail"],
      })) {
        if (!det) continue;
        for (const g of det.groups) {
          const match = g.courses.find((c) => c.id === courseId);
          if (match) {
            found = match;
            for (const c of g.courses) {
              if (c.id !== courseId) sameCode.push(c);
            }
            break;
          }
        }
        if (found) break;
      }
    }
    if (!found) return undefined;
    return {
      course: found,
      reviews: [],
      trends: [],
      sameCodeCourses: sameCode.sort((a, b) => b.rating.score - a.rating.score),
      offeredSemesters: found.lastSemester ? [found.lastSemester] : [],
      aiSummary: null,
    };
  }, [courseId, hasJcourseKey, queryClient]);

  const { data: result, isLoading, isFetching, isPlaceholderData, error, refetch } = useQuery({
    queryKey: ["course-detail", courseId],
    queryFn: async ({ signal }) => {
      const detail = await api.getCourseDetail(courseId!, false, signal);
      if (detail.course.starred) void queryClient.invalidateQueries({ queryKey: ["starred-courses"] });
      return detail;
    },
    placeholderData: placeholderPayload,
    enabled: courseId !== null && hasJcourseKey,
  });

  const data = hasJcourseKey ? result : undefined;

  React.useEffect(() => {
    activeReqRef.current = null;
    reviewsPageReqRef.current?.abort();
    setStreaming(false);
    setAiError(null);
    setRefreshError(null);
    setSortBy("likes");
    setPendingSort(null);
    setSemesterFilter("all");
    setStarFilter("all");
    setKeyword("");
    setPagedReviews(null);
    setReviewPage(1);
    setHasMoreReviews(false);
    setReviewsTotal(null);
    setLoadingReviewsPage(false);
    setReviewsPageError(null);
  }, [courseId]);

  React.useEffect(() => {
    if (!data) return;
    if (sortBy === "likes" && pagedReviews === null) {
      setReviewsTotal(data.course.rating.count || data.reviews.length);
      setHasMoreReviews(
        data.reviews.length > 0 &&
          data.course.rating.count > data.reviews.length
      );
    }
  }, [data, sortBy, pagedReviews]);

  const fetchReviewsPage = React.useCallback(
    async (nextSort: "likes" | "latest", page: number, append: boolean) => {
      if (!courseId || !hasJcourseKey) return;
      reviewsPageReqRef.current?.abort();
      const controller = new AbortController();
      reviewsPageReqRef.current = controller;
      setLoadingReviewsPage(true);
      setReviewsPageError(null);
      if (!append) setPendingSort(nextSort);
      try {
        const orderBy = nextSort === "latest" ? "created_at" : "like_count";
        const res = await api.loadCourseReviewsPage(courseId, page, orderBy, controller.signal);
        if (controller.signal.aborted) return;
        setSortBy(nextSort);
        setReviewPage(res.page);
        setHasMoreReviews(res.items.length > 0 && res.page * res.pageSize < res.total);
        setReviewsTotal(res.total);
        setPagedReviews((prev) => {
          const base = append ? (prev ?? data?.reviews ?? []) : [];
          const seen = new Set(base.map((r) => r.id));
          const merged = [...base];
          for (const item of res.items) {
            if (!seen.has(item.id)) {
              seen.add(item.id);
              merged.push(item);
            }
          }
          return merged;
        });
      } catch (e) {
        if (!controller.signal.aborted) {
          setReviewsPageError(extractErrorMessage(e));
        }
      } finally {
        if (!controller.signal.aborted) {
          setLoadingReviewsPage(false);
          setPendingSort(null);
        }
      }
    },
    [courseId, hasJcourseKey, data?.reviews]
  );

  React.useEffect(() => () => reviewsPageReqRef.current?.abort(), [courseId, hasJcourseKey]);

  const handleSortChange = (next: "likes" | "latest") => {
    if (next === sortBy && pendingSort === null) return;
    setReviewsPageError(null);
    if (next === "likes") {
      reviewsPageReqRef.current?.abort();
      setLoadingReviewsPage(false);
      setPendingSort(null);
      setSortBy("likes");
      setReviewPage(1);
      setPagedReviews(null);
      if (data) {
        setReviewsTotal(data.course.rating.count || data.reviews.length);
        setHasMoreReviews(
          data.reviews.length > 0 && data.course.rating.count > data.reviews.length
        );
      }
    } else {
      void fetchReviewsPage("latest", 1, false);
    }
  };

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
    reviewsPageReqRef.current?.abort();
    setLoadingReviewsPage(false);
    setPendingSort(null);
    setRefreshing(true);
    setRefreshError(null);
    try {
      const controller = new AbortController();
      refreshRequest.current = controller;
      const fresh = await api.getCourseDetail(targetId, true, controller.signal);
      if (controller.signal.aborted) return;
      queryClient.setQueryData(["course-detail", targetId], fresh);
      setPagedReviews(null);
      setReviewPage(1);
      setSortBy("likes");
      setReviewsPageError(null);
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
      queryClient.setQueryData(["course-detail", courseId], (prev: typeof data) =>
        prev ? { ...prev, aiSummary: rec } : prev
      );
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



  const loadedReviews = React.useMemo(
    () => pagedReviews ?? data?.reviews ?? [],
    [pagedReviews, data?.reviews]
  );

  const semesters = React.useMemo(() => {
    const set = new Set<string>();
    loadedReviews.forEach((r) => {
      if (r.semester) set.add(r.semester);
    });
    return Array.from(set).sort().reverse();
  }, [loadedReviews]);

  const filteredReviews = React.useMemo(() => {
    const kw = keyword.trim().toLowerCase();
    return [...loadedReviews]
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
  }, [loadedReviews, semesterFilter, starFilter, sortBy, keyword]);

  const otherTeacherSummary = React.useMemo(
    () => (data ? summarizeOtherTeacherCourses(data.sameTeacherCourses, data.course.id) : null),
    [data]
  );

  if (courseId === null) return null;

  const effectiveReviewCount = data ? Math.max(data.course.rating.count, loadedReviews.length) : 0;
  const isLowReviewCourse = Boolean(data && effectiveReviewCount < LOW_REVIEW_THRESHOLD);

  const handleJumpToOtherTeacherCourse = (targetId: number) => {
    if (!data || targetId === data.course.id) return;
    const label = [data.course.code, data.course.name].filter(Boolean).join(" ").trim() || `#${data.course.id}`;
    if (onJumpOtherCourse) onJumpOtherCourse(targetId, label);
    else onSelectCourse(targetId);
  };

  const otherTeacherReferenceCard =
    data && otherTeacherSummary ? (
      otherTeacherSummary.courses.length > 0 ? (
        isLowReviewCourse ? (
          <Card className="border-warn/35 bg-warn-soft/35 p-4 space-y-3">
            <div className="flex flex-wrap items-start justify-between gap-2">
              <div className="space-y-1 min-w-0">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="inline-flex items-center gap-1.5 text-xs font-semibold text-warn">
                    <User className="h-3.5 w-3.5 shrink-0" />
                    该老师其他有评课程参考（{otherTeacherSummary.courses.length} 门）
                  </span>
                  <Badge tone="warn">以下为其他课程评分，仅供参考</Badge>
                </div>
                <p className="text-[11.5px] text-secondary">
                  {effectiveReviewCount === 0
                    ? "本课暂无评价，"
                    : `本课目前仅 ${effectiveReviewCount} 条评价，`}
                  {otherTeacherSummary.weightedAvg !== null
                    ? `该老师其他 ${otherTeacherSummary.scoredCount} 门有评课程加权均分 ${otherTeacherSummary.weightedAvg.toFixed(2)}（共 ${otherTeacherSummary.totalReviews} 条评价），点下方课程可直接看评价。`
                    : "可点下方课程查看该老师其他课程评价。"}
                </p>
              </div>
              {onOpenTeacher && data.course.mainTeacher?.name && (
                <Button
                  variant="ghost"
                  size="sm"
                  className="text-warn hover:bg-warn-soft/60 hover:text-warn shrink-0"
                  onClick={() =>
                    onOpenTeacher(
                      data.course.mainTeacher!.name,
                      data.course.mainTeacher!.id,
                      data.course.department
                    )
                  }
                >
                  全部授课 →
                </Button>
              )}
            </div>
            <div className="divide-y divide-border/60 rounded-xl border border-warn/25 bg-surface/90 overflow-hidden">
              {(showAllOtherCourses
                ? otherTeacherSummary.courses
                : otherTeacherSummary.courses.slice(0, 5)
              ).map((other) => (
                <button
                  key={other.id}
                  type="button"
                  onClick={() => handleJumpToOtherTeacherCourse(other.id)}
                  className="flex w-full items-center justify-between gap-3 px-3 py-2 text-left text-xs hover:bg-surface-subtle/70 transition-colors cursor-pointer"
                >
                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-baseline gap-x-1.5 gap-y-0.5 min-w-0">
                      <span className="font-mono text-[11px] font-semibold text-accent shrink-0">
                        {other.code}
                      </span>
                      <span className="min-w-0 whitespace-normal break-words font-medium text-foreground">
                        {other.name}
                      </span>
                    </div>
                    {(other.department || other.lastSemester) && (
                      <div className="mt-0.5 flex flex-wrap items-center gap-x-2 gap-y-0.5 text-[11px] text-muted">
                        {other.department && <span>{other.department}</span>}
                        {other.lastSemester && (
                          <span className="whitespace-nowrap">最近 {other.lastSemester}</span>
                        )}
                      </div>
                    )}
                  </div>
                  <div className="flex shrink-0 items-center gap-2">
                    <RatingBadge score={other.rating.score} count={other.rating.count} size="sm" />
                    <span className="text-[11px] text-accent">看评价 →</span>
                  </div>
                </button>
              ))}
            </div>
            {otherTeacherSummary.courses.length > 5 && (
              <button
                type="button"
                onClick={() => setShowAllOtherCourses((v) => !v)}
                className="text-[11.5px] font-medium text-warn hover:underline cursor-pointer"
              >
                {showAllOtherCourses
                  ? "收起部分课程"
                  : `展开该老师其余 ${otherTeacherSummary.courses.length - 5} 门有评课`}
              </button>
            )}
          </Card>
        ) : (
          <Card className="overflow-hidden border-border/80">
            <button
              type="button"
              onClick={() => setOtherCoursesExpanded((v) => !v)}
              className="flex w-full items-center justify-between gap-2 bg-surface-subtle/40 px-4 py-2.5 text-left text-xs hover:bg-surface-subtle/70 transition-colors cursor-pointer"
            >
              <span className="inline-flex items-center gap-1.5 font-medium text-secondary">
                {otherCoursesExpanded ? (
                  <ChevronDown className="h-3.5 w-3.5 text-muted" />
                ) : (
                  <ChevronRight className="h-3.5 w-3.5 text-muted" />
                )}
                该老师还有 {otherTeacherSummary.courses.length} 门其他有评课
                {otherTeacherSummary.weightedAvg !== null && (
                  <span className="font-mono text-[11px] text-muted">
                    （他课均分 {otherTeacherSummary.weightedAvg.toFixed(2)} · {otherTeacherSummary.totalReviews} 评，仅供参考）
                  </span>
                )}
              </span>
              <span className="text-[11px] text-muted shrink-0">
                {otherCoursesExpanded ? "收起" : "点击展开"}
              </span>
            </button>
            {otherCoursesExpanded && (
              <div className="divide-y divide-border/60 border-t border-border/60">
                {otherTeacherSummary.courses.map((other) => (
                  <button
                    key={other.id}
                    type="button"
                    onClick={() => handleJumpToOtherTeacherCourse(other.id)}
                    className="flex w-full items-center justify-between gap-3 px-4 py-2 text-left text-xs hover:bg-surface-subtle/60 transition-colors cursor-pointer"
                  >
                    <div className="min-w-0 flex-1">
                      <div className="flex flex-wrap items-baseline gap-x-1.5 gap-y-0.5 min-w-0">
                        <span className="font-mono text-[11px] font-semibold text-accent shrink-0">
                          {other.code}
                        </span>
                        <span className="min-w-0 whitespace-normal break-words font-medium text-foreground">
                          {other.name}
                        </span>
                      </div>
                    </div>
                    <div className="flex shrink-0 items-center gap-2">
                      <RatingBadge score={other.rating.score} count={other.rating.count} size="sm" />
                      <span className="text-[11px] text-accent">看评价 →</span>
                    </div>
                  </button>
                ))}
              </div>
            )}
          </Card>
        )
      ) : isLowReviewCourse && data.course.mainTeacher?.name ? (
        <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-border bg-surface-subtle/40 px-3.5 py-2.5 text-xs text-muted">
          <span className="inline-flex items-center gap-2 min-w-0">
            <User className="h-3.5 w-3.5 shrink-0 text-muted" />
            <span className="whitespace-normal break-words">
              {!(data.course.mainTeacher.id > 0)
                ? "暂无可确认的同教师其他课程记录。"
                : otherTeacherSummary.totalOtherCourses > 0
                  ? `该老师其余 ${otherTeacherSummary.totalOtherCourses} 门课程目前均暂无评价，暂无可参考评分。`
                  : "该老师暂无其他有评价的课程可供参考。"}
            </span>
          </span>
          {!(data.course.mainTeacher.id > 0) && onOpenTeacher && (
            <button
              type="button"
              onClick={() =>
                onOpenTeacher(data.course.mainTeacher!.name, null, data.course.department)
              }
              className="shrink-0 text-[11.5px] font-medium text-accent hover:underline cursor-pointer"
            >
              按姓名查找老师 →
            </button>
          )}
        </div>
      ) : null
    ) : null;

  return (
    <div
      className="backdrop-enter fixed inset-0 z-40 flex justify-end bg-black/40"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div ref={drawerRef} role="dialog" aria-modal="true" aria-label="课程详情" tabIndex={-1} className="drawer-enter flex h-full w-full max-w-3xl flex-col border-l border-border bg-background shadow-2xl">
        {/* Header */}
        <div className="flex shrink-0 flex-wrap items-start justify-between gap-2.5 border-b border-border bg-surface px-4 py-3 md:px-6 md:py-4">
          <div className="min-w-[min(12rem,100%)] flex-1">
            {backCourseLabel && onReturnPreviousCourse && (
              <button
                type="button"
                onClick={onReturnPreviousCourse}
                className="mb-1.5 inline-flex items-center gap-1 rounded-md bg-accent-soft px-2 py-0.5 text-[11.5px] font-medium text-accent hover:bg-accent/15 cursor-pointer transition-colors"
              >
                <ArrowLeft className="h-3 w-3 shrink-0" />
                返回原课程（{backCourseLabel}）
              </button>
            )}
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
                        onOpenTeacher(
                          data.course.mainTeacher!.name,
                          data.course.mainTeacher!.id,
                          data.course.department
                        )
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
            <div className="flex items-center justify-between gap-2 rounded-lg border border-bad/30 bg-bad-soft px-3 py-2 text-xs text-bad">
              <span>评价暂未更新：{refreshError || data?.reviewError}</span>
              <Button
                size="sm"
                variant="outline"
                disabled={isFetching || refreshing}
                onClick={handleForceRefresh}
              >
                重试
              </Button>
            </div>
          )}

          {data && (
            <>
              {/* Rating + Trend */}
              <div className="grid grid-cols-1 gap-4 md:grid-cols-2">
                <Card className="p-4">
                  <div className="mb-3 flex items-baseline gap-2.5">
                    <span
                      title="选课社区贝叶斯加权分：评价较少时会向全站均值收敛，算术均分见右侧"
                      className="cursor-help"
                    >
                      <RatingBadge
                        score={data.course.rating.score}
                        count={data.course.rating.count}
                        size="lg"
                      />
                    </span>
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
                  <RatingDistributionBars rating={data.course.rating} reviews={loadedReviews} />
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
                    <LazyRegion fallback={<div role="status" className="grid h-44 place-items-center text-xs text-muted">正在绘制评分趋势…</div>}>
                      <TrendChart trends={data.trends} />
                    </LazyRegion>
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
                              "inline-flex items-center gap-1.5 rounded-lg border px-2.5 py-1 text-xs transition-colors cursor-pointer",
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

              {/* Low-review (< 5 reviews): auto-expand teacher's other courses above reviews */}
              {isLowReviewCourse && otherTeacherReferenceCard}

              {/* Reviews section with Keyword Search */}
              <div className="space-y-3">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <h3 className="text-sm font-semibold text-foreground">
                    学生评价
                    {loadedReviews.length > 0 &&
                      `（${filteredReviews.length} / 已加载 ${loadedReviews.length}${
                        reviewsTotal && reviewsTotal > loadedReviews.length ? ` · 共 ${reviewsTotal} 条` : ""
                      }）`}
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
                          onClick={() => handleSortChange("likes")}
                          className={cn(
                            "rounded-md px-2 py-0.5 cursor-pointer",
                            sortBy === "likes" ? "bg-surface-subtle font-medium text-foreground" : "text-muted"
                          )}
                        >
                          最有用
                        </button>
                        <button
                          type="button"
                          onClick={() => handleSortChange("latest")}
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

                {reviewsPageError && (
                  <div className="rounded-lg border border-bad/30 bg-bad-soft px-3 py-2 text-xs text-bad">
                    加载评价失败：{reviewsPageError}
                  </div>
                )}

                {isPlaceholderData && isFetching ? (
                  <Card className="flex items-center justify-center gap-2 p-8 text-xs text-muted">
                    <Loader2 className="h-4 w-4 animate-spin text-accent" />
                    正在加载同学评价与评分趋势…
                  </Card>
                ) : loadingReviewsPage && pendingSort === "latest" ? (
                  <Card className="flex items-center justify-center gap-2 p-8 text-xs text-muted">
                    <Loader2 className="h-4 w-4 animate-spin text-accent" />
                    正在按最新时间拉取评价…
                  </Card>
                ) : filteredReviews.length === 0 ? (
                  <Card className="p-8 text-center text-xs text-muted space-y-2.5">
                    {loadedReviews.length > 0 ? (
                      <p>当前筛选条件下暂无评价</p>
                    ) : data.reviewError ? (
                      <>
                        <p className="text-secondary">评价暂时未能加载：{data.reviewError}</p>
                        <Button
                          size="sm"
                          variant="outline"
                          disabled={isFetching || refreshing}
                          onClick={handleForceRefresh}
                        >
                          <RefreshCw className={cn("h-3.5 w-3.5", (isFetching || refreshing) && "animate-spin")} />
                          重试加载评价
                        </Button>
                      </>
                    ) : data.course.rating.count > 0 ? (
                      <p>这门课有 {data.course.rating.count} 条打分，选课社区暂无文字评价</p>
                    ) : (
                      <p>这门课在选课社区暂时还没有同学评价</p>
                    )}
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

                {hasMoreReviews && pendingSort !== "latest" && (
                  <div className="flex justify-center pt-1">
                    <Button
                      variant="outline"
                      size="sm"
                      disabled={loadingReviewsPage}
                      onClick={() => void fetchReviewsPage(sortBy, reviewPage + 1, true)}
                    >
                      {loadingReviewsPage && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
                      {loadingReviewsPage ? "加载中…" : "加载更多评价"}
                    </Button>
                  </div>
                )}
              </div>

              {/* Sufficient reviews (>= 5): collapsed teacher other-courses reference below reviews */}
              {!isLowReviewCourse && otherTeacherReferenceCard}
            </>
          )}
        </div>
      </div>
    </div>
  );
}
