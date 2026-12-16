import { useViewSignal } from "@/lib/useViewSignal";
import React from "react";
import {
  Bot,
  Check,
  Copy,
  Download,
  Loader2,
  RefreshCw,
  Sparkles,
  X,
} from "lucide-react";
import { api, copyTextSafe, pickSaveFile } from "@/lib/tauri";
import {
  aiScopeKey,
  pickLatestSummary,
  startCompareAiTask,
  subscribeAiTask,
  type AiTaskSnapshot,
} from "@/lib/aiTaskManager";
import { extractErrorMessage } from "@/lib/utils";
import type { AiSummaryRecord, CourseItem } from "@/types/ipc";
import { Badge, Button, Modal } from "@/components/ui/primitives";
import { MiniDistributionBar, RatingBadge } from "@/components/RatingBadge";
import { MarkdownView } from "@/components/MarkdownView";

export function CompareModal({
  open,
  onClose,
  courses,
  hasAiKey,
  onOpenCourse,
  onOpenSettings,
}: {
  open: boolean;
  onClose: () => void;
  courses: CourseItem[];
  hasAiKey: boolean;
  onOpenCourse: (courseId: number) => void;
  onOpenSettings: () => void;
}) {
  const viewSignal = useViewSignal();
  const [taskSnapshot, setTaskSnapshot] = React.useState<AiTaskSnapshot | null>(null);
  const [cachedSummary, setCachedSummary] = React.useState<AiSummaryRecord | null>(null);
  const [packBusy, setPackBusy] = React.useState(false);
  const [copied, setCopied] = React.useState(false);
  const [notice, setNotice] = React.useState<string | null>(null);
  const [packError, setPackError] = React.useState<string | null>(null);
  const [removedIds, setRemovedIds] = React.useState<Set<number>>(new Set());

  const inputIdsKey = courses.map((c) => c.id).join(",");
  React.useEffect(() => {
    setRemovedIds(new Set());
  }, [open, inputIdsKey]);

  const sorted = React.useMemo(
    () =>
      courses
        .filter((c) => !removedIds.has(c.id))
        .sort((a, b) => {
          if (b.rating.score !== a.rating.score) return b.rating.score - a.rating.score;
          return b.rating.count - a.rating.count;
        }),
    [courses, removedIds]
  );

  const compareIds = React.useMemo(
    () => sorted.slice(0, 8).map((c) => c.id),
    [sorted]
  );

  const scopeKey = React.useMemo(
    () => (compareIds.length > 0 ? aiScopeKey("compare", compareIds) : null),
    [compareIds]
  );

  React.useEffect(() => {
    if (!open || !scopeKey) {
      setTaskSnapshot(null);
      return;
    }
    return subscribeAiTask(scopeKey, setTaskSnapshot);
  }, [open, scopeKey]);

  React.useEffect(() => {
    setPackError(null);
    setNotice(null);
    setCachedSummary(null);
    if (!open || !scopeKey || compareIds.length === 0) return;
    let cancelled = false;
    api
      .getCachedAiSummary("compare", compareIds)
      .then((rec) => {
        if (!cancelled) setCachedSummary(rec);
      })
      .catch(() => {
        if (!cancelled) setCachedSummary(null);
      });
    return () => {
      cancelled = true;
    };
  }, [open, scopeKey]);

  React.useEffect(() => {
    if (taskSnapshot?.status === "done" && taskSnapshot.record && taskSnapshot.scopeKey === scopeKey) {
      setCachedSummary((prev) => pickLatestSummary(prev, taskSnapshot.record));
    }
  }, [taskSnapshot, scopeKey]);

  const uniqueCodes = React.useMemo(
    () => Array.from(new Set(sorted.map((c) => c.code))),
    [sorted]
  );
  const isSameCourse = uniqueCodes.length === 1;

  const streaming = taskSnapshot?.status === "running";
  const resolvedSummary = React.useMemo(() => {
    if (streaming) return null;
    const taskRecord =
      taskSnapshot?.status === "done" || taskSnapshot?.status === "error"
        ? taskSnapshot.record
        : null;
    return pickLatestSummary(cachedSummary, taskRecord);
  }, [streaming, cachedSummary, taskSnapshot]);

  const aiContent = streaming
    ? (taskSnapshot?.content ?? "")
    : (resolvedSummary?.content ?? "");
  const aiMeta = resolvedSummary
    ? {
        model: resolvedSummary.model,
        sampleCount: resolvedSummary.sampleCount,
        savedLocally: resolvedSummary.sampleCount > 0,
        isStale: Boolean(resolvedSummary.isStale),
      }
    : null;
  const error = packError || (taskSnapshot?.status === "error" ? taskSnapshot.error : null);

  const runBuiltInAi = (forceRefresh: boolean) => {
    if (compareIds.length < 2) return;
    setPackError(null);
    setNotice(null);
    void startCompareAiTask(compareIds, forceRefresh);
  };

  const handleWebAiPack = async (mode: "copy" | "save") => {
    setPackBusy(true);
    setPackError(null);
    setNotice(null);
    try {
      const title = isSameCourse
        ? `${sorted[0].code} ${sorted[0].name} 老师对比`
        : "候选课程横向对比";
      const pack = await api.generateAiChatPack({
        courseIds: sorted.map((c) => c.id),
        title,
        userPreference: "请重点对比给分、工作量、课堂体验与潜在避雷点",
        ensureReviews: true,
      }, viewSignal.current);
      viewSignal.current?.throwIfAborted();
      if (mode === "copy") {
        await copyTextSafe(pack.markdown);
        setCopied(true);
        setNotice(
          `已复制 ${pack.courseCount} 项共 ${pack.reviewCount} 条精选评价，直接粘贴到 DeepSeek / Gemini / ChatGPT 网页版即可开始对比。`
        );
        setTimeout(() => setCopied(false), 2500);
      } else {
        const path = await pickSaveFile(`${title}.md`, "Markdown 文档", ["md"]);
        if (path) {
          await api.exportMarkdownFile(path, pack.markdown);
          setNotice(`已保存对比文档：${path}`);
        }
      }
    } catch (e) {
      setPackError(extractErrorMessage(e));
    } finally {
      setPackBusy(false);
    }
  };

  return (
    <Modal
      open={open}
      onClose={onClose}
      title={isSameCourse ? `同课老师对比（${sorted.length} 位）` : `候选课程对比（${sorted.length} 门）`}
      subtitle={
        isSameCourse && sorted[0]
          ? `${sorted[0].code} · ${sorted[0].name}`
          : `跨 ${uniqueCodes.length} 门课程横向对比`
      }
      maxWidth="max-w-4xl"
      footer={
        <div className="flex w-full items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <Button
              variant="outline"
              size="sm"
              disabled={packBusy}
              onClick={() => handleWebAiPack("copy")}
            >
              {packBusy ? (
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
              ) : copied ? (
                <Check className="h-3.5 w-3.5 text-ok" />
              ) : (
                <Copy className="h-3.5 w-3.5" />
              )}
              复制给网页 AI
            </Button>
            <Button
              variant="ghost"
              size="sm"
              disabled={packBusy}
              onClick={() => handleWebAiPack("save")}
            >
              <Download className="h-3.5 w-3.5" />
              存为 .md
            </Button>
          </div>
          <Button variant="ghost" onClick={onClose}>
            关闭
          </Button>
        </div>
      }
    >
      {/* Matrix table */}
      <div className="overflow-x-auto overflow-y-hidden rounded-xl border border-border">
        <table className="w-full border-collapse text-xs">
          <thead>
            <tr className="bg-surface-subtle text-left text-secondary">
              <th className="px-3 py-2 font-medium">教师</th>
              <th className="px-3 py-2 font-medium">课程</th>
              <th className="px-3 py-2 font-medium">综合分</th>
              <th className="px-3 py-2 font-medium">均分 / 评价数</th>
              <th className="px-3 py-2 font-medium">评分分布</th>
              <th className="px-3 py-2 font-medium">最近开课</th>
              <th className="px-3 py-2 text-right font-medium">详情</th>
            </tr>
          </thead>
          <tbody>
            {sorted.map((c) => (
              <tr key={c.id} className="border-t border-border hover:bg-surface-subtle/40">
                <td className="px-3 py-2.5 font-medium text-foreground">
                  {c.mainTeacher?.name || "未知教师"}
                  {c.mainTeacher?.title && (
                    <span className="ml-1 text-[11px] font-normal text-muted">
                      {c.mainTeacher.title}
                    </span>
                  )}
                </td>
                <td className="px-3 py-2.5 text-secondary">
                  <span className="font-mono text-[11px] text-accent">{c.code}</span>{" "}
                  <span>{c.name}</span>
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
                <td className="px-3 py-2.5 text-muted">{c.lastSemester || "—"}</td>
                <td className="px-3 py-2.5 text-right">
                  <div className="inline-flex items-center justify-end gap-1">
                    <Button
                      variant="ghost"
                      size="sm"
                      onClick={() => {
                        onClose();
                        onOpenCourse(c.id);
                      }}
                    >
                      看评价 →
                    </Button>
                    {sorted.length > 2 && (
                      <button
                        type="button"
                        aria-label={`移出 ${c.mainTeacher?.name || c.code}`}
                        title="移出本次对比"
                        onClick={() =>
                          setRemovedIds((prev) => {
                            const next = new Set(prev);
                            next.add(c.id);
                            return next;
                          })
                        }
                        className="rounded-md p-1 text-muted hover:bg-bad-soft hover:text-bad cursor-pointer transition-colors"
                      >
                        <X className="h-3.5 w-3.5" />
                      </button>
                    )}
                  </div>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      {/* AI Comparison */}
      <div className="mt-4 rounded-xl border border-border bg-surface-subtle/30 p-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex flex-wrap items-center gap-2">
            <Sparkles className="h-4 w-4 text-accent" />
            <h3 className="text-[13.5px] font-semibold text-foreground">AI 选课对比建议</h3>
            {aiMeta && (
              <Badge tone="neutral">
                {aiMeta.model} · {aiMeta.sampleCount} 条评价{aiMeta.savedLocally ? " · 已本地保存" : ""}
              </Badge>
            )}
            {aiMeta?.isStale && (
              <Badge tone="warn">评论有更新</Badge>
            )}
          </div>
          <div className="flex items-center gap-2">
            {hasAiKey ? (
              streaming ? (
                <Button variant="primary" size="sm" disabled>
                  <Loader2 className="h-3.5 w-3.5 animate-spin" />
                  正在生成…
                </Button>
              ) : aiContent ? (
                <Button
                  variant={aiMeta?.isStale ? "primary" : "outline"}
                  size="sm"
                  disabled={compareIds.length < 2}
                  onClick={() => runBuiltInAi(true)}
                >
                  <RefreshCw className="h-3.5 w-3.5" />
                  重新生成
                </Button>
              ) : (
                <Button
                  variant="primary"
                  size="sm"
                  disabled={compareIds.length < 2}
                  onClick={() => runBuiltInAi(false)}
                >
                  <Bot className="h-3.5 w-3.5" />
                  开始对比
                </Button>
              )
            ) : (
              <Button variant="outline" size="sm" onClick={onOpenSettings}>
                配置 AI 服务
              </Button>
            )}
          </div>
        </div>

        {streaming && !aiContent && (
          <p className="mt-2 text-xs text-muted leading-relaxed">
            正在汇总评价并生成对比建议，关闭此窗口也会在后台继续并自动保存。
          </p>
        )}

        {!aiContent && !streaming && (
          <p className="mt-2 text-xs text-muted leading-relaxed">
            {hasAiKey
              ? "点「开始对比」自动生成选课建议（结果会自动保存在本地），也可点左下角直接复制给网页 AI。"
              : "点左下角「复制给网页 AI」，粘贴到 DeepSeek、豆包、Kimi 等聊天框即可对比各位老师。"}
          </p>
        )}

        {aiContent && (
          <div className="mt-3 rounded-lg border border-border bg-surface p-3.5">
            <MarkdownView content={aiContent} />
          </div>
        )}
      </div>

      {notice && (
        <div className="mt-3 rounded-lg border border-ok/30 bg-ok-soft px-3 py-2 text-xs text-ok">
          {notice}
        </div>
      )}
      {error && (
        <div className="mt-3 rounded-lg border border-bad/30 bg-bad-soft px-3 py-2 text-xs text-bad">
          {error}
        </div>
      )}
    </Modal>
  );
}
