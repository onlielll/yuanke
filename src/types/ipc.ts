export interface TeacherInfo {
  id: number;
  code: string;
  name: string;
  department: string;
  title: string;
}

export interface RatingInfo {
  count: number;
  avg: number;
  score: number;
  distribution: [number, number, number, number, number];
}

export interface CourseItem {
  id: number;
  code: string;
  name: string;
  credit: number;
  department: string;
  language: string;
  lastSemester: string;
  targetYears: string[];
  categories: string[];
  mainTeacher: TeacherInfo | null;
  rating: RatingInfo;
  moderatorRemark: string;
  summaryFetchedAt: string | null;
  detailFetchedAt: string | null;
  reviewsFetchedAt: string | null;
  cachedReviewCount: number;
  hasAiSummary: boolean;
  starred: boolean;
}

export interface ReviewItem {
  id: number;
  courseId: number;
  semester: string;
  score: string;
  rating: number;
  content: string;
  moderatorRemark: string;
  likeCount: number;
  dislikeCount: number;
  createdAt: string;
  updatedAt: string;
}

export interface TrendPoint {
  semester: string;
  avg: number;
  count: number;
}

export interface AiSummaryRecord {
  cacheKey: string;
  scopeKey: string;
  provider: string;
  model: string;
  sampleCount: number;
  content: string;
  createdAt: string;
  fromCache: boolean;
}

export interface CourseDetailPayload {
  reviewError?: string;
  course: CourseItem;
  reviews: ReviewItem[];
  trends: TrendPoint[];
  sameCodeCourses: CourseItem[];
  offeredSemesters: string[];
  aiSummary: AiSummaryRecord | null;
}

export interface KeyStatus {
  configured: boolean;
  fingerprint: string | null;
  storageBackend: "keychain" | "file_0600" | "localStorage" | "none";
}

export interface VerifyKeyResult {
  valid: boolean;
  userId: number | null;
  username: string | null;
  role: string | null;
  keyStatus: KeyStatus;
  message: string;
}

export interface AppStatus {
  jcourseKey: KeyStatus;
  username: string | null;
  role: string | null;
  aiPrivacyAccepted: boolean;
  rateLimitHits: number;
}

export type AiProviderId = "deepseek" | "gemini" | "custom";

export interface AiProviderSettingView {
  provider: AiProviderId;
  label: string;
  baseUrl: string;
  model: string;
  keyStatus: KeyStatus;
}

export interface AiConfigView {
  activeProvider: AiProviderId;
  providers: AiProviderSettingView[];
  aiPrivacyAccepted: boolean;
}

export interface SaveAiConfigInput {
  activeProvider: AiProviderId;
  provider: AiProviderId;
  baseUrl: string;
  model: string;
  apiKey?: string | null;
  aiPrivacyAccepted?: boolean | null;
}

export interface CacheStats {
  courseCount: number;
  reviewCount: number;
  aiSummaryCount: number;
  watchlistCount: number;
  dbSizeBytes: number;
}

export interface WatchlistSummary {
  id: string;
  name: string;
  codeCount: number;
  courseCount: number;
  termId: string | null;
  groupName: string;
  createdAt: string;
  updatedAt: string;
}

export interface WatchlistCodeGroup {
  code: string;
  note: string;
  addedAt: string;
  courseName: string | null;
  credit: number | null;
  department: string | null;
  courses: CourseItem[];
  bestScore: number | null;
  avgScore: number | null;
  totalReviews: number;
  synced: boolean;
}

export interface WatchlistDetail {
  id: string;
  name: string;
  termId: string | null;
  groupName: string;
  groups: WatchlistCodeGroup[];
  totalCodes: number;
  totalCourses: number;
  syncedCodes: number;
}

export interface ParsedCodesResult {
  codes: string[];
  rawCount: number;
}

export interface ImportJCourseResult {
  source: string;
  importedCodes: string[];
  importedCourses: number;
  watchlist: WatchlistDetail;
}

export interface SyncSummary {
  jobId: string;
  processed: number;
  total: number;
  skippedCached: number;
  failed: number;
  cancelled: boolean;
  pausedByRateLimit: boolean;
  errorMessage: string | null;
}

export interface SyncProgressEvent {
  jobId: string;
  phase: "codes" | "reviews" | "idle";
  current: number;
  total: number;
  label: string;
  status: "running" | "done" | "cancelled" | "paused_rate_limit" | "error";
  message: string | null;
}

export interface SearchCoursesResult {
  items: CourseItem[];
  total: number;
  page: number;
  pageSize: number;
}

export interface SearchTeachersResult {
  items: TeacherInfo[];
  total: number;
  page: number;
  pageSize: number;
}

export interface TeacherCoursesPayload {
  teacher: TeacherInfo;
  courses: CourseItem[];
}

export interface AiChunkEvent {
  requestId: string;
  delta: string;
  done: boolean;
  error: string | null;
}

export interface AiChatPackResult {
  markdown: string;
  charCount: number;
  estimatedTokens: number;
  courseCount: number;
  reviewCount: number;
  missingReviewCourseIds: number[];
}

export interface ExportResult {
  filePath: string;
  rowCount: number;
  format: "xlsx" | "csv" | "md";
}

// ---------- v0.2 Course+ Catalog, Weekly Schedule & JW Import ----------

export interface TimeSlot {
  day: number; // 1 = Mon .. 7 = Sun
  startPeriod: number; // 1..14
  endPeriod: number; // 1..14
  weeksText: string;
  weekMask: number;
  location: string;
}

export interface CatalogSemester {
  installedUpdatedAt: string;
  termId: string;
  year: string;
  semester: string;
  updatedAt: string;
  firstDay: string;
  fetchedAt: string | null;
  lessonCount: number;
  cached: boolean;
  offline?: boolean;
}

export interface CatalogSyncResult {
  fetchedAt: string | null;
  termId: string;
  lessonCount: number;
  courseCodeCount: number;
  groupCount: number;
  updatedAt: string;
}

export interface CatalogGroupOption {
  name: string;
  lessonCount: number;
  courseCount: number;
}

export interface CatalogLesson {
  termId: string;
  jxbId: string;
  jxbmc: string;
  code: string;
  name: string;
  credit: number;
  department: string;
  mainTeacher: string;
  mainTeacherId?: number | null;
  mainTeacherCode?: string;
  teachers: string;
  scheduleText: string;
  timeSlots: TimeSlot[];
  location: string;
  campus: string;
  jxbzc: string;
  courseNature: string;
  note: string;
  enrolledCount: number;
  capacity: number;
}

export interface CatalogQueryInput {
  termId: string;
  groupName?: string | null;
  query?: string | null;
  nature?: string | null;
  onlyRequired?: boolean | null;
  code?: string | null;
  limit?: number | null;
  offset?: number | null;
}

export interface CatalogQueryResult {
  items: CatalogLesson[];
  total: number;
}

export interface OfferedClassView {
  lesson: CatalogLesson;
  matchedCourse: CourseItem | null;
  picked: boolean;
  conflictsWith: string[];
}

export interface ScheduleCourseEntry {
  code: string;
  courseName: string;
  credit: number;
  department: string;
  courseNature: string;
  pickedJxbId: string | null;
  offeredClasses: OfferedClassView[];
  allCachedCourses: CourseItem[];
  bestOfferedScore: number | null;
  totalReviews: number;
}

export interface WatchlistSchedulePayload {
  watchlistId: string;
  termId: string;
  termUpdatedAt: string;
  groupName: string;
  catalogSynced: boolean;
  entries: ScheduleCourseEntry[];
}

export interface JwExtractedEvent {
  url: string;
  pageTitle: string;
  codes: string[];
  isNotSelectionPeriod: boolean;
  snippet: string;
  error: string | null;
}

// ---------- v0.3 AI Connection Test & GitHub Update Check ----------

export interface TestAiConnectionInput {
  provider: AiProviderId;
  baseUrl: string;
  model: string;
  apiKey?: string | null;
}

export interface TestAiConnectionResult {
  ok: boolean;
  latencyMs: number;
  message: string;
}

export interface UpdateCheckResult {
  currentVersion: string;
  latestVersion: string;
  hasUpdate: boolean;
  releaseUrl: string;
  releaseNotes: string;
  publishedAt: string | null;
  message: string;
}

/** Stable identity is optional only when importing older sync tokens. */
export interface SyncPlanInput {
  id?: string;
  name: string;
  termId: string;
  groupName: string;
  codes: string[];
}

export interface RawSyncPlan extends SyncPlanInput {
  id: string;
  picks: Record<string, Record<string, string>>;
}

export interface SyncPlanTarget {
  id: string;
  termId: string;
}
