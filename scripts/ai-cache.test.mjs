import assert from "node:assert/strict";
import test from "node:test";
import { configureJcourseKey, db, ls } from "./web-test-env.mjs";
import { webApi } from "../src/lib/webApi.ts";
import {
  buildAiScopeKey,
  legacySampleVersion,
  loadAiConfig,
  sampleVersion,
  summaryKey,
} from "../src/lib/web/ai.ts";
import { STORE_AI, STORE_COURSES, STORE_REVIEWS } from "../src/lib/web/constants.ts";
import { createAiTaskManager, pickLatestSummary } from "../src/lib/aiTaskManager.ts";

function makeCourse(id, overrides = {}) {
  return {
    id,
    code: "MARX1204",
    name: "马克思主义基本原理",
    credit: 3,
    department: "马克思主义学院",
    categories: [],
    mainTeacher: { id: id * 10, code: `T${id}`, name: `老师${id}`, department: "马院", title: "副教授" },
    teachers: [],
    lastSemester: "2026-2027-2",
    rating: { score: 4.5, avg: 4.6, count: 2, distribution: [0, 0, 0, 1, 1] },
    summaryFetchedAt: "2026-12-16T01:00:00.000Z",
    detailFetchedAt: "2026-12-16T01:00:00.000Z",
    reviewsFetchedAt: "2026-12-16T01:00:00.000Z",
    cachedReviewCount: 2,
    hasAiSummary: false,
    starred: false,
    ...overrides,
  };
}

function makeReview(id, courseId, content, updatedAt = "2026-12-10T00:00:00.000Z") {
  return {
    id,
    courseId,
    semester: "2025-2026-2",
    rating: 5,
    score: "A",
    content,
    likeCount: 10,
    dislikeCount: 0,
    createdAt: updatedAt,
    updatedAt,
    moderatorRemark: null,
  };
}

function seedCourseAndReviews(course, reviews) {
  db.stores.get(STORE_COURSES)?.set(course.id, structuredClone(course));
  db.stores.get(STORE_REVIEWS)?.set(course.id, {
    reviews: structuredClone(reviews),
    trends: [],
    offeredSemesters: ["2026-2027-2"],
  });
}

test("buildAiScopeKey normalizes compare order/deduplication and sampleVersion ignores reviewsFetchedAt", () => {
  assert.equal(buildAiScopeKey("course", [42]), "course:42");
  assert.equal(buildAiScopeKey("compare", [30, 10, 20, 10]), "compare:10,20,30");

  const c1 = makeCourse(10, { reviewsFetchedAt: "2026-12-16T01:00:00.000Z" });
  const c2 = makeCourse(10, { reviewsFetchedAt: "2026-12-16T09:00:00.000Z" });
  const reviews = [makeReview(1, 10, "给分很好，作业适中")];

  assert.equal(sampleVersion(c1, reviews), sampleVersion(c2, reviews));

  const updatedReviews = [...reviews, makeReview(2, 10, "新增一条评价", "2026-12-16T08:00:00.000Z")];
  assert.notEqual(sampleVersion(c1, reviews), sampleVersion(c1, updatedReviews));
});

test("compareCoursesAi persists under canonical scopeKey, auto-loads regardless of order/model, and detects true review updates", async (t) => {
  await configureJcourseKey(t, webApi);
  t.after(async () => {
    await webApi.clearCache("all");
    ls.clear();
  });

  await webApi.saveAiConfig({
    activeProvider: "deepseek",
    provider: "deepseek",
    baseUrl: "https://api.deepseek.com",
    model: "deepseek-chat",
    apiKey: "sk-test-deepseek",
    aiPrivacyAccepted: true,
  });

  const c10 = makeCourse(10, { mainTeacher: { id: 100, code: "T10", name: "祝薇", department: "马院", title: "副教授" } });
  const c20 = makeCourse(20, { mainTeacher: { id: 200, code: "T20", name: "钟晨宁", department: "马院", title: "讲师" } });
  const c30 = makeCourse(30, {
    mainTeacher: { id: 300, code: "T30", name: "新老师", department: "马院", title: "讲师" },
    rating: { score: 0, avg: 0, count: 0, distribution: [0, 0, 0, 0, 0] },
    cachedReviewCount: 0,
  });

  const r10 = [makeReview(101, 10, "给分极好，讲课清晰")];
  const r20 = [makeReview(201, 20, "任务量轻松，体验不错")];
  seedCourseAndReviews(c10, r10);
  seedCourseAndReviews(c20, r20);
  seedCourseAndReviews(c30, []);

  let aiCalls = 0;
  const fetchMock = t.mock.method(globalThis, "fetch", async (url) => {
    const href = String(url);
    if (href.includes("chat/completions")) {
      aiCalls += 1;
      return Response.json({
        choices: [{ message: { content: `第 ${aiCalls} 次对比建议：优先选祝薇` } }],
      });
    }
    throw new Error(`unexpected fetch: ${href}`);
  });
  t.after(() => fetchMock.mock.restore());

  // Generate once
  const first = await webApi.compareCoursesAi("req-1", [30, 10, 20], false);
  assert.equal(aiCalls, 1);
  assert.equal(first.scopeKey, "compare:10,20,30");
  assert.equal(first.isStale, false);
  assert.match(first.content, /第 1 次对比建议/);

  // Re-opening in a different order auto-loads from IndexedDB with zero AI calls,
  // even when one teacher (c30) legitimately has 0 reviews.
  const loaded = await webApi.getCachedAiSummary("compare", [20, 30, 10]);
  assert.ok(loaded);
  assert.equal(aiCalls, 1);
  assert.equal(loaded.content, first.content);
  assert.equal(loaded.fromCache, true);
  assert.equal(loaded.isStale, false);

  // Refreshing reviewsFetchedAt without changing review content keeps cache fresh.
  seedCourseAndReviews({ ...c10, reviewsFetchedAt: "2026-12-16T12:00:00.000Z" }, r10);
  const afterNoopRefresh = await webApi.getCachedAiSummary("compare", [10, 20, 30]);
  assert.equal(afterNoopRefresh?.isStale, false);

  // Switching AI model still auto-shows the saved result and does NOT mark reviews stale.
  await webApi.saveAiConfig({
    activeProvider: "gemini",
    provider: "gemini",
    baseUrl: "https://generativelanguage.googleapis.com/v1beta/openai",
    model: "gemini-2.5-flash",
    apiKey: "sk-test-gemini",
    aiPrivacyAccepted: true,
  });
  const afterModelSwitch = await webApi.getCachedAiSummary("compare", [10, 20, 30]);
  assert.equal(afterModelSwitch?.content, first.content);
  assert.equal(afterModelSwitch?.isStale, false);

  // When a real new review arrives, saved result is STILL returned, with isStale = true.
  seedCourseAndReviews(
    { ...c10, rating: { ...c10.rating, count: 3 }, cachedReviewCount: 2 },
    [...r10, makeReview(102, 10, "新学期开始点名了", "2026-12-16T13:00:00.000Z")]
  );
  const afterNewReview = await webApi.getCachedAiSummary("compare", [10, 20, 30]);
  assert.ok(afterNewReview);
  assert.equal(afterNewReview.content, first.content);
  assert.equal(afterNewReview.isStale, true);

  // Explicit forceRefresh regenerates and clears isStale.
  const regen = await webApi.compareCoursesAi("req-2", [10, 20, 30], true);
  assert.equal(aiCalls, 2);
  assert.equal(regen.isStale, false);
  assert.match(regen.content, /第 2 次对比建议/);

  const afterRegen = await webApi.getCachedAiSummary("compare", [10, 20, 30]);
  assert.equal(afterRegen?.content, regen.content);
  assert.equal(afterRegen?.isStale, false);
});

test("legacy pre-upgrade AI summary loads via exact legacySampleVersion and migrates in place", async (t) => {
  await configureJcourseKey(t, webApi);
  t.after(async () => {
    await webApi.clearCache("all");
    ls.clear();
  });

  await webApi.saveAiConfig({
    activeProvider: "deepseek",
    provider: "deepseek",
    baseUrl: "https://api.deepseek.com",
    model: "deepseek-chat",
    apiKey: "sk-test-legacy",
    aiPrivacyAccepted: true,
  });

  const c50 = makeCourse(50);
  const r50 = [makeReview(501, 50, "老缓存测试评价")];
  seedCourseAndReviews(c50, r50);

  // Build exact pre-upgrade cache key using legacySampleVersion
  const legacyVersions = [legacySampleVersion(c50, r50)];
  const legacyKey = await summaryKey("course", legacyVersions, loadAiConfig());
  db.stores.get(STORE_AI)?.set(legacyKey, {
    cacheKey: legacyKey,
    scopeKey: legacyKey, // old schema wrote hashed key into scopeKey
    provider: "deepseek",
    model: "deepseek-chat",
    sampleCount: 1,
    content: "历史版本保存的总结",
    createdAt: "2026-12-15T00:00:00.000Z",
    fromCache: false,
  });

  const loaded = await webApi.getCachedAiSummary("course", [50]);
  assert.ok(loaded);
  assert.equal(loaded.content, "历史版本保存的总结");
  assert.equal(loaded.fromCache, true);
  assert.equal(loaded.isStale, false);

  // Verify in-place migration: even after refreshing reviewsFetchedAt, it still matches canonically
  seedCourseAndReviews({ ...c50, reviewsFetchedAt: "2026-12-16T15:00:00.000Z" }, r50);
  const afterRefresh = await webApi.getCachedAiSummary("course", [50]);
  assert.equal(afterRefresh?.content, "历史版本保存的总结");
  assert.equal(afterRefresh?.isStale, false);

  // Successfully fetched empty reviews after previously having reviews => isStale = true
  seedCourseAndReviews({ ...c50, rating: { ...c50.rating, count: 0 }, cachedReviewCount: 0 }, []);
  const afterClearedReviews = await webApi.getCachedAiSummary("course", [50]);
  assert.equal(afterClearedReviews?.content, "历史版本保存的总结");
  assert.equal(afterClearedReviews?.isStale, true);
});

test("clearCache('ai') aborts in-flight Web AI generation and prevents repopulating IndexedDB", async (t) => {
  await configureJcourseKey(t, webApi);
  t.after(async () => {
    await webApi.clearCache("all");
    ls.clear();
  });

  await webApi.saveAiConfig({
    activeProvider: "deepseek",
    provider: "deepseek",
    baseUrl: "https://api.deepseek.com",
    model: "deepseek-chat",
    apiKey: "sk-test-clear-race",
    aiPrivacyAccepted: true,
  });

  const c60 = makeCourse(60);
  const r60 = [makeReview(601, 60, "测试清理竞态")];
  seedCourseAndReviews(c60, r60);

  let startedResolve;
  const started = new Promise((r) => { startedResolve = r; });
  let finishResolve;
  const finish = new Promise((r) => { finishResolve = r; });

  const fetchMock = t.mock.method(globalThis, "fetch", async (url, init) => {
    if (!String(url).includes("chat/completions")) throw new Error(`unexpected ${url}`);
    startedResolve();
    await finish;
    if (init?.signal?.aborted) {
      throw new DOMException("aborted", "AbortError");
    }
    return Response.json({ choices: [{ message: { content: "迟到的旧结果" } }] });
  });
  t.after(() => fetchMock.mock.restore());

  const inflight = webApi.summarizeCourseAi("req-race", 60, true);
  await started;
  await webApi.clearCache("ai");
  assert.equal(db.stores.get(STORE_AI)?.size, 0);

  finishResolve();
  await assert.rejects(inflight);
  assert.equal(db.stores.get(STORE_AI)?.size, 0);

  // Also test clearing during generateAiChatPack (before HTTP fetch even starts)
  const fetchImmediate = t.mock.method(globalThis, "fetch", async (url) => {
    if (!String(url).includes("chat/completions")) throw new Error(`unexpected ${url}`);
    return Response.json({ choices: [{ message: { content: "不应写入的结果" } }] });
  });
  t.after(() => fetchImmediate.mock.restore());
  const earlyRun = webApi.summarizeCourseAi("req-early-race", 60, true);
  await webApi.clearCache("ai");
  assert.equal(db.stores.get(STORE_AI)?.size, 0);
  await assert.rejects(earlyRun);
  assert.equal(db.stores.get(STORE_AI)?.size, 0);
});

test("aiTaskManager keeps running when closed, streams to re-attached subscribers, deduplicates concurrent calls, and clears on reset", async () => {
  let chunkCb = null;
  let connCb = null;
  let resolveRun = null;
  let runCalls = 0;

  const manager = createAiTaskManager({
    onAiChunk: async (cb) => {
      chunkCb = cb;
      return () => {};
    },
    onConnectionChange: (cb) => {
      connCb = cb;
      return () => {};
    },
    summarizeCourseAi: async () => {
      throw new Error("unused");
    },
    compareCoursesAi: async (requestId) => {
      runCalls += 1;
      return new Promise((resolve) => {
        resolveRun = () =>
          resolve({
            cacheKey: "k-1",
            scopeKey: "compare:1,2",
            provider: "deepseek",
            model: "deepseek-chat",
            sampleCount: 5,
            content: "完整流式结果",
            createdAt: "2026-12-16T10:00:00.000Z",
            fromCache: false,
            isStale: false,
          });
      });
    },
  });

  const seen1 = [];
  const unsub1 = manager.subscribeAiTask("compare:1,2", (snap) => seen1.push(snap));
  assert.equal(seen1.at(-1), null);

  // Start task and verify concurrent call deduplicates
  const p1 = manager.startCompareAiTask([2, 1], false);
  const p2 = manager.startCompareAiTask([1, 2], false);
  assert.equal(p1, p2);
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(runCalls, 1);

  const active = manager.getAiTaskSnapshot("compare:1,2");
  assert.equal(active?.status, "running");

  // User closes modal while running -> unsubscribe
  unsub1();

  // Stream chunks arrive while closed
  chunkCb?.({ requestId: active.requestId, delta: "完整", done: false, error: null });
  chunkCb?.({ requestId: active.requestId, delta: "流式", done: false, error: null });

  // User re-opens modal mid-stream -> immediately receives accumulated partial text
  const seen2 = [];
  const unsub2 = manager.subscribeAiTask("compare:1,2", (snap) => seen2.push(snap));
  assert.equal(seen2.at(-1)?.status, "running");
  assert.equal(seen2.at(-1)?.content, "完整流式");

  // Task finishes in background -> updates subscriber
  resolveRun();
  const record = await p1;
  assert.equal(record.content, "完整流式结果");
  assert.equal(seen2.at(-1)?.status, "done");
  assert.equal(seen2.at(-1)?.record?.content, "完整流式结果");

  // Regeneration failure retains previous successful record so UI doesn't blank out
  let chunkDisposed = false;
  let connDisposed = false;
  const failManager = createAiTaskManager({
    onAiChunk: async () => () => { chunkDisposed = true; },
    onConnectionChange: () => () => { connDisposed = true; },
    summarizeCourseAi: async () => { throw new Error("unused"); },
    compareCoursesAi: async (_reqId, _ids, force) => {
      if (force) throw new Error("网络超时");
      return {
        cacheKey: "k-good",
        scopeKey: "compare:1,2",
        provider: "deepseek",
        model: "deepseek-chat",
        sampleCount: 4,
        content: "上一次成功的结果",
        createdAt: "2026-12-16T10:00:00.000Z",
        fromCache: false,
        isStale: false,
      };
    },
  });
  await failManager.startCompareAiTask([1, 2], false);
  await assert.rejects(failManager.startCompareAiTask([1, 2], true), /网络超时/);
  const errSnap = failManager.getAiTaskSnapshot("compare:1,2");
  assert.equal(errSnap?.status, "error");
  assert.equal(errSnap?.record?.content, "上一次成功的结果");
  failManager.dispose();
  assert.equal(chunkDisposed, true);
  assert.equal(connDisposed, true);

  // Connection change / cache clear wipes snapshots
  connCb?.();
  assert.equal(manager.getAiTaskSnapshot("compare:1,2"), null);
  assert.equal(seen2.at(-1), null);
  unsub2();
});

test("pickLatestSummary prefers newer createdAt and chooses DB record on tie so fresh isStale wins", () => {
  const older = {
    cacheKey: "k1",
    scopeKey: "course:1",
    provider: "deepseek",
    model: "deepseek-chat",
    sampleCount: 3,
    content: "旧总结",
    createdAt: "2026-12-16T09:00:00.000Z",
    fromCache: true,
    isStale: true,
  };
  const newer = {
    ...older,
    content: "新总结",
    createdAt: "2026-12-16T10:00:00.000Z",
    isStale: false,
  };
  const dbStaleSameTime = {
    ...newer,
    isStale: true,
  };

  assert.equal(pickLatestSummary(older, newer)?.content, "新总结");
  assert.equal(pickLatestSummary(older, newer)?.isStale, false);
  assert.equal(pickLatestSummary(dbStaleSameTime, newer)?.isStale, true);
  assert.equal(pickLatestSummary(null, newer)?.content, "新总结");
  assert.equal(pickLatestSummary(older, null)?.content, "旧总结");
});
