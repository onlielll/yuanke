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
  isStale?: boolean;
  contentFingerprint?: string;
}

export interface CourseDetailPayload {
  reviewError?: string;
  course: CourseItem;
  reviews: ReviewItem[];
  trends: TrendPoint[];
  sameCodeCourses: CourseItem[];
  sameTeacherCourses?: CourseItem[];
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
  requiredCourseCount?: number;
  requiredAndLimitedCourseCount?: number;
}

export interface CatalogLesson {
  catalogTime?: Pick<CatalogLesson, "timeSlots" | "scheduleText">;
  timeOverridden?: boolean;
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
  timeOverridden?: boolean;
  lesson: CatalogLesson;
  matchedCourse: CourseItem | null;
  picked: boolean;
  conflictsWith: string[];
}

export interface ScheduleCourseEntry {
  recommendedJxbIds?: string[];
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
  blockPlaceholders?: BlockPlaceholder[];
  watchlistId: string;
  termId: string;
  termUpdatedAt: string;
  groupName: string;
  catalogSynced: boolean;
  entries: ScheduleCourseEntry[];
}

export interface RemovedCourseSnapshot {
  code: string;
  note?: string;
  pickedJxbId?: string | null;
  recommendedJxbIds?: string[];
}

export interface JwExtractedEvent {
  structuredJson?: string | null;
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
  rushPlan?: Omit<RushPlanState, "watchlistId" | "termId" | "updatedAt">;
  recommendedJxbIds?: Record<string, string[]>;
  blockPlaceholders?: BlockPlaceholder[];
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
  scopeWriteFailed?: boolean;
  id: string;
  termId: string;
}

export interface TrialSnapshotEntry {
  code: string;
  courseName: string;
  pickedJxbId: string | null;
  teacher: string;
  scheduleText: string;
  backupJxbIds: string[];
}

export interface TrialSnapshot {
  watchlistId: string;
  termId: string;
  savedAt: string;
  entries: TrialSnapshotEntry[];
}

export type LotteryAuditStatus = "unreviewed" | "matched" | "switched" | "dropped";

export interface LotteryAuditState {
  watchlistId: string;
  termId: string;
  updatedAt: string;
  items: Record<string, { status: LotteryAuditStatus; actualJxbId?: string | null; note?: string }>;
  extraCodes: string[];
}

export interface RushPlanState {
  watchlistId: string;
  termId: string;
  courseOrder: string[];
  classRanks: Record<string, string[]>;
  lockedCodes: string[];
  doneCodes: string[];
  excludedCodes?: string[];
  updatedAt: string;
}

export interface LotteryAuditOptions {
  addDroppedToRush?: boolean;
  audit?: LotteryAuditState;
}

export interface LotteryAuditResult {
  detail: WatchlistDetail;
  switchedCount: number;
  addedExtraCount: number;
  addedToRushCount: number;
}

export interface CourseReviewsPage {
  items: ReviewItem[];
  page: number;
  pageSize: number;
  total: number;
}

export interface BlockPlaceholder extends Omit<TimeSlot, "location"> {
  id: string;
  title: string;
  codePrefix: string;
}

export interface JwCourse {
  code: string;
  courseName: string;
  recommendedJxbIds: string[];
  matchedLessonCount: number;
}

export interface JwSelection {
  code: string;
  jxbId: string;
  statusLabel: string;
}

export interface JwTimeDiff {
  previousOverride?: string;
  restoreCatalog?: boolean;
  code: string;
  courseName: string;
  jxbId: string;
  jxbmc: string;
  teacher: string;
  oldScheduleText: string;
  newScheduleText: string;
  newSlots: TimeSlot[];
}

export interface JwImportPreview {
  timeDiffs: JwTimeDiff[];
  skippedTimes: string[];
  termId: string;
  termLabel: string;
  source: "recommended_selection_grid" | "personal_timetable";
  sourceLabel: string;
  phase: string;
  isPartialCopy: boolean;
  partialReason: string;
  matchedCourses: JwCourse[];
  selectedFromJw: JwSelection[];
  blocks: BlockPlaceholder[];
  unmatchedItems: string[];
  toAddCourses: JwCourse[];
  toCalibrateCourses: JwCourse[];
  keptExistingCourses: string[];
  outOfRecommendationPicks: string[];
  autoPickPreview: JwSelection[];
  preservedPicks: string[];
  courseNamesByCode?: Record<string, string>;
}

export interface ApplyJwImportInput {
  watchlistId: string;
  mode?: "calibrate" | "new_plan";
  preview: JwImportPreview;
}

export interface ApplyJwImportResult {
  watchlistId: string;
  addedCodes: string[];
}
