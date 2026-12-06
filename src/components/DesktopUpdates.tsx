import React from "react";
import { createPortal } from "react-dom";
import { Button, Modal } from "@/components/ui/primitives";
import { openExternalSafe } from "@/lib/tauri";
import { formatBytes } from "@/lib/utils";
import { canCheckForUpdates, downloadPage, type DesktopUpdater, type DesktopUpdateState } from "@/lib/updater";

function ReleaseDetails({ state, updater }: { state: DesktopUpdateState; updater: DesktopUpdater }) {
  if (!state.release) return null;
  const { phase, release, downloaded, total } = state;
  const percent = total ? Math.min(100, Math.floor(downloaded / total * 100)) : undefined;
  return (
    <div className="space-y-3 text-xs text-secondary">
      {release.notes && <p className="max-h-48 overflow-y-auto whitespace-pre-wrap leading-relaxed">{release.notes}</p>}
      {phase === "downloading" && (
        <div className="space-y-1">
          <p>正在下载 · {formatBytes(downloaded)}{total ? ` / ${formatBytes(total)}（${percent}%）` : ""}</p>
          <progress className="w-full accent-accent" aria-label="下载进度" max={100} value={percent} />
        </div>
      )}
      {phase === "installing" && (
        <div className="space-y-1">
          <p role="status">下载完成，正在安装…</p>
          <progress className="w-full accent-accent" aria-label="正在安装" />
        </div>
      )}
      {phase === "restarting" && <p role="status">更新已安装，正在重启源课…</p>}
      {phase === "restartFailed" && <p role="status">更新已安装。请关闭源课再重新打开，即可使用新版本。</p>}
      {phase === "installFailed" && <p role="status">更新没能完成。可以再试一次，也可以手动下载安装包。</p>}
      {(phase === "available" || phase === "installFailed") && (
        <div className="flex flex-wrap items-center gap-2">
          {release.automatic && <Button variant="primary" size="sm" onClick={updater.install}>立即更新并重启</Button>}
          <Button variant={release.automatic ? "ghost" : "primary"} size="sm" onClick={() => openExternalSafe(release.url)}>
            {phase === "installFailed" ? "手动下载安装包" : "前往下载页"}
          </Button>
        </div>
      )}
    </div>
  );
}

export default function DesktopUpdates({ updater, settings = false }: { updater: DesktopUpdater; settings?: boolean }) {
  const state = React.useSyncExternalStore(updater.subscribe, updater.getSnapshot);
  const [open, setOpen] = React.useState(false);
  const close = React.useCallback(() => setOpen(false), []);
  const [manual, setManual] = React.useState(false);
  const canCheck = canCheckForUpdates(state);
  if (settings) return (
    <div className="mt-3 space-y-2">
      <Button variant="outline" size="sm" disabled={!canCheck} onClick={() => { setManual(true); void updater.check(); }}>
        {state.phase === "checking" ? "正在检查…" : "检查更新"}
      </Button>
      {state.phase === "current" && <p role="status" className="text-xs text-muted">当前已是最新版本</p>}
      {state.phase === "checkFailed" && (
        <div className="flex flex-wrap items-center gap-2 text-xs text-muted" role="status">
          暂时无法检查更新，请稍后再试。
          <Button size="sm" variant="ghost" onClick={() => openExternalSafe(downloadPage)}>前往下载页</Button>
        </div>
      )}
      {state.release && (!state.ignored || manual || !canCheck) && (
        <div className="space-y-2 rounded-xl bg-accent-soft/45 p-3">
          <p className="text-sm font-medium">发现新版本 v{state.release.version}</p>
          <ReleaseDetails state={state} updater={updater} />
        </div>
      )}
    </div>
  );
  if (!state.release || state.ignored) return null;
  return (
    <>
      <Button size="sm" variant="ghost" onClick={() => setOpen(true)}>新版本 v{state.release.version} · 查看</Button>
      {open && createPortal(<Modal open onClose={close} title={`发现新版本 v${state.release.version}`}
        subtitle={`当前版本 v${state.release.currentVersion}`} maxWidth="max-w-lg"
        footer={canCheck && <Button size="sm" variant="ghost" onClick={() => { setOpen(false); updater.ignore(); }}>暂不提醒此版本</Button>}
      >
        <ReleaseDetails state={state} updater={updater} />
      </Modal>, document.body)}
    </>
  );
}
