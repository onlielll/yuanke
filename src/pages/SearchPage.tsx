import React from "react";
import { CommunityKeyGuide } from "@/components/CommunityKeyGuide";
import { useQueryClient } from "@tanstack/react-query";
import {
  BookOpen,
  Calendar,
  Check,
  ChevronLeft,
  ChevronRight,
  Clock,
  Copy,
  GitCompare,
  Loader2,
  MapPin,
  Plus,
  Search,
  UserCheck,
} from "lucide-react";
import { api, copyTextSafe } from "@/lib/tauri";
import { useEffectiveLessons } from "@/lib/watchlistQueries";
import { conflictingCatalogClasses, isPeCourse } from "@/lib/scheduleEngine";
import { cn, extractErrorMessage } from "@/lib/utils";
import type {
  CatalogLesson,
  CatalogSemester,
  CourseItem,
  TeacherCoursesPayload,
  TeacherInfo,
  WatchlistSchedulePayload,
} from "@/types/ipc";
import { Badge, Button, Card, Input, SegmentedControl, Select } from "@/components/ui/primitives";
import { MiniDistributionBar, RatingBadge } from "@/components/RatingBadge";

const NATURE_FILTERS = [
  { value: "", label: "全部性质" },
  { value: "通识核心课程", label: "全部通识核心" },
  { value: "__GENED_HUM__", label: "通识 · 人文学科" },
  { value: "__GENED_SOC__", label: "通识 · 社会科学" },
  { value: "__GENED_NAT__", label: "通识 · 自然科学" },
  { value: "__GENED_ENG__", label: "通识 · 工程科学与技术" },
  { value: "__PE__", label: "体育课" },
  { value: "必修", label: "必修课" },
  { value: "限选", label: "限选课" },
  { value: "公共选修课", label: "公共选修" },
  { value: "新生研讨课", label: "新生研讨" },
];

const COMMUNITY_CATEGORY_FILTERS = [
  { value: "", label: "全部分类" },
  { value: "人文学科", label: "人文学科" },
  { value: "社会科学", label: "社会科学" },
  { value: "自然科学", label: "自然科学" },
  { value: "工程科学与技术", label: "工程科学与技术" },
  { value: "艺术修养（2022）", label: "艺术修养（2022）" },
  { value: "中华优秀传统文化（2022）", label: "中华优秀传统文化" },
];

function matchesCatalogGenedFilter(lesson: CatalogLesson, filterKey: string): boolean {
  if (filterKey === "__PE__") return isPeCourse(lesson);
  const isGened =
    lesson.courseNature.includes("通识") || lesson.courseNature.includes("公共选修");
  if (!isGened) return false;
  const code = lesson.code.toUpperCase();
  const hay = `${lesson.courseNature} ${lesson.department} ${lesson.note} ${lesson.name}`;
  if (filterKey === "__GENED_HUM__") {
    return (
      /^(ART|HUM|HIST|PHIL|CHIN|LIT|MUS|FL|LA[0-9])/.test(code) ||
      /(人文|艺术|历史|哲学|文学|音乐|媒体|设计|影视|外语|语言|文化|审美)/.test(hay)
    );
  }
  if (filterKey === "__GENED_SOC__") {
    return (
      /^(SOC|ECON|LAW|POL|PUB|PSY|BUS|FIN|MGT)/.test(code) ||
      /(社会|经济|法学|法律|政治|心理|管理|金融|国际|传播|凯原|安泰|国务)/.test(hay)
    );
  }
  if (filterKey === "__GENED_NAT__") {
    return (
      /^(MATH|PHYS|CHEM|BIO|LIFE|ASTR|GEO|OCEA|STAT)/.test(code) ||
      /(自然|物理|化学|生物|生命|天文|数学|海洋|地球|药学|医学|农生)/.test(hay)
    );
  }
  if (filterKey === "__GENED_ENG__") {
    return (
      /^(CS|EE|ME|AE|CE|SE|MSE|AI|IS|ENGR)/.test(code) ||
      /(工程|信息|计算机|电子|机械|材料|航空|船舶|能源|环境|人工智能)/.test(hay)
    );
  }
  return true;
}

export function SearchPage({
  mode, onModeChange,
  activeWatchlistId,
  schedule,
  hasJcourseKey,
  onOpenCourse,
  onCompareCourses,
  onOpenSettings,
}: {
  mode: "catalog" | "course" | "teacher";
  onModeChange: (mode: "catalog" | "course" | "teacher") => void;
  activeWatchlistId: string | null;
  schedule: WatchlistSchedulePayload | undefined;
  hasJcourseKey: boolean;
  onOpenCourse: (courseId: number) => void;
  onCompareCourses: (courses: CourseItem[]) => void;
  onOpenSettings: () => void;
}) {
  const queryClient = useQueryClient();
  const [query, setQuery] = React.useState("");
  const [orderBy, setOrderBy] = React.useState<string>("rating_score");
  const [communityCategory, setCommunityCategory] = React.useState<string>("");
  const [page, setPage] = React.useState(1);
  const [loading, setLoading] = React.useState(false);
  const [error, setError] = React.useState<string | null>(null);

  // Mode 1: Semester Catalog Browse
  const [semesters, setSemesters] = React.useState<CatalogSemester[]>([]);
  const [termId, setTermId] = React.useState("");
  const [resultTermId, setResultTermId] = React.useState("");
  const [nature, setNature] = React.useState("");
  const [catalogPage, setCatalogItems] = React.useState<CatalogLesson[]>([]);
  const catalogItems = useEffectiveLessons(resultTermId, catalogPage);
  const [catalogTotal, setCatalogTotal] = React.useState(0);
  const [catalogOffset, setCatalogOffset] = React.useState(0);
  const [catalogInitialized, setCatalogInitialized] = React.useState(false);
  const [copiedCode, setCopiedCode] = React.useState<string | null>(null);

  // Mode 2: jCourse Course Search
  const [courseResults, setCourseResults] = React.useState<CourseItem[]>([]);
  const [courseTotal, setCourseTotal] = React.useState(0);
  const [coursePageSize, setCoursePageSize] = React.useState(50);

  // Mode 3: jCourse Teacher Search
  const [teacherResults, setTeacherResults] = React.useState<TeacherInfo[]>([]);
  const [selectedTeacher, setSelectedTeacher] = React.useState<TeacherCoursesPayload | null>(null);
  const [teacherLoading, setTeacherLoading] = React.useState(false);
  const teacherReqSeqRef = React.useRef(0);
  const searchReqSeqRef = React.useRef(0);

  const searchRequest = React.useRef<AbortController | null>(null);
  const teacherRequest = React.useRef<AbortController | null>(null);
  React.useEffect(() => () => {
    searchRequest.current?.abort();
    teacherRequest.current?.abort();
    searchReqSeqRef.current++;
    teacherReqSeqRef.current++;
  }, [mode]);
  const [searched, setSearched] = React.useState(false);

  const [saving, setSaving] = React.useState(false);
  const picksByCode = React.useMemo(
    () => new Map(schedule?.entries.map(entry => [entry.code, entry.pickedJxbId])),
    [schedule]
  );
  const sameTerm = schedule?.termId === resultTermId;
  const conflicts = React.useMemo(
    () => schedule && sameTerm ? conflictingCatalogClasses(schedule.entries, catalogItems, schedule.groupName) : new Set<string>(),
    [schedule, sameTerm, catalogItems]
  );

  const [catalogAttempt, retryCatalog] = React.useReducer((n: number) => n + 1, 0);
  // Initialize semester list for catalog mode
  React.useEffect(() => {
    if (mode !== "catalog" || catalogInitialized) return;
    const seq = ++searchReqSeqRef.current;
    const controller = new AbortController();
    searchRequest.current = controller;
    setLoading(true);
    setError(null);
    api
      .listCatalogSemesters(false, controller.signal)
      .then(async (list) => {
        if (searchReqSeqRef.current !== seq) return;
        setSemesters(list);
        if (list.length > 0) {
          const latest = list[0];
          setTermId(latest.termId);
          await api.syncCatalogSemester(latest.termId, false, controller.signal);
          if (searchReqSeqRef.current !== seq) return;
          const res = await api.queryCatalogLessons({
            termId: latest.termId,
            limit: 40,
            offset: 0,
          });
          if (searchReqSeqRef.current !== seq) return;
          setCatalogItems(res.items);
          setCatalogTotal(res.total);
          setResultTermId(latest.termId);
        }
        setCatalogInitialized(true);
      })
      .catch((err) => {
        if (searchReqSeqRef.current === seq) setError(extractErrorMessage(err));
      })
      .finally(() => {
        if (searchReqSeqRef.current === seq) setLoading(false);
      });
  }, [mode, catalogInitialized, catalogAttempt]);

  const runCatalogQuery = async (targetTerm: string, q: string, nat: string, offset: number) => {
    if (!targetTerm) return;
    searchRequest.current?.abort();
    const controller = new AbortController();
    searchRequest.current = controller;
    const seq = ++searchReqSeqRef.current;
    setLoading(true);
    setError(null);
    try {
      await api.syncCatalogSemester(targetTerm, false, controller.signal);
      if (searchReqSeqRef.current !== seq) return;
      const isClientFilter = nat.startsWith("__");
      if (isClientFilter) {
        const res = await api.queryCatalogLessons({
          termId: targetTerm,
          query: q.trim() || null,
          nature: null,
          limit: 20000,
          offset: 0,
        });
        if (searchReqSeqRef.current !== seq) return;
        const matched = res.items.filter((item) => matchesCatalogGenedFilter(item, nat));
        setCatalogItems(matched.slice(offset, offset + 40));
        setCatalogTotal(matched.length);
        setCatalogOffset(offset);
        setResultTermId(targetTerm);
      } else {
        const res = await api.queryCatalogLessons({
          termId: targetTerm,
          query: q.trim() || null,
          nature: nat || null,
          limit: 40,
          offset,
        });
        if (searchReqSeqRef.current !== seq) return;
        setCatalogItems(res.items);
        setCatalogTotal(res.total);
        setCatalogOffset(offset);
        setResultTermId(targetTerm);
      }
    } catch (err) {
      if (searchReqSeqRef.current === seq) setError(extractErrorMessage(err));
    } finally {
      if (searchReqSeqRef.current === seq) setLoading(false);
    }
  };

  const runCommunitySearch = async (targetPage: number, overrideCategory?: string) => {
    const q = query.trim();
    if (!hasJcourseKey) return;
    const cat = overrideCategory !== undefined ? overrideCategory : communityCategory;
    if (!q && !(mode === "course" && cat)) return;
    const seq = ++searchReqSeqRef.current;
    setLoading(true);
    setError(null);
    searchRequest.current?.abort();
    teacherRequest.current?.abort();
    const controller = new AbortController();
    searchRequest.current = controller;
    setTeacherLoading(false);
    setSearched(false);
    teacherReqSeqRef.current += 1;
    setSelectedTeacher(null);
    try {
      if (mode === "course") {
        const res = await api.searchCourses({
          query: q,
          categories: cat ? [cat] : null,
          orderBy: orderBy || null,
          page: targetPage,
        }, controller.signal);
        if (searchReqSeqRef.current !== seq) return;
        setCourseResults(res.items);
        setCourseTotal(res.total);
        setCoursePageSize(res.pageSize || 50);
        setPage(targetPage);
        setSearched(true);
      } else {
        const res = await api.searchTeachers(q, targetPage, controller.signal);
        if (searchReqSeqRef.current !== seq) return;
        setTeacherResults(res.items);
        setPage(targetPage);
        setSearched(true);
        if (res.items.length === 1) {
          loadTeacherCourses(res.items[0].id);
        }
      }
    } catch (err) {
      if (searchReqSeqRef.current === seq) setError(extractErrorMessage(err));
    } finally {
      if (searchReqSeqRef.current === seq) setLoading(false);
    }
  };

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    if (mode === "catalog") {
      if (!termId) retryCatalog();
      else runCatalogQuery(termId, query, nature, 0);
    } else {
      runCommunitySearch(1);
    }
  };

  const loadTeacherCourses = async (teacherId: number) => {
    teacherRequest.current?.abort();
    const controller = new AbortController();
    teacherRequest.current = controller;
    const seq = ++teacherReqSeqRef.current;
    setTeacherLoading(true);
    setError(null);
    try {
      const payload = await api.getTeacherCourses(teacherId, controller.signal);
      if (teacherReqSeqRef.current !== seq) return;
      setSelectedTeacher(payload);
    } catch (err) {
      if (teacherReqSeqRef.current !== seq) return;
      setError(extractErrorMessage(err));
    } finally {
      if (teacherReqSeqRef.current === seq) setTeacherLoading(false);
    }
  };

  const handleAddCode = async (code: string, bindTerm?: string, jxbId?: string) => {
    if (!activeWatchlistId || saving) return;
    setSaving(true);
    setError(null);
    try {
      if (bindTerm) {
        const currentPlan = await api.getWatchlistDetail(activeWatchlistId);
        if (currentPlan.termId && currentPlan.termId !== bindTerm) {
          setError("这门课与当前方案的学期不同，请切换或新建方案。");
          return;
        }
        if (!currentPlan.groups.some(group => group.code === code)) {
          await api.addCodesToWatchlist(activeWatchlistId, [code]);
        }
        if (!currentPlan.termId) {
          await api.setWatchlistTerm(activeWatchlistId, bindTerm, null);
        }
        if (jxbId) {
          await api.setWatchlistPick(activeWatchlistId, code, bindTerm, jxbId);
        }
      } else {
        await api.addCodesToWatchlist(activeWatchlistId, [code]);
      }
    } catch (err) {
      setError(extractErrorMessage(err));
    } finally {
      // A failed pick can still leave a newly added course in the plan.
      await Promise.all(["watchlists", "watchlist-detail", "watchlist-schedule"].map(key =>
        queryClient.invalidateQueries({ queryKey: [key] })
      ));
      setSaving(false);
    }
  };

  return (
    <div className="space-y-4 pb-10">
      {/* Search Controls */}
      <Card className="p-4">
        <form onSubmit={handleSubmit} className="flex flex-wrap items-center gap-2.5">
          <SegmentedControl
            value={mode}
            onChange={(next) => {
              if (mode === next) return;
              onModeChange(next);
              setSearched(false);
              setLoading(false);
              setTeacherLoading(false);
              setError(null);
            }}
            size="sm"
            className="max-w-full overflow-x-auto overflow-y-hidden"
            options={[
              { value: "catalog", icon: Calendar, label: "本学期开课库" },
              { value: "course", icon: BookOpen, label: "社区课程" },
              { value: "teacher", icon: UserCheck, label: "授课教师" },
            ]}
          />

          {mode === "catalog" && (
            <>
              <Select
                value={termId}
                onChange={(e) => {
                  const next = e.target.value;
                  setTermId(next);
                  runCatalogQuery(next, query, nature, 0);
                }}
                wrapperClassName="w-48 shrink-0"
              >
                {semesters.map((s) => (
                  <option key={s.termId} value={s.termId}>
                    {s.year} 第{s.semester}学期
                  </option>
                ))}
              </Select>
              <Select
                value={nature}
                onChange={(e) => {
                  const next = e.target.value;
                  setNature(next);
                  runCatalogQuery(termId, query, next, 0);
                }}
                wrapperClassName="w-36"
              >
                {NATURE_FILTERS.map((f) => (
                  <option key={f.value} value={f.value}>
                    {f.label}
                  </option>
                ))}
              </Select>
            </>
          )}

          {(mode === "catalog" || hasJcourseKey) && <>
          <div className="relative flex-1 min-w-[200px]">
            <Search className="pointer-events-none absolute left-3 top-2.5 h-3.5 w-3.5 text-muted" />
            <Input
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder={
                mode === "catalog"
                  ? "搜课号、课名、老师或开课学院（如 通识、思修、体育、MATH）…"
                  : mode === "course"
                    ? "输入课号或课程名（也可直接按右侧通识分类浏览）…"
                    : "输入教师姓名…"
              }
              className="pl-8.5"
            />
          </div>

          {mode === "course" && (
            <>
              <Select
                value={communityCategory}
                onChange={(e) => {
                  const next = e.target.value;
                  setCommunityCategory(next);
                  if (next || query.trim()) {
                    runCommunitySearch(1, next);
                  } else {
                    searchRequest.current?.abort();
                    setSearched(false);
                    setLoading(false);
                    searchReqSeqRef.current += 1;
                    setCourseResults([]);
                    setCourseTotal(0);
                    setPage(1);
                  }
                }}
                wrapperClassName="w-36"
              >
                {COMMUNITY_CATEGORY_FILTERS.map((f) => (
                  <option key={f.value} value={f.value}>
                    {f.label}
                  </option>
                ))}
              </Select>
              <Select
                value={orderBy}
                onChange={(e) => setOrderBy(e.target.value)}
                wrapperClassName="w-32"
              >
                <option value="rating_score">按综合评分</option>
                <option value="rating_count">按评价人数</option>
                <option value="">按相关度</option>
              </Select>
            </>
          )}

          <Button
            type="submit"
            variant="primary"
            disabled={loading || (mode === "teacher" && !query.trim()) || (mode === "course" && !query.trim() && !communityCategory)}
          >
            {loading && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
            搜索
          </Button>
          </>}
        </form>
      </Card>

      {mode !== "catalog" && !hasJcourseKey && <CommunityKeyGuide onOpenSettings={onOpenSettings} />}

      {(mode === "catalog" || hasJcourseKey) && error && (
        <div className="rounded-xl border border-bad/30 bg-bad-soft px-4 py-2.5 text-xs text-bad">
          {error}
        </div>
      )}

      {hasJcourseKey && searched && !error && !loading &&
        ((mode === "course" && !courseResults.length) || (mode === "teacher" && !teacherResults.length)) &&
        <p role="status" className="text-sm text-secondary">没有找到匹配结果，可以换个课号、课名或老师姓名再试。</p>}

      {/* MODE 1: Semester Catalog Results */}
      {mode === "catalog" && (
        <Card className="overflow-hidden">
          <div className="flex items-center justify-between border-b border-border bg-surface-subtle/35 px-4 py-2.5 text-xs">
            <span className="text-secondary">
              共找到 <strong>{catalogTotal.toLocaleString()}</strong> 个在开教学班
              {catalogTotal > 40 &&
                `（显示第 ${catalogOffset + 1}–${Math.min(catalogOffset + catalogItems.length, catalogTotal)} 项）`}
            </span>
            {catalogTotal > 40 && (
              <div className="flex items-center gap-1.5">
                <Button
                  variant="outline"
                  size="sm"
                  disabled={catalogOffset === 0 || loading}
                  onClick={() => runCatalogQuery(termId, query, nature, Math.max(0, catalogOffset - 40))}
                >
                  <ChevronLeft className="h-3.5 w-3.5" />
                  上一页
                </Button>
                <Button
                  variant="outline"
                  size="sm"
                  disabled={catalogOffset + 40 >= catalogTotal || loading}
                  onClick={() => runCatalogQuery(termId, query, nature, catalogOffset + 40)}
                >
                  下一页
                  <ChevronRight className="h-3.5 w-3.5" />
                </Button>
              </div>
            )}
          </div>

          {loading && catalogItems.length === 0 ? (
            <div className="flex h-48 items-center justify-center gap-2 text-xs text-muted">
              <Loader2 className="h-4 w-4 animate-spin text-accent" />
              正在加载学期开课目录…
            </div>
          ) : catalogItems.length === 0 ? (
            <div className="p-10 text-center text-xs text-muted">没有匹配的开课教学班</div>
          ) : (
            <div className="divide-y divide-border/60">
              {catalogItems.map((lesson) => {
                const picked = sameTerm ? picksByCode.get(lesson.code) : null;
                const selected = picked === lesson.jxbId;
                const disabled = !activeWatchlistId || saving || resultTermId !== termId;
                const lessonTerm = lesson.termId || resultTermId;
                return (
                  <div
                    key={lesson.jxbId}
                    className="flex flex-wrap items-center justify-between gap-3 px-4 py-3 hover:bg-surface-subtle/35"
                  >
                    <div className="min-w-0 flex-[1_1_260px]">
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="font-mono text-xs font-semibold text-accent">
                          {lesson.code}
                        </span>
                        <span className="text-[13.5px] font-semibold text-foreground">
                          {lesson.name}
                        </span>
                        <span className="text-xs font-medium text-secondary">
                          {lesson.mainTeacher || lesson.teachers}
                        </span>
                        {conflicts.has(lesson.jxbId) && <Badge tone="warn">与当前课表冲突</Badge>}
                        {lesson.credit > 0 && <Badge tone="neutral">{lesson.credit} 学分</Badge>}
                        {lesson.courseNature && <Badge tone="neutral">{lesson.courseNature}</Badge>}
                      </div>
                      <div className="mt-1 flex flex-wrap items-center gap-x-4 gap-y-1 text-[11.5px] text-muted">
                        {lesson.scheduleText && (
                          <span className="inline-flex items-center gap-1">
                            <Clock className="h-3 w-3" />
                            {lesson.scheduleText}
                          </span>
                        )}
                        {(lesson.location || lesson.campus) && (
                          <span className="inline-flex items-center gap-1">
                            <MapPin className="h-3 w-3" />
                            {lesson.campus ? `${lesson.campus} · ` : ""}
                            {lesson.location}
                          </span>
                        )}
                        {lesson.department && <span>{lesson.department}</span>}
                      </div>
                    </div>

                    <div className="flex flex-wrap items-center gap-1.5">
                      <Button
                        variant="ghost"
                        size="sm"
                        title="复制课程代码"
                        onClick={async () => {
                          try {
                            await copyTextSafe(lesson.code);
                            setCopiedCode(lesson.code);
                            setTimeout(
                              () => setCopiedCode((cur) => (cur === lesson.code ? null : cur)),
                              1600
                            );
                          } catch (err) {
                            setError(extractErrorMessage(err));
                          }
                        }}
                      >
                        {copiedCode === lesson.code ? (
                          <Check className="h-3.5 w-3.5 text-ok" />
                        ) : (
                          <Copy className="h-3.5 w-3.5" />
                        )}
                        {copiedCode === lesson.code ? "已复制" : "复制课号"}
                      </Button>
                      {!picksByCode.has(lesson.code) && (
                        <Button
                          variant="ghost"
                          size="sm"
                          disabled={disabled}
                          onClick={() => handleAddCode(lesson.code, lessonTerm)}
                        >
                          仅加待选
                        </Button>
                      )}
                      <Button
                        variant={selected ? "secondary" : "primary"}
                        size="sm"
                        disabled={disabled || selected}
                        onClick={() => handleAddCode(lesson.code, lessonTerm, lesson.jxbId)}
                      >
                        {selected && <Check className="h-3.5 w-3.5 text-ok" />}
                        {selected ? "已选定此班" : picked ? "改选此班" : "加入并选定此班"}
                      </Button>
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </Card>
      )}

      {/* MODE 2: Community Course Search */}
      {hasJcourseKey && mode === "course" && courseResults.length > 0 && (
        <Card className="overflow-hidden">
          <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border bg-surface-subtle/35 px-4 py-2.5 text-xs">
            <span className="text-secondary">
              共找到 <strong>{courseTotal}</strong> 门课程 · 第 {page} 页
            </span>
            <div className="flex items-center gap-2">
              {courseResults.length >= 2 && (
                <Button
                  variant="outline"
                  size="sm"
                  onClick={() => onCompareCourses(courseResults.slice(0, 8))}
                >
                  <GitCompare className="h-3.5 w-3.5 text-accent" />
                  对比前 {Math.min(courseResults.length, 8)} 项
                </Button>
              )}
              <Button
                variant="outline"
                size="sm"
                disabled={page <= 1 || loading}
                onClick={() => runCommunitySearch(page - 1)}
              >
                <ChevronLeft className="h-3.5 w-3.5" />
                上一页
              </Button>
              <Button
                variant="outline"
                size="sm"
                disabled={page * coursePageSize >= courseTotal || loading}
                onClick={() => runCommunitySearch(page + 1)}
              >
                下一页
                <ChevronRight className="h-3.5 w-3.5" />
              </Button>
            </div>
          </div>

          <div className="divide-y divide-border/60 lg:hidden">
            {courseResults.map((c) => {
              const isAdded = picksByCode.has(c.code);
              return (
                <article key={c.id} className="space-y-2.5 p-3.5 text-xs">
                  <div className="space-y-1">
                    <span className="font-mono font-semibold text-accent">{c.code}</span>
                    <h3 className="text-sm font-semibold leading-snug text-foreground wrap-anywhere">{c.name}</h3>
                    <p className="text-muted wrap-anywhere">
                      {c.department} · {c.credit} 学分{c.lastSemester ? ` · ${c.lastSemester}` : ""}
                    </p>
                  </div>
                  <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1.5">
                    <span className="min-w-0 flex-1 font-medium text-foreground wrap-anywhere">
                      {c.mainTeacher?.name || "未知教师"}
                      {c.mainTeacher?.title && <span className="ml-1 font-normal text-muted">{c.mainTeacher.title}</span>}
                    </span>
                    <RatingBadge score={c.rating.score} count={c.rating.count} size="sm" />
                  </div>
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <MiniDistributionBar rating={c.rating} />
                    <div className="ml-auto flex items-center gap-1.5">
                      <Button variant="outline" size="sm" disabled={!activeWatchlistId || saving} onClick={() => handleAddCode(c.code)}>
                        {isAdded ? <Check className="h-3 w-3 text-ok" /> : <Plus className="h-3 w-3" />}
                        {isAdded ? "已加入" : "加课表"}
                      </Button>
                      <Button variant="ghost" size="sm" onClick={() => onOpenCourse(c.id)}>详情</Button>
                    </div>
                  </div>
                </article>
              );
            })}
          </div>
          <div className="hidden overflow-x-auto overflow-y-hidden lg:block">
            <table className="w-full border-collapse text-xs">
              <thead>
                <tr className="border-b border-border text-left text-muted">
                  <th className="px-4 py-2 font-medium">课程</th>
                  <th className="px-3 py-2 font-medium">教师</th>
                  <th className="px-3 py-2 font-medium">综合分</th>
                  <th className="px-3 py-2 font-medium">均分 / 评价数</th>
                  <th className="px-3 py-2 font-medium">评分分布</th>
                  <th className="px-4 py-2 text-right font-medium">操作</th>
                </tr>
              </thead>
              <tbody>
                {courseResults.map((c) => {
                  const isAdded = picksByCode.has(c.code);
                  return (
                    <tr
                      key={c.id}
                      className="border-b border-border/60 last:border-b-0 hover:bg-surface-subtle/35"
                    >
                      <td className="px-4 py-2.5">
                        <div className="flex items-center gap-2">
                          <span className="font-mono font-semibold text-accent">{c.code}</span>
                          <button
                            type="button"
                            onClick={() => onOpenCourse(c.id)}
                            className="font-medium text-foreground hover:text-accent cursor-pointer text-left"
                          >
                            {c.name}
                          </button>
                        </div>
                        <div className="mt-0.5 text-[11px] text-muted">
                          {c.department} · {c.credit} 学分 · {c.lastSemester || "—"}
                        </div>
                      </td>
                      <td className="px-3 py-2.5 font-medium text-foreground">
                        {c.mainTeacher?.name || "未知"}
                        {c.mainTeacher?.title && (
                          <span className="ml-1 text-[11px] font-normal text-muted">
                            {c.mainTeacher.title}
                          </span>
                        )}
                      </td>
                      <td className="px-3 py-2.5">
                        <RatingBadge score={c.rating.score} count={c.rating.count} size="sm" />
                      </td>
                      <td className="px-3 py-2.5 font-mono text-secondary tabular-nums">
                        {c.rating.count > 0 ? `${c.rating.avg.toFixed(2)} · ${c.rating.count} 条` : "暂无"}
                      </td>
                      <td className="px-3 py-2.5">
                        <MiniDistributionBar rating={c.rating} />
                      </td>
                      <td className="px-4 py-2.5 text-right">
                        <div className="inline-flex items-center gap-1">
                          <Button
                            variant="outline"
                            size="sm"
                            disabled={!activeWatchlistId || saving}
                            onClick={() => handleAddCode(c.code)}
                          >
                            {isAdded ? <Check className="h-3 w-3 text-ok" /> : <Plus className="h-3 w-3" />}
                            {isAdded ? "已加入" : "加课表"}
                          </Button>
                          <Button variant="ghost" size="sm" onClick={() => onOpenCourse(c.id)}>
                            详情
                          </Button>
                        </div>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        </Card>
      )}

      {/* MODE 3: Teacher Search */}
      {hasJcourseKey && mode === "teacher" && (teacherResults.length > 0 || selectedTeacher) && (
        <div className="grid grid-cols-1 gap-4 lg:grid-cols-[260px_1fr]">
          <Card className="overflow-hidden">
            <div className="border-b border-border bg-surface-subtle/35 px-3.5 py-2.5 text-xs font-medium text-secondary">
              匹配教师（{teacherResults.length}）
            </div>
            <div className="max-h-[520px] divide-y divide-border/60 overflow-y-auto">
              {teacherResults.map((t) => {
                const active = selectedTeacher?.teacher.id === t.id;
                return (
                  <button
                    key={t.id}
                    type="button"
                    onClick={() => loadTeacherCourses(t.id)}
                    className={cn(
                      "flex w-full flex-col items-start px-3.5 py-2.5 text-left transition-colors cursor-pointer",
                      active ? "bg-accent-soft/60" : "hover:bg-surface-subtle/45"
                    )}
                  >
                    <div className="flex items-center gap-1.5">
                      <span className="text-[13.5px] font-semibold text-foreground">{t.name}</span>
                      {t.title && <Badge tone="neutral">{t.title}</Badge>}
                    </div>
                    <span className="mt-0.5 text-[11px] text-muted">
                      {t.department || "未知学院"}
                    </span>
                  </button>
                );
              })}
            </div>
          </Card>

          <Card className="overflow-hidden">
            {teacherLoading ? (
              <div className="flex h-48 items-center justify-center gap-2 text-xs text-muted">
                <Loader2 className="h-4 w-4 animate-spin text-accent" />
                正在加载教师授课记录…
              </div>
            ) : selectedTeacher ? (
              <>
                <div className="border-b border-border bg-surface-subtle/35 px-4 py-3">
                  <h3 className="text-sm font-semibold text-foreground">
                    {selectedTeacher.teacher.name}
                    {selectedTeacher.teacher.title && (
                      <span className="ml-1.5 text-xs font-normal text-muted">
                        {selectedTeacher.teacher.title}
                      </span>
                    )}
                  </h3>
                  <p className="text-xs text-muted">
                    {selectedTeacher.teacher.department} · 共 {selectedTeacher.courses.length} 门授课
                  </p>
                </div>
                <div className="divide-y divide-border/60">
                  {selectedTeacher.courses.map((c) => (
                    <div
                      key={c.id}
                      className="flex flex-wrap items-center justify-between gap-3 px-4 py-3 hover:bg-surface-subtle/35"
                    >
                      <div>
                        <div className="flex items-center gap-2">
                          <span className="font-mono text-xs font-semibold text-accent">
                            {c.code}
                          </span>
                          <button
                            type="button"
                            onClick={() => onOpenCourse(c.id)}
                            className="text-[13.5px] font-semibold text-foreground hover:text-accent cursor-pointer"
                          >
                            {c.name}
                          </button>
                          <Badge tone="neutral">{c.credit} 学分</Badge>
                        </div>
                        <div className="mt-0.5 text-xs text-muted">
                          最近开课 {c.lastSemester || "—"} · {c.rating.count} 条评分
                        </div>
                      </div>
                      <div className="flex items-center gap-2.5">
                        <MiniDistributionBar rating={c.rating} />
                        <RatingBadge score={c.rating.score} count={c.rating.count} size="sm" />
                        <Button
                          variant="outline"
                          size="sm"
                          disabled={!activeWatchlistId || saving}
                          onClick={() => handleAddCode(c.code)}
                        >
                          {picksByCode.has(c.code) ? "已加入" : "+ 课表"}
                        </Button>
                        <Button variant="ghost" size="sm" onClick={() => onOpenCourse(c.id)}>
                          评价 →
                        </Button>
                      </div>
                    </div>
                  ))}
                </div>
              </>
            ) : (
              <div className="flex h-48 items-center justify-center text-xs text-muted">
                从左侧选择一位教师查看其全部授课与评分
              </div>
            )}
          </Card>
        </div>
      )}
    </div>
  );
}
