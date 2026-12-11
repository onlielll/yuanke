import { invoke } from "@tauri-apps/api/core";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";
import { open as openDialog, save as saveDialog } from "@tauri-apps/plugin-dialog";
import { openUrl } from "@tauri-apps/plugin-opener";
import { writeText as writeClipboardText } from "@tauri-apps/plugin-clipboard-manager";
import type {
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
} from "@/types/ipc";
import {
  getWebReviewApiBaseUrl,
  getWebWorkerBaseUrl,
  onWebAiChunk,
  onWebSyncProgress,
  setWebReviewApiBaseUrl,
  setWebWorkerBaseUrl,
  webApi,
} from "@/lib/webApi";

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

const tauriApi = {
  // Auth, secrets & settings
  getAppStatus: () => invoke<AppStatus>("get_app_status"),
  saveJcourseKey: (apiKey: string, _signal?: AbortSignal) => invoke<VerifyKeyResult>("save_jcourse_key", { apiKey }),
  verifyJcourseKey: (_signal?: AbortSignal) => invoke<VerifyKeyResult>("verify_jcourse_key"),
  deleteJcourseKey: () => invoke<void>("delete_jcourse_key"),
  getAiConfig: () => invoke<AiConfigView>("get_ai_config"),
  saveAiConfig: (config: SaveAiConfigInput) => invoke<AiConfigView>("save_ai_config", { config }),
  deleteAiKey: (provider: AiProviderId) => invoke<AiConfigView>("delete_ai_key", { provider }),
  getCacheStats: () => invoke<CacheStats>("get_cache_stats"),
  clearCache: (scope: "reviews" | "ai" | "all") => invoke<CacheStats>("clear_cache", { scope }),

  readSyncPlans: () => invoke<RawSyncPlan[]>("read_sync_plans"),
  readStarIds: () => invoke<number[]>("read_star_ids"),
  addStar: (courseId: number) => invoke<boolean>("add_star", { courseId }),
  mergeSyncPlan: (input: SyncPlanInput) => invoke<SyncPlanTarget>("merge_sync_plan", { input }),

  // Watchlists & import
  listWatchlists: () => invoke<WatchlistSummary[]>("list_watchlists"),
  createWatchlist: (name: string) => invoke<WatchlistSummary>("create_watchlist", { name }),
  renameWatchlist: (watchlistId: string, name: string) =>
    invoke<WatchlistSummary>("rename_watchlist", { watchlistId, name }),
  deleteWatchlist: (watchlistId: string) => invoke<void>("delete_watchlist", { watchlistId }),
  parseCourseCodes: (rawText: string) => invoke<ParsedCodesResult>("parse_course_codes", { rawText }),
  parseCourseCodesFromFile: (filePath: string) =>
    invoke<ParsedCodesResult>("parse_course_codes_from_file", { filePath }),
  addCodesToWatchlist: (watchlistId: string, codes: string[]) =>
    invoke<WatchlistDetail>("add_codes_to_watchlist", { watchlistId, codes }),
  removeCodeFromWatchlist: (watchlistId: string, code: string) =>
    invoke<WatchlistDetail>("remove_code_from_watchlist", { watchlistId, code }),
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
  exportExcel: (params: {
    filePath: string;
    watchlistId?: string | null;
    courseIds?: number[] | null;
  }) =>
    invoke<ExportResult>("export_excel", {
      filePath: params.filePath,
      watchlistId: params.watchlistId ?? null,
      courseIds: params.courseIds ?? null,
    }),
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
  getWatchlistSchedule: (watchlistId: string, termId?: string | null) =>
    invoke<WatchlistSchedulePayload>("get_watchlist_schedule", {
      watchlistId,
      termId: termId ?? null,
    }),
  toggleStarCourse: (courseId: number) => invoke<boolean>("toggle_star_course", { courseId }),
  applySchedulePicks: (watchlistId: string, termId: string, picks: Record<string, string>,
    expected: Record<string, string | null>, allowUnknown: boolean) =>
    invoke<void>("apply_schedule_picks", { watchlistId, termId, picks, expected, allowUnknown }),
  setWatchlistPick: (watchlistId: string, code: string, termId: string, jxbId: string | null) =>
    invoke<void>("set_watchlist_pick", { watchlistId, code, termId, jxbId }),
  openJwImportWindow: (url?: string | null) =>
    invoke<void>("open_jw_import_window", { url: url ?? null }),
  readJwImportWindow: () => invoke<void>("read_jw_import_window"),
  closeJwImportWindow: () => invoke<void>("close_jw_import_window"),

  // v0.3 Starred page, AI connection test & GitHub update check
  listStarredCourses: () => invoke<import("@/types/ipc").CourseItem[]>("list_starred_courses"),
  testAiConnection: (input: TestAiConnectionInput, _signal?: AbortSignal) =>
    invoke<TestAiConnectionResult>("test_ai_connection", { input }),
  checkForUpdates: () => invoke<UpdateCheckResult>("check_for_updates"),
};

export const api: typeof tauriApi = isTauriRuntime() ? tauriApi : webApi;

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
    area.select();
    const ok = document.execCommand("copy");
    area.remove();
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
