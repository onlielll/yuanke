import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { QueryClient, QueryObserver } from "@tanstack/react-query";
import { ls, db, configureJcourseKey } from "./web-test-env.mjs";

const { getWebWorkerBaseUrl, setWebWorkerBaseUrl, setWebReviewApiBaseUrl, webApi } = await import("../src/lib/webApi.ts");
const { recoverMissingRatings, loadWatchlistCatalog } = await import("../src/lib/watchlistQueries.ts");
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
  await configureJcourseKey(t, webApi);
  const requests = [];
  t.mock.method(globalThis, "fetch", async (url, init) => {
    assert.equal(new Headers(init.headers).get("X-Jcourse-Key"), "personal-test-key");
    requests.push(url.split("?")[0]);
    if (url.endsWith("/course/1")) return Response.json({ id: 1, code: "XX1001" });
    return Response.json({ items: [] });
  });
  await webApi.searchCourses({ query: "XX1001" });
  await webApi.getCourseDetail(1);
  assert.deepEqual(requests.slice(0, 3), [
    "https://review.example/api/jcourse/courses",
    "https://review.example/api/jcourse/course/1",
    "https://review.example/api/jcourse/course/1/reviews",
  ]);
  assert.ok(requests.every(url => !url.includes("/api/api/")));
});

test("评分超时中止等待响应及读取正文，主动取消保留原始原因", async t => {
  await configureJcourseKey(t, webApi);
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

test("静态目录秒开，过期与手动刷新发现新学期，正文成功保存后才更新版本", async t => {
  await webApi.clearCache("all");
  const key = "yuanke_web_v1:catalog_index";
  const next = "2026-2027_2";
  const old = [{ year: "2026-2027", semester: "1", updated_at: "2026-09-06" }];
  const live = [{ ...old[0], updated_at: "2026-12-01" }, { ...old[0], semester: "2" }];
  const requests = [];
  let index = live;
  let body = [{ kch: "NEW" }];
  t.mock.method(globalThis, "fetch", async url => {
    requests.push(url);
    if (url === "/catalog/index.json") return Response.json(old);
    if (url === "/api/catalog/index") return Response.json(index);
    if (url === "/catalog/" + term + ".json") return Response.json([{ kch: "OLD" }]);
    if (url.startsWith("/api/catalog/term/")) return Response.json(body);
    throw Error(url);
  });
  assert.equal((await webApi.syncCatalogSemester(term)).updatedAt, old[0].updated_at);
  assert.deepEqual(requests.splice(0), ["/catalog/index.json", "/catalog/" + term + ".json"]);
  ls.set(key, JSON.stringify({ ...JSON.parse(ls.get(key)), checkedAt: Date.now() - 16 * 60000 }));
  assert.equal((await webApi.listCatalogSemesters())[0].termId, next);
  await webApi.syncCatalogSemester(next);
  assert.deepEqual(requests.splice(0), ["/api/catalog/index", "/api/catalog/term/" + next]);
  const stored = () => db.stores.get("catalog_terms").get(term);
  for (const fail of ["empty", "abort"]) {
    if (fail === "empty") body = [];
    else {
      body = [{ kch: "NEW" }];
      db.abortNextWrite("catalog_terms");
    }
    if (fail === "empty") await webApi.syncCatalogSemester(term);
    else await assert.rejects(webApi.syncCatalogSemester(term));
    assert.deepEqual([stored().installedUpdatedAt, stored().lessons[0].code], ["2026-09-06", "OLD"]);
  }
  await webApi.syncCatalogSemester(term, true);
  assert.deepEqual([stored().installedUpdatedAt, stored().lessons[0].code], ["2026-12-01", "NEW"]);
  assert.deepEqual(requests.splice(0), ["/api/catalog/term/" + term, "/api/catalog/term/" + term,
    "/api/catalog/index", "/api/catalog/term/" + term]);
  index = [];
  assert.equal((await webApi.listCatalogSemesters(true))[0].termId, next);
  assert.deepEqual(JSON.parse(ls.get(key)).rows, live);
  index = live;
  ls.set(key, "{damaged");
  assert.equal((await webApi.listCatalogSemesters())[0].termId, next);
  assert.equal(requests.at(-1), "/api/catalog/index");
});

test("修复旧版空目录，较慢的下载不能覆盖另一个标签页刚保存的新版", async t => {
  await webApi.clearCache("all");
  const catalog = () => db.stores.get("catalog_terms");
  catalog().set(term, { termId: term, scheduleParsingVersion: 3, installedUpdatedAt: "2026-12-01",
    rawRows: [], lessons: [] });
  let updateDuringDownload = false;
  t.mock.method(globalThis, "fetch", async url => {
    if (url === "/api/catalog/index") return Response.json([
      { year: "2026-2027", semester: "1", updated_at: "2026-12-01" },
    ]);
    assert.equal(url, "/api/catalog/term/" + term);
    if (updateDuringDownload) {
      const fresh = catalog().get(term);
      catalog().set(term, { ...fresh, installedUpdatedAt: "2026-12-02", rawRows: [{ kch: "NEW" }],
        lessons: fresh.lessons.map(l => ({ ...l, code: "NEW" })) });
    }
    return Response.json([{ kch: "OLD" }]);
  });
  await webApi.listCatalogSemesters(true);
  assert.equal((await webApi.syncCatalogSemester(term)).lessonCount, 1);
  updateDuringDownload = true;
  assert.equal((await webApi.syncCatalogSemester(term, true)).updatedAt, "2026-12-02");
  assert.equal(catalog().get(term).lessons[0].code, "NEW");
});

test("远端正文不可用时，静态回退只记录随包版本，自定义服务直接读取远端", async t => {
  await webApi.clearCache("all");
  const requests = [];
  t.mock.method(globalThis, "fetch", async url => {
    requests.push(url);
    if (url.endsWith("/api/catalog/index")) return Response.json([
      { year: "2026-2027", semester: "1", updated_at: "2026-12-01" },
    ]);
    if (url.startsWith("/catalog/")) return staticFile(url);
    if (url.startsWith("https://custom.example/")) return Response.json([{ kch: "NEW" }]);
    return new Response("", { status: 503 });
  });
  assert.equal((await webApi.syncCatalogSemester(term, true)).updatedAt, "2026-09-06");
  assert.deepEqual(requests.splice(0), ["/api/catalog/index", "/api/catalog/term/" + term,
    "/catalog/index.json", "/catalog/" + term + ".json"]);
  setWebWorkerBaseUrl("https://custom.example/api/");
  t.after(() => ls.delete(workerKey));
  await webApi.listCatalogSemesters();
  assert.equal((await webApi.syncCatalogSemester(term)).updatedAt, "2026-12-01");
  assert.deepEqual(requests, ["https://custom.example/api/catalog/index", "https://custom.example/api/catalog/term/" + term]);
});

test("同源代理凭个人 Key 读取评分、评价正文、上游趋势与教师课程", async t => {
  await configureJcourseKey(t, webApi);
  const requests = [];
  t.mock.method(globalThis, "fetch", async (url, init) => {
    assert.equal(new Headers(init.headers).get("X-Jcourse-Key"), "personal-test-key");
    assert.equal(init.redirect, "error");
    requests.push(url.split("?")[0]);
    if (url.includes("/reviews?")) return Response.json({ items: [{ id: 2, content: "评价", semester: "春", rating: 5 }] });
    if (url.endsWith("/trend")) return Response.json({ items: [{ semester: "春", rating_avg: 4.1, count: 10 }] });
    if (url.includes("/teacher")) return Response.json(url.endsWith("/teacher/1") ? { id: 1 } : { items: [] });
    return Response.json({ id: 1005, code: "MUSI1005", rating: { score: 4.8, count: 1, distribution: [0,0,0,0,1] } });
  });
  for (const force of [false, false, true]) {
    const detail = await webApi.getCourseDetail(1005, force);
    assert.equal(detail.course.rating.score, 4.8);
    assert.equal(detail.reviews[0].content, "评价");
    assert.deepEqual(detail.trends, [{ semester: "春", avg: 4.1, count: 10 }]);
  }
  await webApi.searchTeachers("姓名");
  await webApi.getTeacherCourses(1);
  const course = "/api/jcourse/course/1005";
  assert.deepEqual(requests, [course, course + "/reviews", course + "/trend",
    course, course + "/reviews", course + "/trend", "/api/jcourse/teachers",
    "/api/jcourse/teacher/1", "/api/jcourse/teacher/1/courses"]);
});

test("未填 Key 时课评请求在本地拒绝，验证通过才保存，删除后立即失效", async t => {
  const calls = [];
  const candidate = "valid-test-credential";
  t.mock.method(globalThis, "fetch", async (url, init) => {
    const key = new Headers(init?.headers).get("X-Jcourse-Key");
    calls.push([url, key]);
    if (url === "/api/jcourse/me" && key === candidate) {
      return Response.json({ id: 3, username: "student", role: "user" });
    }
    return Response.json({ error: "无效" }, { status: 401 });
  });
  const status = () => webApi.getAppStatus();
  await webApi.deleteJcourseKey();
  for (const call of [
    () => webApi.searchCourses({ query: "音乐" }), () => webApi.searchTeachers("王"),
    () => webApi.getCourseDetail(1005), () => webApi.getTeacherCourses(1),
    () => webApi.fetchReviewsForCourses([1005], true),
    () => webApi.syncWatchlistCodes("plan", null, true),
  ]) await assert.rejects(call, /设置.*Key/);
  assert.equal((await status()).jcourseKey.configured, false);
  assert.equal(calls.length, 0);

  assert.equal((await webApi.saveJcourseKey("rejected")).valid, false);
  assert.equal((await status()).jcourseKey.configured, false);
  assert.equal((await webApi.saveJcourseKey("  " + candidate + "  ")).valid, true);
  const fresh = (await import("../src/lib/webApi.ts?key-reload")).webApi;
  assert.equal((await fresh.getAppStatus()).jcourseKey.configured, true);
  assert.equal((await fresh.saveJcourseKey("bad-replacement")).valid, false);
  assert.equal((await fresh.verifyJcourseKey()).valid, true);
  assert.deepEqual(calls, ["rejected", candidate, "bad-replacement", candidate].map(key => ["/api/jcourse/me", key]));
  setWebReviewApiBaseUrl("https://another.example");
  await assert.rejects(fresh.searchCourses({ query: "课程" }), /设置.*Key/);
  assert.equal(calls.length, 4);
  setWebReviewApiBaseUrl("");
  await fresh.deleteJcourseKey();
  await assert.rejects(webApi.getCourseDetail(1005), /设置.*Key/);
  assert.equal((await status()).jcourseKey.configured, false);
  assert.equal(calls.length, 4);
});

test("评分只补拉缺失课号，取消或失败后仍能重试", async t => {
  await configureJcourseKey(t, webApi);
  const client = new QueryClient();
  t.after(() => client.clear());
  const schedule = { catalogSynced: true, watchlistId: "partial", entries: [
    { code: "RATED", allCachedCourses: [{ rating: { count: 1, score: 4.5 } }] },
    { code: "MISSING", allCachedCourses: [] },
  ] };
  const outcomes = [{ cancelled: true }, { failed: 1 }, { failed: 0 }];
  const sync = t.mock.method(webApi, "syncWatchlistCodes", async (_id, codes) => {
    assert.deepEqual(codes, ["MISSING"]);
    return outcomes.shift();
  });
  for (let i = 0; i < 2; i++) await assert.rejects(recoverMissingRatings(client, schedule));
  await recoverMissingRatings(client, schedule);
  await recoverMissingRatings(client, schedule);
  assert.equal(sync.mock.callCount(), 3);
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
  await configureJcourseKey(t, webApi);
  const recover = () => recoverMissingRatings(client, restored);
  await assert.rejects(Promise.all([recover(), recover()]));
  assert.equal(scoreRequests, 1);
  assert.equal((await webApi.getWatchlistDetail(id)).syncedCodes, 0);

  online = true;
  await Promise.all([recover(), recover()]);
  assert.equal(scoreRequests, 1 + restored.entries.length);
  const rated = sidebar.getCurrentResult().data.entries.find(e => e.code === language.code);
  assert.equal(rated.bestOfferedScore, 4.6);
  assert.equal((await webApi.getWatchlistDetail(id)).syncedCodes, 1);
  assert.equal(plans.getCurrentResult().data.find(plan => plan.id === id).courseCount, 1);
  assert.deepEqual(selection(sidebar.getCurrentResult().data), selected);
});
