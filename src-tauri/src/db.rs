use crate::{
    catalog::{group_names, validate_term_id},
    error::{AppError, Result},
    models::{
        AiSummaryRecord, CacheStats, CatalogGroupOption, CatalogLesson, CatalogQueryInput,
        CatalogQueryResult, CatalogSemester, CatalogSyncResult, CourseApiItem, CourseDetailPayload,
        CourseItem, RatingInfo, RawSyncPlan, ReviewItem, SyncPlanInput, SyncPlanTarget,
        TeacherInfo, TrendPoint, WatchlistCodeGroup, WatchlistDetail, WatchlistSummary,
    },
    parser::{normalize_code, repair_teacher_name},
};
use chrono::{SecondsFormat, Utc};
use rusqlite::{params, Connection, OptionalExtension, Row, Transaction, TransactionBehavior};
use std::{
    collections::{BTreeMap, BTreeSet},
    fs,
    path::{Path, PathBuf},
    time::Duration,
};
use uuid::Uuid;

#[path = "plan_data.rs"]
mod plan_data;

fn now() -> String {
    Utc::now().to_rfc3339_opts(SecondsFormat::Millis, true)
}

const SCHEMA: &str = "
CREATE TABLE IF NOT EXISTS watchlists (
    id TEXT PRIMARY KEY, name TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS trial_snapshots (
    watchlist_id TEXT PRIMARY KEY REFERENCES watchlists(id) ON DELETE CASCADE, data TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS lottery_audits (
    watchlist_id TEXT PRIMARY KEY REFERENCES watchlists(id) ON DELETE CASCADE, data TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS rush_plans (
    watchlist_id TEXT NOT NULL REFERENCES watchlists(id) ON DELETE CASCADE,
    term_id TEXT NOT NULL, data TEXT NOT NULL, PRIMARY KEY(watchlist_id,term_id)
);
CREATE TABLE IF NOT EXISTS watchlist_codes (
    watchlist_id TEXT NOT NULL REFERENCES watchlists(id) ON DELETE CASCADE,
    code TEXT NOT NULL, note TEXT NOT NULL DEFAULT '', added_at TEXT NOT NULL,
    PRIMARY KEY (watchlist_id, code)
);
CREATE TABLE IF NOT EXISTS courses (
    id INTEGER PRIMARY KEY, code TEXT NOT NULL, name TEXT NOT NULL,
    credit REAL NOT NULL DEFAULT 0, department TEXT NOT NULL DEFAULT '',
    language TEXT NOT NULL DEFAULT '', last_semester TEXT NOT NULL DEFAULT '',
    target_years_json TEXT NOT NULL DEFAULT '[]', categories_json TEXT NOT NULL DEFAULT '[]',
    main_teacher_id INTEGER, main_teacher_name TEXT NOT NULL DEFAULT '',
    main_teacher_title TEXT NOT NULL DEFAULT '', main_teacher_department TEXT NOT NULL DEFAULT '',
    rating_count INTEGER NOT NULL DEFAULT 0, rating_avg REAL NOT NULL DEFAULT 0,
    rating_score REAL NOT NULL DEFAULT 0, rating_dist_json TEXT NOT NULL DEFAULT '[0,0,0,0,0]',
    moderator_remark TEXT NOT NULL DEFAULT '', detail_json TEXT,
    summary_fetched_at TEXT NOT NULL, detail_fetched_at TEXT, reviews_fetched_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_courses_code ON courses(code);
CREATE INDEX IF NOT EXISTS idx_courses_teacher ON courses(main_teacher_id);
CREATE TABLE IF NOT EXISTS reviews (
    id INTEGER PRIMARY KEY, course_id INTEGER NOT NULL,
    semester TEXT NOT NULL DEFAULT '', score TEXT NOT NULL DEFAULT '',
    rating INTEGER NOT NULL DEFAULT 0, content TEXT NOT NULL,
    moderator_remark TEXT NOT NULL DEFAULT '', like_count INTEGER NOT NULL DEFAULT 0,
    dislike_count INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL, updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_reviews_course ON reviews(course_id);
CREATE TABLE IF NOT EXISTS review_trends (
    course_id INTEGER NOT NULL, semester TEXT NOT NULL, avg REAL NOT NULL, count INTEGER NOT NULL,
    PRIMARY KEY (course_id, semester)
);
CREATE TABLE IF NOT EXISTS ai_summaries (
    cache_key TEXT PRIMARY KEY, scope_key TEXT NOT NULL, provider TEXT NOT NULL,
    model TEXT NOT NULL, sample_count INTEGER NOT NULL, content TEXT NOT NULL, created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_ai_summaries_scope ON ai_summaries(scope_key, created_at);
CREATE TABLE IF NOT EXISTS app_settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS catalog_semesters (
    term_id TEXT PRIMARY KEY,
    year TEXT NOT NULL,
    semester TEXT NOT NULL,
    updated_at TEXT NOT NULL DEFAULT '',
    first_day TEXT NOT NULL DEFAULT '',
    fetched_at TEXT NOT NULL DEFAULT '',
    lesson_count INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS catalog_lessons (
    term_id TEXT NOT NULL,
    jxb_id TEXT NOT NULL,
    jxbmc TEXT NOT NULL DEFAULT '',
    code TEXT NOT NULL,
    name TEXT NOT NULL,
    credit REAL NOT NULL DEFAULT 0,
    department TEXT NOT NULL DEFAULT '',
    main_teacher TEXT NOT NULL DEFAULT '',
    teachers TEXT NOT NULL DEFAULT '',
    schedule_text TEXT NOT NULL DEFAULT '',
    time_slots_json TEXT NOT NULL DEFAULT '[]',
    location TEXT NOT NULL DEFAULT '',
    campus TEXT NOT NULL DEFAULT '',
    jxbzc TEXT NOT NULL DEFAULT '',
    course_nature TEXT NOT NULL DEFAULT '',
    note TEXT NOT NULL DEFAULT '',
    enrolled_count INTEGER NOT NULL DEFAULT 0,
    capacity INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (term_id, jxb_id)
);
CREATE INDEX IF NOT EXISTS idx_catalog_term_code ON catalog_lessons (term_id, code);
CREATE TABLE IF NOT EXISTS starred_courses (
    course_id INTEGER PRIMARY KEY,
    created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS watchlist_picks (
    watchlist_id TEXT NOT NULL REFERENCES watchlists(id) ON DELETE CASCADE,
    code TEXT NOT NULL,
    term_id TEXT NOT NULL,
    jxb_id TEXT NOT NULL,
    updated_at TEXT NOT NULL,
    PRIMARY KEY (watchlist_id, code)
);
";

const COURSE_COLUMNS: &str = "
    c.id, c.code, c.name, c.credit, c.department, c.language, c.last_semester,
    c.target_years_json, c.categories_json, c.main_teacher_id, c.main_teacher_code,
    c.main_teacher_name, c.main_teacher_department, c.main_teacher_title,
    c.rating_count, c.rating_avg, c.rating_score, c.rating_dist_json, c.moderator_remark,
    c.summary_fetched_at, c.detail_fetched_at, c.reviews_fetched_at,
    (SELECT COUNT(*) FROM reviews r WHERE r.course_id = c.id),
    EXISTS(SELECT 1 FROM ai_summaries a WHERE a.scope_key = 'course:' || c.id),
    s.course_id IS NOT NULL
";
const COURSE_FROM: &str = "FROM courses c LEFT JOIN starred_courses s ON s.course_id = c.id";
const COURSE_ORDER: &str = "ORDER BY c.code, c.rating_score DESC, c.rating_count DESC, c.id";
const WATCHLIST_SELECT: &str = "
    SELECT w.id, w.name,
        (SELECT COUNT(*) FROM watchlist_codes wc WHERE wc.watchlist_id = w.id),
        (SELECT COUNT(*) FROM watchlist_codes wc JOIN courses c ON c.code = wc.code
            WHERE wc.watchlist_id = w.id),
        w.created_at, w.updated_at, w.term_id, w.group_name
    FROM watchlists w";
const AI_COLUMNS: &str = "cache_key, scope_key, provider, model, sample_count, content, created_at";
const SEMESTER_COLUMNS: &str = "term_id, year, semester, updated_at, first_day,
    NULLIF(fetched_at, ''), lesson_count, installed_updated_at";
const LESSON_COLUMNS: &str = "term_id, jxb_id, jxbmc, code, name, credit, department,
    main_teacher, teachers, schedule_text, time_slots_json, location, campus, jxbzc, course_nature,
    note, enrolled_count, capacity, main_teacher_id, main_teacher_code";
const CATALOG_INDEX_FETCHED: &str = "catalog_index_fetched";

pub struct Db {
    connection: Connection,
    path: PathBuf,
}

pub struct CourseData {
    pub course: CourseItem,
    pub reviews: Vec<ReviewItem>,
    pub ai_summary: Option<AiSummaryRecord>,
}

fn normalize_fullwidth_ascii(raw: &str) -> String {
    raw.chars()
        .map(|c| match c {
            '\u{FF01}'..='\u{FF5E}' => char::from_u32(c as u32 - 0xFEE0).unwrap_or(c),
            '\u{3000}' => ' ',
            _ => c,
        })
        .collect()
}

fn normalize_group_text(raw: &str) -> String {
    normalize_fullwidth_ascii(raw)
        .to_lowercase()
        .chars()
        .filter(|c| !c.is_whitespace() && !matches!(c, '(' | ')' | '（' | '）' | '-' | '—' | '_' | '·' | '/'))
        .collect()
}

fn is_ordered_subsequence(needle: &str, haystack: &str) -> bool {
    let mut n_chars = needle.chars();
    let Some(mut cur) = n_chars.next() else {
        return true;
    };
    for h in haystack.chars() {
        if h == cur {
            if let Some(next) = n_chars.next() {
                cur = next;
            } else {
                return true;
            }
        }
    }
    false
}

fn expand_group_query_token(tok: &str) -> String {
    let mut s = normalize_fullwidth_ascii(tok).to_lowercase();
    let bytes = s.as_bytes();
    if bytes.len() >= 2
        && bytes[0] == b'2'
        && bytes[1].is_ascii_digit()
        && (bytes.len() == 2 || !bytes[2].is_ascii_digit())
    {
        s = format!("20{s}");
    }
    for (alias, target) in [
        ("电院信息", "电子信息"),
        ("机动", "机械"),
        ("电院", "电子信息"),
        ("船建", "船舶"),
        ("生医工", "生物医学工程"),
        ("密院", "密西根"),
        ("安泰", "经济管理"),
        ("经管", "经济管理"),
        ("农生", "农业与生物"),
        ("药院", "药学"),
        ("化院", "化学"),
        ("物院", "物理"),
        ("数院", "数学"),
        ("外院", "外国语"),
        ("凯原", "法学"),
    ] {
        if s.contains(alias) {
            s = s.replace(alias, target);
        }
    }
    s
}

fn matches_group_query(group_name: &str, query: &str) -> bool {
    let q = normalize_fullwidth_ascii(query);
    let q = q.trim();
    if q.is_empty() {
        return true;
    }
    let lower_name = normalize_fullwidth_ascii(group_name).to_lowercase();
    let lower_q = q.to_lowercase();
    if lower_name.contains(&lower_q) {
        return true;
    }
    let norm_name = normalize_group_text(&lower_name);
    let tokens: Vec<&str> = lower_q.split_whitespace().collect();
    if tokens.len() > 1 {
        return tokens.iter().all(|tok| {
            let expanded = expand_group_query_token(tok);
            let nt = normalize_group_text(&expanded);
            let nt = nt.strip_suffix('班').unwrap_or(&nt);
            nt.is_empty() || norm_name.contains(nt) || is_ordered_subsequence(nt, &norm_name)
        });
    }
    let expanded = expand_group_query_token(&lower_q);
    let norm_q = normalize_group_text(&expanded);
    let norm_q = norm_q.strip_suffix('班').unwrap_or(&norm_q);
    norm_q.is_empty() || norm_name.contains(norm_q) || is_ordered_subsequence(norm_q, &norm_name)
}

impl Db {
    pub fn open(data_dir: &Path) -> Result<Self> {
        fs::create_dir_all(data_dir)?;
        let path = data_dir.join("sjtu_course_studio.db");
        let mut connection = Connection::open(&path)?;
        connection.busy_timeout(Duration::from_secs(5))?;
        connection.pragma_update(None, "journal_mode", "WAL")?;
        connection.pragma_update(None, "foreign_keys", "ON")?;
        let tx = connection.transaction_with_behavior(TransactionBehavior::Immediate)?;
        tx.execute_batch(SCHEMA)?;
        // Teacher codes are exposed by IPC but were omitted from the original cache schema.
        if !tx.query_row(
            "SELECT EXISTS(SELECT 1 FROM pragma_table_info('courses') WHERE name = 'main_teacher_code')",
            [], |row| row.get::<_, bool>(0),
        )? {
            tx.execute_batch("ALTER TABLE courses ADD COLUMN main_teacher_code TEXT NOT NULL DEFAULT ''")?;
        }
        if !tx.query_row(
            "SELECT EXISTS(SELECT 1 FROM pragma_table_info('catalog_lessons') WHERE name='main_teacher_id')",
            [], |row| row.get::<_, bool>(0),
        )? {
            tx.execute_batch("ALTER TABLE catalog_lessons ADD COLUMN main_teacher_id INTEGER;
                ALTER TABLE catalog_lessons ADD COLUMN main_teacher_code TEXT NOT NULL DEFAULT '';")?;
        }
        let watchlist_columns = {
            let mut stmt = tx.prepare("PRAGMA table_info(watchlists)")?;
            let columns = stmt
                .query_map([], |row| row.get::<_, String>(1))?
                .collect::<rusqlite::Result<BTreeSet<_>>>()?;
            columns
        };
        for column in ["term_id", "group_name", "sync_id"] {
            if !watchlist_columns.contains(column) {
                tx.execute_batch(&format!(
                    "ALTER TABLE watchlists ADD COLUMN {column} TEXT NOT NULL DEFAULT ''"
                ))?;
            }
        }
        if !tx.query_row(
            "SELECT EXISTS(SELECT 1 FROM pragma_table_info('catalog_semesters') WHERE name='installed_updated_at')",
            [], |row| row.get::<_, bool>(0),
        )? {
            tx.execute_batch("ALTER TABLE catalog_semesters ADD COLUMN installed_updated_at TEXT NOT NULL DEFAULT ''")?;
        }
        // Earlier rows did not retain the source masks. Refill them on the next sync.
        let version: Option<String> = tx
            .query_row(
                "SELECT value FROM app_settings WHERE key='catalog_parser_version'",
                [],
                |row| row.get(0),
            )
            .optional()?;
        if version.as_deref() != Some("4") {
            tx.execute_batch("DELETE FROM catalog_lessons;
                UPDATE catalog_semesters SET installed_updated_at='', fetched_at='', lesson_count=0;")?;
            set_setting(&tx, "catalog_parser_version", "4")?;
        }
        ensure_watchlist(&tx)?;
        tx.commit()?;
        Ok(Self { connection, path })
    }

    pub fn setting(&self, key: &str) -> Result<Option<String>> {
        Ok(self
            .connection
            .query_row(
                "SELECT value FROM app_settings WHERE key=?1",
                [key],
                |row| row.get(0),
            )
            .optional()?)
    }

    pub fn set_setting(&self, key: &str, value: &str) -> Result<()> {
        set_setting(&self.connection, key, value)
    }

    pub fn delete_setting(&self, key: &str) -> Result<()> {
        self.connection
            .execute("DELETE FROM app_settings WHERE key=?1", [key])?;
        Ok(())
    }

    pub fn cache_stats(&self) -> Result<CacheStats> {
        let mut status = self.connection.query_row(
            "SELECT (SELECT COUNT(*) FROM courses), (SELECT COUNT(*) FROM reviews),
                    (SELECT COUNT(*) FROM ai_summaries), (SELECT COUNT(*) FROM watchlists)",
            [],
            |row| {
                Ok(CacheStats {
                    course_count: row.get(0)?,
                    review_count: row.get(1)?,
                    ai_summary_count: row.get(2)?,
                    watchlist_count: row.get(3)?,
                    db_size_bytes: 0,
                })
            },
        )?;
        for path in [
            &self.path,
            &self.path.with_extension("db-wal"),
            &self.path.with_extension("db-shm"),
        ] {
            match fs::metadata(path) {
                Ok(metadata) => status.db_size_bytes += metadata.len() as i64,
                Err(error) if error.kind() == std::io::ErrorKind::NotFound => (),
                Err(error) => return Err(error.into()),
            }
        }
        Ok(status)
    }

    pub fn clear_cache(&mut self, scope: &str) -> Result<CacheStats> {
        let sql = match scope {
            "reviews" => {
                "DELETE FROM reviews; DELETE FROM review_trends;
                UPDATE courses SET reviews_fetched_at=NULL;"
            }
            "ai" => "DELETE FROM ai_summaries;",
            "all" => {
                "DELETE FROM reviews; DELETE FROM review_trends;
                DELETE FROM ai_summaries; DELETE FROM courses;
                DELETE FROM catalog_lessons; DELETE FROM catalog_semesters;
                DELETE FROM app_settings WHERE key LIKE 'code_sync:%' OR key = 'catalog_index_fetched';"
            }
            _ => return Err(AppError::Input("未知的缓存清理范围")),
        };
        let tx = self.connection.transaction()?;
        tx.execute_batch(sql)?;
        tx.commit()?;
        self.cache_stats()
    }

    pub fn list_watchlists(&self) -> Result<Vec<WatchlistSummary>> {
        let mut stmt = self.connection.prepare_cached(&format!(
            "{WATCHLIST_SELECT} ORDER BY w.created_at, w.rowid"
        ))?;
        let rows = stmt
            .query_map([], watchlist_from_row)?
            .collect::<rusqlite::Result<_>>()?;
        Ok(rows)
    }

    pub fn watchlist(&self, id: &str) -> Result<WatchlistSummary> {
        Ok(self
            .connection
            .query_row(
                &format!("{WATCHLIST_SELECT} WHERE w.id=?1"),
                [id],
                watchlist_from_row,
            )
            .optional()?
            .ok_or(AppError::NotFound("课表方案"))?)
    }

    pub fn read_sync_plans(&self) -> Result<Vec<RawSyncPlan>> {
        let mut stmt = self.connection.prepare(
            "SELECT id, COALESCE(NULLIF(sync_id,''),id), name, term_id, group_name
             FROM watchlists ORDER BY created_at, rowid",
        )?;
        let mut rows = stmt.query([])?;
        let mut plans = Vec::new();
        while let Some(row) = rows.next()? {
            let id: String = row.get(0)?;
            let codes = self
                .watchlist_codes(&id)?
                .into_iter()
                .map(|c| c.0)
                .collect();
            let mut picks = BTreeMap::<String, BTreeMap<String, String>>::new();
            for (code, (term, class)) in self.watchlist_picks(&id)? {
                picks.entry(term).or_default().insert(code, class);
            }
            let rush = self.get_rush_plan(&id, None)?;
            plans.push(RawSyncPlan {
                local_id: id,
                plan: SyncPlanInput {
                    rush_plan: (!rush.updated_at.is_empty()).then_some(rush),
                    id: Some(row.get(1)?),
                    name: row.get(2)?,
                    term_id: row.get(3)?,
                    group_name: row.get(4)?,
                    codes,
                },
                picks,
            });
        }
        Ok(plans)
    }

    pub fn merge_sync_plan(&mut self, input: &SyncPlanInput) -> Result<SyncPlanTarget> {
        let tx = self
            .connection
            .transaction_with_behavior(TransactionBehavior::Immediate)?;
        let existing: Option<String> = tx
            .query_row(
                "SELECT id FROM watchlists WHERE
              ((?1 IS NOT NULL AND COALESCE(NULLIF(sync_id,''),id)=?1 AND
                    (term_id=?3 OR term_id='' OR ?3=''))
               OR (?1 IS NULL AND name=?2 AND term_id=?3))
             ORDER BY (term_id=?3) DESC, rowid LIMIT 1",
                params![input.id, input.name, input.term_id],
                |r| r.get(0),
            )
            .optional()?;
        let id = match existing {
            Some(id) => id,
            None => {
                let id = insert_watchlist(&tx, &input.name)?;
                tx.execute(
                    "UPDATE watchlists SET sync_id=COALESCE(?2,id) WHERE id=?1",
                    params![id, input.id],
                )?;
                id
            }
        };
        let term_id: String = tx.query_row(
            "UPDATE watchlists SET term_id=CASE WHEN term_id='' THEN ?2 ELSE term_id END,
                    group_name=COALESCE(NULLIF(?3,''),group_name), updated_at=?4 WHERE id=?1 RETURNING term_id",
            params![id, input.term_id, input.group_name, now()],
            |row| row.get(0),
        )?;
        insert_codes(&tx, &id, &input.codes)?;
        if let Some(rush) = &input.rush_plan {
            plan_data::import_rush(&tx, &id, &term_id, rush)?;
        }
        tx.commit()?;
        Ok(SyncPlanTarget { id, term_id })
    }

    pub fn read_star_ids(&self) -> Result<Vec<i64>> {
        let mut stmt = self
            .connection
            .prepare("SELECT course_id FROM starred_courses ORDER BY course_id")?;
        let ids = stmt
            .query_map([], |r| r.get(0))?
            .collect::<rusqlite::Result<_>>()?;
        Ok(ids)
    }

    pub fn add_star(&self, id: i64) -> Result<bool> {
        Ok(self.connection.execute(
            "INSERT INTO starred_courses(course_id,created_at) VALUES (?1,?2)
             ON CONFLICT(course_id) DO NOTHING",
            params![id, now()],
        )? != 0)
    }

    pub fn create_watchlist(&self, name: &str) -> Result<WatchlistSummary> {
        let id = insert_watchlist(&self.connection, name)?;
        self.watchlist(&id)
    }

    pub fn rename_watchlist(&self, id: &str, name: &str) -> Result<WatchlistSummary> {
        let changed = self.connection.execute(
            "UPDATE watchlists SET name=?2, updated_at=?3 WHERE id=?1",
            params![id, name, now()],
        )?;
        if changed == 0 {
            return Err(AppError::NotFound("课表方案"));
        }
        self.watchlist(id)
    }

    pub fn delete_watchlist(&mut self, id: &str) -> Result<()> {
        let tx = self.connection.transaction()?;
        if tx.execute("DELETE FROM watchlists WHERE id=?1", [id])? == 0 {
            return Err(AppError::NotFound("课表方案"));
        }
        tx.commit()?;
        Ok(())
    }

    pub fn watchlist_codes(&self, id: &str) -> Result<Vec<(String, String, String)>> {
        require_watchlist(&self.connection, id)?;
        let mut stmt = self.connection.prepare_cached(
            "SELECT code,note,added_at FROM watchlist_codes WHERE watchlist_id=?1 ORDER BY code",
        )?;
        let codes = stmt
            .query_map([id], |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)))?
            .collect::<rusqlite::Result<_>>()?;
        Ok(codes)
    }

    pub fn watchlist_detail(&self, id: &str) -> Result<WatchlistDetail> {
        let (name, term_id, group_name) = self
            .connection
            .query_row(
                "SELECT name,term_id,group_name FROM watchlists WHERE id=?1",
                [id],
                |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
            )
            .optional()?
            .ok_or(AppError::NotFound("课表方案"))?;
        let mut groups = Vec::new();
        for (code, note, added_at) in self.watchlist_codes(id)? {
            let courses = self.courses_by_code(&code)?;
            let scores: Vec<_> = courses
                .iter()
                .filter(|course| course.rating.count > 0 && course.rating.score > 0.0)
                .map(|course| course.rating.score)
                .collect();
            let first = courses.first();
            groups.push(WatchlistCodeGroup {
                code,
                note,
                added_at,
                course_name: first.map(|course| course.name.clone()),
                credit: first.map(|course| course.credit),
                department: first.map(|course| course.department.clone()),
                best_score: scores.iter().copied().reduce(f64::max),
                avg_score: (!scores.is_empty())
                    .then(|| scores.iter().sum::<f64>() / scores.len() as f64),
                total_reviews: courses.iter().map(|course| course.rating.count).sum(),
                synced: !courses.is_empty(),
                courses,
            });
        }
        Ok(WatchlistDetail {
            id: id.to_owned(),
            name,
            term_id,
            group_name,
            total_codes: groups.len() as i64,
            total_courses: groups.iter().map(|group| group.courses.len() as i64).sum(),
            synced_codes: groups.iter().filter(|group| group.synced).count() as i64,
            groups,
        })
    }

    pub fn add_codes(&mut self, id: &str, codes: &[String]) -> Result<WatchlistDetail> {
        self.add_codes_with_notes(id, codes, None)
    }

    pub fn add_codes_with_notes(
        &mut self,
        id: &str,
        codes: &[String],
        notes: Option<&BTreeMap<String, String>>,
    ) -> Result<WatchlistDetail> {
        let tx = self.connection.transaction()?;
        insert_codes_with_notes(&tx, id, codes, notes)?;
        tx.commit()?;
        self.watchlist_detail(id)
    }

    pub fn remove_code(&mut self, id: &str, code: &str) -> Result<WatchlistDetail> {
        self.remove_codes(id, &[code.into()], None)
    }

    pub fn import_courses(
        &mut self,
        id: &str,
        codes: &[String],
        items: Vec<CourseApiItem>,
    ) -> Result<WatchlistDetail> {
        let tx = self.connection.transaction()?;
        insert_codes(&tx, id, codes)?;
        upsert_courses(&tx, items, &now())?;
        tx.commit()?;
        self.watchlist_detail(id)
    }

    pub fn upsert_catalog_semesters(&mut self, semesters: &[CatalogSemester]) -> Result<()> {
        let tx = self.connection.transaction()?;
        {
            let mut upsert = tx.prepare_cached(
                "INSERT INTO catalog_semesters (term_id,year,semester,updated_at,first_day)
                 VALUES (?1,?2,?3,?4,?5) ON CONFLICT(term_id) DO UPDATE SET
                    year=excluded.year, semester=excluded.semester,
                    updated_at=excluded.updated_at, first_day=excluded.first_day",
            )?;
            for term in semesters {
                upsert.execute(params![
                    term.term_id,
                    term.year,
                    term.semester,
                    term.updated_at,
                    term.first_day,
                ])?;
            }
        }
        tx.execute(
            "INSERT INTO app_settings (key,value) VALUES (?1,?2)
             ON CONFLICT(key) DO UPDATE SET value=excluded.value",
            params![CATALOG_INDEX_FETCHED, now()],
        )?;
        tx.commit()?;
        Ok(())
    }

    pub fn catalog_index_cached(&self) -> Result<bool> {
        Ok(self
            .setting(CATALOG_INDEX_FETCHED)?
            .and_then(|s| chrono::DateTime::parse_from_rfc3339(&s).ok())
            .is_some_and(|t| (0..900).contains(&(Utc::now() - t.to_utc()).num_seconds())))
    }

    pub fn list_catalog_semesters(&self) -> Result<Vec<CatalogSemester>> {
        let mut stmt = self.connection.prepare_cached(&format!(
            "SELECT {SEMESTER_COLUMNS} FROM catalog_semesters ORDER BY term_id DESC"
        ))?;
        let semesters = stmt
            .query_map([], semester_from_row)?
            .collect::<rusqlite::Result<_>>()?;
        Ok(semesters)
    }

    pub fn catalog_semester(&self, term_id: &str) -> Result<Option<CatalogSemester>> {
        Ok(self
            .connection
            .query_row(
                &format!("SELECT {SEMESTER_COLUMNS} FROM catalog_semesters WHERE term_id=?1"),
                [term_id],
                semester_from_row,
            )
            .optional()?)
    }

    pub fn replace_catalog_lessons(
        &mut self,
        term_id: &str,
        lessons: &[CatalogLesson],
        updated_at: &str,
    ) -> Result<()> {
        validate_term_id(term_id)?;
        let (year, semester) = term_id.split_once('_').expect("validated term ID");
        let tx = self.connection.transaction()?;
        tx.execute("DELETE FROM catalog_lessons WHERE term_id=?1", [term_id])?;
        {
            let mut insert = tx.prepare_cached(&format!(
                "INSERT INTO catalog_lessons ({LESSON_COLUMNS})
                 VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12,?13,?14,?15,?16,?17,?18,?19,?20)"
            ))?;
            for lesson in lessons {
                if lesson.term_id != term_id {
                    return Err(AppError::Response);
                }
                insert.execute(params![
                    term_id,
                    lesson.jxb_id,
                    lesson.jxbmc,
                    lesson.code,
                    lesson.name,
                    lesson.credit,
                    lesson.department,
                    lesson.main_teacher,
                    lesson.teachers,
                    lesson.schedule_text,
                    serde_json::to_string(&lesson.time_slots)?,
                    lesson.location,
                    lesson.campus,
                    lesson.jxbzc,
                    lesson.course_nature,
                    lesson.note,
                    lesson.enrolled_count,
                    lesson.capacity,
                    lesson.main_teacher_id,
                    lesson.main_teacher_code,
                ])?;
            }
        }
        // Existing explicit IDs already match. Translate an old generated ID only when
        // precisely one of the new classes for that course could have produced it.
        let mut missing = {
            let mut stmt = tx.prepare("SELECT DISTINCT code,jxb_id FROM watchlist_picks p WHERE term_id=?1
                AND NOT EXISTS(SELECT 1 FROM catalog_lessons l WHERE l.term_id=p.term_id AND l.code=p.code AND l.jxb_id=p.jxb_id)")?;
            let rows = stmt.query_map([term_id], |r| {
                Ok(((r.get::<_, String>(0)?, r.get::<_, String>(1)?), Vec::new()))
            })?;
            rows.collect::<rusqlite::Result<BTreeMap<_, Vec<&str>>>>()?
        };
        if !missing.is_empty() {
            for lesson in lessons.iter().filter(|l| l.jxb_id.starts_with("class:")) {
                if let Some(matches) =
                    missing.get_mut(&(lesson.code.clone(), crate::catalog::legacy_class_id(lesson)))
                {
                    matches.push(&lesson.jxb_id);
                }
            }
            for ((code, old), matches) in missing {
                if let [new] = matches.as_slice() {
                    tx.execute("UPDATE watchlist_picks SET jxb_id=?4 WHERE term_id=?1 AND code=?2 AND jxb_id=?3",
                        params![term_id, code, old, new])?;
                }
            }
        }
        tx.execute(
            "INSERT INTO catalog_semesters (term_id,year,semester,updated_at,fetched_at,lesson_count,installed_updated_at)
             VALUES (?1,?2,?3,?4,?5,?6,?4) ON CONFLICT(term_id) DO UPDATE SET
                installed_updated_at=excluded.installed_updated_at, fetched_at=excluded.fetched_at,
                lesson_count=excluded.lesson_count",
            params![term_id, year, semester, updated_at, now(), lessons.len() as i64],
        )?;
        tx.commit()?;
        Ok(())
    }

    pub fn catalog_sync_result(&self, term: CatalogSemester) -> Result<CatalogSyncResult> {
        let course_code_count = self.connection.query_row(
            "SELECT COUNT(DISTINCT code) FROM catalog_lessons WHERE term_id=?1",
            [&term.term_id],
            |row| row.get(0),
        )?;
        Ok(CatalogSyncResult {
            group_count: self.list_catalog_groups(&term.term_id, None)?.len() as i64,
            term_id: term.term_id,
            lesson_count: term.lesson_count,
            course_code_count,
            updated_at: term.installed_updated_at,
            fetched_at: term.fetched_at,
        })
    }

    pub fn list_catalog_groups(
        &self,
        term_id: &str,
        query: Option<&str>,
    ) -> Result<Vec<CatalogGroupOption>> {
        let query = query.unwrap_or_default().trim().to_lowercase();
        let mut stmt = self
            .connection
            .prepare_cached("SELECT code,jxbzc,course_nature FROM catalog_lessons WHERE term_id=?1")?;
        let mut rows = stmt.query([term_id])?;
        let mut groups = BTreeMap::<
            String,
            (i64, BTreeSet<String>, BTreeSet<String>, BTreeSet<String>),
        >::new();
        while let Some(row) = rows.next()? {
            let code: String = row.get(0)?;
            let composition: String = row.get(1)?;
            let nature: String = row.get(2)?;
            let is_req = nature.trim().is_empty() || nature.contains("必修");
            let is_lim = nature.contains("限选");
            for name in group_names(&composition).collect::<BTreeSet<_>>() {
                if query.is_empty() || matches_group_query(name, &query) {
                    let (lesson_count, codes, req_codes, req_lim_codes) =
                        groups.entry(name.to_owned()).or_default();
                    *lesson_count += 1;
                    codes.insert(code.clone());
                    if is_req {
                        req_codes.insert(code.clone());
                        req_lim_codes.insert(code.clone());
                    } else if is_lim {
                        req_lim_codes.insert(code.clone());
                    }
                }
            }
        }
        let mut groups: Vec<_> = groups
            .into_iter()
            .map(
                |(name, (lesson_count, codes, req_codes, req_lim_codes))| CatalogGroupOption {
                    name,
                    lesson_count,
                    course_count: codes.len() as i64,
                    required_course_count: req_codes.len() as i64,
                    required_and_limited_course_count: req_lim_codes.len() as i64,
                },
            )
            .collect();
        groups.sort_by(|a, b| {
            b.lesson_count
                .cmp(&a.lesson_count)
                .then_with(|| b.course_count.cmp(&a.course_count))
                .then_with(|| a.name.cmp(&b.name))
        });
        Ok(groups)
    }

    pub fn query_catalog_lessons(&self, input: &CatalogQueryInput) -> Result<CatalogQueryResult> {
        let group = input.group_name.as_deref().unwrap_or_default().trim();
        let query = input.query.as_deref().unwrap_or_default().trim();
        let nature = input.nature.as_deref().unwrap_or_default().trim();
        let code = normalize_code(input.code.as_deref().unwrap_or_default());
        let offset = input.offset.unwrap_or_default().max(0);
        let limit = input.limit.unwrap_or(100).max(0);
        let mut stmt = self.connection.prepare_cached(&format!(
            "SELECT {LESSON_COLUMNS} FROM catalog_lessons
             WHERE term_id=?1 AND (?2='' OR code=?2)
                AND (?3='' OR instr(course_nature, ?3)>0)
                AND (NOT ?4 OR instr(course_nature, '必修')>0)
                AND (?5='' OR instr(lower(code), lower(?5))>0 OR instr(lower(name), lower(?5))>0
                     OR instr(lower(main_teacher), lower(?5))>0 OR instr(lower(teachers), lower(?5))>0
                     OR instr(lower(department), lower(?5))>0)
             ORDER BY code, jxb_id"
        ))?;
        let mut rows = stmt.query(params![
            input.term_id,
            code,
            nature,
            input.only_required.unwrap_or_default(),
            query,
        ])?;
        let mut result = CatalogQueryResult::default();
        while let Some(row) = rows.next()? {
            if !group.is_empty() {
                let composition: String = row.get("jxbzc")?;
                if !group_names(&composition).any(|name| name == group) {
                    continue;
                }
            }
            if result.total >= offset && (result.items.len() as i64) < limit {
                result.items.push(lesson_from_row(row)?);
            }
            result.total += 1;
        }
        Ok(result)
    }

    pub fn lessons_for_codes(&self, term_id: &str, codes: &[String]) -> Result<Vec<CatalogLesson>> {
        let mut stmt = self.connection.prepare_cached(&format!(
            "SELECT {LESSON_COLUMNS} FROM catalog_lessons
             WHERE term_id=?1 AND code=?2 ORDER BY jxb_id"
        ))?;
        let mut lessons = Vec::new();
        for code in codes {
            for lesson in stmt.query_map(params![term_id, code], lesson_from_row)? {
                lessons.push(lesson?);
            }
        }
        Ok(lessons)
    }

    pub fn toggle_star_course(&mut self, course_id: i64) -> Result<bool> {
        let tx = self
            .connection
            .transaction_with_behavior(TransactionBehavior::Immediate)?;
        let starred = tx.execute(
            "DELETE FROM starred_courses WHERE course_id=?1",
            [course_id],
        )? == 0;
        if starred {
            tx.execute(
                "INSERT INTO starred_courses (course_id,created_at) VALUES (?1,?2)",
                params![course_id, now()],
            )?;
        }
        tx.commit()?;
        Ok(starred)
    }

    pub fn set_watchlist_term(
        &self,
        id: &str,
        term_id: &str,
        group: &str,
    ) -> Result<WatchlistSummary> {
        bind_watchlist_term(&self.connection, id, term_id, group)?;
        self.watchlist(id)
    }

    pub fn apply_schedule_picks(
        &mut self,
        id: &str,
        term_id: &str,
        picks: &BTreeMap<String, String>,
        expected: &BTreeMap<String, Option<String>>,
        allow_unknown: bool,
        slot_overrides: &BTreeMap<String, Vec<crate::models::TimeSlot>>,
        recommended_ids: &BTreeMap<String, Vec<String>>,
    ) -> Result<()> {
        let tx = self
            .connection
            .transaction_with_behavior(TransactionBehavior::Immediate)?;
        let group: String = tx
            .query_row(
                "SELECT group_name FROM watchlists WHERE id=?1 AND term_id=?2",
                params![id, term_id],
                |r| r.get(0),
            )
            .optional()?
            .ok_or(AppError::Input("方案或学期已变更，请重新排课。"))?;
        let current = {
            let mut stmt = tx.prepare("SELECT wc.code, l.jxb_id FROM watchlist_codes wc
                LEFT JOIN watchlist_picks p ON p.watchlist_id=wc.watchlist_id AND p.code=wc.code AND p.term_id=?2
                LEFT JOIN catalog_lessons l ON l.term_id=p.term_id AND l.code=p.code AND l.jxb_id=p.jxb_id
                WHERE wc.watchlist_id=?1")?;
            let rows = stmt.query_map(params![id, term_id], |r| Ok((r.get(0)?, r.get(1)?)))?;
            rows.collect::<rusqlite::Result<BTreeMap<String, Option<String>>>>()?
        };
        if &current != expected
            || picks.is_empty()
            || picks.keys().any(|code| !current.contains_key(code))
        {
            return Err(AppError::Input("候选课程或已选班次有变化，请重新排课。"));
        }
        // Mirror scopedClasses on Web, using the transaction's current catalog.
        // An explicit recommendation list takes precedence even if every ID expired.
        let mut fixed = Vec::new();
        for (code, old) in &current {
            if old.is_some() || picks.contains_key(code) {
                continue;
            }
            let ids = recommended_ids.get(code).filter(|ids| !ids.is_empty());
            let mut stmt = tx.prepare_cached(
                "SELECT jxb_id,jxbzc,time_slots_json FROM catalog_lessons WHERE term_id=?1 AND code=?2",
            )?;
            let mut rows = stmt.query(params![term_id, code])?;
            let mut pool = Vec::new();
            while let Some(row) = rows.next()? {
                let jxb: String = row.get(0)?;
                if ids.is_some_and(|ids| !ids.contains(&jxb)) {
                    continue;
                }
                let slots = match slot_overrides.get(&jxb) {
                    Some(slots) => slots.clone(),
                    None => json_column(row, 2)?,
                };
                if !slots.is_empty() {
                    let groups: String = row.get(1)?;
                    let own = ids.is_none()
                        && !group.trim().is_empty()
                        && group_names(&groups).any(|g| g == group.trim());
                    pool.push((own, slots));
                }
            }
            if pool.iter().any(|(own, _)| *own) {
                pool.retain(|(own, _)| *own);
            }
            let pattern = |slots: &[crate::models::TimeSlot]| {
                let mut board = BTreeMap::new();
                for slot in slots {
                    for period in slot.start_period..=slot.end_period {
                        *board.entry((slot.day, period)).or_insert(0u32) |= slot.week_mask;
                    }
                }
                board
            };
            if let Some((_, first)) = pool.first() {
                let key = pattern(first);
                if pool.iter().skip(1).all(|(_, slots)| pattern(slots) == key) {
                    fixed.extend_from_slice(first);
                }
            }
        }
        let mut occupied = Vec::new();
        for (code, old) in &current {
            let Some(target) = picks.get(code).or(old.as_ref()) else {
                continue;
            };
            let slots: Vec<crate::models::TimeSlot> = tx.query_row(
                "SELECT time_slots_json FROM catalog_lessons WHERE term_id=?1 AND code=?2 AND jxb_id=?3",
                params![term_id, code, target], |r| json_column(r, 0)
            ).optional()?.ok_or(AppError::Input("有班次已停开或换班，请重新排课。"))?;
            let slots = slot_overrides.get(target).unwrap_or(&slots);
            if !allow_unknown && slots.is_empty() {
                return Err(AppError::Input("有班次的上课时间待定，请重新排课。"));
            }
            if picks.contains_key(code) && crate::catalog::slots_conflict(slots, &fixed) {
                return Err(AppError::Input(
                    "有班次与课表固定课程时间重叠，请重新排课。",
                ));
            }
            if crate::catalog::slots_conflict(slots, &occupied) {
                return Err(AppError::Input("有班次的上课时间重叠，请重新排课。"));
            }
            occupied.extend_from_slice(slots);
        }
        let timestamp = now();
        for (code, target) in picks {
            tx.execute(
                "INSERT INTO watchlist_picks(watchlist_id,code,term_id,jxb_id,updated_at)
                VALUES (?1,?2,?3,?4,?5) ON CONFLICT(watchlist_id,code) DO UPDATE SET
                term_id=excluded.term_id,jxb_id=excluded.jxb_id,updated_at=excluded.updated_at",
                params![id, code, term_id, target, timestamp],
            )?;
        }
        touch_watchlist(&tx, id, &timestamp)?;
        tx.commit()?;
        Ok(())
    }

    pub fn set_watchlist_pick(
        &mut self,
        id: &str,
        code: &str,
        term_id: &str,
        jxb_id: Option<&str>,
    ) -> Result<()> {
        self.set_pick_if_unchanged(id, code, term_id, jxb_id, None)
    }

    pub fn set_pick_if_unchanged(
        &mut self,
        id: &str,
        code: &str,
        term_id: &str,
        jxb_id: Option<&str>,
        expected: Option<&str>,
    ) -> Result<()> {
        let tx = self
            .connection
            .transaction_with_behavior(TransactionBehavior::Immediate)?;
        Self::write_pick(&tx, id, code, term_id, jxb_id, expected)?;
        tx.commit()?;
        Ok(())
    }

    fn write_pick(
        tx: &Connection,
        id: &str,
        code: &str,
        term_id: &str,
        jxb_id: Option<&str>,
        expected: Option<&str>,
    ) -> Result<()> {
        if !tx.query_row(
            "SELECT EXISTS(SELECT 1 FROM watchlists w JOIN watchlist_codes c ON w.id=c.watchlist_id
            WHERE w.id=?1 AND c.code=?2 AND (w.term_id=?3 OR w.term_id=''))",
            params![id, code, term_id],
            |r| r.get::<_, bool>(0),
        )? {
            return Err(AppError::Input("方案的学期或课号已变更，请重新选择班次。"));
        }
        if let Some(expected) = expected {
            let current:Option<String> = tx.query_row("SELECT jxb_id FROM watchlist_picks WHERE watchlist_id=?1 AND code=?2 AND term_id=?3",params![id,code,term_id],|r|r.get(0)).optional()?;
            if current.as_deref().unwrap_or("") != expected {
                return Err(AppError::Input("本地选班已更新，已保留本地选择。"));
            }
        }
        let timestamp = now();
        let changed = if let Some(jxb_id) = jxb_id {
            let changed = tx.execute(
                "INSERT INTO watchlist_picks (watchlist_id,code,term_id,jxb_id,updated_at)
                 SELECT ?1,?2,?3,?4,?5
                 WHERE EXISTS(SELECT 1 FROM watchlists WHERE id=?1 AND (term_id=?3 OR term_id=''))
                   AND EXISTS(SELECT 1 FROM watchlist_codes WHERE watchlist_id=?1 AND code=?2)
                   AND EXISTS(SELECT 1 FROM catalog_lessons WHERE term_id=?3 AND jxb_id=?4 AND code=?2)
                 ON CONFLICT(watchlist_id,code) DO UPDATE SET
                    term_id=excluded.term_id, jxb_id=excluded.jxb_id, updated_at=excluded.updated_at",
                params![id, code, term_id, jxb_id, timestamp],
            )?;
            if changed == 0 {
                return Err(AppError::Input("教学班与课表方案中的课号或学期不匹配"));
            }
            changed
        } else {
            tx.execute(
                "DELETE FROM watchlist_picks WHERE watchlist_id=?1 AND code=?2 AND term_id=?3",
                params![id, code, term_id],
            )?
        };
        if changed > 0 {
            touch_watchlist(tx, id, &timestamp)?;
        }
        Ok(())
    }

    pub fn watchlist_picks(&self, id: &str) -> Result<BTreeMap<String, (String, String)>> {
        require_watchlist(&self.connection, id)?;
        let mut stmt = self.connection.prepare_cached(
            "SELECT code,term_id,jxb_id FROM watchlist_picks WHERE watchlist_id=?1",
        )?;
        let picks = stmt
            .query_map([id], |row| Ok((row.get(0)?, (row.get(1)?, row.get(2)?))))?
            .collect::<rusqlite::Result<_>>()?;
        Ok(picks)
    }

    pub fn import_catalog_group_codes(
        &mut self,
        id: &str,
        term_id: &str,
        group: &str,
        include_limited_elective: bool,
        replace_existing: bool,
    ) -> Result<WatchlistDetail> {
        let tx = self
            .connection
            .transaction_with_behavior(TransactionBehavior::Immediate)?;
        let codes = {
            let mut stmt = tx.prepare_cached(
                "SELECT code,jxbzc,course_nature FROM catalog_lessons WHERE term_id=?1",
            )?;
            let mut rows = stmt.query(params![term_id])?;
            let mut codes = BTreeSet::new();
            while let Some(row) = rows.next()? {
                let nature: String = row.get(2)?;
                let trimmed = nature.trim();
                let eligible = trimmed.is_empty()
                    || trimmed.contains("必修")
                    || (include_limited_elective && trimmed.contains("限选"));
                if !eligible {
                    continue;
                }
                let composition: String = row.get(1)?;
                if group_names(&composition).any(|name| name == group) {
                    codes.insert(row.get::<_, String>(0)?);
                }
            }
            codes.into_iter().collect::<Vec<_>>()
        };
        if codes.is_empty() {
            return Err(AppError::Input(
                "未找到该专业可载入的课程，请检查学期、专业与选课范围。",
            ));
        }
        if replace_existing {
            let mut removed = plan_data::plan_codes(&tx, id)?;
            for code in &codes {
                removed.remove(code);
            }
            plan_data::prune(&tx, id, &removed)?;
            let retained = serde_json::to_string(&codes)?;
            tx.execute("DELETE FROM watchlist_codes WHERE watchlist_id=?1
                AND code NOT IN (SELECT value FROM json_each(?2))", params![id, retained])?;
            tx.execute("DELETE FROM watchlist_picks AS p WHERE watchlist_id=?1 AND
                (term_id != ?2 OR NOT EXISTS(SELECT 1 FROM watchlist_codes c WHERE c.watchlist_id=?1 AND c.code=p.code)
                 OR NOT EXISTS(SELECT 1 FROM catalog_lessons l WHERE l.term_id=?2 AND l.code=p.code AND l.jxb_id=p.jxb_id))",
                params![id, term_id])?;
        } else if tx.query_row("SELECT EXISTS(SELECT 1 FROM watchlists WHERE id=?1 AND term_id NOT IN ('', ?2))",
            params![id, term_id], |r| r.get::<_, bool>(0))? {
            return Err(AppError::Input("只能追加同一学期的课程。请切换学期，或为新学期另建一个方案。"));
        }
        insert_codes(&tx, id, &codes)?;
        bind_watchlist_term(&tx, id, term_id, group)?;
        tx.commit()?;
        self.watchlist_detail(id)
    }

    pub fn course(&self, id: i64) -> Result<Option<CourseItem>> {
        Ok(self
            .connection
            .query_row(
                &format!("SELECT {COURSE_COLUMNS} {COURSE_FROM} WHERE c.id=?1"),
                [id],
                course_from_row,
            )
            .optional()?)
    }

    pub fn courses_by_code(&self, code: &str) -> Result<Vec<CourseItem>> {
        let mut stmt = self.connection.prepare_cached(&format!(
            "SELECT {COURSE_COLUMNS} {COURSE_FROM} WHERE c.code=?1 {COURSE_ORDER}"
        ))?;
        let rows = stmt
            .query_map([code], course_from_row)?
            .collect::<rusqlite::Result<_>>()?;
        Ok(rows)
    }

    pub fn courses_by_teacher(&self, teacher_id: i64) -> Result<Vec<CourseItem>> {
        let mut stmt = self.connection.prepare_cached(&format!(
            "SELECT {COURSE_COLUMNS} {COURSE_FROM} WHERE c.main_teacher_id=?1 ORDER BY c.rating_count DESC, c.rating_score DESC, c.id ASC"
        ))?;
        let rows = stmt
            .query_map([teacher_id], course_from_row)?
            .collect::<rusqlite::Result<_>>()?;
        Ok(rows)
    }

    pub fn list_starred_courses(&self) -> Result<Vec<CourseItem>> {
        let mut stmt = self.connection.prepare_cached(&format!(
            "SELECT {COURSE_COLUMNS}, s.course_id AS saved_id
             FROM starred_courses s LEFT JOIN courses c ON c.id = s.course_id
             ORDER BY c.rating_score DESC, c.rating_count DESC, s.course_id"
        ))?;
        let courses = stmt.query_map([], |row| {
            if row.get::<_, Option<i64>>(0)?.is_some() {
                course_from_row(row)
            } else {
                Ok(CourseItem { id: row.get("saved_id")?, starred: true, ..CourseItem::default() })
            }
        })?.collect::<rusqlite::Result<_>>()?;
        Ok(courses)
    }

    pub fn courses_for_export(
        &self,
        watchlist: Option<&str>,
        ids: Option<&[i64]>,
    ) -> Result<Vec<CourseItem>> {
        let requested = ids.map(|ids| ids.iter().copied().collect::<BTreeSet<_>>());
        if watchlist.is_none() {
            if let Some(ids) = requested {
                let mut courses = Vec::with_capacity(ids.len());
                for id in ids {
                    courses.push(self.course(id)?.ok_or(AppError::NotFound("缓存课程"))?);
                }
                courses.sort_by(|a, b| {
                    a.code
                        .cmp(&b.code)
                        .then_with(|| b.rating.score.total_cmp(&a.rating.score))
                        .then_with(|| b.rating.count.cmp(&a.rating.count))
                        .then_with(|| a.id.cmp(&b.id))
                });
                return Ok(courses);
            }
        }
        if let Some(id) = watchlist {
            require_watchlist(&self.connection, id)?;
        }
        let mut stmt = self.connection.prepare_cached(&format!(
            "SELECT {COURSE_COLUMNS} {COURSE_FROM}
             WHERE ?1 IS NULL OR EXISTS(SELECT 1 FROM watchlist_codes wc WHERE wc.watchlist_id=?1 AND wc.code=c.code)
             {COURSE_ORDER}"))?;
        let mut courses: Vec<_> = stmt
            .query_map([watchlist], course_from_row)?
            .collect::<rusqlite::Result<_>>()?;
        if let Some(ids) = requested {
            courses.retain(|course| ids.contains(&course.id));
        }
        Ok(courses)
    }

    pub fn store_synced_courses(
        &mut self,
        sync_key: &str,
        items: Vec<CourseApiItem>,
    ) -> Result<()> {
        let tx = self.connection.transaction()?;
        let timestamp = now();
        upsert_courses(&tx, items, &timestamp)?;
        set_setting(&tx, sync_key, &timestamp)?;
        tx.commit()?;
        Ok(())
    }

    pub fn store_courses(&mut self, items: Vec<CourseApiItem>) -> Result<Vec<CourseItem>> {
        let ids: Vec<_> = items.iter().map(|item| item.id).collect();
        let tx = self.connection.transaction()?;
        upsert_courses(&tx, items, &now())?;
        tx.commit()?;
        ids.into_iter()
            .map(|id| self.course(id)?.ok_or(AppError::NotFound("缓存课程")))
            .collect()
    }

    pub fn store_detail(&mut self, detail: CourseApiItem) -> Result<()> {
        let tx = self.connection.transaction()?;
        let timestamp = now();
        let raw = serde_json::to_string(&detail)?;
        let mut detail = detail;
        detail.moderator_remark.get_or_insert_with(String::new);
        let id = detail.id;
        // A same-code summary may update a cached score without replacing omitted fields.
        for item in detail
            .same_code_courses
            .take()
            .into_iter()
            .flatten()
            .filter(|course| course.id != id)
        {
            upsert_course(&tx, item, &timestamp, false)?;
        }
        let parent_teacher = detail.main_teacher.clone().filter(|t| t.id > 0);
        for mut item in detail
            .same_teacher_courses
            .take()
            .into_iter()
            .flatten()
            .filter(|course| course.id != id)
        {
            let incoming_teacher = item
                .main_teacher
                .as_ref()
                .filter(|t| t.id > 0)
                .cloned()
                .or_else(|| parent_teacher.clone());
            let existing_tid: Option<Option<i64>> = tx
                .query_row(
                    "SELECT main_teacher_id FROM courses WHERE id=?1",
                    [item.id],
                    |row| row.get(0),
                )
                .optional()?;
            match existing_tid {
                None => {
                    item.main_teacher = incoming_teacher;
                    upsert_course(&tx, item, &timestamp, false)?;
                }
                Some(cur_tid) if cur_tid.unwrap_or(0) <= 0 => {
                    if let Some(teacher) = incoming_teacher {
                        tx.execute(
                            "UPDATE courses SET main_teacher_id=?1,
                               main_teacher_name=CASE WHEN main_teacher_name='' THEN ?2 ELSE main_teacher_name END,
                               main_teacher_title=CASE WHEN main_teacher_title='' THEN ?3 ELSE main_teacher_title END,
                               main_teacher_department=CASE WHEN main_teacher_department='' THEN ?4 ELSE main_teacher_department END
                             WHERE id=?5",
                            params![
                                teacher.id,
                                teacher.name,
                                teacher.title.unwrap_or_default(),
                                teacher.department.unwrap_or_default(),
                                item.id
                            ],
                        )?;
                    }
                }
                Some(_) => {}
            }
        }
        upsert_course(&tx, detail, &timestamp, true)?;
        tx.execute(
            "UPDATE courses SET detail_json=?2, detail_fetched_at=?3 WHERE id=?1",
            params![id, raw, timestamp],
        )?;
        tx.commit()?;
        Ok(())
    }

    pub fn store_reviews(
        &mut self,
        id: i64,
        reviews: &[ReviewItem],
        trends: &[TrendPoint],
    ) -> Result<()> {
        let tx = self.connection.transaction()?;
        if tx.execute(
            "UPDATE courses SET reviews_fetched_at=?2 WHERE id=?1",
            params![id, now()],
        )? == 0
        {
            return Err(AppError::NotFound("缓存课程"));
        }
        tx.execute("DELETE FROM reviews WHERE course_id=?1", [id])?;
        tx.execute("DELETE FROM review_trends WHERE course_id=?1", [id])?;
        {
            let mut insert = tx.prepare_cached(
                "INSERT INTO reviews (id,course_id,semester,score,rating,content,moderator_remark,
                    like_count,dislike_count,created_at,updated_at) VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11)")?;
            for review in reviews {
                if review.course_id != id {
                    return Err(AppError::Response);
                }
                insert.execute(params![
                    review.id,
                    id,
                    review.semester,
                    review.score,
                    review.rating,
                    review.content,
                    review.moderator_remark,
                    review.like_count,
                    review.dislike_count,
                    review.created_at,
                    review.updated_at
                ])?;
            }
            let mut insert = tx.prepare_cached("INSERT INTO review_trends (course_id,semester,avg,count)
                VALUES (?1,?2,?3,?4) ON CONFLICT(course_id,semester) DO UPDATE SET avg=excluded.avg,count=excluded.count")?;
            for trend in trends {
                insert.execute(params![id, trend.semester, trend.avg, trend.count])?;
            }
        }
        tx.commit()?;
        Ok(())
    }

    pub fn reviews(&self, id: i64) -> Result<Vec<ReviewItem>> {
        let mut stmt = self.connection.prepare_cached(
            "SELECT id,course_id,semester,score,rating,content,moderator_remark,like_count,
                    dislike_count,created_at,updated_at FROM reviews WHERE course_id=?1
             ORDER BY like_count DESC, julianday(created_at) DESC, id DESC",
        )?;
        let rows = stmt
            .query_map([id], |row| {
                Ok(ReviewItem {
                    id: row.get(0)?,
                    course_id: row.get(1)?,
                    semester: row.get(2)?,
                    score: row.get(3)?,
                    rating: row.get(4)?,
                    content: row.get(5)?,
                    moderator_remark: row.get(6)?,
                    like_count: row.get(7)?,
                    dislike_count: row.get(8)?,
                    created_at: row.get(9)?,
                    updated_at: row.get(10)?,
                })
            })?
            .collect::<rusqlite::Result<_>>()?;
        Ok(rows)
    }

    pub fn has_cached_review_trends(&self, id: i64) -> Result<bool> {
        Ok(self.connection.query_row(
            "SELECT EXISTS(SELECT 1 FROM review_trends WHERE course_id=?1)",
            [id],
            |row| row.get(0),
        )?)
    }

    pub fn detail(&self, id: i64) -> Result<CourseDetailPayload> {
        let course = self.course(id)?.ok_or(AppError::NotFound("缓存课程"))?;
        let raw: Option<String> = self.connection.query_row(
            "SELECT detail_json FROM courses WHERE id=?1",
            [id],
            |row| row.get(0),
        )?;
        let mut semesters = BTreeSet::new();
        if !course.last_semester.is_empty() {
            semesters.insert(course.last_semester.clone());
        }
        if let Some(raw) = raw {
            #[derive(serde::Deserialize)]
            struct OfferedCourses {
                offered_courses: Option<Vec<serde_json::Value>>,
            }
            let detail: OfferedCourses = serde_json::from_str(&raw)?;
            for offered in detail.offered_courses.unwrap_or_default() {
                let semester = offered
                    .as_str()
                    .or_else(|| offered.get("semester").and_then(|value| value.as_str()))
                    .or_else(|| {
                        offered
                            .pointer("/semester/name")
                            .and_then(|value| value.as_str())
                    })
                    .or_else(|| {
                        offered
                            .get("semester_name")
                            .and_then(|value| value.as_str())
                    });
                if let Some(semester) = semester.filter(|semester| !semester.trim().is_empty()) {
                    semesters.insert(semester.to_owned());
                }
            }
        }
        let mut stmt = self.connection.prepare_cached(
            "SELECT semester,avg,count FROM review_trends WHERE course_id=?1 ORDER BY semester",
        )?;
        let trends = stmt
            .query_map([id], |row| {
                Ok(TrendPoint {
                    semester: row.get(0)?,
                    avg: row.get(1)?,
                    count: row.get(2)?,
                })
            })?
            .collect::<rusqlite::Result<_>>()?;
        let same_code_courses = self
            .courses_by_code(&course.code)?
            .into_iter()
            .filter(|other| other.id != id)
            .collect();
        let same_teacher_courses = match course.main_teacher.as_ref().map(|t| t.id).filter(|tid| *tid > 0) {
            Some(tid) => self
                .courses_by_teacher(tid)?
                .into_iter()
                .filter(|other| other.id != id)
                .collect(),
            None => Vec::new(),
        };
        let reviews = self.reviews(id)?;
        let mut ai_summary = self.latest_summary(id)?;
        if let Some(ref mut summary) = ai_summary {
            if course.reviews_fetched_at.is_some() {
                let data = vec![CourseData {
                    course: course.clone(),
                    reviews: reviews.clone(),
                    ai_summary: None,
                }];
                if crate::ai::is_summary_stale(summary, &data) {
                    summary.is_stale = Some(true);
                }
            }
        }
        Ok(CourseDetailPayload {
            course,
            reviews,
            trends,
            same_code_courses,
            same_teacher_courses,
            offered_semesters: semesters.into_iter().rev().collect(),
            ai_summary,
        })
    }

    pub fn latest_summary(&self, id: i64) -> Result<Option<AiSummaryRecord>> {
        self.latest_summary_by_scope(&format!("course:{id}"))
    }

    pub fn latest_summary_by_scope(&self, scope_key: &str) -> Result<Option<AiSummaryRecord>> {
        Ok(self
            .connection
            .query_row(
                &format!(
                    "SELECT {AI_COLUMNS} FROM ai_summaries
            WHERE scope_key=?1 ORDER BY created_at DESC, rowid DESC LIMIT 1"
                ),
                [scope_key],
                summary_from_row,
            )
            .optional()?)
    }

    pub fn summary(&self, key: &str) -> Result<Option<AiSummaryRecord>> {
        Ok(self
            .connection
            .query_row(
                &format!("SELECT {AI_COLUMNS} FROM ai_summaries WHERE cache_key=?1"),
                [key],
                summary_from_row,
            )
            .optional()?)
    }

    pub fn store_summary(&self, summary: &AiSummaryRecord) -> Result<()> {
        self.connection.execute("INSERT INTO ai_summaries (cache_key,scope_key,provider,model,sample_count,content,created_at)
            VALUES (?1,?2,?3,?4,?5,?6,?7) ON CONFLICT(cache_key) DO UPDATE SET
            provider=excluded.provider,model=excluded.model,sample_count=excluded.sample_count,
            content=excluded.content,created_at=excluded.created_at",
            params![summary.cache_key, summary.scope_key, summary.provider, summary.model,
                summary.sample_count, summary.content, summary.created_at])?;
        Ok(())
    }
}

fn insert_watchlist(connection: &Connection, name: &str) -> Result<String> {
    let name = name.trim();
    if name.is_empty() {
        return Err(AppError::Input("课表方案名称不能为空"));
    }
    let id = Uuid::new_v4().to_string();
    connection.execute(
        "INSERT INTO watchlists (id,name,created_at,updated_at) VALUES (?1,?2,?3,?3)",
        params![id, name, now()],
    )?;
    Ok(id)
}

fn ensure_watchlist(connection: &Connection) -> Result<()> {
    if !connection.query_row("SELECT EXISTS(SELECT 1 FROM watchlists)", [], |row| {
        row.get::<_, bool>(0)
    })? {
        insert_watchlist(connection, "默认选课清单")?;
    }
    Ok(())
}

fn require_watchlist(connection: &Connection, id: &str) -> Result<()> {
    if !connection.query_row(
        "SELECT EXISTS(SELECT 1 FROM watchlists WHERE id=?1)",
        [id],
        |row| row.get::<_, bool>(0),
    )? {
        return Err(AppError::NotFound("课表方案"));
    }
    Ok(())
}

fn touch_watchlist(connection: &Connection, id: &str, timestamp: &str) -> Result<()> {
    connection.execute(
        "UPDATE watchlists SET updated_at=?2 WHERE id=?1",
        params![id, timestamp],
    )?;
    Ok(())
}

fn bind_watchlist_term(
    connection: &Connection,
    id: &str,
    term_id: &str,
    group: &str,
) -> Result<()> {
    if connection.execute(
        "UPDATE watchlists SET term_id=?2, group_name=?3, updated_at=?4 WHERE id=?1",
        params![id, term_id, group, now()],
    )? == 0
    {
        return Err(AppError::NotFound("课表方案"));
    }
    Ok(())
}

fn insert_codes(tx: &Transaction<'_>, id: &str, codes: &[String]) -> Result<()> {
    insert_codes_with_notes(tx, id, codes, None)
}

fn insert_codes_with_notes(
    tx: &Transaction<'_>,
    id: &str,
    codes: &[String],
    notes: Option<&BTreeMap<String, String>>,
) -> Result<()> {
    require_watchlist(tx, id)?;
    let timestamp = now();
    let mut insert = tx.prepare_cached(
        "INSERT INTO watchlist_codes (watchlist_id,code,added_at,note) VALUES (?1,?2,?3,?4)
         ON CONFLICT(watchlist_id,code) DO NOTHING",
    )?;
    let mut changed = 0;
    for code in codes {
        let note = notes.and_then(|m| m.get(code)).map_or("", String::as_str);
        changed += insert.execute(params![id, code, timestamp, note])?;
    }
    if changed > 0 {
        touch_watchlist(tx, id, &timestamp)?;
    }
    Ok(())
}

fn set_setting(connection: &Connection, key: &str, value: &str) -> Result<()> {
    connection.execute(
        "INSERT INTO app_settings (key, value) VALUES (?1, ?2)
        ON CONFLICT(key) DO UPDATE SET value=excluded.value",
        params![key, value],
    )?;
    Ok(())
}

fn upsert_courses(
    connection: &Connection,
    items: Vec<CourseApiItem>,
    timestamp: &str,
) -> Result<()> {
    for item in items {
        upsert_course(connection, item, timestamp, false)?;
    }
    Ok(())
}

fn upsert_course(
    connection: &Connection,
    item: CourseApiItem,
    timestamp: &str,
    is_detail: bool,
) -> Result<()> {
    let has_credit = item.credit.is_some();
    let has_department = item.department.as_deref().is_some_and(|v| !v.is_empty());
    let has_language = item.language.as_deref().is_some_and(|v| !v.is_empty());
    let has_last_semester = item.last_semester.as_deref().is_some_and(|v| !v.is_empty());
    let has_target_years = item.target_years.is_some();
    let has_categories = item.categories.is_some();
    let has_teacher = item.main_teacher.is_some();
    let has_avg = item.rating.as_ref().is_some_and(|r| r.avg.is_some());
    let has_score = item.rating.as_ref().is_some_and(|r| r.score.is_some());
    let has_count = item.rating.as_ref().is_some_and(|r| r.count.is_some());
    let has_remark = item.moderator_remark.is_some();
    let teacher = item.main_teacher.map(TeacherInfo::from);
    // Check the upstream fields before the conversion fills missing values with zeros.
    let clears_distribution = is_detail
        && item.rating.as_ref().is_some_and(|rating| {
            rating.count == Some(0)
                && rating.distribution.as_deref().is_some_and(|distribution| {
                    !distribution.is_empty() && distribution.iter().all(|&count| count == 0)
                })
        });
    let mut rating = item.rating.map(RatingInfo::from).unwrap_or_default();
    let update_distribution =
        clears_distribution || rating.distribution.iter().any(|&count| count != 0);
    if has_count && rating.distribution.iter().sum::<i64>() != rating.count {
        rating.distribution = [0; 5];
    }
    connection.prepare_cached("
        INSERT INTO courses (id,code,name,credit,department,language,last_semester,target_years_json,categories_json,
            main_teacher_id,main_teacher_code,main_teacher_name,main_teacher_department,main_teacher_title,
            rating_count,rating_avg,rating_score,rating_dist_json,moderator_remark,summary_fetched_at)
        VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12,?13,?14,?15,?16,?17,?18,COALESCE(?19,''),?20)
        ON CONFLICT(id) DO UPDATE SET
            code=excluded.code,
            name=excluded.name,
            credit=CASE WHEN ?22 THEN excluded.credit ELSE courses.credit END,
            department=CASE WHEN ?23 THEN excluded.department ELSE courses.department END,
            language=CASE WHEN ?24 THEN excluded.language ELSE courses.language END,
            last_semester=CASE WHEN ?25 THEN excluded.last_semester ELSE courses.last_semester END,
            target_years_json=CASE WHEN ?26 THEN excluded.target_years_json ELSE courses.target_years_json END,
            categories_json=CASE WHEN ?27 THEN excluded.categories_json ELSE courses.categories_json END,
            main_teacher_id=CASE WHEN ?28 THEN excluded.main_teacher_id ELSE courses.main_teacher_id END,
            main_teacher_code=CASE WHEN ?28 THEN excluded.main_teacher_code ELSE courses.main_teacher_code END,
            main_teacher_name=CASE WHEN ?28 THEN excluded.main_teacher_name ELSE courses.main_teacher_name END,
            main_teacher_department=CASE WHEN ?28 THEN excluded.main_teacher_department ELSE courses.main_teacher_department END,
            main_teacher_title=CASE WHEN ?28 THEN excluded.main_teacher_title ELSE courses.main_teacher_title END,
            rating_count=CASE WHEN ?31 THEN excluded.rating_count ELSE courses.rating_count END,
            rating_avg=CASE WHEN ?29 THEN excluded.rating_avg ELSE courses.rating_avg END,
            rating_score=CASE WHEN ?32 THEN excluded.rating_score ELSE courses.rating_score END,
            rating_dist_json=CASE WHEN ?30 THEN excluded.rating_dist_json
                WHEN ?31 AND excluded.rating_count != courses.rating_count THEN '[0,0,0,0,0]'
                ELSE courses.rating_dist_json END,
            detail_fetched_at=CASE
                WHEN (?31 AND excluded.rating_count != courses.rating_count)
                    OR (?29 AND ABS(excluded.rating_avg - courses.rating_avg) > 0.0001) THEN NULL
                ELSE courses.detail_fetched_at END,
            reviews_fetched_at=CASE
                WHEN (?31 AND excluded.rating_count != courses.rating_count)
                    OR (?29 AND ABS(excluded.rating_avg - courses.rating_avg) > 0.0001) THEN NULL
                ELSE courses.reviews_fetched_at END,
            moderator_remark=CASE WHEN ?21 THEN excluded.moderator_remark ELSE courses.moderator_remark END,
            summary_fetched_at=excluded.summary_fetched_at
    ")?.execute(params![
        item.id, normalize_code(&item.code), item.name, item.credit.unwrap_or_default(),
        item.department.unwrap_or_default(), item.language.unwrap_or_default(), item.last_semester.unwrap_or_default(),
        serde_json::to_string(&item.target_years.unwrap_or_default())?,
        serde_json::to_string(&item.categories.unwrap_or_default())?,
        teacher.as_ref().map(|teacher| teacher.id), teacher.as_ref().map_or("", |teacher| &teacher.code),
        teacher.as_ref().map_or("", |teacher| &teacher.name), teacher.as_ref().map_or("", |teacher| &teacher.department),
        teacher.as_ref().map_or("", |teacher| &teacher.title), rating.count, rating.avg, rating.score,
        serde_json::to_string(&rating.distribution)?, item.moderator_remark, timestamp, has_remark,
        has_credit, has_department, has_language, has_last_semester, has_target_years,
        has_categories, has_teacher, has_avg, update_distribution, has_count, has_score,
    ])?;
    Ok(())
}

fn watchlist_from_row(row: &Row<'_>) -> rusqlite::Result<WatchlistSummary> {
    Ok(WatchlistSummary {
        id: row.get(0)?,
        name: row.get(1)?,
        code_count: row.get(2)?,
        course_count: row.get(3)?,
        created_at: row.get(4)?,
        updated_at: row.get(5)?,
        term_id: row.get(6)?,
        group_name: row.get(7)?,
    })
}

fn json_column<T: serde::de::DeserializeOwned>(row: &Row<'_>, index: usize) -> rusqlite::Result<T> {
    serde_json::from_str(&row.get::<_, String>(index)?).map_err(|error| {
        rusqlite::Error::FromSqlConversionFailure(
            index,
            rusqlite::types::Type::Text,
            Box::new(error),
        )
    })
}

fn semester_from_row(row: &Row<'_>) -> rusqlite::Result<CatalogSemester> {
    let fetched_at: Option<String> = row.get(5)?;
    Ok(CatalogSemester {
        term_id: row.get(0)?,
        year: row.get(1)?,
        semester: row.get(2)?,
        updated_at: row.get(3)?,
        first_day: row.get(4)?,
        cached: fetched_at.is_some(),
        fetched_at,
        lesson_count: row.get(6)?,
        installed_updated_at: row.get(7)?,
    })
}

fn lesson_from_row(row: &Row<'_>) -> rusqlite::Result<CatalogLesson> {
    Ok(CatalogLesson {
        term_id: row.get(0)?,
        jxb_id: row.get(1)?,
        jxbmc: row.get(2)?,
        code: row.get(3)?,
        name: row.get(4)?,
        credit: row.get(5)?,
        department: row.get(6)?,
        main_teacher: repair_teacher_name(row.get(7)?),
        teachers: repair_teacher_name(row.get(8)?),
        schedule_text: row.get(9)?,
        time_slots: json_column(row, 10)?,
        location: row.get(11)?,
        campus: row.get(12)?,
        jxbzc: row.get(13)?,
        course_nature: row.get(14)?,
        note: row.get(15)?,
        enrolled_count: row.get(16)?,
        capacity: row.get(17)?,
        main_teacher_id: row.get(18)?,
        main_teacher_code: row.get(19)?,
    })
}

fn course_from_row(row: &Row<'_>) -> rusqlite::Result<CourseItem> {
    let main_teacher = row
        .get::<_, Option<i64>>(9)?
        .map(|id| -> rusqlite::Result<_> {
            Ok(TeacherInfo {
                id,
                code: row.get(10)?,
                name: repair_teacher_name(row.get(11)?),
                department: row.get(12)?,
                title: row.get(13)?,
            })
        })
        .transpose()?;
    let count = row.get(14)?;
    let distribution: [i64; 5] = json_column(row, 17)?;
    Ok(CourseItem {
        id: row.get(0)?,
        code: row.get(1)?,
        name: row.get(2)?,
        credit: row.get(3)?,
        department: row.get(4)?,
        language: row.get(5)?,
        last_semester: row.get(6)?,
        target_years: json_column(row, 7)?,
        categories: json_column(row, 8)?,
        main_teacher,
        rating: RatingInfo {
            count,
            avg: row.get(15)?,
            score: row.get(16)?,
            distribution: if distribution.iter().sum::<i64>() == count { distribution } else { [0; 5] },
        },
        moderator_remark: row.get(18)?,
        summary_fetched_at: row.get(19)?,
        detail_fetched_at: row.get(20)?,
        reviews_fetched_at: row.get(21)?,
        cached_review_count: row.get(22)?,
        has_ai_summary: row.get(23)?,
        starred: row.get(24)?,
    })
}

fn summary_from_row(row: &Row<'_>) -> rusqlite::Result<AiSummaryRecord> {
    Ok(AiSummaryRecord {
        cache_key: row.get(0)?,
        scope_key: row.get(1)?,
        provider: row.get(2)?,
        model: row.get(3)?,
        sample_count: row.get(4)?,
        content: row.get(5)?,
        created_at: row.get(6)?,
        from_cache: true,
        is_stale: None,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::models::TimeSlot;
    use serde_json::json;

    fn api_item(value: serde_json::Value) -> CourseApiItem {
        serde_json::from_value(value).unwrap()
    }

    #[test]
    fn list_starred_courses_orders_by_rating_and_includes_cache_metadata() {
        let dir = tempfile::tempdir().unwrap();
        let mut db = Db::open(dir.path()).unwrap();
        let course = |id, code, score, count| {
            api_item(json!({
                "id": id, "code": code, "name": "课程",
                "rating": {"score": score, "count": count},
            }))
        };
        db.store_courses(vec![
            course(1, "AA1001", 4.6, 100),
            course(2, "BB1001", 4.8, 4),
            course(3, "CC1001", 4.8, 8),
            course(4, "DD1001", 5.0, 200),
        ])
        .unwrap();
        assert!(db.list_starred_courses().unwrap().is_empty());
        for id in [1, 2, 3, 99] {
            assert!(db.toggle_star_course(id).unwrap());
        }
        db.store_reviews(
            3,
            &[ReviewItem {
                id: 100,
                course_id: 3,
                ..ReviewItem::default()
            }],
            &[],
        )
        .unwrap();
        db.store_summary(&AiSummaryRecord {
            cache_key: "cached-summary".into(),
            scope_key: "course:3".into(),
            ..AiSummaryRecord::default()
        })
        .unwrap();

        let courses = db.list_starred_courses().unwrap();
        assert_eq!(
            courses.iter().map(|course| course.id).collect::<Vec<_>>(),
            [3, 2, 1, 99]
        );
        assert!(courses.iter().all(|course| course.starred));
        assert_eq!(
            (courses[0].cached_review_count, courses[0].has_ai_summary),
            (1, true)
        );
        assert_eq!(
            (courses[1].cached_review_count, courses[1].has_ai_summary),
            (0, false)
        );
        assert!(!db.toggle_star_course(3).unwrap());
        assert_eq!(db.list_starred_courses().unwrap().len(), 3);
        db.clear_cache("all").unwrap();
        assert_eq!(db.list_starred_courses().unwrap().iter().map(|c| c.id).collect::<Vec<_>>(), [1, 2, 99]);
    }

    const TERM: &str = "2026-2027_1";
    const OTHER_TERM: &str = "2025-2026_2";

    fn catalog_lesson(id: &str, code: &str, groups: &str, nature: &str) -> CatalogLesson {
        CatalogLesson {
            term_id: TERM.into(),
            jxb_id: id.into(),
            code: code.into(),
            name: if code == "CS1501" {
                "计算机科学"
            } else {
                "数学分析"
            }
            .into(),
            credit: 4.5,
            department: "电子信息与电气工程学院".into(),
            main_teacher: "甲老师".into(),
            teachers: "甲老师, Dana Lee".into(),
            jxbzc: groups.into(),
            course_nature: nature.into(),
            time_slots: vec![TimeSlot {
                day: 1,
                start_period: 1,
                end_period: 2,
                weeks_text: "1-16周".into(),
                week_mask: 0xffff,
                location: "上院".into(),
            }],
            ..CatalogLesson::default()
        }
    }

    #[test]
    fn restores_notes_only_on_new_rows() {
        let dir = tempfile::tempdir().unwrap();
        let mut db = Db::open(dir.path()).unwrap();
        let id = db.create_watchlist("恢复").unwrap().id;
        let codes = ["CS1501".to_string()];
        let notes = BTreeMap::from([(codes[0].clone(), "原备注".to_string())]);
        db.add_codes_with_notes(&id, &codes, Some(&notes)).unwrap();
        let detail = db.add_codes(&id, &codes).unwrap();
        assert_eq!(detail.groups[0].note, "原备注");
    }

    #[test]
    fn migrates_existing_watchlists_without_losing_codes_and_can_reopen() {
        let dir = tempfile::tempdir().unwrap();
        let old = Connection::open(dir.path().join("sjtu_course_studio.db")).unwrap();
        old.execute_batch(
            "CREATE TABLE watchlists (
                id TEXT PRIMARY KEY, name TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL
             );
             CREATE TABLE watchlist_codes (
                watchlist_id TEXT NOT NULL REFERENCES watchlists(id) ON DELETE CASCADE,
                code TEXT NOT NULL, note TEXT NOT NULL DEFAULT '', added_at TEXT NOT NULL,
                PRIMARY KEY (watchlist_id, code)
             );
             INSERT INTO watchlists VALUES ('legacy','已有课表','old','old');
             INSERT INTO watchlist_codes VALUES ('legacy','CS1501','保留备注','old');",
        ).unwrap();
        drop(old);
        let db = Db::open(dir.path()).unwrap();
        let summary = db.watchlist("legacy").unwrap();
        assert_eq!(
            (
                summary.term_id.as_str(),
                summary.group_name.as_str(),
                summary.code_count
            ),
            ("", "", 1)
        );
        let detail = db.watchlist_detail("legacy").unwrap();
        assert_eq!(detail.groups[0].note, "保留备注");
        assert_eq!(
            (detail.term_id.as_str(), detail.group_name.as_str()),
            ("", "")
        );
        db.set_watchlist_term("legacy", TERM, "电院").unwrap();
        drop(db);
        let db = Db::open(dir.path()).unwrap();
        let detail = db.watchlist_detail("legacy").unwrap();
        assert_eq!(
            (detail.term_id.as_str(), detail.group_name.as_str()),
            (TERM, "电院")
        );
        assert_eq!(detail.groups[0].code, "CS1501");
    }

    #[test]
    fn reopening_with_an_old_parser_invalidates_only_the_course_cache() {
        let dir = tempfile::tempdir().unwrap();
        let mut db = Db::open(dir.path()).unwrap();
        let lesson = catalog_lesson("a", "CS1501", "电院", "必修");
        db.replace_catalog_lessons(TERM, &[lesson.clone()], "1")
            .unwrap();
        db.set_setting("catalog_parser_version", "1").unwrap();
        drop(db);
        let mut db = Db::open(dir.path()).unwrap();
        let term = db.catalog_semester(TERM).unwrap().unwrap();
        assert!(!term.cached);
        assert_eq!(term.updated_at, "1");
        assert!(db
            .lessons_for_codes(TERM, &["CS1501".into()])
            .unwrap()
            .is_empty());
        db.replace_catalog_lessons(TERM, &[lesson], "2").unwrap();
        drop(db);
        let db = Db::open(dir.path()).unwrap();
        assert_eq!(
            db.catalog_semester(TERM)
                .unwrap()
                .unwrap()
                .installed_updated_at,
            "2"
        );
        assert_eq!(
            db.lessons_for_codes(TERM, &["CS1501".into()])
                .unwrap()
                .len(),
            1
        );
    }

    #[test]
    fn fixed_courses_use_scoped_effective_slots_in_the_pick_transaction() {
        let dir = tempfile::tempdir().unwrap();
        let mut db = Db::open(dir.path()).unwrap();
        let id = db.create_watchlist("固定课").unwrap().id;
        let mut a = catalog_lesson("a", "A", "", "");
        a.time_slots[0].week_mask = 0x5555;
        let mut b = catalog_lesson("b", "B", "本专业", "");
        b.time_slots[0].day = 2;
        let mut c = catalog_lesson("c", "B", "外院", "");
        c.time_slots[0].day = 3;
        db.replace_catalog_lessons(TERM, &[a.clone(), b, c], "1")
            .unwrap();
        db.add_codes(&id, &["A".into(), "B".into()]).unwrap();
        db.set_watchlist_term(&id, TERM, "本专业").unwrap();
        let expected = BTreeMap::from([("A".into(), None), ("B".into(), None)]);
        let picks = BTreeMap::from([("A".into(), "a".into())]);
        let mut moved = BTreeMap::from([("b".into(), a.time_slots.clone())]);
        let ids = BTreeMap::from([("B".into(), vec!["c".into()])]);
        assert!(db
            .apply_schedule_picks(
                &id,
                TERM,
                &picks,
                &expected,
                false,
                &moved,
                &BTreeMap::new()
            )
            .unwrap_err()
            .to_string()
            .contains("固定"));
        moved.insert("c".into(), a.time_slots);
        assert!(db
            .apply_schedule_picks(&id, TERM, &picks, &expected, false, &moved, &ids)
            .unwrap_err()
            .to_string()
            .contains("固定"));
        assert!(db.watchlist_picks(&id).unwrap().is_empty());
        moved.get_mut("c").unwrap()[0].week_mask = 0xaaaa;
        db.apply_schedule_picks(&id, TERM, &picks, &expected, false, &moved, &ids)
            .unwrap();
    }

    #[test]
    fn applying_a_schedule_validates_the_whole_selection_and_rolls_back_together() {
        let dir = tempfile::tempdir().unwrap();
        let mut db = Db::open(dir.path()).unwrap();
        let id = db.list_watchlists().unwrap()[0].id.clone();
        let first = catalog_lesson("a", "A", "", "");
        let second = catalog_lesson("b", "B", "", "");
        let mut other = catalog_lesson("c", "B", "", "");
        other.time_slots[0].day = 2;
        db.replace_catalog_lessons(TERM, &[first, second, other], "1")
            .unwrap();
        db.add_codes(&id, &["A".into(), "B".into()]).unwrap();
        db.set_watchlist_term(&id, TERM, "").unwrap();
        let expected = BTreeMap::from([("A".into(), None), ("B".into(), None)]);
        for bad in ["missing", "b"] {
            let picks = BTreeMap::from([("A".into(), "a".into()), ("B".into(), bad.into())]);
            assert!(db
                .apply_schedule_picks(
                    &id,
                    TERM,
                    &picks,
                    &expected,
                    false,
                    &BTreeMap::new(),
                    &BTreeMap::new()
                )
                .is_err());
            assert!(db.watchlist_picks(&id).unwrap().is_empty());
        }
        let picks = BTreeMap::from([("A".into(), "a".into()), ("B".into(), "c".into())]);
        let moved = BTreeMap::from([("c".into(), catalog_lesson("c", "B", "", "").time_slots)]);
        assert!(db
            .apply_schedule_picks(
                &id,
                TERM,
                &picks,
                &expected,
                false,
                &moved,
                &BTreeMap::new()
            )
            .unwrap_err()
            .to_string()
            .contains("重叠"));
        assert!(db.watchlist_picks(&id).unwrap().is_empty());
        db.connection
            .execute_batch(
                "CREATE TEMP TRIGGER fail_second BEFORE INSERT ON watchlist_picks
            WHEN NEW.code='B' BEGIN SELECT RAISE(ABORT, 'interrupted'); END;",
            )
            .unwrap();
        assert!(db
            .apply_schedule_picks(
                &id,
                TERM,
                &picks,
                &expected,
                false,
                &BTreeMap::new(),
                &BTreeMap::new()
            )
            .is_err());
        assert!(db.watchlist_picks(&id).unwrap().is_empty());
        db.connection
            .execute_batch("DROP TRIGGER fail_second")
            .unwrap();
        db.apply_schedule_picks(
            &id,
            TERM,
            &picks,
            &expected,
            false,
            &BTreeMap::new(),
            &BTreeMap::new(),
        )
        .unwrap();
        assert_eq!(db.watchlist_picks(&id).unwrap().len(), 2);
        assert!(db
            .apply_schedule_picks(
                &id,
                TERM,
                &picks,
                &expected,
                false,
                &BTreeMap::new(),
                &BTreeMap::new()
            )
            .is_err());
    }

    #[test]
    fn stores_catalog_queries_groups_and_replaces_one_term_atomically() {
        let dir = tempfile::tempdir().unwrap();
        let mut db = Db::open(dir.path()).unwrap();
        let mut term = CatalogSemester {
            term_id: TERM.into(),
            year: "2026-2027".into(),
            semester: "1".into(),
            updated_at: "2026-09-06".into(),
            first_day: "2026-09-14".into(),
            ..CatalogSemester::default()
        };
        assert!(!db.catalog_index_cached().unwrap());
        db.upsert_catalog_semesters(std::slice::from_ref(&term))
            .unwrap();
        assert!(db.catalog_index_cached().unwrap());
        assert!(!db.list_catalog_semesters().unwrap()[0].cached);
        assert!(db
            .catalog_semester(TERM)
            .unwrap()
            .unwrap()
            .fetched_at
            .is_none());

        let lessons = [
            catalog_lesson(
                "c1",
                "CS1501",
                "电院信息类 2619；机动2603;无;电院信息类 2619",
                "专业必修",
            ),
            catalog_lesson("c2", "CS1501", "电院信息类 2619；无", "必修"),
            catalog_lesson("m1", "MATH1205H", "电院信息类 2619; Honors A", "限选"),
            catalog_lesson("m2", "MATH1205H", "电院信息类 26190", "公共选修课"),
        ];
        let mut other = lessons[0].clone();
        other.term_id = OTHER_TERM.into();
        db.replace_catalog_lessons(OTHER_TERM, &[other], "2026-02-10")
            .unwrap();
        db.replace_catalog_lessons(TERM, &lessons, &term.updated_at)
            .unwrap();
        let cached = db.catalog_semester(TERM).unwrap().unwrap();
        let fetched_at = cached.fetched_at.clone();
        assert!(cached.cached && fetched_at.is_some());
        assert_eq!(cached.lesson_count, 4);
        assert_eq!(db.catalog_sync_result(cached).unwrap().course_code_count, 2);

        let fuzzy = db.list_catalog_groups(TERM, Some(" 2619 ")).unwrap();
        assert_eq!(
            fuzzy
                .iter()
                .map(|g| (g.name.as_str(), g.lesson_count, g.course_count))
                .collect::<Vec<_>>(),
            [("电院信息类 2619", 3, 2), ("电院信息类 26190", 1, 1)]
        );
        assert!(db.list_catalog_groups(TERM, Some("无")).unwrap().is_empty());
        assert_eq!(
            db.list_catalog_groups(TERM, Some("honors")).unwrap()[0].name,
            "Honors A"
        );
        let mut input = CatalogQueryInput {
            term_id: TERM.into(),
            group_name: Some("电院信息类 2619".into()),
            query: Some("dana lee".into()),
            only_required: Some(true),
            offset: Some(1),
            limit: Some(1),
            ..CatalogQueryInput::default()
        };
        let result = db.query_catalog_lessons(&input).unwrap();
        assert_eq!(result.total, 2);
        assert_eq!(result.items[0].jxb_id, "c2");
        assert_eq!(result.items[0].time_slots, lessons[1].time_slots);
        input.query = Some("电气工程学院".into());
        input.only_required = None;
        input.code = Some(" math1205h ".into());
        input.nature = Some("限选".into());
        input.offset = None;
        let result = db.query_catalog_lessons(&input).unwrap();
        assert_eq!(result.total, 1);
        assert_eq!(result.items[0].jxb_id, "m1");
        input.query = Some("数学分析".into());
        assert_eq!(db.query_catalog_lessons(&input).unwrap().total, 1);
        input.query = Some("%".into());
        assert_eq!(db.query_catalog_lessons(&input).unwrap().total, 0);

        term.updated_at = "2026-09-07".into();
        db.upsert_catalog_semesters(&[term]).unwrap();
        let cached = db.catalog_semester(TERM).unwrap().unwrap();
        assert_eq!(cached.fetched_at, fetched_at);
        assert_eq!(cached.lesson_count, 4);
        assert_eq!(cached.updated_at, "2026-09-07");
        assert_eq!(cached.installed_updated_at, "2026-09-06");
        let result = db.catalog_sync_result(cached.clone()).unwrap();
        assert_eq!(result.fetched_at, fetched_at);
        assert_eq!(result.updated_at, "2026-09-06");
        assert_eq!(cached.first_day, "2026-09-14");

        let duplicate = [lessons[0].clone(), lessons[0].clone()];
        assert!(db
            .replace_catalog_lessons(TERM, &duplicate, "invalid")
            .is_err());
        assert_eq!(db.catalog_semester(TERM).unwrap().unwrap().lesson_count, 4);
        assert_eq!(
            db.lessons_for_codes(TERM, &["CS1501".into()])
                .unwrap()
                .len(),
            2
        );
        db.replace_catalog_lessons(TERM, &[], "2026-09-08").unwrap();
        assert_eq!(db.catalog_semester(TERM).unwrap().unwrap().lesson_count, 0);
        assert!(db.catalog_semester(TERM).unwrap().unwrap().cached);
        assert!(db
            .lessons_for_codes(TERM, &["CS1501".into()])
            .unwrap()
            .is_empty());
        assert_eq!(
            db.lessons_for_codes(OTHER_TERM, &["CS1501".into()])
                .unwrap()
                .len(),
            1
        );
    }

    #[test]
    fn sync_keeps_semesters_separate_and_exports_raw_rows_after_clearing_cache() {
        let dir = tempfile::tempdir().unwrap();
        let mut db = Db::open(dir.path()).unwrap();
        let mut plan = SyncPlanInput {
            rush_plan: Some(crate::models::RushPlanState {
                course_order: vec!["CS1501".into()],
                ..Default::default()
            }),
            id: Some("source-plan".into()),
            name: "我的计划".into(),
            term_id: TERM.into(),
            group_name: "".into(),
            codes: vec!["CS1501".into()],
        };
        let first = db.merge_sync_plan(&plan).unwrap().id;
        db.replace_catalog_lessons(TERM, &[catalog_lesson("class1", "CS1501", "", "")], "")
            .unwrap();
        db.set_watchlist_pick(&first, "CS1501", TERM, Some("class1"))
            .unwrap();
        assert!(db.add_star(42).unwrap());
        assert!(!db.add_star(42).unwrap());
        db.clear_cache("all").unwrap();
        let stars = db.list_starred_courses().unwrap();
        assert_eq!(stars.len(), 1);
        assert_eq!(stars[0].id, 42);
        assert!(stars[0].starred && stars[0].summary_fetched_at.is_none());
        assert_eq!(db.read_star_ids().unwrap(), [42]);
        let exported = db
            .read_sync_plans()
            .unwrap()
            .into_iter()
            .find(|raw| raw.plan.id == plan.id)
            .unwrap();
        assert_eq!(exported.picks[TERM]["CS1501"], "class1");
        assert_eq!(exported.local_id, first);
        let rush = exported.plan.rush_plan.unwrap();
        assert_eq!(rush.watchlist_id, first);
        assert_eq!(rush.term_id, TERM);
        assert_eq!(rush.course_order, ["CS1501"]);
        plan.rush_plan = None;
        plan.term_id = OTHER_TERM.into();
        plan.codes = vec!["MA1203".into()];
        let copy = db.merge_sync_plan(&plan).unwrap().id;
        assert_ne!(copy, first);
        assert_eq!(db.merge_sync_plan(&plan).unwrap().id, copy);
        plan.id = None;
        assert_eq!(db.merge_sync_plan(&plan).unwrap().id, copy);
        plan.term_id = "2024-2025_1".into();
        let legacy_copy = db.merge_sync_plan(&plan).unwrap().id;
        assert_ne!(legacy_copy, first);
        assert_ne!(legacy_copy, copy);
        let original = db.watchlist_detail(&first).unwrap();
        assert_eq!(original.term_id, TERM);
        assert_eq!(original.groups.len(), 1);
        assert_eq!(original.groups[0].code, "CS1501");
    }

    #[test]
    fn replacing_a_major_requires_matching_courses_before_removing_old_picks() {
        let dir = tempfile::tempdir().unwrap();
        let mut db = Db::open(dir.path()).unwrap();
        let id = db.list_watchlists().unwrap().remove(0).id;
        let lessons = [
            catalog_lesson("old", "CS1501", "旧专业", "必修"),
            catalog_lesson("new", "MATH1205H", "新专业", "必修"),
            catalog_lesson("limited", "EE1204", "仅限选专业", "限选"),
        ];
        db.replace_catalog_lessons(TERM, &lessons, "").unwrap();
        db.import_catalog_group_codes(&id, TERM, "旧专业", false, false)
            .unwrap();
        db.set_watchlist_pick(&id, "CS1501", TERM, Some("old"))
            .unwrap();

        assert!(db
            .import_catalog_group_codes(&id, TERM, "仅限选专业", false, true)
            .is_err());
        let unchanged = db.watchlist_detail(&id).unwrap();
        assert_eq!(unchanged.group_name, "旧专业");
        assert_eq!(unchanged.groups[0].code, "CS1501");
        assert!(db.watchlist_picks(&id).unwrap().contains_key("CS1501"));

        let replaced = db
            .import_catalog_group_codes(&id, TERM, "新专业", false, true)
            .unwrap();
        assert_eq!(replaced.group_name, "新专业");
        assert_eq!(replaced.groups.len(), 1);
        assert_eq!(replaced.groups[0].code, "MATH1205H");
        assert!(db.watchlist_picks(&id).unwrap().is_empty());
    }

    #[test]
    fn imports_unique_group_codes_and_persists_stars_and_picks() {
        let dir = tempfile::tempdir().unwrap();
        let mut db = Db::open(dir.path()).unwrap();
        let watchlist = db.list_watchlists().unwrap().remove(0);
        let id = &watchlist.id;
        let lessons = [
            catalog_lesson("c1", "CS1501", "机动；电院", "专业必修"),
            catalog_lesson("c2", "CS1501", "电院", "必修"),
            catalog_lesson("m1", "MATH1205H", "电院", "专业限选"),
            catalog_lesson("e1", "EE1204", "电院", "公共选修课"),
            catalog_lesson("o1", "AU2301", "电院二班", "必修"),
        ];
        db.replace_catalog_lessons(TERM, &lessons, "").unwrap();
        let detail = db
            .import_catalog_group_codes(id, TERM, "电院", false, false)
            .unwrap();
        assert_eq!(
            (detail.term_id.as_str(), detail.group_name.as_str()),
            (TERM, "电院")
        );
        assert_eq!(
            detail
                .groups
                .iter()
                .map(|g| g.code.as_str())
                .collect::<Vec<_>>(),
            ["CS1501"]
        );
        let detail = db
            .import_catalog_group_codes(id, TERM, "电院", true, false)
            .unwrap();
        assert_eq!(
            detail
                .groups
                .iter()
                .map(|g| g.code.as_str())
                .collect::<Vec<_>>(),
            ["CS1501", "MATH1205H"]
        );

        let input = || api_item(json!({"id": 7, "code": "CS1501", "name": "课程"}));
        assert!(!db.store_courses(vec![input()]).unwrap()[0].starred);
        assert!(db.toggle_star_course(7).unwrap());
        assert!(db.store_courses(vec![input()]).unwrap()[0].starred);
        assert!(db.watchlist_detail(id).unwrap().groups[0].courses[0].starred);
        assert!(db.courses_for_export(Some(id), None).unwrap()[0].starred);

        assert!(db
            .set_watchlist_pick(id, "EE1204", TERM, Some("e1"))
            .is_err());
        assert!(db
            .set_watchlist_pick(id, "CS1501", TERM, Some("m1"))
            .is_err());
        assert!(db
            .set_watchlist_pick(id, "CS1501", OTHER_TERM, Some("c1"))
            .is_err());
        db.set_watchlist_pick(id, "CS1501", TERM, Some("c1"))
            .unwrap();
        db.set_watchlist_pick(id, "CS1501", TERM, Some("c2"))
            .unwrap();
        db.set_watchlist_pick(id, "MATH1205H", TERM, Some("m1"))
            .unwrap();
        drop(db);
        let mut db = Db::open(dir.path()).unwrap();
        assert!(db.course(7).unwrap().unwrap().starred);
        assert!(!db.toggle_star_course(7).unwrap());
        assert!(!db.course(7).unwrap().unwrap().starred);
        assert_eq!(
            db.watchlist_picks(id).unwrap()["CS1501"],
            (TERM.into(), "c2".into())
        );
        db.set_watchlist_pick(id, "CS1501", TERM, None).unwrap();
        assert!(!db.watchlist_picks(id).unwrap().contains_key("CS1501"));
        db.remove_code(id, "MATH1205H").unwrap();
        assert!(db.watchlist_picks(id).unwrap().is_empty());
        db.set_watchlist_pick(id, "CS1501", TERM, Some("c1"))
            .unwrap();
        db.delete_watchlist(id).unwrap();
        assert_eq!(
            db.connection
                .query_row("SELECT COUNT(*) FROM watchlist_picks", [], |row| row
                    .get::<_, i64>(0))
                .unwrap(),
            0
        );
    }

    #[test]
    fn initializes_migrates_and_preserves_detail_and_reviews_on_summary_upserts() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("sjtu_course_studio.db");
        Connection::open(path)
            .unwrap()
            .execute_batch(SCHEMA)
            .unwrap();
        let mut db = Db::open(dir.path()).unwrap();
        let watchlist = db.list_watchlists().unwrap().pop().unwrap();
        assert_eq!(watchlist.name, "默认选课清单");
        db.add_codes(&watchlist.id, &["MATH1205H".into()]).unwrap();
        db.store_detail(api_item(json!({
            "id": 5, "code": "math1205h", "name": "数学分析", "moderator_remark": "说明",
            "main_teacher": {"id": 8, "name": "甲", "code": "T8"},
            "rating": {"count": 3, "avg": 4.9, "distribution": [0,0,0,1,2]},
            "offered_courses": [{"semester": "2025-2026-1"}, {"semester": {"name": "2026-2027-1"}}],
            "same_code_courses": [{"id": 7, "code": "MATH1205H", "name": "数学分析"}]
        })))
        .unwrap();
        db.store_reviews(
            5,
            &[ReviewItem {
                id: 100,
                course_id: 5,
                content: "评价".into(),
                ..ReviewItem::default()
            }],
            &[TrendPoint {
                semester: "2025-2026-1".into(),
                avg: 4.8,
                count: 1,
            }],
        )
        .unwrap();
        let items = db
            .store_courses(vec![api_item(json!({
                "id": 5, "code": "MATH1205H", "name": "数学分析",
                "main_teacher": {"id": 8, "name": "甲", "code": "T8"},
                "rating": {"count": 3, "avg": 4.9, "score": 4.7, "distribution": [0,0,0,0,0]}
            }))])
            .unwrap();
        assert_eq!(items[0].cached_review_count, 1);
        assert_eq!(items[0].rating.distribution, [0, 0, 0, 1, 2]);
        assert_eq!(items[0].main_teacher.as_ref().unwrap().code, "T8");
        let detail = db.detail(5).unwrap();
        assert_eq!(detail.course.moderator_remark, "说明");
        assert!(
            detail.course.detail_fetched_at.is_some() && detail.course.reviews_fetched_at.is_some()
        );
        assert_eq!(detail.offered_semesters, ["2026-2027-1", "2025-2026-1"]);
        assert_eq!(detail.same_code_courses[0].id, 7);
        assert_eq!(detail.trends[0].avg, 4.8);
        let watchlist = db.watchlist_detail(&watchlist.id).unwrap();
        assert_eq!(
            (
                watchlist.total_codes,
                watchlist.total_courses,
                watchlist.synced_codes
            ),
            (1, 2, 1)
        );
        assert_eq!(watchlist.groups[0].best_score, Some(4.7));

        db.set_setting("settings", "kept").unwrap();
        let counts = db.clear_cache("reviews").unwrap();
        assert_eq!((counts.course_count, counts.review_count), (2, 0));
        assert!(db.detail(5).unwrap().trends.is_empty());
        assert!(db.course(5).unwrap().unwrap().reviews_fetched_at.is_none());
        db.clear_cache("all").unwrap();
        assert_eq!(db.watchlist_detail(&watchlist.id).unwrap().total_codes, 1);
        assert_eq!(db.setting("settings").unwrap().as_deref(), Some("kept"));
        db.delete_watchlist(&watchlist.id).unwrap();
        assert!(db.list_watchlists().unwrap().is_empty());
        assert_eq!(
            db.connection
                .query_row("SELECT COUNT(*) FROM watchlist_codes", [], |row| row
                    .get::<_, i64>(0))
                .unwrap(),
            0
        );
        drop(db);
        let reopened = Db::open(dir.path()).unwrap().list_watchlists().unwrap();
        assert_eq!(reopened.len(), 1);
        assert_ne!(reopened[0].id, watchlist.id);
    }

    #[test]
    fn only_explicit_zero_ratings_in_detail_clear_the_distribution() {
        let dir = tempfile::tempdir().unwrap();
        let mut db = Db::open(dir.path()).unwrap();
        let course =
            |rating| api_item(json!({"id": 5, "code": "CS1501", "name": "课程", "rating": rating}));
        let previous = [0, 0, 0, 0, 3];
        let zero = json!({"count": 0, "distribution": [0, 0, 0, 0, 0]});

        db.store_detail(course(json!({"count": 3, "distribution": previous})))
            .unwrap();

        for rating in [
            json!({"distribution": [0, 0, 0, 0, 0]}),
            json!({"count": 3, "distribution": [0, 0, 0, 0, 0]}),
        ] {
            db.store_detail(course(rating)).unwrap();
            assert_eq!(db.course(5).unwrap().unwrap().rating.distribution, previous);
        }

        let summary = db.store_courses(vec![course(json!({"count": 4}))]).unwrap();
        assert_eq!(summary[0].rating.count, 4);
        assert_eq!(summary[0].rating.distribution, [0; 5]);

        db.store_detail(course(zero)).unwrap();
        let rating = db.course(5).unwrap().unwrap().rating;
        assert_eq!(rating.count, 0);
        assert_eq!(rating.distribution, [0; 5]);
    }

    #[test]
    fn rating_changes_invalidate_timestamps_but_keep_cached_data() {
        let dir = tempfile::tempdir().unwrap();
        let mut db = Db::open(dir.path()).unwrap();
        let course =
            |rating| api_item(json!({"id": 5, "code": "CS1501", "name": "课程", "rating": rating}));

        for (rating, changed) in [
            (json!(null), false),
            (json!({"count": 4, "avg": 4.5}), false),
            (json!({"count": 4, "avg": 4.50005}), false),
            (json!({"count": 5, "avg": 4.5}), true),
            (json!({"count": 4, "avg": 4.5002}), true),
        ] {
            db.store_detail(course(json!({"count": 4, "avg": 4.5})))
                .unwrap();
            db.store_reviews(
                5,
                &[ReviewItem {
                    id: 100,
                    course_id: 5,
                    ..ReviewItem::default()
                }],
                &[],
            )
            .unwrap();
            let previous = db.course(5).unwrap().unwrap();

            let updated = db
                .store_courses(vec![course(rating)])
                .unwrap()
                .pop()
                .unwrap();
            assert_eq!(updated.cached_review_count, 1);
            if changed {
                assert!(updated.detail_fetched_at.is_none());
                assert!(updated.reviews_fetched_at.is_none());
            } else {
                assert_eq!(updated.detail_fetched_at, previous.detail_fetched_at);
                assert_eq!(updated.reviews_fetched_at, previous.reviews_fetched_at);
            }
        }

        db.store_reviews(5, &[], &[]).unwrap();
        db.store_detail(course(
            json!({"count": 5, "avg": 4.5, "distribution": [0,0,0,1,4]}),
        ))
        .unwrap();
        let updated = db.course(5).unwrap().unwrap();
        assert!(updated.detail_fetched_at.is_some());
        assert!(updated.reviews_fetched_at.is_none());
        assert_eq!(updated.rating.distribution, [0, 0, 0, 1, 4]);
    }

    #[test]
    fn rolls_back_failed_review_refresh_and_caches_an_empty_refresh() {
        let dir = tempfile::tempdir().unwrap();
        let mut db = Db::open(dir.path()).unwrap();
        db.store_courses(vec![api_item(
            json!({"id": 2, "code": "CS1501", "name": "课程"}),
        )])
        .unwrap();
        let review = ReviewItem {
            id: 10,
            course_id: 2,
            ..ReviewItem::default()
        };
        db.store_reviews(2, &[review], &[]).unwrap();
        let invalid = ReviewItem {
            id: 11,
            course_id: 3,
            ..ReviewItem::default()
        };
        assert!(db.store_reviews(2, &[invalid], &[]).is_err());
        assert_eq!(db.reviews(2).unwrap()[0].id, 10);
        db.store_reviews(2, &[], &[]).unwrap();
        let course = db.course(2).unwrap().unwrap();
        assert!(course.reviews_fetched_at.is_some());
        assert_eq!(course.cached_review_count, 0);
    }

    #[test]
    fn partial_ratings_keep_independent_fields_and_cache_freshness() {
        let dir = tempfile::tempdir().unwrap();
        let mut db = Db::open(dir.path()).unwrap();
        let row = |rating| api_item(json!({"id":1,"code":"CS1501","name":"课程","rating":rating}));
        db.store_detail(row(json!({"avg":4.3,"score":4.1,"count":8})))
            .unwrap();
        db.store_reviews(1, &[], &[]).unwrap();
        db.store_courses(vec![row(json!({"score":4.2}))]).unwrap();
        let c = db.course(1).unwrap().unwrap();
        assert_eq!((c.rating.avg, c.rating.score), (4.3, 4.2));
        assert!(c.reviews_fetched_at.is_some());
        db.store_courses(vec![row(json!({"avg":4.7}))]).unwrap();
        let c = db.course(1).unwrap().unwrap();
        assert_eq!((c.rating.avg, c.rating.score), (4.7, 4.2));
        assert!(c.reviews_fetched_at.is_none());
        db.store_detail(api_item(
            json!({"id":2,"code":"CS1501","name":"课程","same_code_courses":[
                {"id":1,"code":"CS1501","name":"新摘要","rating":{"score":4.9}}
            ]}),
        ))
        .unwrap();
        let c = db.course(1).unwrap().unwrap();
        assert_eq!((c.rating.avg, c.rating.score), (4.7, 4.9));
        assert_eq!(c.name, "新摘要");
    }

    #[test]
    fn audit_restores_snapshot_pick_and_reconciles_rush_flags() {
        let dir = tempfile::tempdir().unwrap();
        let mut db = Db::open(dir.path()).unwrap();
        let id = db.list_watchlists().unwrap()[0].id.clone();
        db.set_watchlist_term(&id, TERM, "").unwrap();
        db.add_codes(&id, &["A".into()]).unwrap();
        db.replace_catalog_lessons(TERM, &[catalog_lesson("a", "A", "", "")], "1").unwrap();
        db.set_watchlist_pick(&id, "A", TERM, Some("a")).unwrap();
        db.save_trial_snapshot(&id, false, &BTreeMap::new()).unwrap();
        db.remove_code(&id, "A").unwrap();
        let draft = |status| serde_json::from_value(json!({
            "watchlistId": id, "termId": TERM, "updatedAt": "",
            "items": {"A": {"status": status}}, "extraCodes": []
        })).unwrap();
        db.apply_lottery_audit_to_plan_with_draft(&id, true, Some(draft("matched"))).unwrap();
        assert_eq!(db.watchlist_picks(&id).unwrap()["A"].1, "a");
        let won = db.get_rush_plan(&id, None).unwrap();
        assert_eq!(won.locked_codes, ["A"]);
        assert_eq!(won.done_codes, ["A"]);
        assert_eq!(won.class_ranks["A"], ["a"]);
        db.apply_lottery_audit_to_plan(&id, true).unwrap();
        assert_eq!(db.get_rush_plan(&id, None).unwrap().updated_at, won.updated_at);
        db.apply_lottery_audit_to_plan_with_draft(&id, true, Some(draft("dropped"))).unwrap();
        let lost = db.get_rush_plan(&id, None).unwrap();
        assert!(lost.locked_codes.is_empty() && lost.done_codes.is_empty());
        assert_eq!(lost.course_order, ["A"]);
        db.save_rush_with_pick(lost.clone(), Some("A")).unwrap();
        assert_eq!(db.watchlist_picks(&id).unwrap()["A"].1, "a");
        let mut invalid = lost;
        invalid.class_ranks.insert("A".into(), vec!["missing".into()]);
        assert!(db.save_rush_with_pick(invalid, Some("A")).is_err());
        assert_eq!(db.get_rush_plan(&id, None).unwrap().class_ranks["A"], ["a"]);
        assert_eq!(db.watchlist_picks(&id).unwrap()["A"].1, "a");
    }

    #[test]
    fn plan_state_survives_reopen_and_audit_is_atomic_and_idempotent() {
        let dir = tempfile::tempdir().unwrap();
        let mut db = Db::open(dir.path()).unwrap();
        let id = db.list_watchlists().unwrap()[0].id.clone();
        db.set_watchlist_term(&id, TERM, "专业").unwrap();
        db.add_codes(&id, &["A".into(), "B".into(), "C".into(), "D".into()])
            .unwrap();
        db.replace_catalog_lessons(
            TERM,
            &[
                catalog_lesson("a", "A", "", ""),
                catalog_lesson("b", "A", "", ""),
                catalog_lesson("b1", "B", "", ""),
            ],
            "1",
        )
        .unwrap();
        db.set_watchlist_pick(&id, "A", TERM, Some("a")).unwrap();
        db.set_watchlist_pick(&id, "B", TERM, Some("b1")).unwrap();
        assert!(db.set_watchlist_pick(&id, "A", OTHER_TERM, None).is_err());
        assert!(db.set_watchlist_pick(&id, "X", TERM, None).is_err());
        assert!(db
            .set_pick_if_unchanged(&id, "A", TERM, Some("b"), Some(""))
            .is_err());
        let mut rush = db.get_rush_plan(&id, None).unwrap();
        rush.course_order.push("A".into());
        rush.class_ranks
            .insert("A".into(), vec!["a".into(), "b".into()]);
        rush.locked_codes.push("A".into());
        rush.done_codes.push("A".into());
        db.save_rush_plan(rush).unwrap();
        let times = BTreeMap::from([(format!("{TERM}::a"), "星期二第3-4节".into())]);
        let snap = db.save_trial_snapshot(&id, false, &times).unwrap();
        assert_eq!(snap.entries[0].schedule_text, "星期二第3-4节");
        assert_eq!(snap.entries[0].backup_jxb_ids, ["b"]);
        assert_eq!(snap.entries[0].teacher, "甲老师");
        assert!(db
            .save_trial_snapshot(&id, false, &BTreeMap::new())
            .unwrap_err()
            .to_string()
            .contains("覆盖"));
        let mut audit = db
            .save_lottery_audit(
                serde_json::from_value(json!({
                    "watchlistId":id,"termId":TERM,"updatedAt":"","items":{
                        "A":{"status":"switched","actualJxbId":"b"},
                        "B":{"status":"dropped","note":"落选"},
                        "C":{"status":"unreviewed"},"D":{"status":"matched"}
                    },"extraCodes":["E","E"]
                }))
                .unwrap(),
            )
            .unwrap();
        drop(db);
        let mut db = Db::open(dir.path()).unwrap();
        assert_eq!(
            db.get_lottery_audit(&id).unwrap().unwrap().items["B"]
                .note
                .as_deref(),
            Some("落选")
        );
        audit.items.get_mut("D").unwrap().status = crate::models::LotteryAuditStatus::Switched;
        db.save_lottery_audit(audit.clone()).unwrap();
        assert!(db.apply_lottery_audit_to_plan(&id, true).is_err());
        assert_eq!(db.watchlist_picks(&id).unwrap()["A"].1, "a");
        assert_eq!(db.get_rush_plan(&id, None).unwrap().course_order, ["A"]);
        audit.items.remove("D");
        db.save_lottery_audit(audit).unwrap();
        let result = db.apply_lottery_audit_to_plan(&id, true).unwrap();
        assert_eq!(
            (
                result.switched_count,
                result.added_extra_count,
                result.added_to_rush_count
            ),
            (1, 1, 1)
        );
        // B3-REVIEW-01: dropped course must clear its old picked class from watchlist_picks
        assert!(!db.watchlist_picks(&id).unwrap().contains_key("B"));
        assert_eq!(db.get_rush_plan(&id, None).unwrap().class_ranks["B"], ["b1"]);
        assert_eq!(db.watchlist_picks(&id).unwrap()["A"].1, "b");
        let result = db.apply_lottery_audit_to_plan(&id, true).unwrap();
        assert_eq!(
            (
                result.switched_count,
                result.added_extra_count,
                result.added_to_rush_count
            ),
            (0, 0, 0)
        );
        assert_eq!(
            db.get_rush_plan(&id, None).unwrap().course_order,
            ["A", "B"]
        );
        let mut rush_done = db.get_rush_plan(&id, None).unwrap();
        rush_done.done_codes = vec!["A".into(), "B".into()];
        db.save_rush_plan(rush_done).unwrap();
        let reactivated = db.apply_lottery_audit_to_plan(&id, true).unwrap();
        assert_eq!(reactivated.added_to_rush_count, 1);
        assert_eq!(db.get_rush_plan(&id, None).unwrap().done_codes, ["A"]);
        assert_eq!(
            serde_json::to_value(db.get_trial_snapshot(&id).unwrap()).unwrap(),
            serde_json::to_value(snap).unwrap()
        );
        assert_eq!(
            db.save_trial_snapshot(&id, true, &BTreeMap::new())
                .unwrap()
                .entries[0]
                .picked_jxb_id
                .as_deref(),
            Some("b")
        );
        // Overwriting trial snapshot clears old lottery audit
        assert!(db.get_lottery_audit(&id).unwrap().is_none());
        db.connection
            .execute("UPDATE watchlist_codes SET note='备注' WHERE code='A'", [])
            .unwrap();
        let copy = db.duplicate_watchlist(&id, "副本").unwrap();
        assert_eq!(copy.group_name, "专业");
        assert_eq!(db.watchlist_codes(&copy.id).unwrap()[0].1, "备注");
        assert_eq!(db.watchlist_picks(&copy.id).unwrap()["A"].1, "b");
        assert_eq!(
            db.get_rush_plan(&copy.id, None).unwrap().watchlist_id,
            copy.id
        );
        // Atomic draft apply overrides stale saved audit in one transaction
        let draft: crate::models::LotteryAuditState = serde_json::from_value(json!({
            "watchlistId": id,
            "termId": TERM,
            "updatedAt": "",
            "items": { "A": { "status": "switched", "actualJxbId": "a" } },
            "extraCodes": []
        }))
        .unwrap();
        let atomic = db
            .apply_lottery_audit_to_plan_with_draft(&id, false, Some(draft))
            .unwrap();
        assert_eq!(atomic.switched_count, 1);
        assert_eq!(db.watchlist_picks(&id).unwrap()["A"].1, "a");
        assert!(db.get_trial_snapshot(&copy.id).unwrap().is_none());
        let codes = ["A".into(), "B".into()];
        assert!(db.remove_codes(&id, &codes, Some(OTHER_TERM)).is_err());
        assert_eq!(db.watchlist_codes(&id).unwrap().len(), 5);
        db.remove_codes(&id, &codes, Some(TERM)).unwrap();
        assert!(db.watchlist_picks(&id).unwrap().is_empty());
        let clean = db.get_rush_plan(&id, None).unwrap();
        assert!(
            clean.class_ranks.is_empty()
                && clean.course_order.is_empty()
                && clean.done_codes.is_empty()
                && clean.locked_codes.is_empty()
        );
        // Trial snapshot remains immutable even after removing courses from the current plan
        assert_eq!(
            db.get_trial_snapshot(&id).unwrap().unwrap().entries.len(),
            5
        );
        db.remove_code(&copy.id, "A").unwrap();
        assert_eq!(
            db.get_rush_plan(&copy.id, None).unwrap().course_order,
            ["B"]
        );
        db.delete_trial_snapshot(&id).unwrap();
        assert!(db.get_trial_snapshot(&id).unwrap().is_none());
        assert!(db.get_lottery_audit(&id).unwrap().is_none());
        db.save_trial_snapshot(&id, false, &BTreeMap::new())
            .unwrap();
        db.delete_watchlist(&id).unwrap();
        for table in ["rush_plans", "trial_snapshots", "lottery_audits"] {
            assert_eq!(
                db.connection
                    .query_row(
                        &format!("SELECT COUNT(*) FROM {table} WHERE watchlist_id=?1"),
                        [&id],
                        |r| r.get::<_, i64>(0)
                    )
                    .unwrap(),
                0
            );
        }
    }

    #[test]
    fn interrupted_duplicate_and_removal_roll_back() {
        let dir = tempfile::tempdir().unwrap();
        let mut db = Db::open(dir.path()).unwrap();
        let id = db.list_watchlists().unwrap()[0].id.clone();
        let codes = ["A".into(), "B".into()];
        db.add_codes(&id, &codes).unwrap();
        db.connection
            .execute_batch(
                "CREATE TEMP TRIGGER fail_copy BEFORE INSERT ON watchlist_codes WHEN NEW.code='B'
            BEGIN SELECT RAISE(ABORT,'stop'); END;
            CREATE TEMP TRIGGER fail_remove BEFORE DELETE ON watchlist_codes WHEN OLD.code='B'
            BEGIN SELECT RAISE(ABORT,'stop'); END;",
            )
            .unwrap();
        assert!(db.duplicate_watchlist(&id, "副本").is_err());
        assert_eq!(db.list_watchlists().unwrap().len(), 1);
        assert!(db.remove_codes(&id, &codes, None).is_err());
        assert_eq!(db.watchlist_codes(&id).unwrap().len(), 2);
    }

    #[test]
    fn latest_summary_by_scope_and_detail_staleness() {
        let dir = tempfile::tempdir().unwrap();
        let mut db = Db::open(dir.path()).unwrap();
        db.store_courses(vec![api_item(json!({
            "id": 1,
            "code": "MARX1204",
            "name": "马克思主义基本原理",
            "rating": {"score": 4.7, "avg": 4.8, "count": 1},
        }))])
        .unwrap();
        let initial_reviews = vec![ReviewItem {
            id: 101,
            course_id: 1,
            rating: 5,
            content: "给分很好".into(),
            updated_at: "2026-12-10T00:00:00Z".into(),
            ..ReviewItem::default()
        }];
        db.store_reviews(1, &initial_reviews, &[]).unwrap();
        let loaded = CourseData {
            course: db.course(1).unwrap().unwrap(),
            reviews: db.reviews(1).unwrap(),
            ai_summary: None,
        };
        let mut rec = crate::ai::summary_record(
            "course:1".into(),
            &[loaded],
            crate::models::Provider::Deepseek,
            "deepseek-chat",
        );
        rec.content = "单课 AI 总结".into();
        rec.sample_count = 1;
        db.store_summary(&rec).unwrap();

        // Unchanged reviews (even after re-storing the exact same reviews) => not stale
        db.store_reviews(1, &initial_reviews, &[]).unwrap();
        let detail = db.detail(1).unwrap();
        let summary = detail.ai_summary.unwrap();
        assert_eq!(summary.content, "单课 AI 总结");
        assert_eq!(summary.is_stale, None);

        // New review added => still returns saved summary, flagged is_stale = Some(true)
        let mut updated_reviews = initial_reviews.clone();
        updated_reviews.push(ReviewItem {
            id: 102,
            course_id: 1,
            rating: 4,
            content: "作业略多".into(),
            updated_at: "2026-12-16T00:00:00Z".into(),
            ..ReviewItem::default()
        });
        db.store_reviews(1, &updated_reviews, &[]).unwrap();
        let detail_after = db.detail(1).unwrap();
        let stale_summary = detail_after.ai_summary.unwrap();
        assert_eq!(stale_summary.content, "单课 AI 总结");
        assert_eq!(stale_summary.is_stale, Some(true));

        // Same count & same updated_at, but edited review content => still flagged is_stale
        let edited_reviews = vec![ReviewItem {
            id: 101,
            course_id: 1,
            rating: 2,
            content: "给分变严格了".into(),
            updated_at: "2026-12-10T00:00:00Z".into(),
            ..ReviewItem::default()
        }];
        db.store_reviews(1, &edited_reviews, &[]).unwrap();
        assert_eq!(db.detail(1).unwrap().ai_summary.unwrap().is_stale, Some(true));

        // Successfully fetched empty reviews => still flagged is_stale
        db.store_reviews(1, &[], &[]).unwrap();
        assert_eq!(db.detail(1).unwrap().ai_summary.unwrap().is_stale, Some(true));

        // Compare scope returns latest summary by scope_key
        db.store_summary(&AiSummaryRecord {
            cache_key: "cmp-old".into(),
            scope_key: "compare:1,2".into(),
            provider: "deepseek".into(),
            model: "deepseek-chat".into(),
            sample_count: 2,
            content: "旧对比".into(),
            created_at: "2026-12-15T00:00:00Z".into(),
            ..AiSummaryRecord::default()
        })
        .unwrap();
        db.store_summary(&AiSummaryRecord {
            cache_key: "cmp-new".into(),
            scope_key: "compare:1,2".into(),
            provider: "gemini".into(),
            model: "gemini-2.5-flash".into(),
            sample_count: 3,
            content: "新对比".into(),
            created_at: "2026-12-16T00:00:00Z".into(),
            ..AiSummaryRecord::default()
        })
        .unwrap();
        let latest_cmp = db.latest_summary_by_scope("compare:1,2").unwrap().unwrap();
        assert_eq!(latest_cmp.content, "新对比");
        assert_eq!(latest_cmp.model, "gemini-2.5-flash");
    }
}
