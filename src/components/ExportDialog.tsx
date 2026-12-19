import { useViewSignal } from "@/lib/useViewSignal";
import React from "react";
import {
  Bot,
  Check,
  Copy,
  Download,
  FileSpreadsheet,
  FileText,
  Loader2,
} from "lucide-react";
import { api, copyTextSafe, isTauriRuntime, pickSaveFile } from "@/lib/tauri";
import { checkWebVersion, isChunkLoadError, notifyWebUpdateAvailable } from "@/lib/webVersionCheck";
import { cn, extractErrorMessage } from "@/lib/utils";
import type { AiChatPackResult } from "@/types/ipc";
import { Badge, Button, Input, Modal } from "@/components/ui/primitives";

const PREF_PRESETS = [
  "优先看重给分好，其次工作量适中",
  "优先低工作量、不点名，轻松过关",
  "想真正学到硬核内容，不介意难度",
  "综合均衡，避开明显雷区即可",
];

export function ExportDialog({
  open,
  onClose,
  watchlistId,
  watchlistName,
  selectedCourseIds,
  allCourseIds,
  selectedCourseCodeCount,
  allCourseCodeCount,
  initialTab = "ai_pack",
}: {
  open: boolean;
  onClose: () => void;
  watchlistId: string;
  watchlistName: string;
  selectedCourseIds: number[];
  allCourseIds: number[];
  selectedCourseCodeCount: number;
  allCourseCodeCount: number;
  initialTab?: "ai_pack" | "excel";
}) {
  const viewSignal = useViewSignal();
  const desktop = isTauriRuntime();
  const [tab, setTab] = React.useState<"ai_pack" | "excel">(initialTab);
  const [scope, setScope] = React.useState<"selected" | "all">(
    selectedCourseIds.length > 0 ? "selected" : "all"
  );
  const [preference, setPreference] = React.useState(PREF_PRESETS[0]);
  const [ensureReviews, setEnsureReviews] = React.useState(true);
  const [pack, setPack] = React.useState<AiChatPackResult | null>(null);
  const [loading, setLoading] = React.useState(false);
  const [copied, setCopied] = React.useState(false);
  const [statusMsg, setStatusMsg] = React.useState<string | null>(null);
  const [error, setError] = React.useState<string | null>(null);

  React.useEffect(() => {
    if (open) {
      setTab(initialTab);
      setScope(selectedCourseIds.length > 0 ? "selected" : "all");
      setPack(null);
      setStatusMsg(null);
      setError(null);
    }
  }, [open, initialTab, selectedCourseIds.length]);

  React.useEffect(() => {
    setPack(null);
  }, [scope, preference, ensureReviews]);

  const targetIds =
    scope === "selected" && selectedCourseIds.length > 0 ? selectedCourseIds : allCourseIds;

  const canExportWorkbook = scope === "all" ? allCourseCodeCount > 0 : targetIds.length > 0;

  const handleGeneratePack = async () => {
    if (targetIds.length === 0) {
      setError("当前没有可导出的已同步课程，请先获取老师评分或勾选课程。");
      return;
    }
    setLoading(true);
    setError(null);
    setStatusMsg(null);
    try {
      const res = await api.generateAiChatPack({
        courseIds: targetIds,
        title: `${watchlistName} 选课对比`,
        userPreference: preference.trim() || null,
        ensureReviews,
      }, viewSignal.current);
      setPack(res);
    } catch (e) {
      if (isChunkLoadError(e)) {
        const res = typeof __APP_BUILD_ID__ === "string"
          ? await checkWebVersion(__APP_BUILD_ID__)
          : "unavailable";
        if (res === "available") {
          notifyWebUpdateAvailable();
          setError("源课刚发布新版，请刷新页面后再导出（你的方案已安全保存）。");
          return;
        }
      }
      setError(extractErrorMessage(e));
    } finally {
      setLoading(false);
    }
  };

  const handleCopyPack = async () => {
    if (!pack) return;
    setError(null);
    try {
      await copyTextSafe(pack.markdown);
      setCopied(true);
      setStatusMsg("已复制到剪贴板，可直接粘贴到 DeepSeek / Gemini / ChatGPT 等网页对话。");
      setTimeout(() => setCopied(false), 2500);
    } catch (e) {
      setError(`复制失败：${extractErrorMessage(e)}`);
    }
  };

  const handleSaveMd = async () => {
    if (!pack) return;
    setError(null);
    try {
      const dateTag = new Date().toISOString().slice(0, 10);
      const path = await pickSaveFile(`选课AI对比包-${dateTag}.md`, "Markdown 文档", ["md"]);
      if (!path) return;
      await api.exportMarkdownFile(path, pack.markdown);
      setStatusMsg(`已保存：${path}`);
    } catch (e) {
      setError(extractErrorMessage(e));
    }
  };

  const handleExportTable = async (format: "xlsx" | "csv") => {
    setError(null);
    setStatusMsg(null);
    try {
      const dateTag = new Date().toISOString().slice(0, 10);
      const path = await pickSaveFile(
        `选课方案-${watchlistName}-${dateTag}.${format}`,
        format === "xlsx" ? "Excel 工作簿" : "CSV 表格",
        [format]
      );
      if (!path) return;
      setLoading(true);
      const res =
        format === "xlsx"
          ? await api.exportExcel({
              filePath: path,
              watchlistId,
              courseIds: scope === "selected" ? selectedCourseIds : null,
            })
          : await api.exportCsv({
              filePath: path,
              watchlistId,
              courseIds: scope === "selected" ? selectedCourseIds : null,
            });
      setStatusMsg(`导出完成（共 ${res.rowCount} 条记录）：${res.filePath}`);
    } catch (e) {
      if (isChunkLoadError(e)) {
        const res = typeof __APP_BUILD_ID__ === "string"
          ? await checkWebVersion(__APP_BUILD_ID__)
          : "unavailable";
        if (res === "available") {
          notifyWebUpdateAvailable();
          setError("源课刚发布新版，请刷新页面后再导出（你的方案已安全保存）。");
          return;
        }
      }
      setError(extractErrorMessage(e));
    } finally {
      setLoading(false);
    }
  };

  return (
    <Modal
      open={open}
      onClose={onClose}
      title="导出与网页 AI 对比包"
      subtitle="生成选课对比文档，或导出为 Excel / CSV 表格"
      maxWidth="max-w-3xl"
      footer={
        <Button variant="ghost" onClick={onClose}>
          关闭
        </Button>
      }
    >
      <div className="mb-4 grid grid-cols-2 gap-1 rounded-xl bg-surface-subtle p-1">
        <button
          type="button"
          onClick={() => setTab("ai_pack")}
          className={cn(
            "flex items-center justify-center gap-1.5 rounded-lg py-1.5 text-xs font-medium cursor-pointer transition-colors",
            tab === "ai_pack"
              ? "bg-surface text-foreground shadow-xs"
              : "text-muted hover:text-foreground"
          )}
        >
          <Bot className="h-3.5 w-3.5 text-accent" />
          网页 AI 对比包
        </button>
        <button
          type="button"
          onClick={() => setTab("excel")}
          className={cn(
            "flex items-center justify-center gap-1.5 rounded-lg py-1.5 text-xs font-medium cursor-pointer transition-colors",
            tab === "excel"
              ? "bg-surface text-foreground shadow-xs"
              : "text-muted hover:text-foreground"
          )}
        >
          <FileSpreadsheet className="h-3.5 w-3.5 text-ok" />
          Excel / CSV 表格
        </button>
      </div>

      {/* Scope */}
      <div className="mb-4 flex flex-wrap items-center justify-between gap-2 rounded-xl border border-border bg-surface-subtle/35 px-3.5 py-2.5 text-xs">
        <span className="font-medium text-secondary">导出范围</span>
        <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
          <label className="flex items-center gap-1.5 cursor-pointer">
            <input
              type="radio"
              name="export-scope"
              checked={scope === "selected"}
              disabled={selectedCourseIds.length === 0}
              onChange={() => setScope("selected")}
              className="accent-accent"
            />
            <span className={selectedCourseIds.length === 0 ? "text-muted" : ""}>
              当前已勾选（{selectedCourseCodeCount} 门课 · {selectedCourseIds.length} 条记录）
            </span>
          </label>
          <label className="flex items-center gap-1.5 cursor-pointer">
            <input
              type="radio"
              name="export-scope"
              checked={scope === "all"}
              onChange={() => setScope("all")}
              className="accent-accent"
            />
            <span>当前课表全部（{allCourseCodeCount} 门课）</span>
          </label>
        </div>
      </div>

      {tab === "ai_pack" && (
        <div className="space-y-3.5">
          <p className="text-xs leading-relaxed text-secondary">
            自动把课程评分与精选评价整理成一份带引导提示词的文档，直接复制或保存为{" "}
            <code className="rounded bg-surface-subtle px-1 py-0.5 font-mono text-[11px]">.md</code>{" "}
            附件发给网页版 DeepSeek、Gemini、ChatGPT 或 Kimi 即可免费分析。
          </p>

          <div>
            <label className="mb-1.5 block text-xs font-medium text-secondary">
              我的选课偏好
            </label>
            <Input
              value={preference}
              onChange={(e) => setPreference(e.target.value)}
              placeholder="输入你的偏好，AI 会据此排序推荐…"
            />
            <div className="mt-2 flex flex-wrap gap-1.5">
              {PREF_PRESETS.map((p) => (
                <button
                  key={p}
                  type="button"
                  onClick={() => setPreference(p)}
                  className="rounded-md border border-border bg-surface-subtle/50 px-2 py-1 text-[11px] text-secondary hover:border-accent/40 hover:text-foreground cursor-pointer"
                >
                  {p}
                </button>
              ))}
            </div>
          </div>

          <div className="flex flex-wrap items-center justify-between gap-2">
            <label className="flex items-center gap-2 text-xs text-secondary cursor-pointer select-none">
              <input
                type="checkbox"
                checked={ensureReviews}
                onChange={(e) => setEnsureReviews(e.target.checked)}
                className="accent-accent"
              />
              自动补全尚未加载的课程评价
            </label>
            <Button variant="primary" onClick={handleGeneratePack} disabled={loading || !targetIds.length}>
              {loading && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
              {pack ? "重新生成" : "生成对比包"}
            </Button>
          </div>

          {!targetIds.length && <p className="text-xs text-muted">同步老师评分后，就可以生成评价对比包。</p>}
          {pack && (
            <div className="space-y-2.5 rounded-xl border border-border bg-surface-subtle/30 p-3.5">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex flex-wrap items-center gap-1.5">
                  <Badge tone="accent">{pack.courseCount} 条课程记录</Badge>
                  <Badge tone="ok">{pack.reviewCount} 条评价</Badge>
                  <Badge tone="neutral">约 {pack.estimatedTokens.toLocaleString()} 字/tokens</Badge>
                  {pack.missingReviewCourseIds.length > 0 && (
                    <Badge tone="warn">
                      {pack.missingReviewCourseIds.length} 条记录缺少评价
                    </Badge>
                  )}
                </div>
                <div className="flex items-center gap-2">
                  <Button variant="primary" size="sm" onClick={handleCopyPack}>
                    {copied ? <Check className="h-3.5 w-3.5" /> : <Copy className="h-3.5 w-3.5" />}
                    {copied ? "已复制" : "一键复制"}
                  </Button>
                  <Button variant="outline" size="sm" onClick={handleSaveMd}>
                    <Download className="h-3.5 w-3.5" />
                    保存 .md
                  </Button>
                </div>
              </div>
              <pre className="max-h-56 overflow-auto rounded-lg border border-border bg-surface p-3 font-mono text-[11px] leading-relaxed text-secondary whitespace-pre-wrap">
                {pack.markdown}
              </pre>
            </div>
          )}
        </div>
      )}

      {tab === "excel" && (
        <div className="grid gap-3 sm:grid-cols-2">
          <div className="rounded-xl border border-border bg-surface-subtle/35 p-4 flex flex-col justify-between">
            <div>
              <div className="flex items-center gap-2">
                <FileSpreadsheet className="h-4.5 w-4.5 text-ok" />
                <h4 className="text-[13.5px] font-semibold">Excel 工作簿 (.xlsx)</h4>
              </div>
              <p className="mt-2 text-xs leading-relaxed text-secondary">
                {desktop ? "包含总览、老师对比和评价明细。导出整份课表时另附各教学班的时间和地点。" : "导出当前课表的已选和备选教学班，包含老师、上课时间和地点。"}
              </p>
            </div>
            <Button
              variant="primary"
              className="mt-4 w-full"
              disabled={loading || !canExportWorkbook}
              onClick={() => handleExportTable("xlsx")}
            >
              {loading && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
              导出 Excel
            </Button>
          </div>

          <div className="rounded-xl border border-border bg-surface-subtle/35 p-4 flex flex-col justify-between">
            <div>
              <div className="flex items-center gap-2">
                <FileText className="h-4.5 w-4.5 text-secondary" />
                <h4 className="text-[13.5px] font-semibold">通用表格 (.csv)</h4>
              </div>
              <p className="mt-2 text-xs leading-relaxed text-secondary">
                导出课程与老师评分总览表，兼容 Excel、Numbers 与 WPS，直接打开即可正常显示中文。
              </p>
            </div>
            <Button
              variant="outline"
              className="mt-4 w-full"
              disabled={loading || targetIds.length === 0}
              onClick={() => handleExportTable("csv")}
            >
              {loading && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
              导出 CSV
            </Button>
          </div>
        </div>
      )}

      <p className="mt-4 text-[11px] text-muted">
        评价内容来自同学们的匿名分享，导出文件仅供个人选课参考。
      </p>

      {statusMsg && (
        <div className="mt-3 rounded-lg border border-ok/30 bg-ok-soft px-3 py-2 text-xs text-ok">
          {statusMsg}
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
