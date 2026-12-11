import { CommunityKeyGuide } from "@/components/CommunityKeyGuide";
import React from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { GitCompare, Loader2, Star } from "lucide-react";
import { webApi } from "@/lib/webApi";
import { api, isTauriRuntime } from "@/lib/tauri";
import { cn } from "@/lib/utils";
import type { CourseItem } from "@/types/ipc";
import { Badge, Button, Card } from "@/components/ui/primitives";
import { MiniDistributionBar, RatingBadge } from "@/components/RatingBadge";

export function StarredPage({
  hasJcourseKey, onOpenSettings,
  onOpenCourse,
  onCompareCourses,
}: {
  hasJcourseKey: boolean;
  onOpenSettings: () => void;
  onOpenCourse: (courseId: number) => void;
  onCompareCourses: (courses: CourseItem[]) => void;
}) {
  const queryClient = useQueryClient();
  const [selectedIds, setSelectedIds] = React.useState<Set<number>>(new Set());

  const { data: courses = [], isLoading, isError, refetch } = useQuery({
    queryKey: ["starred-courses"],
    queryFn: () => api.listStarredCourses(),
  });

  const restore = useQuery({
    queryKey: ["starred-summaries", courses.map(c => c.id)],
    enabled: !isTauriRuntime() && hasJcourseKey && courses.some(c => !c.code),
    retry: false,
    queryFn: async ({ signal }) => {
      for (const saved of courses) {
        if (saved.code) continue;
        const course = await webApi.loadStarredSummary(saved.id, signal);
        signal.throwIfAborted();
        queryClient.setQueryData<CourseItem[]>(["starred-courses"], rows =>
          rows?.map(row => row.id === course.id ? course : row));
      }
      return true;
    },
  });

  const handleUnstar = async (courseId: number) => {
    await api.toggleStarCourse(courseId);
    setSelectedIds((prev) => {
      const next = new Set(prev);
      next.delete(courseId);
      return next;
    });
    queryClient.invalidateQueries({ queryKey: ["starred-courses"] });
    queryClient.invalidateQueries({ queryKey: ["watchlist-detail"] });
    queryClient.invalidateQueries({ queryKey: ["watchlist-schedule"] });
  };

  const toggleSelect = (id: number) => {
    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const showRatings = isTauriRuntime() || hasJcourseKey;
  const availableCourses = showRatings ? courses.filter(c => c.code) : [];
  const selectedCourses = availableCourses.filter((c) => selectedIds.has(c.id));

  if (isError) return (
    <Card className="p-4 text-sm text-secondary">暂时无法读取本机星标。
      <Button variant="ghost" size="sm" onClick={() => refetch()}>重新读取</Button>
    </Card>
  );

  if (isLoading) {
    return (
      <div className="flex h-56 items-center justify-center gap-2 text-xs text-muted">
        <Loader2 className="h-4 w-4 animate-spin text-accent" />
        正在加载意向星标…
      </div>
    );
  }

  if (courses.length === 0) {
    return (
      <Card className="mx-auto mt-8 max-w-lg p-8 text-center view-enter">
        <div className="mx-auto flex h-11 w-11 items-center justify-center rounded-2xl bg-warn-soft text-warn">
          <Star className="h-5 w-5" />
        </div>
        <h2 className="mt-4 text-[15px] font-semibold text-foreground">还没有标星的意向老师</h2>
        <p className="mt-1.5 text-xs leading-relaxed text-muted">
          在「我的课表」或课程详情中点击老师旁的星标图标，就能把心仪的老师集中收藏到这里，方便最后集中对比拍板。
        </p>
        {!hasJcourseKey && <div className="mt-4 text-left"><CommunityKeyGuide onOpenSettings={onOpenSettings} /></div>}
      </Card>
    );
  }

  return (
    <div className="space-y-4 pb-12 view-enter">
      {!hasJcourseKey && <CommunityKeyGuide onOpenSettings={onOpenSettings} />}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="text-xs text-secondary">
          共收藏 <strong>{courses.length}</strong> 位意向老师
        </div>
        <div className="flex items-center gap-2">
          {selectedCourses.length >= 2 && (
            <Button
              variant="primary"
              size="sm"
              onClick={() => onCompareCourses(selectedCourses.slice(0, 8))}
            >
              <GitCompare className="h-3.5 w-3.5" />
              对比已选（{selectedCourses.length}）
            </Button>
          )}
          {availableCourses.length >= 2 && selectedCourses.length < 2 && (
            <Button
              variant="outline"
              size="sm"
              onClick={() => onCompareCourses(availableCourses.slice(0, 8))}
            >
              <GitCompare className="h-3.5 w-3.5 text-accent" />
              横向对比全部
            </Button>
          )}
        </div>
      </div>

      {hasJcourseKey && restore.isFetching && <p role="status" className="text-xs text-muted">正在补全星标课程…</p>}
      {hasJcourseKey && restore.isError && <p className="text-xs text-secondary">
        {restore.error.message}
        <Button variant="ghost" size="sm" onClick={() => restore.refetch()}>重新载入星标</Button>
      </p>}
      <Card className="overflow-hidden">
        <div className="overflow-x-auto overflow-y-hidden">
          <table className="min-w-[640px] w-full border-collapse text-xs">
            <thead>
              <tr className="border-b border-border bg-surface-subtle/35 text-left text-muted">
                <th className="w-9 px-4 py-2.5" />
                <th className="px-3 py-2.5 font-medium">课程</th>
                <th className="px-3 py-2.5 font-medium">授课教师</th>
                <th className="px-3 py-2.5 font-medium">综合分</th>
                <th className="px-3 py-2.5 font-medium">均分 / 评价数</th>
                <th className="px-3 py-2.5 font-medium">评分分布</th>
                <th className="px-4 py-2.5 text-right font-medium">操作</th>
              </tr>
            </thead>
            <tbody>
              {courses.map((course) => {
                if (!showRatings || !course.code) return (
                  <tr key={course.id} className="border-b border-border/60">
                    <td colSpan={6} className="px-4 py-3 text-secondary">
                      星标已保留 · 课程 {course.id} 的信息待恢复
                    </td>
                    <td className="px-4 py-3 text-right">
                      <Button variant="ghost" size="sm" onClick={() => onOpenCourse(course.id)}>查看课程</Button>
                      <Button variant="ghost" size="sm" onClick={() => handleUnstar(course.id)}>取消星标</Button>
                    </td>
                  </tr>
                );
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
                        onChange={() => toggleSelect(course.id)}
                        className="accent-accent cursor-pointer"
                      />
                    </td>
                    <td className="px-3 py-2.5">
                      <div className="flex items-center gap-2">
                        <span className="font-mono font-semibold text-accent">{course.code}</span>
                        <button
                          type="button"
                          onClick={() => onOpenCourse(course.id)}
                          className="font-medium text-foreground hover:text-accent cursor-pointer text-left"
                        >
                          {course.name}
                        </button>
                      </div>
                      <div className="mt-0.5 text-[11px] text-muted">
                        {course.department} · {course.credit} 学分 · {course.lastSemester || "—"}
                      </div>
                    </td>
                    <td className="px-3 py-2.5">
                      <div className="flex items-center gap-1.5">
                        <button
                          type="button"
                          onClick={() => handleUnstar(course.id)}
                          className="text-warn hover:opacity-75 cursor-pointer"
                          title="取消星标"
                        >
                          <Star className="h-3.5 w-3.5 fill-warn" />
                        </button>
                        <span className="font-medium text-foreground">
                          {course.mainTeacher?.name || "未知教师"}
                        </span>
                        {course.mainTeacher?.title && (
                          <span className="text-[11px] text-muted">{course.mainTeacher.title}</span>
                        )}
                        {course.hasAiSummary && <Badge tone="accent">AI</Badge>}
                      </div>
                    </td>
                    <td className="px-3 py-2.5">
                      <RatingBadge score={course.rating.score} count={course.rating.count} size="sm" />
                    </td>
                    <td className="px-3 py-2.5 font-mono text-secondary tabular-nums">
                      {course.rating.count > 0
                        ? `${course.rating.avg.toFixed(2)} · ${course.rating.count} 条`
                        : "暂无"}
                    </td>
                    <td className="px-3 py-2.5">
                      <MiniDistributionBar rating={course.rating} />
                    </td>
                    <td className="px-4 py-2.5 text-right">
                      <Button variant="ghost" size="sm" onClick={() => onOpenCourse(course.id)}>
                        评价与总结 →
                      </Button>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      </Card>
    </div>
  );
}
