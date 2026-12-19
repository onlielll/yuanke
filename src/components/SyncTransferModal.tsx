import { useViewSignal } from "@/lib/useViewSignal";
import React from "react";
import { ArrowRightLeft, Check, Copy, Download, Loader2, ShieldCheck } from "lucide-react";
import { copyTextSafe, isTauriRuntime } from "@/lib/tauri";
import { extractErrorMessage } from "@/lib/utils";
import {
  applySyncBundle,
  decodeSyncToken,
  readSyncToken,
  exportSyncToken,
} from "@/lib/syncTransfer";
import { Badge, Button, Card, Input, Modal } from "@/components/ui/primitives";

export function SyncTransferModal({
  open,
  initialToken = "",
  onClose,
  onSynced,
}: {
  open: boolean;
  initialToken?: string;
  onClose: () => void;
  onSynced: () => Promise<void>;
}) {
  const viewSignal = useViewSignal();
  const [exportVersion, setExportVersion] = React.useState(0);
  const [exportError, setExportError] = React.useState("");
  const [exporting, setExporting] = React.useState(false);
  const [exported, setExported] = React.useState<{
    token: string;
    omittedTimes: boolean;
    omittedDetails: boolean;
    planCount: number;
    codeCount: number;
    starCount: number;
  } | null>(null);
  const [copiedToken, setCopiedToken] = React.useState(false);
  const [manualCopy, setManualCopy] = React.useState("");
  const [copiedLink, setCopiedLink] = React.useState(false);

  const [importInput, setImportInput] = React.useState(initialToken);
  const [importing, setImporting] = React.useState(false);
  const [resultMsg, setResultMsg] = React.useState<{ ok: boolean; text: string; issues?: string[] } | null>(null);

  React.useEffect(() => {
    if (!open) return;
    setResultMsg(null);
    setManualCopy("");
    if (initialToken) setImportInput(initialToken);
  }, [open, initialToken]);

  React.useEffect(() => {
    if (!open) return;
    let current = true;
    setExported(null);
    setExportError("");
    setExporting(true);
    exportSyncToken()
      .then(res => { if (current) setExported(res); })
      .catch(error => { if (current) setExportError(extractErrorMessage(error)); })
      .finally(() => { if (current) setExporting(false); });
    return () => { current = false; };
  }, [open, exportVersion]);

  const clearSyncHashIfMatching = React.useCallback(() => {
    if (!initialToken || typeof window === "undefined") return;
    if (window.location.hash !== "#sync=" + initialToken) return;
    try {
      window.history.replaceState(window.history.state, "", window.location.pathname + window.location.search);
    } catch {
      // The token remains usable even if the browser refuses a history update.
    }
  }, [initialToken]);

  const handleClose = () => {
    if (importing) return;
    clearSyncHashIfMatching();
    onClose();
  };

  const previewBundle = React.useMemo(() => {
    if (!importInput.trim()) return null;
    return decodeSyncToken(importInput);
  }, [importInput]);

  const handleCopy = async (asLink: boolean) => {
    if (!exported) return;
    const text =
      asLink && !isTauriRuntime()
        ? `${window.location.origin}${window.location.pathname}#sync=${exported.token}`
        : exported.token;
    try {
      await copyTextSafe(text);
    } catch {
      setManualCopy(text);
      return;
    }
    setManualCopy("");
    if (asLink) {
      setCopiedLink(true);
      setTimeout(() => setCopiedLink(false), 2000);
    } else {
      setCopiedToken(true);
      setTimeout(() => setCopiedToken(false), 2000);
    }
  };

  const handleImport = async () => {
    setImporting(true);
    setResultMsg(null);
    try {
      const res = await applySyncBundle(readSyncToken(importInput), viewSignal.current);
      setExportVersion(v => v + 1);
      try {
        await onSynced();
      } catch {
        res.issues.push("页面上的课程列表暂时无法更新，重新打开后可查看已导入的内容。");
      }
      setResultMsg({
        ok: res.issues.length === 0,
        issues: res.issues,
        text: `已合并 ${res.mergedPlans} 个选课方案（${res.mergedCodes} 门课）与 ${res.mergedStars} 个新星标。` +
          (res.pendingStarCount ? "星标已保留，连接选课社区后即可查看详情。" : ""),
      });
      if (!res.issues.length) {
        setImportInput("");
        clearSyncHashIfMatching();
      }
    } catch (e) {
      await onSynced().catch(() => {});
      setResultMsg({ ok: false, text: extractErrorMessage(e) });
    } finally {
      setImporting(false);
    }
  };

  return (
    <Modal
      open={open}
      onClose={handleClose}
      title="跨设备同步"
      subtitle="在手机网页、电脑网页与桌面客户端之间同步星标与选课方案"
      maxWidth="max-w-xl"
    >
      <div className="space-y-4">
        <div className="flex items-start gap-2 rounded-xl border border-ok/25 bg-ok-soft/40 px-3.5 py-2.5 text-xs text-secondary">
          <ShieldCheck className="mt-0.5 h-4 w-4 shrink-0 text-ok" />
          <span>
            口令包含方案、选班、已选班次的校准时间、抢选清单、推荐班次、板块和星标。已有的本机抢选清单和推荐范围优先保留。备选班次的校准仅保存在本机。把口令发到另一台设备，粘贴后即可导入。
          </span>
        </div>

        {/* Export Section */}
        <Card className="p-4 space-y-3">
          <div className="flex items-center justify-between gap-2">
            <span className="text-xs font-semibold text-foreground">
              从当前设备导出
            </span>
            {exported && (
              <div className="flex items-center gap-1.5">
                <Badge tone="neutral">{exported.planCount} 个方案</Badge>
                <Badge tone="neutral">{exported.codeCount} 门课</Badge>
                <Badge tone="warn">{exported.starCount} 个星标</Badge>
              </div>
            )}
          </div>

          {exported?.omittedDetails && (
            <p className="text-xs text-warn">口令长度有限，本次未包含抢选清单、推荐班次和板块。</p>
          )}
          {exported?.omittedTimes && (
            <p className="text-xs text-warn">口令长度有限，本次未包含校准时间。请在新设备重新粘贴教务课表校准时间。</p>
          )}
          {exportError && <p role="alert" className="text-xs text-bad">{exportError}</p>}
          {exporting ? (
            <div className="flex items-center gap-2 py-2 text-xs text-muted">
              <Loader2 className="h-3.5 w-3.5 animate-spin text-accent" />
              正在打包本地数据…
            </div>
          ) : (
            <div className="flex flex-wrap items-center gap-2">
              <Button
                variant="outline"
                size="sm"
                disabled={!exported}
                onClick={() => handleCopy(false)}
              >
                {copiedToken ? (
                  <Check className="h-3.5 w-3.5 text-ok" />
                ) : (
                  <Copy className="h-3.5 w-3.5" />
                )}
                {copiedToken ? "已复制同步口令" : "复制同步口令（三端通用）"}
              </Button>
              {!isTauriRuntime() && (
                <Button
                  variant="primary"
                  size="sm"
                  disabled={!exported}
                  onClick={() => handleCopy(true)}
                >
                  {copiedLink ? (
                    <Check className="h-3.5 w-3.5" />
                  ) : (
                    <ArrowRightLeft className="h-3.5 w-3.5" />
                  )}
                  {copiedLink ? "已复制同步链接" : "复制同步链接"}
                </Button>
              )}
            </div>
          )}
          {manualCopy && (
            <label className="block text-xs text-secondary">
              浏览器未允许自动复制，请选中下方内容复制。
              <textarea aria-label="手动复制同步内容" className="mt-2 w-full rounded border border-border bg-surface p-2"
                readOnly value={manualCopy} onFocus={event => event.target.select()} />
            </label>
          )}
        </Card>

        {/* Import Section */}
        <Card className="p-4 space-y-3">
          <div className="text-xs font-semibold text-foreground">
            导入其他设备的数据（安全合并，不会删除现有方案）
          </div>
          <div className="flex items-center gap-2">
            <Input
              value={importInput}
              onChange={(e) => {
                setImportInput(e.target.value);
                setResultMsg(null);
              }}
              placeholder="粘贴 YKS1:... 同步口令或链接"
              className="flex-1 text-xs font-mono"
            />
            <Button
              variant="primary"
              size="sm"
              disabled={importing || !importInput.trim()}
              onClick={handleImport}
            >
              {importing ? (
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
              ) : (
                <Download className="h-3.5 w-3.5" />
              )}
              合并导入
            </Button>
          </div>

          {previewBundle && (
            <div className="text-[11.5px] text-muted">
              识别到 {previewBundle.plans.length} 个方案（共{" "}
              {previewBundle.plans.reduce((s, p) => s + p.c.length, 0)} 门课）与{" "}
              {previewBundle.stars.length} 个星标课程。
              {previewBundle.plans.some(p => p.times) && (
                <p className="text-warn">口令包含校准时间，导入后影响同学期所有方案。已有本机校准将保留。</p>
              )}
            </div>
          )}
        </Card>

        {resultMsg && (
          <div
            className={`rounded-lg border px-3 py-2 text-xs ${
              resultMsg.ok
                ? "border-ok/30 bg-ok-soft text-ok"
                : "border-bad/30 bg-bad-soft text-bad"
            }`}
          >
            {resultMsg.text}
            {!!resultMsg.issues?.length && (
              <>
                <p className="mt-2 font-semibold">以下内容未能恢复</p>
                <ul className="mt-1 max-h-48 list-disc space-y-1 overflow-y-auto break-words pl-5">
                  {resultMsg.issues.map((issue, i) => <li key={i}>{issue}</li>)}
                </ul>
              </>
            )}
          </div>
        )}
      </div>
    </Modal>
  );
}
