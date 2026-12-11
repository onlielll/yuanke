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
} from "lucide-react";
import { api, copyTextSafe, onAiChunk, pickSaveFile } from "@/lib/tauri";
import { extractErrorMessage } from "@/lib/utils";
import type { CourseItem } from "@/types/ipc";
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
  const [aiContent, setAiContent] = React.useState("");
  const [aiMeta, setAiMeta] = React.useState<{
    model: string;
    sampleCount: number;
    fromCache: boolean;
  } | null>(null);
  const [streaming, setStreaming] = React.useState(false);
  const [packBusy, setPackBusy] = React.useState(false);
  const [copied, setCopied] = React.useState(false);
  const [notice, setNotice] = React.useState<string | null>(null);
  const [error, setError] = React.useState<string | null>(null);
  const activeReqRef = React.useRef<string | null>(null);

  React.useEffect(() => {
    activeReqRef.current = null;
    setAiContent("");
    setAiMeta(null);
    setError(null);
    setNotice(null);
    setStreaming(false);
  }, [open, courses.map((c) => c.id).join(",")]);

  React.useEffect(() => {
    if (!open) return;
    let disposed = false;
    let unlisten: (() => void) | null = null;
    onAiChunk((chunk) => {
      if (disposed || chunk.requestId !== activeReqRef.current) return;
      if (chunk.error) {
        setError(chunk.error);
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
  }, [open]);

  const sorted = React.useMemo(
    () =>
      [...courses].sort((a, b) => {
        if (b.rating.score !== a.rating.score) return b.rating.score - a.rating.score;
        return b.rating.count - a.rating.count;
      }),
    [courses]
  );

  const uniqueCodes = React.useMemo(
    () => Array.from(new Set(sorted.map((c) => c.code))),
    [sorted]
  );
  const isSameCourse = uniqueCodes.length === 1;

  const runBuiltInAi = async (forceRefresh: boolean) => {
    const ids = sorted.slice(0, 8).map((c) => c.id);
    if (ids.length === 0) return;
    setError(null);
    setNotice(null);
    setAiContent("");
    setAiMeta(null);
    setStreaming(true);
    const reqId = `cmp-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    activeReqRef.current = reqId;
    try {
      const rec = await api.compareCoursesAi(reqId, ids, forceRefresh, viewSignal.current);
      if (activeReqRef.current !== reqId) return;
      setAiContent(rec.content);
      setAiMeta({ model: rec.model, sampleCount: rec.sampleCount, fromCache: rec.fromCache });
    } catch (e) {
      if (activeReqRef.current !== reqId) return;
      setError(extractErrorMessage(e));
    } finally {
      if (activeReqRef.current === reqId) setStreaming(false);
    }
  };

  const handleWebAiPack = async (mode: "copy" | "save") => {
    setPackBusy(true);
    setError(null);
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
      setError(extractErrorMessage(e));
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
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      {/* AI Comparison */}
      <div className="mt-4 rounded-xl border border-border bg-surface-subtle/30 p-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <Sparkles className="h-4 w-4 text-accent" />
            <h3 className="text-[13.5px] font-semibold text-foreground">AI 选课对比建议</h3>
            {aiMeta && (
              <Badge tone="neutral">
                {aiMeta.model} · {aiMeta.sampleCount} 条评价
              </Badge>
            )}
          </div>
          <div className="flex items-center gap-2">
            {hasAiKey ? (
              <>
                {aiContent && (
                  <Button
                    variant="ghost"
                    size="sm"
                    disabled={streaming}
                    onClick={() => runBuiltInAi(true)}
                  >
                    <RefreshCw className="h-3.5 w-3.5" />
                    重新生成
                  </Button>
                )}
                <Button
                  variant="primary"
                  size="sm"
                  disabled={streaming || sorted.length === 0}
                  onClick={() => runBuiltInAi(false)}
                >
                  {streaming ? (
                    <Loader2 className="h-3.5 w-3.5 animate-spin" />
                  ) : (
                    <Bot className="h-3.5 w-3.5" />
                  )}
                  {streaming ? "正在生成…" : "开始对比"}
                </Button>
              </>
            ) : (
              <Button variant="outline" size="sm" onClick={onOpenSettings}>
                配置 AI 服务
              </Button>
            )}
          </div>
        </div>

        {!aiContent && !streaming && (
          <p className="mt-2 text-xs text-muted leading-relaxed">
            {hasAiKey
              ? "点「开始对比」自动生成选课建议，也可点左下角直接复制给网页 AI。"
              : "点左下角「复制给 AI」，粘贴到 DeepSeek、豆包、Kimi 等聊天框即可对比各位老师。"}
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
