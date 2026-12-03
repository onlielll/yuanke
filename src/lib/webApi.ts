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
import { previewExtractCourseCodes } from "@/lib/courseParser";
import { lessonConflictsWithSlots } from "@/lib/scheduleEngine";

const LS_PREFIX = "yuanke_web_v1:";
const LS_WATCHLISTS = `${LS_PREFIX}watchlists`;
const LS_STARS = `${LS_PREFIX}stars`;
const LS_PICKS = `${LS_PREFIX}picks`; // Record<watchlistId, Record<termId, Record<code, jxbId>>>
const LS_AI_CFG = `${LS_PREFIX}ai_cfg`;
const LS_WORKER_BASE = `${LS_PREFIX}worker_base`;
const LS_REVIEW_BASE = `${LS_PREFIX}review_base`;
const LS_SYNCED_CODES = `${LS_PREFIX}synced_codes`; // Record<code, timestampMs>

const IDB_NAME = "yuanke_web_cache_v1";
const IDB_VERSION = 1;
const STORE_CATALOG = "catalog_terms";
const STORE_COURSES = "courses";
const STORE_REVIEWS = "reviews";
const STORE_AI = "ai_summaries";

interface StoredWatchlist {
  id: string;
  name: string;
  termId: string;
  groupName: string;
  codes: Array<{ code: string; note: string; addedAt: string }>;
  createdAt: string;
  updatedAt: string;
}

interface StoredCatalog {
  termId: string;
  lessons: CatalogLesson[];
  updatedAt: string;
  scheduleParsingVersion?: number;
}

const SCHEDULE_PARSING_VERSION = 1;

interface StoredAiProvider {
  provider: AiProviderId;
  label: string;
  baseUrl: string;
  model: string;
  apiKey: string;
}

interface StoredAiConfig {
  activeProvider: AiProviderId;
  aiPrivacyAccepted: boolean;
  providers: Record<AiProviderId, StoredAiProvider>;
}

const syncListeners = new Set<(ev: SyncProgressEvent) => void>();
const aiListeners = new Set<(ev: AiChunkEvent) => void>();
let syncCancelled = false;

export function getWebWorkerBaseUrl(): string {
  const saved = localStorage.getItem(LS_WORKER_BASE)?.trim();
  if (saved) return saved.replace(/\/+$/, "");
  const envBase = (
    (import.meta as unknown as { env?: Record<string, string | undefined> }).env?.VITE_API_BASE
  )?.trim();
  if (envBase) return envBase.replace(/\/+$/, "");
  return "";
}

export function setWebWorkerBaseUrl(url: string): void {
  const cleaned = url.trim().replace(/\/+$/, "");
  if (cleaned) localStorage.setItem(LS_WORKER_BASE, cleaned);
  else localStorage.removeItem(LS_WORKER_BASE);
}

export function getWebReviewApiBaseUrl(): string {
  const saved = localStorage.getItem(LS_REVIEW_BASE)?.trim();
  if (saved) return saved.replace(/\/+$/, "");
  const envBase = (
    (import.meta as unknown as { env?: Record<string, string | undefined> }).env
      ?.VITE_REVIEW_API_BASE
  )?.trim();
  if (envBase) return envBase.replace(/\/+$/, "");
  return "";
}

export function setWebReviewApiBaseUrl(url: string): void {
  const cleaned = url.trim().replace(/\/+$/, "");
  if (cleaned) localStorage.setItem(LS_REVIEW_BASE, cleaned);
  else localStorage.removeItem(LS_REVIEW_BASE);
}

function apiUrl(path: string): string {
  const base = getWebWorkerBaseUrl();
  return `${base}${path}`;
}

function reviewApiUrl(path: string): string {
  const base = getWebReviewApiBaseUrl() || getWebWorkerBaseUrl();
  return `${base}${path}`;
}

// ---------- IndexedDB helper ----------

let dbPromise: Promise<IDBDatabase> | null = null;

function openIdb(): Promise<IDBDatabase> {
  if (!dbPromise) {
    dbPromise = new Promise((resolve, reject) => {
      const req = indexedDB.open(IDB_NAME, IDB_VERSION);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(STORE_CATALOG)) db.createObjectStore(STORE_CATALOG);
        if (!db.objectStoreNames.contains(STORE_COURSES)) db.createObjectStore(STORE_COURSES);
        if (!db.objectStoreNames.contains(STORE_REVIEWS)) db.createObjectStore(STORE_REVIEWS);
        if (!db.objectStoreNames.contains(STORE_AI)) db.createObjectStore(STORE_AI);
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
  }
  return dbPromise;
}

async function idbGet<T>(store: string, key: string | number): Promise<T | null> {
  const db = await openIdb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(store, "readonly");
    const req = tx.objectStore(store).get(key);
    req.onsuccess = () => resolve((req.result as T) ?? null);
    req.onerror = () => reject(req.error);
  });
}

async function idbPut<T>(store: string, key: string | number, value: T): Promise<void> {
  const db = await openIdb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(store, "readwrite");
    tx.objectStore(store).put(value, key);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
}

async function idbGetAll<T>(store: string): Promise<T[]> {
  const db = await openIdb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(store, "readonly");
    const req = tx.objectStore(store).getAll();
    req.onsuccess = () => resolve((req.result as T[]) ?? []);
    req.onerror = () => reject(req.error);
  });
}

async function idbClear(store: string): Promise<void> {
  const db = await openIdb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(store, "readwrite");
    tx.objectStore(store).clear();
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
}

// ---------- Local state helpers ----------

function nowIso(): string {
  return new Date().toISOString();
}

function loadWatchlists(): StoredWatchlist[] {
  try {
    const raw = localStorage.getItem(LS_WATCHLISTS);
    if (raw) {
      const parsed = JSON.parse(raw) as StoredWatchlist[];
      if (Array.isArray(parsed) && parsed.length > 0) return parsed;
    }
  } catch {
    // fallback
  }
  const initial: StoredWatchlist = {
    id: "default-plan",
    name: "我的选课方案",
    termId: "",
    groupName: "",
    codes: [],
    createdAt: nowIso(),
    updatedAt: nowIso(),
  };
  saveWatchlists([initial]);
  return [initial];
}

function saveWatchlists(list: StoredWatchlist[]): void {
  localStorage.setItem(LS_WATCHLISTS, JSON.stringify(list));
}

function loadStars(): Set<number> {
  try {
    const raw = localStorage.getItem(LS_STARS);
    if (!raw) return new Set();
    return new Set(JSON.parse(raw) as number[]);
  } catch {
    return new Set();
  }
}

function saveStars(stars: Set<number>): void {
  localStorage.setItem(LS_STARS, JSON.stringify(Array.from(stars)));
}

function loadPicks(): Record<string, Record<string, Record<string, string>>> {
  try {
    const raw = localStorage.getItem(LS_PICKS);
    return raw ? JSON.parse(raw) : {};
  } catch {
    return {};
  }
}

function savePicks(picks: Record<string, Record<string, Record<string, string>>>): void {
  localStorage.setItem(LS_PICKS, JSON.stringify(picks));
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

const DAY_CHAR: Record<string, number> = {
  一: 1,
  二: 2,
  三: 3,
  四: 4,
  五: 5,
  六: 6,
  日: 7,
  天: 7,
  "1": 1,
  "2": 2,
  "3": 3,
  "4": 4,
  "5": 5,
  "6": 6,
  "7": 7,
};

function parseWeekMask(weeksText: string): number | null {
  let mask = 0;
  for (const range of weeksText.replace(/\s/g, "").split(/[,，、]/)) {
    const match = range.match(/^第?(\d{1,2})周?(?:[-~至到]第?(\d{1,2})周?)?(?:\(([单双])周?\)|([单双]))?周?$/);
    if (!match) return null;
    const start = Number(match[1]);
    const end = Number(match[2] ?? match[1]);
    if (start < 1 || end < start || end > 32) return null;
    const parity = match[3] ?? match[4];
    for (let week = start; week <= end; week++) {
      if (!parity || (week % 2 === 1) === (parity === "单")) mask |= 1 << (week - 1);
    }
  }
  return mask >>> 0;
}

function parseScheduleText(text: string, fallbackLocation: string, fallbackWeeks = 0xffff): TimeSlot[] {
  const slots: TimeSlot[] = [];
  const normalized = text.normalize("NFKC").replace(/[–—−]/g, "-").replace(/〜/g, "~");
  const regex =
    /(?:星期|礼拜|周)\s*([一二三四五六日天1-7])\s*第?\s*(\d{1,2})(?:\s*[-~至到]\s*第?\s*(\d{1,2}))?\s*节(?:\s*(?:\{([^}]*)\}|\(((?:[^()]|\([单双]周?\))*)\)))?/g;
  for (const match of normalized.matchAll(regex)) {
    const day = DAY_CHAR[match[1]] ?? 0;
    const startPeriod = Number(match[2]);
    const endPeriod = Number(match[3] ?? match[2]);
    if (startPeriod < 1 || endPeriod < startPeriod || endPeriod > 14) continue;
    const weeksText = (match[4] ?? match[5] ?? "").trim();
    slots.push({
      day,
      startPeriod,
      endPeriod,
      weeksText,
      weekMask: parseWeekMask(weeksText) ?? fallbackWeeks,
      location: fallbackLocation,
    });
  }
  return slots;
}

function repairTeacherName(name: string): string {
  // Course+ ships this spelling with replacement question marks.
  return name.replace(/Miko[？?]aj[？?]Bojańczyk/g, "Mikołaj Bojańczyk");
}

function teacherToken(name: string): string {
  return name.normalize("NFC").trim().replace(/\s+/g, " ");
}

async function getCachedCatalog(termId: string): Promise<StoredCatalog | null> {
  const catalog = await idbGet<StoredCatalog>(STORE_CATALOG, termId);
  if (!catalog || catalog.scheduleParsingVersion === SCHEDULE_PARSING_VERSION) return catalog;
  const db = await openIdb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_CATALOG, "readwrite");
    const store = tx.objectStore(STORE_CATALOG);
    // Read within the write transaction in case the term was refreshed or cleared.
    const request = store.get(termId);
    let current: StoredCatalog | null = null;
    request.onsuccess = () => {
      current = (request.result as StoredCatalog | undefined) ?? null;
      if (!current || current.scheduleParsingVersion === SCHEDULE_PARSING_VERSION) return;
      for (const lesson of current.lessons) {
        lesson.mainTeacher = repairTeacherName(lesson.mainTeacher);
        lesson.teachers = repairTeacherName(lesson.teachers);
        const slots = parseScheduleText(lesson.scheduleText, lesson.location).map((slot) => {
          const previous = lesson.timeSlots.find((oldSlot) =>
            oldSlot.day === slot.day && oldSlot.startPeriod === slot.startPeriod && oldSlot.endPeriod === slot.endPeriod
          );
          if (previous && parseWeekMask(slot.weeksText) === null) {
            return { ...slot, weekMask: previous.weekMask };
          }
          return slot;
        });
        if (slots.length > 0) lesson.timeSlots = slots;
      }
      current.scheduleParsingVersion = SCHEDULE_PARSING_VERSION;
      store.put(current, termId);
    };
    tx.oncomplete = () => resolve(current);
    tx.onabort = () => reject(tx.error);
  });
}

function parseJcBitmaskRuns(jc: number): Array<[number, number]> {
  const runs: Array<[number, number]> = [];
  if (!jc || jc <= 0) return runs;
  let start = 0;
  for (let p = 1; p <= 14; p++) {
    const on = (jc & (1 << (p - 1))) !== 0;
    if (on && start === 0) {
      start = p;
    } else if (!on && start > 0) {
      runs.push([start, p - 1]);
      start = 0;
    }
  }
  if (start > 0) runs.push([start, 14]);
  return runs;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function normalizeCatalogLesson(row: any, termId: string): CatalogLesson | null {
  const code = String(row.kch || "").trim().toUpperCase();
  if (!code) return null;
  const location = String(row.cdmc || row.jxdd || "").trim();
  const scheduleText = String(row.sksj || "").trim();
  const rawWeekMask = row.zcd == null || String(row.zcd).trim() === "" ? NaN : Number(row.zcd);
  const fallbackWeeks = Number.isInteger(rawWeekMask) && rawWeekMask >= 0 && rawWeekMask <= 0xffffffff
    ? rawWeekMask : 0xffff;
  let timeSlots = parseScheduleText(scheduleText, location, fallbackWeeks);
  if (timeSlots.length === 0 && Number(row.xqj) >= 1 && Number(row.xqj) <= 7) {
    const runs = parseJcBitmaskRuns(Number(row.jc || 0));
    timeSlots = runs.map(([s, e]) => ({
      day: Number(row.xqj),
      startPeriod: s,
      endPeriod: e,
      weeksText: "",
      weekMask: fallbackWeeks,
      location,
    }));
  }
  const jxbmc = String(row.jxbmc || "").trim();
  const rawMainTeacher = String(row.zjs || "").trim();
  const jxbId =
    String(row.jxb_id || "").trim() ||
    `${termId}_${code}_${jxbmc || rawMainTeacher || Math.random().toString(36).slice(2, 8)}`;

  return {
    termId,
    jxbId,
    jxbmc,
    code,
    name: String(row.kcmc || code).trim(),
    credit: Number(row.xf || 0) || 0,
    department: String(row.kkxy || "").trim(),
    mainTeacher: repairTeacherName(rawMainTeacher),
    teachers: repairTeacherName(String(row.jszc || rawMainTeacher).trim()),
    scheduleText,
    timeSlots,
    location,
    campus: String(row.xqmc || "").trim(),
    jxbzc: String(row.jxbzc || "").trim(),
    courseNature: String(row.kcxzmc || "").trim(),
    note: String(row.xkbz || "").trim(),
    enrolledCount: Number(row.xkrs || 0) || 0,
    capacity: Number(row.jxbrs || 0) || 0,
  };
}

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
function normalizeCourseItem(raw: any, existing?: CourseItem | null, stars?: Set<number>): CourseItem {
  const newDist = normalizeDistribution(raw?.rating?.distribution);
  const newDistHasData = newDist.some((v) => v > 0);
  const oldDist = existing?.rating.distribution ?? [0, 0, 0, 0, 0];
  const rating: RatingInfo = {
    count: Number(raw?.rating?.count ?? existing?.rating.count ?? 0) || 0,
    avg: Number(raw?.rating?.avg ?? existing?.rating.avg ?? 0) || 0,
    score: Number(raw?.rating?.score ?? existing?.rating.score ?? 0) || 0,
    distribution: newDistHasData ? newDist : oldDist,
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
  const starSet = stars ?? loadStars();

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
    starred: starSet.has(id),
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
    likeCount: Number(raw.reactions?.approves ?? raw.like_count ?? 0) || 0,
    dislikeCount: Number(raw.reactions?.disapproves ?? raw.dislike_count ?? 0) || 0,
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
    parsed.hostname === "::1";
  if (parsed.protocol !== "https:" && !(isLocal && parsed.protocol === "http:")) {
    throw new Error("远程 AI 接口地址必须使用 HTTPS");
  }
  if (parsed.username || parsed.password) {
    throw new Error("AI 接口地址不能包含账号密码");
  }
  return parsed;
}

function sameAiOrigin(a: string, b: string): boolean {
  try {
    const ua = new URL(a.trim());
    const ub = new URL(b.trim());
    return ua.origin === ub.origin;
  } catch {
    return false;
  }
}

async function fetchJson<T>(url: string): Promise<T> {
  let res: Response;
  try {
    res = await fetch(url);
  } catch {
    throw new Error("网络连接失败，请检查网络状态或课评服务地址。");
  }
  const contentType = res.headers.get("content-type") || "";
  if (!res.ok) {
    let msg = `请求失败 (${res.status})`;
    if (contentType.includes("application/json")) {
      try {
        const body = await res.json();
        if (body?.error) msg = String(body.error);
      } catch {
        // ignore
      }
    }
    throw new Error(msg);
  }
  if (!contentType.includes("application/json")) {
    throw new Error("当前为本地纯网页预览，尚未连接云端课评服务；请部署 Worker 并在「偏好设置」中填入服务地址。");
  }
  return (await res.json()) as T;
}

// ---------- Health cache ----------
let cachedHealth: { ok: boolean; hasKey: boolean; hasSnapshot: boolean; checkedAt: number } | null = null;

async function checkWorkerHealth(): Promise<{ ok: boolean; hasKey: boolean; hasSnapshot: boolean }> {
  if (cachedHealth && Date.now() - cachedHealth.checkedAt < 60_000) {
    return {
      ok: cachedHealth.ok,
      hasKey: cachedHealth.hasKey,
      hasSnapshot: cachedHealth.hasSnapshot,
    };
  }
  try {
    const res = await fetchJson<{ ok: boolean; hasKey: boolean; hasSnapshot?: boolean }>(
      apiUrl("/api/health")
    );
    cachedHealth = {
      ok: !!res.ok,
      hasKey: !!res.hasKey,
      hasSnapshot: !!res.hasSnapshot,
      checkedAt: Date.now(),
    };
    return {
      ok: cachedHealth.ok,
      hasKey: cachedHealth.hasKey,
      hasSnapshot: cachedHealth.hasSnapshot,
    };
  } catch {
    return { ok: false, hasKey: false, hasSnapshot: false };
  }
}

async function upsertCourseCache(course: CourseItem): Promise<void> {
  await idbPut(STORE_COURSES, course.id, course);
}

async function getAllCachedCourses(): Promise<CourseItem[]> {
  const stars = loadStars();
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

function downloadBlob(filename: string, content: string, mime: string): void {
  const blob = new Blob([content], { type: mime });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  URL.revokeObjectURL(url);
}

function csvText(text: string): string {
  const first = text.replace(/^[\p{White_Space}\p{Cc}\uFEFF]+/u, "");
  return /^[=+\-@＝＋－＠]/.test(first) || /^[\t\r\n]/.test(text) ? `'${text}` : text;
}

function catalogGroupNames(composition: string): string[] {
  return composition.split(/[;；]/).map((name) => name.trim()).filter((name) => name && name !== "无");
}

// ---------- Web API Implementation ----------

export const webApi = {
  async getAppStatus(): Promise<AppStatus> {
    const health = await checkWorkerHealth();
    const ready = health.ok && (health.hasKey || health.hasSnapshot);
    const cfg = loadAiConfig();
    return {
      jcourseKey: {
        configured: ready,
        fingerprint: ready ? "云端公共缓存" : null,
        storageBackend: ready ? "file_0600" : "none",
      },
      username: null,
      role: ready ? "web_public" : null,
      aiPrivacyAccepted: cfg.aiPrivacyAccepted,
      rateLimitHits: 0,
    };
  },

  async saveJcourseKey(_apiKey: string): Promise<VerifyKeyResult> {
    const health = await checkWorkerHealth();
    return {
      valid: health.ok && health.hasKey,
      userId: null,
      username: health.hasKey ? "免密公共课评已就绪" : null,
      role: "web_public",
      keyStatus: {
        configured: health.ok && health.hasKey,
        fingerprint: health.hasKey ? "云端公共缓存" : null,
        storageBackend: "none",
      },
      message: health.hasKey
        ? "网页版已内置公共课评缓存，无需填写个人密钥。"
        : "未连接到云端课评服务，请检查服务端地址配置。",
    };
  },

  async verifyJcourseKey(): Promise<VerifyKeyResult> {
    cachedHealth = null;
    return this.saveJcourseKey("");
  },

  async deleteJcourseKey(): Promise<void> {
    // no-op in web mode
  },

  async getAiConfig(): Promise<AiConfigView> {
    return toAiConfigView(loadAiConfig());
  },

  async saveAiConfig(config: SaveAiConfigInput): Promise<AiConfigView> {
    const cur = loadAiConfig();
    const trimmedUrl = config.baseUrl.trim();
    if (trimmedUrl) {
      parseSafeAiBaseUrl(trimmedUrl);
    }
    cur.activeProvider = config.activeProvider;
    if (config.aiPrivacyAccepted != null) {
      cur.aiPrivacyAccepted = config.aiPrivacyAccepted;
    }
    const target = cur.providers[config.provider];
    const originChanged =
      !!target.baseUrl.trim() && !!trimmedUrl && !sameAiOrigin(target.baseUrl, trimmedUrl);
    target.baseUrl = trimmedUrl;
    target.model = config.model.trim();
    if (config.apiKey != null && config.apiKey.trim()) {
      target.apiKey = config.apiKey.trim();
    } else if (originChanged) {
      // Never reuse old API key across changed origins
      target.apiKey = "";
    }
    saveAiConfigStore(cur);
    return toAiConfigView(cur);
  },

  async deleteAiKey(provider: AiProviderId): Promise<AiConfigView> {
    const cur = loadAiConfig();
    cur.providers[provider].apiKey = "";
    saveAiConfigStore(cur);
    return toAiConfigView(cur);
  },

  async getCacheStats(): Promise<CacheStats> {
    const courses = await idbGetAll<CourseItem>(STORE_COURSES);
    const reviews = await idbGetAll<{ reviews: ReviewItem[] }>(STORE_REVIEWS);
    const ai = await idbGetAll<AiSummaryRecord>(STORE_AI);
    const watchlists = loadWatchlists();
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
    if (scope === "ai" || scope === "all") await idbClear(STORE_AI);
    if (scope === "reviews" || scope === "all") {
      await idbClear(STORE_REVIEWS);
      if (scope === "reviews") {
        const courses = await idbGetAll<CourseItem>(STORE_COURSES);
        for (const c of courses) {
          if (c.reviewsFetchedAt || c.cachedReviewCount > 0) {
            await upsertCourseCache({
              ...c,
              reviewsFetchedAt: null,
              cachedReviewCount: 0,
            });
          }
        }
      }
    }
    if (scope === "all") {
      await idbClear(STORE_COURSES);
      await idbClear(STORE_CATALOG);
      localStorage.removeItem(LS_SYNCED_CODES);
    }
    return this.getCacheStats();
  },

  async listWatchlists(): Promise<WatchlistSummary[]> {
    const list = loadWatchlists();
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
    const list = loadWatchlists();
    const item: StoredWatchlist = {
      id: `plan-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
      name: name.trim() || "新选课方案",
      termId: list[0]?.termId ?? "",
      groupName: "",
      codes: [],
      createdAt: nowIso(),
      updatedAt: nowIso(),
    };
    list.push(item);
    saveWatchlists(list);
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
    const list = loadWatchlists();
    const found = list.find((w) => w.id === watchlistId);
    if (!found) throw new Error("方案不存在");
    found.name = name.trim() || found.name;
    found.updatedAt = nowIso();
    saveWatchlists(list);
    const summaries = await this.listWatchlists();
    return summaries.find((w) => w.id === watchlistId)!;
  },

  async deleteWatchlist(watchlistId: string): Promise<void> {
    const list = loadWatchlists();
    if (list.length <= 1 || !list.some((watchlist) => watchlist.id === watchlistId)) return;
    saveWatchlists(list.filter((w) => w.id !== watchlistId));
    const picks = loadPicks();
    delete picks[watchlistId];
    savePicks(picks);
  },

  async parseCourseCodes(rawText: string): Promise<ParsedCodesResult> {
    const codes = previewExtractCourseCodes(rawText);
    return { codes, rawCount: codes.length };
  },

  async parseCourseCodesFromFile(_filePath: string): Promise<ParsedCodesResult> {
    return { codes: [], rawCount: 0 };
  },

  async addCodesToWatchlist(watchlistId: string, codes: string[]): Promise<WatchlistDetail> {
    const list = loadWatchlists();
    const found = list.find((w) => w.id === watchlistId);
    if (!found) throw new Error("方案不存在");
    const existing = new Set(found.codes.map((c) => c.code));
    for (const raw of codes) {
      const code = raw.trim().toUpperCase();
      if (code && !existing.has(code)) {
        existing.add(code);
        found.codes.push({ code, note: "", addedAt: nowIso() });
      }
    }
    found.updatedAt = nowIso();
    saveWatchlists(list);
    return buildWatchlistDetail(found);
  },

  async removeCodeFromWatchlist(watchlistId: string, code: string): Promise<WatchlistDetail> {
    const list = loadWatchlists();
    const found = list.find((w) => w.id === watchlistId);
    if (!found) throw new Error("方案不存在");
    const norm = code.trim().toUpperCase();
    found.codes = found.codes.filter((c) => c.code !== norm);
    found.updatedAt = nowIso();
    saveWatchlists(list);
    // Also clean up stale picked class entries for this code in this watchlist
    const picks = loadPicks();
    const planPicks = picks[watchlistId];
    if (planPicks) {
      let changed = false;
      for (const term of Object.keys(planPicks)) {
        if (planPicks[term] && norm in planPicks[term]) {
          delete planPicks[term][norm];
          changed = true;
        }
      }
      if (changed) savePicks(picks);
    }
    return buildWatchlistDetail(found);
  },

  async getWatchlistDetail(watchlistId: string): Promise<WatchlistDetail> {
    const list = loadWatchlists();
    const found = list.find((w) => w.id === watchlistId) ?? list[0];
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
    forceRefresh: boolean
  ): Promise<SyncSummary> {
    syncCancelled = false;
    const jobId = `web-sync-${Date.now()}`;
    const list = loadWatchlists();
    const found = list.find((w) => w.id === watchlistId);
    if (!found) throw new Error("方案不存在");
    const targetCodes = codes && codes.length > 0 ? codes : found.codes.map((c) => c.code);
    let syncedMap: Record<string, number> = {};
    try {
      syncedMap = JSON.parse(localStorage.getItem(LS_SYNCED_CODES) || "{}");
    } catch {
      syncedMap = {};
    }
    const dayMs = 24 * 3600 * 1000;

    let processed = 0;
    let skippedCached = 0;
    let failed = 0;
    let errorMessage: string | null = null;

    for (let i = 0; i < targetCodes.length; i++) {
      if (syncCancelled) break;
      const code = targetCodes[i];
      syncListeners.forEach((cb) =>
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
            return await this.searchCourses({ query: code, page, pageSize: 100 });
          } catch {
            await new Promise((r) => setTimeout(r, 350));
            return await this.searchCourses({ query: code, page, pageSize: 100 });
          }
        };
        const first = await searchWithRetry(1);
        let matchedAny = first.items.some((item) => item.code === code);
        const totalPages = Math.min(20, Math.ceil(first.total / 100));
        for (let p = 2; p <= totalPages; p++) {
          if (syncCancelled) break;
          const next = await searchWithRetry(p);
          if (!matchedAny && next.items.some((item) => item.code === code)) {
            matchedAny = true;
          }
        }
        if (!syncCancelled) {
          if (matchedAny) {
            syncedMap[code] = Date.now();
            localStorage.setItem(LS_SYNCED_CODES, JSON.stringify(syncedMap));
            processed += 1;
          }
        }
      } catch (e) {
        failed += 1;
        errorMessage = e instanceof Error ? e.message : String(e);
      }
    }
    if (failed > 0 && processed > 0) {
      errorMessage = `已更新 ${processed} 门课评分，另有 ${failed} 门因网络波动失败，可点击「同步评分」重试。`;
    }

    syncListeners.forEach((cb) =>
      cb({
        jobId,
        phase: "codes",
        current: targetCodes.length,
        total: targetCodes.length,
        label: "同步完成",
        status: syncCancelled ? "cancelled" : "done",
        message: errorMessage,
      })
    );

    return {
      jobId,
      processed,
      total: targetCodes.length,
      skippedCached,
      failed,
      cancelled: syncCancelled,
      pausedByRateLimit: false,
      errorMessage,
    };
  },

  async fetchReviewsForCourses(
    courseIds: number[],
    forceRefresh: boolean
  ): Promise<SyncSummary> {
    syncCancelled = false;
    const jobId = `web-rev-${Date.now()}`;
    let processed = 0;
    let skippedCached = 0;
    let failed = 0;
    let errorMessage: string | null = null;

    for (let i = 0; i < courseIds.length; i++) {
      if (syncCancelled) break;
      const id = courseIds[i];
      const existing = await idbGet<CourseItem>(STORE_COURSES, id);
      if (!forceRefresh && existing?.reviewsFetchedAt) {
        skippedCached += 1;
        continue;
      }
      try {
        await this.getCourseDetail(id, forceRefresh);
        processed += 1;
      } catch (e) {
        failed += 1;
        errorMessage = e instanceof Error ? e.message : String(e);
      }
    }

    return {
      jobId,
      processed,
      total: courseIds.length,
      skippedCached,
      failed,
      cancelled: syncCancelled,
      pausedByRateLimit: false,
      errorMessage,
    };
  },

  async cancelSync(): Promise<void> {
    syncCancelled = true;
  },

  async getCourseDetail(courseId: number, forceRefresh = false): Promise<CourseDetailPayload> {
    const stars = loadStars();
    let cachedCourse = await idbGet<CourseItem>(STORE_COURSES, courseId);
    const cachedRev = await idbGet<{ reviews: ReviewItem[]; trends: TrendPoint[] }>(
      STORE_REVIEWS,
      courseId
    );
    const cachedAi = await idbGet<AiSummaryRecord>(STORE_AI, `course:${courseId}`);

    const sevenDaysMs = 7 * 24 * 3600 * 1000;
    const detailFresh =
      !!cachedCourse?.detailFetchedAt &&
      Date.now() - Date.parse(cachedCourse.detailFetchedAt) < sevenDaysMs;
    const reviewsFresh =
      !!cachedCourse?.reviewsFetchedAt &&
      !!cachedRev &&
      Date.now() - Date.parse(cachedCourse.reviewsFetchedAt) < sevenDaysMs;

    let reviews = cachedRev?.reviews ?? [];
    let trends = cachedRev?.trends ?? [];

    if (forceRefresh || !detailFresh || !reviewsFresh) {
      let updatedCourse = cachedCourse;
      const hasDedicatedReviewApi = !!getWebReviewApiBaseUrl();
      try {
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        const rawCourse = await fetchJson<any>(reviewApiUrl(`/api/jcourse/course/${courseId}`));
        const normalized = normalizeCourseItem(rawCourse, cachedCourse, stars);
        if (normalized.rating.distribution.some((v) => v > 0)) {
          normalized.detailFetchedAt = nowIso();
        }
        updatedCourse = normalized;
        await upsertCourseCache(normalized);
      } catch (e) {
        if (hasDedicatedReviewApi) {
          try {
            // Fallback to KV snapshot worker so course summary still loads when review proxy is unavailable
            // eslint-disable-next-line @typescript-eslint/no-explicit-any
            const fallbackCourse = await fetchJson<any>(apiUrl(`/api/jcourse/course/${courseId}`));
            const normalized = normalizeCourseItem(fallbackCourse, cachedCourse, stars);
            updatedCourse = normalized;
            await upsertCourseCache(normalized);
          } catch {
            if (forceRefresh || !updatedCourse) throw e;
          }
        } else if (forceRefresh || !updatedCourse) {
          throw e;
        }
      }

      // Fetch reviews independently so 503/WAF on reviews never breaks the KV course summary drawer
      try {
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        const revRes = await fetchJson<{ items?: any[]; results?: any[] }>(
          reviewApiUrl(`/api/jcourse/course/${courseId}/reviews?order_by=like_count&page=1&page_size=50`)
        );
        const revRows = revRes.items ?? revRes.results ?? [];
        reviews = revRows.map((r) => normalizeReviewItem(r, courseId));
        trends = computeTrends(reviews);
        if (hasDedicatedReviewApi && (trends.length === 0 || revRows.length >= 50)) {
          try {
            const trendRes = await fetchJson<{ trends?: TrendPoint[] }>(
              reviewApiUrl(`/api/jcourse/course/${courseId}/trend`)
            );
            if (Array.isArray(trendRes.trends) && trendRes.trends.length > 0) {
              trends = trendRes.trends;
            }
          } catch {
            // Keep locally computed trends
          }
        }
        if (updatedCourse) {
          updatedCourse = {
            ...updatedCourse,
            reviewsFetchedAt: nowIso(),
            cachedReviewCount: reviews.length,
          };
          await upsertCourseCache(updatedCourse);
        }
        await idbPut(STORE_REVIEWS, courseId, { reviews, trends });
      } catch {
        // Gracefully keep summary & any cached reviews without throwing
      }
      cachedCourse = updatedCourse;
    }

    if (!cachedCourse) throw new Error("未找到该课程数据");
    const allCourses = await getAllCachedCourses();
    const sameCodeCourses = allCourses
      .filter((c) => c.code === cachedCourse!.code && c.id !== courseId)
      .sort((a, b) => (b.rating.score || 0) - (a.rating.score || 0));

    const offeredSemesters = Array.from(
      new Set(reviews.map((r) => r.semester).filter(Boolean))
    ).sort((a, b) => b.localeCompare(a));

    return {
      course: { ...cachedCourse, starred: stars.has(courseId) },
      reviews,
      trends,
      sameCodeCourses,
      offeredSemesters,
      aiSummary: cachedAi,
    };
  },

  async searchCourses(params: {
    query: string;
    department?: string | null;
    categories?: string[] | null;
    orderBy?: string | null;
    page?: number | null;
    pageSize?: number | null;
  }): Promise<SearchCoursesResult> {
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
    const raw = await fetchJson<{ items?: any[]; results?: any[]; count?: number; total?: number }>(
      apiUrl(`/api/jcourse/courses?${qs.toString()}`)
    );
    const stars = loadStars();
    const rows = raw.items ?? raw.results ?? [];
    const items: CourseItem[] = [];
    for (const r of rows) {
      const existing = await idbGet<CourseItem>(STORE_COURSES, Number(r.id));
      const item = normalizeCourseItem(r, existing, stars);
      await upsertCourseCache(item);
      items.push(item);
    }
    return {
      items,
      total: Number(raw.total ?? raw.count ?? items.length),
      page: params.page ?? 1,
      pageSize,
    };
  },

  async searchTeachers(query: string, page = 1): Promise<SearchTeachersResult> {
    const qs = new URLSearchParams({
      q: query.trim(),
      page: String(page),
      page_size: "30",
    });
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const raw = await fetchJson<{ items?: any[]; results?: any[]; count?: number }>(
      apiUrl(`/api/jcourse/teachers?${qs.toString()}`)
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

  async getTeacherCourses(teacherId: number): Promise<TeacherCoursesPayload> {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const raw = await fetchJson<any>(apiUrl(`/api/jcourse/teacher/${teacherId}`));
    const stars = loadStars();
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
      try {
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        const listRes = await fetchJson<any>(apiUrl(`/api/jcourse/teacher/${teacherId}/courses`));
        rows = Array.isArray(listRes)
          ? listRes
          : Array.isArray(listRes?.items)
            ? listRes.items
            : Array.isArray(listRes?.results)
              ? listRes.results
              : [];
      } catch {
        // fallback to empty if endpoint unavailable
      }
    }
    const courses: CourseItem[] = [];
    for (const r of rows) {
      const existing = await idbGet<CourseItem>(STORE_COURSES, Number(r.id));
      const item = normalizeCourseItem(r, existing, stars);
      await upsertCourseCache(item);
      courses.push(item);
    }
    return { teacher, courses };
  },

  async generateAiChatPack(params: {
    courseIds: number[];
    title?: string | null;
    userPreference?: string | null;
    ensureReviews: boolean;
  }): Promise<AiChatPackResult> {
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

    for (const id of params.courseIds) {
      let detail: CourseDetailPayload | null = null;
      try {
        detail = await this.getCourseDetail(id, false);
      } catch {
        const c = await idbGet<CourseItem>(STORE_COURSES, id);
        if (c) {
          detail = {
            course: c,
            reviews: [],
            trends: [],
            sameCodeCourses: [c],
            offeredSemesters: [],
            aiSummary: null,
          };
        }
      }
      if (!detail) continue;
      const c = detail.course;
      lines.push(
        `## ${c.code} ${c.name} · ${c.mainTeacher?.name || "未知教师"}（评分 ${(
          c.rating.score || c.rating.avg
        ).toFixed(1)}，${c.rating.count} 条点评）`
      );
      if (detail.reviews.length === 0) {
        missing.push(id);
        lines.push("- 暂无详细点评内容\n");
      } else {
        const picked = detail.reviews.slice(0, 12);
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
      courseCount: params.courseIds.length,
      reviewCount: totalReviews,
      missingReviewCourseIds: missing,
    };
  },

  async summarizeCourseAi(
    requestId: string,
    courseId: number,
    forceRefresh = false
  ): Promise<AiSummaryRecord> {
    const cacheKey = `course:${courseId}`;
    if (!forceRefresh) {
      const cached = await idbGet<AiSummaryRecord>(STORE_AI, cacheKey);
      if (cached) return { ...cached, fromCache: true };
    }
    const pack = await this.generateAiChatPack({
      courseIds: [courseId],
      title: "单门课程深度总结",
      userPreference: "请简明分点总结给分、作业量、点名考勤、考核方式与避坑建议",
      ensureReviews: true,
    });
    const rec = await runBrowserOpenAiStream(requestId, cacheKey, pack.markdown, pack.reviewCount);
    await idbPut(STORE_AI, cacheKey, rec);
    return rec;
  },

  async compareCoursesAi(
    requestId: string,
    courseIds: number[],
    forceRefresh = false
  ): Promise<AiSummaryRecord> {
    const cacheKey = `compare:${[...courseIds].sort((a, b) => a - b).join(",")}`;
    if (!forceRefresh) {
      const cached = await idbGet<AiSummaryRecord>(STORE_AI, cacheKey);
      if (cached) return { ...cached, fromCache: true };
    }
    const pack = await this.generateAiChatPack({
      courseIds,
      title: "多课程/同课老师横向对比",
      userPreference: "请制作对比表格并给出明确推荐顺序",
      ensureReviews: true,
    });
    const rec = await runBrowserOpenAiStream(requestId, cacheKey, pack.markdown, pack.reviewCount);
    await idbPut(STORE_AI, cacheKey, rec);
    return rec;
  },

  async exportExcel(_params: {
    filePath: string;
    watchlistId?: string | null;
    courseIds?: number[] | null;
  }): Promise<ExportResult> {
    throw new Error("请在桌面端导出 Excel 工作簿。");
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
    const csv = `\uFEFF${[header, ...rows].join("\n")}`;
    const filename = params.filePath.endsWith(".csv") ? params.filePath : `${params.filePath}.csv`;
    downloadBlob(filename, csv, "text/csv;charset=utf-8");
    return { filePath: filename, rowCount: courses.length, format: "csv" };
  },

  async exportMarkdownFile(filePath: string, content: string): Promise<ExportResult> {
    const filename = filePath.endsWith(".md") ? filePath : `${filePath}.md`;
    downloadBlob(filename, content, "text/markdown;charset=utf-8");
    return { filePath: filename, rowCount: 1, format: "md" };
  },

  // ---------- Course+ Catalog ----------

  async listCatalogSemesters(_forceRefresh = false): Promise<CatalogSemester[]> {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const rows = await fetchJson<any[]>(apiUrl("/api/catalog/index"));
    const cachedTerms = new Set(
      (await idbGetAll<{ termId: string }>(STORE_CATALOG)).map((t) => t.termId)
    );
    const semesters: CatalogSemester[] = rows
      .map((r) => {
        const termId = `${r.year}_${r.semester}`;
        return {
          termId,
          year: String(r.year || ""),
          semester: String(r.semester || ""),
          updatedAt: String(r.updated_at || ""),
          firstDay: String(r.first_day || ""),
          fetchedAt: cachedTerms.has(termId) ? nowIso() : null,
          lessonCount: 0,
          cached: cachedTerms.has(termId),
        };
      })
      .sort((a, b) => b.termId.localeCompare(a.termId));
    return semesters;
  },

  async syncCatalogSemester(termId: string, forceRefresh = false): Promise<CatalogSyncResult> {
    if (!forceRefresh) {
      const existing = await idbGet<StoredCatalog>(STORE_CATALOG, termId);
      if (existing && existing.lessons.length > 0) {
        const codes = new Set(existing.lessons.map((l) => l.code));
        return {
          termId,
          lessonCount: existing.lessons.length,
          courseCodeCount: codes.size,
          groupCount: 0,
          updatedAt: existing.updatedAt,
        };
      }
    }

    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const rows = await fetchJson<any[]>(apiUrl(`/api/catalog/term/${encodeURIComponent(termId)}`));
    const dedup = new Map<string, CatalogLesson>();
    for (const r of rows) {
      const lesson = normalizeCatalogLesson(r, termId);
      if (lesson && !dedup.has(lesson.jxbId)) {
        dedup.set(lesson.jxbId, lesson);
      }
    }
    const lessons = Array.from(dedup.values());
    const updatedAt = nowIso();
    await idbPut<StoredCatalog>(STORE_CATALOG, termId, {
      termId, lessons, updatedAt, scheduleParsingVersion: SCHEDULE_PARSING_VERSION,
    });
    const codes = new Set(lessons.map((l) => l.code));
    return {
      termId,
      lessonCount: lessons.length,
      courseCodeCount: codes.size,
      groupCount: 0,
      updatedAt,
    };
  },

  async listCatalogGroups(termId: string, query?: string | null): Promise<CatalogGroupOption[]> {
    const data = await idbGet<{ lessons: CatalogLesson[] }>(STORE_CATALOG, termId);
    if (!data) return [];
    const q = (query || "").trim().toLowerCase();
    const map = new Map<string, { lessons: number; codes: Set<string> }>();
    for (const l of data.lessons) {
      for (const name of catalogGroupNames(l.jxbzc)) {
        if (q && !name.toLowerCase().includes(q)) continue;
        const cur = map.get(name) ?? { lessons: 0, codes: new Set() };
        cur.lessons += 1;
        cur.codes.add(l.code);
        map.set(name, cur);
      }
    }
    return Array.from(map.entries())
      .map(([name, v]) => ({ name, lessonCount: v.lessons, courseCount: v.codes.size }))
      .sort((a, b) => b.courseCount - a.courseCount)
      .slice(0, 60);
  },

  async queryCatalogLessons(input: CatalogQueryInput): Promise<CatalogQueryResult> {
    const data = await getCachedCatalog(input.termId);
    if (!data) return { items: [], total: 0 };
    const q = (input.query || "").trim().toLowerCase();
    const nat = (input.nature || "").trim();
    const grp = (input.groupName || "").trim();
    const code = (input.code || "").trim().toUpperCase();

    const filtered = data.lessons.filter((l) => {
      if (code && l.code !== code) return false;
      if (nat && !l.courseNature.includes(nat)) return false;
      if (grp && !catalogGroupNames(l.jxbzc).includes(grp)) return false;
      if (input.onlyRequired && !l.courseNature.includes("必修")) return false;
      if (q) {
        const hay = `${l.code} ${l.name} ${l.mainTeacher} ${l.teachers} ${l.department} ${l.courseNature} ${l.note}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });

    const offset = input.offset ?? 0;
    const limit = input.limit ?? 40;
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
    const data = await idbGet<{ lessons: CatalogLesson[] }>(STORE_CATALOG, params.termId);
    const codes = new Set<string>();
    for (const l of data?.lessons ?? []) {
      if (!catalogGroupNames(l.jxbzc).includes(params.groupName)) continue;
      if (
        l.courseNature.includes("必修") ||
        (params.includeLimitedElective && l.courseNature.includes("限选"))
      ) {
        codes.add(l.code);
      }
    }
    if (codes.size === 0) throw new Error("未找到该专业可载入的课程，请检查学期、专业与选课范围。");

    const list = loadWatchlists();
    const found = list.find((w) => w.id === params.watchlistId);
    if (!found) throw new Error("方案不存在");
    const timestamp = nowIso();
    const existing = new Set(params.replaceExisting ? [] : found.codes.map((c) => c.code));
    found.codes = [
      ...(params.replaceExisting ? [] : found.codes),
      ...Array.from(codes).filter((code) => !existing.has(code)).map((code) => ({
        code, note: "", addedAt: timestamp,
      })),
    ];
    found.termId = params.termId;
    found.groupName = params.groupName;
    found.updatedAt = timestamp;
    saveWatchlists(list);
    if (params.replaceExisting) {
      const picks = loadPicks();
      delete picks[found.id];
      savePicks(picks);
    }
    return buildWatchlistDetail(found);
  },

  async setWatchlistTerm(
    watchlistId: string,
    termId: string | null,
    groupName: string | null
  ): Promise<WatchlistSummary> {
    const list = loadWatchlists();
    const found = list.find((w) => w.id === watchlistId);
    if (!found) throw new Error("方案不存在");
    if (termId !== null) found.termId = termId;
    if (groupName !== null) found.groupName = groupName;
    found.updatedAt = nowIso();
    saveWatchlists(list);
    const summaries = await this.listWatchlists();
    return summaries.find((w) => w.id === watchlistId)!;
  },

  async getWatchlistSchedule(
    watchlistId: string,
    termId?: string | null
  ): Promise<WatchlistSchedulePayload> {
    const list = loadWatchlists();
    const found = list.find((w) => w.id === watchlistId) ?? list[0];
    const targetTerm = termId || found.termId || "";
    const catalogData = targetTerm ? await getCachedCatalog(targetTerm) : null;
    const allCourses = await getAllCachedCourses();
    const picksStore = loadPicks();
    const planPicks = picksStore[found.id]?.[targetTerm] ?? {};

    const lessonsByCode = new Map<string, CatalogLesson[]>();
    for (const l of catalogData?.lessons ?? []) {
      const arr = lessonsByCode.get(l.code) ?? [];
      arr.push(l);
      lessonsByCode.set(l.code, arr);
    }

    const coursesByCode = new Map<string, CourseItem[]>();
    for (const c of allCourses) {
      const arr = coursesByCode.get(c.code) ?? [];
      arr.push(c);
      coursesByCode.set(c.code, arr);
    }

    // Compare every offered class with the other classes already picked in this plan.
    const pickedLessons = new Map<string, CatalogLesson>();
    for (const item of found.codes) {
      const pickedJxb = planPicks[item.code];
      if (!pickedJxb) continue;
      const lesson = (lessonsByCode.get(item.code) ?? []).find((l) => l.jxbId === pickedJxb);
      if (lesson) pickedLessons.set(item.code, lesson);
    }

    const entries: ScheduleCourseEntry[] = found.codes.map((item) => {
      const lessons = lessonsByCode.get(item.code) ?? [];
      const cachedCourses = coursesByCode.get(item.code) ?? [];
      const pickedJxbId = pickedLessons.get(item.code)?.jxbId ?? null;
      const coursesByTeacher = new Map<string, CourseItem>();
      for (const course of cachedCourses) {
        const name = teacherToken(course.mainTeacher?.name ?? "");
        if (name && !coursesByTeacher.has(name)) coursesByTeacher.set(name, course);
      }

      const offeredClasses: OfferedClassView[] = lessons.map((lesson) => {
        const matchedCourse = [lesson.mainTeacher, ...lesson.teachers.split(/[,，]/)]
          .map(teacherToken)
          .map((name) => coursesByTeacher.get(name))
          .find(Boolean) ?? null;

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
          : cachedCourses.length > 0
            ? Math.max(...cachedCourses.map((c) => c.rating.score || 0)) || null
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
      termUpdatedAt: catalogData?.updatedAt ?? "",
      groupName: found.groupName,
      catalogSynced: !!catalogData && catalogData.lessons.length > 0,
      entries,
    };
  },

  async toggleStarCourse(courseId: number): Promise<boolean> {
    const stars = loadStars();
    const next = !stars.has(courseId);
    if (next) stars.add(courseId);
    else stars.delete(courseId);
    saveStars(stars);
    const existing = await idbGet<CourseItem>(STORE_COURSES, courseId);
    if (existing) {
      await upsertCourseCache({ ...existing, starred: next });
    }
    return next;
  },

  async setWatchlistPick(
    watchlistId: string,
    code: string,
    termId: string,
    jxbId: string | null
  ): Promise<void> {
    const picks = loadPicks();
    picks[watchlistId] = picks[watchlistId] ?? {};
    picks[watchlistId][termId] = picks[watchlistId][termId] ?? {};
    if (jxbId) picks[watchlistId][termId][code] = jxbId;
    else delete picks[watchlistId][termId][code];
    savePicks(picks);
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

  async listStarredCourses(): Promise<CourseItem[]> {
    const all = await getAllCachedCourses();
    return all.filter((c) => c.starred);
  },

  async testAiConnection(input: TestAiConnectionInput): Promise<TestAiConnectionResult> {
    const cfg = loadAiConfig();
    const stored = cfg.providers[input.provider];
    try {
      parseSafeAiBaseUrl(input.baseUrl);
    } catch (e) {
      return { ok: false, latencyMs: 0, message: e instanceof Error ? e.message : "接口地址无效" };
    }
    const canReuseStored =
      !!stored?.apiKey && !!stored.baseUrl && sameAiOrigin(input.baseUrl, stored.baseUrl);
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
    const base = input.baseUrl.replace(/\/+$/, "");
    const t0 = Date.now();
    try {
      const res = await fetch(`${base}/chat/completions`, {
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

async function runBrowserOpenAiStream(
  requestId: string,
  cacheKey: string,
  prompt: string,
  sampleCount: number
): Promise<AiSummaryRecord> {
  const cfg = loadAiConfig();
  if (!cfg.aiPrivacyAccepted) {
    throw new Error("请先在「偏好设置 → AI 评价分析」中勾选允许将公开评价发送至 AI 服务商。");
  }
  const provider = cfg.providers[cfg.activeProvider];
  if (!provider?.apiKey.trim()) {
    throw new Error("未配置内置 AI 密钥，建议直接使用免费的「复制并打开 DeepSeek / 豆包」。");
  }
  parseSafeAiBaseUrl(provider.baseUrl);
  const base = provider.baseUrl.replace(/\/+$/, "");
  const res = await fetch(`${base}/chat/completions`, {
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
