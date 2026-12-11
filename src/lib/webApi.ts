import { downloadBlob } from "@/lib/browserDownload";
import { sanitizeFilenameBase } from "@/lib/filename";
import type {
  AiChatPackResult,
  AiChunkEvent,
  AiConfigView,
  AiProviderId,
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
  SaveAiConfigInput,
  ScheduleCourseEntry,
  SearchCoursesResult,
  SearchTeachersResult,
  SyncProgressEvent,
  SyncSummary,
  TeacherCoursesPayload,
  TeacherInfo,
  TestAiConnectionInput,
  TestAiConnectionResult,
  TimeSlot,
  TrendPoint,
  UpdateCheckResult,
  VerifyKeyResult,
  WatchlistCodeGroup,
  WatchlistDetail,
  WatchlistSchedulePayload,
  WatchlistSummary,
} from "@/types/ipc";
import { parseCatalogRows, repairTeacherName } from "@/lib/catalogParser";
import { previewExtractCourseCodes } from "@/lib/courseParser";
import { lessonConflictsWithSlots, matchLessonTeacher } from "@/lib/scheduleEngine";

const LS_PREFIX = "yuanke_web_v1:";
const LS_WATCHLISTS = `${LS_PREFIX}watchlists`;
const LS_STARS = `${LS_PREFIX}stars`;
const LS_PICKS = `${LS_PREFIX}picks`; // Record<watchlistId, Record<termId, Record<code, jxbId>>>
const LS_AI_CFG = `${LS_PREFIX}ai_cfg`;
const LS_WORKER_BASE = `${LS_PREFIX}worker_base`;
const LEGACY_WORKER_BASE = ["https://yuanke-api.leolinjenny", "workers", "dev"].join(".");
const LS_REVIEW_BASE = `${LS_PREFIX}review_base`;
const LS_JCOURSE_KEY = `${LS_PREFIX}jcourse_key`;
const LS_SYNCED_CODES = `${LS_PREFIX}synced_codes`; // Record<code, timestampMs>

interface StoredJcourseKey {
  key: string;
  origin: string;
  userId: number | null;
  username: string | null;
  role: string | null;
  fingerprint: string;
}

const MISSING_JCOURSE_KEY_MSG = "请先在偏好设置中填写你的选课社区 API Key。";

function serviceUrl(path: string) {
  try {
    const url = new URL(path, globalThis.location?.href ?? "https://same-origin.local");
    if (!["http:", "https:"].includes(url.protocol) || url.username || url.password || url.hash) throw new Error();
    return url;
  } catch {
    throw new Error("服务地址无效，请填写完整的网址。");
  }
}

export function validateServiceBase(base: string) {
  if (!base.trim()) return;
  const url = serviceUrl(base.trim());
  if (url.search || !/^(https?:\/\/|\/(?!\/))/i.test(base.trim())) {
    throw new Error("请填写服务网址，例如 https://example.com，也可以留空使用默认地址。");
  }
}

function communityOrigin() {
  try { return serviceUrl(reviewApiUrl("/api/jcourse/me")).origin; }
  catch { return ""; } // Older installations can contain an invalid, editable address.
}

let communitySession = new AbortController();
let validationAttempt = 0;
const connectionListeners = new Set<() => void>();

function connectionChanged() {
  validationAttempt++;
  communitySession.abort();
  communitySession = new AbortController();
  for (const notify of connectionListeners) notify();
}

export function onWebConnectionChange(notify: () => void) {
  connectionListeners.add(notify);
  const onStorage = (event: StorageEvent) => {
    if (event.storageArea === localStorage && (event.key === null ||
        [LS_JCOURSE_KEY, LS_WORKER_BASE, LS_REVIEW_BASE].includes(event.key))) connectionChanged();
  };
  window.addEventListener("storage", onStorage);
  return () => {
    connectionListeners.delete(notify);
    window.removeEventListener("storage", onStorage);
  };
}

function keyFingerprint(rawKey: string): string {
  const trimmed = rawKey.trim();
  if (trimmed.length <= 8) return `${trimmed.slice(0, 2)}••••`;
  return `${trimmed.slice(0, 4)}••••${trimmed.slice(-4)}`;
}

function loadStoredJcourseKey(origin = communityOrigin()): StoredJcourseKey | null {
  try {
    const raw = localStorage.getItem(LS_JCOURSE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<StoredJcourseKey>;
    if (typeof parsed?.key !== "string" || !parsed.key.trim() || typeof parsed.origin !== "string") {
      return null;
    }
    if (!origin || parsed.origin !== origin) return null;
    return {
      key: parsed.key.trim(),
      origin: parsed.origin,
      userId: typeof parsed.userId === "number" ? parsed.userId : null,
      username: typeof parsed.username === "string" ? parsed.username : null,
      role: typeof parsed.role === "string" ? parsed.role : null,
      fingerprint: typeof parsed.fingerprint === "string" ? parsed.fingerprint : keyFingerprint(parsed.key),
    };
  } catch {
    return null;
  }
}

export function hasWebJcourseKey(): boolean {
  return loadStoredJcourseKey() !== null;
}

function requireWebJcourseKey(): string {
  const stored = loadStoredJcourseKey();
  if (!stored) throw new Error(MISSING_JCOURSE_KEY_MSG);
  return stored.key;
}

const IDB_NAME = "yuanke_web_cache_v1";
const IDB_VERSION = 2;
const STORE_PERSONAL = "personal";
const STORE_CATALOG = "catalog_terms";
const STORE_COURSES = "courses";
const STORE_REVIEWS = "reviews";
const STORE_AI = "ai_summaries";

interface StoredWatchlist {
  syncId: string;
  revision: number;
  picks: Record<string, Record<string, string>>;
  id: string;
  name: string;
  termId: string | null;
  groupName: string;
  codes: Array<{ code: string; note: string; addedAt: string }>;
  createdAt: string;
  updatedAt: string;
}

interface StoredCatalog {
  termId: string;
  lessons: CatalogLesson[];
  updatedAt?: string; // Fetch time in legacy records.
  fetchedAt?: string;
  installedUpdatedAt?: string;
  rawRows?: Record<string, unknown>[];
  legacyPickIds?: Record<string, string>;
  scheduleParsingVersion?: number;
}

const SCHEDULE_PARSING_VERSION = 4;
function currentCatalog(data?: StoredCatalog | null) {
  return data?.scheduleParsingVersion === SCHEDULE_PARSING_VERSION && data.lessons.length > 0;
}

interface StoredAiProvider {
  provider: AiProviderId;
  label: string;
  baseUrl: string;
  model: string;
  apiKey: string;
  keyOrigin?: string;
}

interface StoredAiConfig {
  activeProvider: AiProviderId;
  aiPrivacyAccepted: boolean;
  providers: Record<AiProviderId, StoredAiProvider>;
}

const syncListeners = new Set<(ev: SyncProgressEvent) => void>();
const aiListeners = new Set<(ev: AiChunkEvent) => void>();
const activeSyncs = new Map<string, AbortController>();
const reviewsFresh = (timestamp?: string | null) =>
  !!timestamp && Date.now() - Date.parse(timestamp) < 7 * 24 * 3600 * 1000;

interface StoredReviews {
  reviews: ReviewItem[];
  trends: TrendPoint[];
  offeredSemesters?: string[];
}

export function getWebWorkerBaseUrl(): string {
  const saved = localStorage.getItem(LS_WORKER_BASE);
  if (saved?.replace(/\/+$/, "").toLowerCase() === LEGACY_WORKER_BASE) {
    localStorage.removeItem(LS_WORKER_BASE);
    return "";
  }
  if (saved?.trim()) return saved;
  const envBase = (
    (import.meta as unknown as { env?: Record<string, string | undefined> }).env?.VITE_API_BASE
  )?.trim();
  if (envBase) return envBase.replace(/\/+$/, "");
  return "";
}

export function setWebWorkerBaseUrl(url: string): void {
  const previous = communityOrigin();
  const cleaned = url.trim();
  if (cleaned) localStorage.setItem(LS_WORKER_BASE, cleaned);
  else localStorage.removeItem(LS_WORKER_BASE);
  if (previous !== communityOrigin()) connectionChanged();
}

const DEFAULT_CN_REVIEW_ORIGINS = new Set([
  "https://yuanke-4qi.pages.dev",
  "https://yuanke-app.xyz",
  "https://www.yuanke-app.xyz",
]);
const DEFAULT_CN_REVIEW_BASE = "https://api.yuanke-app.xyz";

export function getWebReviewApiBaseUrl(): string {
  const saved = localStorage.getItem(LS_REVIEW_BASE)?.trim();
  if (saved) return saved.replace(/\/+$/, "");
  const envBase = (
    (import.meta as unknown as { env?: Record<string, string | undefined> }).env
      ?.VITE_REVIEW_API_BASE
  )?.trim();
  if (envBase) return envBase.replace(/\/+$/, "");
  if (typeof window !== "undefined" && DEFAULT_CN_REVIEW_ORIGINS.has(window.location.origin)) {
    return DEFAULT_CN_REVIEW_BASE;
  }
  return "";
}

export function setWebReviewApiBaseUrl(url: string): void {
  const previous = communityOrigin();
  const cleaned = url.trim().replace(/\/+$/, "");
  if (cleaned) localStorage.setItem(LS_REVIEW_BASE, cleaned);
  else localStorage.removeItem(LS_REVIEW_BASE);
  if (previous !== communityOrigin()) connectionChanged();
}

function joinApiPath(base: string, path: string): string {
  const root = base.trim().replace(/\/+$/, "");
  return root + (root.endsWith("/api") && path.startsWith("/api/") ? path.slice(4) : path);
}

function apiUrl(path: string): string {
  return joinApiPath(getWebWorkerBaseUrl(), path);
}

function reviewApiUrl(path: string): string {
  const base = getWebReviewApiBaseUrl() || getWebWorkerBaseUrl();
  return joinApiPath(base, path);
}

// ---------- IndexedDB helper ----------

let dbPromise: Promise<IDBDatabase> | null = null;

function openIdb(): Promise<IDBDatabase> {
  if (!dbPromise) {
    dbPromise = new Promise((resolve, reject) => {
      const req = indexedDB.open(IDB_NAME, IDB_VERSION);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(STORE_PERSONAL)) {
          const personal = db.createObjectStore(STORE_PERSONAL);
          try {
            personal.put(migratePlans(), "plans");
            const stars = JSON.parse(localStorage.getItem(LS_STARS) ?? "[]");
            if (!Array.isArray(stars)) throw new Error();
            personal.put(new Set(stars), "stars");
          } catch {
            req.transaction!.abort();
            return;
          }
        }
        if (!db.objectStoreNames.contains(STORE_CATALOG)) db.createObjectStore(STORE_CATALOG);
        if (!db.objectStoreNames.contains(STORE_COURSES)) db.createObjectStore(STORE_COURSES);
        if (!db.objectStoreNames.contains(STORE_REVIEWS)) db.createObjectStore(STORE_REVIEWS);
        if (!db.objectStoreNames.contains(STORE_AI)) db.createObjectStore(STORE_AI);
      };
      let blocked = false;
      req.onblocked = () => {
        blocked = true;
        dbPromise = null;
        reject(new Error("请关闭其他打开的源课网页，然后刷新此页以继续读取选课数据。"));
      };
      req.onsuccess = () => {
        const db = req.result;
        if (blocked) { db.close(); return; }
        db.onversionchange = () => { db.close(); dbPromise = null; };
        resolve(db);
      };
      req.onerror = () => {
        if (!blocked) dbPromise = null;
        reject(new Error("无法读取这台设备保存的选课数据，请重新打开网页后再试。"));
      };
    });
  }
  return dbPromise;
}

async function transact<T>(stores: string | string[], mode: IDBTransactionMode,
  start: (tx: IDBTransaction) => () => T): Promise<T> {
  const db = await openIdb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(stores, mode);
    tx.onabort = () => reject(new Error(tx.error?.name === "QuotaExceededError"
      ? "本机存储空间不足，请在偏好设置中清理课程缓存后重试。" : "未能完成本次读写，请稍后再试。"));
    try {
      const result = start(tx);
      tx.oncomplete = () => resolve(result());
    } catch (error) {
      tx.abort();
      reject(error);
    }
  });
}

function idbGet<T>(store: string, key: string | number): Promise<T | null> {
  return transact(store, "readonly", tx => {
    const req = tx.objectStore(store).get(key);
    return () => (req.result as T) ?? null;
  });
}

function idbPut<T>(store: string, key: string | number, value: T): Promise<void> {
  return transact(store, "readwrite", tx => {
    tx.objectStore(store).put(value, key);
    return () => {};
  });
}

function idbGetAll<T>(store: string): Promise<T[]> {
  return transact(store, "readonly", tx => {
    const req = tx.objectStore(store).getAll();
    return () => req.result as T[];
  });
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

function nowIso(): string {
  return new Date().toISOString();
}

function newPlan(name: string): StoredWatchlist {
  const id = crypto.randomUUID?.() ?? `plan-${Date.now()}-${Math.random().toString(36).slice(2)}`;
  return {
    id, syncId: id, revision: 0, name, termId: "", groupName: "", codes: [], picks: {},
    createdAt: nowIso(), updatedAt: nowIso(),
  };
}

function migratePlans(): StoredWatchlist[] {
  const plans: StoredWatchlist[] = JSON.parse(localStorage.getItem(LS_WATCHLISTS) ?? "[]");
  const picks = JSON.parse(localStorage.getItem(LS_PICKS) ?? "{}");
  if (!Array.isArray(plans) || !picks || typeof picks !== "object" || Array.isArray(picks)) throw new Error();
  if (!plans.length) return [newPlan("我的选课方案")];
  return plans.map(plan => ({
    ...plan,
    // Early versions gave every browser's first plan the same local id.
    syncId: plan.id === "default-plan" ? newPlan(plan.name).id : plan.id,
    revision: 0,
    picks: picks[plan.id] ?? {},
  }));
}

async function readPersonal<T>(key: string): Promise<T> {
  const value = await idbGet<T>(STORE_PERSONAL, key);
  if (value == null) throw new Error("未能读取已保存的选课数据，请重新打开网页后再试。");
  return value;
}

const loadWatchlists = () => readPersonal<StoredWatchlist[]>("plans");
const loadStars = () => readPersonal<Set<number>>("stars");

// The read, validation and write run in one exclusive IndexedDB transaction.
// Resolve only after commit, including on quota and other late aborts.
async function updatePersonal<T, R>(key: string, update: (value: T) => R): Promise<R> {
  const db = await openIdb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_PERSONAL, "readwrite");
    const store = tx.objectStore(STORE_PERSONAL);
    const read = store.get(key);
    let result: R;
    tx.oncomplete = () => resolve(result);
    tx.onabort = () => reject(new Error("未能保存本次更改，请检查浏览器的可用空间后重试。"));
    read.onsuccess = () => {
      try {
        const value = read.result as T;
        result = update(value);
        store.put(value, key);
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

function updatePlan(id: string, update: (plan: StoredWatchlist) => void): Promise<StoredWatchlist> {
  return updatePlans(plans => {
    const plan = plans.find(plan => plan.id === id);
    if (!plan) throw new Error("方案不存在");
    update(plan);
    plan.revision++;
    plan.updatedAt = nowIso();
    return plan;
  });
}

function addCodes(plan: StoredWatchlist, codes: string[]) {
  const existing = new Set(plan.codes.map(c => c.code));
  for (const raw of codes) {
    const code = raw.trim().toUpperCase();
    if (code && !existing.has(code)) {
      existing.add(code);
      plan.codes.push({ code, note: "", addedAt: nowIso() });
    }
  }
}

function defaultAiConfig(): StoredAiConfig {
  return {
    activeProvider: "deepseek",
    aiPrivacyAccepted: false,
    providers: {
      deepseek: {
        provider: "deepseek",
        label: "DeepSeek",
        baseUrl: "https://api.deepseek.com",
        model: "deepseek-chat",
        apiKey: "",
      },
      gemini: {
        provider: "gemini",
        label: "Gemini",
        baseUrl: "https://generativelanguage.googleapis.com/v1beta/openai",
        model: "gemini-2.5-flash",
        apiKey: "",
      },
      custom: {
        provider: "custom",
        label: "自定义接口",
        baseUrl: "",
        model: "",
        apiKey: "",
      },
    },
  };
}

function loadAiConfig(): StoredAiConfig {
  try {
    const raw = localStorage.getItem(LS_AI_CFG);
    if (!raw) return defaultAiConfig();
    const parsed = JSON.parse(raw) as Partial<StoredAiConfig>;
    const def = defaultAiConfig();
    return {
      activeProvider: parsed.activeProvider ?? def.activeProvider,
      aiPrivacyAccepted: !!parsed.aiPrivacyAccepted,
      providers: {
        deepseek: { ...def.providers.deepseek, ...(parsed.providers?.deepseek ?? {}) },
        gemini: { ...def.providers.gemini, ...(parsed.providers?.gemini ?? {}) },
        custom: { ...def.providers.custom, ...(parsed.providers?.custom ?? {}) },
      },
    };
  } catch {
    return defaultAiConfig();
  }
}

function saveAiConfigStore(cfg: StoredAiConfig): void {
  localStorage.setItem(LS_AI_CFG, JSON.stringify(cfg));
}

function toAiConfigView(cfg: StoredAiConfig): AiConfigView {
  return {
    activeProvider: cfg.activeProvider,
    aiPrivacyAccepted: cfg.aiPrivacyAccepted,
    providers: (["deepseek", "gemini", "custom"] as AiProviderId[]).map((pid) => {
      const p = cfg.providers[pid];
      return {
        provider: pid,
        label: p.label,
        baseUrl: p.baseUrl,
        model: p.model,
        keyStatus: {
          configured: !!p.apiKey.trim(),
          fingerprint: p.apiKey.trim() ? `••••${p.apiKey.trim().slice(-4)}` : null,
          storageBackend: p.apiKey.trim() ? "file_0600" : "none",
        },
      };
    }),
  };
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

function parseSafeAiBaseUrl(rawUrl: string): URL {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    throw new Error("AI 接口地址格式无效");
  }
  const isLocal =
    parsed.hostname === "localhost" ||
    parsed.hostname === "127.0.0.1" ||
    parsed.hostname === "[::1]";
  if (parsed.protocol !== "https:" && !(isLocal && parsed.protocol === "http:")) {
    throw new Error("远程 AI 接口地址必须使用 HTTPS");
  }
  if (parsed.username || parsed.password) {
    throw new Error("AI 接口地址不能包含账号密码");
  }
  return parsed;
}

function aiEndpoint(raw: string): URL {
  const url = parseSafeAiBaseUrl(raw);
  if (url.search || url.hash) throw new Error("AI 服务地址不能包含查询参数或页面锚点。");
  const path = url.pathname.replace(/\/+$/, "");
  url.pathname = path.endsWith("/chat/completions") ? path : `${path}/chat/completions`;
  return url;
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
  extra?: { headers?: HeadersInit; redirect?: RequestRedirect }
): Promise<T> {
  signal?.throwIfAborted();
  const controller = new AbortController();
  const cancel = () => controller.abort(signal?.reason);
  signal?.addEventListener("abort", cancel, { once: true });
  const timeout = setTimeout(() => controller.abort(new Error("等待时间过长，请稍后再试。")), 8000);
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

async function fetchJcourseJson<T>(
  path: string,
  signal?: AbortSignal,
  overrideKey?: { key: string; origin: string }
): Promise<T> {
  const url = reviewApiUrl(path);
  const target = serviceUrl(url);
  if (overrideKey && overrideKey.origin !== target.origin) throw new Error("服务地址已更改，请重新验证。");
  const key = (overrideKey?.key ?? loadStoredJcourseKey(target.origin)?.key)?.trim();
  if (!key) throw new Error(MISSING_JCOURSE_KEY_MSG);
  if ([...target.searchParams.values()].some(value => value.includes(key))) throw new Error("请勿在地址或搜索内容中填写个人 Key。");
  const session = communitySession.signal;
  const result = await fetchJson<T>(url, signal ? AbortSignal.any([session, signal]) : session, "no-store", {
    headers: { "X-Jcourse-Key": key },
    redirect: "error",
  });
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

async function buildWatchlistDetail(w: StoredWatchlist): Promise<WatchlistDetail> {
  const allCourses = await getAllCachedCourses();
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
  return composition.split(/[;；]/).map((name) => name.trim()).filter((name) => name && name !== "无");
}

// ---------- Web API Implementation ----------

interface IndexTerm {
  year: string;
  semester: string;
  updated_at?: string;
  first_day?: string;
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
      if (cached) return { ...cached, offline: true };
      if (!isDefault) throw error;
      index = await fetchIndex(firstStatic ? remote : STATIC_INDEX, signal);
    }
    signal.throwIfAborted();
    localStorage.setItem(INDEX_KEY, JSON.stringify(index));
    return index;
  });
}

const pendingCatalogs = new Map<string, CatalogRequest<StoredCatalog>>();
function termVersion(index: CatalogIndex | undefined, termId: string) {
  return index?.rows.find(r => `${r.year}_${r.semester}` === termId)?.updated_at;
}

async function fetchCatalogBody(url: string, version: string | undefined, signal: AbortSignal) {
  const rows = await fetchJson<Record<string, unknown>[]>(url, signal, "no-cache");
  if (!Array.isArray(rows) || !rows.length || !rows.every(row => row && typeof row === "object") ||
      !rows.some(row => String(row.kch ?? "").trim())) {
    throw new Error("暂时无法读取本学期的课程，请稍后再试。");
  }
  return { rows, version };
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
  const remote = apiUrl(`/api/catalog/term/${term}`);
  let published = termVersion(index, termId);
  if (!force && index?.url === STATIC_INDEX) {
    if (published) {
      state.staticTried = true;
      try {
        return await fetchCatalogBody(staticUrl, published, signal);
      } catch {
        // Historical terms may be listed without a bundled body.
      }
    }
    index = await catalogIndex(true, signal);
    published = termVersion(index, termId);
  }
  const remoteVersion = index && index.url !== STATIC_INDEX && !index.offline ? published : undefined;
  return fetchCatalogBody(remote, remoteVersion, signal);
}

async function syncTerm(termId: string, force: boolean, signal: AbortSignal): Promise<StoredCatalog> {
  const existing = await idbGet<StoredCatalog>(STORE_CATALOG, termId);
  const current = currentCatalog(existing);
  const index = await catalogIndex(force, signal).catch(() => undefined);
  signal.throwIfAborted();
  const published = termVersion(index, termId);
  const installed = existing?.lessons.length ? existing.installedUpdatedAt ?? "" : "";
  const newer = !!published && published > installed;
  const older = !!published && published < installed;
  const refresh = !older && (newer || (force && index && !index.offline));
  if (existing && current && !refresh) return existing;

  let body = existing?.rawRows?.length ? { rows: existing.rawRows, version: existing.installedUpdatedAt } : undefined;
  if (!body || refresh) {
    const state = { staticTried: false };
    try {
      body = await fetchTermBody(termId, index, force, signal, state);
    } catch (error) {
      signal.throwIfAborted();
      if (existing?.lessons.length && (current || !body)) return existing;
      if (!body) {
        if (state.staticTried || getWebWorkerBaseUrl()) throw error;
        try {
          const bundled = index?.url === STATIC_INDEX ? index : await fetchIndex(STATIC_INDEX, signal);
          const version = termVersion(bundled, termId);
          if (!version) throw error;
          body = await fetchCatalogBody(`/catalog/${encodeURIComponent(termId)}.json`, version, signal);
        } catch {
          signal.throwIfAborted();
          throw error;
        }
      }
    }
  }
  signal.throwIfAborted();
  const { rows, version } = body;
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
  const catalog = {
    termId, lessons: Array.from(lessons.values()), rawRows: rows, legacyPickIds,
    scheduleParsingVersion: SCHEDULE_PARSING_VERSION,
    fetchedAt: reparsed ? existing?.fetchedAt ?? existing?.updatedAt : nowIso(),
    installedUpdatedAt: version,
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
  catalogMemCache.set(termId, indexCatalog(savedCatalog, dbPromise));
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

function indexCatalog(catalog: StoredCatalog, db: Promise<IDBDatabase> | null): IndexedCatalog {
  const byCode = new Map<string, CatalogLesson[]>();
  const byGroup = new Map<string, CatalogLesson[]>();
  const groupStats = new Map<string, { lessons: number; codes: Set<string> }>();
  const jxbToCode = new Map<string, string>();
  const searchHaystacks = new Array<string>(catalog.lessons.length);

  for (let i = 0; i < catalog.lessons.length; i++) {
    const l = catalog.lessons[i];
    jxbToCode.set(l.jxbId, l.code);
    const codeArr = byCode.get(l.code);
    if (codeArr) codeArr.push(l);
    else byCode.set(l.code, [l]);

    const groupNames = catalogGroupNames(l.jxbzc);
    for (let g = 0; g < groupNames.length; g++) {
      const name = groupNames[g];
      const grpArr = byGroup.get(name);
      if (grpArr) grpArr.push(l);
      else byGroup.set(name, [l]);
      let st = groupStats.get(name);
      if (!st) {
        st = { lessons: 0, codes: new Set<string>() };
        groupStats.set(name, st);
      }
      st.lessons += 1;
      st.codes.add(l.code);
    }

    searchHaystacks[i] =
      `${l.code} ${l.name} ${l.mainTeacher} ${l.teachers} ${l.department} ${l.courseNature} ${l.note}`.toLowerCase();
  }

  const groups = Array.from(groupStats.entries())
    .map(([name, v]) => ({ name, lessonCount: v.lessons, courseCount: v.codes.size }))
    .sort((a, b) => b.courseCount - a.courseCount);

  return { db, catalog, byCode, byGroup, groups, jxbToCode, searchHaystacks };
}

async function getIndexedCatalog(termId: string): Promise<IndexedCatalog | null> {
  const mem = catalogMemCache.get(termId);
  if (mem && mem.db === dbPromise && currentCatalog(mem.catalog)) {
    return mem;
  }
  const cached = await getCachedCatalog(termId);
  if (!cached) {
    catalogMemCache.delete(termId);
    return null;
  }
  const indexed = indexCatalog(cached, dbPromise);
  catalogMemCache.set(termId, indexed);
  return indexed;
}

async function getCachedCatalog(termId: string): Promise<StoredCatalog | null> {
  const mem = catalogMemCache.get(termId);
  if (mem && mem.db === dbPromise && currentCatalog(mem.catalog)) {
    return mem.catalog;
  }
  const cached = await idbGet<StoredCatalog>(STORE_CATALOG, termId);
  if (!cached?.rawRows || currentCatalog(cached)) {
    if (cached && currentCatalog(cached)) {
      catalogMemCache.set(termId, indexCatalog(cached, dbPromise));
    }
    return cached;
  }
  return syncCatalog(termId, false);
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
    const attempt = ++validationAttempt;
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
      const me = await fetchJcourseJson<any>("/api/jcourse/me", signal, { key: trimmed, origin });
      if (signal?.aborted || attempt !== validationAttempt || origin !== communityOrigin() ||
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
      localStorage.setItem(LS_JCOURSE_KEY, JSON.stringify(saved));
      if (current?.key !== trimmed || current.userId !== saved.userId) connectionChanged();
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
          previousKey === localStorage.getItem(LS_JCOURSE_KEY) && attempt === validationAttempt) {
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
  },

  async getAiConfig(): Promise<AiConfigView> {
    return toAiConfigView(loadAiConfig());
  },

  async saveAiConfig(config: SaveAiConfigInput): Promise<AiConfigView> {
    const cur = loadAiConfig();
    const trimmedUrl = config.baseUrl.trim();
    const origin = trimmedUrl ? aiEndpoint(trimmedUrl).origin : "";
    cur.activeProvider = config.activeProvider;
    if (config.aiPrivacyAccepted != null) {
      cur.aiPrivacyAccepted = config.aiPrivacyAccepted;
    }
    const target = cur.providers[config.provider];
    target.baseUrl = trimmedUrl;
    target.model = config.model.trim();
    const newKey = config.apiKey?.trim();
    if (newKey) {
      if (!origin) throw new Error("请先填写 AI 服务地址，再保存密钥。");
      target.apiKey = newKey;
      target.keyOrigin = origin;
    } else if (!origin || target.keyOrigin !== origin) {
      target.apiKey = "";
      delete target.keyOrigin;
    }
    saveAiConfigStore(cur);
    return toAiConfigView(cur);
  },

  async deleteAiKey(provider: AiProviderId): Promise<AiConfigView> {
    const cur = loadAiConfig();
    cur.providers[provider].apiKey = "";
    delete cur.providers[provider].keyOrigin;
    saveAiConfigStore(cur);
    return toAiConfigView(cur);
  },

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
    if (scope !== "ai") {
      communitySession.abort();
      communitySession = new AbortController();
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
      localStorage.removeItem(LS_SYNCED_CODES);
      localStorage.removeItem(INDEX_KEY);
    }
    return this.getCacheStats();
  },

  async listWatchlists(): Promise<WatchlistSummary[]> {
    const list = await loadWatchlists();
    const allCourses = await getAllCachedCourses();
    const countByCode = new Map<string, number>();
    for (const c of allCourses) {
      countByCode.set(c.code, (countByCode.get(c.code) ?? 0) + 1);
    }
    return list.map((w) => ({
      id: w.id,
      name: w.name,
      codeCount: w.codes.length,
      courseCount: w.codes.reduce((s, c) => s + (countByCode.get(c.code) ?? 0), 0),
      termId: w.termId,
      groupName: w.groupName,
      createdAt: w.createdAt,
      updatedAt: w.updatedAt,
    }));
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
      if (plans.length > 1 && index >= 0) plans.splice(index, 1);
    });
  },

  async parseCourseCodes(rawText: string): Promise<ParsedCodesResult> {
    const codes = previewExtractCourseCodes(rawText);
    return { codes, rawCount: codes.length };
  },

  async parseCourseCodesFromFile(_filePath: string): Promise<ParsedCodesResult> {
    return { codes: [], rawCount: 0 };
  },

  async addCodesToWatchlist(watchlistId: string, codes: string[]): Promise<WatchlistDetail> {
    return buildWatchlistDetail(await updatePlan(watchlistId, plan => addCodes(plan, codes)));
  },

  async removeCodeFromWatchlist(watchlistId: string, code: string): Promise<WatchlistDetail> {
    const norm = code.trim().toUpperCase();
    const plan = await updatePlan(watchlistId, plan => {
      plan.codes = plan.codes.filter(c => c.code !== norm);
      for (const byCode of Object.values(plan.picks)) delete byCode[norm];
    });
    return buildWatchlistDetail(plan);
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
    let syncedMap: Record<string, number> = {};
    try {
      syncedMap = JSON.parse(localStorage.getItem(LS_SYNCED_CODES) || "{}");
    } catch {
      syncedMap = {};
    }
    const jobId = crypto.randomUUID();
    const job = new AbortController();
    const signal = AbortSignal.any([communitySession.signal, job.signal, ...(caller ? [caller] : [])]);
    if (!background) activeSyncs.set(jobId, job);
    const dayMs = 24 * 3600 * 1000;

    let pausedByRateLimit = false;
    let processed = 0;
    let skippedCached = 0;
    let failed = 0;
    let errorMessage: string | null = null;

    for (let i = 0; i < targetCodes.length; i++) {
      if (signal.aborted) break;
      const code = targetCodes[i];
      if (!background) syncListeners.forEach((cb) =>
        cb({
          jobId,
          phase: "codes",
          current: i + 1,
          total: targetCodes.length,
          label: `正在同步 ${code}`,
          status: "running",
          message: null,
        })
      );

      if (!forceRefresh && syncedMap[code] && Date.now() - syncedMap[code] < dayMs) {
        skippedCached += 1;
        continue;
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
        const totalPages = Math.min(20, Math.ceil(first.total / 100));
        for (let p = 2; p <= totalPages; p++) {
          if (signal.aborted) break;
          const next = await searchWithRetry(p);
          if (!matchedAny && next.items.some((item) => item.code === code)) {
            matchedAny = true;
          }
        }
        if (!signal.aborted) {
          if (matchedAny) {
            syncedMap[code] = Date.now();
            localStorage.setItem(LS_SYNCED_CODES, JSON.stringify(syncedMap));
            processed += 1;
          }
        }
      } catch (e) {
        if (signal.aborted) break;
        failed += 1;
        errorMessage = e instanceof Error ? e.message : String(e);
        pausedByRateLimit = e instanceof JsonResponseError && e.status === 429;
        if (background || (e instanceof JsonResponseError && [401, 403, 429].includes(e.status))) break;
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
    const signal = AbortSignal.any([communitySession.signal, job.signal, ...(caller ? [caller] : [])]);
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

  async getCourseDetail(courseId: number, forceRefresh = false, signal?: AbortSignal, requireReviews = false): Promise<CourseDetailPayload> {
    requireWebJcourseKey();
    signal = signal ? AbortSignal.any([communitySession.signal, signal]) : communitySession.signal;
    const stars = await loadStars();
    const cached = await cachedSample(courseId);
    let course = cached.course;
    let sample = cached.sample;
    let related: CourseItem[] = [];
    let reviewError: string | undefined;
    if (forceRefresh || !reviewsFresh(course?.detailFetchedAt) || !reviewsFresh(course?.reviewsFetchedAt) || !sample) {
      const path = `/api/jcourse/course/${courseId}`;
      let raw;
      try {
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        raw = await fetchJcourseJson<any>(path, signal);
      } catch (error) {
        signal?.throwIfAborted();
        if (forceRefresh || !course || (error instanceof JsonResponseError && [401, 403, 429].includes(error.status))) throw error;
      }
      if (raw) {
        if (Number(raw.id) !== courseId) throw new Error("暂时无法读取这门课的详情，请稍后再试。");
        course = normalizeCourseItem(raw, course ?? null, stars);
        if (raw.rating?.count === 0 || Array.isArray(raw.rating?.distribution)) course.detailFetchedAt = nowIso();
        related = (Array.isArray(raw.same_code_courses) ? raw.same_code_courses : [])
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          .filter((item: any) => item?.id && item.id !== courseId)
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          .map((item: any) => normalizeCourseItem({ ...item, code: item.code ?? course!.code }, null, stars));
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
      try {
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        const page = await fetchJcourseJson<any>(path + "/reviews?order_by=like_count&page=1&page_size=50", signal);
        const rows = Array.isArray(page) ? page : page?.items ?? page?.results;
        if (!Array.isArray(rows)) throw new Error("暂时无法读取课程评价，请稍后再试。");
        reviews = rows.map(row => normalizeReviewItem(row, courseId));
      } catch (error) {
        signal?.throwIfAborted();
        if (forceRefresh || requireReviews) throw error;
        reviewError = error instanceof Error ? error.message : "暂时无法加载课程评价，请稍后再试。";
      }
      if (reviews) {
        let trends = computeTrends(reviews);
        const remoteTrend = await fetchJcourseJson<unknown>(path + "/trend", signal).catch(() => null);
        const parsedTrends = normalizeTrendPoints(remoteTrend);
        if (parsedTrends.length) trends = parsedTrends;
        signal?.throwIfAborted();
        sample = { reviews, trends, offeredSemesters };
        course = { ...course, reviewsFetchedAt: nowIso(), cachedReviewCount: reviews.length };
      } else {
        sample = { reviews: sample?.reviews ?? [], trends: sample?.trends ?? [], offeredSemesters };
      }
      if (reviews) {
        const updated = course;
        await transact([STORE_COURSES, STORE_REVIEWS], "readwrite", tx => {
          const courses = tx.objectStore(STORE_COURSES);
          courses.put(updated, courseId);
          for (const item of related) {
            const existing = courses.get(item.id);
            existing.onsuccess = () => { if (!existing.result) courses.put(item, item.id); };
          }
          tx.objectStore(STORE_REVIEWS).put(sample, courseId);
          return () => {};
        });
      }
    }
    if (!course) throw new Error("未找到该课程数据");
    const reviews = sample?.reviews ?? [];
    const byId = new Map([...related, ...await getAllCachedCourses()]
      .filter(c => c.code === course.code && c.id !== courseId).map(c => [c.id, c]));
    const offeredSemesters = [...new Set([...(sample?.offeredSemesters ?? []), course.lastSemester,
      ...reviews.map(r => r.semester)].filter(Boolean))].sort((a, b) => b.localeCompare(a));
    const version = sampleVersion(course, reviews);
    const aiSummary = reviews.length && crypto.subtle ? await idbGet<AiSummaryRecord>(STORE_AI,
      await summaryKey("course", [version], loadAiConfig())) : null;
    return {
      course: { ...course, starred: stars.has(courseId) }, reviews, trends: sample?.trends ?? [],
      sameCodeCourses: [...byId.values()].sort((a, b) => b.rating.score - a.rating.score),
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
    signal = signal ? AbortSignal.any([communitySession.signal, signal]) : communitySession.signal;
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
    const raw = await fetchJcourseJson<{ items?: any[]; results?: any[]; count?: number; total?: number }>(
      `/api/jcourse/courses?${qs.toString()}`, signal
    );
    const stars = await loadStars();
    const rows = raw.items ?? raw.results ?? [];
    const items = await storeCourseSummaries(rows, stars, signal);
    return {
      items,
      total: Number(raw.total ?? raw.count ?? items.length),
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
    signal = signal ? AbortSignal.any([communitySession.signal, signal]) : communitySession.signal;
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
    signal = signal ? AbortSignal.any([signal, communitySession.signal]) : communitySession.signal;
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

  async summarizeCourseAi(
    requestId: string,
    courseId: number,
    forceRefresh = false, signal?: AbortSignal
  ): Promise<AiSummaryRecord> {
    const versions: string[] = [];
    const pack = await this.generateAiChatPack({
      courseIds: [courseId],
      title: "单门课程深度总结",
      userPreference: "请简明分点总结给分、作业量、点名考勤、考核方式与避坑建议",
      ensureReviews: true,
    }, signal, versions);
    return summarizePack("course", versions, pack, requestId, forceRefresh, signal);
  },

  async compareCoursesAi(
    requestId: string,
    courseIds: number[],
    forceRefresh = false, signal?: AbortSignal
  ): Promise<AiSummaryRecord> {
    const versions: string[] = [];
    const pack = await this.generateAiChatPack({
      courseIds: [...courseIds].sort((a, b) => a - b),
      title: "多课程/同课老师横向对比",
      userPreference: "请制作对比表格并给出明确推荐顺序",
      ensureReviews: true,
    }, signal, versions);
    return summarizePack("compare", versions, pack, requestId, forceRefresh, signal);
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
    let courses: CourseItem[] = [];
    if (params.courseIds && params.courseIds.length > 0) {
      const all = await getAllCachedCourses();
      const set = new Set(params.courseIds);
      courses = all.filter((c) => set.has(c.id));
    } else if (params.watchlistId) {
      const detail = await this.getWatchlistDetail(params.watchlistId);
      courses = detail.groups.flatMap((g) => g.courses);
    }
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
    const out: CatalogGroupOption[] = [];
    for (let i = 0; i < indexed.groups.length; i++) {
      const g = indexed.groups[i];
      if (g.name.toLowerCase().includes(q)) {
        out.push(g);
        if (out.length >= 60) break;
      }
    }
    return out;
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
      if (
        l.courseNature.includes("必修") ||
        (params.includeLimitedElective && l.courseNature.includes("限选"))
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
        plan.codes = plan.codes.filter(c => codes.has(c.code));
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
    const pickedLessons = new Map<string, CatalogLesson>();
    for (const item of found.codes) {
      const savedId = planPicks[item.code];
      const pickedJxb = catalogData?.legacyPickIds?.[savedId] ?? savedId;
      if (!pickedJxb) continue;
      const lesson = (lessonsByCode.get(item.code) ?? []).find((l) => l.jxbId === pickedJxb);
      if (lesson) pickedLessons.set(item.code, lesson);
    }

    const entries: ScheduleCourseEntry[] = found.codes.map((item) => {
      const lessons = lessonsByCode.get(item.code) ?? [];
      const cachedCourses = coursesByCode.get(item.code) ?? [];
      const pickedJxbId = pickedLessons.get(item.code)?.jxbId ?? null;
      const offeredClasses: OfferedClassView[] = lessons.map((lesson) => {
        const matchedCourse = matchLessonTeacher(lesson, cachedCourses);

        const conflictsWith: string[] = [];
        for (const other of pickedLessons.values()) {
          if (other.code !== item.code && lessonConflictsWithSlots(lesson, other.timeSlots)) {
            conflictsWith.push(`${other.code} ${other.name}`);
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
      catalogSynced: !!catalogData,
      entries,
    };
  },

  async readSyncPlans(): Promise<RawSyncPlan[]> {
    return (await loadWatchlists()).map(plan => ({
      id: plan.syncId, name: plan.name, termId: plan.termId || "", groupName: plan.groupName,
      codes: plan.codes.map(c => c.code), picks: plan.picks,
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
    const catalog = await getCachedCatalog(termId);
    await updatePlan(watchlistId, plan => {
      if (!catalog || plan.termId !== termId) throw new Error("方案或学期已变更，请重新排课。");
      const current = plan.picks[termId] ?? {};
      const lessons = new Map(catalog.lessons.map(l => [l.jxbId, l]));
      const targets = Object.entries(picks);
      if (!targets.length || targets.some(([code, id]) => !id || !Object.prototype.hasOwnProperty.call(expected, code))
          || plan.codes.length !== Object.keys(expected).length) throw new Error("候选课程已变更，请重新排课。");
      const occupied: TimeSlot[] = [];
      for (const { code } of plan.codes) {
        const savedId = current[code];
        const old = lessons.get(catalog.legacyPickIds?.[savedId] ?? savedId);
        const previous = old?.code === code ? old.jxbId : null;
        if (expected[code] !== previous) throw new Error("已选班次有变化，请重新排课。");
        const target = picks[code] ?? previous;
        if (!target) continue;
        const lesson = lessons.get(target);
        if (!lesson || lesson.code !== code) throw new Error("有班次已停开或换班，请重新排课。");
        if (!allowUnknown && !lesson.timeSlots.length) throw new Error("有班次的上课时间待定，请重新排课。");
        if (lessonConflictsWithSlots(lesson, occupied)) throw new Error("有班次的上课时间重叠，请重新排课。");
        occupied.push(...lesson.timeSlots);
      }
      plan.picks[termId] = { ...current, ...picks };
    });
  },

  async setWatchlistPick(
    watchlistId: string,
    code: string,
    termId: string,
    jxbId: string | null
  ): Promise<void> {
    const catalog = jxbId ? await getCachedCatalog(termId) : null;
    const resolved = jxbId && (catalog?.legacyPickIds?.[jxbId] ?? jxbId);
    await updatePlan(watchlistId, plan => {
      if ((plan.termId && plan.termId !== termId) || !plan.codes.some(c => c.code === code)) {
        throw new Error("方案的学期或课号已变更，请重新选择班次。");
      }
      if (resolved) {
        if (!catalog?.lessons.some(l => l.code === code && l.jxbId === resolved)) {
          throw new Error("本学期的开课目录中找不到这个班次。");
        }
        (plan.picks[termId] ??= {})[code] = resolved;
      } else if (plan.picks[termId]) {
        delete plan.picks[termId][code];
      }
    });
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
    const signal = AbortSignal.any([caller, communitySession.signal]);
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

  async testAiConnection(input: TestAiConnectionInput, signal?: AbortSignal): Promise<TestAiConnectionResult> {
    const cfg = loadAiConfig();
    const stored = cfg.providers[input.provider];
    let url: URL;
    try {
      url = aiEndpoint(input.baseUrl);
    } catch (e) {
      return { ok: false, latencyMs: 0, message: e instanceof Error ? e.message : "接口地址无效" };
    }
    const canReuseStored =
      stored?.keyOrigin === url.origin;
    const apiKey = (input.apiKey?.trim() || (canReuseStored ? stored.apiKey : "")).trim();
    if (!apiKey) {
      return {
        ok: false,
        latencyMs: 0,
        message: stored?.apiKey
          ? "修改服务地址后需重新填写 API Key"
          : "请先填写 API Key",
      };
    }
    const t0 = Date.now();
    try {
      const res = await fetch(url, {
        signal: AbortSignal.any([AbortSignal.timeout(15000), ...(signal ? [signal] : [])]),
        redirect: "error",
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${apiKey}`,
        },
        body: JSON.stringify({
          model: input.model,
          messages: [{ role: "user", content: "Reply OK" }],
          max_tokens: 8,
        }),
      });
      const ms = Date.now() - t0;
      if (!res.ok) {
        return { ok: false, latencyMs: ms, message: `接口返回 ${res.status}` };
      }
      return { ok: true, latencyMs: ms, message: "连接成功" };
    } catch {
      return {
        ok: false,
        latencyMs: Date.now() - t0,
        message: "浏览器直连失败（该接口可能不支持跨域，推荐使用免配置的网页 AI 对比包）",
      };
    }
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

function aiSample(reviews: ReviewItem[]) {
  return reviews.filter(review => review.content.trim()).slice(0, 12);
}

function sampleVersion(course: CourseItem, reviews: ReviewItem[]): string {
  return JSON.stringify([course.id, course.code, course.name, course.mainTeacher?.name, course.rating,
    course.reviewsFetchedAt, aiSample(reviews)]);
}

async function summaryKey(scope: string, versions: string[], cfg: StoredAiConfig) {
  const provider = cfg.providers[cfg.activeProvider];
  const input = JSON.stringify([scope, provider.provider, provider.baseUrl, provider.model, versions]);
  const bytes = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(input));
  return scope + ":" + Array.from(new Uint8Array(bytes), b => b.toString(16).padStart(2, "0")).join("");
}

async function summarizePack(scope: string, versions: string[], pack: AiChatPackResult, requestId: string, force: boolean, signal?: AbortSignal) {
  if (!pack.reviewCount) throw new Error("这些课程还没有可供总结的评价。");
  const cfg = loadAiConfig();
  const key = await summaryKey(scope, versions, cfg);
  if (!force) {
    const cached = await idbGet<AiSummaryRecord>(STORE_AI, key);
    if (cached) return { ...cached, fromCache: true };
  }
  const rec = await runBrowserOpenAiStream(requestId, key, pack.markdown, pack.reviewCount, cfg, signal);
  await idbPut(STORE_AI, key, rec);
  return rec;
}

async function runBrowserOpenAiStream(
  requestId: string,
  cacheKey: string,
  prompt: string,
  sampleCount: number,
  cfg: StoredAiConfig, signal?: AbortSignal
): Promise<AiSummaryRecord> {
  if (!cfg.aiPrivacyAccepted) {
    throw new Error("请先在「偏好设置 → AI 评价分析」中勾选允许将公开评价发送至 AI 服务商。");
  }
  const provider = cfg.providers[cfg.activeProvider];
  if (!provider?.apiKey.trim()) {
    throw new Error("未配置内置 AI 密钥，建议直接使用免费的「复制并打开 DeepSeek / 豆包」。");
  }
  const url = aiEndpoint(provider.baseUrl);
  if (provider.keyOrigin !== url.origin) {
    throw new Error("请在偏好设置中重新填写密钥，以确认使用该密钥的 AI 服务地址。");
  }
  const res = await fetch(url, {
    signal: AbortSignal.any([AbortSignal.timeout(60000), communitySession.signal, ...(signal ? [signal] : [])]),
    redirect: "error",
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${provider.apiKey.trim()}`,
    },
    body: JSON.stringify({
      model: provider.model,
      stream: false,
      messages: [
        {
          role: "system",
          content: "你是上海交通大学选课分析助手，请客观精炼地归纳课程真实评价，提醒仅供参考。",
        },
        { role: "user", content: prompt },
      ],
    }),
  });
  if (!res.ok) {
    throw new Error(`AI 服务返回错误 (${res.status})`);
  }
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const data = (await res.json()) as any;
  const content = String(data?.choices?.[0]?.message?.content || "").trim();
  aiListeners.forEach((cb) => cb({ requestId, delta: content, done: true, error: null }));
  return {
    cacheKey,
    scopeKey: cacheKey,
    provider: provider.provider,
    model: provider.model,
    sampleCount,
    content,
    createdAt: nowIso(),
    fromCache: false,
  };
}

export function onWebSyncProgress(cb: (ev: SyncProgressEvent) => void): () => void {
  syncListeners.add(cb);
  return () => syncListeners.delete(cb);
}

export function onWebAiChunk(cb: (ev: AiChunkEvent) => void): () => void {
  aiListeners.add(cb);
  return () => aiListeners.delete(cb);
}
