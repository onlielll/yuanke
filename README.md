# 源课（YuanKe）

开源、跨平台的上海交通大学选课排课与课程评价助手，提供 **网页版** 与 **macOS / Windows 桌面客户端** 双端形态。

- **在线网页版（开箱即用）**：[https://yuanke-4qi.pages.dev](https://yuanke-4qi.pages.dev)
- **桌面客户端下载**：前往 [GitHub Releases](https://github.com/onlielll/yuanke/releases) 下载对应安装包
  - macOS（Apple Silicon）：`aarch64.dmg`
  - macOS（Intel）：`x64.dmg`
  - Windows：`x64-setup.exe`

---

## 核心功能

- **可视化 14 节周课表与排课**：支持按学期浏览全校开课目录、按专业推荐课表一键导入（支持替换或合并）、同课合并与单双周并排卡片展示、时间冲突高亮、体育/通识专项筛选、多方案切换与跨设备同步码导入导出。
- **按课号聚合对比老师**：自动关联 [course.sjtu.plus](https://course.sjtu.plus) 课程评分与 1–5 星分布，在同一课号下直观对比不同授课教师的口碑与历史开课记录。
- **全校课程与教师检索**：按课号、课名、院系、教师快速检索，查看教师历年授课评分并一键加入选课方案。
- **本地缓存与高效查阅**：桌面端采用本地 SQLite 缓存，课程评价、学期评分趋势与 AI 总结离线秒开，支持按学期、星级与关键词快速筛选点评。
- **双轨 AI 选课辅助**：
  - **免 API 网页 AI 对比包**：无需任何 API Key，一键复制或导出整理好的 Markdown 评价包，直接粘贴到 DeepSeek / Gemini / ChatGPT / Kimi 网页版即可获得对比分析；
  - **内置 AI 流式总结**：支持 DeepSeek、Gemini 及任意 OpenAI 兼容接口，生成单课要点总结与同课多老师横向对比。
- **Excel / CSV 课表与评价导出**：一键导出多工作表 `.xlsx` 或 UTF-8 BOM `.csv`，方便留档与二次整理。

---

## 网页版与桌面端区别

| 能力 | 网页版 | 桌面客户端（macOS / Windows） |
| :--- | :--- | :--- |
| 开课目录浏览、周课表排课、冲突检测 | 支持（免配置即用） | 支持 |
| 课程评分摘要与教师检索 | 支持 | 支持 |
| 完整评价正文缓存、离线筛选与批量同步 | 视评论代理部署情况 | 完整支持（本机直连 + SQLite 缓存） |
| 个人 API Key 安全存储 | 无需填写 | 系统钥匙串 / Windows 凭据管理器 |

---

## 安全与礼貌访问原则

- **凭据安全**：桌面端使用你在 `course.sjtu.plus/api-key` 生成的个人只读 API Key，仅存入 macOS Keychain / Windows 凭据管理器（受限环境回退至 `0600` 权限本地文件）；不内置、不共享个人 Key，不存储或请求 jAccount 密码。
- **礼貌限流**：对上游只读访问严格执行 ≥ 250ms 串行间隔；遇到 429 遵循 `Retry-After` 退避，遇到 403 立即停止，不绕过任何安全校验。
- **尊重匿名写作**：导出内容与 AI 提示词不含用户身份信息，数据仅供个人选课参考，请勿将学生评价二次公开发布。

---

## 本地开发与构建

### 环境依赖
- Node.js 20+ 与 `pnpm`
- Rust stable 工具链（桌面端）
- macOS：Xcode Command Line Tools；Windows：Visual Studio C++ 构建工具与 WebView2

### 前端与桌面端开发
```bash
pnpm install

# 启动网页版开发预览
pnpm dev

# 启动 Tauri 桌面端开发
pnpm tauri dev
```

### 构建与测试
```bash
# 前端构建
pnpm build

# 桌面端打包
pnpm tauri build

# Rust 单元测试
cargo test --manifest-path src-tauri/Cargo.toml

# 评论只读缓存代理测试（Node 18+）
node --test server/review-proxy.test.mjs
```

### 自托管部署参考
- **Cloudflare Worker + KV（课表与课程摘要快照）**：复制 `worker/wrangler.example.jsonc` 为 `worker/wrangler.jsonc` 并填入 KV Namespace ID，详见 [worker/README.md](worker/README.md) 与 [scripts/README.md](scripts/README.md)。
- **国内轻量评论只读缓存代理（可选）**：零依赖 Node 18+ 服务，搭配 Caddy 自动 HTTPS 与 `systemd` 隔离部署，详见 [server/README.md](server/README.md)。前端构建时配置 `VITE_REVIEW_API_BASE` 即可将单课详情与评论请求自动分流至该代理。

---

## 开源协议

本项目基于 [MIT License](LICENSE) 开源。与 `SJTU-jCourse/next`（AGPL-3.0）无任何代码耦合，仅作为公开只读 API 的独立客户端；第三方致谢见 [THIRD_PARTY_NOTICES.txt](THIRD_PARTY_NOTICES.txt)。
