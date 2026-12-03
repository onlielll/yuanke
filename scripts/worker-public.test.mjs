import assert from "node:assert/strict";
import test from "node:test";
import worker from "../worker/src/index.ts";

test("教师快照缺项时按密钥回源，返回和缓存均只含公开字段", async t => {
  const key = "fixture-key-only";
  const writes = [];
  t.mock.method(globalThis, "fetch", async url => {
    assert.match(url.pathname, /^\/api\/teacher/);
    const teacher = { id: 8, name: "教师", notification_level: 2 };
    if (url.pathname.endsWith("/course")) return Response.json({ items: [{ id: 7, main_teacher: teacher }] });
    return Response.json(url.search ? { items: [teacher] } : teacher);
  });
  globalThis.caches = { default: { match: async () => undefined,
    put: async (_key, response) => { writes.push(await response.json()); } } };
  const pending = [];
  const ctx = { waitUntil: p => pending.push(p) };
  const kv = { get: async () => [{ id: 7, code: "CS", name: "课程", notification_level: 3 }] };
  const request = (path, secret) => worker.fetch(new Request("https://worker.test/api/jcourse/" + path),
    { YUANKE_SNAPSHOT: kv, JCOURSE_KEY: secret }, ctx);
  assert.equal((await request("teacher/8")).status, 404);
  for (const [route, expected] of [
    ["teacher/8", { id: 8, name: "教师" }],
    ["teacher/8/courses", { items: [{ id: 7, main_teacher: { id: 8, name: "教师" } }] }],
    ["teachers?q=教师", { items: [{ id: 8, name: "教师" }] }],
  ]) assert.deepEqual(await (await request(route, key)).json(), expected);
  assert.deepEqual(await (await request("course/7")).json(), { id: 7, code: "CS", name: "课程" });
  await Promise.all(pending);
  assert.equal(writes.length, 3);
  assert.doesNotMatch(JSON.stringify(writes), /notification_level/);
  t.mock.method(globalThis, "fetch", async () => new Response('{"private":"\\u0066ixture-key-only"}',
    { headers: { "content-type": "application/json" } }));
  assert.equal((await request("teacher/8", key)).status, 503);
  assert.equal(writes.length, 3);
});
