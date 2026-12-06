type VersionResult = "current" | "available" | "unavailable";

export async function checkWebVersion(buildId: string, fetcher = fetch): Promise<VersionResult> {
  try {
    const response = await fetcher("/version.json", {
      cache: "no-store",
      signal: AbortSignal.timeout(10_000),
    });
    if (!response.ok) return "unavailable";
    const info = await response.json();
    if (typeof info?.version !== "string" || !info.version.trim() ||
        typeof info.buildId !== "string" || !info.buildId.trim()) return "unavailable";
    return info.buildId === buildId ? "current" : "available";
  } catch {
    return "unavailable";
  }
}

export function startWebVersionMonitor(
  page: Document, check: () => Promise<VersionResult>, notify: () => void,
) {
  let lastCheck = -Infinity;
  let pending = false;
  let stopped = false;
  const poll = async () => {
    if (pending || Date.now() - lastCheck < 5 * 60_000) return;
    pending = true;
    lastCheck = Date.now();
    try {
      if (await check() === "available" && !stopped) notify();
    } finally {
      pending = false;
    }
  };
  const onVisible = () => { if (page.visibilityState === "visible") void poll(); };
  page.addEventListener("visibilitychange", onVisible);
  onVisible();
  const timer = setInterval(onVisible, 30 * 60_000);
  return () => {
    stopped = true;
    page.removeEventListener("visibilitychange", onVisible);
    clearInterval(timer);
  };
}

export function handlePreloadError(event: Event, buildId: string, page: Window) {
  const key = `yuanke:preload-reload:${buildId}`;
  try {
    if (page.sessionStorage.getItem(key)) return;
    page.sessionStorage.setItem(key, "1");
  } catch {
    return;
  }
  page.location.reload();
  event.preventDefault();
}
