import assert from "node:assert/strict";
import { db, ls, configureJcourseKey } from "./web-test-env.mjs";
import test from "node:test";

const { api } = await import("../src/lib/tauri.ts");
const { applySyncBundle, readSyncToken, exportSyncToken } = await import("../src/lib/syncTransfer.ts");
const term = "2026-2027_1";
const nextTerm = "2026-2027_2";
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
  await configureJcourseKey(t, api);
  const { token } = await exportSyncToken();
  assert.ok(!Buffer.from(token.slice(5), "base64url").toString().includes("personal-test-key"));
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
  assert.deepEqual(result.issues, []);
  assert.equal(result.pendingStarCount, 1);
  await api.clearCache("all");
  const exported = readSyncToken((await exportSyncToken()).token);
  assert.deepEqual(exported.plans, [snapshot]);
  assert.deepEqual(exported.stars, [321]);
  assert.deepEqual((await api.listStarredCourses()).map(c => [c.id, c.starred, c.summaryFetchedAt]), [[321, true, null]]);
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

test("同步限制数量与总长度，导出截断超长名称，导入拒绝超长名称", async t => {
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
  const longName = "名".repeat(39) + "😀余";
  rawPlans.mock.mockImplementation(async () => [longName, "短"].map(name =>
    ({ name, termId: term, groupName: "", codes: [], picks: {} })));
  stars.mock.mockImplementation(async () => []);
  assert.deepEqual(readSyncToken((await exportSyncToken()).token).plans.map(p => p.n), ["名".repeat(39) + "😀", "短"]);
  assert.throws(() => readSyncToken(pack(bundle([{ ...basePlan, n: longName }]))), /40 个字符/);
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
  ls.set("yuanke_web_v1:review_base", "https://review.example");
  t.after(() => ls.delete("yuanke_web_v1:review_base"));
  await configureJcourseKey(t, api);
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
  assert.equal(calls, 3);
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
  await configureJcourseKey(t, api);
  const fetch = t.mock.method(globalThis, "fetch", async () => Response.json({}, { status: 404 }));
  // The previous test's key and derived data have been cleared.
  db.stores.get("courses").set(7001, { id: 7001, code: "CS7001", name: "课程", rating: { count: 1, avg: 5, score: 5 } });
  db.stores.get("reviews").set(7001, { reviews: [{ id: 1, content: "不错" }] });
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

test("YKS1 仅同步已选班校准，不传原文、本机校准优先，拒绝无关及非法时段", async t => {
  const {saveLessonTimeOverrides,clearLessonTimeOverrides,readLessonTimeOverrides} = await import("../src/lib/lessonTimeOverrides.ts");
  t.after(() => clearLessonTimeOverrides());
  const entry = {termId:term,jxbId:"a",slots:[{day:2,startPeriod:1,endPeriod:2,weekMask:0x80000001,
    weeksText:"私有周次",location:"私有教室"}],scheduleText:"私有原文",updatedAt:1};
  saveLessonTimeOverrides([entry,{...entry,jxbId:"other"}]);
  t.mock.method(api,"readSyncPlans",async()=>[{id:basePlan.id,name:basePlan.n,termId:term,groupName:"",
    codes:basePlan.c,picks:{[term]:{CS1501:"a"}}}]);
  t.mock.method(api,"readStarIds",async()=>[]);
  t.mock.method(api,"mergeSyncPlan",async()=>({id:basePlan.id,termId:term}));
  t.mock.method(api,"syncCatalogSemester",async()=>{});
  const pick = t.mock.method(api,"setWatchlistPick",async()=>{});
  const data = readSyncToken((await exportSyncToken()).token);
  assert.deepEqual(data.plans[0].times,{CS1501:[[2,1,2,0x80000001]]});
  assert.doesNotMatch(JSON.stringify(data),/私有|other/);
  clearLessonTimeOverrides();
  assert.deepEqual((await applySyncBundle(data)).issues,[]);
  const key = term+"::a";
  assert.equal(readLessonTimeOverrides()[key].slots[0].weekMask,0x80000001);
  assert.match(readLessonTimeOverrides()[key].scheduleText,/星期二/);
  data.plans[0].times.CS1501[0][0]=3;
  assert.match((await applySyncBundle(data)).issues[0],/保留本机/);
  assert.equal(readLessonTimeOverrides()[key].slots[0].day,2);
  clearLessonTimeOverrides();
  pick.mock.mockImplementation(async()=>{throw new Error("停开");});
  assert.equal((await applySyncBundle(data)).issues.length,1);
  assert.deepEqual(readLessonTimeOverrides(),{});
  for (const times of [{OTHER:[[1,1,2,3]]},{CS1501:[[1,2,1,3]]},{CS1501:[[1,1,14,0]]},{CS1501:[[1,1,14,2**32]]}]) {
    assert.throws(()=>readSyncToken(pack(bundle([{...data.plans[0],times}]))),/无法识别/);
  }
});

test("large YKS1 plans remain exportable if optional time slots would exceed the token limit", async t => {
  const {saveLessonTimeOverrides,clearLessonTimeOverrides} = await import("../src/lib/lessonTimeOverrides.ts");
  t.after(() => clearLessonTimeOverrides());
  const codes = Array.from({length:120},(_,i)=>"CS"+(1000+i));
  const picks = Object.fromEntries(codes.map(c=>[c,c+"A"]));
  t.mock.method(api,"readSyncPlans",async()=>Array.from({length:10},(_,i)=>({
    id:"plan"+i,name:"计划",termId:term,groupName:"",codes,picks:{[term]:picks},
  })));
  t.mock.method(api,"readStarIds",async()=>[]);
  saveLessonTimeOverrides(Object.values(picks).map(jxbId=>({termId:term,jxbId,updatedAt:1,scheduleText:"课",
    slots:[{day:2,startPeriod:3,endPeriod:4,weekMask:65535,weeksText:"",location:""}]})));
  const result = await exportSyncToken();
  assert.equal(result.omittedTimes,true);
  assert.equal(readSyncToken(result.token).plans.length,10);
  assert.deepEqual(readSyncToken(result.token).plans[0].p,picks);
});

test("YKS1 无选班也保留抢选清单、推荐范围和体育板块，合并不覆盖本地顺位", async () => {
  await api.readSyncPlans();
  const personal = db.stores.get("personal");
  personal.set("plans", []);
  personal.set("stars", new Set());
  const {id} = await api.createWatchlist("跨设备");
  const block = { id:"体育4:2:1",title:"体育4",codePrefix:"PE004",day:2,startPeriod:1,endPeriod:2,weekMask:5,weeksText:"1,3周" };
  await api.applyJwImport({ watchlistId:id, preview:{termId:term, matchedCourses:[
    {code:"CS1501",recommendedJxbIds:["a","b"]},{code:"MA1501",recommendedJxbIds:[]}
  ],blocks:[block],selectedFromJw:[]} });
  const rush = {courseOrder:["CS1501"],classRanks:{CS1501:["b","a"]},lockedCodes:["CS1501"],doneCodes:["CS1501"],excludedCodes:["MA1501"]};
  await api.saveRushPlan({...rush,watchlistId:id,termId:term,updatedAt:""});
  const exported = readSyncToken((await exportSyncToken()).token);
  assert.deepEqual(exported.plans[0].rushPlan,rush);
  assert.deepEqual(exported.plans[0].blockPlaceholders,[block]);
  assert.deepEqual(exported.plans[0].recommendedJxbIds,{CS1501:["a","b"]});
  db.stores.get("personal").set("plans", []);
  for(let i=0;i<2;i++) assert.deepEqual((await applySyncBundle(exported)).issues,[]);
  const [local] = await api.listWatchlists();
  assert.notEqual(local.id,id);
  const saved = await api.getRushPlan(local.id);
  assert.equal(saved.watchlistId,local.id);
  assert.deepEqual(saved.classRanks,rush.classRanks);
  const schedule = await api.getWatchlistSchedule(local.id,term);
  assert.deepEqual(schedule.entries[0].recommendedJxbIds,["a","b"]);
  assert.deepEqual(schedule.blockPlaceholders,[block]);
  assert.deepEqual(readSyncToken((await exportSyncToken()).token).plans,exported.plans);
  await api.saveRushPlan({...saved,classRanks:{CS1501:["a","b"]}});
  await applySyncBundle(exported);
  assert.deepEqual((await api.getRushPlan(local.id)).classRanks.CS1501,["a","b"]);
});

test("YKS1 非法时段、孤立清单课号、重复项或截断口令在合并前拒绝", async t => {
  const merge = t.mock.method(api,"mergeSyncPlan");
  const rushPlan = {courseOrder:["CS1501"],classRanks:{},lockedCodes:[],doneCodes:[],excludedCodes:[]};
  for(const change of [{rushPlan:{...rushPlan,doneCodes:["CS1502"]}},
    {rushPlan:{...rushPlan,courseOrder:["CS1501","CS1501"]}},
    {blockPlaceholders:[{day:8}]},{recommendedJxbIds:{CS1501:[""]}}, {c:["CS1501","CS1501"]},
    {c:["CS15\u0000"]}]) {
    const data = bundle([{...basePlan,...change}]);
    assert.throws(()=>readSyncToken(pack(data)));
    await assert.rejects(applySyncBundle(data));
  }
  assert.throws(()=>readSyncToken(pack(bundle([basePlan])).slice(0,-1)));
  assert.equal(merge.mock.callCount(),0);
});

test("同步清单过长时保留基础方案并明确报告省略", async t => {
  const {saveLessonTimeOverrides,clearLessonTimeOverrides} = await import("../src/lib/lessonTimeOverrides.ts");
  t.after(() => clearLessonTimeOverrides());
  saveLessonTimeOverrides([{termId:term,jxbId:"a",updatedAt:1,scheduleText:"课",
    slots:[{day:2,startPeriod:3,endPeriod:4,weekMask:5,weeksText:"",location:""}]}]);
  t.mock.method(api,"readSyncPlans",async()=>[{
    id:"plan",name:"方案",termId:term,groupName:"",codes:basePlan.c,picks:{[term]:{CS1501:"a"}},
    rushPlan:{courseOrder:basePlan.c,doneCodes:[],lockedCodes:[],classRanks:{CS1501:["a".repeat(50000)]}},
  }]);
  const result = await exportSyncToken();
  assert.equal(result.omittedDetails,true);
  assert.equal(result.omittedTimes,false);
  assert.deepEqual(readSyncToken(result.token).plans[0].times.CS1501,[[2,3,4,5]]);
  assert.deepEqual(readSyncToken(result.token).plans[0].c,basePlan.c);
});

test("Desktop 通过本机方案 ID 查找推荐范围，IPC 同步与首选保存使用正确学期和课号", async t => {
  const calls = new Map();
  const scopeKey = "yuanke_desktop_jw_scope_v1";
  const rushPlan = {courseOrder:basePlan.c,doneCodes:[],lockedCodes:[],excludedCodes:[],classRanks:{CS1501:["a"]}};
  const block = {id:"体育:1:1",title:"体育",codePrefix:"PE004",day:1,startPeriod:1,endPeriod:2,weekMask:5,weeksText:"1,3周"};
  globalThis.window = { __TAURI_INTERNALS__: { invoke: async (cmd, args) => {
    calls.set(cmd,args);
    if (cmd === "merge_sync_plan") return {id:"local",termId:term};
    if (cmd === "read_sync_plans") return [{id:"source",localId:"local",termId:term,rushPlan}];
    if (cmd === "save_rush_plan") return args.state;
  } } };
  t.after(()=>{delete globalThis.window;ls.delete(scopeKey);});
  const {api:desktop} = await import("../src/lib/tauri.ts?desktop-sync");
  await desktop.mergeSyncPlan({id:"source",name:"方案",termId:term,groupName:"",codes:basePlan.c,
    rushPlan,blockPlaceholders:[block],recommendedJxbIds:{CS1501:["a"]}});
  assert.equal(calls.get("merge_sync_plan").input.rushPlan.termId,term);
  const [plan] = await desktop.readSyncPlans();
  assert.equal(plan.id,"source");
  assert.deepEqual(plan.blockPlaceholders,[block]);
  assert.deepEqual(plan.recommendedJxbIds,{CS1501:["a"]});
  await desktop.saveRushPlan({...rushPlan,watchlistId:"local",termId:term,updatedAt:""},"CS1501");
  assert.equal(calls.get("save_rush_plan").pickCode,"CS1501");
  t.mock.method(localStorage,"setItem",()=>{throw new Error("quota");});
  const result = await desktop.mergeSyncPlan({id:"source",name:"方案",termId:term,groupName:"",codes:basePlan.c,blockPlaceholders:[block]});
  assert.equal(result.scopeWriteFailed,true);
  assert.equal(result.id,"local");
});
