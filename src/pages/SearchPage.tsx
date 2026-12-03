import React from "react";
import { useQueryClient } from "@tanstack/react-query";
import {
  BookOpen,
  Calendar,
  Check,
  ChevronLeft,
  ChevronRight,
  Clock,
  GitCompare,
  Loader2,
  MapPin,
  Plus,
  Search,
  UserCheck,
} from "lucide-react";
import { api } from "@/lib/tauri";
import { cn, extractErrorMessage } from "@/lib/utils";
import type {
  CatalogLesson,
  CatalogSemester,
  CourseItem,
  TeacherCoursesPayload,
  TeacherInfo,
} from "@/types/ipc";
import { Badge, Button, Card, Input, SegmentedControl, Select } from "@/components/ui/primitives";
import { MiniDistributionBar, RatingBadge } from "@/components/RatingBadge";

const NATURE_FILTERS = [
  { value: "", label: "全部性质" },
  { value: "必修", label: "必修课" },
  { value: "限选", label: "限选课" },
  { value: "通识核心课程", label: "通识核心" },
  { value: "公共选修课", label: "公共选修" },
  { value: "新生研讨课", label: "新生研讨" },
];

export function SearchPage({
  activeWatchlistId,
  hasJcourseKey,
  onOpenCourse,
  onCompareCourses,
  onOpenSettings,
}: {
  activeWatchlistId: string | null;
  hasJcourseKey: boolean;
  onOpenCourse: (courseId: number) => void;
  onCompareCourses: (courses: CourseItem[]) => void;
  onOpenSettings: () => void;
}) {
  const queryClient = useQueryClient();
  const [mode, setMode] = React.useState<"catalog" | "course" | "teacher">("catalog");
  const [query, setQuery] = React.useState("");
  const [orderBy, setOrderBy] = React.useState<string>("rating_score");
  const [page, setPage] = React.useState(1);
  const [loading, setLoading] = React.useState(false);
  const [error, setError] = React.useState<string | null>(null);

  // Mode 1: Semester Catalog Browse
  const [semesters, setSemesters] = React.useState<CatalogSemester[]>([]);
  const [termId, setTermId] = React.useState("");
  const [nature, setNature] = React.useState("");
  const [catalogItems, setCatalogItems] = React.useState<CatalogLesson[]>([]);
  const [catalogTotal, setCatalogTotal] = React.useState(0);
  const [catalogOffset, setCatalogOffset] = React.useState(0);

  // Mode 2: jCourse Course Search
  const [courseResults, setCourseResults] = React.useState<CourseItem[]>([]);
  const [courseTotal, setCourseTotal] = React.useState(0);
  const [coursePageSize, setCoursePageSize] = React.useState(50);

  // Mode 3: jCourse Teacher Search
  const [teacherResults, setTeacherResults] = React.useState<TeacherInfo[]>([]);
  const [selectedTeacher, setSelectedTeacher] = React.useState<TeacherCoursesPayload | null>(null);
  const [teacherLoading, setTeacherLoading] = React.useState(false);
  const teacherReqSeqRef = React.useRef(0);

  const [addedCodes, setAddedCodes] = React.useState<Set<string>>(new Set());

  // Initialize semester list for catalog mode
  React.useEffect(() => {
    if (mode !== "catalog" || semesters.length > 0) return;
    setLoading(true);
    setError(null);
    api
      .listCatalogSemesters(false)
      .then(async (list) => {
        setSemesters(list);
        if (list.length > 0) {
          const latest = list[0];
          setTermId(latest.termId);
          if (!latest.cached) {
            await api.syncCatalogSemester(latest.termId, false);
            setSemesters((prev) =>
              prev.map((s) => (s.termId === latest.termId ? { ...s, cached: true } : s))
            );
          }
          const res = await api.queryCatalogLessons({
            termId: latest.termId,
            limit: 40,
            offset: 0,
          });
          setCatalogItems(res.items);
          setCatalogTotal(res.total);
        }
      })
      .catch((err) => setError(extractErrorMessage(err)))
      .finally(() => setLoading(false));
  }, [mode, semesters.length]);

  const runCatalogQuery = async (targetTerm: string, q: string, nat: string, offset: number) => {
    if (!targetTerm) return;
    setLoading(true);
    setError(null);
    try {
      const sem = semesters.find((s) => s.termId === targetTerm);
      if (sem && !sem.cached) {
        await api.syncCatalogSemester(targetTerm, false);
        setSemesters((prev) =>
          prev.map((s) => (s.termId === targetTerm ? { ...s, cached: true } : s))
        );
      }
      const res = await api.queryCatalogLessons({
        termId: targetTerm,
        query: q.trim() || null,
        nature: nat || null,
        limit: 40,
        offset,
      });
      setCatalogItems(res.items);
      setCatalogTotal(res.total);
      setCatalogOffset(offset);
    } catch (err) {
      setError(extractErrorMessage(err));
    } finally {
      setLoading(false);
    }
  };

  const runCommunitySearch = async (targetPage: number) => {
    const q = query.trim();
    if (!q) return;
    if (!hasJcourseKey) {
      setError("请先在「偏好设置」中连接选课社区密钥。");
      return;
    }
    setLoading(true);
    setError(null);
    teacherReqSeqRef.current += 1;
    setSelectedTeacher(null);
    try {
      if (mode === "course") {
        const res = await api.searchCourses({
          query: q,
          orderBy: orderBy || null,
          page: targetPage,
        });
        setCourseResults(res.items);
        setCourseTotal(res.total);
        setCoursePageSize(res.pageSize || 50);
        setPage(targetPage);
      } else {
        const res = await api.searchTeachers(q, targetPage);
        setTeacherResults(res.items);
        setPage(targetPage);
        if (res.items.length === 1) {
          loadTeacherCourses(res.items[0].id);
        }
      }
    } catch (err) {
      setError(extractErrorMessage(err));
    } finally {
      setLoading(false);
    }
  };

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    if (mode === "catalog") {
      runCatalogQuery(termId, query, nature, 0);
    } else {
      runCommunitySearch(1);
    }
  };

  const loadTeacherCourses = async (teacherId: number) => {
    const seq = ++teacherReqSeqRef.current;
    setTeacherLoading(true);
    setError(null);
    try {
      const payload = await api.getTeacherCourses(teacherId);
      if (teacherReqSeqRef.current !== seq) return;
      setSelectedTeacher(payload);
    } catch (err) {
      if (teacherReqSeqRef.current !== seq) return;
      setError(extractErrorMessage(err));
    } finally {
      if (teacherReqSeqRef.current === seq) setTeacherLoading(false);
    }
  };

  const handleAddCode = async (code: string, bindTerm?: string) => {
    if (!activeWatchlistId) return;
    try {
      setError(null);
      await api.addCodesToWatchlist(activeWatchlistId, [code]);
      if (bindTerm) {
        await api.setWatchlistTerm(activeWatchlistId, bindTerm, null).catch(() => {});
      }
      setAddedCodes((prev) => new Set(prev).add(code));
      queryClient.invalidateQueries({ queryKey: ["watchlists"] });
      queryClient.invalidateQueries({ queryKey: ["watchlist-detail"] });
      queryClient.invalidateQueries({ queryKey: ["watchlist-schedule"] });
    } catch (err) {
      setError(extractErrorMessage(err));
    }
  };

  return (
    <div className="space-y-4 pb-10">
      {!hasJcourseKey && mode !== "catalog" && (
        <Card className="flex items-center justify-between gap-3 border-warn/30 bg-warn-soft/50 px-4 py-3 text-xs text-warn">
          <span>连接选课社区密钥后即可检索全部课程评分与教师评价。</span>
          <Button variant="primary" size="sm" onClick={onOpenSettings}>
            去设置
          </Button>
        </Card>
      )}

      {/* Search Controls */}
      <Card className="p-4">
        <form onSubmit={handleSubmit} className="flex flex-wrap items-center gap-2.5">
          <SegmentedControl
            value={mode}
            onChange={(next) => {
              setMode(next);
              setError(null);
            }}
            size="sm"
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
                wrapperClassName="w-44"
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
                wrapperClassName="w-28"
              >
                {NATURE_FILTERS.map((f) => (
                  <option key={f.value} value={f.value}>
                    {f.label}
                  </option>
                ))}
              </Select>
            </>
          )}

          <div className="relative flex-1 min-w-[200px]">
            <Search className="pointer-events-none absolute left-3 top-2.5 h-3.5 w-3.5 text-muted" />
            <Input
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder={
                mode === "catalog"
                  ? "搜课号、课名、老师或开课学院（如 通识、思修、体育、MATH）…"
                  : mode === "course"
                    ? "输入课号或课程名（如 MATH1205H、线性代数）…"
                    : "输入教师姓名…"
              }
              className="pl-8.5"
            />
          </div>

          {mode === "course" && (
            <Select
              value={orderBy}
              onChange={(e) => setOrderBy(e.target.value)}
              wrapperClassName="w-36"
            >
              <option value="rating_score">按综合评分</option>
              <option value="rating_count">按评价人数</option>
              <option value="">按相关度</option>
            </Select>
          )}

          <Button
            type="submit"
            variant="primary"
            disabled={loading || (mode !== "catalog" && !query.trim())}
          >
            {loading && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
            搜索
          </Button>
        </form>
      </Card>

      {error && (
        <div className="rounded-xl border border-bad/30 bg-bad-soft px-4 py-2.5 text-xs text-bad">
          {error}
        </div>
      )}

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
                const isAdded = addedCodes.has(lesson.code);
                return (
                  <div
                    key={lesson.jxbId}
                    className="flex flex-wrap items-center justify-between gap-3 px-4 py-3 hover:bg-surface-subtle/35"
                  >
                    <div className="min-w-0 flex-1">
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

                    <Button
                      variant={isAdded ? "secondary" : "outline"}
                      size="sm"
                      disabled={!activeWatchlistId}
                      onClick={() => handleAddCode(lesson.code, termId)}
                    >
                      {isAdded ? <Check className="h-3.5 w-3.5 text-ok" /> : <Plus className="h-3.5 w-3.5" />}
                      {isAdded ? "已加入课表" : "加入课表"}
                    </Button>
                  </div>
                );
              })}
            </div>
          )}
        </Card>
      )}

      {/* MODE 2: Community Course Search */}
      {mode === "course" && courseResults.length > 0 && (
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

          <div className="overflow-x-auto">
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
                  const isAdded = addedCodes.has(c.code);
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
                            disabled={!activeWatchlistId}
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
      {mode === "teacher" && (teacherResults.length > 0 || selectedTeacher) && (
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
                          disabled={!activeWatchlistId}
                          onClick={() => handleAddCode(c.code)}
                        >
                          {addedCodes.has(c.code) ? "已加入" : "+ 课表"}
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
