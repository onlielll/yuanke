# SJTU Course Studio — 前后端 IPC 契约与后端设计规范

> 本文档是 `src-tauri/`（Rust 后端）与 `src/`（React/TypeScript 前端）的唯一真相源（Single Source of Truth）。
> 前后端必须严格遵守以下结构体字段名（IPC 统一 `camelCase`）、命令名、事件名与合规/限流约束。

---

## 1. 上游 API 规范（已通过 2026-12-02 实测核实）

- **Base URL**: `https://course.sjtu.plus/api`
- **认证头**: `Authorization: Bearer <user_api_key>`
- **User-Agent**: `sjtu-course-studio/0.1.0`
- **安全铁律**:
  - `reqwest` 必须配置 `redirect::Policy::none()`（禁止重定向，防 `Authorization` 泄露）；
  - Key 绝不写入日志、错误字符串、URL、数据库或 AI 提示词；
  - 仅执行只读 `GET` 请求，不实现任何发评/投票/登录写操作；
  - 严禁爬取 HTML 页面。

### 已实测核心端点与 JSON 结构（上游为 `snake_case`）

1. `GET /auth/me` → `{ id: i64, username: String, email: String, role: String }`
2. `GET /course/?q=&department=&credit=&order_by=&page=1&page_size=100`
   → `{ items: CourseApiItem[], total: i64, page: i64, page_size: i64 }`
   - `CourseApiItem`（全部非核心字段必须 `#[serde(default)]` 防空值崩溃）：
     - `id: i64`, `code: String`, `name: String`, `credit: f64`, `department: String`
     - `language: Option<String>`, `target_years: Option<Vec<String>>`, `categories: Option<Vec<String>>`, `last_semester: Option<String>`
     - `main_teacher: Option<{ id: i64, code: Option<String>, name: String, department: Option<String>, title: Option<String> }>`
     - `rating: Option<{ count: i64, avg: f64, score: f64, distribution: Vec<i64> }>`
3. `GET /course/{id}` → 在 `CourseApiItem` 基础上额外包含：
   - `moderator_remark: Option<String>`
   - `offered_courses: Option<Vec<serde_json::Value>>`
   - `same_code_courses: Option<Vec<CourseApiItem>>`
   - `same_teacher_courses: Option<Vec<CourseApiItem>>`
   - `notification_level: Option<i64>`
4. `GET /course/{id}/review?page=1&page_size=20&order_by=like_count`（注：实测列表正文**不截断**，直接含全文，无需逐条补拉 `/review/{id}`）
   → `{ items: ReviewApiItem[], total: i64, page: i64, page_size: i64 }`
   - `ReviewApiItem`:
     - `id: i64`, `course_id: i64`, `semester: Option<String>`, `score: Option<String>`（学生填报成绩）, `rating: i64`, `content: String`, `moderator_remark: Option<String>`
     - `vote: Option<{ like_count: i64, dislike_count: i64 }>`
     - `created_at: String`, `updated_at: String`
5. `GET /course/{id}/review/trend` → 兼容 `Vec<TrendPoint>` 或 `{ items: Vec<TrendPoint> }`（每个点 `{ semester: String, avg: f64, count: i64 }`，容错解析 `average`/`rating_avg` 等别名）
6. `GET /teacher/?q=&page=1&page_size=100` → 兼容 `{ items: Vec<TeacherApiItem>, total, page, page_size }` 或 `Vec<TeacherApiItem>`
7. `GET /teacher/{id}` → `TeacherApiItem`
8. `GET /teacher/{id}/course?order_by=rating_score&page=1&page_size=100` → 兼容 `{ items: Vec<CourseApiItem>, total }` 或 `Vec<CourseApiItem>`
9. `GET /course/enrolled` → 实测返回裸数组 `Vec<CourseApiItem>`（同时兼容 `{ items: Vec<CourseApiItem> }`）
10. `GET /course/followed` → 兼容 `Vec<CourseApiItem>` 或 `{ items: Vec<CourseApiItem> }`

---

## 2. 限流与礼貌队列规范

- 全局 `RateLimiter` 维护最近一次请求时间，默认最小请求间隔 **250 ms**（约 4 rps，远低于 10 rps/用户限制）；
- 批量同步任务串行执行（concurrency = 1），支持通过 `cancel_sync` 中途取消；
- **429 退避策略**：
  - 优先读取 `Retry-After`（默认 1s），再指数退避 `1s -> 2s -> 4s -> 8s`，单次请求最多重试 3 次；
  - 维护会话级 `rate_limit_hits` 计数器：同一会话累计遇到 **3 次 429**，立刻暂停当前批量任务并返回明确提示（同时允许用户后续手动发起单次查询，并提供重置计数）；
- **403 急停**：立刻停止批量任务，绝不重试、绝不换 UA/代理绕过，提示用户检查 API Key 与账号状态；
- **401**：立刻停止并提示 API Key 无效或已过期。

---

## 3. SQLite 本地缓存表结构（`rusqlite` bundled）

数据库路径：`app_data_dir/sjtu_course_studio.db`（开启 `WAL` 模式与外键约束）。

1. `watchlists`:
   - `id TEXT PRIMARY KEY` (UUID)
   - `name TEXT NOT NULL`
   - `created_at TEXT NOT NULL`
   - `updated_at TEXT NOT NULL`
   - 首次初始化若为空，自动创建默认方案 `"默认选课清单"`。
2. `watchlist_codes`:
   - `watchlist_id TEXT NOT NULL REFERENCES watchlists(id) ON DELETE CASCADE`
   - `code TEXT NOT NULL`（统一大写去空格，如 `MATH1205H`）
   - `note TEXT NOT NULL DEFAULT ''`
   - `added_at TEXT NOT NULL`
   - `PRIMARY KEY (watchlist_id, code)`
3. `courses`:
   - `id INTEGER PRIMARY KEY`
   - `code TEXT NOT NULL` (建索引 `idx_courses_code`)
   - `name TEXT NOT NULL`
   - `credit REAL NOT NULL DEFAULT 0`
   - `department TEXT NOT NULL DEFAULT ''`
   - `language TEXT NOT NULL DEFAULT ''`
   - `last_semester TEXT NOT NULL DEFAULT ''`
   - `target_years_json TEXT NOT NULL DEFAULT '[]'`
   - `categories_json TEXT NOT NULL DEFAULT '[]'`
   - `main_teacher_id INTEGER` (建索引 `idx_courses_teacher`)
   - `main_teacher_name TEXT NOT NULL DEFAULT ''`
   - `main_teacher_title TEXT NOT NULL DEFAULT ''`
   - `main_teacher_department TEXT NOT NULL DEFAULT ''`
   - `rating_count INTEGER NOT NULL DEFAULT 0`
   - `rating_avg REAL NOT NULL DEFAULT 0`
   - `rating_score REAL NOT NULL DEFAULT 0`
   - `rating_dist_json TEXT NOT NULL DEFAULT '[0,0,0,0,0]'`
   - `moderator_remark TEXT NOT NULL DEFAULT ''`
   - `detail_json TEXT`（调用 `/course/{id}` 后填入，含 `offered_courses` 等）
   - `summary_fetched_at TEXT NOT NULL`
   - `detail_fetched_at TEXT`
   - `reviews_fetched_at TEXT`
4. `reviews`:
   - `id INTEGER PRIMARY KEY`
   - `course_id INTEGER NOT NULL` (建索引 `idx_reviews_course`)
   - `semester TEXT NOT NULL DEFAULT ''`
   - `score TEXT NOT NULL DEFAULT ''`
   - `rating INTEGER NOT NULL DEFAULT 0`
   - `content TEXT NOT NULL`
   - `moderator_remark TEXT NOT NULL DEFAULT ''`
   - `like_count INTEGER NOT NULL DEFAULT 0`
   - `dislike_count INTEGER NOT NULL DEFAULT 0`
   - `created_at TEXT NOT NULL`
   - `updated_at TEXT NOT NULL`
5. `review_trends`:
   - `course_id INTEGER NOT NULL`
   - `semester TEXT NOT NULL`
   - `avg REAL NOT NULL`
   - `count INTEGER NOT NULL`
   - `PRIMARY KEY (course_id, semester)`
6. `ai_summaries`:
   - `cache_key TEXT PRIMARY KEY`（SHA-256 哈希：`scope_key | max_updated_at | review_count | model | prompt_version`）
   - `scope_key TEXT NOT NULL`（`course:{id}` 或 `compare:{sorted_ids}`）
   - `provider TEXT NOT NULL`
   - `model TEXT NOT NULL`
   - `sample_count INTEGER NOT NULL`
   - `content TEXT NOT NULL`
   - `created_at TEXT NOT NULL`
7. `app_settings`:
   - `key TEXT PRIMARY KEY`
   - `value TEXT NOT NULL`
   - 存储非敏感设置：AI Provider 配置 JSON（不含 API Key）、用户身份展示缓存（username/role）、是否已确认 AI 隐私提示等。

---

## 4. 密钥安全存储规范（`secrets.rs`）

- Service name: `edu.sjtu.coursestudio`
- Keys: `jcourse_api_key`, `ai_api_key_deepseek`, `ai_api_key_gemini`, `ai_api_key_custom`
- 优先使用 `keyring`（macOS Keychain / Windows Credential Manager）；若在无头测试环境或受限环境 Keychain 不可用，透明回退到 `app_data_dir/secrets.json`（Unix 权限强制 `0600`），并向前端返回 `storageBackend: "keychain" | "file_0600"`。
- 前端永远拿不到明文 Key，仅返回：
  `{ configured: boolean, fingerprint: string | null, storageBackend: string }`
  其中 `fingerprint` 为 SHA-256 hex 的前 12 位（借鉴 `COURSE_SJTU_MCP`）。

---

## 5. Tauri IPC Commands（全部返回 `Result<T, String>`，结构体内统一 `camelCase`）

### A. 认证、密钥与设置
1. `get_app_status()` → `AppStatus`
2. `save_jcourse_key(api_key: String)` → `VerifyKeyResult`（保存并自动调 `/auth/me` 验证；验证失败则不覆盖或返回错误）
3. `verify_jcourse_key()` → `VerifyKeyResult`
4. `delete_jcourse_key()` → `()`
5. `get_ai_config()` → `AiConfigView`（含当前激活 provider、各 provider 的 `baseUrl`、`model`、是否已配置 Key 及指纹）
6. `save_ai_config(config: SaveAiConfigInput)` → `AiConfigView`（如果 `apiKey` 为 `Some(non_empty)` 则更新 Keychain；为 `None` 则保留原 Key）
7. `delete_ai_key(provider: String)` → `AiConfigView`
8. `get_cache_stats()` → `CacheStats`
9. `clear_cache(scope: String)` → `CacheStats`（`scope`: `"reviews" | "ai" | "all"`）

### B. 课表方案（Watchlist）与智能导入
10. `list_watchlists()` → `Vec<WatchlistSummary>`
11. `create_watchlist(name: String)` → `WatchlistSummary`
12. `rename_watchlist(watchlist_id: String, name: String)` → `WatchlistSummary`
13. `delete_watchlist(watchlist_id: String)` → `()`
14. `parse_course_codes(raw_text: String)` → `ParsedCodesResult`（正则提取 SJTU 课号，去重排序）
15. `parse_course_codes_from_file(file_path: String)` → `ParsedCodesResult`（支持 `.csv` / `.txt` / `.xlsx` / `.xls`，读取单元格并正则提取 SJTU 课号）
16. `add_codes_to_watchlist(watchlist_id: String, codes: Vec<String>)` → `WatchlistDetail`
17. `remove_code_from_watchlist(watchlist_id: String, code: String)` → `WatchlistDetail`
18. `get_watchlist_detail(watchlist_id: String)` → `WatchlistDetail`（返回按课号分组的本地缓存课程与统计，秒开）
19. `import_from_jcourse_list(watchlist_id: String, source: String)` → `ImportJCourseResult`（`source`: `"enrolled" | "followed"`，拉取接口后自动把课号加入 watchlist 并写入本地课程缓存）

### C. 数据拉取与同步（发射 `sync:progress` 事件）
20. `sync_watchlist_codes(watchlist_id: String, codes: Option<Vec<String>>, force_refresh: bool)` → `SyncSummary`
    - 第一阶段按课号逐个 `GET /course/?q={code}&page=1&page_size=100`（过滤出 `code` 精确匹配的课程对象写入 `courses` 表）；
    - 默认跳过 24h 内已缓存且 `force_refresh == false` 的课号；
    - 发射事件 `sync:progress`：`SyncProgressEvent`。
21. `fetch_reviews_for_courses(course_ids: Vec<i64>, force_refresh: bool)` → `SyncSummary`
    - 按需批量拉取指定课程（如用户展开某课号或导出前补拉）的评价列表（按 `like_count` 第 1 页 + 如不足再按 `created_at` 最新 5 条去重，或 `page_size=100` 一页全拿绝大多数课程！）与趋势；
    - 发射事件 `sync:progress`。
22. `cancel_sync()` → `()`（设置取消标志，当前请求完成后安全停止）

### D. 课程详情、评价与按需搜索
23. `get_course_detail(course_id: i64, force_refresh: bool)` → `CourseDetailPayload`
    - 优先读本地缓存；若未拉取详情/评价或 `force_refresh`，自动按需拉取 `/course/{id}`、`/course/{id}/review?page=1&page_size=100&order_by=like_count`、`/course/{id}/review/trend` 写入 SQLite 后返回完整数据（含该课缓存的 AI 总结、同课其他老师列表）。
24. `search_courses(query: String, department: Option<String>, order_by: Option<String>, page: Option<i64>)` → `SearchCoursesResult`（按需调 `/course/` 并顺便写入 `courses` 缓存）
25. `search_teachers(query: String, page: Option<i64>)` → `SearchTeachersResult`
26. `get_teacher_courses(teacher_id: i64)` → `TeacherCoursesPayload`（调 `/teacher/{id}` + `/teacher/{id}/course?order_by=rating_score&page_size=100` 并写入课程缓存）

### E. AI 总结（内置流式）与免 API 网页 AI 分析包
27. `summarize_course_ai(request_id: String, course_id: i64, force_refresh: bool)` → `AiSummaryRecord`
    - 若命中本地缓存且 `!force_refresh`，直接返回；
    - 若评价为 0 条，直接返回提示内容，不调 AI；
    - 否则取按 `like_count` Top 10 + 按 `created_at` 最新 5 条（去重上限 15 条，每条最多 550 字），调 OpenAI 兼容 `/chat/completions`（`stream: true`），实时发射 `ai:chunk` 事件，完成后入库返回。
28. `compare_courses_ai(request_id: String, course_ids: Vec<i64>, force_refresh: bool)` → `AiSummaryRecord`
    - 针对同课号下的多位老师（最多 8 位），为每位老师取 Top 6 点赞 + 最新 3 条（上限 8 条/人，每条最多 400 字），流式生成横向选课对比建议并入库缓存。
29. `generate_ai_chat_pack(course_ids: Vec<i64>, title: Option<String>, user_preference: Option<String>, ensure_reviews: bool)` → `AiChatPackResult`
    - **免 API 核心功能**：为指定的一批课程/老师生成专为 DeepSeek / Gemini / ChatGPT / Kimi 网页版优化的 Markdown 提示词与评价包；若 `ensure_reviews == true`，会先礼貌拉取本地尚无评价缓存的课程评价。

### F. 本地文件导出（配合前端 `dialog.save` 获取路径）
30. `export_excel(file_path: String, watchlist_id: Option<String>, course_ids: Option<Vec<i64>>)` → `ExportResult`（3 Sheet：`课程与老师总览`、`同课多老师对比`、`评价明细`，含评分配色、来源 `course.sjtu.plus` 与生成时间，不含 `user_id`）
31. `export_csv(file_path: String, watchlist_id: Option<String>, course_ids: Option<Vec<i64>>)` → `ExportResult`（UTF-8 with BOM）
32. `export_markdown_file(file_path: String, content: String)` → `ExportResult`（将 AI 对比分析包保存为 `.md` 文件）

---

## 6. Tauri Events

- `sync:progress`:
  ```ts
  {
    jobId: string;
    phase: "codes" | "reviews" | "idle";
    current: number;
    total: number;
    label: string;
    status: "running" | "done" | "cancelled" | "paused_rate_limit" | "error";
    message?: string | null;
  }
  ```
- `ai:chunk`:
  ```ts
  {
    requestId: string;
    delta: string;
    done: boolean;
    error?: string | null;
  }
  ```
