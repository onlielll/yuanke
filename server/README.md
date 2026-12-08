# 源课选课社区只读代理

代理需要 Node.js 18 或更高版本，仅使用 Node.js 标准库，采用仓库根目录的 [MIT 许可证](../LICENSE)。默认监听 `127.0.0.1:8788`，由 Caddy 提供公网 HTTPS。

## 部署

在使用 systemd 的 Linux 主机上安装 Node.js 和 Caddy 2。确认 `/usr/bin/node --version` 输出 v18 或更高版本。在仓库根目录运行以下命令。

```sh
getent passwd yuanke-api >/dev/null || sudo useradd --system --user-group \
  --home-dir /var/lib/yuanke-api --no-create-home --shell /usr/sbin/nologin yuanke-api
sudo install -d -m 0755 /opt/yuanke-api
sudo install -m 0644 server/review-proxy.mjs server/public-fields.mjs LICENSE /opt/yuanke-api/
sudo install -d -m 0700 /etc/yuanke-api
sudo test -f /etc/yuanke-api/env || sudo install -m 0600 server/env.example /etc/yuanke-api/env
sudoedit /etc/yuanke-api/env
```

将 `ALLOWED_ORIGINS` 改为实际前端来源，包含协议和非默认端口，末尾不加斜杠。多个来源用英文逗号分隔。每位用户在网页版「偏好设置」填写自己的选课社区 API Key。升级旧服务时，从环境文件移除旧的共享密钥和缓存配置。旧缓存目录中的文件由管理员按原有数据保留策略处理，新版代理不会读取或更新这些文件。

Caddy 直接接收公网流量且代理仅监听回环地址时，使用模板中的 `TRUST_PROXY=1` 按转发的客户端 IP 限流。

```sh
sudo install -m 0644 server/yuanke-review-proxy.service /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable --now yuanke-review-proxy
curl -fsS http://127.0.0.1:8788/api/health
```

代码和配置对服务只读，服务无法访问 `/opt/sjtu-venue` 和 `/var/lib/sjtu-venue`。更新程序或环境文件后执行 `sudo systemctl restart yuanke-review-proxy`。

备案完成后，将 API 子域名解析到主机并开放 TCP 80、443。在 `/etc/caddy/Caddyfile` 中加入 [站点配置](Caddyfile)，将 `api.your-domain.xyz` 换为实际域名。已有 Caddy 实例应将日志过滤配置合并到现有全局选项，再追加站点块。使用自定义日志输出时，也要过滤 `X-Jcourse-Key` 请求头，保持 HTTP 调试追踪关闭。验证并加载后，Caddy 会自动管理证书。

```sh
sudo caddy validate --config /etc/caddy/Caddyfile
sudo systemctl reload caddy
```

## 验证

在仓库根目录运行离线测试，测试使用本地模拟上游。

```sh
node --test server/review-proxy.test.mjs
```

在服务器上验证健康检查、缺少密钥的响应和 CORS 预检。通过公网验证时，把 `base` 改为实际 HTTPS 地址，把 `origin` 改为允许的前端来源。

```sh
base=http://127.0.0.1:8788
origin=https://frontend.example.invalid
curl -fsS "$base/api/health"
curl -si "$base/api/jcourse/me"
curl -si -X OPTIONS -H "Origin: $origin" -H 'Access-Control-Request-Method: GET' \
  -H 'Access-Control-Request-Headers: X-Jcourse-Key' "$base/api/jcourse/me"
```

健康检查返回 `ok: true`、`mode: "review-proxy"` 和运行秒数。未带密钥访问 `/me` 返回 401，并提示「请先在偏好设置中填写你的选课社区 API Key」。预检应返回 204，允许 `X-Jcourse-Key` 请求头。可在网页版偏好设置中使用个人 Key 验证上游连通性。

## 接口

下列路径均以 `/api/jcourse` 开头。GET 请求通过 `X-Jcourse-Key` 提供本次请求的个人 Key。代理仅向 `https://course.sjtu.plus/api/` 转发 `Authorization: Bearer <key>`。每次 GET 独立请求上游，所有响应使用 `Cache-Control: no-store`，个人 Key 和响应均不写入本机磁盘。

| 路径 | 查询参数或用途 |
| --- | --- |
| `/courses` | `q`、`department`、可重复的 `categories`、`order_by`、分页 |
| `/course/{id}` | 课程详情 |
| `/course/{id}/reviews` | `order_by`、分页 |
| `/course/{id}/trend` | 上游按学期提供的评分趋势 |
| `/teachers` | `q`、分页 |
| `/teacher/{id}` | 教师详情 |
| `/teacher/{id}/courses` | `order_by`、分页 |
| `/me` | 使用上游 `/auth/me` 验证当前用户的 Key |

分页参数为 `page` 和 `page_size`，每页 1–100 条，默认 20 条。每个 IP 默认每分钟可请求 60 次。上游请求串行执行，间隔至少 250 毫秒。等候队列默认容纳 64 个请求，从入队开始计时，默认 30 秒超时。收到 429 时按 `Retry-After` 返回的有效秒数等待。上游安全校验页面会返回 503。
