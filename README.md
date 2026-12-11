<div align="center">

# 源课（YuanKe）

面向上海交通大学同学的开源跨平台选课与排课工具，支持 **Web 网页端** 与 **macOS / Windows 桌面端**。

[![Release](https://img.shields.io/github/v/release/onlielll/yuanke?label=Release&color=b81d33)](https://github.com/onlielll/yuanke/releases/latest)
[![License: MIT](https://img.shields.io/badge/License-MIT-46547c.svg)](LICENSE)
[![Web App](https://img.shields.io/badge/Web-%E7%BD%91%E9%A1%B5%E6%8E%92%E8%AF%BE-2b6b5d.svg)](https://yuanke-4qi.pages.dev)

[**官网主页**](https://yuanke-app.xyz) · [**直接开始网页排课**](https://yuanke-4qi.pages.dev) · [**下载桌面客户端**](https://github.com/onlielll/yuanke/releases/latest)

<br />

<img src="docs/demos/landing-preview.gif" alt="源课官网与核心能力演示" width="880" />

</div>

---

## 快速使用

- **官网主页**：[https://yuanke-app.xyz](https://yuanke-app.xyz)
- **网页版直达**：[https://yuanke-4qi.pages.dev](https://yuanke-4qi.pages.dev)（浏览器打开即用，无需注册）
- **桌面客户端**：前往 [GitHub Releases](https://github.com/onlielll/yuanke/releases/latest) 下载对应安装包
  - macOS（Apple Silicon）：`aarch64.dmg`
  - macOS（Intel）：`x64.dmg`
  - Windows：`x64-setup.exe`

---

## 主要功能

### 1. 按专业载入与自动排课
选择学期与专业即可将推荐课程载入周课表，自动识别单双周并标出时间冲突；配合「智能排课」可按避早八等条件一键生成无冲突方案。

<img src="docs/demos/import-by-major.gif" alt="按专业载入与智能排课" width="880" />

### 2. 空闲时段筛选不撞课通识与体育课
在课表上点击空白时段或打开「选课助手」，自动隐藏与当前方案冲突的班次，按类别、校区与时段快速补齐通识课和体育课。

<img src="docs/demos/free-slot-gened.gif" alt="空闲时段不撞课筛通识" width="880" />

### 3. 全校开课检索、同课老师对比与评分趋势
支持按课号、课名、院系与教师检索当学期在开教学班；填入个人选课社区只读 API Key（BYOK）后，可在课表内实时查看教师评分、各学期均分趋势与评价正文，并支持一键整理对比材料。

<img src="docs/demos/compare-teachers.gif" alt="全校开课检索与同课老师对比" width="880" />

### 4. 多方案、导出、跨端同步与移动端适配
- 支持建立多套选课方案对照；一键导出高清 PNG 课表图片与 `.ics` 手机日历。
- 支持纯本地生成的 `YK1:` 口令，用于电脑与手机间同步方案，或在「搭子拼课表」中查找共同空闲时段。
- 手机浏览器提供按天 / 整周切换视图，随时查看与调整方案。

<img src="docs/demos/mobile-view.gif" alt="移动端课表适配" width="320" />

---

## 网页版与桌面端对比

| 功能 | 网页版 | 桌面客户端（macOS / Windows） |
| :--- | :--- | :--- |
| 开课目录检索、按专业载入、冲突检测、智能排课 | 支持 | 支持 |
| 不撞课筛通识 / 体育、搭子拼课表、`YK1:` 跨端同步 | 支持 | 支持 |
| 高清 PNG 存图、`.ics` 手机日历导出 | 支持 | 支持 |
| 选课社区评分、趋势与评价（BYOK） | 填入个人 API Key 后经无状态代理实时读取 | 填入个人 API Key 后本机直连读取 |
| 个人 API Key 存储方式 | 仅存本机浏览器 `localStorage`，查询时通过 HTTPS 请求头透传 | macOS 钥匙串 / Windows 凭据管理器 |
| 原生 `.xlsx` 导出、内置教务页面课号读取 | — | 支持 |

---

## 数据来源与隐私边界（BYOK）

- **纯 BYOK、服务端零社区内容存储**：尊重 [course.sjtu.plus](https://course.sjtu.plus) 的内容边界。服务端仅提供公开开课目录，不复制、不存储、不缓存任何社区评价数据，也不内置共享 Key。未填 Key 时可正常使用全部排课功能，也可随时跳转原站查看评价；填写个人 Key 后，查询结果仅在用户自己的设备本地做短期缓存以减少重复请求。
- **凭据隔离**：个人只读 API Key 可在 `course.sjtu.plus/api-key` 生成。桌面端保存在系统钥匙串（受限环境回退至 `0600` 权限本地文件）；网页端仅保存在本地浏览器，查询时经 `X-Jcourse-Key` 请求头通过 HTTPS 发送至无状态代理转发鉴权，代理不记录、不持久化任何凭据。项目不请求、不保存 jAccount 密码。
- **礼貌访问**：上游只读请求严格保持 ≥ 250ms 串行间隔；遇到 `429` 遵守 `Retry-After` 退避，遇到 `403` 立即停止。
- **尊重匿名评价**：导出材料与对比整理不含个人身份信息，仅供个人选课参考，请勿将他人评价二次公开搬运。

---

## 本地开发与构建

### 环境要求
- Node.js 20+、`pnpm`
- Rust stable 工具链（仅桌面端需要）
- macOS：Xcode Command Line Tools；Windows：Visual Studio C++ 构建工具与 WebView2

### 开发与测试
```bash
pnpm install

# 启动网页版开发服务
pnpm dev

# 启动 Tauri 桌面端开发预览
pnpm tauri dev

# 前端构建与桌面端打包
pnpm build
pnpm tauri build

# 运行测试
node --test scripts/*.test.mjs
node --test server/review-proxy.test.mjs
cargo test --manifest-path src-tauri/Cargo.toml
```

### 自托管部署参考
- **Cloudflare Pages / Worker + KV**：用于托管网页端静态资源、公开开课目录与同源无状态透传。复制 `worker/wrangler.example.jsonc` 为 `worker/wrangler.jsonc` 并配置 KV Namespace ID（KV 仅存公开开课目录），详见 [worker/README.md](worker/README.md) 与 [scripts/README.md](scripts/README.md)。
- **国内无状态只读代理（可选）**：零依赖 Node 18+ 服务，搭配 Caddy 自动 HTTPS（日志过滤 `X-Jcourse-Key`）与 `systemd` 隔离运行，详见 [server/README.md](server/README.md)。正式网页版默认路由至 `https://api.yuanke-app.xyz`，也可在「偏好设置」中自定义或清空回退同源。

---

## 开源协议与说明

本项目基于 [MIT License](LICENSE) 开源，为个人非商业项目，与上海交通大学无隶属关系。

项目与 `SJTU-jCourse/next`（AGPL-3.0）无代码耦合，仅作为公开只读 API 的独立客户端；第三方开源组件致谢见 [THIRD_PARTY_NOTICES.txt](THIRD_PARTY_NOTICES.txt)。
