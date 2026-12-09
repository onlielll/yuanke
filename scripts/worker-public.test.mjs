import assert from "node:assert/strict";
import test from "node:test";
import worker from "../worker/src/index.ts";
import { onRequest } from "../functions/api/[[path]].ts";

const missingKey = "请先在偏好设置中填写你的选课社区 API Key";
const base = "https://worker.test/api/";
const fixtures = [
  ["courses?q=CS&page_size=10", "/api/course/?page_size=10&q=CS"],
  ["course/7", "/api/course/7"],
  ["course/7/reviews", "/api/course/7/review/?page_size=20"],
  ["course/7/trend", "/api/course/7/review/trend"],
  ["teachers", "/api/teacher/?page_size=20"],
  ["teacher/8", "/api/teacher/8"],
  ["teacher/8/courses", "/api/teacher/8/course?page_size=20"],
  ["me", "/api/auth/me"],
];
function request(path, headers = {}, env = {}, method = "GET") {
  return worker.fetch(new Request(base + path, { method, headers }), env, {});
}

test("all community routes require a personal key before any upstream or snapshot lookup", async t => {
  const upstream = t.mock.method(globalThis, "fetch", () => Response.json({}));
  const kv = t.mock.fn(() => ({ private: "old data" }));
  const env = { YUANKE_SNAPSHOT: { get: kv } };
  for (const [route] of fixtures) {
    const response = await request("jcourse/" + route, { Authorization: "Bearer unrelated" }, env);
    assert.equal(response.status, 401, route);
    assert.equal((await response.json()).error, missingKey);
    assert.equal(response.headers.get("Cache-Control"), "no-store");
  }
  assert.equal(upstream.mock.callCount(), 0);
  assert.equal(kv.mock.callCount(), 0);
});

test("community responses are isolated by request and the original JSON reaches the caller", async t => {
  const calls = [];
  t.mock.method(globalThis, "fetch", (url, options) => {
    const auth = options.headers.get("Authorization");
    calls.push({ url, options });
    return new Response(JSON.stringify({ username: auth === "Bearer fixture-first" ? "alice" : "bob", nested: { count: 2 } }), {
      headers: { "Content-Type": "application/json", "Set-Cookie": "upstream=private", "Cache-Control": "public" },
    });
  });
  for (const [path, upstreamPath] of fixtures) {
    for (const [key, username] of [["fixture-first", "alice"], ["fixture-second", "bob"]]) {
      const response = await request("jcourse/" + path, {
        "X-Jcourse-Key": key, Cookie: "session=other", Authorization: "Bearer ignored",
      });
      assert.equal(response.status, 200);
      assert.deepEqual(await response.json(), { username, nested: { count: 2 } });
      assert.equal(response.headers.get("cache-control"), "no-store");
      assert.equal(response.headers.get("set-cookie"), null);
      const { url, options } = calls.at(-1);
      assert.equal(url.href, "https://course.sjtu.plus" + upstreamPath);
      assert.deepEqual(Object.fromEntries(options.headers), { accept: "application/json", authorization: "Bearer " + key });
      assert.equal(options.redirect, "manual");
      assert.equal(options.cache, "no-store");
    }
  }
  assert.equal(calls.length, fixtures.length * 2);
});

test("preflight accepts the key header and disallowed methods and queries never reach upstream", async t => {
  const upstream = t.mock.method(globalThis, "fetch", () => Response.json({}));
  const preflight = await request("jcourse/me", { "Access-Control-Request-Method": "GET" }, {}, "OPTIONS");
  assert.equal(preflight.status, 204);
  assert.match(preflight.headers.get("access-control-allow-headers"), /x-jcourse-key/i);
  for (const [path, method, status] of [
    ["jcourse/me", "POST", 405], ["jcourse/auth/delete", "GET", 404],
    ["jcourse/courses?api_key=x", "GET", 400], ["jcourse/course/7?next=other", "GET", 400],
  ]) assert.equal((await request(path, { "X-Jcourse-Key": "fixture-key" }, {}, method)).status, status);
  assert.equal(upstream.mock.callCount(), 0);
});

test("credential echoes and unexpected redirects cannot pass through", async t => {
  const key = "fixture-personal-key";
  const responses = [
    new Response('{"description":"\\u0066ixture-personal-key"}', { headers: { "content-type": "application/json" } }),
    new Response(null, { status: 307, headers: { location: "https://other.invalid/" } }),
    Response.json({ error: key }, { status: 401 }),
  ];
  const upstream = t.mock.method(globalThis, "fetch", () => responses.shift());
  for (let index = 0; index < 3; index++) {
    const response = await request("jcourse/course/7/reviews", { "X-Jcourse-Key": key });
    assert.ok(response.status >= 400);
    assert.doesNotMatch(await response.text(), /fixture-personal-key/);
    assert.equal(response.headers.get("location"), null);
    assert.equal(response.headers.get("cache-control"), "no-store");
  }
  assert.equal(upstream.mock.callCount(), 3);
});

test("health is static and the public catalog can still use KV without credentials", async t => {
  const kv = t.mock.fn(async () => JSON.stringify([{ year: "2025-2026", semester: "1", private: true }]));
  const env = { YUANKE_SNAPSHOT: { get: kv } };
  const health = await request("health", {}, env);
  assert.deepEqual(await health.json(), { ok: true, mode: "cloudflare-worker-byok", byokOnly: true });
  assert.equal(kv.mock.callCount(), 0);
  const catalog = await request("catalog/index", {}, env);
  assert.deepEqual(await catalog.json(), [{ year: "2025-2026", semester: "1" }]);
  assert.equal(kv.mock.calls[0].arguments[0], "catalog:index");
  assert.equal(catalog.headers.get("x-cache"), "KV-HIT");
});

test("Pages service binding carries the caller's key to the Worker", async t => {
  const binding = t.mock.fn(request => worker.fetch(request, {}, {}));
  t.mock.method(globalThis, "fetch", (_url, options) => Response.json({
    username: options.headers.get("Authorization") === "Bearer fixture-personal" ? "alice" : "other",
  }));
  const response = await onRequest({ request: new Request(base + "jcourse/me", {
    headers: { "X-Jcourse-Key": "fixture-personal" },
  }), env: { API: { fetch: binding } } });
  assert.deepEqual(await response.json(), { username: "alice" });
  assert.equal(response.headers.get("cache-control"), "no-store");
});

test("snapshot publisher writes only the public Course+ term and index", async t => {
  const { spawnSync } = await import("node:child_process");
  const { mkdtemp, readFile, rm } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const dir = await mkdtemp(join(tmpdir(), "yuanke-catalog-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const state = join(dir, "state.json");
  const preload = `
    globalThis.fetch = async (url, options) => {
      if (url === 'https://geek.sjtu.edu.cn/course-plus-data/lessonData_index.json')
        return Response.json([{year:'2025-2026', semester:'2'}]);
      if (url === 'https://geek.sjtu.edu.cn/course-plus-data/lessonData_2025-2026_2.json')
        return Response.json([{kch:'CS'}]);
      const kv = 'https://api.cloudflare.com/client/v4/accounts/test/storage/kv/namespaces/test/values/';
      if (!url.startsWith(kv) || options.method !== 'PUT') throw Error('unexpected request');
      console.log('PUT ' + decodeURIComponent(url.slice(kv.length)));
      return Response.json({success:true});
    };
  `;
  const run = () => spawnSync(process.execPath, ["--import", "data:text/javascript," + encodeURIComponent(preload),
    "scripts/sync-snapshot.mjs", "--force"], { encoding: "utf8", env: {
      CF_ACCOUNT_ID: "test", CF_KV_NAMESPACE_ID: "test", CF_API_TOKEN: "test", STATE_FILE: state,
    } });
  const first = run();
  assert.equal(first.status, 0, first.stderr);
  assert.deepEqual(first.stdout.split("\n").filter(line => line.startsWith("PUT ")),
    ["PUT catalog:term:2025-2026_2", "PUT catalog:index", "PUT meta"]);
  const data = JSON.parse(await readFile(state, "utf8"));
  assert.deepEqual(Object.keys(data.hashes).sort(), ["catalog:index", "catalog:term:2025-2026_2"]);
  const next = run();
  assert.equal(next.status, 0, next.stderr);
  assert.doesNotMatch(next.stdout, /PUT /);
});

test("Course+ fallback caches only public data and never forwards personal credentials", async t => {
  let entry;
  let cacheId;
  const pending = [];
  const cache = {
    async put(req, response) {
      cacheId = req.url;
      entry = response;
      assert.equal(req.headers.get("X-Jcourse-Key"), null);
      assert.equal(response.headers.get("cache-control"), "public, max-age=21600");
    },
    async match(req) {
      if (req.url === cacheId) return entry?.clone();
    },
  };
  const existing = Object.getOwnPropertyDescriptor(globalThis, "caches");
  Object.defineProperty(globalThis, "caches", { configurable: true, value: { default: cache } });
  t.after(() => {
    if (existing) Object.defineProperty(globalThis, "caches", existing);
    else delete globalThis.caches;
  });
  const upstream = t.mock.method(globalThis, "fetch", (url, options) => {
    assert.equal(url.href, "https://geek.sjtu.edu.cn/course-plus-data/lessonData_2025-2026_3.json");
    assert.deepEqual(Object.fromEntries(new Headers(options.headers)), { accept: "application/json" });
    return Response.json([{ kch: "CS", kcmc: "系统", other: "internal" }]);
  });
  const read = () => worker.fetch(new Request(base + "catalog/term/2025-2026-3", {
    headers: { "X-Jcourse-Key": "fixture-personal" },
  }), {}, { waitUntil: p => pending.push(p) });
  const miss = await read();
  assert.deepEqual(await miss.json(), [{ kch: "CS", kcmc: "系统" }]);
  assert.equal(miss.headers.get("x-cache"), "MISS");
  await Promise.all(pending);
  assert.deepEqual(await entry.clone().json(), [{ kch: "CS", kcmc: "系统" }]);
  const hit = await read();
  assert.deepEqual(await hit.json(), [{ kch: "CS", kcmc: "系统" }]);
  assert.equal(hit.headers.get("x-cache"), "HIT");
  assert.equal(upstream.mock.callCount(), 1);
});

test("断开浏览器后中止 Worker 上游读取，Pages 绑定异常仍返回中文和 no-store", async t => {
  const caller = new AbortController();
  let upstreamSignal;
  t.mock.method(globalThis, "fetch", (_url, { signal }) => {
    upstreamSignal = signal;
    return new Promise((_, reject) => signal.addEventListener("abort", () => reject(signal.reason)));
  });
  const pending = worker.fetch(new Request(base + "jcourse/me", {
    signal: caller.signal, headers: { "X-Jcourse-Key": "fixture-private" },
  }), {}, {});
  caller.abort();
  assert.equal(upstreamSignal.aborted, true);
  const response = await pending;
  assert.equal(response.status, 504);
  assert.equal(response.headers.get("cache-control"), "no-store");
  const request = new Request(base + "jcourse/me");
  for (const env of [{}, { API: { fetch() { throw new Error("internal"); } } }]) {
    const offline = await onRequest({ request, env });
    assert.equal(offline.status, 503);
    assert.equal(offline.headers.get("cache-control"), "no-store");
    assert.match((await offline.json()).error, /请稍后再试/);
  }
});
