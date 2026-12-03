# 源课只读点评代理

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

填写 `JCOURSE_KEY`，将 `ALLOWED_ORIGINS` 改为实际前端来源，包含协议和非默认端口，末尾不加斜杠。多个来源用英文逗号分隔。未配置密钥时，健康检查返回 `hasKey: false`，数据接口返回 503。Caddy 直接接收公网流量且代理仅监听回环地址时，使用模板中的 `TRUST_PROXY=1` 按转发的客户端 IP 限流。

```sh
sudo install -m 0644 server/yuanke-review-proxy.service /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable --now yuanke-review-proxy
curl -fsS http://127.0.0.1:8788/api/health
```

systemd 创建专用状态目录 `/var/lib/yuanke-api`。代码和配置对服务只读，服务无法访问 `/opt/sjtu-venue` 和 `/var/lib/sjtu-venue`。更新程序或环境文件后执行 `sudo systemctl restart yuanke-review-proxy`。

备案完成后，将 API 子域名解析到主机并开放 TCP 80、443。在 `/etc/caddy/Caddyfile` 中加入 [站点配置](Caddyfile)，将 `api.your-domain.xyz` 换为实际域名。已有 Caddy 实例可直接追加站点块。验证并加载后，Caddy 会自动管理证书。

```sh
sudo caddy validate --config /etc/caddy/Caddyfile
sudo systemctl reload caddy
```

## 验证

在仓库根目录运行离线测试。测试使用临时缓存和本地模拟上游。

```sh
node --test server/review-proxy.test.mjs
```

在服务器上将 `course_id` 替换为已知有效的课程 ID。通过公网验证时，把 `base` 改为实际 HTTPS 地址。

```sh
base=http://127.0.0.1:8788
course_id=123
curl -fsS "$base/api/health"
curl -si "$base/api/jcourse/course/$course_id"
curl -si "$base/api/jcourse/course/$course_id"
curl -si "$base/api/jcourse/course/$course_id/reviews?page=1&page_size=100"
curl -si "$base/api/jcourse/course/$course_id/trend"
```

健康检查应返回 `ok: true`、`hasKey: true`、`mode: "review-proxy"` 和运行秒数。首次获取未缓存的详情时响应头为 `X-Cache: MISS`，重复请求为 `HIT`。默认缓存 24 小时，重启后仍可从磁盘读取。浏览器收到 `Cache-Control: no-store`。

点评分页支持 `page`、`page_size`（1–100，默认 20）和 `order_by`。趋势接口与第 1 页、每页 100 条的默认排序点评共享缓存，按学期升序返回有评分记录的平均分和条数。超过 100 条的课程只统计该页。

每个 IP 默认每分钟可请求 60 次，超限后按 `Retry-After` 的秒数等待。上游返回 403 时代理立即返回 403，上游返回 429 时透传有效的数字重试秒数。遇到安全校验页面时代理返回 503，本次响应不会写入缓存。
