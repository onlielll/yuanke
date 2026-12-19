import assert from "node:assert/strict";
import test from "node:test";
import { db, ls, configureJcourseKey } from "./web-test-env.mjs";

const { api } = await import("../src/lib/tauri.ts");
const { setWebReviewApiBaseUrl } = await import("../src/lib/webApi.ts");
const { applySyncBundle } = await import("../src/lib/syncTransfer.ts");
const termId = "2026-2027_1";
const code = "CS1501";
const store = name => db.stores.get(name);
const classes = (...ids) => store("catalog_terms").set(termId, { termId, scheduleParsingVersion: 5,
  lessons: ids.map(jxbId => ({ code, jxbId, jxbzc: "", name: "课程", mainTeacher: "老师",
    scheduleText: "周一1节", timeSlots: [{ day: 1, startPeriod: 1, endPeriod: 1, weekMask: 1 }] })) });

async function create(codes = [code]) {
  const { id } = await api.createWatchlist("方案");
  await api.setWatchlistTerm(id, termId, "专业");
  await api.addCodesToWatchlist(id, codes);
  classes("a", "b", "c");
  await api.setWatchlistPick(id, code, termId, "a");
  return id;
}
const raw = async id => (await api.readSyncPlans()).find(p => p.id === id);

test("Web 方案复制、快照与海选核对按学期保存，批量移除及删除不留关联数据", async () => {
  const id = await create([code, "B", "C", "D"]);
  store("personal").get("plans").find(p => p.id === id).codes[0].note = "备注";
  const rush = { ...await api.getRushPlan(id), courseOrder: [code], lockedCodes: [code],
    doneCodes: [code], excludedCodes: ["C"], classRanks: { [code]: ["a", "b"] } };
  await assert.rejects(api.saveRushPlan({ ...rush, termId: "old" }), /学期/);
  await assert.rejects(api.saveRushPlan({ ...rush, courseOrder: ["X"] }), /课号/);
  const saved = await api.saveRushPlan(rush);
  assert.deepEqual(await api.getRushPlan(id, termId), saved);
  assert.deepEqual(saved.excludedCodes, ["C"]);
  const snap = await api.saveTrialSnapshot(id);
  assert.deepEqual(snap.entries[0], { code, pickedJxbId: "a", teacher: "老师", courseName: "课程",
    scheduleText: "周一1节", backupJxbIds: ["b"] });
  await assert.rejects(api.saveTrialSnapshot(id), /快照.*覆盖/);
  const audit = { watchlistId: id, termId, updatedAt: "", extraCodes: ["E", "E"], items: {
    [code]: { status: "switched", actualJxbId: "b" }, B: { status: "dropped", note: "落选" },
    C: { status: "unreviewed" }, D: { status: "matched" },
  } };
  await assert.rejects(api.saveLotteryAudit({ ...audit, termId: "old" }), /学期/);
  await api.saveLotteryAudit({ ...audit, items: { ...audit.items, D: { status: "switched", actualJxbId: "invalid" } } });
  const apply = () => api.applyLotteryAuditToPlan(id, { addDroppedToRush: true });
  await assert.rejects(apply, /换班/);
  assert.deepEqual((await raw(id)).picks[termId], { [code]: "a" });
  assert.deepEqual(await api.getRushPlan(id), saved);
  const savedAudit = await api.saveLotteryAudit(audit);
  const fresh = (await import("../src/lib/webApi.ts?reopen")).webApi;
  assert.deepEqual(await fresh.getLotteryAudit(id), savedAudit);
  const counts = r => [r.switchedCount, r.addedExtraCount, r.addedToRushCount];
  assert.deepEqual(counts(await api.applyLotteryAuditToPlan(id)), [1, 1, 0]);
  assert.deepEqual(counts(await apply()), [0, 0, 1]);
  assert.deepEqual(counts(await apply()), [0, 0, 0]);
  assert.deepEqual((await api.getRushPlan(id)).courseOrder, [code, "B"]);
  // Marking B done then re-applying audit with addDroppedToRush must clear B from doneCodes
  await api.saveRushPlan({ ...await api.getRushPlan(id), doneCodes: [code, "B"] });
  assert.deepEqual(counts(await apply()), [0, 0, 1]);
  assert.deepEqual((await api.getRushPlan(id)).doneCodes, [code]);
  assert.deepEqual(await fresh.getTrialSnapshot(id), snap);
  assert.equal((await api.saveTrialSnapshot(id, true)).entries[0].pickedJxbId, "b");
  // Overwriting snapshot resets old lottery audit
  assert.equal(await api.getLotteryAudit(id), null);

  const duplicate = () => api.duplicateWatchlist(id, "副本");
  const before = await api.readSyncPlans();
  db.abortNextWrite("personal");
  await assert.rejects(duplicate);
  assert.deepEqual(await api.readSyncPlans(), before);
  const copy = await duplicate();
  assert.equal(copy.groupName, "专业");
  assert.equal((await raw(copy.id)).picks[termId][code], "b");
  assert.equal((await api.getWatchlistDetail(copy.id)).groups.find(g => g.code === code).note, "备注");
  assert.deepEqual(await api.getRushPlan(copy.id), { ...await api.getRushPlan(id), watchlistId: copy.id });
  assert.equal(await api.getTrialSnapshot(copy.id), null);
  assert.equal(await api.getLotteryAudit(copy.id), null);
  await api.saveLotteryAudit({ watchlistId: id, termId, updatedAt: "", extraCodes: [], items: { C: { status: "matched" } } });
  const remove = t => api.removeCodesFromWatchlist(id, [code, "B"], t);
  await assert.rejects(remove("wrong"), /学期/);
  db.abortNextWrite("personal");
  await assert.rejects(remove(termId));
  assert.equal((await raw(id)).codes.length, 5);
  assert.equal((await remove(termId)).totalCodes, 3);
  assert.deepEqual((await raw(id)).picks[termId], {});
  const clean = await api.getRushPlan(id);
  assert.deepEqual([clean.courseOrder, clean.lockedCodes, clean.doneCodes, clean.classRanks], [[], [], [], {}]);
  // Trial snapshot stays immutable even after courses are removed from the current plan
  assert.equal((await api.getTrialSnapshot(id)).entries.length, 5);
  await api.removeCodeFromWatchlist(copy.id, code);
  assert.deepEqual((await api.getRushPlan(copy.id)).courseOrder, ["B"]);
  await api.deleteTrialSnapshot(id);
  assert.equal(await api.getTrialSnapshot(id), null);
  assert.equal(await api.getLotteryAudit(id), null);
  await api.saveTrialSnapshot(id);
  await api.deleteWatchlist(id);
  assert.equal(await api.getTrialSnapshot(id), null);
  assert.equal(await api.getLotteryAudit(id), null);
  await assert.rejects(api.getRushPlan(id));
});

test("目录内存仍有旧班时，单选与排课事务均以 IndexedDB 为准", async () => {
  const id = await create();
  await api.getWatchlistSchedule(id);
  classes("a", "c");
  await assert.rejects(api.setWatchlistPick(id, code, termId, "b"), /目录/);
  await assert.rejects(api.applySchedulePicks(id, termId, { [code]: "b" }, { [code]: "a" }, false), /换班/);
  await assert.rejects(api.setWatchlistPick(id, code, "wrong", null), /学期/);
  await assert.rejects(api.setWatchlistPick(id, "X", termId, null), /课号/);
  assert.equal((await raw(id)).picks[termId][code], "a");
  await api.applySchedulePicks(id, termId, { [code]: "c" }, { [code]: "a" }, false);
  assert.equal((await raw(id)).picks[termId][code], "c");
});

test("跨页广播与 storage 均清理目录内存，提前返回使用最新目录", async t => {
  const events = new EventTarget();
  let channel;
  globalThis.window = events;
  const previous = globalThis.BroadcastChannel;
  globalThis.BroadcastChannel = class { constructor() { channel = this; } };
  t.after(() => { delete globalThis.window; globalThis.BroadcastChannel = previous; });
  const tab = (await import("../src/lib/webApi.ts?another-tab")).webApi;
  const id = await create();
  const first = async () => (await tab.getWatchlistSchedule(id)).entries[0].offeredClasses[0].lesson.jxbId;
  assert.equal(await first(), "a");
  classes("d");
  channel.onmessage();
  assert.equal(await first(), "d");
  classes("e");
  events.dispatchEvent(Object.assign(new Event("storage"), { key: "yuanke_web_v1:catalog_changed" }));
  assert.equal(await first(), "e");
  classes("f");
  t.mock.method(globalThis, "fetch", async () => Response.json([{ year: "2026-2027", semester: "1" }]));
  await tab.syncCatalogSemester(termId);
  assert.equal(await first(), "f");
});

test("同步在拉目录期间保留新选班，取消后不继续写班次和星标", async t => {
  const id = await create();
  const bundle = { v: 1, ts: 1, stars: [1234], plans: [{ id, n: "方案", t: termId, g: "", c: [code], p: { [code]: "b" } }] };
  const ctl = new AbortController();
  const sync = t.mock.method(api, "syncCatalogSemester", async () => api.setWatchlistPick(id, code, termId, "c"));
  const result = await applySyncBundle({ ...bundle, stars: [] });
  assert.match(result.issues[0], /保留本地/);
  sync.mock.mockImplementation(async () => ctl.abort());
  await assert.rejects(applySyncBundle(bundle, ctl.signal), { name: "AbortError" });
  await assert.rejects(applySyncBundle(bundle, ctl.signal), { name: "AbortError" });
  assert.equal((await raw(id)).picks[termId][code], "c");
  assert.ok(!(await api.readStarIds()).includes(1234));
});

test("换 Key 和清 Key 立即移除派生数据，保留个人方案和目录，无 Key 拒绝 AI 与 CSV", async t => {
  const id = await create();
  await configureJcourseKey(t, api);
  t.mock.method(globalThis, "fetch", async () => Response.json({ id: 2 }));
  for (const change of [() => api.saveJcourseKey("second-key"), () => api.deleteJcourseKey()]) {
    const names = ["courses", "reviews", "ai_summaries"];
    for (const name of names) store(name).set(1, { private: true });
    ls.set("yuanke_web_v1:synced_codes", "{}");
    await change();
    for (const name of names) assert.equal(store(name).size, 0);
    assert.ok(!ls.has("yuanke_web_v1:synced_codes"));
    assert.ok(store("catalog_terms").has(termId));
    assert.ok(await raw(id));
  }
  await assert.rejects(api.generateAiChatPack({ courseIds: [1], ensureReviews: false }), /Key/);
  await assert.rejects(api.exportCsv({ filePath: "a.csv" }), /Key/);
  for (const host of ["example.org", "localhost.example.org", "127.0.0.2"]) {
    assert.throws(() => setWebReviewApiBaseUrl("http://" + host), /HTTPS/);
  }
  for (const base of ["http://localhost:8000", "http://127.0.0.1", "https://example.org", ""]) setWebReviewApiBaseUrl(base);
});

test("评价按真实页码与排序加载，远端同课摘要优先，提前空页不标记同步成功", async t => {
  const id = await create();
  await configureJcourseKey(t, api);
  const seen = [];
  t.mock.method(globalThis, "fetch", async url => {
    const { pathname, searchParams } = new URL(url, "https://example.test");
    const page = Number(searchParams.get("page"));
    if (pathname.endsWith("/courses")) return Response.json({ total: 101, items: page === 1 ? [{ id: 2, code, name: "旧" }] : [] });
    if (pathname.endsWith("/trend")) return Response.json([]);
    if (pathname.endsWith("/reviews")) {
      seen.push([page, searchParams.get("order_by")]);
      return Response.json({ total: 51, page, items: Array.from({ length: page === 1 ? 50 : 1 }, (_, i) => ({ id: (page - 1) * 50 + i + 1 })) });
    }
    return Response.json({ id: 1, code, name: "课", same_code_courses: [{ id: 2, name: "新", rating: { score: 4 } }] });
  });
  const sync = await api.syncWatchlistCodes(id, [code], true);
  assert.equal(sync.failed, 1);
  assert.ok(!ls.has("yuanke_web_v1:synced_codes"));
  const detail = await api.getCourseDetail(1, true);
  assert.equal(detail.reviews.length, 50);
  assert.equal(detail.sameCodeCourses[0].name, "新");
  assert.equal(store("courses").get(2).rating.score, 4);
  const next = await api.loadCourseReviewsPage(1, 2, "created_at");
  assert.deepEqual([next.total, next.items[0].id], [51, 51]);
  assert.deepEqual(seen, [[1, "like_count"], [2, "created_at"]]);
});

test("AI 返回 HTTP 200 但正文为空或携带错误时不写缓存", async t => {
  await configureJcourseKey(t, api);
  await api.saveAiConfig({ provider: "custom", activeProvider: "custom", baseUrl: "https://ai.test",
    apiKey: "ai-test", model: "model", aiPrivacyAccepted: true });
  t.mock.method(api, "generateAiChatPack", async () => ({ markdown: "材料", reviewCount: 1 }));
  const responses = [{ choices: [] }, { choices: [{ message: { content: " " } }] }, { error: { message: "失败" } }];
  t.mock.method(globalThis, "fetch", async () => Response.json(responses.shift()));
  for (let i = 0; i < 3; i++) await assert.rejects(api.summarizeCourseAi("request", 1, true), /有效内容/);
  assert.equal(store("ai_summaries").size, 0);
});

test("IndexedDB v2 升级到 v3 时保留原方案、选班、备注与星标", async t => {
  const id = await create();
  await api.addStar(901);
  const plan = store("personal").get("plans").find(p => p.id === id);
  plan.codes[0].note = "旧数据";
  const original = structuredClone(plan);
  const open = db.open.bind(db);
  t.mock.method(db, "open", (name, version) => {
    assert.equal(version, 3);
    const request = open(name, version);
    const upgrade = { result: request.result };
    request.onsuccess = () => {
      upgrade.onupgradeneeded({ oldVersion: 2, newVersion: version });
      upgrade.onsuccess();
    };
    return upgrade;
  });
  const tab = (await import("../src/lib/webApi.ts?upgrade")).webApi;
  assert.ok((await tab.readStarIds()).includes(901));
  assert.deepEqual(store("personal").get("plans").find(p => p.id === id), original);
  assert.equal((await tab.saveTrialSnapshot(id)).entries[0].pickedJxbId, "a");
  assert.equal((await tab.getWatchlistDetail(id)).groups[0].note, "旧数据");
});

test("课程详情在评价接口报错时仍独立返回趋势图，且海选落选清除原选班并取消抢选隐藏", async t => {
  const id = await create([code, "B"]);
  const cat = store("catalog_terms").get(termId);
  cat.lessons.push(
    { ...cat.lessons[0], jxbId: "b1", code: "B", courseNature: "限选", jxbzc: "2024测试专业" },
    { ...cat.lessons[0], jxbId: "c1", code: "C", courseNature: "任选", jxbzc: "2024测试专业" }
  );
  cat.lessons[0].courseNature = "必修";
  cat.lessons[0].jxbzc = "2024测试专业";
  store("catalog_terms").set(termId, cat);

  // B1-01: listCatalogGroups exposes exact importable course counts matching required / required+limited
  const freshTerm = "2026-2027_2";
  store("catalog_terms").set(freshTerm, {
    ...structuredClone(cat),
    termId: freshTerm,
    lessons: [
      { ...cat.lessons[0], jxbId: "a1", code, courseNature: "必修", jxbzc: "2024测试专业" },
      { ...cat.lessons[0], jxbId: "b1", code: "B", courseNature: "限选", jxbzc: "2024测试专业" },
      { ...cat.lessons[0], jxbId: "c1", code: "C", courseNature: "任选", jxbzc: "2024测试专业" },
    ],
  });
  const groups = await api.listCatalogGroups(freshTerm, "2024测试专业");
  assert.equal(groups.length, 1);
  assert.equal(groups[0].courseCount, 3);
  assert.equal(groups[0].requiredCourseCount, 1);
  assert.equal(groups[0].requiredAndLimitedCourseCount, 2);

  // B3-REVIEW-01: dropped course clears existing pick in plan.picks while keeping course in Rush List
  await api.setWatchlistPick(id, "B", termId, "b1");
  assert.equal((await raw(id)).picks[termId].B, "b1");
  await api.saveRushPlan({ ...await api.getRushPlan(id), excludedCodes: ["B"] });
  await api.saveTrialSnapshot(id);
  await api.saveLotteryAudit({ watchlistId: id, termId, updatedAt: "", extraCodes: [], items: { B: { status: "dropped" } } });
  await api.applyLotteryAuditToPlan(id, { addDroppedToRush: true });
  assert.equal((await raw(id)).picks[termId]?.B, undefined);
  const rushAfter = await api.getRushPlan(id);
  assert.deepEqual(rushAfter.excludedCodes, []);
  assert.ok(rushAfter.courseOrder.includes("B"));

  await configureJcourseKey(t, api);
  t.mock.method(globalThis, "fetch", async url => {
    const { pathname } = new URL(url, "https://example.test");
    if (pathname.endsWith("/trend")) return Response.json([{ semester: "2025-2026-2", avg: 4.8, count: 12 }]);
    if (pathname.endsWith("/reviews")) return new Response("upstream timeout", { status: 504 });
    return Response.json({ id: 77, code, name: "课", rating: { count: 12, avg: 4.8, score: 4.8 } });
  });
  const detail = await api.getCourseDetail(77, false);
  assert.equal(detail.trends.length, 1);
  assert.equal(detail.trends[0].avg, 4.8);
  assert.ok(detail.reviewError);
});

test("审计回归：原子应用核对草稿、重复专业名去重、并发同步时间戳保留、中止后同 tick 重试成功", async t => {
  const id = await create([code, "B"]);
  const cat = store("catalog_terms").get(termId);
  const dupTerm = "2027-2028_1";
  store("catalog_terms").set(dupTerm, {
    ...structuredClone(cat),
    termId: dupTerm,
    lessons: [
      { ...cat.lessons[0], jxbId: "d1", code, courseNature: "必修", jxbzc: "2024重复专业；2024重复专业" },
    ],
  });
  // #12: duplicate group names in jxbzc must deduplicate to 1 lesson / 1 course
  const dupGroups = await api.listCatalogGroups(dupTerm, "2024重复专业");
  assert.equal(dupGroups.length, 1);
  assert.equal(dupGroups[0].lessonCount, 1);
  assert.equal(dupGroups[0].courseCount, 1);

  // #10: atomic draft application applies passed draft even if another draft was saved earlier
  await api.saveLotteryAudit({ watchlistId: id, termId, updatedAt: "", extraCodes: [], items: { [code]: { status: "dropped" } } });
  const atomicRes = await api.applyLotteryAuditToPlan(id, {
    addDroppedToRush: true,
    audit: {
      watchlistId: id,
      termId,
      updatedAt: "",
      extraCodes: [],
      items: { [code]: { status: "switched", actualJxbId: "b" } },
    },
  });
  assert.equal(atomicRes.switchedCount, 1);
  assert.equal((await raw(id)).picks[termId][code], "b");

  // #13: concurrent syncWatchlistCodes preserve both codes in LS_SYNCED_CODES
  await configureJcourseKey(t, api);
  ls.delete("yuanke_web_v1:synced_codes");
  t.mock.method(globalThis, "fetch", async url => {
    const q = new URL(url, "https://example.test").searchParams.get("q") || "";
    await new Promise(r => setTimeout(r, q === code ? 20 : 5));
    return Response.json({ total: 1, items: [{ id: q === code ? 10 : 20, code: q, name: q }] });
  });
  const [s1, s2] = await Promise.all([
    api.syncWatchlistCodes(id, [code], false),
    api.syncWatchlistCodes(id, ["B"], false),
  ]);
  assert.equal(s1.processed, 1);
  assert.equal(s2.processed, 1);
  const syncedMap = JSON.parse(ls.get("yuanke_web_v1:synced_codes") || "{}");
  assert.ok(syncedMap[code] && syncedMap.B, "concurrent sync must keep both synced timestamps");

  // #14: aborting sole subscriber and retrying on the same tick must start a fresh non-aborted request
  let calls = 0;
  t.mock.method(globalThis, "fetch", async (_url, init) => {
    calls += 1;
    if (calls === 1) {
      return new Promise((_, reject) => init.signal.addEventListener("abort", () => reject(init.signal.reason)));
    }
    return Response.json({ total: 1, items: [{ id: 99, code: "C100", name: "重试成功" }] });
  });
  const ctl1 = new AbortController();
  const req1 = api.searchCourses({ query: "C100", page: 1, pageSize: 20 }, ctl1.signal);
  ctl1.abort(new DOMException("cancel", "AbortError"));
  const req2 = api.searchCourses({ query: "C100", page: 1, pageSize: 20 });
  await assert.rejects(req1, { name: "AbortError" });
  const res2 = await req2;
  assert.equal(calls, 2);
  assert.equal(res2.items[0].name, "重试成功");
});

test("核对恢复已删除或改班的留档选班、锁定已中班并清除落选锁，重复应用无变化", async () => {
  const id = await create();
  const snap = await api.saveTrialSnapshot(id);
  const audit = { watchlistId:id, termId, updatedAt:"", extraCodes:[], items:{[code]:{status:"matched"}} };
  const apply = () => api.applyLotteryAuditToPlan(id, {audit, addDroppedToRush:true});
  await api.removeCodeFromWatchlist(id,code);
  await apply();
  assert.equal((await raw(id)).picks[termId][code],"a");
  await api.setWatchlistPick(id,code,termId,"c");
  await apply();
  assert.equal((await raw(id)).picks[termId][code],"a");
  audit.items[code] = {status:"switched",actualJxbId:"b"};
  await apply();
  const won = await api.getRushPlan(id);
  assert.deepEqual(won.lockedCodes,[code]);
  assert.deepEqual(won.doneCodes,[code]);
  assert.equal(won.classRanks[code][0],"b");
  await apply();
  assert.deepEqual(await api.getRushPlan(id),won);
  audit.items[code] = {status:"dropped"};
  await apply();
  const lost = await api.getRushPlan(id);
  assert.deepEqual(lost.lockedCodes,[]);
  assert.deepEqual(lost.doneCodes,[]);
  assert.deepEqual(lost.courseOrder,[code]);
  assert.deepEqual(await api.getTrialSnapshot(id),snap);
});

test("同方案的抢选保存按提交顺序落盘，失败后继续，其他方案互不等待", async t => {
  const {webApi} = await import("../src/lib/webApi.ts");
  const id = await create();
  const other = await create();
  const state = await api.getRushPlan(id);
  const original = webApi.saveRushPlan.bind(webApi);
  const calls = [];
  const gate = Promise.withResolvers();
  t.mock.method(webApi, "saveRushPlan", async next => {
    calls.push(next.watchlistId);
    if (calls.length === 1) await gate.promise;
    return original(next);
  });
  const first = api.saveRushPlan({...state,courseOrder:[code]});
  const latest = api.saveRushPlan({...state,doneCodes:[code]});
  await api.saveRushPlan({...state,watchlistId:other});
  gate.resolve();
  await Promise.all([first,latest]);
  assert.deepEqual(calls,[id,other,id]);
  assert.deepEqual((await api.getRushPlan(id)).doneCodes,[code]);
  const bad = api.saveRushPlan({...state,courseOrder:["INVALID"]});
  const good = api.saveRushPlan({...state,lockedCodes:[code]});
  await assert.rejects(bad,/课号/);
  await good;
  assert.deepEqual((await api.getRushPlan(id)).lockedCodes,[code]);
});

test("抢选首选与课表同事务保存，失效班号不会只改顺位", async () => {
  const id = await create();
  const rush = await api.getRushPlan(id);
  const save = ids => api.saveRushPlan({...rush,classRanks:{[code]:ids}}, code);
  const won = await save(["b","a"]);
  assert.equal((await raw(id)).picks[termId][code],"b");
  await assert.rejects(save(["missing"]));
  assert.deepEqual(await api.getRushPlan(id),won);
  assert.equal((await raw(id)).picks[termId][code],"b");
  await save([]);
  assert.deepEqual((await raw(id)).picks[termId],{});
});

test("删除后落选转抢选仍保留留档首选和备选，跨学期应用拒绝写入", async () => {
  const id = await create();
  await api.saveRushPlan({...await api.getRushPlan(id),classRanks:{[code]:["a","c","b"]}});
  await api.saveTrialSnapshot(id);
  await api.removeCodeFromWatchlist(id,code);
  const audit = {watchlistId:id,termId,updatedAt:"",extraCodes:[],items:{[code]:{status:"dropped"}}};
  const apply = () => api.applyLotteryAuditToPlan(id,{audit,addDroppedToRush:true});
  await api.setWatchlistTerm(id,"2026-2027_2","");
  await assert.rejects(apply(),/学期/);
  assert.deepEqual((await api.getRushPlan(id)).courseOrder,[]);
  await api.setWatchlistTerm(id,termId,"");
  await apply();
  const rush = await api.getRushPlan(id);
  assert.deepEqual(rush.classRanks[code],["a","c","b"]);
  assert.equal((await raw(id)).picks[termId][code],undefined);
  await apply();
  assert.deepEqual(await api.getRushPlan(id),rush);
});
