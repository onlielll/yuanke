// SPDX-License-Identifier: MIT
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { createServer, ServerResponse } from 'node:http';
import { isIP } from 'node:net';
import { join } from 'node:path';
import { publicFields, echoesKey } from './public-fields.mjs';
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
function upstreamQueue(interval, maxWaiting) {
  const queue = new Set();
  let active = false;
  let readyAt = 0;
  let timer;
  function pump() {
    if (active || !queue.size || timer) return;
    const wait = readyAt - performance.now();
    if (wait > 0) {
      timer = setTimeout(() => { timer = undefined; pump(); }, Math.ceil(wait));
      return;
    }
    const [next] = queue;
    queue.delete(next);
    active = true;
    next().finally(() => {
      active = false;
      readyAt = performance.now() + interval;
      pump();
    });
  }
  return (work, signal) => {
    signal.throwIfAborted();
    if (queue.size >= maxWaiting && (active || performance.now() < readyAt || queue.size)) {
      return Promise.resolve(error(503, '当前等候人数较多，请稍后再试', { 'Retry-After': String(Math.ceil(interval / 1000)) }));
    }
    return new Promise((resolve, reject) => {
      async function run() {
        signal.removeEventListener('abort', abort);
        try { resolve(await work()); } catch (cause) { reject(cause); }
      }
      function abort() { queue.delete(run); reject(signal.reason); }
      signal.addEventListener('abort', abort, { once: true });
      queue.add(run);
      pump();
    });
  };
}

async function fetchPage(url, key, fetchImpl, enqueue, signal) {
  const options = { method: 'GET', redirect: 'manual', headers: {
    Accept: 'application/json', Authorization: 'Bearer ' + key,
  } };
  async function hop(target, allowRedirect) {
    const res = await fetchImpl(target, { ...options, signal });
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
    if (echoesKey(body, parsed, key)) return error(503, '上游响应无效');
    const resource = url.pathname.endsWith('/review/') ? 'reviews' : 'course';
    const projected = publicFields(resource, parsed);
    return projected === undefined ? error(502, '上游数据格式无效') : { status: 200, body: JSON.stringify(projected) };
  }
  try {
    const first = await enqueue(() => hop(url, url.pathname.endsWith('/review/')), signal);
    return first.redirect ? await enqueue(() => hop(first.redirect, false), signal) : first;
  } catch (cause) {
    return cause instanceof SyntaxError ? error(503, '上游响应不是有效 JSON，请稍后重试') : error(502, '无法连接上游服务');
  }
}

// Serialize disk changes so simultaneous completions cannot exceed either limit.
function diskCache(dir, ttl, now, maxEntries, maxBytes) {
  const files = new Map();
  let bytes = 0;
  async function remove(name) {
    await rm(join(dir, name), { force: true });
    bytes -= files.get(name).size;
    files.delete(name);
  }
  async function prune() {
    for (const [name, file] of files) {
      if (file.storedAt + ttl > now() && files.size <= maxEntries && bytes <= maxBytes) break;
      await remove(name);
    }
  }
  async function initialize() {
    const rows = [];
    for (const name of await readdir(dir).catch(() => [])) {
      if (/^[a-f0-9]{64}\.json$/.test(name) || /^(public-)?[a-f0-9]{64}\.json\.[a-f0-9-]{36}\.tmp$/.test(name)) {
        await rm(join(dir, name), { force: true }); // Legacy unprojected data or interrupted write.
      } else if (/^public-[a-f0-9]{64}\.json$/.test(name)) {
        const info = await stat(join(dir, name));
        rows.push({ name, size: info.size, storedAt: info.mtimeMs });
      }
    }
    for (const row of rows.sort((a, b) => a.storedAt - b.storedAt)) {
      files.set(row.name, row);
      bytes += row.size;
    }
    await prune();
  }
  let tail = initialize().catch(() => {});
  function schedule(task) {
    tail = tail.then(task).catch(() => {}); // A disk failure still permits memory caching.
    return tail;
  }
  return {
    clean: () => schedule(prune),
    async read(name) {
      await tail;
      if (files.has(name)) return JSON.parse(await readFile(join(dir, name), 'utf8'));
    },
    write(name, entry) {
      return schedule(async () => {
        const body = JSON.stringify(entry);
        const size = Buffer.byteLength(body);
        if (size > maxBytes || !maxEntries) return;
        const file = join(dir, name);
        const temp = file + '.' + randomUUID() + '.tmp';
        await mkdir(dir, { recursive: true, mode: 0o700 });
        try {
          await writeFile(temp, body, { mode: 0o600, flag: 'wx' });
          await rename(temp, file);
        } finally {
          await rm(temp, { force: true });
        }
        bytes += size - (files.get(name)?.size ?? 0);
        files.delete(name);
        files.set(name, { size, storedAt: entry.storedAt });
        await prune();
      });
    },
  };
}

function pageCache(disk, ttl, now, maxWaiting, timeout, load) {
  const memory = new Map();
  const pending = new Map();
  function remember(key, entry) {
    if (!memory.has(key) && memory.size >= 256) memory.delete(memory.keys().next().value);
    memory.set(key, entry);
  }
  function hit(entry) {
    return { status: 200, body: entry.body, headers: { 'X-Cache': 'HIT' } };
  }
  async function readOrLoad(url, signal) {
    const key = url.href;
    const name = 'public-' + createHash('sha256').update(key).digest('hex') + '.json';
    try {
      const entry = await disk.read(name);
      if (Number.isSafeInteger(entry?.storedAt) && entry.storedAt + ttl > now() && typeof entry.body === 'string') {
        JSON.parse(entry.body);
        remember(key, entry);
        return hit(entry);
      }
    } catch {
      // A missing or damaged cache file is a miss.
    }

    signal.throwIfAborted();
    const result = await load(url, signal);
    signal.throwIfAborted();
    if (result.status === 200) {
      const entry = { storedAt: now(), body: result.body };
      await disk.write(name, entry);
      remember(key, entry);
    }
    return { ...result, headers: { ...result.headers, 'X-Cache': 'MISS' } };
  }
  return function get(url, signal) {
    signal.throwIfAborted();
    const key = url.href;
    const entry = memory.get(key);
    if (entry && entry.storedAt + ttl > now()) return hit(entry);
    memory.delete(key);
    let shared = pending.get(key);
    if (!shared) {
      if (pending.size >= maxWaiting + 1) return error(503, '当前等候人数较多，请稍后再试', { 'Retry-After': '1' });
      const controller = new AbortController();
      shared = { controller, clients: new Set() };
      pending.set(key, shared);
      const deadline = setTimeout(() => {
        controller.abort();
        finish(error(504, '等候时间过长，请稍后再试'));
      }, timeout);
      const finish = result => {
        clearTimeout(deadline);
        if (pending.get(key) === shared) pending.delete(key);
        for (const deliver of shared.clients) deliver(result);
      };
      readOrLoad(url, controller.signal).then(finish, () => finish(error(502, '暂时无法加载，请稍后再试')));
    }
    return new Promise(resolve => {
      function deliver(result) {
        signal.removeEventListener('abort', abort);
        shared.clients.delete(deliver);
        resolve(result);
      }
      function abort() {
        deliver(error(504, '等候时间过长，请稍后再试'));
        if (!shared.clients.size) {
          pending.delete(key);
          shared.controller.abort();
        }
      }
      shared.clients.add(deliver);
      signal.addEventListener('abort', abort, { once: true });
    });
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
  const maxWaiting = integer(env.MAX_QUEUE_SIZE, 64, 0);
  const enqueue = upstreamQueue(integer(env.UPSTREAM_MIN_INTERVAL_MS, 250, 250), maxWaiting);
  const timeout = integer(env.REQUEST_TIMEOUT_MS, 30_000);
  const ttl = integer(env.CACHE_TTL_MS, DAY);
  const disk = diskCache(env.CACHE_DIR || '/var/lib/yuanke-api/cache', ttl, now,
    integer(env.CACHE_MAX_ENTRIES, 4096, 0), integer(env.CACHE_MAX_BYTES, 256 * 1024 * 1024, 0));
  const getPage = pageCache(disk, ttl, now, maxWaiting, timeout, (url, signal) => fetchPage(url, key, fetchImpl, enqueue, signal));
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
    const controller = new AbortController();
    const abort = () => controller.abort();
    res.once('close', abort);
    try {
      const result = await getPage(upstream, controller.signal);
      if (!res.destroyed) send(res, resource === 'trend' && result.status === 200 ? trend(id, result) : result);
    } finally {
      res.off('close', abort);
    }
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
    disk.clean();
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
