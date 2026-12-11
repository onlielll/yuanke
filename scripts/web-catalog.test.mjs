import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { QueryClient, QueryObserver } from "@tanstack/react-query";
import { ls, db, configureJcourseKey } from "./web-test-env.mjs";

const { getWebWorkerBaseUrl, setWebWorkerBaseUrl, getWebReviewApiBaseUrl, setWebReviewApiBaseUrl, webApi } = await import("../src/lib/webApi.ts");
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
  const offlineFallback = await webApi.listCatalogSemesters(true);
  assert.equal(offlineFallback[0].termId, next);
  assert.equal(offlineFallback[0].offline, true);
  assert.deepEqual(JSON.parse(ls.get(key)).rows, live);
  index = live;
  const recoveredList = await webApi.listCatalogSemesters(true);
  assert.equal(recoveredList[0].offline, undefined);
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

test("验证期间更换服务或清除 Key，迟到的成功响应不能写回凭证", async t => {
  const candidate = "only-at-first-service";
  let finish;
  const calls = [];
  t.mock.method(globalThis, "fetch", (url, { signal }) => {
    calls.push({ url, signal });
    return new Promise(resolve => { finish = () => resolve(Response.json({ id: 7 })); });
  });
  t.after(() => { setWebReviewApiBaseUrl(""); return webApi.deleteJcourseKey(); });
  for (const change of [
    () => setWebReviewApiBaseUrl("https://new.example/api"),
    () => webApi.deleteJcourseKey(),
  ]) {
    const saving = webApi.saveJcourseKey(candidate);
    await change();
    assert.equal(calls.at(-1).signal.aborted, true);
    finish();
    assert.equal((await saving).valid, false);
    assert.equal((await webApi.getAppStatus()).jcourseKey.configured, false);
    await assert.rejects(webApi.searchTeachers("张"), /填写/);
    setWebReviewApiBaseUrl("");
  }
  assert.deepEqual(calls.map(c => c.url), ["/api/jcourse/me", "/api/jcourse/me"]);
});

test("验证提示不显示代理响应或凭证，区分权限、限流、超时与服务暂不可用", async t => {
  const candidate = "private-validation-fixture";
  let status;
  t.mock.method(globalThis, "fetch", () => Response.json({ error: candidate }, {
    status, headers: { "Retry-After": "12" },
  }));
  for (const [code, message] of [[401, /重新复制/], [403, /访问权限/], [429, /12 秒/],
    [502, /稍后再试/], [503, /稍后再试/], [504, /响应较慢/]]) {
    status = code;
    const result = await webApi.saveJcourseKey(candidate);
    assert.equal(result.valid, false);
    assert.match(result.message, message);
    assert.ok(!result.message.includes(candidate));
  }
});

test("清除凭证会中止教师列表并隐藏旧评分，导入的星标编号仍然可用", async t => {
  await configureJcourseKey(t, webApi);
  const course = { id: 939, code: "TEST939", name: "测试课" };
  await webApi.addStar(course.id);
  let teacherRequest;
  let started;
  const waiting = new Promise(resolve => { started = resolve; });
  const requests = t.mock.method(globalThis, "fetch", (url, { signal }) => {
    if (url.includes("/courses?")) return Response.json({ items: [course] });
    if (url.endsWith("/teacher/9")) return Response.json({ id: 9 });
    teacherRequest = signal;
    started();
    return new Promise((_, reject) => signal.addEventListener("abort", () => reject(signal.reason)));
  });
  await webApi.searchCourses({ query: course.code });
  assert.ok((await webApi.listStarredCourses()).some(c => c.code === course.code));
  const pending = assert.rejects(webApi.getTeacherCourses(9), { name: "AbortError" });
  await waiting;
  await webApi.deleteJcourseKey();
  await pending;
  assert.equal(teacherRequest.aborted, true);
  assert.equal((await webApi.listStarredCourses()).find(c => c.id === course.id).code, "");
  assert.equal(requests.mock.callCount(), 3);
});

test("批量评分遇到限流立即暂停，遵守等待提示并允许手动重试", async t => {
  await configureJcourseKey(t, webApi);
  const plan = await webApi.createWatchlist("限流测试");
  const upstream = t.mock.method(globalThis, "fetch", () =>
    Response.json({}, { status: 429, headers: { "Retry-After": "20" } }));
  const codes = ["TEST100", "TEST101"];
  const result = await webApi.syncWatchlistCodes(plan.id, codes, true);
  assert.equal(upstream.mock.callCount(), 1);
  assert.equal(result.pausedByRateLimit, true);
  assert.match(result.errorMessage, /20 秒/);
  upstream.mock.mockImplementation(() => Response.json({ items: [] }));
  assert.equal((await webApi.syncWatchlistCodes(plan.id, codes, true)).failed, 0);
});

test("目录刷新合并并发下载，单个页面退出不影响另一个读者，最后一个退出会停止请求", async t => {
  let started, finish;
  let requestSignal;
  const upstream = t.mock.method(globalThis, "fetch", (_url, { signal }) => {
    requestSignal = signal;
    started();
    return new Promise((resolve, reject) => {
      finish = () => resolve(Response.json([{ year: "2026-2027", semester: "1" }]));
      signal.addEventListener("abort", () => reject(signal.reason));
    });
  });
  for (const cancelBoth of [false, true]) {
    const a = new AbortController(), b = new AbortController();
    const waiting = new Promise(resolve => { started = resolve; });
    const first = webApi.listCatalogSemesters(true, a.signal);
    const second = webApi.listCatalogSemesters(true, b.signal);
    await waiting;
    await new Promise(resolve => setImmediate(resolve));
    a.abort();
    await assert.rejects(first, { name: "AbortError" });
    assert.equal(requestSignal.aborted, false);
    if (cancelBoth) {
      b.abort();
      await assert.rejects(second, { name: "AbortError" });
      assert.equal(requestSignal.aborted, true);
    } else {
      finish();
      assert.ok((await second).length);
    }
  }
  assert.equal(upstream.mock.callCount(), 2);
});

test("切换凭证清除旧详情和评分恢复记录，保留开课目录，重新读取课表与星标", async t => {
  const { refreshCommunityQueries, ratingRecoveryKey } = await import("../src/lib/watchlistQueries.ts");
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
  t.after(() => client.clear());
  for (const key of [["course-detail", 7], [...ratingRecoveryKey, "plan"], ["starred-summaries", [7]],
    ["catalog-sync", term], ["watchlist-schedule"], ["watchlist-detail"], ["starred-courses"], ["app-status"]]) {
    client.setQueryData(key, "previous");
  }
  refreshCommunityQueries(client);
  assert.equal(client.getQueryData(["course-detail", 7]), undefined);
  assert.equal(client.getQueryData([...ratingRecoveryKey, "plan"]), undefined);
  assert.equal(client.getQueryData(["starred-summaries", [7]]), undefined);
  for (const key of ["watchlist-schedule", "watchlist-detail", "starred-courses", "app-status"]) {
    assert.equal(client.getQueryState([key]).isInvalidated, true);
  }
  assert.equal(client.getQueryState(["catalog-sync", term]).isInvalidated, false);
});

test("跨设备星标补全仅取课程简介，清除 Key 后不会继续请求", async t => {
  await configureJcourseKey(t, webApi);
  const calls = [];
  const id = 811;
  await webApi.addStar(id);
  t.mock.method(globalThis, "fetch", url => {
    calls.push(url);
    return Response.json({ id, code: "CS1811", name: "导论" });
  });
  const signal = new AbortController().signal;
  assert.equal((await webApi.loadStarredSummary(id, signal)).starred, true);
  assert.equal((await webApi.listStarredCourses()).find(c => c.id === id).name, "导论");
  await webApi.deleteJcourseKey();
  await assert.rejects(webApi.loadStarredSummary(id, signal), /填写/);
  assert.deepEqual(calls, ["/api/jcourse/course/811"]);
});

test("索引库升级被另一标签页阻塞后能重试并关闭迟到的连接", async t => {
  const { webApi: fresh } = await import("../src/lib/webApi.ts?blocked-upgrade");
  let first;
  const normal = db.open.bind(db);
  const close = t.mock.fn();
  const open = t.mock.method(db, "open", () => {
    first = { result: { close } };
    queueMicrotask(() => first.onblocked());
    return first;
  });
  await assert.rejects(fresh.readStarIds(), /其他.*网页/);
  open.mock.mockImplementation(normal);
  assert.ok(Array.isArray(await fresh.readStarIds()));
  first.onsuccess();
  assert.equal(close.mock.callCount(), 1);
});

test("搜索中误贴个人 Key 不会发往 URL，自定义服务回显凭证不会写入课程缓存", async t => {
  await configureJcourseKey(t, webApi);
  const key = "personal-test-key";
  const upstream = t.mock.method(globalThis, "fetch", () =>
    Response.json({ items: [{ id: 997, code: "CS1000", name: key }] }));
  await assert.rejects(webApi.searchCourses({ query: key }), /请勿/);
  assert.equal(upstream.mock.callCount(), 0);
  await assert.rejects(webApi.searchCourses({ query: "CS1000" }), /异常内容/);
  assert.equal(db.stores.get("courses").has(997), false);
});

test("旧学期静态页缺失时，API 503/空数组/超时不被二次静态回退掩盖且恢复后可直接重试成功", async t => {
  const hist = "2025-2026_2";
  const rows = [
    { year: "2026-2027", semester: "1", updated_at: "2026-09-06" },
    { year: "2025-2026", semester: "2", updated_at: "2026-03-02" },
  ];
  const html = () => new Response("<!doctype html><html></html>", {
    status: 200,
    headers: { "content-type": "text/html; charset=utf-8" },
  });
  let mode = "503";
  let requests = [];
  t.mock.timers.enable({ apis: ["setTimeout"] });
  t.mock.method(globalThis, "fetch", async (url, init) => {
    requests.push(url);
    if (url === "/catalog/index.json" || url === "/api/catalog/index") return Response.json(rows);
    if (url === `/catalog/${hist}.json`) return html();
    if (url === `/api/catalog/term/${hist}`) {
      if (mode === "503") return Response.json({ error: "busy" }, { status: 503 });
      if (mode === "empty") return Response.json([]);
      if (mode === "timeout") {
        queueMicrotask(() => t.mock.timers.tick(8000));
        return new Promise((_, reject) =>
          init.signal.addEventListener("abort", () => reject(init.signal.reason), { once: true })
        );
      }
      return Response.json([{ kch: "MATH1201", kcmc: "高等数学", jxb_id: "h1", jxbzc: "2025级" }]);
    }
    throw new Error(`unexpected ${url}`);
  });

  // 1) 503 error on clean session (staticTried = true -> must NOT fetch static a second time)
  await webApi.clearCache("all");
  requests = [];
  mode = "503";
  await assert.rejects(webApi.syncCatalogSemester(hist), /服务暂时不可用/);
  assert.equal(requests.filter(u => u === `/catalog/${hist}.json`).length, 1);

  // 2) 200 empty array -> preserves empty-course error instead of HTML fallback error
  await webApi.clearCache("all");
  requests = [];
  mode = "empty";
  await assert.rejects(webApi.syncCatalogSemester(hist), /暂时无法读取本学期的课程/);
  assert.equal(requests.filter(u => u === `/catalog/${hist}.json`).length, 1);

  // 3) 8s timeout -> preserves timeout error instead of HTML fallback error
  await webApi.clearCache("all");
  requests = [];
  mode = "timeout";
  await assert.rejects(webApi.syncCatalogSemester(hist), /等待时间过长/);
  assert.equal(requests.filter(u => u === `/catalog/${hist}.json`).length, 1);

  // 4) Recovery without clearing cache succeeds immediately
  mode = "ok";
  const recovered = await webApi.syncCatalogSemester(hist);
  assert.equal(recovered.termId, hist);
  assert.equal(recovered.lessonCount, 1);
});

test("正式站点默认将课评请求切到国内 api.yuanke-app.xyz，其他来源保持同源且支持自定义覆盖", t => {
  const prevWindow = globalThis.window;
  t.after(() => {
    if (prevWindow === undefined) delete globalThis.window;
    else globalThis.window = prevWindow;
    setWebReviewApiBaseUrl("");
  });
  setWebReviewApiBaseUrl("");
  assert.equal(getWebReviewApiBaseUrl(), "");
  globalThis.window = { location: { origin: "https://yuanke-4qi.pages.dev" } };
  assert.equal(getWebReviewApiBaseUrl(), "https://api.yuanke-app.xyz");
  globalThis.window = { location: { origin: "https://yuanke-app.xyz" } };
  assert.equal(getWebReviewApiBaseUrl(), "https://api.yuanke-app.xyz");
  globalThis.window = { location: { origin: "https://self-host.example" } };
  assert.equal(getWebReviewApiBaseUrl(), "");
  globalThis.window = { location: { origin: "https://yuanke-4qi.pages.dev" } };
  setWebReviewApiBaseUrl("https://custom.example/");
  assert.equal(getWebReviewApiBaseUrl(), "https://custom.example");
});
