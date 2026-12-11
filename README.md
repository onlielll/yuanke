# 源课（YuanKe）

开源、跨平台的上海交通大学选课排课与课程评价助手，提供 **网页版** 与 **macOS / Windows 桌面客户端** 双端形态。

- **在线网页版**：[https://yuanke-4qi.pages.dev](https://yuanke-4qi.pages.dev)
- **桌面客户端下载**：前往 [GitHub Releases](https://github.com/onlielll/yuanke/releases) 下载对应系统安装包：
  - macOS（Apple Silicon）：`aarch64.dmg`
  - macOS（Intel）：`x64.dmg`
  - Windows：`x64-setup.exe`

---

## 现在的主要功能

### 1. 查询空闲时间通识课
如周一下午有空，点一下就列出此时段的通识课等，并支持分类，按评分排序。

![查询空闲时间通识课](docs/demos/free-slot-gened.gif)

### 2. 按专业导入
选好专业和年级，专业课直接放进课表，再去补其他空档。

![按专业导入](docs/demos/import-by-major.gif)

### 3. 同一门课比较不同老师
评分和评价摘要放在一个页面里，也能一键把材料复制给 AI 帮你分析。

![同一门课比较不同老师](docs/demos/compare-teachers.gif)

### 4. 自动检测撞课、多套方案对比与手机端适配
自动检测撞课，支持做多套方案对比，支持手机端。

<img src="docs/demos/mobile-view.gif" alt="手机端适配与多方案课表" width="320" />

### 5. 从教务处网站导入
从推荐课表网页读取（待实测）。

---

## 网页版与桌面端区别

| 能力 | 网页版 | 桌面客户端（macOS / Windows） |
| :--- | :--- | :--- |
| 开课目录浏览、周课表排课、冲突检测、PNG / `.ics` 导出 | 支持（免配置即用） | 支持（免配置即用） |
| 选课社区评分、评价正文与趋势（BYOK） | 填入个人 API Key 后实时读取（无状态透传） | 填入个人 API Key 后本机直连读取 |
| 个人 API Key 安全存储 | 仅存于本机浏览器 `localStorage`，查询时经 HTTPS 请求头透传鉴权（服务端不记录、不持久化） | 系统钥匙串 / Windows 凭据管理器 |
| 从教务处推荐课表网页读取、原生 Excel 导出 | — | 支持 |

---

## 安全与礼貌访问原则

- **纯 BYOK 与服务端零社区内容存储**：尊重 [course.sjtu.plus](https://course.sjtu.plus) 社区边界，服务端不复制、不存储、不缓存任何社区评价内容，也不使用共享或服务端 Key；未填写个人 Key 时照常使用全部排课功能，查看评价可随时前往原站。用户填写个人 Key 后查询到的结果仅在用户自己设备本地做短期缓存以减少重复请求。
- **凭据安全**：你在 `course.sjtu.plus/api-key` 生成的个人只读 API Key 在桌面端仅存入 macOS Keychain / Windows 凭据管理器（受限环境回退至 `0600` 权限本地文件）；在网页端仅保存在你的浏览器本地，查询评分/评价时经 HTTPS 请求头（`X-Jcourse-Key`）发送给所选的无状态代理服务用于向选课社区实时鉴权，代理服务端不记录、不持久化保存任何个人凭据；不内置、不共享个人 Key，不存储或请求 jAccount 密码。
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

# 选课社区无状态只读代理测试（Node 18+）
node --test server/review-proxy.test.mjs
```

### 自托管部署参考
- **Cloudflare Worker + KV（公开开课目录与同源无状态透传）**：复制 `worker/wrangler.example.jsonc` 为 `worker/wrangler.jsonc` 并填入 KV Namespace ID（KV 仅存公开开课目录，不存社区评价内容），详见 [worker/README.md](worker/README.md) 与 [scripts/README.md](scripts/README.md)。
- **国内无状态只读代理（可选）**：零依赖 Node 18+ 服务，搭配 Caddy 自动 HTTPS（日志自动过滤 `X-Jcourse-Key`）与 `systemd` 隔离部署，详见 [server/README.md](server/README.md)。正式网页版默认将社区请求路由至 `https://api.yuanke-app.xyz`，也可在「偏好设置 → 自定义服务地址」或构建时通过 `VITE_REVIEW_API_BASE` 覆盖。

---

## 开源协议

本项目基于 [MIT License](LICENSE) 开源。与 `SJTU-jCourse/next`（AGPL-3.0）无任何代码耦合，仅作为公开只读 API 的独立客户端；第三方致谢见 [THIRD_PARTY_NOTICES.txt](THIRD_PARTY_NOTICES.txt)。
