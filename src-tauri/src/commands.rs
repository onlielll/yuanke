use crate::{
    ai::{self, AiSettings, ProviderSettings},
    api_client::{http_client, response_json, ApiClient, ApiSession, CourseQuery, PAGE_SIZE},
    catalog::{self, validate_term_id, CatalogClient},
    db::{CourseData, Db},
    error::{AppError, Result as AppResult},
    export, jw_window,
    models::*,
    parser::{self, is_course_code, normalize_code},
    rate_limiter::RateLimiter,
    secrets::{Secret, Secrets},
};
use chrono::{DateTime, Duration as ChronoDuration, Utc};
use reqwest::{StatusCode, Url};
use serde::{Deserialize, Serialize};
use std::{
    collections::{BTreeMap, BTreeSet},
    future::Future,
    path::{Path, PathBuf},
    sync::{atomic::Ordering, Mutex},
    time::Duration,
};
use tauri::{AppHandle, Emitter, State};
use tokio::sync::Mutex as AsyncMutex;
use uuid::Uuid;

const AI_CONFIG: &str = "ai_config";
const IDENTITY: &str = "jcourse_identity";

#[derive(Serialize, Deserialize)]
struct Identity {
    fingerprint: String,
    username: String,
    role: String,
}

pub struct AppState {
    db: Mutex<Db>,
    data_dir: PathBuf,
    secrets: Secrets,
    api: ApiClient,
    catalog: CatalogClient,
    limiter: RateLimiter,
    ai_client: reqwest::Client,
    batch: AsyncMutex<()>,
    course_refresh: AsyncMutex<()>,
    auth: AsyncMutex<()>,
    ai_summary: AsyncMutex<()>,
    catalog_refresh: AsyncMutex<()>,
}

type AppStateRef<'a> = State<'a, AppState>;

impl AppState {
    pub fn new(data_dir: &Path) -> AppResult<Self> {
        Ok(Self {
            db: Mutex::new(Db::open(data_dir)?),
            data_dir: data_dir.canonicalize()?,
            secrets: Secrets::new(data_dir),
            api: ApiClient::new()?,
            catalog: CatalogClient::new()?,
            limiter: RateLimiter::default(),
            ai_client: http_client(Duration::from_secs(180))?,
            batch: AsyncMutex::new(()),
            course_refresh: AsyncMutex::new(()),
            auth: AsyncMutex::new(()),
            ai_summary: AsyncMutex::new(()),
            catalog_refresh: AsyncMutex::new(()),
        })
    }

    fn db<T>(&self, f: impl FnOnce(&mut Db) -> AppResult<T>) -> AppResult<T> {
        let mut db = self.db.lock().map_err(|_| AppError::State)?;
        f(&mut db)
    }

    fn jcourse_key(&self) -> AppResult<String> {
        self.secrets
            .get(Secret::Jcourse)?
            .ok_or(AppError::MissingKey)
    }

    fn session<'a>(&'a self, key: &'a str, batch: bool) -> ApiSession<'a> {
        ApiSession {
            key: Some(key),
            limiter: &self.limiter,
            batch,
        }
    }

    fn cached_data(&self, ids: &[i64]) -> AppResult<Vec<CourseData>> {
        self.db(|db| ids.iter().map(|id| course_data(db, *id, true)).collect())
    }

    async fn load_detail(&self, id: i64, session: ApiSession<'_>) -> AppResult<()> {
        let data = self.api.get_course_detail(session, id).await?;
        if data.id != id {
            return Err(AppError::Response);
        }
        self.db(|db| db.store_detail(data))
    }

    // The caller holds course_refresh for the cache check and the write.
    async fn load_reviews(
        &self,
        id: i64,
        existing: bool,
        session: ApiSession<'_>,
    ) -> AppResult<()> {
        if !existing {
            self.load_detail(id, session).await?;
        }
        let page = self
            .api
            .get_course_reviews(session, id, "like_count", PAGE_SIZE)
            .await?;
        let need_latest = page
            .total
            .map_or(page.items.len() as i64 >= PAGE_SIZE, |total| {
                total > page.items.len() as i64
            });
        let mut reviews = BTreeMap::new();
        for review in page.items {
            reviews.insert(review.id, ReviewItem::from(review));
        }
        if need_latest {
            let latest = self
                .api
                .get_course_reviews(session, id, "created_at", 5)
                .await?;
            for review in latest.items {
                reviews.insert(review.id, review.into());
            }
        }
        let trends = self.api.get_course_trend(session, id).await?;
        let reviews = reviews.into_values().collect::<Vec<_>>();
        self.db(|db| db.store_reviews(id, &reviews, &trends))
    }

    async fn review_step(&self, id: i64, force_refresh: bool) -> AppResult<bool> {
        let _guard = self.course_refresh.lock().await;
        self.limiter.check(true)?;
        let course = self.db(|db| db.course(id))?;
        if !force_refresh
            && course
                .as_ref()
                .and_then(|course| course.reviews_fetched_at.as_deref())
                .is_some_and(detail_fresh)
        {
            return Ok(false);
        }
        let refresh = async {
            let key = self.jcourse_key()?;
            self.load_reviews(id, course.is_some(), self.session(&key, true))
                .await
        }
        .await;
        match refresh {
            Ok(()) => Ok(true),
            Err(error) if !force_refresh && can_fall_back_to_cache(&error) => {
                let has_cached_reviews = course.is_some_and(|course| {
                    course.reviews_fetched_at.is_some() || course.cached_review_count > 0
                });
                if has_cached_reviews || self.db(|db| db.has_cached_review_trends(id))? {
                    Ok(false)
                } else {
                    Err(error)
                }
            }
            Err(error) => Err(error),
        }
    }

    fn export_path(&self, path: &str) -> AppResult<PathBuf> {
        let path = Path::new(path);
        let name = path.file_name().ok_or(AppError::Input("导出路径无效"))?;
        let parent = path
            .parent()
            .filter(|path| !path.as_os_str().is_empty())
            .unwrap_or(Path::new("."));
        let parent = parent.canonicalize()?;
        let dest = parent.join(name);
        // Never let an export replace the app's database or secret store, including on case-insensitive volumes.
        if parent == self.data_dir
            && [
                "secrets.json",
                "sjtu_course_studio.db",
                "sjtu_course_studio.db-wal",
                "sjtu_course_studio.db-shm",
            ]
            .iter()
            .any(|protected| name.to_string_lossy().eq_ignore_ascii_case(protected))
        {
            return Err(AppError::Input("导出路径与应用数据文件冲突"));
        }
        Ok(dest)
    }
}

fn course_data(db: &Db, id: i64, with_reviews: bool) -> AppResult<CourseData> {
    Ok(CourseData {
        course: db.course(id)?.ok_or(AppError::NotFound("缓存课程"))?,
        reviews: if with_reviews {
            db.reviews(id)?
        } else {
            Vec::new()
        },
        ai_summary: db.latest_summary(id)?,
    })
}

fn ai_settings(db: &Db) -> AppResult<AiSettings> {
    db.setting(AI_CONFIG)?.map_or_else(
        || Ok(AiSettings::default()),
        |data| Ok(serde_json::from_str(&data)?),
    )
}

fn ai_view(state: &AppState, settings: &AiSettings) -> AppResult<AiConfigView> {
    let providers = Provider::ALL
        .into_iter()
        .map(|provider| {
            let entry = settings.get(provider);
            Ok(AiProviderSettingView {
                provider,
                label: provider.label().into(),
                base_url: entry.base_url.clone(),
                model: entry.model.clone(),
                key_status: state.secrets.status(Secret::Ai(provider))?,
            })
        })
        .collect::<AppResult<_>>()?;
    Ok(AiConfigView {
        active_provider: settings.active_provider,
        providers,
        ai_privacy_accepted: settings.privacy_accepted,
    })
}

fn verified_identity(
    user: AuthUser,
    status: KeyStatus,
    keys: &[String],
) -> (VerifyKeyResult, Identity) {
    let username = ai::redact(&user.username, keys);
    let role = ai::redact(&user.role, keys);
    let identity = Identity {
        fingerprint: status.fingerprint.clone().unwrap_or_default(),
        username: username.clone(),
        role: role.clone(),
    };
    let result = VerifyKeyResult {
        valid: true,
        user_id: Some(user.id),
        username: Some(username),
        role: Some(role),
        key_status: status,
        message: "API Key 验证成功，已重置会话限流计数".into(),
    };
    (result, identity)
}

fn invalid_key(state: &AppState, error: AppError) -> AppResult<VerifyKeyResult> {
    match error {
        AppError::MissingKey | AppError::Unauthorized | AppError::Forbidden => {
            Ok(VerifyKeyResult {
                key_status: state.secrets.status(Secret::Jcourse)?,
                message: error.to_string(),
                ..VerifyKeyResult::default()
            })
        }
        other => Err(other),
    }
}

fn validate_key(key: &str) -> AppResult<()> {
    if key.is_empty()
        || key.chars().any(char::is_whitespace)
        || reqwest::header::HeaderValue::from_str(key).is_err()
    {
        return Err(AppError::Input("API Key 格式无效"));
    }
    Ok(())
}

fn release_version(tag: &str) -> &str {
    let tag = tag.trim();
    tag.strip_prefix(['v', 'V']).unwrap_or(tag)
}

fn is_newer_version(current: &str, latest: &str) -> bool {
    let core = |version| {
        semver::Version::parse(release_version(version))
            .ok()
            .map(|version| (version.major, version.minor, version.patch))
    };
    matches!((core(current), core(latest)), (Some(current), Some(latest)) if latest > current)
}

#[derive(Deserialize)]
struct GithubRelease {
    tag_name: String,
    html_url: String,
    body: Option<String>,
    published_at: Option<String>,
}

#[tauri::command]
pub async fn check_for_updates() -> Result<UpdateCheckResult, String> {
    const CURRENT_VERSION: &str = env!("CARGO_PKG_VERSION");
    let response = http_client(Duration::from_secs(10))?
        .get("https://api.github.com/repos/onlielll/yuanke/releases/latest")
        .header(
            reqwest::header::USER_AGENT,
            concat!("yuanke/", env!("CARGO_PKG_VERSION")),
        )
        .send()
        .await
        .map_err(|_| AppError::Network)?;
    let release: GithubRelease = match response.status() {
        status if status.is_success() => response_json(response).await?,
        StatusCode::NOT_FOUND => return Err("暂时无法检查更新（HTTP 404）".into()),
        status => return Err(format!("查询更新失败（HTTP {}）", status.as_u16())),
    };
    let latest = release_version(&release.tag_name);
    let has_update = is_newer_version(CURRENT_VERSION, &release.tag_name);
    Ok(UpdateCheckResult {
        current_version: CURRENT_VERSION.into(),
        latest_version: latest.into(),
        has_update,
        release_url: release.html_url,
        release_notes: release.body.unwrap_or_default(),
        published_at: release.published_at,
        message: if has_update {
            format!("发现新版本 v{latest}")
        } else {
            "当前已是最新版本".into()
        },
    })
}

#[tauri::command]
pub async fn get_app_status(state: AppStateRef<'_>) -> Result<AppStatus, String> {
    Ok(state.db(|db| {
        let jcourse_key = state.secrets.status(Secret::Jcourse)?;
        let identity = db
            .setting(IDENTITY)?
            .map(|data| serde_json::from_str::<Identity>(&data))
            .transpose()?
            .filter(|identity| Some(&identity.fingerprint) == jcourse_key.fingerprint.as_ref());
        let (username, role) = identity.map_or((None, None), |identity| {
            (Some(identity.username), Some(identity.role))
        });
        Ok(AppStatus {
            jcourse_key,
            username,
            role,
            ai_privacy_accepted: ai_settings(db)?.privacy_accepted,
            rate_limit_hits: state.limiter.rate_limit_hits.load(Ordering::Relaxed) as i64,
        })
    })?)
}

#[tauri::command]
pub async fn save_jcourse_key(
    state: AppStateRef<'_>,
    api_key: String,
) -> Result<VerifyKeyResult, String> {
    let api_key = api_key.trim();
    validate_key(api_key)?;
    let _guard = state.auth.lock().await;
    let user = match state.api.auth_me(state.session(api_key, false)).await {
        Ok(user) => user,
        Err(error) => return Ok(invalid_key(&state, error)?),
    };
    let result = state.db(|db| {
        let mut keys = state.secrets.redaction_keys()?;
        keys.push(api_key.to_owned());
        keys.sort_by_key(|key| std::cmp::Reverse(key.len()));
        let secret = Secret::Jcourse;
        let old = state.secrets.get(secret)?;
        let status = state.secrets.save(secret, api_key)?;
        let (result, identity) = verified_identity(user, status, &keys);
        if let Err(error) = db.set_setting(IDENTITY, &serde_json::to_string(&identity)?) {
            restore_secret(&state.secrets, secret, old)?;
            return Err(error);
        }
        Ok(result)
    })?;
    state.limiter.reset_hits();
    Ok(result)
}

#[tauri::command]
pub async fn verify_jcourse_key(state: AppStateRef<'_>) -> Result<VerifyKeyResult, String> {
    let _guard = state.auth.lock().await;
    let key = match state.jcourse_key() {
        Ok(key) => key,
        Err(error) => return Ok(invalid_key(&state, error)?),
    };
    let user = match state.api.auth_me(state.session(&key, false)).await {
        Ok(user) => user,
        Err(error) => {
            if matches!(error, AppError::Unauthorized | AppError::Forbidden) {
                state.db(|db| db.delete_setting(IDENTITY))?;
            }
            return Ok(invalid_key(&state, error)?);
        }
    };
    let result = state.db(|db| {
        let (result, identity) = verified_identity(
            user,
            state.secrets.status(Secret::Jcourse)?,
            &state.secrets.redaction_keys()?,
        );
        db.set_setting(IDENTITY, &serde_json::to_string(&identity)?)?;
        Ok(result)
    })?;
    state.limiter.reset_hits();
    Ok(result)
}

#[tauri::command]
pub async fn delete_jcourse_key(state: AppStateRef<'_>) -> Result<(), String> {
    let _guard = state.auth.lock().await;
    state.db(|db| {
        state.secrets.delete(Secret::Jcourse)?;
        db.delete_setting(IDENTITY)
    })?;
    Ok(())
}

#[tauri::command]
pub async fn get_ai_config(state: AppStateRef<'_>) -> Result<AiConfigView, String> {
    Ok(state.db(|db| ai_view(&state, &ai_settings(db)?))?)
}

fn restore_secret(secrets: &Secrets, slot: Secret, old: Option<String>) -> AppResult<()> {
    if let Some(old) = old {
        secrets.save(slot, &old)?;
    } else {
        secrets.delete(slot)?;
    }
    Ok(())
}

#[tauri::command]
pub async fn save_ai_config(
    state: AppStateRef<'_>,
    config: SaveAiConfigInput,
) -> Result<AiConfigView, String> {
    let base_url = config.base_url.trim();
    let model = config.model.trim();
    let new_url = ai::completion_url(base_url)?;
    if model.is_empty() {
        return Err(AppError::Input("AI 模型名称不能为空").into());
    }
    let api_key = config
        .api_key
        .as_deref()
        .map(str::trim)
        .filter(|key| !key.is_empty());
    if let Some(key) = api_key {
        validate_key(key)?;
    }
    Ok(state.db(|db| {
        let mut keys = state.secrets.redaction_keys()?;
        keys.extend(api_key.map(str::to_owned));
        if keys
            .iter()
            .any(|key| base_url.contains(key) || model.contains(key))
        {
            return Err(AppError::Input("请将 API Key 填入独立的密钥字段"));
        }
        let mut settings = ai_settings(db)?;
        let slot = Secret::Ai(config.provider);
        if api_key.is_none() {
            state.secrets.ai_key(config.provider, &new_url)?;
        }
        settings.active_provider = config.active_provider;
        settings.set(
            config.provider,
            ProviderSettings {
                base_url: base_url.into(),
                model: model.into(),
            },
        );
        if let Some(accepted) = config.ai_privacy_accepted {
            settings.privacy_accepted = accepted;
        }
        let value = serde_json::to_string(&settings)?;
        if let Some(key) = api_key {
            let old = state.secrets.get(slot)?;
            state.secrets.save_ai(config.provider, &new_url, key)?;
            if let Err(error) = db.set_setting(AI_CONFIG, &value) {
                restore_secret(&state.secrets, slot, old)?;
                return Err(error);
            }
        } else {
            db.set_setting(AI_CONFIG, &value)?;
        }
        ai_view(&state, &settings)
    })?)
}

#[tauri::command]
pub async fn delete_ai_key(
    state: AppStateRef<'_>,
    provider: String,
) -> Result<AiConfigView, String> {
    let provider = Provider::ALL
        .into_iter()
        .find(|candidate| candidate.id() == provider)
        .ok_or(AppError::Input("未知的 AI 服务商"))?;
    Ok(state.db(|db| {
        state.secrets.delete(Secret::Ai(provider))?;
        ai_view(&state, &ai_settings(db)?)
    })?)
}

fn ai_connection_key(
    state: &AppState,
    input: &TestAiConnectionInput,
    url: &Url,
) -> AppResult<String> {
    if let Some(key) = input
        .api_key
        .as_deref()
        .map(str::trim)
        .filter(|key| !key.is_empty())
    {
        validate_key(key)?;
        return Ok(key.into());
    }
    state.db(|_| {
        let key = state
            .secrets
            .ai_key(input.provider, url)?
            .ok_or(AppError::Input("请先输入 AI API Key"))?;
        validate_key(&key)?;
        Ok(key)
    })
}

#[tauri::command]
pub async fn test_ai_connection(
    state: AppStateRef<'_>,
    input: TestAiConnectionInput,
) -> Result<TestAiConnectionResult, String> {
    let url = ai::completion_url(input.base_url.trim())?;
    let model = input.model.trim();
    if model.is_empty() {
        return Err(AppError::Input("AI 模型名称不能为空").into());
    }
    let key = ai_connection_key(&state, &input, &url)?;
    let client = http_client(Duration::from_secs(15))?;
    Ok(ai::test_connection(&client, url, model, &key).await)
}

#[tauri::command]
pub async fn get_cache_stats(state: AppStateRef<'_>) -> Result<CacheStats, String> {
    Ok(state.db(|db| db.cache_stats())?)
}

#[tauri::command]
pub async fn clear_cache(state: AppStateRef<'_>, scope: String) -> Result<CacheStats, String> {
    // Serialize clearing with a review/detail refresh and with any summary being written.
    let _ai = state.ai_summary.lock().await;
    let _course = state.course_refresh.lock().await;
    let _catalog = state.catalog_refresh.lock().await;
    Ok(state.db(|db| db.clear_cache(&scope))?)
}

#[tauri::command]
pub async fn read_sync_plans(state: AppStateRef<'_>) -> Result<Vec<RawSyncPlan>, String> {
    Ok(state.db(|db| db.read_sync_plans())?)
}

#[tauri::command]
pub async fn read_star_ids(state: AppStateRef<'_>) -> Result<Vec<i64>, String> {
    Ok(state.db(|db| db.read_star_ids())?)
}

#[tauri::command]
pub async fn add_star(state: AppStateRef<'_>, course_id: i64) -> Result<bool, String> {
    if course_id <= 0 {
        return Err(AppError::Input("课程编号无效").into());
    }
    Ok(state.db(|db| db.add_star(course_id))?)
}

#[tauri::command]
pub async fn merge_sync_plan(
    state: AppStateRef<'_>,
    input: SyncPlanInput,
) -> Result<SyncPlanTarget, String> {
    if !input.term_id.is_empty() {
        validate_term_id(&input.term_id)?;
    }
    if state
        .secrets
        .redaction_keys()?
        .iter()
        .any(|key| input.name.contains(key))
    {
        return Err(AppError::Input("方案名称不能包含已配置的 API Key").into());
    }
    // Catalog imports can contain valid local course codes outside the paste parser's pattern.
    if input
        .codes
        .iter()
        .any(|c| c.is_empty() || normalize_code(c) != *c || c.encode_utf16().count() > 16)
    {
        return Err(AppError::Input("方案中有无法识别的课号").into());
    }
    Ok(state.db(|db| db.merge_sync_plan(&input))?)
}

#[tauri::command]
pub async fn list_watchlists(state: AppStateRef<'_>) -> Result<Vec<WatchlistSummary>, String> {
    Ok(state.db(|db| db.list_watchlists())?)
}

#[tauri::command]
pub async fn create_watchlist(
    state: AppStateRef<'_>,
    name: String,
) -> Result<WatchlistSummary, String> {
    if state
        .secrets
        .redaction_keys()?
        .iter()
        .any(|key| name.contains(key))
    {
        return Err(AppError::Input("方案名称不能包含已配置的 API Key").into());
    }
    Ok(state.db(|db| db.create_watchlist(&name))?)
}

#[tauri::command]
pub async fn rename_watchlist(
    state: AppStateRef<'_>,
    watchlist_id: String,
    name: String,
) -> Result<WatchlistSummary, String> {
    if state
        .secrets
        .redaction_keys()?
        .iter()
        .any(|key| name.contains(key))
    {
        return Err(AppError::Input("方案名称不能包含已配置的 API Key").into());
    }
    Ok(state.db(|db| db.rename_watchlist(&watchlist_id, &name))?)
}

#[tauri::command]
pub async fn delete_watchlist(state: AppStateRef<'_>, watchlist_id: String) -> Result<(), String> {
    Ok(state.db(|db| db.delete_watchlist(&watchlist_id))?)
}

#[tauri::command]
pub fn parse_course_codes(raw_text: String) -> Result<ParsedCodesResult, String> {
    Ok(parser::parse_course_codes(&raw_text))
}

#[tauri::command]
pub async fn parse_course_codes_from_file(file_path: String) -> Result<ParsedCodesResult, String> {
    Ok(blocking(move || parser::parse_course_codes_from_file(Path::new(&file_path))).await?)
}

fn cleaned_codes(codes: Vec<String>) -> AppResult<BTreeSet<String>> {
    codes
        .into_iter()
        .map(|code| {
            let code = normalize_code(&code);
            if is_course_code(&code) {
                Ok(code)
            } else {
                Err(AppError::Input("课号格式不正确"))
            }
        })
        .collect()
}

#[tauri::command]
pub async fn add_codes_to_watchlist(
    state: AppStateRef<'_>,
    watchlist_id: String,
    codes: Vec<String>,
    notes: Option<BTreeMap<String, String>>,
) -> Result<WatchlistDetail, String> {
    let codes = cleaned_codes(codes)?.into_iter().collect::<Vec<_>>();
    Ok(state.db(|db| match notes.as_ref() {
        Some(notes) => db.add_codes_with_notes(&watchlist_id, &codes, Some(notes)),
        None => db.add_codes(&watchlist_id, &codes),
    })?)
}

#[tauri::command]
pub async fn remove_code_from_watchlist(
    state: AppStateRef<'_>,
    watchlist_id: String,
    code: String,
) -> Result<WatchlistDetail, String> {
    Ok(state.db(|db| db.remove_code(&watchlist_id, &normalize_code(&code)))?)
}

#[tauri::command]
pub async fn remove_codes_from_watchlist(
    app: AppStateRef<'_>,
    watchlist_id: String,
    codes: Vec<String>,
    expected_term_id: Option<String>,
) -> Result<WatchlistDetail, String> {
    Ok(app.db(|db| db.remove_codes(&watchlist_id, &codes, expected_term_id.as_deref()))?)
}

#[tauri::command]
pub async fn duplicate_watchlist(
    app: AppStateRef<'_>,
    source_id: String,
    name: String,
) -> Result<WatchlistSummary, String> {
    if app
        .secrets
        .redaction_keys()?
        .iter()
        .any(|key| name.contains(key))
    {
        return Err(AppError::Input("方案名称不能包含已配置的 API Key").into());
    }
    Ok(app.db(|db| db.duplicate_watchlist(&source_id, &name))?)
}

#[tauri::command]
pub async fn save_trial_snapshot(
    app: AppStateRef<'_>,
    watchlist_id: String,
    overwrite: Option<bool>,
    schedule_texts: Option<BTreeMap<String, String>>,
) -> Result<TrialSnapshot, String> {
    Ok(app.db(|db| {
        db.save_trial_snapshot(
            &watchlist_id,
            overwrite.unwrap_or(false),
            &schedule_texts.unwrap_or_default(),
        )
    })?)
}

#[tauri::command]
pub async fn get_trial_snapshot(
    app: AppStateRef<'_>,
    watchlist_id: String,
) -> Result<Option<TrialSnapshot>, String> {
    Ok(app.db(|db| db.get_trial_snapshot(&watchlist_id))?)
}

#[tauri::command]
pub async fn delete_trial_snapshot(
    app: AppStateRef<'_>,
    watchlist_id: String,
) -> Result<(), String> {
    Ok(app.db(|db| db.delete_trial_snapshot(&watchlist_id))?)
}

#[tauri::command]
pub async fn get_lottery_audit(
    app: AppStateRef<'_>,
    watchlist_id: String,
) -> Result<Option<LotteryAuditState>, String> {
    Ok(app.db(|db| db.get_lottery_audit(&watchlist_id))?)
}

#[tauri::command]
pub async fn save_lottery_audit(
    app: AppStateRef<'_>,
    state: LotteryAuditState,
) -> Result<LotteryAuditState, String> {
    Ok(app.db(|db| db.save_lottery_audit(state))?)
}

#[tauri::command]
pub async fn apply_lottery_audit_to_plan(
    app: AppStateRef<'_>,
    watchlist_id: String,
    options: Option<LotteryAuditOptions>,
) -> Result<LotteryAuditResult, String> {
    let add_dropped = options
        .as_ref()
        .and_then(|o| o.add_dropped_to_rush)
        .unwrap_or(false);
    let draft = options.and_then(|o| o.audit);
    Ok(app.db(|db| {
        db.apply_lottery_audit_to_plan_with_draft(&watchlist_id, add_dropped, draft)
    })?)
}

#[tauri::command]
pub async fn get_rush_plan(
    app: AppStateRef<'_>,
    watchlist_id: String,
    term_id: Option<String>,
) -> Result<RushPlanState, String> {
    Ok(app.db(|db| db.get_rush_plan(&watchlist_id, term_id.as_deref()))?)
}

#[tauri::command]
pub async fn save_rush_plan(
    app: AppStateRef<'_>,
    state: RushPlanState,
    pick_code: Option<String>,
) -> Result<RushPlanState, String> {
    Ok(app.db(|db| db.save_rush_with_pick(state, pick_code.as_deref()))?)
}

#[tauri::command]
pub async fn get_watchlist_detail(
    state: AppStateRef<'_>,
    watchlist_id: String,
) -> Result<WatchlistDetail, String> {
    Ok(state.db(|db| db.watchlist_detail(&watchlist_id))?)
}

#[tauri::command]
pub async fn list_catalog_semesters(
    state: AppStateRef<'_>,
    force_refresh: bool,
) -> Result<Vec<CatalogSemester>, String> {
    let _guard = state.catalog_refresh.lock().await;
    Ok(refresh_catalog_index(&state, force_refresh).await?)
}

async fn refresh_catalog_index(state: &AppState, force: bool) -> AppResult<Vec<CatalogSemester>> {
    let (fresh, cached) =
        state.db(|db| Ok((db.catalog_index_cached()?, db.list_catalog_semesters()?)))?;
    if !force && fresh {
        return Ok(cached);
    }
    match state.catalog.semesters().await {
        Ok(rows) => state.db(|db| {
            db.upsert_catalog_semesters(&rows)?;
            db.list_catalog_semesters()
        }),
        Err(_) if !force && !cached.is_empty() => Ok(cached),
        Err(error) => Err(error),
    }
}

#[tauri::command]
pub async fn sync_catalog_semester(
    state: AppStateRef<'_>,
    term_id: String,
    force_refresh: bool,
) -> Result<CatalogSyncResult, String> {
    validate_term_id(&term_id)?;
    let _guard = state.catalog_refresh.lock().await;
    let terms = refresh_catalog_index(&state, force_refresh).await;
    // The term file may still be accessible if the index is unavailable.
    let term = match terms {
        Ok(terms) => terms.into_iter().find(|t| t.term_id == term_id),
        Err(AppError::Network | AppError::CatalogHttp(_)) => {
            state.db(|db| db.catalog_semester(&term_id))?
        }
        Err(err) => return Err(err.into()),
    };
    let cached = term.as_ref().filter(|t| t.cached && !force_refresh);
    if let Some(current) = cached.filter(|t| t.updated_at == t.installed_updated_at) {
        return Ok(state.db(|db| db.catalog_sync_result(current.clone()))?);
    }
    let lessons = match state.catalog.lessons(&term_id).await {
        Ok(rows) => rows,
        Err(error) => match cached {
            Some(term) => return Ok(state.db(|db| db.catalog_sync_result(term.clone()))?),
            None => return Err(error.into()),
        },
    };
    let updated_at = term.map_or_else(String::new, |term| term.updated_at);
    Ok(state.db(|db| {
        db.replace_catalog_lessons(&term_id, &lessons, &updated_at)?;
        db.catalog_sync_result(db.catalog_semester(&term_id)?.ok_or(AppError::State)?)
    })?)
}

#[tauri::command]
pub async fn list_catalog_groups(
    state: AppStateRef<'_>,
    term_id: String,
    query: Option<String>,
) -> Result<Vec<CatalogGroupOption>, String> {
    validate_term_id(&term_id)?;
    Ok(state.db(|db| db.list_catalog_groups(&term_id, query.as_deref()))?)
}

#[tauri::command]
pub async fn query_catalog_lessons(
    state: AppStateRef<'_>,
    input: CatalogQueryInput,
) -> Result<CatalogQueryResult, String> {
    validate_term_id(&input.term_id)?;
    Ok(state.db(|db| db.query_catalog_lessons(&input))?)
}

#[tauri::command]
pub async fn import_catalog_group_to_watchlist(
    state: AppStateRef<'_>,
    watchlist_id: String,
    term_id: String,
    group_name: String,
    include_limited_elective: bool,
    replace_existing: Option<bool>,
) -> Result<WatchlistDetail, String> {
    validate_term_id(&term_id)?;
    let group_name = group_name.trim();
    if group_name.is_empty() || group_name == "无" {
        return Err(AppError::Input("请选择教学班组成").into());
    }
    Ok(state.db(|db| {
        db.import_catalog_group_codes(
            &watchlist_id,
            &term_id,
            group_name,
            include_limited_elective,
            replace_existing.unwrap_or_default(),
        )
    })?)
}

#[tauri::command]
pub async fn set_watchlist_term(
    state: AppStateRef<'_>,
    watchlist_id: String,
    term_id: Option<String>,
    group_name: Option<String>,
) -> Result<WatchlistSummary, String> {
    let term_id = term_id.as_deref().unwrap_or_default();
    if !term_id.is_empty() {
        validate_term_id(term_id)?;
    }
    let group_name = group_name.as_deref().unwrap_or_default().trim();
    Ok(state.db(|db| db.set_watchlist_term(&watchlist_id, term_id, group_name))?)
}

fn match_lesson_course<'a>(
    lesson: &CatalogLesson,
    courses: &'a [CourseItem],
) -> Option<&'a CourseItem> {
    let candidates = courses.iter().filter_map(|course| {
        Some((course, course.main_teacher.as_ref()?)).filter(|_| course.code == lesson.code)
    });
    if let Some(id) = lesson.main_teacher_id {
        return candidates.clone().find(|(_, t)| t.id == id).map(|(c, _)| c);
    }
    if !lesson.main_teacher_code.is_empty() {
        if let Some((course, _)) = candidates.clone().find(|(_, t)| t.code == lesson.main_teacher_code) {
            return Some(course);
        }
    }
    let normalize = |name: &str| icu_normalizer::ComposingNormalizer::new_nfkc()
        .normalize(name).split_whitespace().collect::<Vec<_>>().join(" ").to_lowercase();
    for name in [&lesson.main_teacher, &lesson.teachers].into_iter()
        .flat_map(|s| s.split([',', '，', '、', ';', '；'])) {
        let name = normalize(name);
        if name.is_empty() { continue; }
        let mut matches = candidates.clone().filter(|(_, t)|
            (lesson.main_teacher_code.is_empty() || t.code.is_empty()) && normalize(&t.name) == name);
        if let Some((course, teacher)) = matches.next() {
            if matches.all(|(_, t)| t.id == teacher.id) { return Some(course); }
        }
    }
    None
}

fn watchlist_schedule(
    db: &Db,
    watchlist_id: &str,
    term_id: Option<&str>,
) -> AppResult<WatchlistSchedulePayload> {
    let watchlist = db.watchlist(watchlist_id)?;
    let term_id = term_id.unwrap_or(&watchlist.term_id);
    let semester = db.catalog_semester(term_id)?;
    let codes: Vec<_> = db
        .watchlist_codes(watchlist_id)?
        .into_iter()
        .map(|(code, _, _)| code)
        .collect();
    let mut lessons_by_code = BTreeMap::<String, Vec<CatalogLesson>>::new();
    if !term_id.is_empty() {
        for lesson in db.lessons_for_codes(term_id, &codes)? {
            lessons_by_code
                .entry(lesson.code.clone())
                .or_default()
                .push(lesson);
        }
    }
    let picks = db.watchlist_picks(watchlist_id)?;
    let picked_lessons: BTreeMap<_, _> = picks
        .iter()
        .filter(|(_, (pick_term, _))| pick_term == term_id)
        .filter_map(|(code, (_, jxb_id))| {
            let lesson = lessons_by_code
                .get(code)?
                .iter()
                .find(|lesson| &lesson.jxb_id == jxb_id)?;
            Some((code.as_str(), lesson.clone()))
        })
        .collect();
    let mut entries = Vec::with_capacity(codes.len());
    for code in codes {
        let all_cached_courses = db.courses_by_code(&code)?;
        let lessons = lessons_by_code.remove(&code).unwrap_or_default();
        let first = lessons.first();
        let cached = all_cached_courses.first();
        let mut entry = ScheduleCourseEntry {
            course_name: first
                .map(|lesson| lesson.name.clone())
                .or_else(|| cached.map(|course| course.name.clone()))
                .unwrap_or_default(),
            credit: first
                .map(|lesson| lesson.credit)
                .or_else(|| cached.map(|course| course.credit))
                .unwrap_or_default(),
            department: first
                .map(|lesson| lesson.department.clone())
                .or_else(|| cached.map(|course| course.department.clone()))
                .unwrap_or_default(),
            course_nature: first
                .map(|lesson| lesson.course_nature.clone())
                .unwrap_or_default(),
            picked_jxb_id: picked_lessons
                .get(code.as_str())
                .map(|lesson| lesson.jxb_id.clone()),
            total_reviews: all_cached_courses
                .iter()
                .map(|course| course.rating.count)
                .sum(),
            code,
            all_cached_courses,
            ..ScheduleCourseEntry::default()
        };
        entry.offered_classes = lessons
            .into_iter()
            .map(|lesson| OfferedClassView {
                matched_course: match_lesson_course(&lesson, &entry.all_cached_courses).cloned(),
                picked: entry.picked_jxb_id.as_ref() == Some(&lesson.jxb_id),
                conflicts_with: picked_lessons
                    .iter()
                    .filter(|(other_code, picked)| {
                        *other_code != &entry.code
                            && catalog::slots_conflict(&lesson.time_slots, &picked.time_slots)
                    })
                    .map(|(code, picked)| format!("{code} {}", picked.name))
                    .collect(),
                lesson,
            })
            .collect();
        entry.best_offered_score = entry
            .offered_classes
            .iter()
            .filter_map(|view| view.matched_course.as_ref())
            .filter(|course| course.rating.count > 0 && course.rating.score > 0.0)
            .map(|course| course.rating.score)
            .reduce(f64::max);
        entries.push(entry);
    }
    let term_updated_at = semester
        .as_ref()
        .map(|term| term.installed_updated_at.clone())
        .unwrap_or_default();
    Ok(WatchlistSchedulePayload {
        watchlist_id: watchlist.id,
        term_id: term_id.to_owned(),
        term_updated_at,
        group_name: watchlist.group_name,
        catalog_synced: semester.is_some_and(|term| term.cached),
        entries,
    })
}

#[tauri::command]
pub async fn get_watchlist_schedule(
    state: AppStateRef<'_>,
    watchlist_id: String,
    term_id: Option<String>,
) -> Result<WatchlistSchedulePayload, String> {
    let term_id = term_id.as_deref().filter(|term| !term.is_empty());
    if let Some(term_id) = term_id {
        validate_term_id(term_id)?;
    }
    Ok(state.db(|db| watchlist_schedule(db, &watchlist_id, term_id))?)
}

#[tauri::command]
pub async fn toggle_star_course(state: AppStateRef<'_>, course_id: i64) -> Result<bool, String> {
    if course_id <= 0 {
        return Err(AppError::Input("课程 ID 无效").into());
    }
    Ok(state.db(|db| db.toggle_star_course(course_id))?)
}

#[tauri::command]
pub async fn list_starred_courses(state: AppStateRef<'_>) -> Result<Vec<CourseItem>, String> {
    Ok(state.db(|db| db.list_starred_courses())?)
}

#[tauri::command]
pub async fn apply_schedule_picks(
    state: AppStateRef<'_>,
    watchlist_id: String,
    term_id: String,
    picks: BTreeMap<String, String>,
    expected: BTreeMap<String, Option<String>>,
    allow_unknown: bool,
    slot_overrides: Option<BTreeMap<String, Vec<TimeSlot>>>,
    recommended_ids: Option<BTreeMap<String, Vec<String>>>,
) -> Result<(), String> {
    validate_term_id(&term_id)?;
    Ok(state.db(|db| {
        db.apply_schedule_picks(
            &watchlist_id,
            &term_id,
            &picks,
            &expected,
            allow_unknown,
            &slot_overrides.unwrap_or_default(),
            &recommended_ids.unwrap_or_default(),
        )
    })?)
}

#[tauri::command]
pub async fn set_watchlist_pick(
    state: AppStateRef<'_>,
    watchlist_id: String,
    code: String,
    term_id: String,
    jxb_id: Option<String>,
    expected_pick: Option<String>,
) -> Result<(), String> {
    validate_term_id(&term_id)?;
    let code = normalize_code(&code);
    Ok(state.db(|db| match expected_pick {
        Some(ref expected) => db.set_pick_if_unchanged(
            &watchlist_id,
            &code,
            &term_id,
            jxb_id.as_deref(),
            Some(expected),
        ),
        None => db.set_watchlist_pick(&watchlist_id, &code, &term_id, jxb_id.as_deref()),
    })?)
}

#[tauri::command]
pub async fn open_jw_import_window(app: AppHandle, url: Option<String>) -> Result<(), String> {
    Ok(jw_window::open_jw_import_window(&app, url.as_deref()).await?)
}

#[tauri::command]
pub async fn read_jw_import_window(app: AppHandle) -> Result<(), String> {
    Ok(jw_window::read_jw_import_window(&app).await?)
}

#[tauri::command]
pub async fn close_jw_import_window(app: AppHandle) -> Result<(), String> {
    Ok(jw_window::close_jw_import_window(&app).await?)
}

#[tauri::command]
pub async fn import_from_jcourse_list(
    state: AppStateRef<'_>,
    watchlist_id: String,
    source: String,
) -> Result<ImportJCourseResult, String> {
    if !matches!(source.as_str(), "enrolled" | "followed") {
        return Err(AppError::Input("未知的课评导入来源").into());
    }
    state.db(|db| db.watchlist_codes(&watchlist_id))?;
    let key = state.jcourse_key()?;
    let session = state.session(&key, false);
    let items = if source == "enrolled" {
        state.api.get_enrolled_courses(session).await?
    } else {
        state.api.get_followed_courses(session).await?
    };
    let mut items_by_id = BTreeMap::new();
    let mut imported_codes = BTreeSet::new();
    for item in items {
        let code = normalize_code(&item.code);
        if !code.is_empty() {
            imported_codes.insert(code);
            items_by_id.insert(item.id, item);
        }
    }
    let imported_codes = imported_codes.into_iter().collect::<Vec<_>>();
    let imported_courses = items_by_id.len() as i64;
    let watchlist = state.db(|db| {
        db.import_courses(
            &watchlist_id,
            &imported_codes,
            items_by_id.into_values().collect(),
        )
    })?;
    Ok(ImportJCourseResult {
        source,
        imported_codes,
        imported_courses,
        watchlist,
    })
}

fn emit_sync(
    app: &AppHandle,
    info: &SyncSummary,
    phase: SyncPhase,
    status: SyncStatus,
    label: &str,
) {
    let _ = app.emit(
        "sync:progress",
        SyncProgressEvent {
            job_id: info.job_id.clone(),
            phase,
            current: info.processed + info.skipped_cached + info.failed,
            total: info.total,
            label: label.into(),
            status,
            message: info.error_message.clone(),
        },
    );
}

async fn run_batch<T, F>(
    app: &AppHandle,
    state: &AppState,
    phase: SyncPhase,
    entries: Vec<(String, T)>,
    mut step: impl FnMut(T) -> F,
) -> AppResult<SyncSummary>
where
    F: Future<Output = AppResult<bool>>,
{
    let _guard = state.batch.try_lock().map_err(|_| AppError::Busy)?;
    state.limiter.reset_cancel();
    let mut info = SyncSummary {
        job_id: Uuid::new_v4().to_string(),
        total: entries.len() as i64,
        ..SyncSummary::default()
    };
    emit_sync(app, &info, phase, SyncStatus::Running, "");
    let mut last_label = String::new();
    for (label, entry) in entries {
        last_label = label;
        let result = match state.limiter.check(true) {
            Ok(()) => {
                emit_sync(app, &info, phase, SyncStatus::Running, &last_label);
                step(entry).await
            }
            Err(error) => Err(error),
        };
        match result {
            Ok(true) => info.processed += 1,
            Ok(false) => info.skipped_cached += 1,
            Err(AppError::Cancelled) => {
                info.cancelled = true;
                info.error_message = Some(AppError::Cancelled.to_string());
                break;
            }
            Err(AppError::PausedRateLimit) => {
                info.paused_by_rate_limit = true;
                info.error_message = Some(AppError::PausedRateLimit.to_string());
                break;
            }
            Err(error) => {
                info.failed += 1;
                let fatal = matches!(
                    error,
                    AppError::Unauthorized
                        | AppError::Forbidden
                        | AppError::MissingKey
                        | AppError::Database(_)
                        | AppError::State
                        | AppError::Secrets
                );
                if info.error_message.is_none() || fatal {
                    info.error_message = Some(error.to_string());
                }
                if fatal {
                    break;
                }
            }
        }
    }
    let status = if info.cancelled {
        SyncStatus::Cancelled
    } else if info.paused_by_rate_limit {
        SyncStatus::PausedRateLimit
    } else if info.failed > 0 {
        SyncStatus::Error
    } else {
        SyncStatus::Done
    };
    emit_sync(app, &info, phase, status, &last_label);
    Ok(info)
}

fn fresh(timestamp: &str) -> bool {
    fresh_at(timestamp, Utc::now(), ChronoDuration::hours(24))
}

fn detail_fresh(timestamp: &str) -> bool {
    fresh_at(timestamp, Utc::now(), ChronoDuration::days(7))
}

fn fresh_at(timestamp: &str, now: DateTime<Utc>, ttl: ChronoDuration) -> bool {
    DateTime::parse_from_rfc3339(timestamp).is_ok_and(|date| {
        let age = now - date.with_timezone(&Utc);
        age >= ChronoDuration::zero() && age < ttl
    })
}

fn can_fall_back_to_cache(error: &AppError) -> bool {
    matches!(
        error,
        AppError::Network
            | AppError::RateLimited
            | AppError::Http(_)
            | AppError::Response
    )
}

async fn fetch_code_courses<Fut>(
    code: &str,
    mut fetch_page: impl FnMut(i64) -> Fut,
) -> AppResult<Vec<CourseApiItem>>
where
    Fut: Future<Output = AppResult<Page<CourseApiItem>>>,
{
    const MAX_PAGES: i64 = 20;
    let mut courses = BTreeMap::new();
    let mut fetched = 0;
    let mut expected_total = None;
    for page_number in 1..=MAX_PAGES {
        let page = fetch_page(page_number).await?;
        if page.page.is_some_and(|n| n != page_number) || page.total.is_some_and(|n| n < 0) {
            return Err(AppError::Response);
        }
        let count = page.items.len() as i64;
        fetched += count;
        for item in page.items {
            if normalize_code(&item.code) == code {
                courses.insert(item.id, item);
            }
        }
        expected_total = expected_total.max(page.total);
        if count == 0 && expected_total.is_some_and(|total| fetched < total) {
            return Err(AppError::Response);
        }
        if count == 0 || expected_total.is_some_and(|total| fetched >= total) {
            return Ok(courses.into_values().collect());
        }
    }
    Err(AppError::Response)
}

async fn sync_code(state: &AppState, code: String, force_refresh: bool) -> AppResult<bool> {
    let sync_key = format!("code_sync:{code}");
    let last_synced = state.db(|db| db.setting(&sync_key))?;
    if !force_refresh && last_synced.as_deref().is_some_and(fresh) {
        return Ok(false);
    }
    let key = state.jcourse_key()?;
    let session = state.session(&key, true);
    let items = fetch_code_courses(&code, |page| {
        state.api.search_courses(
            session,
            CourseQuery {
                q: &code,
                department: None,
                categories: None,
                order_by: Some("id"),
                page,
                page_size: PAGE_SIZE,
            },
        )
    })
    .await?;
    state.db(|db| db.store_synced_courses(&sync_key, items))?;
    Ok(true)
}

#[tauri::command]
pub async fn sync_watchlist_codes(
    app: AppHandle,
    state: AppStateRef<'_>,
    watchlist_id: String,
    codes: Option<Vec<String>>,
    force_refresh: bool,
) -> Result<SyncSummary, String> {
    state.jcourse_key()?;
    let available = state
        .db(|db| db.watchlist_codes(&watchlist_id))?
        .into_iter()
        .map(|(code, _, _)| code)
        .collect::<BTreeSet<_>>();
    let codes = if let Some(codes) = codes {
        let codes = cleaned_codes(codes)?;
        if !codes.is_subset(&available) {
            return Err(AppError::Input("部分课号不在此课表方案中").into());
        }
        codes
    } else {
        available
    };
    let state = state.inner();
    Ok(run_batch(
        &app,
        state,
        SyncPhase::Codes,
        codes.into_iter().map(|code| (code.clone(), code)).collect(),
        |code| sync_code(state, code, force_refresh),
    )
    .await?)
}

fn course_ids(ids: Vec<i64>) -> AppResult<Vec<i64>> {
    if ids.iter().any(|id| *id <= 0) {
        return Err(AppError::Input("课程 ID 无效"));
    }
    Ok(ids
        .into_iter()
        .collect::<BTreeSet<_>>()
        .into_iter()
        .collect())
}

async fn review_batch(
    app: &AppHandle,
    state: &AppState,
    ids: Vec<i64>,
    refresh: bool,
) -> AppResult<SyncSummary> {
    run_batch(
        app,
        state,
        SyncPhase::Reviews,
        ids.into_iter().map(|id| (id.to_string(), id)).collect(),
        |id| state.review_step(id, refresh),
    )
    .await
}

#[tauri::command]
pub async fn fetch_reviews_for_courses(
    app: AppHandle,
    state: AppStateRef<'_>,
    course_ids: Vec<i64>,
    force_refresh: bool,
) -> Result<SyncSummary, String> {
    state.jcourse_key()?;
    Ok(review_batch(&app, &state, self::course_ids(course_ids)?, force_refresh).await?)
}

#[tauri::command]
pub fn cancel_sync(state: AppStateRef<'_>) -> Result<(), String> {
    state.limiter.cancel();
    Ok(())
}

#[tauri::command]
pub async fn load_course_reviews_page(
    state: AppStateRef<'_>,
    course_id: i64,
    page: i64,
    order_by: String,
) -> Result<CourseReviewsPage, String> {
    let order = order_by.strip_prefix('-').unwrap_or(&order_by);
    if course_id <= 0
        || !(1..=9007199254740991).contains(&page)
        || order.len() > 64
        || !order.starts_with(|c: char| c.is_ascii_alphabetic())
        || !order.chars().all(|c| c.is_ascii_alphanumeric() || c == '_')
    {
        return Err("评价页码或排序参数无效。".into());
    }
    let key = state.jcourse_key()?;
    let result = state
        .api
        .get_course_reviews_page(state.session(&key, false), course_id, &order_by, PAGE_SIZE, page)
        .await?;
    Ok(CourseReviewsPage {
        page,
        page_size: PAGE_SIZE,
        total: result
            .total
            .unwrap_or((page - 1) * PAGE_SIZE + result.items.len() as i64),
        items: result.items.into_iter().map(ReviewItem::from).collect(),
    })
}

#[tauri::command]
pub async fn get_course_detail(
    state: AppStateRef<'_>,
    course_id: i64,
    force_refresh: bool,
) -> Result<CourseDetailPayload, String> {
    if course_id <= 0 {
        return Err(AppError::Input("课程 ID 无效").into());
    }
    let key = state.jcourse_key()?;
    if !force_refresh {
        let cached = state.db(|db| {
            let fresh = db.course(course_id)?.is_some_and(|course| {
                course
                    .detail_fetched_at
                    .as_deref()
                    .is_some_and(detail_fresh)
                    && course.reviews_fetched_at.as_deref().is_some_and(detail_fresh)
            });
            fresh.then(|| db.detail(course_id)).transpose()
        })?;
        if let Some(cached) = cached {
            return Ok(cached);
        }
    }
    let _guard = state.course_refresh.lock().await;
    let mut course = state.db(|db| db.course(course_id))?;
    let has_cache = course.is_some();
    let need_detail = force_refresh
        || course
            .as_ref()
            .and_then(|course| course.detail_fetched_at.as_deref())
            .is_none_or(|timestamp| !detail_fresh(timestamp));
    let need_reviews = force_refresh
            || course
                .as_ref()
                .and_then(|course| course.reviews_fetched_at.as_deref())
                .is_none_or(|timestamp| !detail_fresh(timestamp));
    if need_detail || need_reviews {
        let refresh = async {
            let session = state.session(&key, false);
            if need_detail {
                state.load_detail(course_id, session).await?;
                course = state.db(|db| db.course(course_id))?;
            }
            // Storing fresh detail can invalidate previously fresh reviews.
            if need_reviews
                    || course
                        .as_ref()
                        .is_some_and(|course| course.reviews_fetched_at.is_none())
            {
                state
                    .load_reviews(course_id, course.is_some(), session)
                    .await?;
            }
            Ok(())
        }
        .await;
        refresh.or_else(|error| {
            if !force_refresh && has_cache && can_fall_back_to_cache(&error) {
                Ok(())
            } else {
                Err(error)
            }
        })?;
    }
    Ok(state.db(|db| db.detail(course_id))?)
}

fn reject_key_in_query(state: &AppState, query: &[&str]) -> AppResult<()> {
    let keys = state.secrets.redaction_keys()?;
    if keys
        .iter()
        .any(|key| query.iter().any(|value| value.contains(key)))
    {
        return Err(AppError::Input("搜索字段不能包含 API Key"));
    }
    Ok(())
}

#[tauri::command]
pub async fn search_courses(
    state: AppStateRef<'_>,
    query: String,
    department: Option<String>,
    order_by: Option<String>,
    page: Option<i64>,
    categories: Option<Vec<String>>,
    page_size: Option<i64>,
) -> Result<SearchCoursesResult, String> {
    let key = state.jcourse_key()?;
    let page = page.unwrap_or(1).max(1);
    let page_size = page_size.unwrap_or(PAGE_SIZE).clamp(1, PAGE_SIZE);
    let department = department.as_deref().filter(|text| !text.is_empty());
    let order_by = order_by.as_deref().filter(|text| !text.is_empty());
    let categories = categories.as_deref();
    let mut query_fields = vec![
        query.as_str(),
        department.unwrap_or(""),
        order_by.unwrap_or(""),
    ];
    query_fields.extend(categories.unwrap_or_default().iter().map(String::as_str));
    reject_key_in_query(&state, &query_fields)?;
    let result = state
        .api
        .search_courses(
            state.session(&key, false),
            CourseQuery {
                q: &query,
                department,
                categories,
                order_by,
                page,
                page_size,
            },
        )
        .await?;
    let items = state.db(|db| db.store_courses(result.items))?;
    Ok(SearchCoursesResult {
        total: result.total.unwrap_or(items.len() as i64),
        page: result.page.unwrap_or(page),
        page_size: result.page_size.unwrap_or(page_size),
        items,
    })
}

#[tauri::command]
pub async fn search_teachers(
    state: AppStateRef<'_>,
    query: String,
    page: Option<i64>,
) -> Result<SearchTeachersResult, String> {
    let key = state.jcourse_key()?;
    reject_key_in_query(&state, &[&query])?;
    let page = page.unwrap_or(1).max(1);
    let result = state
        .api
        .search_teachers(state.session(&key, false), query.trim(), page)
        .await?;
    let items: Vec<_> = result.items.into_iter().map(TeacherInfo::from).collect();
    Ok(SearchTeachersResult {
        total: result.total.unwrap_or(items.len() as i64),
        page: result.page.unwrap_or(page),
        page_size: result.page_size.unwrap_or(PAGE_SIZE),
        items,
    })
}

#[tauri::command]
pub async fn get_teacher_courses(
    state: AppStateRef<'_>,
    teacher_id: i64,
) -> Result<TeacherCoursesPayload, String> {
    if teacher_id <= 0 {
        return Err(AppError::Input("教师 ID 无效").into());
    }
    let key = state.jcourse_key()?;
    let session = state.session(&key, false);
    let (teacher, courses) = state.api.get_teacher_courses(session, teacher_id).await?;
    Ok(TeacherCoursesPayload {
        teacher: teacher.into(),
        courses: state.db(|db| db.store_courses(courses))?,
    })
}

fn emit_ai(app: &AppHandle, request_id: &str, delta: &str, done: bool, error: Option<String>) {
    let _ = app.emit(
        "ai:chunk",
        AiChunkEvent {
            request_id: request_id.to_owned(),
            delta: delta.to_owned(),
            done,
            error,
        },
    );
}

async fn summary_task(
    app: &AppHandle,
    state: &AppState,
    request_id: &str,
    ids: Vec<i64>,
    comparison: bool,
    force_refresh: bool,
) -> AppResult<AiSummaryRecord> {
    let _guard = state.ai_summary.lock().await;
    let mut data = state.cached_data(&ids)?;
    let scope_key = if comparison {
        let mut sorted = ids.clone();
        sorted.sort_unstable();
        let sorted_ids = sorted
            .iter()
            .map(i64::to_string)
            .collect::<Vec<_>>()
            .join(",");
        format!("compare:{sorted_ids}")
    } else {
        format!("course:{}", ids[0])
    };
    let missing = data
        .iter()
        .filter(|item| item.course.reviews_fetched_at.is_none())
        .map(|item| item.course.id)
        .collect::<Vec<_>>();
    if !missing.is_empty() && state.secrets.status(Secret::Jcourse)?.configured {
        let sync = review_batch(app, state, missing, false).await?;
        if sync.cancelled {
            return Err(AppError::Cancelled);
        }
        if sync.paused_by_rate_limit {
            return Err(AppError::PausedRateLimit);
        }
        if let Some(message) = sync.error_message {
            return Err(AppError::SyncFailed(message));
        }
        data = state.cached_data(&ids)?;
    }
    // Snapshot connection settings and their key together with respect to save_ai_config.
    let (settings, mut record, connection) = state.db(|db| {
        let settings = ai_settings(db)?;
        let provider = settings.active_provider;
        let mut record =
            ai::summary_record(scope_key, &data, provider, &settings.get(provider).model);
        if data.iter().all(|item| item.reviews.is_empty()) {
            record.content = if data
                .iter()
                .any(|item| item.course.reviews_fetched_at.is_none())
            {
                "暂无已缓存的评价。拉取课程评价后即可生成总结。".into()
            } else {
                "所选课程暂无评价，无需调用 AI 总结。".into()
            };
            return Ok((settings, record, None));
        }
        if !force_refresh {
            let legacy_key =
                ai::legacy_summary_cache_key(&record.scope_key, &data, &settings.get(provider).model);
            let cached = db
                .summary(&record.cache_key)?
                .or(db.summary(&legacy_key)?)
                .filter(|cached| cached.provider == provider.id());
            if let Some(cached) = cached {
                return Ok((settings, cached, None));
            }
        }
        if !settings.privacy_accepted {
            return Err(AppError::Input("请先在设置中确认 AI 隐私提示"));
        }
        let key = state
            .secrets
            .ai_key(
                provider,
                &ai::completion_url(&settings.get(provider).base_url)?,
            )?
            .ok_or(AppError::Input("尚未配置当前 AI 服务的 API Key"))?;
        let keys = state.secrets.redaction_keys()?;
        Ok((settings, record, Some((key, keys))))
    })?;
    let Some((key, keys)) = connection else {
        return Ok(record);
    };
    let (prompt, sample_count) = ai::prompt(&data, comparison, &keys);
    record.sample_count = sample_count;
    record.content = ai::stream_summary(
        &state.ai_client,
        settings.get(settings.active_provider),
        &key,
        &prompt,
        &keys,
        |delta| emit_ai(app, request_id, delta, false, None),
    )
    .await?;
    state.db(|db| db.store_summary(&record))?;
    Ok(record)
}

async fn run_ai(
    app: &AppHandle,
    state: &AppState,
    request_id: &str,
    ids: Vec<i64>,
    comparison: bool,
    force_refresh: bool,
) -> AppResult<AiSummaryRecord> {
    let result = async {
        let ids = course_ids(ids)?;
        if (comparison && !(2..=8).contains(&ids.len())) || (!comparison && ids.len() != 1) {
            return Err(AppError::Input("请选择 2 至 8 门课程进行对比"));
        }
        summary_task(app, state, request_id, ids, comparison, force_refresh).await
    }
    .await;
    emit_ai(
        app,
        request_id,
        "",
        true,
        result.as_ref().err().map(ToString::to_string),
    );
    result
}

#[tauri::command]
pub async fn get_cached_ai_summary(
    state: AppStateRef<'_>,
    course_ids: Vec<i64>,
    comparison: bool,
) -> Result<Option<AiSummaryRecord>, String> {
    let mut ids = self::course_ids(course_ids)?;
    if ids.is_empty() {
        return Ok(None);
    }
    if !comparison {
        ids.truncate(1);
    }
    let scope_key = if comparison {
        let sorted_ids = ids
            .iter()
            .map(i64::to_string)
            .collect::<Vec<_>>()
            .join(",");
        format!("compare:{sorted_ids}")
    } else {
        format!("course:{}", ids[0])
    };
    let mut summary = match state.db(|db| db.latest_summary_by_scope(&scope_key))? {
        Some(record) => record,
        None => return Ok(None),
    };
    if let Ok(data) = state.cached_data(&ids) {
        let all_fetched = data.len() == ids.len()
            && data.iter().all(|item| item.course.reviews_fetched_at.is_some());
        if all_fetched && ai::is_summary_stale(&summary, &data) {
            summary.is_stale = Some(true);
        }
    }
    Ok(Some(summary))
}

#[tauri::command]
pub async fn summarize_course_ai(
    app: AppHandle,
    state: AppStateRef<'_>,
    request_id: String,
    course_id: i64,
    force_refresh: bool,
) -> Result<AiSummaryRecord, String> {
    Ok(run_ai(
        &app,
        &state,
        &request_id,
        vec![course_id],
        false,
        force_refresh,
    )
    .await?)
}

#[tauri::command]
pub async fn compare_courses_ai(
    app: AppHandle,
    state: AppStateRef<'_>,
    request_id: String,
    course_ids: Vec<i64>,
    force_refresh: bool,
) -> Result<AiSummaryRecord, String> {
    Ok(run_ai(&app, &state, &request_id, course_ids, true, force_refresh).await?)
}

#[tauri::command]
pub async fn generate_ai_chat_pack(
    app: AppHandle,
    state: AppStateRef<'_>,
    course_ids: Vec<i64>,
    title: Option<String>,
    user_preference: Option<String>,
    ensure_reviews: bool,
) -> Result<AiChatPackResult, String> {
    let ids = self::course_ids(course_ids)?;
    if ids.is_empty() {
        return Err(AppError::Input("请至少选择一门课程").into());
    }
    let mut data = state.cached_data(&ids)?;
    if ensure_reviews && state.secrets.status(Secret::Jcourse)?.configured {
        let missing = data
            .iter()
            .filter(|item| item.course.reviews_fetched_at.is_none())
            .map(|item| item.course.id)
            .collect::<Vec<_>>();
        if !missing.is_empty() {
            // The progress event reports a pause or upstream error. The pack still includes what is cached.
            review_batch(&app, &state, missing, false).await?;
            data = state.cached_data(&ids)?;
        }
    }
    let keys = state.secrets.redaction_keys()?;
    Ok(ai::chat_pack(
        &data,
        title.as_deref(),
        user_preference.as_deref(),
        &keys,
    ))
}

fn export_data(
    state: &AppState,
    watchlist: Option<&str>,
    ids: Option<Vec<i64>>,
    with_reviews: bool,
) -> AppResult<Vec<CourseData>> {
    let ids = ids.map(course_ids).transpose()?;
    let keys = state.secrets.redaction_keys()?;
    state.db(|db| {
        db.courses_for_export(watchlist, ids.as_deref())?
            .into_iter()
            .map(|mut course| {
                course.name = ai::redact(&course.name, &keys);
                course.moderator_remark = ai::redact(&course.moderator_remark, &keys);
                let reviews = if with_reviews {
                    db.reviews(course.id)?
                        .into_iter()
                        .map(|mut r| {
                            r.content = ai::redact(&r.content, &keys);
                            r.moderator_remark = ai::redact(&r.moderator_remark, &keys);
                            r
                        })
                        .collect()
                } else {
                    Vec::new()
                };
                let ai_summary = db.latest_summary(course.id)?.map(|mut s| {
                    s.content = ai::redact(&s.content, &keys);
                    s
                });
                Ok(CourseData {
                    course,
                    reviews,
                    ai_summary,
                })
            })
            .collect()
    })
}

async fn blocking<T: Send + 'static>(
    work: impl FnOnce() -> AppResult<T> + Send + 'static,
) -> AppResult<T> {
    tauri::async_runtime::spawn_blocking(work)
        .await
        .map_err(|_| AppError::State)?
}

#[tauri::command]
pub async fn export_excel(
    state: AppStateRef<'_>,
    file_path: String,
    watchlist_id: Option<String>,
    course_ids: Option<Vec<i64>>,
    plan_rows: Option<Vec<[export::PlanCell; 9]>>,
) -> Result<ExportResult, String> {
    let path = state.export_path(&file_path)?;
    let data = export_data(&state, watchlist_id.as_deref(), course_ids, true)?;
    Ok(blocking(move || {
        export::excel(&path, &data, plan_rows.as_deref().unwrap_or_default())
    })
    .await?)
}

#[tauri::command]
pub async fn export_csv(
    state: AppStateRef<'_>,
    file_path: String,
    watchlist_id: Option<String>,
    course_ids: Option<Vec<i64>>,
) -> Result<ExportResult, String> {
    let path = state.export_path(&file_path)?;
    let data = export_data(&state, watchlist_id.as_deref(), course_ids, false)?;
    Ok(blocking(move || export::csv(&path, &data)).await?)
}

#[tauri::command]
pub async fn export_markdown_file(
    state: AppStateRef<'_>,
    file_path: String,
    content: String,
) -> Result<ExportResult, String> {
    let path = state.export_path(&file_path)?;
    let content = ai::redact(&content, &state.secrets.redaction_keys()?);
    Ok(blocking(move || export::markdown(&path, &content)).await?)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[tokio::test]
    async fn code_sync_collects_all_116_matches_across_pages() {
        let courses = fetch_code_courses("MARX1205", |page| async move {
            let ids = match page {
                1 => 1..=100,
                2 => 100..=117, // One repeated ID and one different course code.
                _ => panic!("unexpected page {page}"),
            };
            let items = ids
                .map(|id| {
                    json!({
                        "id": id, "name": "课程",
                        "code": if id == 117 { "MARX1205H" } else { "marx1205" },
                    })
                })
                .collect::<Vec<_>>();
            Ok(serde_json::from_value(json!({ "items": items, "total": 118 })).unwrap())
        })
        .await
        .unwrap();
        assert_eq!(
            courses.iter().map(|c| c.id).collect::<Vec<_>>(),
            (1..=116).collect::<Vec<_>>()
        );

        let dir = tempfile::tempdir().unwrap();
        let mut db = Db::open(dir.path()).unwrap();
        let key = "code_sync:MARX1205";
        db.store_synced_courses(key, courses).unwrap();
        assert!(db.course(116).unwrap().is_some());
        assert!(db.course(117).unwrap().is_none());
        assert!(fresh(&db.setting(key).unwrap().unwrap()));
    }

    #[tokio::test]
    async fn premature_empty_page_is_not_a_successful_sync() {
        let result = fetch_code_courses("CS1501", |page| async move {
            let body = if page == 1 {
                json!({"total":2,"items":[{"id":1,"code":"CS1501","name":"课程"}]})
            } else {
                json!({"items":[]})
            };
            Ok(serde_json::from_value(body).unwrap())
        })
        .await;
        assert!(matches!(result, Err(AppError::Response)));
    }

    #[tokio::test]
    async fn code_sync_rejects_unfinished_pagination() {
        for fail_on_second_page in [true, false] {
            let mut requests = 0;
            let result = fetch_code_courses("MARX1205", |page| {
                requests += 1;
                async move {
                    if fail_on_second_page && page == 2 {
                        return Err(AppError::Network);
                    }
                    Ok(serde_json::from_value(json!({
                        "items": [{ "id": page, "code": "MARX1205", "name": "课程" }],
                        "total": 2001,
                    }))
                    .unwrap())
                }
            })
            .await;
            assert!(result.is_err());
            assert_eq!(requests, if fail_on_second_page { 2 } else { 20 });
        }
    }

    #[test]
    fn detail_and_review_cache_expires_after_seven_days() {
        let now = DateTime::parse_from_rfc3339("2026-12-02T12:00:00Z")
            .unwrap()
            .with_timezone(&Utc);
        let ttl = ChronoDuration::days(7);
        for (timestamp, expected) in [
            ("2026-12-02T12:00:00Z", true),
            ("2026-11-25T20:00:00.001+08:00", true),
            ("2026-11-25T12:00:00Z", false),
            ("2026-11-25T11:59:59Z", false),
            ("2026-12-02T12:00:01Z", false),
            ("invalid", false),
        ] {
            assert_eq!(fresh_at(timestamp, now, ttl), expected, "{timestamp}");
        }
        assert!(detail_fresh(&Utc::now().to_rfc3339()));
        assert!(!detail_fresh(
            &(Utc::now() - ChronoDuration::days(8)).to_rfc3339()
        ));
    }

    #[test]
    fn version_comparison_uses_numeric_semver_components() {
        for (current, latest, expected) in [
            ("0.3.0", "0.3.1", true),
            ("0.9.99", "V0.10.0", true),
            ("v0.99.99", "1.0.0", true),
            ("0.3.0", "v0.3.0", false),
            ("0.3.0", "0.2.99", false),
            ("0.3.0", "0.3.1-rc.1+build.5", true),
            ("0.3.0-rc.1", "0.3.0+build.5", false),
            ("0.3.0", "0.4", false),
            ("0.3.0", "0.04.0", false),
            ("0.3.0", "unreleased", false),
            ("0.3.0", "18446744073709551616.0.0", false),
            ("invalid", "1.0.0", false),
        ] {
            assert_eq!(
                is_newer_version(current, latest),
                expected,
                "{current} -> {latest}"
            );
        }
    }

    #[test]
    fn ai_connection_reuses_saved_key_only_for_the_provider_origin() {
        let dir = tempfile::tempdir().unwrap();
        let state = AppState::new(dir.path()).unwrap();
        let mut settings = AiSettings::default();
        settings.custom.base_url = "https://api.example.test/v1".into();
        state
            .db(|db| db.set_setting(AI_CONFIG, &serde_json::to_string(&settings)?))
            .unwrap();
        std::fs::write(
            dir.path().join("secrets.json"),
            json!({
                "ai_api_key_custom": json!({"key":"saved-key", "origin":"https://api.example.test"}).to_string(),
                "ai_api_key_deepseek": "other-key",
            })
            .to_string(),
        )
        .unwrap();

        let resolve_key = |base_url: &str, api_key: Option<&str>| {
            let url = ai::completion_url(base_url).unwrap();
            let input = TestAiConnectionInput {
                provider: Provider::Custom,
                base_url: base_url.into(),
                model: "test-model".into(),
                api_key: api_key.map(str::to_owned),
            };
            ai_connection_key(&state, &input, &url)
        };
        for base_url in [
            "https://other.example.test/v1",
            "https://api.example.test:8443/v1",
            "https://api.deepseek.com",
        ] {
            for api_key in [None, Some("  ")] {
                let error = resolve_key(base_url, api_key).unwrap_err().to_string();
                assert!(error.contains("请重新输入 API Key"), "{base_url}: {error}");
            }
        }
        assert_eq!(
            resolve_key("https://other.example.test/v1", Some(" new-key ")).unwrap(),
            "new-key"
        );
        assert_eq!(
            resolve_key("https://API.EXAMPLE.TEST:443/v2", None).unwrap(),
            "saved-key"
        );
    }

    #[test]
    fn schedule_matches_exact_teacher_names_and_compares_only_other_picked_classes() {
        const TERM: &str = "2026-2027_1";
        let dir = tempfile::tempdir().unwrap();
        let mut db = Db::open(dir.path()).unwrap();
        let watchlist = db.create_watchlist("选课").unwrap();
        let id = &watchlist.id;
        db.add_codes(id, &["CS1501".into(), "MATH1205H".into(), "PE001".into()])
            .unwrap();
        db.set_watchlist_term(id, TERM, "电院").unwrap();
        let course = |id, code, name, teacher, score, count| {
            serde_json::from_value(json!({
                "id": id, "code": code, "name": name,
                "main_teacher": {"id": id, "name": teacher},
                "rating": {"score": score, "count": count}
            }))
            .unwrap()
        };
        db.store_courses(vec![
            course(1, "CS1501", "计算机科学", "张三", 4.3, 2),
            course(2, "CS1501", "计算机科学", "张三丰", 4.9, 5),
            course(3, "CS1501", "计算机科学", "王五", 4.6, 3),
            course(4, "MATH1205H", "数学分析", "张三", 4.8, 4),
            course(5, "PE001", "体育", "周老师", 4.1, 1),
        ])
        .unwrap();
        db.toggle_star_course(1).unwrap();

        let lesson =
            |id: &str, code: &str, name: &str, main_teacher: &str, teachers: &str, time| {
                CatalogLesson {
                    term_id: TERM.into(),
                    jxb_id: id.into(),
                    code: code.into(),
                    name: name.into(),
                    main_teacher: main_teacher.into(),
                    teachers: teachers.into(),
                    time_slots: catalog::parse_schedule_slots(time, "", "", None, None, None),
                    credit: 4.0,
                    course_nature: "必修".into(),
                    department: "开课学院".into(),
                    ..CatalogLesson::default()
                }
            };
        let lessons = [
            lesson(
                "c1",
                "CS1501",
                "计算机科学",
                " 张三 ",
                "王五,张三丰",
                "星期一第1-2节{1-16周(单)}",
            ),
            lesson(
                "c2",
                "CS1501",
                "计算机科学",
                "未知",
                "李四， 王五",
                "星期一第1-2节{1-16周(双)}",
            ),
            lesson("c3", "CS1501", "计算机科学", "", "张", "星期一第2节{1周}"),
            lesson(
                "m1",
                "MATH1205H",
                "数学分析",
                "张三",
                "",
                "星期一第2节{1周}",
            ),
            lesson(
                "m2",
                "MATH1205H",
                "数学分析",
                "未缓存",
                "",
                "星期一第2节{2周}",
            ),
        ];
        db.replace_catalog_lessons(TERM, &lessons, "2026-09-06")
            .unwrap();
        db.set_watchlist_pick(id, "CS1501", TERM, Some("c1"))
            .unwrap();
        db.set_watchlist_pick(id, "MATH1205H", TERM, Some("m1"))
            .unwrap();

        let schedule = watchlist_schedule(&db, id, None).unwrap();
        assert!(schedule.catalog_synced);
        assert_eq!(schedule.term_id, TERM);
        assert_eq!(schedule.term_updated_at, "2026-09-06");
        assert_eq!(schedule.group_name, "电院");
        assert_eq!(schedule.watchlist_id, *id);
        let cs = &schedule.entries[0];
        assert_eq!(cs.picked_jxb_id.as_deref(), Some("c1"));
        assert_eq!(cs.course_name, "计算机科学");
        assert_eq!(cs.course_nature, "必修");
        assert_eq!(cs.best_offered_score, Some(4.6));
        assert_eq!(cs.total_reviews, 10);
        assert_eq!(cs.all_cached_courses.len(), 3);
        assert_eq!(cs.offered_classes.len(), 3);
        let [primary, secondary, unmatched] = &*cs.offered_classes else {
            panic!("expected three teaching classes");
        };
        assert!(primary.picked);
        assert_eq!(primary.matched_course.as_ref().unwrap().id, 1);
        assert!(primary.matched_course.as_ref().unwrap().starred);
        assert_eq!(primary.conflicts_with, ["MATH1205H 数学分析"]);
        assert_eq!(secondary.matched_course.as_ref().unwrap().id, 3);
        assert!(secondary.conflicts_with.is_empty());
        assert!(unmatched.matched_course.is_none());
        assert_eq!(unmatched.conflicts_with, ["MATH1205H 数学分析"]);
        assert_eq!(
            schedule.entries[1].offered_classes[0]
                .matched_course
                .as_ref()
                .unwrap()
                .id,
            4
        );
        assert_eq!(
            schedule.entries[1].offered_classes[0].conflicts_with,
            ["CS1501 计算机科学"]
        );
        assert_eq!(schedule.entries[2].course_name, "体育");
        assert!(schedule.entries[2].offered_classes.is_empty());

        let other = watchlist_schedule(&db, id, Some("2026-2027_2")).unwrap();
        assert!(!other.catalog_synced);
        assert!(other
            .entries
            .iter()
            .all(|entry| entry.picked_jxb_id.is_none()));
        db.replace_catalog_lessons(TERM, &lessons[..3], "2026-09-07")
            .unwrap();
        let refreshed = watchlist_schedule(&db, id, None).unwrap();
        assert!(refreshed.entries[1].picked_jxb_id.is_none());
        assert!(refreshed.entries[0].offered_classes[0]
            .conflicts_with
            .is_empty());
    }
}
