import React from "react";
import { ExternalLink, Loader2, Star, User } from "lucide-react";
import { api, openExternalSafe } from "@/lib/tauri";
import { extractErrorMessage } from "@/lib/utils";
import type { CourseItem, TeacherCoursesPayload } from "@/types/ipc";
import { Badge, Button, Card, Modal } from "@/components/ui/primitives";
import { MiniDistributionBar, RatingBadge } from "@/components/RatingBadge";

export interface TeacherLookupTarget {
  name: string;
  teacherId?: number | null;
}

export function TeacherProfileModal({
  target,
  hasJcourseKey,
  onClose,
  onOpenCourse,
  onOpenSettings,
}: {
  target: TeacherLookupTarget | null;
  hasJcourseKey: boolean;
  onClose: () => void;
  onOpenCourse: (courseId: number) => void;
  onOpenSettings: () => void;
}) {
  const [loading, setLoading] = React.useState(false);
  const [error, setError] = React.useState<string | null>(null);
  const [payload, setPayload] = React.useState<TeacherCoursesPayload | null>(null);
  const [candidates, setCandidates] = React.useState<
    Array<{ id: number; name: string; department: string; title: string }>
  >([]);
  const reqSeqRef = React.useRef(0);

  const loadByTeacherId = React.useCallback(async (id: number) => {
    const seq = ++reqSeqRef.current;
    setLoading(true);
    setError(null);
    try {
      const res = await api.getTeacherCourses(id);
      if (reqSeqRef.current !== seq) return;
      setPayload(res);
    } catch (e) {
      if (reqSeqRef.current !== seq) return;
      setError(extractErrorMessage(e));
    } finally {
      if (reqSeqRef.current === seq) setLoading(false);
    }
  }, []);

  React.useEffect(() => {
    if (!target) {
      setPayload(null);
      setCandidates([]);
      setError(null);
      return;
    }
    if (!hasJcourseKey) {
      setError("请先在「偏好设置」连接选课社区密钥，才能查看该老师的其他课程评分。");
      return;
    }

    let cancelled = false;
    setPayload(null);
    setCandidates([]);
    setError(null);

    if (target.teacherId && target.teacherId > 0) {
      loadByTeacherId(target.teacherId);
      return;
    }

    // Lookup teacher by name (handles cold courses without matchedCourse)
    const cleanName = target.name
      .split(/[,，、;；\s/]+/)[0]
      ?.replace(/[（(].*[)）]/g, "")
      .trim();
    if (!cleanName) {
      setError("未能识别有效的教师姓名。");
      return;
    }

    setLoading(true);
    api
      .searchTeachers(cleanName, 1)
      .then(async (res) => {
        if (cancelled) return;
        const exact = res.items.filter((t) => t.name === cleanName);
        const list = exact.length > 0 ? exact : res.items;
        if (list.length === 0) {
          setError(`选课社区暂未收录「${cleanName}」老师的历史评价记录。`);
          return;
        }
        setCandidates(list.slice(0, 6));
        const first = list[0];
        const detail = await api.getTeacherCourses(first.id);
        if (!cancelled) setPayload(detail);
      })
      .catch((e) => {
        if (!cancelled) setError(extractErrorMessage(e));
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });

    return () => {
      cancelled = true;
    };
  }, [target, hasJcourseKey, loadByTeacherId]);

  const sortedCourses = React.useMemo(() => {
    if (!payload) return [];
    return [...payload.courses].sort((a, b) => {
      if (b.rating.count !== a.rating.count) return b.rating.count - a.rating.count;
      return b.rating.score - a.rating.score;
    });
  }, [payload]);

  const summary = React.useMemo(() => {
    const scored = sortedCourses.filter((c) => c.rating.count > 0 && c.rating.score > 0);
    const totalReviews = sortedCourses.reduce((s, c) => s + c.rating.count, 0);
    const weightedAvg =
      totalReviews > 0
        ? sortedCourses.reduce((s, c) => s + (c.rating.avg || c.rating.score) * c.rating.count, 0) /
          totalReviews
        : null;
    return { totalCourses: sortedCourses.length, scoredCount: scored.length, totalReviews, weightedAvg };
  }, [sortedCourses]);

  return (
    <Modal
      open={target !== null}
      onClose={onClose}
      title={payload ? `${payload.teacher.name} 老师` : `${target?.name || ""} 老师`}
      subtitle={
        payload
          ? [payload.teacher.department, payload.teacher.title].filter(Boolean).join(" · ") ||
            "选课社区历史授课评分"
          : "正在检索该老师的全部历史课程评分"
      }
      maxWidth="max-w-2xl"
    >
      <div className="space-y-3.5">
        {candidates.length > 1 && (
          <div className="flex flex-wrap items-center gap-1.5 text-xs">
            <span className="text-muted">同名教师：</span>
            {candidates.map((c) => (
              <button
                key={c.id}
                type="button"
                onClick={() => loadByTeacherId(c.id)}
                className={`rounded-lg border px-2.5 py-1 text-xs cursor-pointer transition-colors ${
                  payload?.teacher.id === c.id
                    ? "border-accent bg-accent-soft text-accent font-medium"
                    : "border-border bg-surface-subtle/50 text-secondary hover:text-foreground"
                }`}
              >
                {c.name}
                {c.department ? `（${c.department}）` : ""}
              </button>
            ))}
          </div>
        )}

        {loading && (
          <div className="flex h-40 flex-col items-center justify-center gap-2 text-xs text-muted">
            <Loader2 className="h-5 w-5 animate-spin text-accent" />
            正在获取该老师的全部课程评分…
          </div>
        )}

        {error && !loading && (
          <Card className="border-warn/30 bg-warn-soft/40 p-4 text-xs text-warn space-y-2">
            <p>{error}</p>
            {!hasJcourseKey && (
              <Button
                variant="primary"
                size="sm"
                onClick={() => {
                  onClose();
                  onOpenSettings();
                }}
              >
                前往偏好设置
              </Button>
            )}
          </Card>
        )}

        {payload && !loading && (
          <>
            <Card className="flex flex-wrap items-center justify-between gap-3 bg-surface-subtle/40 px-4 py-3 text-xs">
              <div className="flex flex-wrap items-center gap-4">
                <div className="flex items-center gap-2">
                  <User className="h-4 w-4 text-accent" />
                  <span className="font-semibold text-foreground">
                    共收录 {summary.totalCourses} 门课
                  </span>
                </div>
                <span className="text-secondary">
                  累计 <strong className="font-mono text-foreground">{summary.totalReviews}</strong> 条点评
                </span>
                {summary.weightedAvg !== null && (
                  <Badge tone={summary.weightedAvg >= 4.2 ? "ok" : summary.weightedAvg >= 3.3 ? "warn" : "bad"}>
                    加权均分 {summary.weightedAvg.toFixed(2)}
                  </Badge>
                )}
              </div>
              <Button
                variant="ghost"
                size="sm"
                onClick={() =>
                  openExternalSafe(`https://course.sjtu.plus/teacher/${payload.teacher.id}`)
                }
              >
                <ExternalLink className="h-3.5 w-3.5" />
                原站主页
              </Button>
            </Card>

            {sortedCourses.length === 0 ? (
              <div className="py-10 text-center text-xs text-muted">
                该老师在选课社区暂无课程记录。
              </div>
            ) : (
              <div className="max-h-[380px] overflow-y-auto divide-y divide-border rounded-xl border border-border bg-surface">
                {sortedCourses.map((c: CourseItem) => (
                  <button
                    key={c.id}
                    type="button"
                    onClick={() => {
                      onClose();
                      onOpenCourse(c.id);
                    }}
                    className="flex w-full items-center justify-between gap-3 px-4 py-3 text-left hover:bg-surface-subtle/60 transition-colors cursor-pointer"
                  >
                    <div className="min-w-0">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <span className="font-mono text-xs font-semibold text-accent">
                          {c.code}
                        </span>
                        <span className="text-[13px] font-medium text-foreground truncate">
                          {c.name}
                        </span>
                        {c.starred && <Star className="h-3.5 w-3.5 fill-warn text-warn" />}
                      </div>
                      <div className="mt-0.5 text-[11px] text-muted">
                        {c.department || "未知院系"}
                        {c.credit > 0 ? ` · ${c.credit} 学分` : ""}
                        {c.lastSemester ? ` · 最近 ${c.lastSemester}` : ""}
                      </div>
                    </div>
                    <div className="flex shrink-0 items-center gap-2.5">
                      <MiniDistributionBar rating={c.rating} />
                      <div className="text-right">
                        <RatingBadge score={c.rating.score} count={c.rating.count} size="sm" />
                        <div className="mt-0.5 text-[10.5px] text-muted">
                          {c.rating.count} 条点评
                        </div>
                      </div>
                    </div>
                  </button>
                ))}
              </div>
            )}
          </>
        )}
      </div>
    </Modal>
  );
}
