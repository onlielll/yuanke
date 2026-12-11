// SPDX-License-Identifier: MIT
import assert from 'node:assert/strict';
import http from 'node:http';
import { EventEmitter } from 'node:events';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Duplex, PassThrough, Readable } from 'node:stream';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { createProxyServer } from './review-proxy.mjs';

const course = '/api/jcourse/course/7';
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
  const calls = [];
  let time = Date.now();
  const mock = await endpoint(t, http.createServer((req, res) => {
    calls.push({ url: req.url, headers: req.headers, start: performance.now() });
    handler(req, res, calls.length);
  }));
  const options = {
    env,
    now: () => time,
    fetchImpl(url, init) {
      assert.equal(url.origin, 'https://course.sjtu.plus');
      assert.equal(init.redirect, 'manual');
      assert.equal(init.cache, 'no-store');
      return mock(url.pathname + url.search, init);
    },
  };
  const request = await endpoint(t, createProxyServer(options));
  const get = (path, init) => request(path, { ...init, headers: { 'X-Jcourse-Key': key, ...init?.headers } });
  return { get, request, calls, advance(ms) { time += ms; } };
}

async function expectError(res, status, message) {
  assert.equal(res.status, status);
  const body = await res.json();
  assert.equal(body.ok, false);
  if (message) assert.equal(body.error, message);
  assert.ok(!JSON.stringify(body).includes(key));
}

test('health and OPTIONS are public and every protected route requires the request key', async t => {
  const { request, calls } = await fixture(t);
  const health = await (await request('/api/health')).json();
  assert.equal(health.ok, true);
  assert.ok(Number.isInteger(health.uptimeSec));
  assert.equal(health.hasKey, undefined);
  for (const path of ['courses', 'course/7', 'course/7/reviews', 'course/7/trend', 'teachers', 'teacher/3', 'teacher/3/courses', 'me']) {
    const res = await request('/api/jcourse/' + path, { headers: { Authorization: 'Bearer other', Cookie: 'key=other' } });
    await expectError(res, 401, '请先在偏好设置中填写你的选课社区 API Key');
    assert.equal(res.headers.get('cache-control'), 'no-store');
  }
  assert.equal((await request('/api/jcourse/me', { method: 'OPTIONS' })).status, 204);
  assert.equal(calls.length, 0);
});

test('old server credentials and cache configuration are unused after an upgrade', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'yuanke-legacy-cache-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const f = await fixture(t, undefined, { JCOURSE_KEY: 'legacy-key', CACHE_DIR: dir });
  await expectError(await f.request(course), 401);
  assert.deepEqual(await (await f.get(course)).json(), { id: 7 });
  assert.equal(f.calls.length, 1);
  assert.equal(f.calls[0].headers.authorization, 'Bearer ' + key);
  assert.deepEqual(await readdir(dir), []);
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

test('concurrent requests and repeat visits each use only their own credentials', async t => {
  const f = await fixture(t, (req, res, count) => json(res, {
    id: 7, count, name: req.headers.authorization === 'Bearer second-account' ? 'second' : 'first',
  }));
  const requests = [key, 'second-account', key].map(userKey => f.get(course, { headers: {
    'X-Jcourse-Key': userKey, Authorization: 'Bearer ignored', Cookie: 'private=1',
  } }));
  const responses = await Promise.all(requests);
  const bodies = [];
  for (const response of responses) {
    assert.equal(response.headers.get('cache-control'), 'no-store');
    assert.equal(response.headers.get('x-cache'), null);
    bodies.push(await response.json());
  }
  assert.deepEqual(bodies.map(b => b.name), ['first', 'second', 'first']);
  assert.equal(new Set(bodies.map(b => b.count)).size, 3);
  for (const call of f.calls) {
    assert.equal(call.url, '/api/course/7');
    assert.equal(call.headers.cookie, undefined);
    assert.equal(call.headers['x-jcourse-key'], undefined);
    assert.equal(call.headers.accept, 'application/json');
  }
});

test('course, teacher and identity endpoints map to fixed upstream routes', async t => {
  const f = await fixture(t, (req, res) => json(res, req.url === '/api/auth/me'
    ? { id: 3, username: 'reader', role: 'student', email: 'private' } : { id: 3, items: [{ id: 3 }] }));
  for (const [path, expected] of [
    ['courses?q=hello&categories=a&categories=b', '/api/course/?categories=a&categories=b&page_size=20&q=hello'],
    ['teachers?q=name', '/api/teacher/?page_size=20&q=name'],
    ['teacher/3', '/api/teacher/3'],
    ['teacher/3/courses?page=3', '/api/teacher/3/course?page=3&page_size=20'],
    ['course/7/reviews?order_by=-rating&page=3', '/api/course/7/review/?order_by=-rating&page=3&page_size=20'],
    ['me', '/api/auth/me'],
  ]) {
    const res = await f.get('/api/jcourse/' + path);
    assert.equal(res.status, 200);
    const body = await res.json();
    if (path === 'me') assert.deepEqual(body, { id: 3, username: 'reader', role: 'student', email: 'private' });
    assert.equal(f.calls.at(-1).url, expected);
    assert.equal(f.calls.at(-1).headers.authorization, 'Bearer ' + key);
  }
});

test('trend preserves native upstream data and large course IDs', async t => {
  const items = [{ semester: '2025-2', avg: 3.5, count: 402 }];
  const f = await fixture(t, (_req, res) => json(res, { items }));
  const response = await f.get('/api/jcourse/course/9007199254740993/trend');
  assert.deepEqual(await response.json(), { items });
  assert.deepEqual(f.calls.map(c => c.url), ['/api/course/9007199254740993/review/trend']);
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

test('challenge HTML, malformed JSON, and credential echoes are rejected', async t => {
  for (const [type, body, message] of [
    ['text/html', '<html>ESA</html>', '上游暂时触发安全校验，请稍后重试'],
    ['application/json', '<html>', '上游响应不是有效 JSON，请稍后重试'],
    ['application/json', JSON.stringify({ debug: 'Bearer ' + key }), undefined],
    ['application/json', JSON.stringify({ username: key }).replace('test-only', '\\u0074est-only'), undefined],
  ]) {
    const f = await fixture(t, (_req, res, n) => {
      if (n > 1) return json(res, { ok: true });
      res.writeHead(200, { 'Content-Type': type });
      res.end(body);
    });
    const bad = await f.get(course);
    await expectError(bad, 503, message);
    assert.equal((await f.get(course)).status, 200);
    assert.equal(f.calls.length, 2);
  }
});

test('401, 403 and 429 propagate immediately with only numeric Retry-After on 429', async t => {
  for (const [status, retry, expected] of [[401, '12', null], [403, '12', null], [429, '12', '12'], [429, 'tomorrow', null]]) {
    const f = await fixture(t, (_req, res) => {
      res.writeHead(status, { 'Retry-After': retry });
      res.end(key);
    });
    const res = await f.get(course + '/trend');
    assert.equal(res.headers.get('retry-after'), expected);
    await expectError(res, status);
    assert.equal(f.calls.length, 1);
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
  const opts = await f.request(course, { method: 'OPTIONS', headers: { Origin: origin, 'Access-Control-Request-Method': 'GET' } });
  assert.equal(opts.status, 204);
  assert.equal(await opts.text(), '');
  assert.equal(opts.headers.get('access-control-max-age'), '600');
  assert.equal(opts.headers.get('access-control-allow-methods'), 'GET, OPTIONS');
  assert.equal(opts.headers.get('access-control-allow-headers'), 'Content-Type, X-Jcourse-Key');
  const res = await f.get('/missing', { headers: { Origin: origin } });
  assert.equal(res.status, 404);
  for (const response of [opts, res]) {
    assert.equal(response.headers.get('access-control-allow-origin'), origin);
    assert.equal(response.headers.get('cache-control'), 'no-store');
    assert.equal(response.headers.get('vary'), 'Origin');
    assert.equal(response.headers.get('access-control-expose-headers'), 'Retry-After');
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
  for (const path of [course + '/', course + '/review', '/api/jcourse/other', '/api/catalog/index']) {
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

test('a full queue rejects even duplicate requests with Retry-After', async t => {
  let release, started;
  const running = new Promise(resolve => { started = resolve; });
  const f = await fixture(t, (_req, res) => {
    release = () => json(res, { id: 7 });
    started();
  }, { MAX_QUEUE_SIZE: '0' });
  const active = f.get(course);
  await running;
  try {
    const busy = await f.get(course);
    await expectError(busy, 503);
    assert.ok(Number(busy.headers.get('retry-after')) > 0);
  } finally { release(); }
  assert.deepEqual(await (await active).json(), { id: 7 });
  assert.equal(f.calls.length, 1);
});

test('deadline includes time spent in the queue', async t => {
  const f = await fixture(t, (_req, res) => setTimeout(() => json(res, {}), 120), { REQUEST_TIMEOUT_MS: '60' });
  const responses = await Promise.all([f.get(course), f.get(course + '1')]);
  for (const response of responses) await expectError(response, 504);
  await delay(300);
  assert.equal(f.calls.length, 1);
});

test('upstream JSON shape is preserved, including nested fields', async t => {
  const payload = { id: 7, main_teacher: { name: '教师' }, reviews: [{ vote: { my_vote: 1 } }] };
  const f = await fixture(t, (_req, res) => json(res, payload));
  assert.deepEqual(await (await f.get(course)).json(), payload);
});

test('disconnecting a queued client immediately frees its slot', async t => {
  let start, finish;
  const started = new Promise(resolve => { start = resolve; });
  const calls = [];
  const server = createProxyServer({
    env: { MAX_QUEUE_SIZE: '1' },
    fetchImpl: async url => {
      calls.push(url.pathname);
      if (calls.length === 1) {
        start();
        await new Promise(resolve => { finish = resolve; });
      }
      return Response.json({});
    },
  });
  t.after(() => server.close());
  function visit(path) {
    const res = new EventEmitter();
    res.setHeader = () => {};
    const result = new Promise(resolve => {
      res.writeHead = status => { res.statusCode = status; };
      res.end = () => resolve(res.statusCode);
    });
    server.emit('request', { url: path, method: 'GET', headers: { 'x-jcourse-key': key }, socket: {} }, res);
    return { result, close() { res.destroyed = true; res.emit('close'); } };
  }
  const active = visit(course);
  await started;
  const first = visit(course + '1');
  assert.equal(await visit(course + '2').result, 503);
  first.close();
  const replacement = visit(course + '2');
  finish();
  assert.deepEqual(await Promise.all([active.result, replacement.result]), [200, 200]);
  assert.deepEqual(calls, ['/api/course/7', '/api/course/72']);
});

test('property: rate-limit client table stays bounded under arbitrary distinct IP flood', async t => {
  const f = await fixture(t, (_req, res) => json(res, { ok: true }), {
    TRUST_PROXY: '1',
    MAX_CLIENTS: '64',
    RATE_LIMIT_PER_MIN: '5',
  });
  for (let i = 1; i <= 140; i++) {
    const res = await f.request('/api/health', {
      headers: { 'X-Forwarded-For': `198.51.100.${i % 250 || 1}` },
    });
    assert.equal(res.status, 200);
  }
});
