import React from "react";
import { ArrowRightLeft, Check, Copy, Download, Loader2, ShieldCheck } from "lucide-react";
import { copyTextSafe, isTauriRuntime } from "@/lib/tauri";
import { extractErrorMessage } from "@/lib/utils";
import {
  applySyncBundle,
  decodeSyncToken,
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
  const [exporting, setExporting] = React.useState(false);
  const [exported, setExported] = React.useState<{
    token: string;
    planCount: number;
    codeCount: number;
    starCount: number;
  } | null>(null);
  const [copiedToken, setCopiedToken] = React.useState(false);
  const [copiedLink, setCopiedLink] = React.useState(false);

  const [importInput, setImportInput] = React.useState(initialToken);
  const [importing, setImporting] = React.useState(false);
  const [resultMsg, setResultMsg] = React.useState<{ ok: boolean; text: string } | null>(null);

  React.useEffect(() => {
    if (!open) return;
    setResultMsg(null);
    if (initialToken) setImportInput(initialToken);
    setExporting(true);
    exportSyncToken()
      .then((res) => setExported(res))
      .catch((e) => setResultMsg({ ok: false, text: extractErrorMessage(e) }))
      .finally(() => setExporting(false));
  }, [open, initialToken]);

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
    await copyTextSafe(text);
    if (asLink) {
      setCopiedLink(true);
      setTimeout(() => setCopiedLink(false), 2000);
    } else {
      setCopiedToken(true);
      setTimeout(() => setCopiedToken(false), 2000);
    }
  };

  const handleImport = async () => {
    const bundle = decodeSyncToken(importInput);
    if (!bundle) {
      setResultMsg({
        ok: false,
        text: "无法识别这段同步口令，请确认完整复制了以 YKS1: 开头的内容。",
      });
      return;
    }
    setImporting(true);
    setResultMsg(null);
    try {
      const res = await applySyncBundle(bundle);
      await onSynced();
      setResultMsg({
        ok: true,
        text: `已合并 ${res.mergedPlans} 个选课方案（${res.mergedCodes} 门课）与 ${res.mergedStars} 个新星标。`,
      });
      setImportInput("");
    } catch (e) {
      setResultMsg({ ok: false, text: extractErrorMessage(e) });
    } finally {
      setImporting(false);
    }
  };

  return (
    <Modal
      open={open}
      onClose={onClose}
      title="跨设备同步"
      subtitle="在手机网页、电脑网页与桌面客户端之间同步星标与选课方案"
      maxWidth="max-w-xl"
    >
      <div className="space-y-4">
        <div className="flex items-start gap-2 rounded-xl border border-ok/25 bg-ok-soft/40 px-3.5 py-2.5 text-xs text-secondary">
          <ShieldCheck className="mt-0.5 h-4 w-4 shrink-0 text-ok" />
          <span>
            无需注册登录，数据仅在本地打包成口令或链接，**不上传任何服务器**。发到微信「文件传输助手」，另一端粘贴或点开即可 1 秒合并。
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
          </div>
        )}
      </div>
    </Modal>
  );
}
