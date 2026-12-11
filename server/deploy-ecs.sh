#!/usr/bin/env bash
set -euo pipefail

REF="${YUANKE_REF:-main}"
ETH0_IP="${ETH0_IP:-$(ip -4 -o addr show dev eth0 | awk '{print $4}' | cut -d/ -f1 | head -n1)}"
if [ -z "$ETH0_IP" ]; then
  echo "无法自动获取 eth0 IPv4 地址" >&2
  exit 1
fi

BASE="https://cdn.jsdelivr.net/gh/onlielll/yuanke@${REF}"
echo "==> 使用 eth0=${ETH0_IP}，从 ${BASE} 部署源课代理与备案主页..."

getent passwd yuanke-api >/dev/null || useradd --system --user-group \
  --home-dir /var/lib/yuanke-api --no-create-home --shell /usr/sbin/nologin yuanke-api

install -d -m 0755 /opt/yuanke-api /var/www/yuanke-landing
install -d -m 0700 /etc/yuanke-api

curl -fsSL "$BASE/server/review-proxy.mjs" -o /opt/yuanke-api/review-proxy.mjs
curl -fsSL "$BASE/server/public-fields.mjs" -o /opt/yuanke-api/public-fields.mjs
curl -fsSL "$BASE/LICENSE" -o /opt/yuanke-api/LICENSE
curl -fsSL "$BASE/server/yuanke-review-proxy.service" -o /etc/systemd/system/yuanke-review-proxy.service
curl -fsSL "$BASE/server/landing/index.html" -o /var/www/yuanke-landing/index.html

chmod 0644 /opt/yuanke-api/review-proxy.mjs /opt/yuanke-api/public-fields.mjs /opt/yuanke-api/LICENSE \
  /etc/systemd/system/yuanke-review-proxy.service /var/www/yuanke-landing/index.html

cat >/etc/yuanke-api/env <<'EOF'
HOST=127.0.0.1
PORT=8788
ALLOWED_ORIGINS=https://yuanke-4qi.pages.dev,https://yuanke-app.xyz,https://www.yuanke-app.xyz
TRUST_PROXY=1
RATE_LIMIT_PER_MIN=60
UPSTREAM_MIN_INTERVAL_MS=250
MAX_QUEUE_SIZE=64
REQUEST_TIMEOUT_MS=30000
EOF
chmod 0600 /etc/yuanke-api/env

systemctl daemon-reload
systemctl enable --now yuanke-review-proxy
systemctl restart yuanke-review-proxy

echo "==> 本地代理健康检查："
curl -fsS http://127.0.0.1:8788/api/health
echo ""

cat >/etc/caddy/Caddyfile <<EOF
{
	log default {
		format filter {
			wrap json
			fields {
				request>headers>X-Jcourse-Key delete
			}
		}
	}
}

yuanke-app.xyz {
	bind ${ETH0_IP}
	root * /var/www/yuanke-landing
	file_server
}

www.yuanke-app.xyz {
	bind ${ETH0_IP}
	redir https://yuanke-app.xyz{uri} permanent
}

api.yuanke-app.xyz {
	bind ${ETH0_IP}
	reverse_proxy 127.0.0.1:8788
}
EOF

caddy validate --config /etc/caddy/Caddyfile
systemctl enable --now caddy
systemctl restart caddy

echo "==> 端口监听状态："
ss -tlnp | grep -E ':80|:443|:8788' || true
echo "==> 部署完成！"
