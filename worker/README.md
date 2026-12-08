# Cloudflare Workers 只读 API

用户在偏好设置中填写个人选课社区 API Key。Web 客户端把 Key 放在 `X-Jcourse-Key` 请求头中，Worker 通过 HTTPS 以 Bearer 凭据访问选课社区，返回本次请求的 JSON。社区请求和响应都使用 `Cache-Control: no-store`。只有 Course+ 公开开课目录使用 KV 和边缘缓存。

## 部署 Worker

将 `worker/wrangler.example.jsonc` 复制为 `worker/wrangler.jsonc`。`YUANKE_SNAPSHOT` 是公开开课目录的可选 KV 绑定。使用 KV 时填入自己的命名空间 ID，直接从 Course+ 读取目录时可删除 `kv_namespaces` 配置。示例含静态资源绑定，部署前在项目根目录构建前端。

```sh
pnpm build
cd worker
npx wrangler login
npx wrangler deploy
```

访问 `https://yuanke-api.<你的子域>.workers.dev/api/health` 可检查运行模式。

```json
{"ok":true,"mode":"cloudflare-worker-byok","byokOnly":true}
```

## API

`GET /api/catalog/index` 和 `GET /api/catalog/term/<学年>_<学期>` 可直接读取 Course+ 目录，例如 `/api/catalog/term/2025-2026_2`。Worker 优先读取目录快照，回源成功后在边缘缓存 6 小时。`X-Cache` 标识目录的数据来源。

以下路径均以 `/api/jcourse` 开头，使用 GET；浏览器可用 OPTIONS 发起 CORS 预检。

| 路径 | 用途 |
| --- | --- |
| `/me` | 验证当前 Key 并读取账号信息 |
| `/courses`、`/course/{id}` | 搜索课程、读取课程详情 |
| `/course/{id}/reviews`、`/course/{id}/trend` | 读取点评和评分趋势 |
| `/teachers`、`/teacher/{id}`、`/teacher/{id}/courses` | 搜索教师、读取教师资料和开课列表 |

缺少 Key 时，社区接口返回 HTTP 401，并提示「请先在偏好设置中填写你的选课社区 API Key」。分页参数 `page_size` 默认为 20，最大为 100。

## 连接 Cloudflare Pages

在 Pages 项目中将服务绑定 `API` 指向已部署的 Worker。本仓库的 `functions/api/[[path]].ts` 会将同源的 `/api/*` 请求转交给该服务，包括社区请求携带的个人 Key。

跨域访问 Worker 时，可将 `ALLOWED_ORIGINS` 设为允许的完整来源，例如 `https://<站点>.pages.dev,https://app.example.com`，末尾省略斜杠。默认允许任意来源。要使用自定义 API 域名，可在 Worker 的 **Settings → Domains & Routes → Add → Custom Domain** 中绑定域名。
