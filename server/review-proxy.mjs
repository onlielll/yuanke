// SPDX-License-Identifier: MIT
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { createServer, ServerResponse } from 'node:http';
import { isIP } from 'node:net';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';

const ORIGIN = 'https://course.sjtu.plus';
const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;
const methods = 'GET, OPTIONS';

function integer(value, fallback, min = 1) {
  if (value == null || value === '') return fallback;
  const n = Number(value);
  return Number.isSafeInteger(n) ? Math.max(min, n) : fallback;
}

function error(status, message, headers = {}) {
  return { status, body: JSON.stringify({ ok: false, error: message }), headers };
}

function send(res, result) {
  res.writeHead(result.status, { 'Content-Type': 'application/json; charset=utf-8', ...result.headers });
  res.end(result.body);
}

function applyReviewQuery(url, query, key) {
  for (const [name, value] of query) {
    if (url.searchParams.has(name) || value.length > 200 || /[\x00-\x1f\x7f]/.test(value) ||
        (key && value.includes(key))) return false;
    if (name === 'order_by') {
      if (value !== '' && !/^-?[a-zA-Z][a-zA-Z0-9_]{0,63}$/.test(value)) return false;
    } else if (name === 'page' || name === 'page_size') {
      const max = name === 'page_size' ? 100 : Number.MAX_SAFE_INTEGER;
      if (!/^[0-9]+$/.test(value) || Number(value) < 1 || Number(value) > max) return false;
    } else {
      return false;
    }
    url.searchParams.set(name, value);
  }
  if (!url.searchParams.has('page_size')) url.searchParams.set('page_size', '20');
  url.searchParams.sort();
  return true;
}

// A slot owns the response body as well as the request. Failures release the slot.
function upstreamQueue(interval) {
  let tail = Promise.resolve();
  let readyAt = 0;
  return function enqueue(work) {
    const result = tail.then(async () => {
      while (performance.now() < readyAt) await delay(Math.ceil(readyAt - performance.now()));
      try {
        return await work();
      } finally {
        readyAt = performance.now() + interval;
      }
    });
    tail = result.catch(() => {});
    return result;
  };
}

async function fetchPage(url, key, fetchImpl, enqueue) {
  const options = { method: 'GET', redirect: 'manual', headers: {
    Accept: 'application/json', Authorization: 'Bearer ' + key,
  } };
  async function hop(target, allowRedirect) {
    const res = await fetchImpl(target, { ...options, signal: AbortSignal.timeout(30_000) });
    if (res.status !== 200) {
      await res.body?.cancel();
      const location = res.headers.get('Location');
      if (allowRedirect && location && [307, 308].includes(res.status)) {
        const canonical = new URL(target);
        canonical.pathname = canonical.pathname.slice(0, -1);
        if (new URL(location, target).href === canonical.href) return { redirect: canonical };
      }
      const status = res.status >= 400 && res.status <= 599 ? res.status : 502;
      const retry = res.headers.get('Retry-After');
      const headers = status === 429 && /^[0-9]{1,10}$/.test(retry ?? '') ? { 'Retry-After': retry } : {};
      return error(status, '上游服务暂时无法提供数据', headers);
    }
    if (res.headers.get('content-type')?.split(';')[0].trim().toLowerCase() !== 'application/json') {
      await res.body?.cancel();
      return error(503, '上游暂时触发安全校验，请稍后重试');
    }
    const body = await res.text();
    const parsed = JSON.parse(body);
    // Also catch a key echoed in a JSON-escaped string.
    if (body.includes(key) || JSON.stringify(parsed).includes(key)) return error(503, '上游响应无效');
    return { status: 200, body };
  }
  try {
    const first = await enqueue(() => hop(url, url.pathname.endsWith('/review/')));
    return first.redirect ? await enqueue(() => hop(first.redirect, false)) : first;
  } catch (cause) {
    return cause instanceof SyntaxError ? error(503, '上游响应不是有效 JSON，请稍后重试') : error(502, '无法连接上游服务');
  }
}

function pageCache(dir, ttl, now, load) {
  const memory = new Map();
  const pending = new Map();
  function remember(key, entry) {
    if (!memory.has(key) && memory.size >= 256) memory.delete(memory.keys().next().value);
    memory.set(key, entry);
  }
  function hit(entry) {
    return { status: 200, body: entry.body, headers: { 'X-Cache': 'HIT' } };
  }
  async function readOrLoad(url) {
    const key = url.href;
    const name = createHash('sha256').update(key).digest('hex') + '.json';
    const file = join(dir, name);
    try {
      const entry = JSON.parse(await readFile(file, 'utf8'));
      if (Number.isSafeInteger(entry.storedAt) && entry.storedAt + ttl > now() && typeof entry.body === 'string') {
        JSON.parse(entry.body);
        remember(key, entry);
        return hit(entry);
      }
    } catch {
      // A missing or damaged cache file is a miss.
    }

    const result = await load(url);
    if (result.status === 200) {
      const entry = { storedAt: now(), body: result.body };
      const temp = file + '.' + randomUUID() + '.tmp';
      try {
        await mkdir(dir, { recursive: true, mode: 0o700 });
        await writeFile(temp, JSON.stringify(entry), { mode: 0o600, flag: 'wx' });
        await rename(temp, file);
      } catch {
        // Keep serving from memory if persistent storage is temporarily unavailable.
        await rm(temp, { force: true }).catch(() => {});
      }
      remember(key, entry);
    }
    return { ...result, headers: { ...result.headers, 'X-Cache': 'MISS' } };
  }
  return function get(url) {
    const key = url.href;
    const entry = memory.get(key);
    if (entry && entry.storedAt + ttl > now()) return hit(entry);
    memory.delete(key);
    if (!pending.has(key)) pending.set(key, readOrLoad(url).finally(() => pending.delete(key)));
    return pending.get(key);
  };
}

function trend(id, result) {
  const page = JSON.parse(result.body);
  const rows = Array.isArray(page) ? page : page?.items ?? page?.results;
  if (!Array.isArray(rows)) return error(502, '上游点评列表格式无效', result.headers);
  const groups = new Map();
  for (const row of rows) {
    const semester = row?.semester;
    const rating = typeof row?.rating === 'string' ? Number(row.rating) : row?.rating;
    if (typeof semester !== 'string' || !semester.trim() || !Number.isFinite(rating) || rating <= 0) continue;
    const group = groups.get(semester) ?? { sum: 0, count: 0 };
    group.sum += rating;
    group.count++;
    groups.set(semester, group);
  }
  const trends = Array.from(groups).sort(([a], [b]) => a.localeCompare(b)).map(([semester, g]) => ({
    semester, avg: Number((g.sum / g.count).toFixed(2)), count: g.count,
  }));
  const courseId = Number.isSafeInteger(Number(id)) ? Number(id) : id;
  return { ...result, body: JSON.stringify({ courseId, trends }) };
}

export function createProxyServer({ env = process.env, fetchImpl = fetch, now = Date.now } = {}) {
  const key = env.JCOURSE_KEY;
  const allowed = env.ALLOWED_ORIGINS?.trim();
  const origins = new Set(allowed?.split(',').map(s => s.trim()));
  const enqueue = upstreamQueue(integer(env.UPSTREAM_MIN_INTERVAL_MS, 250, 250));
  const getPage = pageCache(env.CACHE_DIR || '/var/lib/yuanke-api/cache', integer(env.CACHE_TTL_MS, DAY), now,
    url => fetchPage(url, key, fetchImpl, enqueue));
  const limit = integer(env.RATE_LIMIT_PER_MIN, 60);
  const clients = new Map();
  function retryAfter(req) {
    const forwarded = env.TRUST_PROXY === '1' && req.headers['x-forwarded-for']?.split(',')[0].trim();
    const ip = forwarded && isIP(forwarded) ? forwarded : req.socket.remoteAddress;
    const time = now();
    let window = clients.get(ip);
    if (!window || window.end <= time) {
      window = { count: 0, end: time + MINUTE };
      clients.set(ip, window);
    }
    if (window.count >= limit) return Math.ceil((window.end - time) / 1000);
    window.count++;
    return 0;
  }

  async function handle(req, res) {
    const origin = req.headers.origin;
    const cors = !allowed || allowed === '*' ? '*' : origins.has(origin) ? origin : null;
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Vary', 'Origin');
    res.setHeader('Access-Control-Allow-Methods', methods);
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
    res.setHeader('Access-Control-Expose-Headers', 'X-Cache, Retry-After');
    if (cors) res.setHeader('Access-Control-Allow-Origin', cors);
    if (origin !== undefined && !cors) return send(res, error(403, '此来源不在允许列表中'));
    if (req.method !== 'GET' && req.method !== 'OPTIONS') {
      return send(res, error(405, '只支持 GET 和 OPTIONS', { Allow: methods }));
    }
    const retry = retryAfter(req);
    if (retry) return send(res, error(429, '请求过于频繁，请稍后重试', { 'Retry-After': String(retry) }));
    if (req.method === 'OPTIONS') {
      const method = req.headers['access-control-request-method'];
      if (method && method !== 'GET' && method !== 'OPTIONS') return send(res, error(405, '只支持 GET 和 OPTIONS'));
      res.writeHead(204, { 'Access-Control-Max-Age': '600' });
      return res.end();
    }
    const url = new URL(req.url, 'http://localhost');
    if (url.pathname === '/api/health') {
      return send(res, { status: 200, body: JSON.stringify({
        ok: true, hasKey: Boolean(key), mode: 'review-proxy', uptimeSec: Math.floor(process.uptime()),
      }) });
    }
    const route = /^\/api\/jcourse\/course\/([^/]+)(?:\/(reviews|trend))?$/.exec(url.pathname);
    if (!route) return send(res, error(404, '接口不存在'));
    const [, id, resource] = route;
    if (!/^[0-9]+$/.test(id)) return send(res, error(400, '课程、教师或学期 ID 格式无效'));

    const upstream = new URL('/api/course/' + id + (resource ? '/review/' : ''), ORIGIN);
    if (resource === 'reviews') {
      if (!applyReviewQuery(upstream, url.searchParams, key)) return send(res, error(400, '查询参数无效'));
    } else {
      if (url.searchParams.toString()) return send(res, error(400, '查询参数无效'));
      if (resource === 'trend') upstream.search = 'page=1&page_size=100';
    }
    if (!key) return send(res, error(503, '尚未配置 JCOURSE_KEY'));
    const result = await getPage(upstream);
    send(res, resource === 'trend' && result.status === 200 ? trend(id, result) : result);
  }
  function respond(req, res) {
    handle(req, res).catch(() => send(res, error(500, '代理服务暂时无法提供数据')));
  }
  const server = createServer(respond);
  // Node dispatches CONNECT separately from normal HTTP requests.
  server.on('connect', (req, socket) => {
    const res = new ServerResponse(req);
    res.assignSocket(socket);
    res.setHeader('Connection', 'close');
    res.once('finish', () => socket.end());
    respond(req, res);
  });
  const cleanup = setInterval(() => {
    const time = now();
    for (const [ip, window] of clients) if (window.end <= time) clients.delete(ip);
  }, MINUTE);
  cleanup.unref();
  server.once('close', () => clearInterval(cleanup));
  return server;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  createProxyServer().listen(integer(process.env.PORT, 8788), process.env.HOST || '127.0.0.1');
}
