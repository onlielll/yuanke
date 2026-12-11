#!/usr/bin/env bash
set -euo pipefail

REF="${YUANKE_REF:-main}"
ETH0_IP="${ETH0_IP:-$(ip -4 -o addr show dev eth0 | awk '{print $4}' | cut -d/ -f1 | head -n1)}"
if [ -z "$ETH0_IP" ]; then
  echo "无法自动获取 eth0 IPv4 地址" >&2
  exit 1
fi

BASE="https://cdn.jsdelivr.net/gh/onlielll/yuanke@${REF}"
echo "==> Deploying YuanKe proxy & landing page (eth0=${ETH0_IP}, ref=${REF})..."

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

echo "==> Waiting for local proxy health check..."
HEALTH_OK=0
for i in 1 2 3 4 5 6 7 8; do
  if curl -fsS http://127.0.0.1:8788/api/health; then
    echo ""
    HEALTH_OK=1
    break
  fi
  sleep 0.5
done
if [ "$HEALTH_OK" != "1" ]; then
  echo "ERROR: yuanke-review-proxy did not answer on 127.0.0.1:8788" >&2
  journalctl -u yuanke-review-proxy -n 20 --no-pager >&2 || true
  exit 1
fi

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
	encode zstd gzip
	header Cache-Control "public, max-age=300"
	root * /var/www/yuanke-landing
	file_server
}

www.yuanke-app.xyz {
	bind ${ETH0_IP}
	redir https://yuanke-app.xyz{uri} permanent
}

api.yuanke-app.xyz {
	bind ${ETH0_IP}
	encode zstd gzip
	reverse_proxy 127.0.0.1:8788
}
EOF

caddy validate --config /etc/caddy/Caddyfile
systemctl enable --now caddy
systemctl restart caddy

echo "==> Listening ports:"
ss -tlnp | grep -E ':80|:443|:8788' || true
echo "==> DONE!"
