# 源课（YuanKe）

上海交通大学选课与排课工具，基于 React 19 + TypeScript + Tauri 2，支持 Web、macOS、Windows 和 Linux（x86_64）。

- 官网：[yuanke-app.xyz](https://yuanke-app.xyz)
- 网页版：[yuanke-4qi.pages.dev](https://yuanke-4qi.pages.dev)
- 桌面端：[GitHub Releases](https://github.com/onlielll/yuanke/releases/latest)

## 定位与技术特点

只提供本地排课、查冲突、海选核对和抢选准备服务，无需Jaccount登录，**同时不做任何自动抢课或代提交**。

- **本地排课引擎**：用 `Uint32` 周次位掩码做冲突检测与回溯排课，精确区分单双周与不连续周次；支持按专业导入、多时段同表展示、空白时段反查通识/体育、全校检索直接选班、海选核对与抢选清单排序。
- **纯 BYOK 社区接入**：公开开课目录来自 Course+ 快照；评分、趋势与评价需用户自备 [course.sjtu.plus](https://course.sjtu.plus/api-key) 只读 Key。Web 端经无状态代理（`api.yuanke-app.xyz`，`Cache-Control: no-store`）透传，Desktop 端直连，服务端不落盘、不缓存任何社区内容或凭据。
- **零后端导出与分享**：纯前端/本地生成课表 PNG、手机壁纸 PNG（9:19.5）、`.ics` 日历和 `.xlsx` 表格；跨设备通过 `YKS1:` 迁移完整方案，搭子拼课表通过 `YK1:` 交换空闲时段以查找共同空闲时段。

<details>
<summary>更多截图 / GIF</summary>

<p>
  <img src="docs/demos/import-by-major.gif" alt="专业导入与排课" width="410" />
  <img src="docs/demos/free-slot-gened.gif" alt="空闲时段筛通识" width="410" />
</p>
<p>
  <img src="docs/demos/compare-teachers.gif" alt="全校检索与教师对比" width="410" />
  <img src="docs/demos/mobile-view.gif" alt="移动端视图" width="200" />
</p>

</details>

## 使用方式

网页版打开即用；桌面端在 [Releases](https://github.com/onlielll/yuanke/releases/latest) 下载对应平台包。

macOS 安装包未购买开发者签名，拖进「应用程序」后首次打开若提示已损坏，请打开终端执行：

```bash
xattr -cr /Applications/源课.app
```

### Linux 安装

需要 x86_64（AMD64）、glibc 2.35 或更新版本，以及 X11 或 Wayland 桌面环境。安装和运行无需 Rust、Node.js 或其他开发工具。

| 发行版 | 版本和安装包 |
| :--- | :--- |
| Ubuntu | 22.04 LTS 或更新版本，使用 `.deb` |
| Debian | 12 或更新版本，使用 `.deb` |
| Fedora | 仍在维护且提供 WebKitGTK 4.1 的版本，使用 `.rpm` |
| RHEL / Rocky Linux / AlmaLinux | 10 系列的兼容性待验证。原生包需要额外的软件源提供 WebKitGTK 4.1，例如有对应版本的 [EPEL](https://packages.fedoraproject.org/pkgs/webkitgtk/webkit2gtk4.1/) |
| 其他基于 glibc 的发行版 | 可尝试 `.AppImage` |

已停止维护的发行版不在官方支持范围内。DEB 和 RPM 依赖 GTK 3 与 WebKitGTK 4.1；AppImage 自带大部分运行库，仍需兼容的宿主系统。

把下面的示例文件名替换为实际下载的文件名，按格式运行对应命令。

```bash
sudo apt install ./YuanKe.deb
sudo dnf install ./YuanKe.rpm
chmod +x ./YuanKe.AppImage
./YuanKe.AppImage
```

若 AppImage 报错提示缺少 FUSE，请参考 [AppImage 的 FUSE 排查指南](https://docs.appimage.org/user-guide/troubleshooting/fuse.html)。

## Web 与桌面端差异

| 项目 | Web | Desktop（macOS / Windows / Linux） |
| :--- | :---: | :---: |
| 专业导入、排课、检索、抢选清单、海选核对 | 支持 | 支持 |
| 课表 PNG、手机壁纸 PNG、`.ics`、本地 `.xlsx` | 支持 | 支持 |
| `YKS1:` 方案迁移、`YK1:` 搭子拼课表 | 支持 | 支持 |
| 社区 API 访问 | HTTPS 无状态代理转发 | 本机直连 |
| 本地存储与凭据 | IndexedDB / `localStorage` | SQLite / 系统钥匙串或凭据管理器（Linux 使用仅当前用户可读写的本地文件） |
| 教务页面内置窗口只读读取课号 | 手动粘贴 | 支持 |

## 目录结构

```text
src/         React 19 + TS + Tailwind v4 前端（排课引擎、解析器、导出与 web/ 存储层）
src-tauri/   Tauri 2 Rust 后端（SQLite、系统钥匙串、原生导出、自动更新）
worker/      Cloudflare Worker（公开开课目录 KV + 无状态社区透传）
server/      官网静态页与无状态 Node 代理（零外部依赖）
scripts/     目录快照脚本、单元测试与属性测试
```

## 开发与测试

需要 Node.js 22.18+ 与 `pnpm`；桌面端另需 Rust stable（macOS 需 CLT，Windows 需 MSVC + WebView2）。

```bash
pnpm install

pnpm dev                                                      # Web 开发
pnpm tauri dev                                                # Desktop 开发
pnpm build && pnpm tauri build                                # 构建

node --test scripts/*.test.mjs server/review-proxy-properties.test.mjs
node --test server/review-proxy.test.mjs
cargo test --manifest-path src-tauri/Cargo.toml
```

自托管配置参考 [worker/README.md](worker/README.md)、[server/README.md](server/README.md) 和 [scripts/README.md](scripts/README.md)。

## 许可与说明

- [MIT License](LICENSE)，个人开源项目，与上海交通大学无隶属关系。
- 与 `SJTU-jCourse/next`（AGPL-3.0）无代码耦合，仅作为公开只读 API 的独立客户端；第三方依赖致谢见 [THIRD_PARTY_NOTICES.txt](THIRD_PARTY_NOTICES.txt)。
