import assert from "node:assert/strict";
import test from "node:test";
import { ls } from "./web-test-env.mjs";
import { createDesktopUpdater } from "../src/lib/updater.ts";
import { checkWebVersion, startWebVersionMonitor, handlePreloadError } from "../src/lib/webVersionCheck.ts";

const nativeUpdate = () => ({
  version: "1.1.0", currentVersion: "1.0.0", body: "改进排课体验",
  async close() {}, async downloadAndInstall() {},
});
const offline = async () => { throw Error("offline"); };
const legacy = {
  hasUpdate: true, latestVersion: "1.1.0", currentVersion: "1.0.0",
  releaseUrl: "https://github.com/onlielll/yuanke/releases/tag/v1.1.0", releaseNotes: "改进排课体验",
};
function desktop(overrides = {}) {
  return createDesktopUpdater({
    checkNative: async () => nativeUpdate(), checkFallback: offline, restart: async () => {},
    ...overrides,
  });
}

test("静态版本按构建区分，同一版本重新打包也能提醒", async () => {
  for (const [buildId, expected] of [["old", "current"], ["new", "available"]]) {
    assert.equal(await checkWebVersion("old", async (url, options) => {
      assert.equal(url, "/version.json");
      assert.equal(options.cache, "no-store");
      return Response.json({ version: "1.0.0", buildId });
    }), expected);
  }
});

test("断网、错误页面及缺项都不会误报新版", async () => {
  for (const fetcher of [offline, () => new Response("", { status: 404 }),
    () => new Response("<html>"), () => Response.json({ version: "1" }),
    () => Response.json({ buildId: "x" }), () => Response.json(null)]) {
    assert.equal(await checkWebVersion("old", fetcher), "unavailable");
  }
});

test("前台检查至少间隔五分钟，半小时轮询，卸载时撤销监听和在途提醒", async t => {
  t.mock.timers.enable({ apis: ["Date", "setInterval"], now: 1000 });
  const page = new EventTarget();
  page.visibilityState = "visible";
  const visible = () => page.dispatchEvent(new Event("visibilitychange"));
  const flush = () => new Promise(resolve => setImmediate(resolve));
  let calls = 0, notices = 0, finish;
  const stop = startWebVersionMonitor(page, async () => {
    calls++;
    if (calls === 3) return new Promise(resolve => { finish = resolve; });
    return calls === 2 ? "available" : "unavailable";
  }, () => notices++);
  await flush();
  assert.equal(calls, 1);
  t.mock.timers.tick(299999);
  visible();
  assert.equal(calls, 1);
  t.mock.timers.tick(1);
  page.visibilityState = "hidden";
  visible();
  assert.equal(calls, 1);
  page.visibilityState = "visible";
  visible();
  await flush();
  assert.equal(notices, 1);
  t.mock.timers.tick(25 * 60000);
  assert.equal(calls, 3);
  stop();
  finish("available");
  await flush();
  t.mock.timers.tick(30 * 60000);
  visible();
  assert.equal(calls, 3);
  assert.equal(notices, 1);
});

test("忽略选择在重启后保留，手动检查仍能安装，该选择只作用于这个版本", async t => {
  t.after(() => ls.clear());
  const first = desktop();
  await first.check();
  first.ignore();
  const second = desktop();
  await second.check();
  assert.equal(second.getSnapshot().ignored, true);
  assert.equal(second.getSnapshot().release.version, "1.1.0");
  await second.install();
  assert.equal(second.getSnapshot().phase, "restarting");
  const newer = desktop({ checkNative: async () => ({ ...nativeUpdate(), version: "1.2.0" }) });
  await newer.check();
  assert.equal(newer.getSnapshot().ignored, false);
});

test("桌面检查回退到下载页，两种检查都失败时允许重试", async () => {
  let fallback = 0;
  const client = desktop({ checkNative: offline, checkFallback: async () => {
    if (++fallback === 1) return offline();
    return legacy;
  } });
  await client.check();
  assert.equal(client.getSnapshot().phase, "checkFailed");
  await client.check();
  const { phase, release } = client.getSnapshot();
  assert.equal(phase, "available");
  assert.equal(release.automatic, false);
  assert.equal(release.url, legacy.releaseUrl);
  const current = desktop({ checkNative: async () => null, checkFallback: () => assert.fail() });
  await current.check();
  assert.equal(current.getSnapshot().phase, "current");
});

test("并发检查与安装只执行一次，按字节累计进度，安装完成才重启", async () => {
  let checks = 0, installs = 0, restarts = 0, complete;
  const update = nativeUpdate();
  update.downloadAndInstall = async emit => {
    installs++;
    emit({ event: "Started", data: { contentLength: 100 } });
    emit({ event: "Progress", data: { chunkLength: 12 } });
    emit({ event: "Progress", data: { chunkLength: 38 } });
    await new Promise(resolve => { complete = resolve; });
    emit({ event: "Finished" });
  };
  const client = desktop({ checkNative: async () => { checks++; return update; },
    restart: async () => { restarts++; } });
  const phases = [];
  client.subscribe(() => phases.push(client.getSnapshot().phase));
  await Promise.all([client.check(), client.check()]);
  const done = client.install();
  await client.check();
  await client.install();
  assert.equal(client.getSnapshot().downloaded, 50);
  assert.equal(client.getSnapshot().total, 100);
  assert.equal(restarts, 0);
  complete();
  await done;
  assert.deepEqual([checks, installs, restarts], [1, 1, 1]);
  assert.deepEqual(phases.slice(-2), ["installing", "restarting"]);
});

test("下载失败保留手动入口，重启失败单独提示", async () => {
  const client = desktop({ checkNative: async () => ({ ...nativeUpdate(), downloadAndInstall: offline }) });
  await client.check();
  await client.install();
  assert.equal(client.getSnapshot().phase, "installFailed");
  assert.match(client.getSnapshot().release.url, /^https:\/\/github.com\//);
  const failedRestart = desktop({ restart: offline });
  await failedRestart.check();
  await failedRestart.install();
  assert.equal(failedRestart.getSnapshot().phase, "restartFailed");
});

test("通过实际桌面插件检查、下载和重启，响应缺少总大小时仍报告下载量", async t => {
  const { mockIPC, clearMocks } = await import("@tauri-apps/api/mocks");
  globalThis.window = { crypto: globalThis.crypto };
  t.after(() => { clearMocks(); delete globalThis.window; });
  const commands = [];
  const client = createDesktopUpdater({ checkFallback: offline });
  mockIPC((cmd, args) => {
    commands.push(cmd);
    if (cmd === "plugin:updater|check") {
      assert.ok(args.timeout > 0);
      return { rid: 7, version: "1.1.0", currentVersion: "1.0.0", body: "更新说明", rawJson: {} };
    }
    if (cmd === "plugin:updater|download_and_install") {
      assert.equal(args.rid, 7);
      const events = [
        { event: "Started", data: {} },
        { event: "Progress", data: { chunkLength: 42 } },
      ];
      events.forEach((message, index) => window.__TAURI_INTERNALS__.runCallback(args.onEvent.id, { index, message }));
      assert.equal(client.getSnapshot().total, undefined);
      assert.equal(client.getSnapshot().downloaded, 42);
    }
  });
  await client.check();
  assert.equal(client.getSnapshot().release.notes, "更新说明");
  await client.install();
  assert.equal(client.getSnapshot().phase, "restarting");
  assert.deepEqual(commands, ["plugin:updater|check", "plugin:updater|download_and_install", "plugin:process|restart"]);
});

test("每个网页版本只自动刷新一次，无法保存刷新记录时交给页面提示", () => {
  const store = new Map();
  let reloads = 0;
  const page = { sessionStorage: { getItem: k => store.get(k), setItem: (k,v) => store.set(k,v) },
    location: { reload: () => reloads++ } };
  for (const [build, automatic] of [["a", true], ["a", false], ["b", true], ["a", false]]) {
    const event = new Event("vite:preloadError", { cancelable: true });
    handlePreloadError(event, build, page);
    assert.equal(event.defaultPrevented, automatic);
  }
  page.sessionStorage.setItem = () => { throw Error(); };
  handlePreloadError(new Event("vite:preloadError"), "c", page);
  assert.equal(reloads, 2);
});
