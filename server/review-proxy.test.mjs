// SPDX-License-Identifier: MIT
import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdtemp, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Duplex, PassThrough, Readable } from 'node:stream';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { createProxyServer } from './review-proxy.mjs';

const course = '/api/jcourse/course/7';
const day = 86_400_000;
const key = 'test-only-bearer-token';
let loopbackPermitted = true;

// Keep both Node HTTP parsers in the test path even in sandboxes that deny listen().
function inProcessSocket(server) {
  const outgoing = new PassThrough();
  const incoming = new PassThrough();
  const peer = Duplex.from({ readable: outgoing, writable: incoming });
  server.emit('connection', peer);
  return Duplex.from({ readable: incoming, writable: outgoing });
}

function inProcessHttp(server, path, options = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({
      path, method: options.method, headers: options.headers,
      createConnection: () => inProcessSocket(server),
    }, res => {
      const empty = options.method === 'HEAD' || [204, 304].includes(res.statusCode);
      if (empty) res.resume();
      resolve(new Response(empty ? null : Readable.toWeb(res), {
        status: res.statusCode, headers: res.headers,
      }));
    });
    req.on('error', reject);
    req.end();
  });
}

async function endpoint(t, server) {
  t.after(() => new Promise(resolve => {
    server.close(resolve);
    server.closeAllConnections?.();
  }));
  if (loopbackPermitted) {
    try {
      await new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(0, '127.0.0.1', resolve);
      });
      const base = 'http://127.0.0.1:' + server.address().port;
      return (path, options) => fetch(base + path, options);
    } catch (err) {
      if (err.code !== 'EPERM' && err.code !== 'EACCES') throw err;
      loopbackPermitted = false;
    }
  }
  return (path, options) => inProcessHttp(server, path, options);
}

function json(res, value) {
  res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(value));
}

async function fixture(t, handler = (_req, res) => json(res, { id: 7 }), env = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'yuanke-test-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const calls = [];
  let time = Date.now();
  const mock = await endpoint(t, http.createServer((req, res) => {
    calls.push({ url: req.url, headers: req.headers, start: performance.now() });
    handler(req, res, calls.length);
  }));
  const options = {
    env: { CACHE_DIR: dir, JCOURSE_KEY: key, ...env },
    now: () => time,
    fetchImpl(url, init) {
      assert.equal(url.origin, 'https://course.sjtu.plus');
      assert.equal(init.redirect, 'manual');
      return mock(url.pathname + url.search, init);
    },
  };
  const start = () => endpoint(t, createProxyServer(options));
  return { get: await start(), start, calls, dir, advance(ms) { time += ms; } };
}

async function expectError(res, status, message) {
  assert.equal(res.status, status);
  const body = await res.json();
  assert.equal(body.ok, false);
  if (message) assert.equal(body.error, message);
  assert.ok(!JSON.stringify(body).includes(key));
}

test('health reports configuration and uptime, missing key prevents upstream access', async t => {
  for (const configured of [false, true]) {
    const { get, calls } = await fixture(t, undefined, { JCOURSE_KEY: configured ? key : '' });
    const body = await (await get('/api/health')).json();
    assert.ok(Number.isInteger(body.uptimeSec) && body.uptimeSec >= 0);
    assert.deepEqual(body, { ok: true, hasKey: configured, mode: 'review-proxy', uptimeSec: body.uptimeSec });
    if (!configured) await expectError(await get(course), 503);
    assert.equal(calls.length, 0);
  }
});

test('CONNECT gets a method rejection and closes the tunnel', async () => {
  const server = createProxyServer({ env: {} });
  try {
    const status = await new Promise((resolve, reject) => {
      const req = http.request({ method: 'CONNECT', path: 'example.invalid:443',
        createConnection: () => inProcessSocket(server) });
      req.on('error', reject);
      req.on('connect', (res, socket) => {
        socket.end();
        resolve(res.statusCode);
      });
      req.end();
    });
    assert.equal(status, 405);
  } finally {
    server.close();
  }
});

test('trend accepts the results envelope used by the web client and preserves large IDs', async t => {
  const f = await fixture(t, (_req, res) => json(res, { results: [{ semester: '2025-2', rating: 4 }] }));
  const id = '9007199254740993';
  const res = await f.get('/api/jcourse/course/' + id + '/trend');
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { courseId: id, trends: [{ semester: '2025-2', count: 1, avg: 4 }] });
});

test('detail uses server credentials and the default 24h cache across restarts', async t => {
  const f = await fixture(t, (_req, res, count) => json(res, { id: 7, count }));
  const first = await f.get(course, { headers: { Authorization: 'Bearer client', Cookie: 'private=1' } });
  assert.equal(first.headers.get('x-cache'), 'MISS');
  assert.deepEqual(await first.json(), { id: 7, count: 1 });
  assert.equal(f.calls[0].url, '/api/course/7');
  assert.equal(f.calls[0].headers.authorization, 'Bearer ' + key);
  assert.equal(f.calls[0].headers.accept, 'application/json');
  assert.equal(f.calls[0].headers.cookie, undefined);
  f.advance(day - 1);
  const restarted = await f.start();
  for (const get of [f.get, restarted]) {
    const hit = await get(course);
    assert.equal(hit.headers.get('x-cache'), 'HIT');
    assert.deepEqual(await hit.json(), { id: 7, count: 1 });
  }
  f.advance(1);
  const stale = await restarted(course);
  assert.equal(stale.headers.get('x-cache'), 'MISS');
  assert.deepEqual(await stale.json(), { id: 7, count: 2 });
  assert.equal(f.calls.length, 2);
});

test('configurable TTL and corrupt disk entry both cause a fresh fetch', async t => {
  const f = await fixture(t, undefined, { CACHE_TTL_MS: '10' });
  await (await f.get(course)).text();
  const [file] = await readdir(f.dir);
  await writeFile(join(f.dir, file), '{');
  const restarted = await f.start();
  assert.equal((await restarted(course)).headers.get('x-cache'), 'MISS');
  f.advance(10);
  assert.equal((await restarted(course)).headers.get('x-cache'), 'MISS');
  assert.equal(f.calls.length, 3);
});

test('review defaults, allowed query order and in-flight coalescing', async t => {
  const f = await fixture(t, (_req, res) => setTimeout(() => json(res, { items: [] }), 30));
  await (await f.get(course + '/reviews')).text();
  assert.equal(f.calls[0].url, '/api/course/7/review/?page_size=20');
  const paths = ['?order_by=-like_count&page=3', '?page_size=20&page=3&order_by=-like_count'];
  const responses = await Promise.all(Array.from({ length: 12 }, (_, i) => f.get(course + '/reviews' + paths[i % 2])));
  for (const res of responses) assert.deepEqual(await res.json(), { items: [] });
  assert.equal(f.calls.length, 2);
  assert.equal(f.calls[1].url, '/api/course/7/review/?order_by=-like_count&page=3&page_size=20');
  assert.equal((await f.get(course + '/reviews' + paths[0])).headers.get('x-cache'), 'HIT');
});

test('trend groups rated reviews by semester and shares the page-one cache', async t => {
  const items = [
    { semester: '2025-2', rating: 5 }, { semester: '2025-1', rating: 3, score: 'A' },
    { semester: '2025-2', rating: 2 }, { semester: '', rating: 2 },
    { semester: '2025-1', rating: 0 }, { semester: '2025-1', rating: null },
  ];
  const f = await fixture(t, (_req, res) => json(res, { items, total: 150 }));
  const trend = await f.get(course + '/trend');
  assert.equal(trend.headers.get('x-cache'), 'MISS');
  assert.deepEqual(await trend.json(), { courseId: 7, trends: [
    { semester: '2025-1', avg: 3, count: 1 }, { semester: '2025-2', avg: 3.5, count: 2 },
  ] });
  for (const suffix of ['/reviews?page_size=100&page=1', '/trend']) {
    assert.equal((await f.get(course + suffix)).headers.get('x-cache'), 'HIT');
  }
  assert.deepEqual(f.calls.map(c => c.url), ['/api/course/7/review/?page=1&page_size=100']);
});

test('serial queue covers response bodies and every redirect hop with a 250ms floor', async t => {
  for (const status of [307, 308]) {
    let active = 0;
    let peak = 0;
    const f = await fixture(t, (req, res) => {
      peak = Math.max(peak, ++active);
      res.on('finish', () => active--);
      if (req.url.includes('/review/')) {
        res.writeHead(status, { Location: req.url.replace('/review/', '/review') });
        return res.end();
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.write('{');
      setTimeout(() => res.end('}'), 300);
    }, { UPSTREAM_MIN_INTERVAL_MS: '0' });
    await Promise.all([course, course + '/reviews', course + '0'].map(async path => {
      assert.deepEqual(await (await f.get(path)).json(), {});
    }));
    assert.equal(f.calls.length, 4);
    assert.equal(peak, 1);
    assert.ok(f.calls.some(c => c.url === '/api/course/7/review?page_size=20'));
    for (let i = 1; i < f.calls.length; i++) {
      assert.ok(f.calls[i].start - f.calls[i - 1].start >= 250, 'requests started too close together');
    }
  }
});

test('only exact same-origin canonical redirect is followed, once', async t => {
  for (const location of ['https://other.invalid/review', '/api/course/8/review?page_size=20',
    '/api/course/7/review', '/api/course/7/review?page_size=20']) {
    const f = await fixture(t, (_req, res) => { res.writeHead(307, { Location: location }); res.end(); });
    await expectError(await f.get(course + '/reviews'), 502);
    assert.equal(f.calls.length, location === '/api/course/7/review?page_size=20' ? 2 : 1);
  }
});

test('challenge HTML, malformed JSON, and credential echoes never enter the cache', async t => {
  for (const [type, body, message] of [
    ['text/html', '<html>ESA</html>', '上游暂时触发安全校验，请稍后重试'],
    ['application/json', '<html>', '上游响应不是有效 JSON，请稍后重试'],
    ['application/json', JSON.stringify({ debug: 'Bearer ' + key }), undefined],
  ]) {
    const f = await fixture(t, (_req, res, n) => {
      if (n > 1) return json(res, { ok: true });
      res.writeHead(200, { 'Content-Type': type });
      res.end(body);
    });
    const bad = await f.get(course);
    assert.equal(bad.headers.get('x-cache'), 'MISS');
    await expectError(bad, 503, message);
    assert.deepEqual(await readdir(f.dir), []);
    assert.equal((await f.get(course)).headers.get('x-cache'), 'MISS');
    assert.equal(f.calls.length, 2);
  }
});

test('403 and 429 propagate immediately with only numeric Retry-After on 429', async t => {
  for (const [status, retry, expected] of [[403, '12', null], [429, '12', '12'], [429, 'tomorrow', null]]) {
    const f = await fixture(t, (_req, res) => {
      res.writeHead(status, { 'Retry-After': retry });
      res.end(key);
    });
    const res = await f.get(course + '/trend');
    assert.equal(res.headers.get('retry-after'), expected);
    await expectError(res, status);
    assert.equal(f.calls.length, 1);
    assert.deepEqual(await readdir(f.dir), []);
  }
});

test('CORS covers success, errors, preflight, and requests without Origin', async t => {
  const origin = 'https://a.invalid';
  const f = await fixture(t, undefined, { ALLOWED_ORIGINS: 'https://b.invalid, ' + origin });
  for (const method of ['GET', 'OPTIONS']) {
    const bad = await f.get(course, { method, headers: { Origin: origin + '.evil.invalid' } });
    assert.equal(bad.headers.get('access-control-allow-origin'), null);
    await expectError(bad, 403);
  }
  const opts = await f.get(course, { method: 'OPTIONS', headers: { Origin: origin, 'Access-Control-Request-Method': 'GET' } });
  assert.equal(opts.status, 204);
  assert.equal(await opts.text(), '');
  assert.equal(opts.headers.get('access-control-max-age'), '600');
  assert.equal(opts.headers.get('access-control-allow-methods'), 'GET, OPTIONS');
  assert.equal(opts.headers.get('access-control-allow-headers'), 'Content-Type');
  const res = await f.get('/missing', { headers: { Origin: origin } });
  assert.equal(res.status, 404);
  for (const response of [opts, res]) {
    assert.equal(response.headers.get('access-control-allow-origin'), origin);
    assert.equal(response.headers.get('cache-control'), 'no-store');
    assert.equal(response.headers.get('vary'), 'Origin');
    assert.equal(response.headers.get('access-control-expose-headers'), 'X-Cache, Retry-After');
  }
  const health = await f.get('/api/health');
  assert.equal(health.status, 200);
  assert.equal(health.headers.get('access-control-allow-origin'), null);
  assert.equal(f.calls.length, 0);
});

test('per-IP limits reset after a minute, trusting forwarded IP only when enabled', async t => {
  for (const trust of ['0', '1']) {
    const f = await fixture(t, undefined, { RATE_LIMIT_PER_MIN: '1', TRUST_PROXY: trust });
    const visit = ip => f.get('/api/health', { headers: { 'X-Forwarded-For': ip } });
    assert.equal((await visit('192.0.2.1')).status, 200);
    const limited = await visit('192.0.2.1');
    assert.equal(limited.headers.get('retry-after'), '60');
    await expectError(limited, 429);
    assert.equal((await visit('192.0.2.2')).status, trust === '1' ? 200 : 429);
    f.advance(60_000);
    assert.equal((await visit('192.0.2.1')).status, 200);
  }
});

test('invalid paths, methods and query parameters never reach upstream', async t => {
  const f = await fixture(t);
  for (const suffix of ['?page=0', '?page=-1', '?page=1.5', '?page=9007199254740992',
    '?page_size=101', '?page_size=0', '?page=1&page=2', '?order_by=1bad', '?order_by=%00',
    '?order_by=' + 'a'.repeat(65), '?order_by=' + key, '?unknown=x']) {
    await expectError(await f.get(course + '/reviews' + suffix), 400);
  }
  for (const path of [course + '?page=1', course + '/trend?page=1', course + 'x', course + 'x/reviews', course + 'x/trend']) {
    await expectError(await f.get(path), 400);
  }
  for (const path of [course + '/', course + '/review', '/api/jcourse/courses', '/api/catalog/index']) {
    await expectError(await f.get(path), 404);
  }
  for (const method of ['POST', 'DELETE', 'HEAD']) {
    const bad = await f.get(course, { method });
    assert.equal(bad.status, 405);
    assert.equal(bad.headers.get('allow'), 'GET, OPTIONS');
  }
  await expectError(await f.get(course, { method: 'OPTIONS', headers: { 'Access-Control-Request-Method': 'PUT' } }), 405);
  assert.equal((await f.get('/api/health')).headers.get('access-control-allow-origin'), '*');
  assert.equal(f.calls.length, 0);
});
