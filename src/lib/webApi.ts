import { reconcileAndApplyToLessons } from "./lessonTimeOverrides.ts";
import { jwPlanName, mergeJwBlocks } from "./jwPasteParser.ts";
import type { ApplyJwImportInput, ApplyJwImportResult, RemovedCourseSnapshot, BlockPlaceholder } from "../types/ipc.ts";
import { downloadBlob } from "./browserDownload.ts";
import { sanitizeFilenameBase } from "./filename.ts";
import type {
  TrialSnapshot, LotteryAuditState, RushPlanState, LotteryAuditOptions, LotteryAuditResult,
  AiChatPackResult,
  AiSummaryRecord,
  AppStatus,
  CacheStats,
  CatalogGroupOption,
  CatalogLesson,
  CatalogQueryInput,
  CatalogQueryResult,
  CatalogSemester,
  CatalogSyncResult,
  CourseDetailPayload,
  CourseReviewsPage,
  CourseItem,
  ExportResult,
  ImportJCourseResult,
  OfferedClassView,
  ParsedCodesResult,
  RatingInfo,
  ReviewItem,
  RawSyncPlan,
  SyncPlanInput,
  SyncPlanTarget,
  ScheduleCourseEntry,
  SearchCoursesResult,
  SearchTeachersResult,
  SyncProgressEvent,
  SyncSummary,
  TeacherCoursesPayload,
  TeacherInfo,
  TimeSlot,
  TrendPoint,
  UpdateCheckResult,
  VerifyKeyResult,
  WatchlistCodeGroup,
  WatchlistDetail,
  WatchlistSchedulePayload,
  WatchlistSummary,
} from "../types/ipc.ts";
import { parseCatalogRows, repairTeacherName } from "./catalogParser.ts";
import { previewExtractCourseCodes } from "./courseParser.ts";
import {
  buildOccupancyBoard,
  lessonConflictsWithBoard,
  lessonConflictsWithSlots,
  matchLessonTeacher,
  scopedClasses, slotsSignature,
} from "./scheduleEngine.ts";

import { aiSample, aiSettings, buildAiScopeKey, createAiSummaries, legacySampleVersion, loadAiConfig, sampleVersion, summaryKey } from "./web/ai.ts";
import {
  apiUrl, communityOrigin, createConnection, getWebWorkerBaseUrl,
  hasWebJcourseKey, keyFingerprint, loadStoredJcourseKey, MISSING_JCOURSE_KEY_MSG,
  requireWebJcourseKey, reviewApiUrl, serviceUrl,
} from "./web/connection.ts";
import type { StoredJcourseKey } from "./web/connection.ts";
import {
  LS_JCOURSE_KEY, LS_PREFIX, LS_SYNCED_CODES, STORE_AI, STORE_CATALOG, STORE_COURSES, STORE_PERSONAL, STORE_REVIEWS,
} from "./web/constants.ts";
import {
  createStorage, newPlan, nowIso, subscribeCatalogChanges,
} from "./web/storage.ts";
import type { StoredWatchlist } from "./web/storage.ts";

export {
  getWebReviewApiBaseUrl, getWebWorkerBaseUrl, hasWebJcourseKey, validateServiceBase,
} from "./web/connection.ts";

const connection = createConnection();
const { beginValidation, connectionChanged, renewCommunitySession } = connection;
export const { onWebConnectionChange, setWebReviewApiBaseUrl, setWebWorkerBaseUrl } = connection;

const storage = createStorage();
const { summarizePack, findCachedSummary, captureAiCacheToken, invalidateAiCache, onWebAiChunk } = createAiSummaries(storage, connection);
export { onWebAiChunk };
const { openIdb, transact, idbGet, idbGetAll } = storage;

interface StoredCatalog {
  termId: string;
  lessons: CatalogLesson[];
  updatedAt?: string; // Fetch time in legacy records.
  fetchedAt?: string;
  installedUpdatedAt?: string;
  installedRev?: string;
  rawRows?: Record<string, unknown>[];
  legacyPickIds?: Record<string, string>;
  scheduleParsingVersion?: number;
}

const SCHEDULE_PARSING_VERSION = 5;
function currentCatalog(data?: StoredCatalog | null) {
  return data?.scheduleParsingVersion === SCHEDULE_PARSING_VERSION && data.lessons.length > 0;
}

const syncListeners = new Set<(ev: SyncProgressEvent) => void>();
const activeSyncs = new Map<string, AbortController>();
const reviewsFresh = (timestamp?: string | null) =>
  !!timestamp && Date.now() - Date.parse(timestamp) < 7 * 24 * 3600 * 1000;

interface StoredReviews {
  reviews: ReviewItem[];
  trends: TrendPoint[];
  offeredSemesters?: string[];
}

function cachedSample(id: number) {
  return transact([STORE_COURSES, STORE_REVIEWS], "readonly", tx => {
    const course = tx.objectStore(STORE_COURSES).get(id);
    const sample = tx.objectStore(STORE_REVIEWS).get(id);
    return () => ({
      course: course.result as CourseItem | undefined,
      sample: sample.result as StoredReviews | undefined,
    });
  });
}

// ---------- Local state helpers ----------

async function readPersonal<T>(key: string): Promise<T> {
  const value = await idbGet<T>(STORE_PERSONAL, key);
  if (value == null) throw new Error("未能读取已保存的选课数据，请重新打开网页后再试。");
  return value;
}

const loadWatchlists = () => readPersonal<StoredWatchlist[]>("plans");
const loadStars = () => readPersonal<Set<number>>("stars");

// The read, validation and write run in one exclusive IndexedDB transaction.
// Resolve only after commit, including on quota and other late aborts.
async function updatePersonal<T, R>(key: string, update: (value: T, catalog?: StoredCatalog) => R,
  catalogTerm?: (value: T) => string): Promise<R> {
  const db = await openIdb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(catalogTerm ? [STORE_PERSONAL, STORE_CATALOG] : STORE_PERSONAL, "readwrite");
    const store = tx.objectStore(STORE_PERSONAL);
    const read = store.get(key);
    let result: R;
    tx.oncomplete = () => resolve(result);
    tx.onabort = () => reject(new Error("未能保存本次更改，请检查浏览器的可用空间后重试。"));
    read.onsuccess = () => {
      try {
        const value = read.result as T;
        const write = (catalog?: StoredCatalog) => {
          try {
            result = update(value, catalog);
            store.put(value, key);
          } catch (error) {
            tx.abort();
            reject(error);
          }
        };
        if (!catalogTerm) return write();
        const request = tx.objectStore(STORE_CATALOG).get(catalogTerm(value));
        request.onsuccess = () => write(request.result);
      } catch (error) {
        tx.abort();
        reject(error);
      }
    };
  });
}

function updatePlans<R>(update: (plans: StoredWatchlist[]) => R): Promise<R> {
  return updatePersonal("plans", update);
}

function updatePlan(id: string, update: (plan: StoredWatchlist, catalog?: StoredCatalog) => void,
  withCatalog: boolean | string = false): Promise<StoredWatchlist> {
  return updatePersonal("plans", (plans: StoredWatchlist[], catalog) => {
    const plan = plans.find(plan => plan.id === id);
    if (!plan) throw new Error("方案不存在");
    update(plan, catalog);
    plan.revision++;
    plan.updatedAt = nowIso();
    return plan;
  }, withCatalog !== false ? plans => typeof withCatalog === "string" ? withCatalog : plans.find(p => p.id === id)?.termId || "" : undefined);
}

function checkTerm(plan: StoredWatchlist, termId?: string | null) {
  if (termId != null && termId !== (plan.termId || "")) throw new Error("方案学期已变更，请刷新后重试。");
}

function rushFor(plan: StoredWatchlist, termId = plan.termId || ""): RushPlanState {
  return plan.rushPlans?.[termId] ?? {
    watchlistId: plan.id, termId, courseOrder: [], classRanks: {}, lockedCodes: [], doneCodes: [], updatedAt: "",
  };
}

function removeCodes(plan: StoredWatchlist, codes: Set<string>) {
  const keep = (code: string) => !codes.has(code);
  plan.codes = plan.codes.filter(c => keep(c.code));
  for (const byCode of Object.values(plan.recommendedClassIds ?? {})) for (const code of codes) delete byCode[code];
  for (const byCode of Object.values(plan.picks)) for (const code of codes) delete byCode[code];
  for (const rush of Object.values(plan.rushPlans ?? {})) {
    rush.courseOrder = rush.courseOrder.filter(keep);
    rush.lockedCodes = rush.lockedCodes.filter(keep);
    rush.doneCodes = rush.doneCodes.filter(keep);
    if (rush.excludedCodes) rush.excludedCodes = rush.excludedCodes.filter(keep);
    for (const code of codes) delete rush.classRanks[code];
  }
  // Keep plan.snapshot immutable even when the user removes courses from the current plan.
  if (plan.audit) {
    const snapCodes = new Set(plan.snapshot?.entries.map(e => e.code) ?? []);
    for (const code of codes) {
      if (!snapCodes.has(code)) delete plan.audit.items[code];
    }
    plan.audit.extraCodes = plan.audit.extraCodes.filter(keep);
  }
}

function addCodes(plan: StoredWatchlist, codes: string[], notes?: Record<string, string>) {
  const existing = new Set(plan.codes.map(c => c.code));
  for (const raw of codes) {
    const code = raw.trim().toUpperCase();
    if (code && !existing.has(code)) {
      existing.add(code);
      plan.codes.push({ code, note: notes?.[code] ?? "", addedAt: nowIso() });
    }
  }
}

// ---------- Course+ & jCourse API Normalization ----------

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function normalizeDistribution(raw: any): [number, number, number, number, number] {
  if (Array.isArray(raw) && raw.length >= 5) {
    return [
      Number(raw[0]) || 0,
      Number(raw[1]) || 0,
      Number(raw[2]) || 0,
      Number(raw[3]) || 0,
      Number(raw[4]) || 0,
    ];
  }
  return [0, 0, 0, 0, 0];
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function normalizeCourseItem(raw: any, existing: CourseItem | null, stars: Set<number>): CourseItem {
  const newDist = normalizeDistribution(raw?.rating?.distribution);
  const count = Number(raw?.rating?.count ?? existing?.rating.count ?? 0) || 0;
  const oldDist = existing?.rating.distribution ?? [0, 0, 0, 0, 0];
  const buckets = Array.isArray(raw?.rating?.distribution) ? newDist : oldDist;
  const rating: RatingInfo = {
    count,
    avg: Number(raw?.rating?.avg ?? existing?.rating.avg ?? 0) || 0,
    score: Number(raw?.rating?.score ?? existing?.rating.score ?? 0) || 0,
    distribution: count > 0 && buckets.reduce((a, b) => a + b, 0) === count ? buckets : [0, 0, 0, 0, 0],
  };

  const countChanged =
    existing != null &&
    (rating.count !== existing.rating.count ||
      Math.abs(rating.avg - existing.rating.avg) > 0.0001);

  const mt = raw?.main_teacher;
  const mainTeacher: TeacherInfo | null = mt
    ? {
        id: Number(mt.id) || 0,
        code: String(mt.tid || mt.code || ""),
        name: repairTeacherName(String(mt.name || "")),
        department: String(mt.department || ""),
        title: String(mt.title || ""),
      }
    : existing?.mainTeacher ?? null;

  const id = Number(raw.id);

  return {
    id,
    code: String(raw.code || existing?.code || "").trim().toUpperCase(),
    name: String(raw.name || existing?.name || ""),
    credit: Number(raw.credit ?? existing?.credit ?? 0) || 0,
    department: String(raw.department ?? existing?.department ?? ""),
    language: String(raw.language ?? existing?.language ?? ""),
    lastSemester: String(raw.last_semester ?? existing?.lastSemester ?? ""),
    targetYears: Array.isArray(raw.target_years)
      ? raw.target_years.map(String)
      : existing?.targetYears ?? [],
    categories: Array.isArray(raw.categories)
      ? raw.categories.map(String)
      : existing?.categories ?? [],
    mainTeacher,
    rating,
    moderatorRemark: String(raw.moderator_remark ?? existing?.moderatorRemark ?? ""),
    summaryFetchedAt: nowIso(),
    detailFetchedAt: countChanged ? null : existing?.detailFetchedAt ?? null,
    reviewsFetchedAt: countChanged ? null : existing?.reviewsFetchedAt ?? null,
    cachedReviewCount: existing?.cachedReviewCount ?? 0,
    hasAiSummary: existing?.hasAiSummary ?? false,
    starred: stars.has(id),
  };
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function normalizeReviewItem(raw: any, courseId: number): ReviewItem {
  return {
    id: Number(raw.id),
    courseId,
    semester: String(raw.semester || ""),
    score: String(raw.score || ""),
    rating: Number(raw.rating || 0) || 0,
    content: String(raw.comment || raw.content || ""),
    moderatorRemark: String(raw.moderator_remark || ""),
    likeCount: Number(raw.vote?.like_count ?? raw.reactions?.approves ?? raw.like_count ?? 0) || 0,
    dislikeCount: Number(raw.vote?.dislike_count ?? raw.reactions?.disapproves ?? raw.dislike_count ?? 0) || 0,
    createdAt: String(raw.created_at || ""),
    updatedAt: String(raw.modified_at || raw.updated_at || ""),
  };
}

function computeTrends(reviews: ReviewItem[]): TrendPoint[] {
  const map = new Map<string, { sum: number; count: number }>();
  for (const r of reviews) {
    if (!r.semester || r.rating <= 0) continue;
    const prev = map.get(r.semester) ?? { sum: 0, count: 0 };
    prev.sum += r.rating;
    prev.count += 1;
    map.set(r.semester, prev);
  }
  return Array.from(map.entries())
    .sort((a, b) => a[0].localeCompare(b[0]))
    .map(([semester, v]) => ({
      semester,
      avg: Number((v.sum / v.count).toFixed(2)),
      count: v.count,
    }));
}

class JsonResponseError extends Error {
  status: number;
  contentType: string;

  constructor(message: string, response: Response) {
    super(message);
    this.status = response.status;
    this.contentType = response.headers.get("content-type") || "";
  }
}

async function fetchJson<T>(
  url: string,
  signal?: AbortSignal,
  cache?: RequestCache,
  extra?: { headers?: HeadersInit; redirect?: RequestRedirect; timeoutMs?: number; timeoutMessage?: string }
): Promise<T> {
  signal?.throwIfAborted();
  const controller = new AbortController();
  const cancel = () => controller.abort(signal?.reason);
  signal?.addEventListener("abort", cancel, { once: true });
  const timeoutMs = extra?.timeoutMs ?? 8000;
  const timeoutMessage = extra?.timeoutMessage ?? "等待时间过长，请稍后再试。";
  const timeout = setTimeout(() => controller.abort(new Error(timeoutMessage)), timeoutMs);
  try {
    const res = await fetch(url, {
      signal: controller.signal,
      cache,
      headers: extra?.headers,
      redirect: extra?.redirect,
    });
    const json = res.headers.get("content-type")?.includes("application/json");
    if (!res.ok) {
      const retry = res.headers.get("Retry-After");
      const messages: Record<number, string> = {
        401: extra?.headers ? "个人 Key 无效或已过期，请从选课社区重新复制。" : "暂时无法访问开课目录，请检查目录地址。",
        403: "当前连接没有访问权限，请检查个人 Key 和服务地址。",
        429: retry && /^\d{1,5}$/.test(retry) ? `访问较频繁，请在 ${retry} 秒后再试。` : "访问较频繁，请稍后再试。",
        504: "服务响应较慢，请稍后再试。",
      };
      throw new JsonResponseError(messages[res.status] ?? "服务暂时不可用，请稍后再试。", res);
    }
    if (!json) throw new JsonResponseError("暂时无法读取数据，请稍后再试。", res);
    return await res.json() as T;
  } catch (error) {
    controller.signal.throwIfAborted();
    if (error instanceof JsonResponseError) throw error;
    throw new Error("网络连接失败，请检查网络状态或课评服务地址。");
  } finally {
    clearTimeout(timeout);
    signal?.removeEventListener("abort", cancel);
  }
}

interface InflightJcourseEntry {
  promise: Promise<unknown>;
  controller: AbortController;
  refCount: number;
}
const inflightJcourse = new Map<string, InflightJcourseEntry>();

async function fetchJcourseJson<T>(
  path: string,
  signal?: AbortSignal,
  overrideKey?: { key: string; origin: string; timeoutMs?: number; timeoutMessage?: string }
): Promise<T> {
  const url = reviewApiUrl(path);
  const target = serviceUrl(url);
  if (target.protocol !== "https:" && !["localhost", "127.0.0.1"].includes(target.hostname)) {
    throw new Error("课评服务地址必须使用 HTTPS，仅允许本机使用 HTTP。");
  }
  if (overrideKey && overrideKey.origin !== target.origin) throw new Error("服务地址已更改，请重新验证。");
  const key = (overrideKey?.key ?? loadStoredJcourseKey(target.origin)?.key)?.trim();
  if (!key) throw new Error(MISSING_JCOURSE_KEY_MSG);
  if ([...target.searchParams.values()].some(value => value.includes(key))) throw new Error("请勿在地址或搜索内容中填写个人 Key。");
  const session = connection.session.signal;
  signal?.throwIfAborted();
  session.throwIfAborted();

  // Deduplicate identical concurrent in-flight requests for the same (url, key)
  // while respecting individual caller AbortSignals (abort upstream only when all callers cancel).
  const dedupeKey = overrideKey ? "" : `${url}\0${key}`;
  let entry = dedupeKey ? inflightJcourse.get(dedupeKey) : undefined;
  if (entry && entry.controller.signal.aborted) {
    inflightJcourse.delete(dedupeKey);
    entry = undefined;
  }
  if (!entry) {
    const controller = new AbortController();
    const onSessionAbort = () => controller.abort(session.reason);
    session.addEventListener("abort", onSessionAbort, { once: true });
    const promise = fetchJson<T>(url, controller.signal, "no-store", {
      headers: { "X-Jcourse-Key": key },
      redirect: "error",
      timeoutMs: overrideKey?.timeoutMs,
      timeoutMessage: overrideKey?.timeoutMessage,
    }).finally(() => {
      session.removeEventListener("abort", onSessionAbort);
      if (dedupeKey && inflightJcourse.get(dedupeKey)?.promise === promise) {
        inflightJcourse.delete(dedupeKey);
      }
    });
    entry = { promise, controller, refCount: 0 };
    if (dedupeKey) inflightJcourse.set(dedupeKey, entry);
  }
  entry.refCount += 1;

  const result = await new Promise<T>((resolve, reject) => {
    let settled = false;
    const release = () => {
      if (settled) return;
      settled = true;
      signal?.removeEventListener("abort", onCallerAbort);
      entry!.refCount -= 1;
      if (entry!.refCount <= 0) {
        if (dedupeKey && inflightJcourse.get(dedupeKey) === entry) {
          inflightJcourse.delete(dedupeKey);
        }
        entry!.controller.abort(signal?.reason ?? session.reason);
      }
    };
    const onCallerAbort = () => {
      release();
      reject(signal?.reason);
    };
    if (signal?.aborted) {
      onCallerAbort();
      return;
    }
    signal?.addEventListener("abort", onCallerAbort, { once: true });
    entry!.promise.then(
      (value) => {
        if (settled) return;
        settled = true;
        signal?.removeEventListener("abort", onCallerAbort);
        entry!.refCount -= 1;
        resolve(value as T);
      },
      (err) => {
        if (settled) return;
        settled = true;
        signal?.removeEventListener("abort", onCallerAbort);
        entry!.refCount -= 1;
        reject(err);
      }
    );
  });

  session.throwIfAborted();
  if (!overrideKey && loadStoredJcourseKey()?.key !== key) throw new Error("连接设置已更改，请重新加载。");
  if (JSON.stringify(result).includes(key)) throw new Error("评分服务返回了异常内容，请检查服务地址后重试。");
  return result;
}

function normalizeTrendPoints(raw: unknown): TrendPoint[] {
  const rows = Array.isArray(raw)
    ? raw
    : Array.isArray((raw as { trends?: unknown[] } | null)?.trends)
      ? (raw as { trends: unknown[] }).trends
      : Array.isArray((raw as { items?: unknown[] } | null)?.items)
        ? (raw as { items: unknown[] }).items
        : Array.isArray((raw as { results?: unknown[] } | null)?.results)
          ? (raw as { results: unknown[] }).results
          : [];
  const points: TrendPoint[] = [];
  for (const row of rows) {
    const r = row as Record<string, unknown> | null;
    if (!r || typeof r !== "object") continue;
    const semester = String(r.semester ?? r.semester_name ?? "").trim();
    const avg = Number(r.avg ?? r.rating_avg ?? r.average ?? 0);
    const count = Number(r.count ?? r.review_count ?? 0);
    if (!semester || !Number.isFinite(avg)) continue;
    points.push({
      semester,
      avg: Number(avg.toFixed(2)),
      count: Number.isFinite(count) ? count : 0,
    });
  }
  return points;
}

/**
 * Insert missing `same_teacher_courses` summaries without ever overwriting an existing
 * cached course's ratings, reviews, or freshness timestamps. If an existing cached course
 * lacks a valid positive `mainTeacher.id`, backfill only its `mainTeacher` field.
 */
function storeMissingTeacherSummaries(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  rows: any[],
  stars: Set<number>,
  signal?: AbortSignal
): Promise<CourseItem[]> {
  if (!Array.isArray(rows) || !rows.length) return Promise.resolve([]);
  return transact(STORE_COURSES, "readwrite", tx => {
    signal?.throwIfAborted();
    const store = tx.objectStore(STORE_COURSES);
    const courses: CourseItem[] = [];
    for (const raw of rows) {
      const id = Number(raw?.id);
      if (!Number.isSafeInteger(id) || id <= 0) continue;
      const read = store.get(id);
      read.onsuccess = () => {
        const prev = read.result as CourseItem | undefined;
        if (!prev) {
          const normalized = normalizeCourseItem(raw, null, stars);
          store.put(normalized, id);
          courses.push(normalized);
          return;
        }
        const prevTid = prev.mainTeacher?.id ?? 0;
        const incomingTid = Number(raw?.main_teacher?.id ?? 0);
        if (
          !(Number.isSafeInteger(prevTid) && prevTid > 0) &&
          Number.isSafeInteger(incomingTid) &&
          incomingTid > 0
        ) {
          const patched: CourseItem = {
            ...prev,
            mainTeacher: {
              id: incomingTid,
              code: String(raw.main_teacher.code || prev.mainTeacher?.code || ""),
              name: repairTeacherName(String(raw.main_teacher.name || prev.mainTeacher?.name || "")),
              title: String(raw.main_teacher.title || prev.mainTeacher?.title || ""),
              department: String(raw.main_teacher.department || prev.mainTeacher?.department || ""),
            },
          };
          store.put(patched, id);
          courses.push(patched);
          return;
        }
        courses.push(prev);
      };
    }
    return () => courses;
  });
}

function storeCourseSummaries(rows: any[], stars: Set<number>, signal?: AbortSignal): Promise<CourseItem[]> {
  if (!Array.isArray(rows) || rows.some(row => !Number.isSafeInteger(Number(row?.id)) || Number(row.id) <= 0)) {
    throw new Error("暂时无法读取课程列表，请稍后再试。");
  }
  return transact(STORE_COURSES, "readwrite", tx => {
    signal?.throwIfAborted();
    const store = tx.objectStore(STORE_COURSES);
    const courses: CourseItem[] = [];
    for (const raw of rows) {
      const read = store.get(Number(raw.id));
      read.onsuccess = () => {
        if (signal?.aborted) { tx.abort(); return; }
        const course = normalizeCourseItem(raw, read.result ?? null, stars);
        store.put(course, course.id);
        courses.push(course);
      };
    }
    return () => courses;
  });
}

async function getAllCachedCourses(): Promise<CourseItem[]> {
  if (!hasWebJcourseKey()) return [];
  const stars = await loadStars();
  const list = await idbGetAll<CourseItem>(STORE_COURSES);
  return list.map((c) => ({
    ...c,
    mainTeacher: c.mainTeacher && { ...c.mainTeacher, name: repairTeacherName(c.mainTeacher.name) },
    starred: stars.has(c.id),
  }));
}

async function watchlistSummaryBuilder() {
  const allCourses = await getAllCachedCourses();
  const countByCode = new Map<string, number>();
  for (const c of allCourses) {
    countByCode.set(c.code, (countByCode.get(c.code) ?? 0) + 1);
  }
  return (w: StoredWatchlist): WatchlistSummary => ({
    id: w.id,
    name: w.name,
    codeCount: w.codes.length,
    courseCount: w.codes.reduce((s, c) => s + (countByCode.get(c.code) ?? 0), 0),
    termId: w.termId,
    groupName: w.groupName,
    createdAt: w.createdAt,
    updatedAt: w.updatedAt,
  });
}

async function buildWatchlistDetail(w: StoredWatchlist, cached?: CourseItem[]): Promise<WatchlistDetail> {
  const allCourses = cached ?? await getAllCachedCourses();
  const byCode = new Map<string, CourseItem[]>();
  for (const c of allCourses) {
    const arr = byCode.get(c.code) ?? [];
    arr.push(c);
    byCode.set(c.code, arr);
  }

  let totalCourses = 0;
  let syncedCodes = 0;
  const groups: WatchlistCodeGroup[] = w.codes.map((entry) => {
    const courses = (byCode.get(entry.code) ?? []).sort(
      (a, b) => (b.rating.score || 0) - (a.rating.score || 0)
    );
    totalCourses += courses.length;
    if (courses.length > 0) syncedCodes += 1;
    const scored = courses.filter((c) => c.rating.count > 0 && c.rating.score > 0);
    const bestScore = scored.length > 0 ? Math.max(...scored.map((c) => c.rating.score)) : null;
    const avgScore =
      scored.length > 0
        ? scored.reduce((s, c) => s + c.rating.score, 0) / scored.length
        : null;
    const totalReviews = courses.reduce((s, c) => s + c.rating.count, 0);
    const rep = courses[0];
    return {
      code: entry.code,
      note: entry.note,
      addedAt: entry.addedAt,
      courseName: rep?.name ?? null,
      credit: rep?.credit ?? null,
      department: rep?.department ?? null,
      courses,
      bestScore,
      avgScore,
      totalReviews,
      synced: courses.length > 0,
    };
  });

  return {
    id: w.id,
    name: w.name,
    termId: w.termId,
    groupName: w.groupName,
    groups,
    totalCodes: w.codes.length,
    totalCourses,
    syncedCodes,
  };
}

function csvText(text: string): string {
  const first = text.replace(/^[\p{White_Space}\p{Cc}\uFEFF]+/u, "");
  return /^[=+\-@＝＋－＠]/.test(first) || /^[\t\r\n]/.test(text) ? `'${text}` : text;
}

function catalogGroupNames(composition: string): string[] {
  return Array.from(
    new Set(
      composition
        .split(/[;；]/)
        .map((name) => name.trim())
        .filter((name) => name && name !== "无")
    )
  );
}

// ---------- Web API Implementation ----------

interface IndexTerm {
  year: string;
  semester: string;
  updated_at?: string;
  first_day?: string;
  rev?: string;
}

const INDEX_KEY = LS_PREFIX + "catalog_index";
const STATIC_INDEX = "/catalog/index.json";
const INDEX_TTL = 15 * 60_000;
interface CatalogIndex {
  url: string;
  rows: IndexTerm[];
  checkedAt: number;
  offline?: boolean;
}

function validIndex(rows: unknown): rows is IndexTerm[] {
  return Array.isArray(rows) && rows.length > 0 && rows.every(r =>
    r && /^\d{4}-\d{4}$/.test(r.year) && /^[123]$/.test(r.semester));
}

function cachedIndex(stored: string | null, remote: string): CatalogIndex | undefined {
  try {
    const cached = JSON.parse(stored ?? "null");
    if (cached && validIndex(cached.rows) &&
      (cached.url === remote || (remote === "/api/catalog/index" && cached.url === STATIC_INDEX))) return cached;
  } catch {
    localStorage.removeItem(INDEX_KEY);
  }
}

async function fetchIndex(url: string, signal: AbortSignal): Promise<CatalogIndex> {
  const rows = await fetchJson<IndexTerm[]>(url, signal, "no-cache");
  if (!validIndex(rows)) throw new Error("暂时无法读取学期目录，请稍后再试。");
  return { url, rows, checkedAt: Date.now() };
}

interface CatalogRequest<T> {
  controller: AbortController;
  promise: Promise<T>;
  readers: number;
}

// Each reader can leave independently. Abort the underlying download only when
// the last reader leaves, including when StrictMode immediately mounts it again.
function shareCatalog<T>(pending: Map<string, CatalogRequest<T>>, key: string, force: boolean,
  signal: AbortSignal | undefined, load: (signal: AbortSignal) => Promise<T>): Promise<T> {
  signal?.throwIfAborted();
  const refreshKey = key + ":refresh";
  const requestKey = force || pending.has(refreshKey) ? refreshKey : key;
  let request = pending.get(requestKey);
  if (!request) {
    const previous = force ? pending.get(key)?.promise : undefined;
    const controller = new AbortController();
    const promise = (async () => {
      if (previous) await previous.catch(() => {});
      controller.signal.throwIfAborted();
      return load(controller.signal);
    })().finally(() => {
      if (pending.get(requestKey)?.controller === controller) pending.delete(requestKey);
    });
    request = { controller, promise, readers: 0 };
    pending.set(requestKey, request);
  }
  const shared = request;
  shared.readers++;
  return new Promise((resolve, reject) => {
    const abort = () => {
      if (--shared.readers === 0) {
        if (pending.get(requestKey) === shared) pending.delete(requestKey);
        shared.controller.abort();
      }
      reject(signal?.reason);
    };
    signal?.addEventListener("abort", abort, { once: true });
    shared.promise.then(resolve, reject).finally(() => signal?.removeEventListener("abort", abort));
  });
}

function mergeIndexRows(cachedRows: IndexTerm[], bundledRows: IndexTerm[]): IndexTerm[] {
  const byId = new Map<string, IndexTerm>();
  for (const r of cachedRows) byId.set(`${r.year}_${r.semester}`, r);
  for (const b of bundledRows) {
    const id = `${b.year}_${b.semester}`;
    const prev = byId.get(id);
    if (!prev || (b.updated_at && (!prev.updated_at || b.updated_at > prev.updated_at))) {
      byId.set(id, b);
    }
  }
  return Array.from(byId.values());
}

const pendingIndexes = new Map<string, CatalogRequest<CatalogIndex>>();
function catalogIndex(force: boolean, caller?: AbortSignal): Promise<CatalogIndex> {
  const remote = apiUrl("/api/catalog/index");
  return shareCatalog(pendingIndexes, remote, force, caller, async signal => {
    const isDefault = remote === "/api/catalog/index";
    const stored = localStorage.getItem(INDEX_KEY);
    const cached = cachedIndex(stored, remote);
    if (!force && cached && Date.now() - cached.checkedAt < INDEX_TTL) return cached;
    const firstStatic = isDefault && !force && stored === null;
    let index;
    try {
      index = await fetchIndex(firstStatic ? STATIC_INDEX : remote, signal);
    } catch (error) {
      signal.throwIfAborted();
      if (cached) {
        if (isDefault && !firstStatic) {
          try {
            const bundled = await fetchIndex(STATIC_INDEX, signal);
            return { ...cached, rows: mergeIndexRows(cached.rows, bundled.rows), offline: true };
          } catch {
            signal.throwIfAborted();
          }
        }
        return { ...cached, offline: true };
      }
      if (!isDefault) throw error;
      index = await fetchIndex(firstStatic ? remote : STATIC_INDEX, signal);
    }
    signal.throwIfAborted();
    localStorage.setItem(INDEX_KEY, JSON.stringify(index));
    return index;
  });
}

const pendingCatalogs = new Map<string, CatalogRequest<StoredCatalog>>();
function termMeta(index: CatalogIndex | undefined, termId: string) {
  return index?.rows.find(r => `${r.year}_${r.semester}` === termId);
}
function termVersion(index: CatalogIndex | undefined, termId: string) {
  return termMeta(index, termId)?.updated_at;
}
function termRev(index: CatalogIndex | undefined, termId: string) {
  const rev = termMeta(index, termId)?.rev;
  return typeof rev === "string" && /^[A-Za-z0-9._-]{1,64}$/.test(rev) ? rev : undefined;
}

async function fetchCatalogBody(
  url: string,
  version: string | undefined,
  signal: AbortSignal,
  rev?: string
) {
  const rows = await fetchJson<Record<string, unknown>[]>(url, signal, "no-cache");
  if (!Array.isArray(rows) || !rows.length || !rows.every(row => row && typeof row === "object") ||
      !rows.some(row => String(row.kch ?? "").trim())) {
    throw new Error("暂时无法读取本学期的课程，请稍后再试。");
  }
  return { rows, version, rev };
}

async function fetchTermBody(
  termId: string,
  index: CatalogIndex | undefined,
  force: boolean,
  signal: AbortSignal,
  state: { staticTried: boolean }
) {
  const term = encodeURIComponent(termId);
  const staticUrl = `/catalog/${term}.json`;
  const remoteBase = apiUrl(`/api/catalog/term/${term}`);
  let published = termVersion(index, termId);
  let publishedRev = termRev(index, termId);
  if (!force && index?.url === STATIC_INDEX) {
    if (published) {
      state.staticTried = true;
      try {
        return await fetchCatalogBody(staticUrl, published, signal, publishedRev);
      } catch {
        // Historical terms may be listed without a bundled body.
      }
    }
    index = await catalogIndex(true, signal);
    published = termVersion(index, termId);
    publishedRev = termRev(index, termId);
  }
  const isRemoteLive = Boolean(index && index.url !== STATIC_INDEX && !index.offline);
  const remoteVersion = isRemoteLive ? published : undefined;
  const remoteRev = isRemoteLive ? publishedRev : undefined;
  const remote = remoteRev ? `${remoteBase}?rev=${encodeURIComponent(remoteRev)}` : remoteBase;
  return fetchCatalogBody(remote, remoteVersion, signal, remoteRev);
}

async function syncTerm(termId: string, force: boolean, signal: AbortSignal): Promise<StoredCatalog> {
  const existing = await idbGet<StoredCatalog>(STORE_CATALOG, termId);
  const current = currentCatalog(existing);
  const index = await catalogIndex(force, signal).catch(() => undefined);
  signal.throwIfAborted();
  const published = termVersion(index, termId);
  const publishedRev = termRev(index, termId);
  const installed = existing?.lessons.length ? existing.installedUpdatedAt ?? "" : "";
  const installedRev = existing?.lessons.length ? existing.installedRev : undefined;
  const newerDate = !!published && published > installed;
  const newerSameDayRev = !!published && published === installed && !!publishedRev && publishedRev !== installedRev;
  const newer = newerDate || newerSameDayRev;
  const older = !!published && published < installed;
  const refresh = !older && (newer || (force && index && !index.offline));
  if (existing && current && !refresh) return refreshCatalogMemory(termId);

  let body: { rows: Record<string, unknown>[]; version?: string; rev?: string } | undefined = existing?.rawRows?.length
    ? { rows: existing.rawRows, version: existing.installedUpdatedAt, rev: existing.installedRev }
    : undefined;
  if (!body || refresh) {
    const state = { staticTried: false };
    try {
      body = await fetchTermBody(termId, index, force, signal, state);
    } catch (error) {
      signal.throwIfAborted();
      if (existing?.lessons.length && (current || !body)) return refreshCatalogMemory(termId);
      if (!body) {
        if (state.staticTried || getWebWorkerBaseUrl()) throw error;
        try {
          const bundled = index?.url === STATIC_INDEX ? index : await fetchIndex(STATIC_INDEX, signal);
          const version = termVersion(bundled, termId);
          if (!version) throw error;
          body = await fetchCatalogBody(`/catalog/${encodeURIComponent(termId)}.json`, version, signal, termRev(bundled, termId));
        } catch {
          signal.throwIfAborted();
          throw error;
        }
      }
    }
  }
  signal.throwIfAborted();
  const { rows, version, rev } = body;
  const reparsed = rows === existing?.rawRows;
  const lessons = parseCatalogRows(rows, termId);
  const legacyPickIds = existing?.legacyPickIds ?? {};
  if (existing && !current) {
    // Older browsers sometimes used a random ID. Identify the saved class by its
    // original description and retain the alias with the refreshed catalog.
    const identity = (l: CatalogLesson) => JSON.stringify([
      l.code.replace(/\s/g, ""), l.jxbmc, l.mainTeacher, l.teachers, l.scheduleText,
    ]);
    const byIdentity = new Map<string, string | null>();
    for (const lesson of lessons.values()) {
      const key = identity(lesson);
      byIdentity.set(key, byIdentity.has(key) ? null : lesson.jxbId);
    }
    for (const old of existing.lessons) {
      if (lessons.has(old.jxbId)) continue;
      const match = byIdentity.get(identity(old));
      if (match) legacyPickIds[old.jxbId] = match;
    }
  }
  const catalog: StoredCatalog = {
    termId, lessons: Array.from(lessons.values()), rawRows: rows, legacyPickIds,
    scheduleParsingVersion: SCHEDULE_PARSING_VERSION,
    fetchedAt: reparsed ? existing?.fetchedAt ?? existing?.updatedAt : nowIso(),
    installedUpdatedAt: version,
    ...(rev ? { installedRev: rev } : {}),
  };
  const savedCatalog = await transact(STORE_CATALOG, "readwrite", tx => {
    const store = tx.objectStore(STORE_CATALOG);
    const read = store.get(termId);
    let saved: StoredCatalog = catalog;
    read.onsuccess = () => {
      // A different tab can finish installing a newer term during the download.
      const latest = read.result as StoredCatalog | undefined;
      if (latest?.lessons.length && (latest.installedUpdatedAt ?? "") > (version ?? "")) {
        saved = latest;
      } else {
        store.put(catalog, termId);
      }
    };
    return () => saved;
  });
  catalogMemCache.set(termId, indexCatalog(savedCatalog, storage.dbPromise));
  notifyCatalogChange();
  return savedCatalog;
}

function syncCatalog(termId: string, force: boolean, signal?: AbortSignal) {
  return shareCatalog(pendingCatalogs, apiUrl("/api/catalog/term/" + termId), force, signal,
    sharedSignal => syncTerm(termId, force, sharedSignal));
}

interface IndexedCatalog {
  db: Promise<IDBDatabase> | null;
  catalog: StoredCatalog;
  byCode: Map<string, CatalogLesson[]>;
  byGroup: Map<string, CatalogLesson[]>;
  groups: CatalogGroupOption[];
  jxbToCode: Map<string, string>;
  searchHaystacks: string[];
}

const catalogMemCache = new Map<string, IndexedCatalog>();
const notifyCatalogChange = subscribeCatalogChanges(() => catalogMemCache.clear());

async function refreshCatalogMemory(termId: string) {
  const latest = await idbGet<StoredCatalog>(STORE_CATALOG, termId);
  if (!latest) throw new Error("目录已清除，请重新同步。");
  catalogMemCache.set(termId, indexCatalog(latest, storage.dbPromise));
  return latest;
}

const GROUP_ALIASES: ReadonlyArray<[string, string]> = [
  ["电院信息", "电子信息"],
  ["机动", "机械"],
  ["电院", "电子信息"],
  ["船建", "船舶"],
  ["生医工", "生物医学工程"],
  ["密院", "密西根"],
  ["安泰", "经济管理"],
  ["经管", "经济管理"],
  ["农生", "农业与生物"],
  ["药院", "药学"],
  ["化院", "化学"],
  ["物院", "物理"],
  ["数院", "数学"],
  ["外院", "外国语"],
  ["凯原", "法学"],
];
const GROUP_ALIAS_MAP = new Map(GROUP_ALIASES);
const GROUP_ALIAS_RE = new RegExp(
  GROUP_ALIASES.map(([k]) => k).join("|"),
  "g"
);

function normalizeGroupText(raw: string): string {
  return raw
    .normalize("NFKC")
    .toLowerCase()
    .replace(/[\s()（）\-—_·/]+/g, "");
}

function isOrderedSubsequence(needle: string, haystack: string): boolean {
  let i = 0;
  for (let j = 0; j < haystack.length && i < needle.length; j++) {
    if (haystack[j] === needle[i]) i++;
  }
  return i === needle.length;
}

export function matchesCatalogGroupQuery(groupName: string, query: string): boolean {
  const q = query.trim();
  if (!q) return true;
  const lowerName = groupName.normalize("NFKC").toLowerCase();
  const lowerQ = q.normalize("NFKC").toLowerCase();
  if (lowerName.includes(lowerQ)) return true;

  let expanded = lowerQ.replace(/(^|\s)(2[0-9])(?!\d)/g, "$120$2");
  expanded = expanded.replace(GROUP_ALIAS_RE, (m) => GROUP_ALIAS_MAP.get(m) ?? m);
  const normName = normalizeGroupText(lowerName);
  const tokens = expanded.split(/\s+/).filter(Boolean);
  if (tokens.length > 1) {
    return tokens.every((tok) => {
      const nt = normalizeGroupText(tok).replace(/班$/, "");
      return !nt || normName.includes(nt) || isOrderedSubsequence(nt, normName);
    });
  }
  const normQ = normalizeGroupText(expanded).replace(/班$/, "");
  if (!normQ) return true;
  return normName.includes(normQ) || isOrderedSubsequence(normQ, normName);
}

function indexCatalog(catalog: StoredCatalog, db: Promise<IDBDatabase> | null): IndexedCatalog {
  const byCode = new Map<string, CatalogLesson[]>();
  const byGroup = new Map<string, CatalogLesson[]>();
  const groupStats = new Map<
    string,
    { lessons: number; codes: Set<string>; reqCodes: Set<string>; reqLimCodes: Set<string> }
  >();
  const jxbToCode = new Map<string, string>();
  const searchHaystacks = new Array<string>(catalog.lessons.length);

  for (let i = 0; i < catalog.lessons.length; i++) {
    const l = catalog.lessons[i];
    jxbToCode.set(l.jxbId, l.code);
    const codeArr = byCode.get(l.code);
    if (codeArr) codeArr.push(l);
    else byCode.set(l.code, [l]);

    const nature = (l.courseNature ?? "").trim();
    const isReq = nature === "" || nature.includes("必修");
    const isLim = nature.includes("限选");
    const groupNames = catalogGroupNames(l.jxbzc);
    for (let g = 0; g < groupNames.length; g++) {
      const name = groupNames[g];
      const grpArr = byGroup.get(name);
      if (grpArr) grpArr.push(l);
      else byGroup.set(name, [l]);
      let st = groupStats.get(name);
      if (!st) {
        st = {
          lessons: 0,
          codes: new Set<string>(),
          reqCodes: new Set<string>(),
          reqLimCodes: new Set<string>(),
        };
        groupStats.set(name, st);
      }
      st.lessons += 1;
      st.codes.add(l.code);
      if (isReq) {
        st.reqCodes.add(l.code);
        st.reqLimCodes.add(l.code);
      } else if (isLim) {
        st.reqLimCodes.add(l.code);
      }
    }

    searchHaystacks[i] =
      `${l.code} ${l.name} ${l.mainTeacher} ${l.teachers} ${l.department} ${l.courseNature} ${l.note}`.toLowerCase();
  }

  const groups = Array.from(groupStats.entries())
    .map(([name, v]) => ({
      name,
      lessonCount: v.lessons,
      courseCount: v.codes.size,
      requiredCourseCount: v.reqCodes.size,
      requiredAndLimitedCourseCount: v.reqLimCodes.size,
    }))
    .sort((a, b) => b.courseCount - a.courseCount);

  return { db, catalog, byCode, byGroup, groups, jxbToCode, searchHaystacks };
}

async function getIndexedCatalog(termId: string): Promise<IndexedCatalog | null> {
  const mem = catalogMemCache.get(termId);
  if (mem && mem.db === storage.dbPromise && currentCatalog(mem.catalog)) {
    return mem;
  }
  const cached = await getCachedCatalog(termId);
  if (!cached) {
    catalogMemCache.delete(termId);
    return null;
  }
  const indexed = indexCatalog(cached, storage.dbPromise);
  catalogMemCache.set(termId, indexed);
  return indexed;
}

async function getCachedCatalog(termId: string): Promise<StoredCatalog | null> {
  const mem = catalogMemCache.get(termId);
  if (mem && mem.db === storage.dbPromise && currentCatalog(mem.catalog)) {
    return mem.catalog;
  }
  const cached = await idbGet<StoredCatalog>(STORE_CATALOG, termId);
  if (!cached?.rawRows || currentCatalog(cached)) {
    if (cached && currentCatalog(cached)) {
      catalogMemCache.set(termId, indexCatalog(cached, storage.dbPromise));
    }
    return cached;
  }
  return syncCatalog(termId, false);
}

async function clearCommunityData() {
  const stores = [STORE_COURSES, STORE_REVIEWS, STORE_AI];
  localStorage.removeItem(LS_SYNCED_CODES);
  await transact(stores, "readwrite", tx => {
    for (const name of stores) tx.objectStore(name).clear();
    return () => {};
  });
}

export const webApi = {
  async getAppStatus(): Promise<AppStatus> {
    const stored = loadStoredJcourseKey();
    const cfg = loadAiConfig();
    return {
      jcourseKey: {
        configured: stored !== null,
        fingerprint: stored?.fingerprint ?? null,
        storageBackend: stored ? "localStorage" : "none",
      },
      username: stored?.username ?? null,
      role: stored?.role ?? null,
      aiPrivacyAccepted: cfg.aiPrivacyAccepted,
      rateLimitHits: 0,
    };
  },

  async saveJcourseKey(apiKey: string, signal?: AbortSignal): Promise<VerifyKeyResult> {
    const attempt = beginValidation();
    const origin = communityOrigin();
    const previousKey = localStorage.getItem(LS_JCOURSE_KEY);
    const trimmed = apiKey.trim();
    const current = loadStoredJcourseKey();
    if (!trimmed) {
      return {
        valid: false,
        userId: null,
        username: null,
        role: null,
        keyStatus: {
          configured: current !== null,
          fingerprint: current?.fingerprint ?? null,
          storageBackend: current ? "localStorage" : "none",
        },
        message: "请输入有效的选课社区 API Key。",
      };
    }
    try {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const me = await fetchJcourseJson<any>("/api/jcourse/me", signal, {
        key: trimmed,
        origin,
        timeoutMs: 18000,
        timeoutMessage: "连接超时，当前网络较慢或服务繁忙，请稍后重试（这不代表访问码无效）。",
      });
      if (signal?.aborted || attempt !== connection.validationAttempt || origin !== communityOrigin() ||
          previousKey !== localStorage.getItem(LS_JCOURSE_KEY)) {
        throw new Error("连接设置已更改，请重新验证。");
      }
      if (!Number.isSafeInteger(me?.id) || me.id <= 0) throw new Error("未能确认社区账号，请检查服务地址后重试。");
      const saved: StoredJcourseKey = {
        key: trimmed,
        origin,
        userId: typeof me?.id === "number" ? me.id : null,
        username: typeof me?.username === "string" ? me.username : null,
        role: typeof me?.role === "string" ? me.role : null,
        fingerprint: keyFingerprint(trimmed),
      };
      const changed = current?.key !== trimmed || current.userId !== saved.userId;
      if (changed) {
        connection.session.abort();
        try {
          await clearCommunityData();
          if (signal?.aborted || attempt !== connection.validationAttempt || origin !== communityOrigin() ||
              previousKey !== localStorage.getItem(LS_JCOURSE_KEY)) throw new Error("连接设置已更改，请重新验证。");
        } finally {
          if (connection.session.signal.aborted) renewCommunitySession();
        }
      }
      localStorage.setItem(LS_JCOURSE_KEY, JSON.stringify(saved));
      if (changed) connectionChanged();
      return {
        valid: true,
        userId: saved.userId,
        username: saved.username,
        role: saved.role,
        keyStatus: {
          configured: true,
          fingerprint: saved.fingerprint,
          storageBackend: "localStorage",
        },
        message: "选课社区连接成功。",
      };
    } catch (error) {
      if (error instanceof JsonResponseError && error.status === 401 && current?.key === trimmed &&
          previousKey === localStorage.getItem(LS_JCOURSE_KEY) && attempt === connection.validationAttempt) {
        await this.deleteJcourseKey();
      }
      const remaining = loadStoredJcourseKey();
      return {
        valid: false,
        userId: null,
        username: null,
        role: null,
        keyStatus: {
          configured: remaining !== null,
          fingerprint: remaining?.fingerprint ?? null,
          storageBackend: remaining ? "localStorage" : "none",
        },
        message: error instanceof Error && !(error instanceof DOMException) && !error.message.includes(trimmed)
          ? error.message : "未能保存个人 Key，请检查浏览器存储设置后再试。",
      };
    }
  },

  async verifyJcourseKey(signal?: AbortSignal): Promise<VerifyKeyResult> {
    const stored = loadStoredJcourseKey();
    if (!stored) {
      return {
        valid: false,
        userId: null,
        username: null,
        role: null,
        keyStatus: {
          configured: false,
          fingerprint: null,
          storageBackend: "none",
        },
        message: MISSING_JCOURSE_KEY_MSG,
      };
    }
    return this.saveJcourseKey(stored.key, signal);
  },

  async deleteJcourseKey(): Promise<void> {
    localStorage.removeItem(LS_JCOURSE_KEY);
    connectionChanged();
    await clearCommunityData();
  },

  ...aiSettings,

  async getCacheStats(): Promise<CacheStats> {
    const courses = await idbGetAll<CourseItem>(STORE_COURSES);
    const reviews = await idbGetAll<{ reviews: ReviewItem[] }>(STORE_REVIEWS);
    const ai = await idbGetAll<AiSummaryRecord>(STORE_AI);
    const watchlists = await loadWatchlists();
    const reviewCount = reviews.reduce((s, r) => s + (r.reviews?.length ?? 0), 0);
    return {
      courseCount: courses.length,
      reviewCount,
      aiSummaryCount: ai.length,
      watchlistCount: watchlists.length,
      dbSizeBytes: courses.length * 1024 + reviewCount * 512,
    };
  },

  async clearCache(scope: "reviews" | "ai" | "all"): Promise<CacheStats> {
    if (scope === "ai" || scope === "all") {
      invalidateAiCache();
    }
    if (scope !== "ai") {
      connection.session.abort();
      renewCommunitySession();
    }
    if (scope === "all") {
      for (const pending of [pendingIndexes, pendingCatalogs]) {
        for (const request of pending.values()) request.controller.abort();
        pending.clear();
      }
    }
    const stores = scope === "all" ? [STORE_AI, STORE_COURSES, STORE_REVIEWS, STORE_CATALOG]
      : scope === "reviews" ? [STORE_REVIEWS, STORE_COURSES] : [STORE_AI];
    await transact(stores, "readwrite", tx => {
      for (const name of stores) {
        const store = tx.objectStore(name);
        if (scope === "reviews" && name === STORE_COURSES) {
          const courses = store.getAll();
          courses.onsuccess = () => {
            for (const c of courses.result as CourseItem[]) {
              if (c.reviewsFetchedAt || c.cachedReviewCount) store.put({ ...c, reviewsFetchedAt: null, cachedReviewCount: 0 }, c.id);
            }
          };
        } else store.clear();
      }
      return () => {};
    });
    if (scope === "all") {
      catalogMemCache.clear();
      notifyCatalogChange();
      localStorage.removeItem(LS_SYNCED_CODES);
      localStorage.removeItem(INDEX_KEY);
    }
    return this.getCacheStats();
  },

  async listWatchlists(): Promise<WatchlistSummary[]> {
    const list = await loadWatchlists();
    return list.map(await watchlistSummaryBuilder());
  },

  async createWatchlist(name: string): Promise<WatchlistSummary> {
    const item = newPlan(name.trim() || "新选课方案");
    await updatePlans(plans => plans.push(item));
    return {
      id: item.id,
      name: item.name,
      codeCount: 0,
      courseCount: 0,
      termId: item.termId,
      groupName: item.groupName,
      createdAt: item.createdAt,
      updatedAt: item.updatedAt,
    };
  },

  async renameWatchlist(watchlistId: string, name: string): Promise<WatchlistSummary> {
    await updatePlan(watchlistId, plan => { plan.name = name.trim() || plan.name; });
    const summaries = await this.listWatchlists();
    return summaries.find((w) => w.id === watchlistId)!;
  },

  async deleteWatchlist(watchlistId: string): Promise<void> {
    await updatePlans(plans => {
      const index = plans.findIndex(plan => plan.id === watchlistId);
      if (index >= 0) plans.splice(index, 1);
    });
  },

  async reorderWatchlists(orderedIds: string[]): Promise<void> {
    if (!orderedIds.length) return;
    await updatePlans(plans => {
      const byId = new Map(plans.map(p => [p.id, p]));
      const next: StoredWatchlist[] = [];
      const seen = new Set<string>();
      for (const id of orderedIds) {
        const found = byId.get(id);
        if (found && !seen.has(id)) {
          seen.add(id);
          next.push(found);
        }
      }
      for (const p of plans) {
        if (!seen.has(p.id)) next.push(p);
      }
      plans.splice(0, plans.length, ...next);
    });
  },

  async parseCourseCodes(rawText: string): Promise<ParsedCodesResult> {
    const codes = previewExtractCourseCodes(rawText);
    return { codes, rawCount: codes.length };
  },

  async parseCourseCodesFromFile(_filePath: string): Promise<ParsedCodesResult> {
    return { codes: [], rawCount: 0 };
  },

  async addCodesToWatchlist(watchlistId: string, codes: string[], notes?: Record<string, string>): Promise<WatchlistDetail> {
    return buildWatchlistDetail(await updatePlan(watchlistId, plan => addCodes(plan, codes, notes)));
  },

  async removeCodeFromWatchlist(watchlistId: string, code: string): Promise<WatchlistDetail> {
    return this.removeCodesFromWatchlist(watchlistId, [code]);
  },

  async removeCodesFromWatchlist(watchlistId: string, codes: string[], expectedTermId?: string | null) {
    const cached = await getAllCachedCourses();
    return buildWatchlistDetail(await updatePlan(watchlistId, plan => {
      checkTerm(plan, expectedTermId);
      removeCodes(plan, new Set(codes.map(c => c.replace(/\s/g, "").toUpperCase())));
    }), cached);
  },

  async duplicateWatchlist(sourceId: string, name: string): Promise<WatchlistSummary> {
    if (!name.trim()) throw new Error("课表方案名称不能为空");
    const summarize = await watchlistSummaryBuilder();
    const copy = newPlan(name.trim());
    return updatePlans(plans => {
      const source = plans.find(p => p.id === sourceId);
      if (!source) throw new Error("方案不存在");
      const term = source.termId || "";
      copy.termId = term;
      copy.groupName = source.groupName;
      copy.recommendedClassIds = structuredClone(source.recommendedClassIds);
      copy.blockPlaceholders = structuredClone(source.blockPlaceholders);
      copy.codes = structuredClone(source.codes);
      if (source.picks[term]) copy.picks[term] = { ...source.picks[term] };
      const rush = source.rushPlans?.[term];
      if (rush) copy.rushPlans = { [term]: { ...structuredClone(rush), watchlistId: copy.id } };
      plans.push(copy);
      return summarize(copy);
    });
  },

  async saveTrialSnapshot(watchlistId: string, overwrite = false): Promise<TrialSnapshot> {
    const saved = await updatePlan(watchlistId, (plan, catalog) => {
      if (plan.snapshot && overwrite !== true) throw new Error("已有试选快照，请明确确认覆盖后再保存。");
      const termId = plan.termId || "";
      const rush = rushFor(plan);
      const effective = reconcileAndApplyToLessons(termId, catalog?.lessons ?? []);
      const entries = plan.codes.map(({ code }) => {
        const classes = effective.filter(l => l.code === code);
        const raw = plan.picks[termId]?.[code];
        const pickedJxbId = catalog?.legacyPickIds?.[raw] ?? raw ?? null;
        const picked = classes.find(l => l.jxbId === pickedJxbId);
        return { code, courseName: picked?.name || classes[0]?.name || code, pickedJxbId,
          teacher: picked?.mainTeacher || picked?.teachers || "", scheduleText: picked?.scheduleText || "",
          backupJxbIds: (rush.classRanks[code] ?? []).filter(id => id !== pickedJxbId) };
      });
      plan.snapshot = { watchlistId, termId, savedAt: nowIso(), entries };
      delete plan.audit;
    }, true);
    return saved.snapshot!;
  },

  async getTrialSnapshot(watchlistId: string) {
    return (await loadWatchlists()).find(p => p.id === watchlistId)?.snapshot ?? null;
  },

  async deleteTrialSnapshot(watchlistId: string) {
    await updatePlan(watchlistId, plan => {
      delete plan.snapshot;
      delete plan.audit;
    });
  },

  async getLotteryAudit(watchlistId: string) {
    return (await loadWatchlists()).find(p => p.id === watchlistId)?.audit ?? null;
  },

  async saveLotteryAudit(state: LotteryAuditState) {
    const saved = await updatePlan(state.watchlistId, plan => {
      checkTerm(plan, state.termId);
      const codes = new Set([
        ...plan.codes.map(c => c.code),
        ...(plan.snapshot?.entries.map(e => e.code) ?? []),
      ]);
      for (const [code, item] of Object.entries(state.items)) {
        if (!codes.has(code) || !["unreviewed", "matched", "switched", "dropped"].includes(item.status)) {
          throw new Error("海选核对课号或状态无效。");
        }
      }
      plan.audit = { ...state, updatedAt: nowIso() };
    });
    return saved.audit!;
  },

  async getRushPlan(watchlistId: string, termId?: string | null) {
    const plan = (await loadWatchlists()).find(p => p.id === watchlistId);
    if (!plan) throw new Error("方案不存在");
    return rushFor(plan, termId ?? plan.termId ?? "");
  },

  async saveRushPlan(state: RushPlanState, pickCode?: string) {
    const saved = await updatePlan(state.watchlistId, (plan, catalog) => {
      checkTerm(plan, state.termId);
      const codes = new Set(plan.codes.map(c => c.code));
      if ([...state.courseOrder, ...state.lockedCodes, ...state.doneCodes, ...(state.excludedCodes ?? []), ...Object.keys(state.classRanks)]
          .some(code => !codes.has(code))) throw new Error("抢选清单含方案外的课号。");
      if (pickCode !== undefined) {
        const ranks = state.classRanks[pickCode];
        if (!ranks || state.lockedCodes.includes(pickCode)) throw new Error("无法变更首选班次。");
        if (ranks.length) {
          if (!catalog?.lessons.some(l => l.code === pickCode && l.jxbId === ranks[0])) {
            throw new Error("本学期的开课目录中找不到这个班次。");
          }
          (plan.picks[state.termId] ??= {})[pickCode] = ranks[0];
        } else if (plan.picks[state.termId]) delete plan.picks[state.termId][pickCode];
      }
      (plan.rushPlans ??= {})[state.termId] = { ...state, updatedAt: nowIso() };
    }, pickCode !== undefined);
    return rushFor(saved);
  },

  async applyLotteryAuditToPlan(watchlistId: string, options?: LotteryAuditOptions): Promise<LotteryAuditResult> {
    const cached = await getAllCachedCourses();
    let switchedCount = 0, addedExtraCount = 0, addedToRushCount = 0;
    const saved = await updatePlan(watchlistId, (plan, catalog) => {
      if (options?.audit) {
        const incoming = options.audit;
        if (incoming.watchlistId !== watchlistId) throw new Error("海选核对方案不匹配。");
        checkTerm(plan, incoming.termId);
        const validCodes = new Set([
          ...plan.codes.map(c => c.code),
          ...(plan.snapshot?.entries.map(e => e.code) ?? []),
        ]);
        for (const [code, item] of Object.entries(incoming.items)) {
          if (!validCodes.has(code) || !["unreviewed", "matched", "switched", "dropped"].includes(item.status)) {
            throw new Error("海选核对课号或状态无效。");
          }
        }
        plan.audit = { ...incoming, updatedAt: nowIso() };
      }
      if (!plan.audit) throw new Error("尚未保存海选核对结果。");
      const { termId, items, extraCodes } = plan.audit;
      checkTerm(plan, termId);
      const rush = rushFor(plan);
      const snapshot = plan.snapshot?.termId === termId ? plan.snapshot : undefined;
      let rushChanged = false;
      for (const [code, { status, actualJxbId }] of Object.entries(items)) {
        const original = snapshot?.entries.find(e => e.code === code);
        if (status === "switched" || status === "matched") {
          const target = status === "matched" ? original?.pickedJxbId : actualJxbId;
          if (status === "matched" && !target) continue;
          if (!target || !catalog?.lessons.some(l => l.code === code && l.jxbId === target)) {
            throw new Error("留档或换班目标与本学期的开课目录不匹配。");
          }
          addCodes(plan, [code]);
          const picks = plan.picks[termId] ??= {};
          if (status === "switched" && picks[code] !== target) switchedCount++;
          picks[code] = target;
          for (const list of [rush.doneCodes, rush.lockedCodes]) {
            if (!list.includes(code)) {
              list.push(code);
              rushChanged = true;
            }
          }
          const ranks = rush.classRanks[code] ?? original?.backupJxbIds ?? [];
          if (ranks[0] !== target || !rush.classRanks[code]) {
            rush.classRanks[code] = [target, ...ranks.filter(id => id !== target)];
            rushChanged = true;
          }
        } else if (status === "dropped") {
          if (plan.picks[termId]?.[code]) {
            delete plan.picks[termId][code];
          }
          if (options?.addDroppedToRush) {
            addCodes(plan, [code]);
            let changed = false;
            if (!rush.classRanks[code] && original?.pickedJxbId) {
              rush.classRanks[code] = [original.pickedJxbId, ...original.backupJxbIds];
              rushChanged = true;
            }
            if (!rush.courseOrder.includes(code)) {
              rush.courseOrder.push(code);
              changed = true;
            }
            if (rush.lockedCodes.includes(code)) {
              rush.lockedCodes = rush.lockedCodes.filter(c => c !== code);
              rushChanged = true;
            }
            const prevDoneLen = rush.doneCodes.length;
            rush.doneCodes = rush.doneCodes.filter(c => c !== code);
            const prevExclLen = rush.excludedCodes?.length ?? 0;
            if (rush.excludedCodes) rush.excludedCodes = rush.excludedCodes.filter(c => c !== code);
            if (rush.doneCodes.length !== prevDoneLen || (rush.excludedCodes?.length ?? 0) !== prevExclLen) changed = true;
            if (changed) addedToRushCount++;
          }
        }
      }
      if (addedToRushCount || rushChanged) (plan.rushPlans ??= {})[termId] = { ...rush, updatedAt: nowIso() };
      const before = plan.codes.length;
      addCodes(plan, extraCodes.map(code => code.replace(/\s/g, "")));
      addedExtraCount = plan.codes.length - before;
    }, true);
    return { detail: await buildWatchlistDetail(saved, cached), switchedCount, addedExtraCount, addedToRushCount };
  },

  async getWatchlistDetail(watchlistId: string): Promise<WatchlistDetail> {
    const list = await loadWatchlists();
    const found = list.find((w) => w.id === watchlistId);
    if (!found) throw new Error("这个方案已移除，请重新选择课表。");
    return buildWatchlistDetail(found);
  },

  async importFromJcourseList(
    _watchlistId: string,
    _source: "enrolled" | "followed"
  ): Promise<ImportJCourseResult> {
    throw new Error("网页版不支持导入个人账号列表，请直接粘贴课号或从本学期开课库添加。");
  },

  async syncWatchlistCodes(
    watchlistId: string,
    codes: string[] | null,
    forceRefresh: boolean,
    caller?: AbortSignal,
    background = !!caller
  ): Promise<SyncSummary> {
    requireWebJcourseKey();
    const list = await loadWatchlists();
    const found = list.find((w) => w.id === watchlistId);
    if (!found) throw new Error("方案不存在");
    const targetCodes = codes && codes.length > 0 ? codes : found.codes.map((c) => c.code);
    const readSyncedMap = (): Record<string, number> => {
      try {
        return JSON.parse(localStorage.getItem(LS_SYNCED_CODES) || "{}");
      } catch {
        return {};
      }
    };
    const markSyncedCode = (code: string, ts: number) => {
      const latest = readSyncedMap();
      latest[code] = ts;
      localStorage.setItem(LS_SYNCED_CODES, JSON.stringify(latest));
    };
    const jobId = crypto.randomUUID();
    const job = new AbortController();
    const signal = AbortSignal.any([connection.session.signal, job.signal, ...(caller ? [caller] : [])]);
    if (!background) activeSyncs.set(jobId, job);
    const dayMs = 24 * 3600 * 1000;

    let pausedByRateLimit = false;
    let processed = 0;
    let skippedCached = 0;
    let failed = 0;
    let completed = 0;
    let stopDispatch = false;
    let errorMessage: string | null = null;

    const emitProgress = (label: string) => {
      if (background) return;
      syncListeners.forEach((cb) =>
        cb({
          jobId,
          phase: "codes",
          current: Math.min(targetCodes.length, completed),
          total: targetCodes.length,
          label,
          status: "running",
          message: null,
        })
      );
    };

    const syncOneCode = async (code: string) => {
      if (signal.aborted || stopDispatch) return;
      const currentSynced = readSyncedMap();
      if (!forceRefresh && currentSynced[code] && Date.now() - currentSynced[code] < dayMs) {
        skippedCached += 1;
        completed += 1;
        emitProgress(code);
        return;
      }

      try {
        const searchWithRetry = async (page: number) => {
          try {
            return await this.searchCourses({ query: code, page, pageSize: 100 }, signal);
          } catch (error) {
            if (background || (error instanceof JsonResponseError && error.status < 500)) throw error;
            signal.throwIfAborted();
            await new Promise((r) => setTimeout(r, 350));
            return await this.searchCourses({ query: code, page, pageSize: 100 }, signal);
          }
        };
        const first = await searchWithRetry(1);
        let matchedAny = first.items.some((item) => item.code === code);
        let fetched = first.items.length;
        let total = first.total;
        for (let p = 2; fetched < total; p++) {
          signal.throwIfAborted();
          if (p > 20 || fetched === 0) throw new Error("课程分页不完整，请稍后重试。");
          const next = await searchWithRetry(p);
          if (!next.items.length || next.page !== p) throw new Error("课程分页不完整，请稍后重试。");
          fetched += next.items.length;
          total = Math.max(total, next.total);
          matchedAny ||= next.items.some(item => item.code === code);
        }
        if (!signal.aborted) {
          if (matchedAny) {
            markSyncedCode(code, Date.now());
            processed += 1;
          }
          completed += 1;
          emitProgress(code);
        }
      } catch (e) {
        if (signal.aborted) return;
        failed += 1;
        completed += 1;
        errorMessage = e instanceof Error ? e.message : String(e);
        pausedByRateLimit = pausedByRateLimit || (e instanceof JsonResponseError && e.status === 429);
        if (background || (e instanceof JsonResponseError && [401, 403, 429].includes(e.status))) {
          stopDispatch = true;
        }
        emitProgress(code);
      }
    };

    if (targetCodes.length > 0) {
      emitProgress(targetCodes[0]);
      // Probe the first code solo so invalid key or 429 stops immediately without extra requests.
      await syncOneCode(targetCodes[0]);
      if (!signal.aborted && !stopDispatch && targetCodes.length > 1) {
        let cursor = 1;
        const workerCount = Math.min(3, targetCodes.length - 1);
        await Promise.all(
          Array.from({ length: workerCount }, async () => {
            while (!signal.aborted && !stopDispatch) {
              const idx = cursor++;
              if (idx >= targetCodes.length) break;
              await syncOneCode(targetCodes[idx]);
            }
          })
        );
      }
    }
    if (failed > 0 && processed > 0 && !pausedByRateLimit) {
      errorMessage = `已更新 ${processed} 门课评分，另有 ${failed} 门因网络波动失败，可点击「同步评分」重试。`;
    }

    if (!background) syncListeners.forEach((cb) =>
      cb({
        jobId,
        phase: "codes",
        current: targetCodes.length,
        total: targetCodes.length,
        label: "同步完成",
        status: signal.aborted ? "cancelled" : "done",
        message: errorMessage,
      })
    );

    activeSyncs.delete(jobId);
    return {
      jobId,
      processed,
      total: targetCodes.length,
      skippedCached,
      failed,
      cancelled: signal.aborted,
      pausedByRateLimit,
      errorMessage,
    };
  },

  async fetchReviewsForCourses(
    courseIds: number[],
    forceRefresh: boolean,
    caller?: AbortSignal
  ): Promise<SyncSummary> {
    requireWebJcourseKey();
    const jobId = crypto.randomUUID();
    const job = new AbortController();
    const signal = AbortSignal.any([connection.session.signal, job.signal, ...(caller ? [caller] : [])]);
    activeSyncs.set(jobId, job);
    let processed = 0;
    let skippedCached = 0;
    let failed = 0;
    let pausedByRateLimit = false;
    let errorMessage: string | null = null;

    for (let i = 0; i < courseIds.length; i++) {
      if (signal.aborted) break;
      const id = courseIds[i];
      syncListeners.forEach(cb => cb({ jobId, phase: "reviews", current: i + 1, total: courseIds.length,
        label: `正在获取第 ${i + 1} 门课的评价`, status: "running", message: null }));
      try {
        const { course, sample } = await cachedSample(id);
        if (!forceRefresh && sample && reviewsFresh(course?.reviewsFetchedAt)) {
          skippedCached++;
          continue;
        }
        const detail = await this.getCourseDetail(id, forceRefresh, signal, true);
        if (detail.reviewError) throw new Error(detail.reviewError);
        processed += 1;
      } catch (e) {
        if (signal.aborted) break;
        failed += 1;
        errorMessage = e instanceof Error ? e.message : String(e);
        pausedByRateLimit = e instanceof JsonResponseError && e.status === 429;
        if (e instanceof JsonResponseError && [401, 403, 429].includes(e.status)) break;
      }
    }

    syncListeners.forEach(cb => cb({ jobId, phase: "reviews", current: processed + skippedCached + failed,
      total: courseIds.length, label: "同步结束", status: signal.aborted ? "cancelled" : failed ? "error" : "done",
      message: errorMessage }));
    activeSyncs.delete(jobId);
    return {
      jobId,
      processed,
      total: courseIds.length,
      skippedCached,
      failed,
      cancelled: signal.aborted,
      pausedByRateLimit,
      errorMessage,
    };
  },

  async cancelSync(jobId?: string): Promise<void> {
    if (jobId) activeSyncs.get(jobId)?.abort();
    else if (activeSyncs.size === 1) activeSyncs.values().next().value?.abort();
  },

  async loadCourseReviewsPage(courseId: number, page = 1, orderBy = "like_count", signal?: AbortSignal): Promise<CourseReviewsPage> {
    if (!Number.isSafeInteger(courseId) || courseId < 1 || !Number.isSafeInteger(page) || page < 1 || !/^-?[a-zA-Z][a-zA-Z0-9_]{0,63}$/.test(orderBy)) {
      throw new Error("评价页码或排序参数无效。");
    }
    const path = `/api/jcourse/course/${courseId}/reviews?order_by=${orderBy}&page=${page}&page_size=50`;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const raw = await fetchJcourseJson<any>(path, signal);
    const rows = Array.isArray(raw) ? raw : raw?.items ?? raw?.results;
    const total = Number(raw?.total ?? raw?.count ?? ((page - 1) * 50 + (rows?.length ?? 0)));
    if (!Array.isArray(rows) || rows.some(row => !Number.isSafeInteger(Number(row?.id)) ||
        Number(row.id) <= 0 || (row.course_id != null && Number(row.course_id) !== courseId)) ||
        !Number.isSafeInteger(total) || total < 0 ||
        (raw.page != null && Number(raw.page) !== page) || (!rows.length && (page - 1) * 50 < total)) {
      throw new Error("暂时无法读取完整的课程评价，请稍后再试。");
    }
    return { items: rows.map(row => normalizeReviewItem(row, courseId)), total, page, pageSize: 50 };
  },

  async getCourseDetail(courseId: number, forceRefresh = false, signal?: AbortSignal, requireReviews = false): Promise<CourseDetailPayload> {
    requireWebJcourseKey();
    signal = signal ? AbortSignal.any([connection.session.signal, signal]) : connection.session.signal;
    const stars = await loadStars();
    const cached = await cachedSample(courseId);
    let course = cached.course;
    let sample = cached.sample;
    let related: CourseItem[] = [];
    let teacherRelated: CourseItem[] = [];
    let reviewError: string | undefined;
    if (forceRefresh || !reviewsFresh(course?.detailFetchedAt) || !reviewsFresh(course?.reviewsFetchedAt) || !sample) {
      const path = `/api/jcourse/course/${courseId}`;
      // Fetch course summary, first page of reviews, and semester trend in parallel
      // to cut drawer open latency by ~2-3x while keeping request initiation order deterministic.
      const [rawRes, reviewsRes, trendRes] = await Promise.allSettled([
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        fetchJcourseJson<any>(path, signal),
        this.loadCourseReviewsPage(courseId, 1, "like_count", signal),
        fetchJcourseJson<unknown>(path + "/trend", signal),
      ]);
      signal?.throwIfAborted();

      let raw;
      if (rawRes.status === "fulfilled") {
        raw = rawRes.value;
      } else {
        const error = rawRes.reason;
        if (forceRefresh || !course || (error instanceof JsonResponseError && [401, 403, 429].includes(error.status))) {
          throw error;
        }
      }
      if (raw) {
        if (Number(raw.id) !== courseId) throw new Error("暂时无法读取这门课的详情，请稍后再试。");
        course = normalizeCourseItem(raw, course ?? null, stars);
        if (raw.rating?.count === 0 || Array.isArray(raw.rating?.distribution)) course.detailFetchedAt = nowIso();
        const summaries = (Array.isArray(raw.same_code_courses) ? raw.same_code_courses : [])
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          .filter((item: any) => Number.isSafeInteger(Number(item?.id)) && Number(item.id) > 0 && Number(item.id) !== courseId)
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          .map((item: any) => ({ ...item, code: item.code ?? course!.code }));
        if (summaries.length) related = await storeCourseSummaries(summaries, stars, signal);
        const rawTid = Number(raw.main_teacher?.id ?? 0);
        const validParentTeacher = Number.isSafeInteger(rawTid) && rawTid > 0 ? raw.main_teacher : undefined;
        const teacherSummaries = (Array.isArray(raw.same_teacher_courses) ? raw.same_teacher_courses : [])
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          .filter((item: any) => Number.isSafeInteger(Number(item?.id)) && Number(item.id) > 0 && Number(item.id) !== courseId)
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          .map((item: any) => ({
            ...item,
            main_teacher: item.main_teacher?.id > 0 ? item.main_teacher : validParentTeacher,
          }));
        if (teacherSummaries.length) teacherRelated = await storeMissingTeacherSummaries(teacherSummaries, stars, signal);
      }
      signal?.throwIfAborted();
      if (!course) throw new Error("未找到该课程数据");
      const offeredSemesters: string[] = Array.isArray(raw?.offered_courses)
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        ? raw.offered_courses.map((row: any) => typeof row === "string" ? row :
          (typeof row?.semester === "string" ? row.semester : row?.semester?.name ?? row?.semester_name))
          .filter((term: unknown) => typeof term === "string" && term.trim())
        : sample?.offeredSemesters ?? [];
      let reviews: ReviewItem[] | undefined;
      if (reviewsRes.status === "fulfilled") {
        reviews = reviewsRes.value.items;
      } else {
        const error = reviewsRes.reason;
        signal?.throwIfAborted();
        if (forceRefresh || requireReviews) throw error;
        reviewError = error instanceof Error ? error.message : "暂时无法加载课程评价，请稍后再试。";
      }
      const remoteTrend = trendRes.status === "fulfilled" ? trendRes.value : null;
      signal?.throwIfAborted();
      const parsedTrends = normalizeTrendPoints(remoteTrend);
      if (reviews) {
        const trends = parsedTrends.length ? parsedTrends : computeTrends(reviews);
        sample = { reviews, trends, offeredSemesters };
        let nextRating = course.rating;
        const distSum = nextRating.distribution.reduce((a, b) => a + b, 0);
        if (nextRating.count > 0 && distSum !== nextRating.count && reviews.length >= nextRating.count) {
          const derived: [number, number, number, number, number] = [0, 0, 0, 0, 0];
          let derivedTotal = 0;
          for (const r of reviews) {
            const star = Math.round(Number(r.rating));
            if (star >= 1 && star <= 5) {
              derived[star - 1] += 1;
              derivedTotal += 1;
            }
          }
          if (derivedTotal === nextRating.count) {
            nextRating = { ...nextRating, distribution: derived };
          }
        }
        course = { ...course, rating: nextRating, reviewsFetchedAt: nowIso(), cachedReviewCount: reviews.length };
      } else {
        const trends = parsedTrends.length ? parsedTrends : sample?.trends ?? [];
        sample = { reviews: sample?.reviews ?? [], trends, offeredSemesters };
      }
      if (reviews || parsedTrends.length) {
        const updated = course;
        await transact([STORE_COURSES, STORE_REVIEWS], "readwrite", tx => {
          const courses = tx.objectStore(STORE_COURSES);
          signal?.throwIfAborted();
          courses.put(updated, courseId);
          tx.objectStore(STORE_REVIEWS).put(sample, courseId);
          return () => {};
        });
      }
    }
    if (!course) throw new Error("未找到该课程数据");
    const reviews = sample?.reviews ?? [];
    const allCached = await getAllCachedCourses();
    const byId = new Map([...allCached, ...related]
      .filter(c => c.code === course.code && c.id !== courseId).map(c => [c.id, c]));
    const rawMainTeacherId = course.mainTeacher?.id ?? 0;
    const mainTeacherId = Number.isSafeInteger(rawMainTeacherId) && rawMainTeacherId > 0 ? rawMainTeacherId : null;
    const teacherById = new Map(
      [...allCached, ...teacherRelated]
        .filter(c => c.id !== courseId && mainTeacherId !== null && c.mainTeacher?.id === mainTeacherId)
        .map(c => [c.id, { ...c, starred: stars.has(c.id) }])
    );
    const sameTeacherCourses = [...teacherById.values()].sort(
      (a, b) => (b.rating.count - a.rating.count) || (b.rating.score - a.rating.score)
    );
    const offeredSemesters = [...new Set([...(sample?.offeredSemesters ?? []), course.lastSemester,
      ...reviews.map(r => r.semester)].filter(Boolean))].sort((a, b) => b.localeCompare(a));
    const scopeKey = buildAiScopeKey("course", [courseId]);
    const canVerifyStale = !reviewError && course.reviewsFetchedAt != null;
    const versions = canVerifyStale ? [sampleVersion(course, reviews)] : [];
    const legacyVersions = canVerifyStale ? [legacySampleVersion(course, reviews)] : [];
    const legacyKey = legacyVersions.length > 0 && globalThis.crypto?.subtle
      ? await summaryKey("course", legacyVersions, loadAiConfig())
      : null;
    const aiSummary = await findCachedSummary(scopeKey, versions, legacyKey);
    return {
      course: { ...course, starred: stars.has(courseId) }, reviews, trends: sample?.trends ?? [],
      sameCodeCourses: [...byId.values()].sort((a, b) => b.rating.score - a.rating.score),
      sameTeacherCourses,
      offeredSemesters, aiSummary, reviewError,
    };
  },

  async searchCourses(params: {
    query: string;
    department?: string | null;
    categories?: string[] | null;
    orderBy?: string | null;
    page?: number | null;
    pageSize?: number | null;
  }, signal?: AbortSignal): Promise<SearchCoursesResult> {
    signal = signal ? AbortSignal.any([connection.session.signal, signal]) : connection.session.signal;
    const qs = new URLSearchParams();
    if (params.query.trim()) qs.set("q", params.query.trim());
    if (params.department) qs.set("department", params.department);
    if (params.categories && params.categories.length > 0) {
      for (const cat of params.categories) {
        if (cat.trim()) qs.append("categories", cat.trim());
      }
    }
    if (params.orderBy) qs.set("order_by", params.orderBy);
    const pageSize = Math.min(100, Math.max(1, params.pageSize ?? 50));
    qs.set("page", String(params.page ?? 1));
    qs.set("page_size", String(pageSize));

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const raw = await fetchJcourseJson<{ items?: any[]; results?: any[]; count?: number; total?: number; page?: number }>(
      `/api/jcourse/courses?${qs.toString()}`, signal
    );
    const total = Number(raw.total ?? raw.count ?? raw.items?.length ?? raw.results?.length ?? 0);
    if (!Number.isSafeInteger(total) || total < 0 || (raw.page != null && Number(raw.page) !== (params.page ?? 1))) {
      throw new Error("课程分页信息无效，请稍后重试。");
    }
    const stars = await loadStars();
    const rows = raw.items ?? raw.results ?? [];
    const items = await storeCourseSummaries(rows, stars, signal);
    return {
      items,
      total,
      page: params.page ?? 1,
      pageSize,
    };
  },

  async searchTeachers(query: string, page = 1, signal?: AbortSignal): Promise<SearchTeachersResult> {
    const qs = new URLSearchParams({
      q: query.trim(),
      page: String(page),
      page_size: "30",
    });
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const raw = await fetchJcourseJson<{ items?: any[]; results?: any[]; count?: number }>(
      `/api/jcourse/teachers?${qs.toString()}`, signal
    );
    const rows = raw.items ?? raw.results ?? [];
    const items: TeacherInfo[] = rows.map((t) => ({
      id: Number(t.id),
      code: String(t.tid || t.code || ""),
      name: String(t.name || ""),
      department: String(t.department || ""),
      title: String(t.title || ""),
    }));
    return {
      items,
      total: Number(raw.count ?? items.length),
      page,
      pageSize: 30,
    };
  },

  async getTeacherCourses(teacherId: number, signal?: AbortSignal): Promise<TeacherCoursesPayload> {
    signal = signal ? AbortSignal.any([connection.session.signal, signal]) : connection.session.signal;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const raw = await fetchJcourseJson<any>(`/api/jcourse/teacher/${teacherId}`, signal);
    const stars = await loadStars();
    const teacher: TeacherInfo = {
      id: Number(raw.id ?? teacherId),
      code: String(raw.tid || raw.code || ""),
      name: String(raw.name || ""),
      department: String(raw.department || ""),
      title: String(raw.title || ""),
    };
    // Upstream serves teacher course list at /api/teacher/{id}/course
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    let rows: any[] = Array.isArray(raw.courses) ? raw.courses : [];
    if (rows.length === 0) {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const listRes = await fetchJcourseJson<any>(`/api/jcourse/teacher/${teacherId}/courses`, signal);
      rows = Array.isArray(listRes) ? listRes : listRes?.items ?? listRes?.results ?? [];
    }
    const courses = await storeCourseSummaries(rows, stars, signal);
    return { teacher, courses };
  },

  async generateAiChatPack(params: {
    courseIds: number[];
    title?: string | null;
    userPreference?: string | null;
    ensureReviews: boolean;
  }, signal?: AbortSignal, versions: string[] = []): Promise<AiChatPackResult> {
    requireWebJcourseKey();
    signal = signal ? AbortSignal.any([signal, connection.session.signal]) : connection.session.signal;
    let courseCount = 0;
    const lines: string[] = [];
    const missing: number[] = [];
    let totalReviews = 0;

    lines.push(`# ${params.title || "SJTU 选课对比分析"}`);
    if (params.userPreference) {
      lines.push(`\n我的选课偏好：${params.userPreference}\n`);
    }
    lines.push(
      "请根据以下来自上海交大选课社区（course.sjtu.plus）的真实评价，帮我对比各位老师/课程的给分、任务量、考勤点名、考核方式与潜在避坑点，最后给出明确的推荐排序（注：过往评价仅供参考）。\n"
    );

    for (const id of new Set(params.courseIds)) {
      signal.throwIfAborted();
      const cached = await cachedSample(id);
      signal.throwIfAborted();
      let course = cached.course;
      let reviews = cached.sample?.reviews ?? [];
      if (params.ensureReviews && (!course || !cached.sample || !reviewsFresh(course.reviewsFetchedAt))) {
        const detail = await this.getCourseDetail(id, false, signal).catch(() => null);
        signal.throwIfAborted();
        if (detail) {
          course = detail.course;
          reviews = detail.reviews;
        }
      }
      if (!course) {
        missing.push(id);
        versions.push(JSON.stringify([id, null]));
        continue;
      }
      courseCount++;
      const picked = aiSample(reviews);
      versions.push(sampleVersion(course, reviews));
      const c = course;
      lines.push(
        `## ${c.code} ${c.name} · ${c.mainTeacher?.name || "未知教师"}（评分 ${(
          c.rating.score || c.rating.avg
        ).toFixed(1)}，${c.rating.count} 条点评）`
      );
      if (picked.length === 0) {
        missing.push(id);
        lines.push("- 暂无详细点评内容\n");
      } else {
        totalReviews += picked.length;
        for (const r of picked) {
          lines.push(
            `- [${r.semester || "未知学期"} · ${r.rating}星${r.score ? ` · 成绩:${r.score}` : ""}] ${r.content
              .replace(/\s+/g, " ")
              .trim()}`
          );
        }
        lines.push("");
      }
    }

    const markdown = lines.join("\n");
    return {
      markdown,
      charCount: markdown.length,
      estimatedTokens: Math.ceil(markdown.length * 0.65),
      courseCount,
      reviewCount: totalReviews,
      missingReviewCourseIds: missing,
    };
  },

  async getCachedAiSummary(
    scope: "course" | "compare",
    courseIds: number[]
  ): Promise<AiSummaryRecord | null> {
    const ids = [...new Set(courseIds.filter((id) => Number.isSafeInteger(id) && id > 0))];
    if (ids.length === 0) return null;
    if (scope === "compare") ids.sort((a, b) => a - b);
    const scopeKey = buildAiScopeKey(scope, ids);
    const versions: string[] = [];
    const legacyVersions: string[] = [];
    let allHaveCachedReviews = true;
    for (const id of ids) {
      const { course, sample } = await cachedSample(id);
      if (course && sample && course.reviewsFetchedAt != null) {
        versions.push(sampleVersion(course, sample.reviews));
        legacyVersions.push(legacySampleVersion(course, sample.reviews));
      } else {
        allHaveCachedReviews = false;
      }
    }
    const effectiveVersions = allHaveCachedReviews ? versions : [];
    const effectiveLegacyVersions = allHaveCachedReviews ? legacyVersions : [];
    const legacyKey =
      effectiveLegacyVersions.length > 0 && globalThis.crypto?.subtle
        ? await summaryKey(scope, effectiveLegacyVersions, loadAiConfig())
        : null;
    return findCachedSummary(scopeKey, effectiveVersions, legacyKey);
  },

  async summarizeCourseAi(
    requestId: string,
    courseId: number,
    forceRefresh = false, signal?: AbortSignal
  ): Promise<AiSummaryRecord> {
    const token = captureAiCacheToken();
    const prepSignal = signal ? AbortSignal.any([token.signal, signal]) : token.signal;
    const versions: string[] = [];
    const pack = await this.generateAiChatPack({
      courseIds: [courseId],
      title: "单门课程深度总结",
      userPreference: "请简明分点总结给分、作业量、点名考勤、考核方式与避坑建议",
      ensureReviews: true,
    }, prepSignal, versions);
    return summarizePack("course", buildAiScopeKey("course", [courseId]), versions, pack, requestId, forceRefresh, signal, token);
  },

  async compareCoursesAi(
    requestId: string,
    courseIds: number[],
    forceRefresh = false, signal?: AbortSignal
  ): Promise<AiSummaryRecord> {
    const token = captureAiCacheToken();
    const prepSignal = signal ? AbortSignal.any([token.signal, signal]) : token.signal;
    const sorted = [...new Set(courseIds)].sort((a, b) => a - b);
    const versions: string[] = [];
    const pack = await this.generateAiChatPack({
      courseIds: sorted,
      title: "多课程/同课老师横向对比",
      userPreference: "请制作对比表格并给出明确推荐顺序",
      ensureReviews: true,
    }, prepSignal, versions);
    return summarizePack("compare", buildAiScopeKey("compare", sorted), versions, pack, requestId, forceRefresh, signal, token);
  },

  async exportExcel(params: {
    filePath: string;
    watchlistId?: string | null;
    courseIds?: number[] | null;
  }): Promise<ExportResult> {
    const { planWorkbook, planRows, selectedRows } = await import("./planWorkbook.ts");
    const ids = new Set(params.courseIds);
    const rows = ids.size ? selectedRows((await getAllCachedCourses()).filter(c => ids.has(c.id)))
      : params.watchlistId ? planRows(await this.getWatchlistSchedule(params.watchlistId)) : [];
    if (!rows.length) throw new Error("请先在方案中添加课程。");
    const filename = params.filePath.endsWith(".xlsx") ? params.filePath : params.filePath + ".xlsx";
    downloadBlob(filename, planWorkbook(rows));
    return { filePath: filename, rowCount: rows.length, format: "xlsx" };
  },

  async exportCsv(params: {
    filePath: string;
    watchlistId?: string | null;
    courseIds?: number[] | null;
  }): Promise<ExportResult> {
    requireWebJcourseKey();
    let courses: CourseItem[] = [];
    if (params.courseIds && params.courseIds.length > 0) {
      const all = await getAllCachedCourses();
      const set = new Set(params.courseIds);
      courses = all.filter((c) => set.has(c.id));
    } else if (params.watchlistId) {
      const detail = await this.getWatchlistDetail(params.watchlistId);
      courses = detail.groups.flatMap((g) => g.courses);
    }
    requireWebJcourseKey();
    const header = "课号,课程名,授课教师,学分,开课院系,评分,点评数,最近开课";
    const rows = courses.map((c) =>
      [
        csvText(c.code),
        csvText(c.name),
        csvText(c.mainTeacher?.name || ""),
        c.credit,
        csvText(c.department),
        (c.rating.score || c.rating.avg).toFixed(1),
        c.rating.count,
        csvText(c.lastSemester),
      ]
        .map((v) => `"${String(v).replace(/"/g, '""')}"`)
        .join(",")
    );
    const csv = `\uFEFF${[header, ...rows].join("\r\n")}\r\n`;
    const baseName = params.filePath.replace(/\.csv$/i, "");
    const filename = `${sanitizeFilenameBase(baseName, "课程评分导出", 80)}.csv`;
    downloadBlob(filename, new Blob([csv], { type: "text/csv;charset=utf-8" }));
    return { filePath: filename, rowCount: courses.length, format: "csv" };
  },

  async exportMarkdownFile(filePath: string, content: string): Promise<ExportResult> {
    const baseName = filePath.replace(/\.md$/i, "");
    const filename = `${sanitizeFilenameBase(baseName, "AI选课分析包", 80)}.md`;
    downloadBlob(filename, new Blob([content], { type: "text/markdown;charset=utf-8" }));
    return { filePath: filename, rowCount: 1, format: "md" };
  },

  // ---------- Course+ Catalog ----------

  async listCatalogSemesters(forceRefresh = false, signal?: AbortSignal): Promise<CatalogSemester[]> {
    const local = await idbGetAll<StoredCatalog>(STORE_CATALOG);
    const byTerm = new Map(local.map(term => [term.termId, term]));
    const fetched = await catalogIndex(forceRefresh, signal).catch(error => {
      signal?.throwIfAborted();
      if (!local.length || forceRefresh) throw error;
      return { url: "", rows: [] as IndexTerm[], checkedAt: 0, offline: true };
    });
    const rows = fetched.rows;
    const index = new Map(rows.map(r => [`${r.year}_${r.semester}`, r]));
    for (const term of local) {
      const [year, semester] = term.termId.split("_");
      if (!index.has(term.termId)) index.set(term.termId, { year, semester });
    }
    return Array.from(index, ([termId, r]) => {
      const term = byTerm.get(termId);
      return {
        termId, year: r.year, semester: String(r.semester), updatedAt: r.updated_at ?? "",
        firstDay: r.first_day ?? "", installedUpdatedAt: term?.installedUpdatedAt ?? "",
        fetchedAt: term?.fetchedAt ?? term?.updatedAt ?? null,
        lessonCount: term?.lessons.length ?? 0,
        cached: currentCatalog(term),
        ...(fetched.offline ? { offline: true } : {}),
      };
    }).sort((a, b) => b.termId.localeCompare(a.termId));
  },

  async syncCatalogSemester(termId: string, forceRefresh = false, signal?: AbortSignal): Promise<CatalogSyncResult> {
    const term = await syncCatalog(termId, forceRefresh, signal);
    return {
      termId, lessonCount: term.lessons.length,
      courseCodeCount: new Set(term.lessons.map(l => l.code)).size,
      groupCount: new Set(term.lessons.flatMap(l => catalogGroupNames(l.jxbzc))).size,
      updatedAt: term.installedUpdatedAt ?? "", fetchedAt: term.fetchedAt ?? null,
    };
  },

  async listCatalogGroups(termId: string, query?: string | null): Promise<CatalogGroupOption[]> {
    const indexed = await getIndexedCatalog(termId);
    if (!indexed) return [];
    const q = (query || "").trim().toLowerCase();
    if (!q) return indexed.groups.slice(0, 60);
    const exact: CatalogGroupOption[] = [];
    const fuzzy: CatalogGroupOption[] = [];
    for (let i = 0; i < indexed.groups.length; i++) {
      const g = indexed.groups[i];
      if (g.name.toLowerCase().includes(q)) {
        exact.push(g);
      } else if (matchesCatalogGroupQuery(g.name, q)) {
        fuzzy.push(g);
      }
      if (exact.length >= 60) break;
    }
    return [...exact, ...fuzzy].slice(0, 60);
  },

  async queryCatalogLessons(input: CatalogQueryInput): Promise<CatalogQueryResult> {
    const indexed = await getIndexedCatalog(input.termId);
    if (!indexed) return { items: [], total: 0 };
    const q = (input.query || "").trim().toLowerCase();
    const nat = (input.nature || "").trim();
    const grp = (input.groupName || "").trim();
    const code = (input.code || "").trim().toUpperCase();

    const offset = input.offset ?? 0;
    const limit = input.limit ?? 40;

    // O(1) indexed narrow candidate pool when filtering by exact code or group
    if (code || grp) {
      const pool = code
        ? (indexed.byCode.get(code) ?? [])
        : (indexed.byGroup.get(grp) ?? []);
      const filtered: CatalogLesson[] = [];
      for (let i = 0; i < pool.length; i++) {
        const l = pool[i];
        if (code && l.code !== code) continue;
        if (nat && !l.courseNature.includes(nat)) continue;
        if (grp && !catalogGroupNames(l.jxbzc).includes(grp)) continue;
        if (input.onlyRequired && !l.courseNature.includes("必修")) continue;
        if (q) {
          const hay = `${l.code} ${l.name} ${l.mainTeacher} ${l.teachers} ${l.department} ${l.courseNature} ${l.note}`.toLowerCase();
          if (!hay.includes(q)) continue;
        }
        filtered.push(l);
      }
      return { items: filtered.slice(offset, offset + limit), total: filtered.length };
    }

    const lessons = indexed.catalog.lessons;
    const hays = indexed.searchHaystacks;
    const filtered: CatalogLesson[] = [];
    for (let i = 0; i < lessons.length; i++) {
      const l = lessons[i];
      if (nat && !l.courseNature.includes(nat)) continue;
      if (input.onlyRequired && !l.courseNature.includes("必修")) continue;
      if (q && !hays[i].includes(q)) continue;
      filtered.push(l);
    }

    return {
      items: filtered.slice(offset, offset + limit),
      total: filtered.length,
    };
  },

  async importCatalogGroupToWatchlist(params: {
    watchlistId: string;
    termId: string;
    groupName: string;
    includeLimitedElective: boolean;
    replaceExisting?: boolean;
  }): Promise<WatchlistDetail> {
    const previous = params.replaceExisting
      ? (await loadWatchlists()).find(plan => plan.id === params.watchlistId) : undefined;
    const indexed = await getIndexedCatalog(params.termId);
    const data = indexed?.catalog ?? null;
    const codes = new Set<string>();
    for (const l of indexed?.byGroup.get(params.groupName) ?? []) {
      const nature = (l.courseNature ?? "").trim();
      if (
        nature === "" ||
        nature.includes("必修") ||
        (params.includeLimitedElective && nature.includes("限选"))
      ) {
        codes.add(l.code);
      }
    }
    if (codes.size === 0) throw new Error("未找到该专业可载入的课程，请检查学期、专业与选课范围。");

    const found = await updatePlan(params.watchlistId, plan => {
      if (params.replaceExisting) {
        if (!previous || plan.revision !== previous.revision) {
          throw new Error("这个方案刚刚有了新改动，请确认后再替换专业。");
        }
        removeCodes(plan, new Set(plan.codes.map(c => c.code).filter(code => !codes.has(code))));
        const keptCodes = new Set(plan.codes.map(c => c.code));
        const validPicks = Object.entries(plan.picks[params.termId] ?? {}).filter(([code, id]) =>
          keptCodes.has(code) && indexed!.jxbToCode.get(data!.legacyPickIds?.[id] ?? id) === code);
        plan.picks = validPicks.length ? { [params.termId]: Object.fromEntries(validPicks) } : {};
      } else if (plan.termId && plan.termId !== params.termId) {
        throw new Error("只能追加同一学期的课程。请切换学期，或为新学期另建一个方案。");
      }
      addCodes(plan, [...codes]);
      plan.termId = params.termId;
      plan.groupName = params.groupName;
    });
    return buildWatchlistDetail(found);
  },

  async setWatchlistTerm(
    watchlistId: string,
    termId: string | null,
    groupName: string | null
  ): Promise<WatchlistSummary> {
    await updatePlan(watchlistId, plan => {
      if (termId !== null) plan.termId = termId;
      if (groupName !== null) plan.groupName = groupName;
    });
    const summaries = await this.listWatchlists();
    return summaries.find((w) => w.id === watchlistId)!;
  },

  async applyJwImport({ watchlistId, preview, mode }: ApplyJwImportInput): Promise<ApplyJwImportResult> {
    if (!preview.termId?.trim()) throw new Error("未识别学期，请重新选择学期后导入。");
    const { termId, matchedCourses, selectedFromJw, blocks } = preview;
    return updatePlans(plans => {
      const plan = mode === "new_plan" ? newPlan(jwPlanName(preview, plans)) : plans.find(p => p.id === watchlistId);
      if (!plan) throw new Error("方案不存在");
      if (plan.termId) checkTerm(plan, termId);
      if (mode === "new_plan") plans.push(plan);
      plan.termId ||= termId;
      const before = plan.codes.length;
      addCodes(plan, matchedCourses.map(c => c.code));
      const scope = (plan.recommendedClassIds ??= {})[termId] ??= {};
      for (const c of matchedCourses) {
        if (c.recommendedJxbIds.length) scope[c.code] = c.recommendedJxbIds;
      }
      const byTerm = plan.blockPlaceholders ??= {};
      byTerm[termId] = mergeJwBlocks(byTerm[termId], blocks);
      const picks = plan.picks[termId] ??= {};
      for (const pick of selectedFromJw) picks[pick.code] ||= pick.jxbId;
      plan.updatedAt = nowIso();
      plan.revision++;
      return { watchlistId: plan.id, addedCodes: plan.codes.slice(before).map(c => c.code) };
    });
  },

  async restoreWatchlistCourses(watchlistId: string, termId: string, items: RemovedCourseSnapshot[]): Promise<WatchlistDetail> {
    const cached = await getAllCachedCourses();
    return buildWatchlistDetail(await updatePlan(watchlistId, plan => {
      const notes = Object.fromEntries(items.map(c => [c.code.trim().toUpperCase(), c.note ?? ""]));
      addCodes(plan, Object.keys(notes), notes);
      for (const item of items) {
        const code = item.code.trim().toUpperCase();
        if (!code) continue;
        if (item.recommendedJxbIds?.length) {
          const ids = (plan.recommendedClassIds ??= {})[termId] ??= {};
          ids[code] = item.recommendedJxbIds;
        }
        if (item.pickedJxbId) (plan.picks[termId] ??= {})[code] ||= item.pickedJxbId;
      }
    }), cached);
  },

  async restoreJwBlock(watchlistId: string, termId: string, block: BlockPlaceholder): Promise<void> {
    await updatePlan(watchlistId, plan => {
      const byTerm = plan.blockPlaceholders ??= {};
      byTerm[termId] = mergeJwBlocks(byTerm[termId], [block]);
    });
  },

  async removeJwBlock(watchlistId: string, termId: string, id: string) {
    await updatePlan(watchlistId, plan => {
      if (plan.blockPlaceholders?.[termId]) plan.blockPlaceholders[termId] = plan.blockPlaceholders[termId].filter(b => b.id !== id);
    });
  },

  async getWatchlistSchedule(
    watchlistId: string,
    termId?: string | null
  ): Promise<WatchlistSchedulePayload> {
    const list = await loadWatchlists();
    const found = list.find((w) => w.id === watchlistId);
    if (!found) throw new Error("这个方案已移除，请重新选择课表。");
    const targetTerm = termId || found.termId || "";
    const indexed = targetTerm ? await getIndexedCatalog(targetTerm) : null;
    const catalogData = indexed?.catalog ?? null;
    const allCourses = await getAllCachedCourses();
    const planPicks = found.picks[targetTerm] ?? {};

    const lessonsByCode = indexed?.byCode ?? new Map<string, CatalogLesson[]>();

    const coursesByCode = new Map<string, CourseItem[]>();
    for (const c of allCourses) {
      const arr = coursesByCode.get(c.code) ?? [];
      arr.push(c);
      coursesByCode.set(c.code, arr);
    }

    // Compare every offered class with the other classes already picked in this plan.
    // Precompute a 98-slot bitmask board so non-conflicting classes skip per-slot scanning in O(1).
    const pickedLessons = new Map<string, CatalogLesson>();
    for (const item of found.codes) {
      const savedId = planPicks[item.code];
      const pickedJxb = catalogData?.legacyPickIds?.[savedId] ?? savedId;
      if (!pickedJxb) continue;
      const lesson = (lessonsByCode.get(item.code) ?? []).find((l) => l.jxbId === pickedJxb);
      if (lesson) pickedLessons.set(item.code, lesson);
    }
    const pickedList = [...pickedLessons.values()];
    const globalPickedBoard = pickedList.length
      ? buildOccupancyBoard(pickedList.flatMap((l) => l.timeSlots))
      : null;

    const entries: ScheduleCourseEntry[] = found.codes.map((item) => {
      const lessons = lessonsByCode.get(item.code) ?? [];
      const cachedCourses = coursesByCode.get(item.code) ?? [];
      const pickedJxbId = pickedLessons.get(item.code)?.jxbId ?? null;
      const otherBoard = !globalPickedBoard
        ? null
        : pickedLessons.has(item.code)
          ? buildOccupancyBoard(
              pickedList.filter((l) => l.code !== item.code).flatMap((l) => l.timeSlots)
            )
          : globalPickedBoard;
      const offeredClasses: OfferedClassView[] = lessons.map((lesson) => {
        const matchedCourse = matchLessonTeacher(lesson, cachedCourses);

        const conflictsWith: string[] = [];
        if (otherBoard && lessonConflictsWithBoard(lesson, otherBoard)) {
          for (const other of pickedList) {
            if (other.code !== item.code && lessonConflictsWithSlots(lesson, other.timeSlots)) {
              conflictsWith.push(`${other.code} ${other.name}`);
            }
          }
        }

        return {
          lesson,
          matchedCourse,
          picked: pickedJxbId === lesson.jxbId,
          conflictsWith,
        };
      });

      const scoredOffered = offeredClasses
        .map((c) => c.matchedCourse)
        .filter((c): c is CourseItem => !!c && c.rating.count > 0 && c.rating.score > 0);
      const bestOfferedScore =
        scoredOffered.length > 0
          ? Math.max(...scoredOffered.map((c) => c.rating.score))
          : null;
      const totalReviews = cachedCourses.reduce((s, c) => s + c.rating.count, 0);

      const repLesson = lessons[0];
      const repCourse = cachedCourses[0];

      return {
        code: item.code,
        courseName: repLesson?.name || repCourse?.name || item.code,
        credit: repLesson?.credit || repCourse?.credit || 0,
        department: repLesson?.department || repCourse?.department || "",
        courseNature: repLesson?.courseNature || "",
        recommendedJxbIds: found.recommendedClassIds?.[targetTerm]?.[item.code],
        pickedJxbId,
        offeredClasses,
        allCachedCourses: cachedCourses,
        bestOfferedScore,
        totalReviews,
      };
    });

    return {
      watchlistId: found.id,
      termId: targetTerm,
      termUpdatedAt: catalogData?.installedUpdatedAt ?? "",
      groupName: found.groupName,
      blockPlaceholders: found.blockPlaceholders?.[targetTerm],
      catalogSynced: !!catalogData,
      entries,
    };
  },

  async readSyncPlans(): Promise<RawSyncPlan[]> {
    return (await loadWatchlists()).map(plan => ({
      id: plan.syncId, name: plan.name, termId: plan.termId || "", groupName: plan.groupName,
      codes: plan.codes.map(c => c.code), picks: plan.picks,
      rushPlan: plan.rushPlans?.[plan.termId || ""],
      recommendedJxbIds: plan.recommendedClassIds?.[plan.termId || ""],
      blockPlaceholders: plan.blockPlaceholders?.[plan.termId || ""],
    }));
  },

  async readStarIds(): Promise<number[]> {
    return [...await loadStars()];
  },

  async addStar(courseId: number): Promise<boolean> {
    return updatePersonal("stars", (stars: Set<number>) => {
      if (stars.has(courseId)) return false;
      stars.add(courseId);
      return true;
    });
  },

  async mergeSyncPlan(input: SyncPlanInput): Promise<SyncPlanTarget> {
    return updatePlans(plans => {
      const matches = plans.filter(plan => input.id ? plan.syncId === input.id : plan.name === input.name);
      let target = matches.find(plan => (plan.termId || "") === input.termId);
      if (!target && input.id) target = matches.find(plan => !plan.termId || !input.termId);
      if (!target) {
        target = newPlan(input.name);
        target.syncId = input.id ?? target.id;
        plans.push(target);
      }
      target.termId ||= input.termId;
      target.groupName = input.groupName || target.groupName;
      addCodes(target, input.codes);
      const term = target.termId;
      if (input.rushPlan && !target.rushPlans?.[term]) {
        (target.rushPlans ??= {})[term] = {
          ...input.rushPlan, watchlistId: target.id, termId: term, updatedAt: nowIso(),
        };
      }
      if (input.recommendedJxbIds) {
        const ids = (target.recommendedClassIds ??= {})[term] ??= {};
        for (const [code, values] of Object.entries(input.recommendedJxbIds)) ids[code] ??= values;
      }
      if (input.blockPlaceholders) {
        const blocks = target.blockPlaceholders ??= {};
        blocks[term] = mergeJwBlocks(input.blockPlaceholders, blocks[term] ?? []);
      }
      target.revision++;
      target.updatedAt = nowIso();
      return { id: target.id, termId: target.termId || "" };
    });
  },

  async toggleStarCourse(courseId: number): Promise<boolean> {
    return updatePersonal("stars", (stars: Set<number>) => {
      if (stars.delete(courseId)) return false;
      stars.add(courseId);
      return true;
    });
  },

  async applySchedulePicks(watchlistId: string, termId: string, picks: Record<string, string>,
    expected: Record<string, string | null>, allowUnknown: boolean): Promise<void> {
    await updatePlan(watchlistId, (plan, catalog) => {
      if (!catalog || plan.termId !== termId) throw new Error("方案或学期已变更，请重新排课。");
      const current = plan.picks[termId] ?? {};
      const effective = reconcileAndApplyToLessons(termId, catalog.lessons);
      const lessons = new Map(effective.map(l => [l.jxbId, l]));
      const targets = Object.entries(picks);
      if (!targets.length || targets.some(([code, id]) => !id || !Object.prototype.hasOwnProperty.call(expected, code))
          || plan.codes.length !== Object.keys(expected).length) throw new Error("候选课程已变更，请重新排课。");
      const occupied: TimeSlot[] = [];
      const fixedOccupied: TimeSlot[] = [];
      const groupName = plan.groupName?.trim() || "";
      const lessonsByCode = new Map<string, CatalogLesson[]>();
      for (const l of effective) {
        const list = lessonsByCode.get(l.code) ?? [];
        list.push(l);
        lessonsByCode.set(l.code, list);
      }
      for (const { code } of plan.codes) {
        const savedId = current[code];
        const old = lessons.get(catalog.legacyPickIds?.[savedId] ?? savedId);
        const previous = old?.code === code ? old.jxbId : null;
        if (expected[code] !== previous) throw new Error("已选班次有变化，请重新排课。");
        const target = picks[code] ?? previous;
        if (!target) {
          // Non-participating unpicked course: if it has a single fixed time pattern (scoped to own major),
          // reserve its slots so newly applied picks cannot collide with fixed courses on the grid.
          const withSlots = (lessonsByCode.get(code) ?? []).filter((l) => l.timeSlots.length > 0);
          if (withSlots.length > 0) {
            const pool = scopedClasses(withSlots, plan.recommendedClassIds?.[termId]?.[code], groupName, l => l);
            const patterns = new Set(pool.map(l => slotsSignature(l.timeSlots)));
            if (patterns.size === 1) fixedOccupied.push(...pool[0].timeSlots);
          }
          continue;
        }
        const lesson = lessons.get(target);
        if (!lesson || lesson.code !== code) throw new Error("有班次已停开或换班，请重新排课。");
        if (!allowUnknown && !lesson.timeSlots.length) throw new Error("有班次的上课时间待定，请重新排课。");
        if (lessonConflictsWithSlots(lesson, occupied)) throw new Error("有班次的上课时间重叠，请重新排课。");
        occupied.push(...lesson.timeSlots);
      }
      if (fixedOccupied.length > 0) {
        for (const [code, targetId] of targets) {
          const lesson = lessons.get(targetId);
          if (lesson && lesson.code === code && lessonConflictsWithSlots(lesson, fixedOccupied)) {
            throw new Error("有班次与课表固定课程时间重叠，请重新排课。");
          }
        }
      }
      plan.picks[termId] = { ...current, ...picks };
    }, termId);
  },

  async setWatchlistPick(
    watchlistId: string,
    code: string,
    termId: string,
    jxbId: string | null,
    expectedPick?: string | null
  ): Promise<void> {
    await updatePlan(watchlistId, (plan, catalog) => {
      const resolved = jxbId == null ? null : (catalog?.legacyPickIds?.[jxbId] ?? jxbId);
      if (expectedPick !== undefined && (plan.picks[termId]?.[code] ?? null) !== expectedPick) {
        throw new Error("本地选班已更新，已保留本地选择。");
      }
      if ((plan.termId && plan.termId !== termId) || !plan.codes.some(c => c.code === code)) {
        throw new Error("方案的学期或课号已变更，请重新选择班次。");
      }
      if (resolved !== null) {
        if (!resolved || !catalog?.lessons.some(l => l.code === code && l.jxbId === resolved)) {
          throw new Error("本学期的开课目录中找不到这个班次。");
        }
        (plan.picks[termId] ??= {})[code] = resolved;
      } else if (plan.picks[termId]) {
        delete plan.picks[termId][code];
      }
    }, termId);
  },

  async openJwImportWindow(_url?: string | null): Promise<void> {
    throw new Error("教务一键导入窗口仅桌面端支持，网页版请直接粘贴课号或从本学期开课库添加。");
  },

  async readJwImportWindow(): Promise<void> {
    // desktop only
  },

  async closeJwImportWindow(): Promise<void> {
    // desktop only
  },

  async loadStarredSummary(id: number, caller: AbortSignal): Promise<CourseItem> {
    const signal = AbortSignal.any([caller, connection.session.signal]);
    const raw = await fetchJcourseJson<CourseItem>(`/api/jcourse/course/${id}`, signal);
    if (raw?.id !== id || !raw.code) throw new Error("暂时无法读取这门星标课程。");
    const [course] = await storeCourseSummaries([raw], await loadStars(), signal);
    return course;
  },

  async listStarredCourses(): Promise<CourseItem[]> {
    const stars = await loadStars();
    if (!stars.size) return [];
    const ids = [...stars];
    const courses = hasWebJcourseKey() ? await transact(STORE_COURSES, "readonly", tx => {
      const store = tx.objectStore(STORE_COURSES);
      const reads = ids.map(id => store.get(id));
      return () => reads.map(read => read.result as CourseItem | undefined);
    }) : [];
    return ids.map((id, index) => {
      const course = courses[index];
      return course ? { ...course, mainTeacher: course.mainTeacher && { ...course.mainTeacher, name: repairTeacherName(course.mainTeacher.name) }, starred: true } : {
        ...normalizeCourseItem({ id }, null, stars), summaryFetchedAt: null,
      };
    });
  },

  async checkForUpdates(): Promise<UpdateCheckResult> {
    return {
      currentVersion: "0.4.0",
      latestVersion: "0.4.0",
      hasUpdate: false,
      releaseUrl: "https://github.com/onlielll/yuanke/releases",
      releaseNotes: "",
      publishedAt: null,
      message: "网页版始终保持最新",
    };
  },
};

export function onWebSyncProgress(cb: (ev: SyncProgressEvent) => void): () => void {
  syncListeners.add(cb);
  return () => syncListeners.delete(cb);
}
