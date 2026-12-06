import type { Update } from "@tauri-apps/plugin-updater";
import type { UpdateCheckResult } from "@/types/ipc";

export const downloadPage = "https://github.com/onlielll/yuanke/releases/latest";
const ignoredKey = "yuanke_ignored_update_v1";
type NativeUpdate = Pick<Update, "currentVersion" | "version" | "body" | "downloadAndInstall" | "close">;
type Release = { version: string; currentVersion: string; notes: string; url: string; automatic: boolean };
type ReleaseState = {
  phase: "available" | "downloading" | "installing" | "installFailed" | "restarting" | "restartFailed";
  release: Release;
  ignored: boolean;
  downloaded: number;
  total?: number;
};
type State = ReleaseState | { phase: "idle" | "checking" | "current" | "checkFailed"; release?: undefined };
type Dependencies = {
  checkFallback: () => Promise<UpdateCheckResult>;
  checkNative?: () => Promise<NativeUpdate | null>;
  restart?: () => Promise<void>;
};

export function canCheckForUpdates({ phase }: State) {
  return ["idle", "available", "current", "checkFailed", "installFailed"].includes(phase);
}

export function createDesktopUpdater({
  checkNative = async () => (await import("@tauri-apps/plugin-updater")).check({ timeout: 12_000 }),
  checkFallback,
  restart = async () => (await import("@tauri-apps/plugin-process")).relaunch(),
}: Dependencies) {
  let state: State = { phase: "idle" };
  let native: NativeUpdate | null = null;
  let ignored: string | null = null;
  try { ignored = localStorage.getItem(ignoredKey); } catch { /* Session-only preference. */ }
  const listeners = new Set<() => void>();
  const publish = (next: State) => {
    state = next;
    listeners.forEach(notify => notify());
  };
  const available = (release: Release) => publish({
    phase: "available", release, ignored: ignored === release.version, downloaded: 0,
  });
  const checkUpdate = async () => {
    if (!canCheckForUpdates(state)) return;
    const previous = state;
    publish({ phase: "checking" });
    let next: NativeUpdate | null = null;
    let release: Release | undefined;
    try {
      next = await checkNative();
      if (next) release = {
        version: next.version, currentVersion: next.currentVersion, notes: next.body ?? "",
        url: downloadPage, automatic: true,
      };
    } catch {
      try {
        const result = await checkFallback();
        if (result.hasUpdate) release = {
          version: result.latestVersion, currentVersion: result.currentVersion,
          notes: result.releaseNotes, url: result.releaseUrl, automatic: false,
        };
      } catch {
        publish(previous.release ? previous : { phase: "checkFailed" });
        return;
      }
    }
    if (native && native !== next) void native.close().catch(() => {});
    native = next;
    if (release) available(release);
    else publish({ phase: "current" });
  };

  const install = async () => {
    if (!native || !state.release || (state.phase !== "available" && state.phase !== "installFailed")) return;
    const initial = { ...state, ignored: false };
    let downloaded = 0;
    let total: number | undefined;
    publish({ ...initial, phase: "downloading", downloaded, total });
    try {
      await native.downloadAndInstall(event => {
        if (state.phase !== "downloading") return;
        if (event.event === "Finished") {
          publish({ ...initial, phase: "installing", downloaded, total });
          return;
        }
        if (event.event === "Started") total = event.data.contentLength || undefined;
        else downloaded += event.data.chunkLength;
        publish({ ...initial, phase: "downloading", downloaded, total });
      }, { timeout: 10 * 60_000 });
    } catch {
      publish({ ...initial, phase: "installFailed" });
      return;
    }
    publish({ ...initial, phase: "restarting" });
    try {
      await restart();
    } catch {
      publish({ ...initial, phase: "restartFailed" });
    }
  };

  return {
    getSnapshot: () => state,
    subscribe(notify: () => void) {
      listeners.add(notify);
      return () => { listeners.delete(notify); };
    },
    check: checkUpdate,
    install,
    ignore() {
      if (!state.release || (state.phase !== "available" && state.phase !== "installFailed")) return;
      ignored = state.release.version;
      try { localStorage.setItem(ignoredKey, ignored); } catch { /* Keep the in-memory preference. */ }
      publish({ ...state, ignored: true });
    },
  };
}

export type DesktopUpdater = ReturnType<typeof createDesktopUpdater>;
export type DesktopUpdateState = ReturnType<DesktopUpdater["getSnapshot"]>;
