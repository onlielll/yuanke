import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import test from "node:test";

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier.startsWith("@/")) {
      return { url: new URL(`../src/${specifier.slice(2)}.ts`, import.meta.url).href, shortCircuit: true };
    }
    return nextResolve(specifier, context);
  },
});
const { api } = await import("../src/lib/tauri.ts");
const { applySyncBundle, readSyncToken, exportSyncToken } = await import("../src/lib/syncTransfer.ts");
const term = "2026-2027_1";
const nextTerm = "2026-2027_2";
const ls = new Map();
globalThis.localStorage = {
  getItem: key => ls.get(key) ?? null,
  setItem: (key, value) => ls.set(key, value),
  removeItem: key => ls.delete(key),
};

// Exercise the real Web API against isolated object stores. Transactions see
// the latest committed state and can be aborted between put and completion.
function memoryDb() {
  const stores = new Map();
  let queue = Promise.resolve();
  let abortStore;
  const db = {
    objectStoreNames: { contains: name => stores.has(name) },
    createObjectStore(name) {
      const values = new Map();
      stores.set(name, values);
      return { put: (v, k) => values.set(k, structuredClone(v)) };
    },
    transaction(names, mode) {
      const scope = Array.isArray(names) ? names : [names];
      const requests = [];
      let aborted = false;
      const enqueue = (store, operation) => {
        const req = {};
        requests.push(data => {
          req.result = operation(data.get(store));
          req.onsuccess?.();
        });
        return req;
      };
      const tx = {
        abort: () => { aborted = true; },
        objectStore: store => ({
          get: k => enqueue(store, data => structuredClone(data.get(k))),
          getAll: () => enqueue(store, data => structuredClone([...data.values()])),
          put: (v, k) => enqueue(store, data => data.set(k, structuredClone(v))),
          clear: () => enqueue(store, data => data.clear()),
        }),
      };
      queue = queue.then(() => {
        const data = new Map(scope.map(name => [name, structuredClone(stores.get(name))]));
        for (const request of requests) {
          if (aborted) break;
          request(data);
        }
        if (mode === "readwrite" && scope.includes(abortStore)) {
          aborted = true;
          abortStore = null;
        }
        if (aborted) return tx.onabort?.();
        if (mode === "readwrite") for (const [name, values] of data) stores.set(name, values);
        tx.oncomplete?.();
      });
      return tx;
    },
  };
  return {
    stores,
    abortNextWrite: name => { abortStore = name; },
    open() {
      const req = { result: db };
      queueMicrotask(() => {
        if (!stores.size) req.onupgradeneeded();
        req.onsuccess();
      });
      return req;
    },
  };
}

const db = memoryDb();
globalThis.indexedDB = db;
const pack = value => "YKS1:" + Buffer.from(JSON.stringify(value)).toString("base64url");
const basePlan = { id: "original", n: "我的计划", t: term, g: "", c: ["CS1501"], p: {} };
const bundle = (plans, stars = []) => ({ v: 1, ts: 1, plans, stars });

test("旧网页迁移后清空缓存，仍可导出原始选班和星标，跨学期重复导入不覆盖", async t => {
  ls.set("yuanke_web_v1:watchlists", JSON.stringify([{
    id: basePlan.id, name: basePlan.n, termId: term, groupName: "", codes: [{ code: "CS1501" }],
    createdAt: "", updatedAt: "",
  }]));
  ls.set("yuanke_web_v1:picks", JSON.stringify({ original: { [term]: { CS1501: "班一" } } }));
  ls.set("yuanke_web_v1:stars", "[42]");
  await api.clearCache("all");
  const { token } = await exportSyncToken();
  const exported = readSyncToken("https://example.test/#sync=" + token);
  assert.deepEqual(exported.plans, [{ ...basePlan, p: { CS1501: "班一" } }]);
  assert.deepEqual(exported.stars, [42]);

  const prepared = [];
  t.mock.method(api, "syncCatalogSemester", async semester => {
    prepared.push(semester);
    db.stores.get("catalog_terms").set(semester, {
      termId: semester, scheduleParsingVersion: 2,
      lessons: [{ jxbId: "班一", code: "CS1501" }],
    });
  });
  t.mock.method(api, "getCourseDetail", async () => ({}));
  assert.deepEqual((await applySyncBundle(exported)).issues, []);
  // A compatible unbound snapshot can use the target plan's existing semester.
  assert.deepEqual((await applySyncBundle(bundle([{ ...exported.plans[0], t: "" }]))).issues, []);
  const other = { ...basePlan, t: nextTerm, c: ["MA1501"], p: { MA1501: "没有的班" } };
  const restore = async plan => applySyncBundle(readSyncToken(pack(bundle([plan]))));
  const result = await restore(other);
  assert.equal(result.issues.length, 1);
  assert.match(result.issues[0], /MA1501.*没有的班.*目录/);
  await restore(other);
  const { id: _old, ...legacy } = other;
  await restore(legacy);
  await restore({ ...legacy, t: "2024-2025_1", p: {} });
  await restore({ ...basePlan, id: "independent", p: {} });
  const saved = await api.readSyncPlans();
  assert.equal(saved.length, 4);
  assert.equal(saved.filter(p => p.termId === nextTerm).length, 1);
  assert.deepEqual(saved.find(p => p.id === basePlan.id && p.termId === term).codes, ["CS1501"]);
  assert.ok(prepared.includes(term) && prepared.includes(nextTerm));
});

test("空设备导入口令后再导出，方案身份、原始选班与星标可往返", async t => {
  await api.readSyncPlans();
  const personal = db.stores.get("personal");
  personal.set("plans", []);
  personal.set("stars", new Set());
  const snapshot = { ...basePlan, p: { CS1501: "班一" } };
  t.mock.method(api, "syncCatalogSemester", async semester => {
    db.stores.get("catalog_terms").set(semester, {
      scheduleParsingVersion: 2, lessons: [{ code: "CS1501", jxbId: "班一" }],
    });
  });
  t.mock.method(api, "getCourseDetail", async () => { throw new Error("离线"); });
  const result = await applySyncBundle(readSyncToken(pack(bundle([snapshot], [321]))));
  assert.deepEqual([result.mergedPlans, result.mergedCodes, result.mergedStars], [1, 1, 1]);
  assert.match(result.issues.join(" "), /321 的星标已保存/);
  await api.clearCache("all");
  const exported = readSyncToken((await exportSyncToken()).token);
  assert.deepEqual(exported.plans, [snapshot]);
  assert.deepEqual(exported.stars, [321]);
});

test("两处同时编辑不同方案均可保存，替换专业提交失败会保留原课号和选班", async () => {
  const a = await api.createWatchlist("A");
  const b = await api.createWatchlist("B");
  await Promise.all([api.addCodesToWatchlist(a.id, ["CS1501"]), api.addCodesToWatchlist(b.id, ["EE1501"])]);
  await api.setWatchlistTerm(a.id, term, "旧专业");
  const lesson = { jxbId: "old", code: "CS1501" };
  const replacement = { jxbId: "new", code: "CS2501", jxbzc: "新专业", courseNature: "必修" };
  db.stores.get("catalog_terms").set(term, {
    scheduleParsingVersion: 2, lessons: [lesson, replacement].map(l => ({ jxbzc: "", ...l })),
  });
  await api.setWatchlistPick(a.id, "CS1501", term, "old");
  const replace = () => api.importCatalogGroupToWatchlist({
    watchlistId: a.id, termId: term, groupName: "新专业", includeLimitedElective: false, replaceExisting: true,
  });
  const [stale, renamed] = await Promise.allSettled([replace(), api.renameWatchlist(a.id, "改名")]);
  assert.equal(renamed.status, "fulfilled");
  assert.equal(stale.status, "rejected");
  assert.match(stale.reason.message, /刚刚有了新改动/);
  db.abortNextWrite("personal");
  await assert.rejects(replace, /未能保存/);
  const raw = await api.readSyncPlans();
  const original = raw.find(p => p.id === a.id);
  assert.deepEqual(original.codes, ["CS1501"]);
  assert.equal(original.groupName, "旧专业");
  assert.equal(original.picks[term].CS1501, "old");
  assert.deepEqual(raw.find(p => p.id === b.id).codes, ["EE1501"]);
  await replace();
  const replaced = (await api.readSyncPlans()).find(p => p.id === a.id);
  assert.deepEqual(replaced.codes, ["CS2501"]);
  assert.deepEqual(replaced.picks, {});
});

test("导出与导入共用数量、名称和总长度上限，超出时整段拒绝", async t => {
  const rawPlans = t.mock.method(api, "readSyncPlans");
  const stars = t.mock.method(api, "readStarIds");
  const codes = Array.from({ length: 121 }, (_, i) => "CS" + (1000 + i));
  const ids = Array.from({ length: 301 }, (_, i) => i + 1);
  const check = async (plans, starIds, error) => {
    rawPlans.mock.mockImplementation(async () => plans.map(p => ({
      id: p.id, name: p.n, termId: p.t, groupName: p.g, codes: p.c, picks: { [p.t]: p.p },
    })));
    stars.mock.mockImplementation(async () => starIds);
    const imported = () => readSyncToken(pack(bundle(plans, starIds)));
    if (error) {
      await assert.rejects(exportSyncToken, error);
      assert.throws(imported, error);
    } else {
      const { token } = await exportSyncToken();
      assert.deepEqual(readSyncToken(token).plans, imported().plans);
      assert.deepEqual(readSyncToken(token).stars, starIds);
    }
  };
  await check(Array(20).fill(basePlan), ids.slice(1), null);
  await check([{ ...basePlan, n: "名".repeat(40), g: "组".repeat(60), c: codes.slice(1) }], [], null);
  await check(Array(21).fill(basePlan), [], /20 个方案/);
  await check([{ ...basePlan, c: codes }], [], /120 个课号/);
  await check([basePlan], ids, /300 个星标/);
  await check([{ ...basePlan, n: "名".repeat(41) }], [], /40 个字符/);
  await check([{ ...basePlan, g: "组".repeat(61) }], [], /60 个字符/);
  await check([{ ...basePlan, p: { CS1501: "班".repeat(18000) } }], [], /65536/);
  stars.mock.mockImplementation(async () => { throw new Error("读取失败"); });
  await assert.rejects(exportSyncToken, /读取失败/);
});

test("网页密钥仅供保存时的服务地址使用，清空地址或更换端口后不能沿用", async t => {
  const sent = [];
  t.mock.method(globalThis, "fetch", async (url, init) => {
    sent.push([new URL(url).origin, init.headers.Authorization]);
    return new Response("{}");
  });
  const input = { provider: "custom", activeProvider: "custom", model: "m", aiPrivacyAccepted: true };
  const save = (baseUrl, apiKey) => api.saveAiConfig({ ...input, baseUrl, apiKey });
  const probe = (baseUrl, apiKey) => api.testAiConnection({ ...input, baseUrl, apiKey });
  await save("https://API.example.test:443/v1", "test-key");
  assert.ok((await probe("https://api.example.test/v2")).ok);
  assert.ok(!(await probe("https://api.example.test:8443")).ok);
  const cfgKey = "yuanke_web_v1:ai_cfg";
  const cfg = JSON.parse(ls.get(cfgKey));
  cfg.providers.custom.baseUrl = "https://elsewhere.test";
  ls.set(cfgKey, JSON.stringify(cfg));
  assert.ok(!(await probe("https://elsewhere.test")).ok);
  t.mock.method(api, "generateAiChatPack", async () => ({ markdown: "课程资料", reviewCount: 1 }));
  await assert.rejects(() => api.summarizeCourseAi("test", 1, true), /重新填写密钥/);
  await save("");
  await save("https://elsewhere.test");
  assert.ok(!(await probe("https://elsewhere.test")).ok);
  assert.deepEqual(sent, [["https://api.example.test", "Bearer test-key"]]);
  for (const url of ["http://api.test", "http://localhost.example.test", "http://[::2]"]) {
    await assert.rejects(() => save(url, "test-key"), /HTTPS/);
    assert.ok(!(await probe(url, "test-key")).ok);
  }
  for (const url of ["http://localhost:8000", "http://127.0.0.1", "http://[::1]"]) {
    await save(url, "local-key");
    assert.ok((await probe(url)).ok);
  }
});

test("评价正文、学期和评分一同更新，过期刷新失败或提交中止不会改动原缓存", async t => {
  const course = { id: 7001, code: "CS7001", name: "课程", rating: { count: 1, distribution: [0,0,0,0,1] },
    offered_courses: [{ semester: { name: "秋季" } }], same_code_courses: [{ id: 7002, code: "CS7001", name: "同课" }] };
  let rejectReviews = false;
  let calls = 0;
  t.mock.method(globalThis, "fetch", async url => {
    calls++;
    if (url.includes("/courses?")) return Response.json({ items: [course] });
    if (!url.includes("/reviews?")) return Response.json(course);
    if (rejectReviews) return Response.json({}, { status: 503 });
    return Response.json({ items: [{ id: 1, rating: 5, semester: "春季", content: "不错", vote: { like_count: 2, dislike_count: 1 } }] });
  });
  const detail = await api.getCourseDetail(course.id, true);
  assert.deepEqual(detail.offeredSemesters, ["秋季", "春季"]);
  assert.deepEqual(detail.sameCodeCourses.map(c => c.id), [7002]);
  assert.deepEqual([detail.reviews[0].likeCount, detail.reviews[0].dislikeCount], [2, 1]);
  assert.equal((await api.fetchReviewsForCourses([course.id], false)).skippedCached, 1);
  assert.equal(calls, 2);
  const courses = db.stores.get("courses");
  const original = { ...courses.get(course.id), reviewsFetchedAt: "2000-01-01" };
  courses.set(course.id, original);
  rejectReviews = true;
  const failed = await api.fetchReviewsForCourses([course.id], false);
  assert.deepEqual([failed.processed, failed.failed, failed.skippedCached], [0, 1, 0]);
  await assert.rejects(api.getCourseDetail(course.id, true));
  rejectReviews = false;
  db.abortNextWrite("reviews");
  await assert.rejects(api.getCourseDetail(course.id, true));
  assert.deepEqual(db.stores.get("courses").get(course.id), original);
  for (const rating of [{ count: 3 }, { count: 0 }, { count: 1, distribution: [0,0,0,0,0] }]) {
    db.stores.get("courses").set(course.id, original);
    course.rating = rating;
    const { items } = await api.searchCourses({ query: course.code });
    assert.deepEqual(items[0].rating.distribution, [0,0,0,0,0]);
  }
});

test("对比包按需获取评价，缺课与重复课号不会虚增课程数；没有正文时不调用 AI", async t => {
  const fetch = t.mock.method(globalThis, "fetch", async () => Response.json({}, { status: 404 }));
  const params = { courseIds: [7001, 7001, 99999], ensureReviews: false };
  const pack = await api.generateAiChatPack(params);
  assert.deepEqual([pack.courseCount, pack.reviewCount, pack.missingReviewCourseIds], [1, 1, [99999]]);
  assert.equal(fetch.mock.callCount(), 0);
  const calls = [];
  fetch.mock.mockImplementation(async (url, init) => {
    calls.push([String(url), init?.method]);
    return Response.json({}, { status: 404 });
  });
  await assert.rejects(api.compareCoursesAi("empty", [99999]), /没有可供总结的评价/);
  assert.ok(calls.length > 0 && calls.every(([, method]) => method !== "POST"));
});
