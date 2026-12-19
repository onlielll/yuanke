import {
  applyOverridesToSchedule, clearLessonTimeOverrides, readLessonTimeOverrides, reconcileAndApplyToLessons,
} from "./lessonTimeOverrides.ts";
import { jwPlanName, mergeJwBlocks } from "./jwPasteParser.ts";
import type { ApplyJwImportInput, ApplyJwImportResult, RemovedCourseSnapshot, BlockPlaceholder } from "../types/ipc.ts";
import { invoke } from "@tauri-apps/api/core";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";
import { open as openDialog, save as saveDialog } from "@tauri-apps/plugin-dialog";
import { openUrl } from "@tauri-apps/plugin-opener";
import { writeText as writeClipboardText } from "@tauri-apps/plugin-clipboard-manager";
import type {
  TrialSnapshot, LotteryAuditState, RushPlanState, LotteryAuditOptions, LotteryAuditResult,
  AiChatPackResult,
  AiChunkEvent,
  AiConfigView,
  AiProviderId,
  AiSummaryRecord,
  AppStatus,
  CacheStats,
  CatalogGroupOption,
  CatalogQueryInput,
  CatalogQueryResult,
  CatalogSemester,
  CatalogSyncResult,
  CourseDetailPayload,
  CourseReviewsPage,
  ExportResult,
  ImportJCourseResult,
  JwExtractedEvent,
  ParsedCodesResult,
  RawSyncPlan,
  SyncPlanInput,
  SyncPlanTarget,
  SaveAiConfigInput,
  SearchCoursesResult,
  SearchTeachersResult,
  SyncProgressEvent,
  SyncSummary,
  TeacherCoursesPayload,
  TestAiConnectionInput,
  TestAiConnectionResult,
  UpdateCheckResult,
  VerifyKeyResult,
  WatchlistDetail,
  WatchlistSchedulePayload,
  WatchlistSummary,
} from "../types/ipc.ts";
import {
  getWebReviewApiBaseUrl,
  getWebWorkerBaseUrl,
  onWebAiChunk,
  onWebConnectionChange,
  onWebSyncProgress,
  setWebReviewApiBaseUrl,
  setWebWorkerBaseUrl,
  webApi,
} from "./webApi.ts";

export {
  getWebReviewApiBaseUrl,
  getWebWorkerBaseUrl,
  setWebReviewApiBaseUrl,
  setWebWorkerBaseUrl,
};

/** 公开桌面安装包链接。 */
export const APP_DOWNLOAD_URL: string =
  (
    (import.meta as unknown as { env?: Record<string, string | undefined> }).env
      ?.VITE_APP_DOWNLOAD_URL
  )?.trim() || "";

export function isTauriRuntime(): boolean {
  return (
    typeof window !== "undefined" &&
    ("__TAURI_INTERNALS__" in window || "__TAURI__" in window)
  );
}

const scopeKey = "yuanke_desktop_jw_scope_v1";
const planOrderKey = "yuanke_desktop_plan_order_v1";
function readPlanOrder(): string[] {
  try {
    const raw = localStorage.getItem(planOrderKey);
    const parsed = raw ? JSON.parse(raw) : [];
    return Array.isArray(parsed) ? parsed.filter((x): x is string => typeof x === "string") : [];
  } catch {
    return [];
  }
}
function writePlanOrder(ids: string[]) {
  try {
    localStorage.setItem(planOrderKey, JSON.stringify(ids));
  } catch {
    // Ignore storage errors
  }
}
type Scopes = Record<string, { ids: Record<string, string[]>; blocks: NonNullable<WatchlistSchedulePayload["blockPlaceholders"]> }>;
function readScopes(): Scopes {
  try {
    const raw = localStorage.getItem(scopeKey);
    const parsed = raw ? JSON.parse(raw) : {};
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}
function editScopes(update: (data: Scopes) => void) {
  const data = readScopes();
  update(data);
  try {
    localStorage.setItem(scopeKey, JSON.stringify(data));
  } catch {
    // Ignore storage quota / privacy mode write errors; core IPC state remains intact.
  }
}
function clearScope(id: string, codes?: string[]) {
  editScopes(data => {
    for (const key of Object.keys(data)) {
      if (!key.startsWith(id + ":")) continue;
      if (!codes) delete data[key];
      else for (const code of codes) delete data[key].ids[code.trim().toUpperCase()];
    }
  });
}

const desktopConnectionListeners = new Set<() => void>();
function notifyDesktopConnectionChange() {
  for (const cb of desktopConnectionListeners) cb();
}

export function onAppConnectionChange(cb: () => void): () => void {
  if (!isTauriRuntime()) {
    return onWebConnectionChange(cb);
  }
  desktopConnectionListeners.add(cb);
  return () => {
    desktopConnectionListeners.delete(cb);
  };
}

const tauriApi = {
  // Auth, secrets & settings
  getAppStatus: () => invoke<AppStatus>("get_app_status"),
  saveJcourseKey: async (apiKey: string, _signal?: AbortSignal) => {
    const res = await invoke<VerifyKeyResult>("save_jcourse_key", { apiKey });
    if (res.valid) notifyDesktopConnectionChange();
    return res;
  },
  verifyJcourseKey: (_signal?: AbortSignal) => invoke<VerifyKeyResult>("verify_jcourse_key"),
  deleteJcourseKey: async () => {
    await invoke<void>("delete_jcourse_key");
    notifyDesktopConnectionChange();
  },
  getAiConfig: () => invoke<AiConfigView>("get_ai_config"),
  saveAiConfig: (config: SaveAiConfigInput) => invoke<AiConfigView>("save_ai_config", { config }),
  deleteAiKey: (provider: AiProviderId) => invoke<AiConfigView>("delete_ai_key", { provider }),
  getCacheStats: () => invoke<CacheStats>("get_cache_stats"),
  clearCache: async (scope: "reviews" | "ai" | "all") => {
    const res = await invoke<CacheStats>("clear_cache", { scope });
    if (scope === "ai" || scope === "all") notifyDesktopConnectionChange();
    return res;
  },

  async readSyncPlans(): Promise<RawSyncPlan[]> {
    const plans = await invoke<(RawSyncPlan & { localId: string })[]>("read_sync_plans");
    const scopes = readScopes();
    return plans.map(({ localId, ...plan }) => {
      const scope = scopes[localId + ":" + plan.termId];
      return { ...plan, recommendedJxbIds: scope?.ids, blockPlaceholders: scope?.blocks };
    });
  },
  readStarIds: () => invoke<number[]>("read_star_ids"),
  addStar: (courseId: number) => invoke<boolean>("add_star", { courseId }),
  async mergeSyncPlan(input: SyncPlanInput) {
    const { recommendedJxbIds, blockPlaceholders, rushPlan, ...plan } = input;
    const target = await invoke<SyncPlanTarget>("merge_sync_plan", { input: {
      ...plan, rushPlan: rushPlan && { ...rushPlan, watchlistId: "", termId: input.termId, updatedAt: "" },
    } });
    if (recommendedJxbIds || blockPlaceholders) {
      const data = readScopes();
      const scope = data[target.id + ":" + target.termId] ??= { ids: {}, blocks: [] };
      for (const [code, ids] of Object.entries(recommendedJxbIds ?? {})) scope.ids[code] ??= ids;
      scope.blocks = mergeJwBlocks(blockPlaceholders, scope.blocks);
      try {
        localStorage.setItem(scopeKey, JSON.stringify(data));
      } catch {
        // SQLite already committed. Continue restoring picks even when WebView storage is full.
        target.scopeWriteFailed = true;
      }
    }
    return target;
  },

  // Watchlists & import
  listWatchlists: () =>
    invoke<WatchlistSummary[]>("list_watchlists").then(list => {
      const order = readPlanOrder();
      if (!order.length) return list;
      const rank = new Map(order.map((id, i) => [id, i]));
      return [...list].sort((a, b) => {
        const ra = rank.get(a.id) ?? Number.MAX_SAFE_INTEGER;
        const rb = rank.get(b.id) ?? Number.MAX_SAFE_INTEGER;
        return ra - rb;
      });
    }),
  createWatchlist: (name: string) => invoke<WatchlistSummary>("create_watchlist", { name }),
  renameWatchlist: (watchlistId: string, name: string) =>
    invoke<WatchlistSummary>("rename_watchlist", { watchlistId, name }),
  deleteWatchlist: (watchlistId: string) => invoke<void>("delete_watchlist", { watchlistId }).then(result => {
      clearScope(watchlistId);
      const order = readPlanOrder();
      if (order.includes(watchlistId)) writePlanOrder(order.filter(id => id !== watchlistId));
      return result;
    }),
  async reorderWatchlists(orderedIds: string[]): Promise<void> {
    writePlanOrder(orderedIds);
  },
  parseCourseCodes: (rawText: string) => invoke<ParsedCodesResult>("parse_course_codes", { rawText }),
  parseCourseCodesFromFile: (filePath: string) =>
    invoke<ParsedCodesResult>("parse_course_codes_from_file", { filePath }),
  addCodesToWatchlist: (watchlistId: string, codes: string[], notes?: Record<string, string>) =>
    invoke<WatchlistDetail>("add_codes_to_watchlist", { watchlistId, codes, ...(notes && { notes }) }),
  removeCodeFromWatchlist: (watchlistId: string, code: string) =>
    invoke<WatchlistDetail>("remove_code_from_watchlist", { watchlistId, code }).then(result => {
      clearScope(watchlistId, [code]);
      return result;
    }),
  removeCodesFromWatchlist: (watchlistId: string, codes: string[], expectedTermId?: string | null) =>
    invoke<WatchlistDetail>("remove_codes_from_watchlist", { watchlistId, codes, expectedTermId }).then(result => {
      clearScope(watchlistId, codes);
      return result;
    }),
  duplicateWatchlist: (sourceId: string, name: string) =>
    invoke<WatchlistSummary>("duplicate_watchlist", { sourceId, name }).then(result => {
      editScopes(data => {
        for (const key of Object.keys(data)) {
          if (key.startsWith(sourceId + ":")) data[result.id + key.slice(sourceId.length)] = structuredClone(data[key]);
        }
      });
      return result;
    }),
  saveTrialSnapshot: (watchlistId: string, overwrite?: boolean) =>
    invoke<TrialSnapshot>("save_trial_snapshot", {
      watchlistId, overwrite,
      scheduleTexts: Object.fromEntries(Object.entries(readLessonTimeOverrides()).map(([key, o]) => [key, o.scheduleText])),
    }),
  getTrialSnapshot: (watchlistId: string) =>
    invoke<TrialSnapshot | null>("get_trial_snapshot", { watchlistId }),
  deleteTrialSnapshot: (watchlistId: string) =>
    invoke<void>("delete_trial_snapshot", { watchlistId }),
  getLotteryAudit: (watchlistId: string) =>
    invoke<LotteryAuditState | null>("get_lottery_audit", { watchlistId }),
  saveLotteryAudit: (state: LotteryAuditState) =>
    invoke<LotteryAuditState>("save_lottery_audit", { state }),
  applyLotteryAuditToPlan: (watchlistId: string, options?: LotteryAuditOptions) =>
    invoke<LotteryAuditResult>("apply_lottery_audit_to_plan", { watchlistId, options }),
  getRushPlan: (watchlistId: string, termId?: string | null) =>
    invoke<RushPlanState>("get_rush_plan", { watchlistId, termId }),
  saveRushPlan: (state: RushPlanState, pickCode?: string) =>
    invoke<RushPlanState>("save_rush_plan", { state, pickCode }),
  getWatchlistDetail: (watchlistId: string) =>
    invoke<WatchlistDetail>("get_watchlist_detail", { watchlistId }),
  importFromJcourseList: (watchlistId: string, source: "enrolled" | "followed") =>
    invoke<ImportJCourseResult>("import_from_jcourse_list", { watchlistId, source }),

  // Sync & batch fetching
  syncWatchlistCodes: (watchlistId: string, codes: string[] | null, forceRefresh: boolean, _signal?: AbortSignal, _background?: boolean) =>
    invoke<SyncSummary>("sync_watchlist_codes", { watchlistId, codes, forceRefresh }),
  fetchReviewsForCourses: (courseIds: number[], forceRefresh: boolean, _signal?: AbortSignal) =>
    invoke<SyncSummary>("fetch_reviews_for_courses", { courseIds, forceRefresh }),
  cancelSync: (_jobId?: string) => invoke<void>("cancel_sync"),

  // Detail & on-demand search
  loadCourseReviewsPage: (courseId: number, page = 1, orderBy = "like_count", _signal?: AbortSignal) =>
    invoke<CourseReviewsPage>("load_course_reviews_page", { courseId, page, orderBy }),
  getCourseDetail: (courseId: number, forceRefresh = false, _signal?: AbortSignal) =>
    invoke<CourseDetailPayload>("get_course_detail", { courseId, forceRefresh }),
  searchCourses: (params: {
    query: string;
    department?: string | null;
    categories?: string[] | null;
    orderBy?: string | null;
    page?: number | null;
    pageSize?: number | null;
  }, _signal?: AbortSignal) =>
    invoke<SearchCoursesResult>("search_courses", {
      query: params.query,
      department: params.department ?? null,
      categories: params.categories ?? null,
      orderBy: params.orderBy ?? null,
      page: params.page ?? 1,
      pageSize: params.pageSize ?? null,
    }),
  searchTeachers: (query: string, page = 1, _signal?: AbortSignal) =>
    invoke<SearchTeachersResult>("search_teachers", { query, page }),
  getTeacherCourses: (teacherId: number, _signal?: AbortSignal) =>
    invoke<TeacherCoursesPayload>("get_teacher_courses", { teacherId }),

  // AI summaries & zero-API chat pack
  getCachedAiSummary: (scope: "course" | "compare", courseIds: number[]) =>
    invoke<AiSummaryRecord | null>("get_cached_ai_summary", {
      courseIds,
      comparison: scope === "compare",
    }),
  summarizeCourseAi: (requestId: string, courseId: number, forceRefresh = false, _signal?: AbortSignal) =>
    invoke<AiSummaryRecord>("summarize_course_ai", { requestId, courseId, forceRefresh }),
  compareCoursesAi: (requestId: string, courseIds: number[], forceRefresh = false, _signal?: AbortSignal) =>
    invoke<AiSummaryRecord>("compare_courses_ai", { requestId, courseIds, forceRefresh }),
  generateAiChatPack: (params: {
    courseIds: number[];
    title?: string | null;
    userPreference?: string | null;
    ensureReviews: boolean;
  }, _signal?: AbortSignal) =>
    invoke<AiChatPackResult>("generate_ai_chat_pack", {
      courseIds: params.courseIds,
      title: params.title ?? null,
      userPreference: params.userPreference ?? null,
      ensureReviews: params.ensureReviews,
    }),

  // Exports
  exportExcel: async (params: {
    filePath: string;
    watchlistId?: string | null;
    courseIds?: number[] | null;
  }): Promise<ExportResult> => {
    const planRows = params.watchlistId && !params.courseIds
      ? (await import("./planWorkbook.ts")).planRows(await api.getWatchlistSchedule(params.watchlistId))
      : [];
    return invoke<ExportResult>("export_excel", {
      planRows,
      filePath: params.filePath,
      watchlistId: params.watchlistId ?? null,
      courseIds: params.courseIds ?? null,
    });
  },
  exportCsv: (params: {
    filePath: string;
    watchlistId?: string | null;
    courseIds?: number[] | null;
  }) =>
    invoke<ExportResult>("export_csv", {
      filePath: params.filePath,
      watchlistId: params.watchlistId ?? null,
      courseIds: params.courseIds ?? null,
    }),
  exportMarkdownFile: (filePath: string, content: string) =>
    invoke<ExportResult>("export_markdown_file", { filePath, content }),

  // v0.2 Course+ Catalog, Weekly Schedule, Stars & JW Read-Only Window
  listCatalogSemesters: (forceRefresh = false, _signal?: AbortSignal) =>
    invoke<CatalogSemester[]>("list_catalog_semesters", { forceRefresh }),
  syncCatalogSemester: (termId: string, forceRefresh = false, _signal?: AbortSignal) =>
    invoke<CatalogSyncResult>("sync_catalog_semester", { termId, forceRefresh }),
  listCatalogGroups: (termId: string, query?: string | null) =>
    invoke<CatalogGroupOption[]>("list_catalog_groups", { termId, query: query ?? null }),
  queryCatalogLessons: (input: CatalogQueryInput) =>
    invoke<CatalogQueryResult>("query_catalog_lessons", { input }),
  importCatalogGroupToWatchlist: (params: {
    watchlistId: string;
    termId: string;
    groupName: string;
    includeLimitedElective: boolean;
    replaceExisting?: boolean;
  }) => invoke<WatchlistDetail>("import_catalog_group_to_watchlist", params),
  setWatchlistTerm: (watchlistId: string, termId: string | null, groupName: string | null) =>
    invoke<WatchlistSummary>("set_watchlist_term", { watchlistId, termId, groupName }),
  async applyJwImport({ watchlistId, preview, mode }: ApplyJwImportInput): Promise<ApplyJwImportResult> {
    if (!preview.termId?.trim()) throw new Error("未识别学期，请重新选择学期后导入。");
    const { termId, matchedCourses, blocks, selectedFromJw } = preview;
    const plans = await tauriApi.listWatchlists();
    const plan = mode === "new_plan" ? await tauriApi.createWatchlist(jwPlanName(preview, plans)) : plans.find(p => p.id === watchlistId);
    if (!plan) throw new Error("方案不存在");
    if (plan.termId && plan.termId !== termId) throw new Error("学期不同，请新建方案。");
    if (!plan.termId) await tauriApi.setWatchlistTerm(plan.id, termId, plan.groupName);
    const current = await tauriApi.getWatchlistSchedule(plan.id, termId);
    const picks = new Map(current.entries.map(e => [e.code, e.pickedJxbId]));
    const addedCodes = matchedCourses.map(c => c.code).filter(code => !picks.has(code));
    if (addedCodes.length) await tauriApi.addCodesToWatchlist(plan.id, addedCodes);
    editScopes(data => {
      const scope = data[plan.id + ":" + termId] ??= { ids: {}, blocks: [] };
      for (const c of matchedCourses) if (c.recommendedJxbIds.length) scope.ids[c.code] = c.recommendedJxbIds;
      scope.blocks = mergeJwBlocks(scope.blocks, blocks);
    });
    for (const { code, jxbId } of selectedFromJw) {
      if (picks.get(code)) continue;
      try {
        await tauriApi.setWatchlistPick(plan.id, code, termId, jxbId, null);
      } catch (error) {
        // A local choice made after the preview wins. Continue with other courses.
        if (!String(error).includes("已保留本地选择")) throw error;
      }
      picks.set(code, jxbId);
    }
    return { watchlistId: plan.id, addedCodes };
  },
  async restoreWatchlistCourses(watchlistId: string, termId: string, items: RemovedCourseSnapshot[]): Promise<WatchlistDetail> {
    const courses = items.map(item => ({ ...item, code: item.code.trim().toUpperCase() })).filter(c => c.code);
    const notes = Object.fromEntries(courses.map(c => [c.code, c.note ?? ""]));
    const detail = await tauriApi.addCodesToWatchlist(watchlistId, Object.keys(notes), notes);
    editScopes(data => {
      const scope = data[watchlistId + ":" + termId] ??= { ids: {}, blocks: [] };
      for (const c of courses) if (c.recommendedJxbIds?.length) scope.ids[c.code] = c.recommendedJxbIds;
    });
    for (const { code, pickedJxbId } of courses) {
      if (!pickedJxbId) continue;
      try {
        await tauriApi.setWatchlistPick(watchlistId, code, termId, pickedJxbId, null);
      } catch (error) {
        if (!String(error).includes("已保留本地选择")) throw error;
      }
    }
    return detail;
  },
  async restoreJwBlock(watchlistId: string, termId: string, block: BlockPlaceholder): Promise<void> {
    editScopes(data => {
      const scope = data[watchlistId + ":" + termId] ??= { ids: {}, blocks: [] };
      scope.blocks = mergeJwBlocks(scope.blocks, [block]);
    });
  },
  async removeJwBlock(watchlistId: string, termId: string, id: string) {
    editScopes(data => {
      const scope = data[watchlistId + ":" + termId];
      if (scope) scope.blocks = scope.blocks.filter(b => b.id !== id);
    });
  },
  getWatchlistSchedule: (watchlistId: string, termId?: string | null) =>
    invoke<WatchlistSchedulePayload>("get_watchlist_schedule", {
      watchlistId,
      termId: termId ?? null,
    }).then(payload => {
      const scope = readScopes()[watchlistId + ":" + payload.termId];
      if (scope) {
        payload.blockPlaceholders = scope.blocks;
        for (const entry of payload.entries) entry.recommendedJxbIds = scope.ids[entry.code];
      }
      return payload;
    }),
  toggleStarCourse: (courseId: number) => invoke<boolean>("toggle_star_course", { courseId }),
  applySchedulePicks: (watchlistId: string, termId: string, picks: Record<string, string>,
    expected: Record<string, string | null>, allowUnknown: boolean) =>
    invoke<void>("apply_schedule_picks", {
      watchlistId, termId, picks, expected, allowUnknown,
      recommendedIds: readScopes()[watchlistId + ":" + termId]?.ids ?? {},
      slotOverrides: Object.fromEntries(Object.values(readLessonTimeOverrides())
        .filter(o => o.termId === termId).map(o => [o.jxbId, o.slots])),
    }),
  setWatchlistPick: (watchlistId: string, code: string, termId: string, jxbId: string | null, expectedPick?: string | null) =>
    invoke<void>("set_watchlist_pick", { watchlistId, code, termId, jxbId, expectedPick: expectedPick === null ? "" : expectedPick }),
  openJwImportWindow: (url?: string | null) =>
    invoke<void>("open_jw_import_window", { url: url ?? null }),
  readJwImportWindow: () => invoke<void>("read_jw_import_window"),
  closeJwImportWindow: () => invoke<void>("close_jw_import_window"),

  // v0.3 Starred page, AI connection test & GitHub update check
  listStarredCourses: () => invoke<import("../types/ipc.ts").CourseItem[]>("list_starred_courses"),
  testAiConnection: (input: TestAiConnectionInput, _signal?: AbortSignal) =>
    invoke<TestAiConnectionResult>("test_ai_connection", { input }),
  checkForUpdates: () => invoke<UpdateCheckResult>("check_for_updates"),
};

const runtime: typeof tauriApi = isTauriRuntime() ? tauriApi : webApi;

// Whole-plan saves must reach IPC in edit order, even across panel remounts.
const rushWrites = new Map<string, Promise<void>>();
function queueRushWrite<T>(id: string, write: () => Promise<T>) {
  const result = (rushWrites.get(id) ?? Promise.resolve()).then(write);
  const tail = result.then(() => {}, () => {});
  rushWrites.set(id, tail);
  void tail.then(() => {
    if (rushWrites.get(id) === tail) rushWrites.delete(id);
  });
  return result;
}

export const api: typeof tauriApi = {
  ...runtime,
  async readSyncPlans() {
    await Promise.all(rushWrites.values());
    return runtime.readSyncPlans();
  },
  saveRushPlan: (state, pickCode) =>
    queueRushWrite(state.watchlistId, () => runtime.saveRushPlan(state, pickCode)),
  async getRushPlan(id, term) {
    await rushWrites.get(id);
    return runtime.getRushPlan(id, term);
  },
  saveTrialSnapshot: (id, overwrite) => queueRushWrite(id, () => runtime.saveTrialSnapshot(id, overwrite)),
  applyLotteryAuditToPlan: (id, options) => queueRushWrite(id, () => runtime.applyLotteryAuditToPlan(id, options)),
  async queryCatalogLessons(input) {
    const result = await runtime.queryCatalogLessons(input);
    return { ...result, items: reconcileAndApplyToLessons(input.termId, result.items) };
  },
  async getWatchlistSchedule(watchlistId, termId) {
    return applyOverridesToSchedule(await runtime.getWatchlistSchedule(watchlistId, termId));
  },
  async clearCache(scope) {
    const result = await runtime.clearCache(scope);
    if (scope === "all" && !clearLessonTimeOverrides()) throw new Error("无法清除本地教务时间校准。");
    return result;
  },
};

export function onSyncProgress(cb: (event: SyncProgressEvent) => void): Promise<UnlistenFn> {
  if (!isTauriRuntime()) {
    return Promise.resolve(onWebSyncProgress(cb));
  }
  return listen<SyncProgressEvent>("sync:progress", (e) => cb(e.payload));
}

export function onAiChunk(cb: (event: AiChunkEvent) => void): Promise<UnlistenFn> {
  if (!isTauriRuntime()) {
    return Promise.resolve(onWebAiChunk(cb));
  }
  return listen<AiChunkEvent>("ai:chunk", (e) => cb(e.payload));
}

export function onJwExtracted(cb: (event: JwExtractedEvent) => void): Promise<UnlistenFn> {
  if (!isTauriRuntime()) {
    return Promise.resolve(() => {});
  }
  return listen<JwExtractedEvent>("jw:extracted", (e) => cb(e.payload));
}

export async function copyTextSafe(text: string): Promise<void> {
  if (isTauriRuntime()) {
    try {
      await writeClipboardText(text);
      return;
    } catch {
      // fallback to browser clipboard
    }
  }
  try {
    await navigator.clipboard.writeText(text);
    return;
  } catch {
    // Fallback for Windows Edge / restricted clipboard contexts
    const area = document.createElement("textarea");
    area.value = text;
    area.setAttribute("readonly", "");
    area.style.position = "fixed";
    area.style.top = "-9999px";
    area.style.opacity = "0";
    document.body.appendChild(area);
    let ok = false;
    try {
      area.select();
      ok = document.execCommand("copy");
    } finally {
      area.remove();
    }
    if (!ok) throw new Error("无法复制到剪贴板，请手动复制。");
  }
}

export async function openExternalSafe(url: string): Promise<void> {
  if (isTauriRuntime()) {
    try {
      await openUrl(url);
      return;
    } catch {
      // fallback
    }
  }
  window.open(url, "_blank", "noopener,noreferrer");
}

export async function pickImportFile(): Promise<string | null> {
  if (!isTauriRuntime()) return null;
  const selected = await openDialog({
    multiple: false,
    title: "选择课表文件",
    filters: [{ name: "课表文件", extensions: ["xlsx", "xls", "csv", "txt"] }],
  });
  return typeof selected === "string" ? selected : null;
}

export async function pickSaveFile(
  defaultName: string,
  filterName: string,
  extensions: string[]
): Promise<string | null> {
  if (!isTauriRuntime()) {
    return defaultName;
  }
  const path = await saveDialog({
    defaultPath: defaultName,
    filters: [{ name: filterName, extensions }],
  });
  return typeof path === "string" ? path : null;
}
