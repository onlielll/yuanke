# Cloudflare Workers 只读 API

## 部署 Worker

在 Cloudflare 免费计划下，可以先使用 Cloudflare 提供的 `workers.dev` 和 `pages.dev` 地址。

在项目根目录执行：

```bash
cd worker
npx wrangler login
npx wrangler deploy
npx wrangler secret put JCOURSE_KEY
```

也可以在 Cloudflare 控制台的 **Workers & Pages** 中创建名为 `yuanke-api` 的 Worker，将 `src/index.ts` 粘贴到支持 TypeScript 的编辑器并部署。兼容日期设为 `2025-01-01`，在 **Settings → Variables and Secrets** 中以 Secret 类型添加 `JCOURSE_KEY`。

如果网页编辑器只接受 JavaScript，可在项目根目录用 `pnpm exec tsc worker/src/index.ts --target ES2022 --module ESNext --moduleResolution bundler --outDir /tmp/yuanke-api` 生成 `/tmp/yuanke-api/index.js`，再粘贴生成的代码。

打开 `https://yuanke-api.<你的子域>.workers.dev/api/health`，确认返回 `ok: true` 和 `hasKey: true`。开课目录接口无需配置 Key。

## 连接 Cloudflare Pages

在 **Workers & Pages → Create → Pages** 中连接 Web 前端仓库，按前端的构建配置填写输出目录。Web 前端用 `fetch` 请求 Worker 的 HTTPS 地址，例如 `https://yuanke-api.<你的子域>.workers.dev/api/catalog/index`。本仓库现有桌面前端依赖 Tauri IPC，发布静态构建后仍需为 Web 前端接入这些 HTTP 接口。

如果需要限制浏览器来源，在 Worker 中添加文本变量 `ALLOWED_ORIGINS`，例如 `https://<站点>.pages.dev,https://app.example.com`。每项填写完整来源，省略末尾斜杠。默认允许任意来源。CORS 约束浏览器跨域请求，Worker 的公开地址仍可被其他 HTTP 客户端访问。

## 绑定自定义域名

1. 将域名添加到同一 Cloudflare 账号并完成 DNS 接入。
2. 在 Worker 的 **Settings → Domains & Routes → Add → Custom Domain** 中添加 API 子域名，例如 `api.example.com`。
3. 在 Pages 项目的 **Custom domains** 中绑定前端子域名，例如 `app.example.com`。将前端 API 地址更新为 `https://api.example.com`。如果配置了 `ALLOWED_ORIGINS`，记得加入前端的自定义来源。

目录缓存 6 小时，课程搜索缓存 12 小时，课程详情、点评和教师数据缓存 24 小时。代理响应通过 `X-Cache` 报告边缘命中情况。分页的 `page_size` 默认 20，最大 100。
