import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { QueryClient, QueryObserver } from "@tanstack/react-query";
import { ls } from "./web-test-env.mjs";

const { getWebWorkerBaseUrl, setWebWorkerBaseUrl, webApi } = await import("../src/lib/webApi.ts");
const { recoverMissingRatings, loadWatchlistCatalog, ratingRecoveryKey } = await import("../src/lib/watchlistQueries.ts");
const { collectOccupiedSlots, lessonConflictsWithSlots } = await import("../src/lib/scheduleEngine.ts");
const term = "2026-2027_1";
const workerKey = "yuanke_web_v1:worker_base";
const reviewKey = "yuanke_web_v1:review_base";
const staticFile = async path => new Response(await readFile(new URL("../public" + path, import.meta.url)),
  { headers: { "content-type": "application/json" } });

test("旧默认地址仅按大小写和尾斜杠迁移，保留自定义地址，课评和评价路径只拼一次 /api", async t => {
  const legacy = "https://yuanke-api.leolinjenny.workers.dev";
  for (const base of [legacy, legacy.toUpperCase() + "///"]) {
    ls.set(workerKey, base);
    assert.equal(getWebWorkerBaseUrl(), "");
    assert.equal(ls.has(workerKey), false);
  }
  for (const base of [legacy + "/API/", legacy + ".example", legacy + "?v=1", " " + legacy]) {
    ls.set(workerKey, base);
    assert.equal(getWebWorkerBaseUrl(), base);
    assert.equal(ls.get(workerKey), base);
  }

  setWebWorkerBaseUrl("https://Custom.example/prefix/api///");
  assert.equal(getWebWorkerBaseUrl(), "https://Custom.example/prefix/api///");
  ls.set(reviewKey, "https://review.example/api/");
  t.after(() => { ls.delete(workerKey); ls.delete(reviewKey); });
  const requests = [];
  t.mock.method(globalThis, "fetch", async url => {
    requests.push(url.split("?")[0]);
    if (url.endsWith("/course/1")) return Response.json({ id: 1, code: "XX1001" });
    return Response.json({ items: [] });
  });
  await webApi.searchCourses({ query: "XX1001" });
  await webApi.getCourseDetail(1);
  assert.deepEqual(requests.slice(0, 3), [
    "https://Custom.example/prefix/api/jcourse/courses",
    "https://review.example/api/jcourse/course/1",
    "https://review.example/api/jcourse/course/1/reviews",
  ]);
  assert.ok(requests.every(url => !url.includes("/api/api/")));
});

test("评分超时中止等待响应及读取正文，主动取消保留原始原因", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let hangInBody = false;
  let requestSignal;
  const fetch = t.mock.method(globalThis, "fetch", async (_url, { signal }) => {
    requestSignal = signal;
    const pending = () => new Promise((_, reject) =>
      signal.addEventListener("abort", () => reject(signal.reason), { once: true }));
    if (!hangInBody) return pending();
    return { ok: true, headers: new Headers({ "content-type": "application/json" }), json: pending };
  });
  const search = signal => webApi.searchCourses({ query: "CS1501" }, signal);
  for (hangInBody of [false, true]) {
    const deadline = assert.rejects(search(), /等待时间过长，请稍后再试/);
    await Promise.resolve();
    t.mock.timers.tick(7999);
    assert.equal(requestSignal.aborted, false);
    t.mock.timers.tick(1);
    await deadline;
    assert.equal(requestSignal.aborted, true);
  }

  hangInBody = false;
  const caller = new AbortController();
  const cancelled = new Error("学生已取消");
  const check = assert.rejects(search(caller.signal), err => err === cancelled);
  caller.abort(cancelled);
  await check;
  assert.equal(requestSignal.aborted, true);
  await assert.rejects(search(caller.signal), err => err === cancelled);
  assert.equal(fetch.mock.callCount(), 3);
});

test("静态学期缺失按需回退，其他错误不误用接口，自定义服务直接加载目录", async t => {
  const historical = "2025-2026_2";
  let status = 404;
  const requests = [];
  t.mock.method(globalThis, "fetch", async url => {
    requests.push(url);
    if (url === "/catalog/index.json") return staticFile(url);
    if (url.startsWith("/catalog/")) return new Response("", { status, headers: { "content-type": "text/html" } });
    return Response.json([]);
  });
  await webApi.syncCatalogSemester(historical, true);
  assert.deepEqual(requests.splice(0), ["/catalog/index.json", "/catalog/" + historical + ".json",
    "/api/catalog/term/" + historical]);
  status = 200;
  await webApi.syncCatalogSemester(historical, true);
  assert.deepEqual(requests.splice(0), ["/catalog/index.json", "/catalog/" + historical + ".json",
    "/api/catalog/term/" + historical]);
  status = 503;
  await assert.rejects(webApi.syncCatalogSemester(historical, true), /503/);
  assert.deepEqual(requests.splice(0), ["/catalog/index.json", "/catalog/" + historical + ".json"]);
  setWebWorkerBaseUrl("https://custom.example/api/");
  t.after(() => ls.delete(workerKey));
  await webApi.listCatalogSemesters();
  await webApi.syncCatalogSemester("2025-2026_3");
  assert.deepEqual(requests, ["https://custom.example/api/catalog/index",
    "https://custom.example/api/catalog/term/2025-2026_3"]);
});

test("评分接口断开时按专业导入、空格查通识、加课查冲突，刷新及清缓存后恢复目录、选班与评分", async t => {
  await webApi.clearCache("all");
  const requests = [];
  let online = false;
  let scoreRequests = 0;
  t.mock.method(globalThis, "fetch", async url => {
    requests.push(url);
    if (url.startsWith("/catalog/")) return staticFile(url);
    if (!url.startsWith("/api/jcourse/courses?")) throw Error("未知请求 " + url);
    scoreRequests++;
    if (!online) throw Error("评分服务断开");
    const code = new URL(url, "https://test.example").searchParams.get("q");
    const items = code === "FL2533" ? [{ id: 77, code, main_teacher: { name: "仇宽永" },
      rating: { score: 4.6, count: 5 } }] : [];
    return Response.json({ items });
  });

  const terms = await webApi.listCatalogSemesters();
  assert.deepEqual([terms.length, terms[0].termId, terms[0].updatedAt, terms[0].firstDay],
    [29, term, "2026-09-06", "2026-09-14"]);
  assert.deepEqual(requests, ["/catalog/index.json"]);
  const synced = await webApi.syncCatalogSemester(term);
  assert.equal(synced.updatedAt, "2026-09-06");
  const rows = await (await staticFile("/catalog/" + term + ".json")).json();
  assert.equal(rows.length, 5694);
  assert.equal(synced.lessonCount, new Set(rows.map(row => row.jxb_id)).size);
  const groupName = "2025德语";
  assert.ok((await webApi.listCatalogGroups(term, groupName)).some(g => g.name === groupName));
  const { id } = await webApi.createWatchlist("静态目录排课");
  const detail = await webApi.importCatalogGroupToWatchlist({
    watchlistId: id, termId: term, groupName, includeLimitedElective: false,
  });
  assert.ok(detail.groups.some(g => g.code === "FL2533"));
  const readSchedule = () => webApi.getWatchlistSchedule(id, term);
  const language = (await webApi.queryCatalogLessons({ termId: term, code: "FL2533" })).items[0];
  const pick = l => webApi.setWatchlistPick(id, l.code, term, l.jxbId);
  await pick(language);
  const occupied = collectOccupiedSlots((await readSchedule()).entries);
  const electives = (await webApi.queryCatalogLessons({
    termId: term, nature: "通识核心课程", limit: 6000,
  })).items;
  const free = electives.find(l => l.timeSlots.some(s => s.day === 1 && s.startPeriod <= 7 && s.endPeriod >= 7)
    && !lessonConflictsWithSlots(l, occupied));
  assert.ok(free);
  const overlap = electives.find(l => l.code !== free.code && lessonConflictsWithSlots(l, free.timeSlots));
  assert.ok(overlap);
  await webApi.addCodesToWatchlist(id, [free.code, overlap.code]);
  await pick(free);
  await pick(overlap);
  const selection = schedule => schedule.entries.flatMap(e =>
    e.offeredClasses.filter(c => c.picked).map(c => [e.code, c.lesson.jxbId, c.conflictsWith]));
  const selected = selection(await readSchedule());
  assert.equal(selected.length, 3);
  assert.ok(selected.find(([code]) => code === free.code)[2].some(s => s.startsWith(overlap.code)));
  const freshModule = await import("../src/lib/webApi.ts?reload");
  assert.deepEqual(selection(await freshModule.webApi.getWatchlistSchedule(id, term)), selected);
  assert.deepEqual(requests, ["/catalog/index.json", "/catalog/" + term + ".json"]);

  const client = new QueryClient({ defaultOptions: { queries: { staleTime: Infinity, retry: false } } });
  const sidebar = new QueryObserver(client, { queryKey: ["watchlist-schedule", id, term], queryFn: readSchedule });
  const plans = new QueryObserver(client, { queryKey: ["watchlists"], queryFn: () => webApi.listWatchlists() });
  const unsubscribe = [sidebar.subscribe(() => {}), plans.subscribe(() => {})];
  t.after(() => { unsubscribe.forEach(stop => stop()); client.clear(); });
  await webApi.clearCache("all");
  await sidebar.refetch();
  assert.equal(sidebar.getCurrentResult().data.catalogSynced, false);
  await loadWatchlistCatalog(client, term);
  const restored = sidebar.getCurrentResult().data;
  assert.equal(restored.catalogSynced, true);
  assert.deepEqual(selection(restored), selected);
  const recover = () => recoverMissingRatings(client, restored);
  await Promise.all([recover(), recover()]);
  await recover();
  assert.equal(scoreRequests, 1);
  assert.equal((await webApi.getWatchlistDetail(id)).syncedCodes, 0);

  // Another explicit clear permits a new attempt, including after an outage.
  await webApi.clearCache("all");
  client.removeQueries({ queryKey: ratingRecoveryKey });
  online = true;
  await loadWatchlistCatalog(client, term);
  await Promise.all([recover(), recover()]);
  assert.equal(scoreRequests, 1 + restored.entries.length);
  const rated = sidebar.getCurrentResult().data.entries.find(e => e.code === language.code);
  assert.equal(rated.bestOfferedScore, 4.6);
  assert.equal((await webApi.getWatchlistDetail(id)).syncedCodes, 1);
  assert.equal(plans.getCurrentResult().data.find(plan => plan.id === id).courseCount, 1);
  assert.deepEqual(selection(sidebar.getCurrentResult().data), selected);
});
