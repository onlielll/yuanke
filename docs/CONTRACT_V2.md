# SJTU Course Studio v0.2 — 增量 IPC 契约与后端升级规范

> 在 v0.1 (`docs/CONTRACT.md`) 的 32 个 IPC 命令基础上，保持向后兼容，新增以下 v0.2 核心能力。
> 所有 IPC 结构体统一 `#[serde(rename_all = "camelCase")]`，与 `src/types/ipc.ts` 100% 对齐。

---

## 1. 新增数据源：Course+ 公开学期开课目录（Apache-2.0 生态）

- 学期索引：`GET https://geek.sjtu.edu.cn/course-plus-data/lessonData_index.json`
  - 数组项：`{ year: "2026-2027", semester: "1", updated_at: "2026-09-06", first_day: "2026-09-14" }`
  - `term_id` 统一格式：`"{year}_{semester}"`（如 `"2026-2027_1"`）。
- 学期开课全量 JSON：`GET https://geek.sjtu.edu.cn/course-plus-data/lessonData_{term_id}.json`
  - 单条已实测字段（全部非核心字段 `#[serde(default)]` 防空值）：
    - `jxb_id: String`（教学班唯一 ID，若缺省则用 `jxbmc` 或 `kch+zjs+sksj` 哈希兜底）
    - `jxbmc: Option<String>`（教学班名称，如 `"(2026-2027-1)-FL2533-01"`）
    - `kch: String`（课号，统一转大写去空白）
    - `kcmc: String`（课程名称）
    - `xf: Option<serde_json::Value>`（学分，可能是字符串 `"3.0"` 或数字 `3.0`，解析为 `f64`）
    - `kkxy: Option<String>`（开课学院）
    - `zjs: Option<String>`（主讲教师）
    - `jszc: Option<String>`（全部教师，逗号分隔）
    - `sksj: Option<String>`（上课时间文本，如 `"星期一第1-2节{1-3周,5-15周(单)};星期四第9-10节{4-16周}"`）
    - `jxdd: Option<String>` / `cdmc: Option<String>`（上课地点，分号分隔）
    - `xqmc: Option<String>`（校区，如 `"闵行"`）
    - `jxbzc: Option<String>`（教学班组成，分号分隔，如 `"2023电气工程及其自动化"` 或 `"电院信息类2619;机动2603"`，`"无"` 视为空）
    - `kcxzmc: Option<String>`（课程性质，如 `"必修"`、`"限选"`、`"通识核心课程"`、`"公共选修课"`）
    - `xkbz: Option<String>`（选课备注）
    - `xkrs: Option<i64>`（已选人数）、`jxbrs: Option<i64>`（教学班人数/容量）
    - `xqj: Option<u8>`（1..=7）、`jc: Option<u32>`（节次 bitmask）、`zcd: Option<u32>`（周次 bitmask）
- **时间段解析器（`catalog.rs`）**：
  - 将 `sksj` 按 `;` / `；` 拆分，逐段提取：
    - `day`: 星期一..星期日 → `1..=7`
    - `startPeriod`, `endPeriod`: 如 `第1-2节` → `(1, 2)`，单节如 `第3节` → `(3, 3)`
    - `weeksText`: 花括号内原文如 `1-16周` / `1-13周(单)`
    - `weekMask`: `u32` 位掩码（bit `w-1` 表示第 `w` 周，支持单/双周；解析失败则回退 `zcd` 或全周 `0xFFFF`）
    - `location`: 对应序号的 `jxdd` 分段，缺失回退 `cdmc`
  - 若 `sksj` 无法解析出任何时段但 `xqj` (1..=7) 与 `jc > 0` 存在，从 bitmask 生成对应 `TimeSlot`。
- **安全限制**：使用同一个禁重定向 `reqwest` 客户端、限制最大响应体 32 MiB，绝不携带 `jcourse` 或 `AI` 的 API Key。

---

## 2. 新增 SQLite 表（向后兼容迁移，不破坏现有 7 张表）

1. `catalog_semesters`:
   - `term_id TEXT PRIMARY KEY`
   - `year TEXT NOT NULL`
   - `semester TEXT NOT NULL`
   - `updated_at TEXT NOT NULL DEFAULT ''`
   - `first_day TEXT NOT NULL DEFAULT ''`
   - `fetched_at TEXT NOT NULL DEFAULT ''`
   - `lesson_count INTEGER NOT NULL DEFAULT 0`
2. `catalog_lessons`:
   - `term_id TEXT NOT NULL`
   - `jxb_id TEXT NOT NULL`
   - `jxbmc TEXT NOT NULL DEFAULT ''`
   - `code TEXT NOT NULL` (建索引 `idx_catalog_term_code`)
   - `name TEXT NOT NULL`
   - `credit REAL NOT NULL DEFAULT 0`
   - `department TEXT NOT NULL DEFAULT ''`
   - `main_teacher TEXT NOT NULL DEFAULT ''`
   - `teachers TEXT NOT NULL DEFAULT ''`
   - `schedule_text TEXT NOT NULL DEFAULT ''`
   - `time_slots_json TEXT NOT NULL DEFAULT '[]'`
   - `location TEXT NOT NULL DEFAULT ''`
   - `campus TEXT NOT NULL DEFAULT ''`
   - `jxbzc TEXT NOT NULL DEFAULT ''`
   - `course_nature TEXT NOT NULL DEFAULT ''`
   - `note TEXT NOT NULL DEFAULT ''`
   - `enrolled_count INTEGER NOT NULL DEFAULT 0`
   - `capacity INTEGER NOT NULL DEFAULT 0`
   - `PRIMARY KEY (term_id, jxb_id)`
3. `starred_courses`:
   - `course_id INTEGER PRIMARY KEY`
   - `created_at TEXT NOT NULL`
4. `watchlist_picks`:
   - `watchlist_id TEXT NOT NULL REFERENCES watchlists(id) ON DELETE CASCADE`
   - `code TEXT NOT NULL`
   - `term_id TEXT NOT NULL`
   - `jxb_id TEXT NOT NULL`
   - `updated_at TEXT NOT NULL`
   - `PRIMARY KEY (watchlist_id, code)`
5. `watchlists` 表新增可选绑定字段（通过 `PRAGMA table_info` 幂等 `ALTER TABLE ADD COLUMN` 迁移）：
   - `term_id TEXT NOT NULL DEFAULT ''`
   - `group_name TEXT NOT NULL DEFAULT ''`

---

## 3. 既有行为升级（v0.2）

1. **`CourseItem` 新增 `starred: bool`**（从 `starred_courses` LEFT JOIN 填充）。
2. **`WatchlistSummary` 与 `WatchlistDetail` 新增 `termId: String` 和 `groupName: String`**。
3. **跨课 AI 对比（`compare_courses_ai`）**：
   - 取消“所有课程必须同课号”的硬限制！
   - 若所有 `course_ids` 课号相同：沿用「同课多老师横向对比」Prompt；
   - 若包含不同课号（2–8 门）：自动切换「多门候选课程横向对比与选课建议」Prompt（综合对比给分、工作量、内容收获、推荐优先级）。
4. **`get_followed_courses` 完整分页**：
   - 传 `page_size=100`，若 `total > items.len()` 则礼貌串行翻页（最多 5 页 = 500 门），确保关注超过 20 门的同学完整导入。

---

## 4. 新增 IPC Commands（在原 32 个命令基础上新增 10 个，共 42 个）

### G. Course+ 学期开课库与周课表
33. `list_catalog_semesters(force_refresh: bool)` → `Vec<CatalogSemester>`
34. `sync_catalog_semester(term_id: String, force_refresh: bool)` → `CatalogSyncResult`
35. `list_catalog_groups(term_id: String, query: Option<String>)` → `Vec<CatalogGroupOption>`
36. `query_catalog_lessons(input: CatalogQueryInput)` → `CatalogQueryResult`
37. `import_catalog_group_to_watchlist(watchlist_id: String, term_id: String, group_name: String, include_limited_elective: bool)` → `WatchlistDetail`
38. `set_watchlist_term(watchlist_id: String, term_id: Option<String>, group_name: Option<String>)` → `WatchlistSummary`
39. `get_watchlist_schedule(watchlist_id: String, term_id: Option<String>)` → `WatchlistSchedulePayload`
    - 将当前方案的课号清单、`watchlist_picks` 已选班次、本地 `catalog_lessons`（按 `term_id`）与本地 `courses`（按 `code` + 教师名精准匹配：`zjs` 或 `jszc` 第一位与 `main_teacher.name` 匹配，同时保留该课号下其他在开班次）聚合返回。
    - 后端直接计算每个教学班与「当前已选定班次（其他课号）」是否时间冲突（`conflictsWith: Vec<String>`，存放冲突的课号+课程名）。

### H. 星标收藏与周课表选班
40. `toggle_star_course(course_id: i64)` → `bool`
41. `set_watchlist_pick(watchlist_id: String, code: String, term_id: String, jxb_id: Option<String>)` → `()`

### I. 教务网官方只读导入窗口（零密码存储、零外部 IPC 授权）
42. `open_jw_import_window(url: Option<String>)` → `()`
    - 仅允许打开 `https://i.sjtu.edu.cn/...`（默认 `https://i.sjtu.edu.cn/`）；
    - 创建独立 Tauri Webview 窗口 `label = "jw-import"`（不在 `capabilities/default.json` 列表内，不授予任何 Tauri IPC 权限！）；
    - 在 `on_navigation` 中拦截自定义虚拟地址 `https://sjtu-course-studio.invalid/jw-extract#...`，阻止真正跳转（返回 `false`），解码只读提取结果后通过 `app.emit("jw:extracted", payload)` 推送给主窗口！
43. `read_jw_import_window()` → `()`
    - 向 `jw-import` 窗口注入只读 JS：读取 `document.title`、`location.href` 以及页面可见文本（明确跳过 `<input>` / `<textarea>` 密码与表单字段，不读 Cookie/Token），触发一次被 `on_navigation` 拦截的虚拟跳转把脱敏提取结果传回 Rust；
    - Rust 解析课号、检测是否包含「不属于选课阶段」提示，发射 `jw:extracted` 事件给主窗口。
44. `close_jw_import_window()` → `()`

*(注：共新增 12 个命令，总计 44 个命令全部在 `lib.rs` 注册。)*

---

## 5. 新增 Tauri Event

- `jw:extracted`:
  ```ts
  {
    url: string;
    pageTitle: string;
    codes: string[];
    isNotSelectionPeriod: boolean;
    snippet: string;
    error: string | null;
  }
  ```
