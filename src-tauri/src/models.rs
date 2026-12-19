use serde::{Deserialize, Serialize};
use serde_json::Value;

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TeacherInfo {
    pub id: i64,
    pub code: String,
    pub name: String,
    pub department: String,
    pub title: String,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RatingInfo {
    pub count: i64,
    pub avg: f64,
    pub score: f64,
    pub distribution: [i64; 5],
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CourseItem {
    pub id: i64,
    pub code: String,
    pub name: String,
    pub credit: f64,
    pub department: String,
    pub language: String,
    pub last_semester: String,
    pub target_years: Vec<String>,
    pub categories: Vec<String>,
    pub main_teacher: Option<TeacherInfo>,
    pub rating: RatingInfo,
    pub moderator_remark: String,
    pub summary_fetched_at: Option<String>,
    pub detail_fetched_at: Option<String>,
    pub reviews_fetched_at: Option<String>,
    pub cached_review_count: i64,
    pub has_ai_summary: bool,
    #[serde(default)]
    pub starred: bool,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ReviewItem {
    pub id: i64,
    pub course_id: i64,
    pub semester: String,
    pub score: String,
    pub rating: i64,
    pub content: String,
    pub moderator_remark: String,
    pub like_count: i64,
    pub dislike_count: i64,
    pub created_at: String,
    pub updated_at: String,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TrendPoint {
    pub semester: String,
    pub avg: f64,
    pub count: i64,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AiSummaryRecord {
    pub cache_key: String,
    pub scope_key: String,
    pub provider: String,
    pub model: String,
    pub sample_count: i64,
    pub content: String,
    pub created_at: String,
    pub from_cache: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub is_stale: Option<bool>,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CourseDetailPayload {
    pub course: CourseItem,
    pub reviews: Vec<ReviewItem>,
    pub trends: Vec<TrendPoint>,
    pub same_code_courses: Vec<CourseItem>,
    #[serde(default)]
    pub same_teacher_courses: Vec<CourseItem>,
    pub offered_semesters: Vec<String>,
    pub ai_summary: Option<AiSummaryRecord>,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct KeyStatus {
    pub configured: bool,
    pub fingerprint: Option<String>,
    pub storage_backend: StorageBackend,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VerifyKeyResult {
    pub valid: bool,
    pub user_id: Option<i64>,
    pub username: Option<String>,
    pub role: Option<String>,
    pub key_status: KeyStatus,
    pub message: String,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AppStatus {
    pub jcourse_key: KeyStatus,
    pub username: Option<String>,
    pub role: Option<String>,
    pub ai_privacy_accepted: bool,
    pub rate_limit_hits: i64,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AiProviderSettingView {
    pub provider: Provider,
    pub label: String,
    pub base_url: String,
    pub model: String,
    pub key_status: KeyStatus,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AiConfigView {
    pub active_provider: Provider,
    pub providers: Vec<AiProviderSettingView>,
    pub ai_privacy_accepted: bool,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SaveAiConfigInput {
    pub active_provider: Provider,
    pub provider: Provider,
    pub base_url: String,
    pub model: String,
    pub api_key: Option<String>,
    pub ai_privacy_accepted: Option<bool>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TestAiConnectionInput {
    pub provider: Provider,
    pub base_url: String,
    pub model: String,
    pub api_key: Option<String>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TestAiConnectionResult {
    pub ok: bool,
    pub latency_ms: u64,
    pub message: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdateCheckResult {
    pub current_version: String,
    pub latest_version: String,
    pub has_update: bool,
    pub release_url: String,
    pub release_notes: String,
    pub published_at: Option<String>,
    pub message: String,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CacheStats {
    pub course_count: i64,
    pub review_count: i64,
    pub ai_summary_count: i64,
    pub watchlist_count: i64,
    pub db_size_bytes: i64,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WatchlistSummary {
    pub id: String,
    pub name: String,
    pub code_count: i64,
    pub course_count: i64,
    #[serde(default)]
    pub term_id: String,
    #[serde(default)]
    pub group_name: String,
    pub created_at: String,
    pub updated_at: String,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WatchlistCodeGroup {
    pub code: String,
    pub note: String,
    pub added_at: String,
    pub course_name: Option<String>,
    pub credit: Option<f64>,
    pub department: Option<String>,
    pub courses: Vec<CourseItem>,
    pub best_score: Option<f64>,
    pub avg_score: Option<f64>,
    pub total_reviews: i64,
    pub synced: bool,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WatchlistDetail {
    pub id: String,
    pub name: String,
    #[serde(default)]
    pub term_id: String,
    #[serde(default)]
    pub group_name: String,
    pub groups: Vec<WatchlistCodeGroup>,
    pub total_codes: i64,
    pub total_courses: i64,
    pub synced_codes: i64,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ParsedCodesResult {
    pub codes: Vec<String>,
    pub raw_count: i64,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ImportJCourseResult {
    pub source: String,
    pub imported_codes: Vec<String>,
    pub imported_courses: i64,
    pub watchlist: WatchlistDetail,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SyncSummary {
    pub job_id: String,
    pub processed: i64,
    pub total: i64,
    pub skipped_cached: i64,
    pub failed: i64,
    pub cancelled: bool,
    pub paused_by_rate_limit: bool,
    pub error_message: Option<String>,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SyncProgressEvent {
    pub job_id: String,
    pub phase: SyncPhase,
    pub current: i64,
    pub total: i64,
    pub label: String,
    pub status: SyncStatus,
    pub message: Option<String>,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SearchCoursesResult {
    pub items: Vec<CourseItem>,
    pub total: i64,
    pub page: i64,
    pub page_size: i64,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SearchTeachersResult {
    pub items: Vec<TeacherInfo>,
    pub total: i64,
    pub page: i64,
    pub page_size: i64,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TeacherCoursesPayload {
    pub teacher: TeacherInfo,
    pub courses: Vec<CourseItem>,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AiChunkEvent {
    pub request_id: String,
    pub delta: String,
    pub done: bool,
    pub error: Option<String>,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AiChatPackResult {
    pub markdown: String,
    pub char_count: i64,
    pub estimated_tokens: i64,
    pub course_count: i64,
    pub review_count: i64,
    pub missing_review_course_ids: Vec<i64>,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExportResult {
    pub file_path: String,
    pub row_count: i64,
    pub format: ExportFormat,
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TimeSlot {
    pub day: u8,
    pub start_period: u8,
    pub end_period: u8,
    pub weeks_text: String,
    pub week_mask: u32,
    pub location: String,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CatalogSemester {
    pub term_id: String,
    pub year: String,
    pub semester: String,
    pub updated_at: String,
    pub installed_updated_at: String,
    pub first_day: String,
    pub fetched_at: Option<String>,
    pub lesson_count: i64,
    pub cached: bool,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CatalogSyncResult {
    pub fetched_at: Option<String>,
    pub term_id: String,
    pub lesson_count: i64,
    pub course_code_count: i64,
    pub group_count: i64,
    pub updated_at: String,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CatalogGroupOption {
    pub name: String,
    pub lesson_count: i64,
    pub course_count: i64,
    pub required_course_count: i64,
    pub required_and_limited_course_count: i64,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CatalogLesson {
    pub term_id: String,
    pub jxb_id: String,
    pub jxbmc: String,
    pub code: String,
    pub name: String,
    pub credit: f64,
    pub department: String,
    pub main_teacher: String,
    pub main_teacher_id: Option<i64>,
    #[serde(default)]
    pub main_teacher_code: String,
    pub teachers: String,
    pub schedule_text: String,
    pub time_slots: Vec<TimeSlot>,
    pub location: String,
    pub campus: String,
    pub jxbzc: String,
    pub course_nature: String,
    pub note: String,
    pub enrolled_count: i64,
    pub capacity: i64,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CatalogQueryInput {
    pub term_id: String,
    pub group_name: Option<String>,
    pub query: Option<String>,
    pub nature: Option<String>,
    pub only_required: Option<bool>,
    pub code: Option<String>,
    pub limit: Option<i64>,
    pub offset: Option<i64>,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CatalogQueryResult {
    pub items: Vec<CatalogLesson>,
    pub total: i64,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OfferedClassView {
    pub lesson: CatalogLesson,
    pub matched_course: Option<CourseItem>,
    pub picked: bool,
    pub conflicts_with: Vec<String>,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ScheduleCourseEntry {
    pub code: String,
    pub course_name: String,
    pub credit: f64,
    pub department: String,
    pub course_nature: String,
    pub picked_jxb_id: Option<String>,
    pub offered_classes: Vec<OfferedClassView>,
    pub all_cached_courses: Vec<CourseItem>,
    pub best_offered_score: Option<f64>,
    pub total_reviews: i64,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WatchlistSchedulePayload {
    pub watchlist_id: String,
    pub term_id: String,
    pub term_updated_at: String,
    pub group_name: String,
    pub catalog_synced: bool,
    pub entries: Vec<ScheduleCourseEntry>,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct JwExtractedEvent {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub structured_json: Option<String>,
    pub url: String,
    pub page_title: String,
    pub codes: Vec<String>,
    pub is_not_selection_period: bool,
    pub snippet: String,
    pub error: Option<String>,
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Provider {
    #[default]
    Deepseek,
    Gemini,
    Custom,
}

impl Provider {
    pub const ALL: [Self; 3] = [Self::Deepseek, Self::Gemini, Self::Custom];

    pub fn id(self) -> &'static str {
        match self {
            Self::Deepseek => "deepseek",
            Self::Gemini => "gemini",
            Self::Custom => "custom",
        }
    }

    pub fn from_id(id: &str) -> Option<Self> {
        match id {
            "deepseek" => Some(Self::Deepseek),
            "gemini" => Some(Self::Gemini),
            "custom" => Some(Self::Custom),
            _ => None,
        }
    }

    pub fn label(self) -> &'static str {
        match self {
            Self::Deepseek => "DeepSeek",
            Self::Gemini => "Gemini",
            Self::Custom => "自定义",
        }
    }
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum StorageBackend {
    Keychain,
    #[serde(rename = "file_0600")]
    File0600,
    #[default]
    None,
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SyncPhase {
    Codes,
    Reviews,
    #[default]
    Idle,
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SyncStatus {
    #[default]
    Running,
    Done,
    Cancelled,
    PausedRateLimit,
    Error,
}

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ExportFormat {
    #[default]
    Xlsx,
    Csv,
    Md,
}

#[derive(Deserialize)]
pub struct AuthUser {
    pub id: i64,
    pub username: String,
    pub role: String,
}

#[derive(Clone, Deserialize, Serialize)]
pub struct TeacherApiItem {
    pub id: i64,
    pub name: String,
    #[serde(default)]
    pub code: Option<String>,
    #[serde(default)]
    pub department: Option<String>,
    #[serde(default)]
    pub title: Option<String>,
}

impl From<TeacherApiItem> for TeacherInfo {
    fn from(teacher: TeacherApiItem) -> Self {
        Self {
            id: teacher.id,
            name: crate::parser::repair_teacher_name(teacher.name),
            code: teacher.code.unwrap_or_default(),
            department: teacher.department.unwrap_or_default(),
            title: teacher.title.unwrap_or_default(),
        }
    }
}

#[derive(Deserialize, Serialize)]
pub struct RatingApi {
    #[serde(default)]
    pub count: Option<i64>,
    #[serde(default)]
    pub avg: Option<f64>,
    #[serde(default)]
    pub score: Option<f64>,
    #[serde(default)]
    pub distribution: Option<Vec<i64>>,
}

impl From<RatingApi> for RatingInfo {
    fn from(rating: RatingApi) -> Self {
        let mut distribution = [0; 5];
        for (slot, count) in distribution
            .iter_mut()
            .zip(rating.distribution.unwrap_or_default())
        {
            *slot = count;
        }
        Self {
            count: rating.count.unwrap_or_default(),
            avg: rating.avg.unwrap_or_default(),
            score: rating.score.unwrap_or_default(),
            distribution,
        }
    }
}

#[derive(Deserialize, Serialize)]
pub struct CourseApiItem {
    pub id: i64,
    pub code: String,
    pub name: String,
    #[serde(default)]
    pub credit: Option<f64>,
    #[serde(default)]
    pub department: Option<String>,
    #[serde(default)]
    pub language: Option<String>,
    #[serde(default)]
    pub last_semester: Option<String>,
    #[serde(default)]
    pub target_years: Option<Vec<String>>,
    #[serde(default)]
    pub categories: Option<Vec<String>>,
    #[serde(default)]
    pub main_teacher: Option<TeacherApiItem>,
    #[serde(default)]
    pub rating: Option<RatingApi>,
    #[serde(default)]
    pub moderator_remark: Option<String>,
    #[serde(default)]
    pub offered_courses: Option<Vec<Value>>,
    #[serde(default)]
    pub same_code_courses: Option<Vec<CourseApiItem>>,
    #[serde(default)]
    pub same_teacher_courses: Option<Vec<CourseApiItem>>,
    #[serde(default)]
    pub notification_level: Option<i64>,
}

#[derive(Deserialize)]
pub struct ReviewApiItem {
    pub id: i64,
    pub course_id: i64,
    #[serde(default)]
    pub semester: Option<String>,
    #[serde(default)]
    pub score: Option<String>,
    pub rating: i64,
    pub content: String,
    #[serde(default)]
    pub moderator_remark: Option<String>,
    #[serde(default)]
    pub vote: Option<VoteApi>,
    pub created_at: String,
    pub updated_at: String,
}

#[derive(Deserialize, Default)]
pub struct VoteApi {
    #[serde(default)]
    pub like_count: Option<i64>,
    #[serde(default)]
    pub dislike_count: Option<i64>,
}

impl From<ReviewApiItem> for ReviewItem {
    fn from(review: ReviewApiItem) -> Self {
        let vote = review.vote.unwrap_or_default();
        Self {
            id: review.id,
            course_id: review.course_id,
            semester: review.semester.unwrap_or_default(),
            score: review.score.unwrap_or_default(),
            rating: review.rating,
            content: review.content,
            moderator_remark: review.moderator_remark.unwrap_or_default(),
            like_count: vote.like_count.unwrap_or_default(),
            dislike_count: vote.dislike_count.unwrap_or_default(),
            created_at: review.created_at,
            updated_at: review.updated_at,
        }
    }
}

#[derive(Deserialize)]
pub struct TrendApiPoint {
    pub semester: String,
    #[serde(alias = "average", alias = "rating_avg")]
    pub avg: f64,
    pub count: i64,
}

#[derive(Deserialize)]
#[serde(bound(deserialize = "T: Deserialize<'de>"))]
pub struct Page<T> {
    pub items: Vec<T>,
    #[serde(default)]
    pub total: Option<i64>,
    #[serde(default)]
    pub page: Option<i64>,
    #[serde(default)]
    pub page_size: Option<i64>,
}

#[derive(Deserialize)]
#[serde(untagged)]
#[serde(bound(deserialize = "T: Deserialize<'de>"))]
pub enum Items<T> {
    Bare(Vec<T>),
    Wrapped(Page<T>),
}

impl<T> Items<T> {
    pub fn into_page(self) -> Page<T> {
        match self {
            Self::Bare(items) => Page {
                items,
                total: None,
                page: None,
                page_size: None,
            },
            Self::Wrapped(page) => page,
        }
    }
}

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SyncPlanInput {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub rush_plan: Option<RushPlanState>,
    pub id: Option<String>,
    pub name: String,
    pub term_id: String,
    pub group_name: String,
    pub codes: Vec<String>,
}

#[derive(Serialize)]
pub struct RawSyncPlan {
    #[serde(rename = "localId")]
    pub local_id: String,
    #[serde(flatten)]
    pub plan: SyncPlanInput,
    pub picks: std::collections::BTreeMap<String, std::collections::BTreeMap<String, String>>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SyncPlanTarget {
    pub id: String,
    pub term_id: String,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "lowercase")]
pub enum LotteryAuditStatus {
    Unreviewed,
    Matched,
    Switched,
    Dropped,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TrialSnapshotEntry {
    pub code: String,
    pub course_name: String,
    pub picked_jxb_id: Option<String>,
    pub teacher: String,
    pub schedule_text: String,
    pub backup_jxb_ids: Vec<String>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TrialSnapshot {
    pub watchlist_id: String,
    pub term_id: String,
    pub saved_at: String,
    pub entries: Vec<TrialSnapshotEntry>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LotteryAuditItem {
    pub status: LotteryAuditStatus,
    pub actual_jxb_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub note: Option<String>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LotteryAuditState {
    pub watchlist_id: String,
    pub term_id: String,
    pub updated_at: String,
    pub items: std::collections::BTreeMap<String, LotteryAuditItem>,
    pub extra_codes: Vec<String>,
}

#[derive(Clone, Debug, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct RushPlanState {
    pub watchlist_id: String,
    pub term_id: String,
    pub course_order: Vec<String>,
    pub class_ranks: std::collections::BTreeMap<String, Vec<String>>,
    pub locked_codes: Vec<String>,
    pub done_codes: Vec<String>,
    #[serde(default)]
    pub excluded_codes: Vec<String>,
    pub updated_at: String,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LotteryAuditOptions {
    pub add_dropped_to_rush: Option<bool>,
    #[serde(default)]
    pub audit: Option<LotteryAuditState>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LotteryAuditResult {
    pub detail: WatchlistDetail,
    pub switched_count: usize,
    pub added_extra_count: usize,
    pub added_to_rush_count: usize,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CourseReviewsPage {
    pub items: Vec<ReviewItem>,
    pub page: i64,
    pub page_size: i64,
    pub total: i64,
}
