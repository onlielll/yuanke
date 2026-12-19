import assert from "node:assert/strict";
import test from "node:test";
import { setImmediate as flush } from "node:timers/promises";
import { configureJcourseKey, db } from "./web-test-env.mjs";

const { webApi: api } = await import("../src/lib/webApi.ts");
const range = length => Array.from({ length }, (_, i) => i);
function random(seed) {
  return n => Math.floor(((seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0) / 2 ** 32) * n);
}

// Hold each fetch until the test chooses a completion order. One event-loop
// turn drains both the response promises and the memory DB transaction queue.
function transport(t) {
  const calls = [];
  t.mock.method(globalThis, "fetch", (url, { headers, signal }) => {
    const { pathname, searchParams } = new URL(url, "https://localhost");
    if (pathname.endsWith("/me")) return Promise.resolve(Response.json({ id: 2 }));
    const { promise, resolve, reject } = Promise.withResolvers();
    signal.addEventListener("abort", () => reject(signal.reason), { once: true });
    const code = searchParams.get("q") ?? "CS42";
    const row = { id: 42, name: "Course", code, rating: { count: 0 } };
    calls.push({
      pathname, code, signal, key: new Headers(headers).get("X-Jcourse-Key"),
      finish(status = 200, id = 42) {
        const data = pathname.endsWith("/courses") ? { items: [{ ...row, id }] }
          : pathname.endsWith("/trend") ? [] : pathname.endsWith("/reviews") ? { items: [] } : row;
        resolve(Response.json(data, { status }));
      },
    });
    return promise;
  });
  return calls;
}

test("A: each path shares one fetch until its last caller or key session leaves", async t => {
  await configureJcourseKey(t, api);
  const calls = transport(t);
  const rand = random(101);
  const search = signal => api.searchCourses({ query: "CS42" }, signal);
  const detail = signal => api.getCourseDetail(42, true, signal);
  const base = "/api/jcourse/course/42";
  for (const request of [search, detail]) {
    for (const n of [2, 3 + rand(6), 3 + rand(6)]) {
      const controllers = range(n).map(() => new AbortController());
      const results = controllers.map(c => request(c.signal));
      const settled = Promise.allSettled(results);
      await flush();
      const batch = calls.splice(0);
      assert.deepEqual(batch.map(c => c.pathname).sort(), request === search
        ? ["/api/jcourse/courses"] : [base, base + "/reviews", base + "/trend"]);
      const survivor = n === 2 ? rand(n) : -1;
      for (const i of range(n)) {
        if (i === survivor) continue;
        assert.ok(batch.every(c => !c.signal.aborted));
        controllers[i].abort();
        await assert.rejects(results[i], { name: "AbortError" });
      }
      for (const call of batch) {
        assert.equal(call.signal.aborted, survivor === -1);
        call.finish();
      }
      if (survivor !== -1) {
        const value = await results[survivor];
        assert.equal((value.course ?? value.items[0]).code, "CS42");
      }
      await settled;
    }
  }

  for (const oldKey of ["personal-test-key", "replacement-key"]) {
    const pending = Promise.allSettled([search(), search(), detail()]);
    await flush();
    const old = calls.splice(0);
    assert.equal(old.length, 4);
    const deleting = oldKey === "replacement-key";
    if (deleting) await api.deleteJcourseKey();
    else assert.ok((await api.saveJcourseKey("replacement-key")).valid);
    assert.ok(old.every(c => c.key === oldKey && c.signal.aborted));
    assert.ok((await pending).every(r => r.status === "rejected"));
    if (deleting) {
      await assert.rejects(search(), /API Key/);
      assert.equal(calls.length, 0);
    } else {
      const fresh = search();
      await flush();
      assert.equal(calls.length, 1);
      const call = calls.pop();
      assert.equal(call.key, "replacement-key");
      call.finish(200, 99);
      assert.equal((await fresh).items[0].id, 99);
    }
  }
});

test("B: solo probe, three workers, cache hits and terminal dispatch boundaries", async t => {
  await configureJcourseKey(t, api);
  const { id } = await api.createWatchlist("sync");
  const calls = transport(t);
  const rand = random(202);
  for (const round of range(5)) {
    const codes = range(4 + rand(12)).map(i => "CS" + (100 * (round + 1) + i));
    const sync = signal => api.syncWatchlistCodes(id, codes, true, signal, false);
    for (const status of [401, 429]) {
      const job = sync();
      await flush();
      assert.deepEqual(calls.map(c => c.code), [codes[0]]);
      calls[0].finish(status);
      const result = await job;
      assert.deepEqual([calls.length, result.failed, result.processed, result.pausedByRateLimit],
        [1, 1, 0, status === 429]);
      calls.length = 0;
    }
    for (const mode of ["pressure", "abort", "healthy"]) {
      const controller = new AbortController();
      const job = sync(controller.signal);
      await flush();
      assert.deepEqual(calls.map(c => c.code), [codes[0]]);
      calls[0].finish();
      await flush();
      const active = calls.slice(1);
      let finished = 1;
      const stopAt = 1 + rand(Math.max(1, codes.length - 4));
      let stopped = false;
      while (active.length) {
        if (!stopped) assert.equal(active.length, Math.min(3, codes.length - finished));
        if (mode === "abort" && finished === stopAt) {
          controller.abort();
          await flush();
          assert.ok(active.every(c => c.signal.aborted));
          break;
        }
        const [call] = active.splice(rand(active.length), 1);
        const fault = mode === "pressure" && finished === stopAt;
        stopped ||= fault;
        const before = calls.length;
        call.finish(fault ? 429 : 200, 100 + codes.indexOf(call.code));
        finished++;
        await flush();
        if (stopped) assert.equal(calls.length, before);
        active.push(...calls.slice(before));
      }
      const result = await job;
      const count = mode === "healthy" ? codes.length : stopAt + 3;
      assert.deepEqual(calls.map(c => c.code), codes.slice(0, count));
      assert.equal(result.cancelled, mode === "abort");
      assert.equal(result.pausedByRateLimit, mode === "pressure");
      assert.equal(result.failed, Number(stopped));
      assert.equal(result.processed, mode === "abort" ? stopAt : count - Number(stopped));
      calls.length = 0;
    }
    const cached = await api.syncWatchlistCodes(id, codes, false);
    assert.deepEqual([cached.skippedCached, cached.processed, calls.length], [codes.length, 0, 0]);
  }
});

test("C: every offered class agrees with a pairwise scan over 100 schedules", async () => {
  const rand = random(303);
  const { id } = await api.createWatchlist("schedule");
  const plan = db.stores.get("personal").get("plans").find(p => p.id === id);
  const catalog = db.stores.get("catalog_terms");
  function slot() {
    const startPeriod = 1 + rand(14);
    return { day: 1 + rand(7), startPeriod, endPeriod: Math.min(14, startPeriod + rand(4)),
      weekMask: [0x5555, 0xaaaa, 0xffff][rand(3)] };
  }
  function overlap(a, b) {
    return a.day === b.day && Math.max(a.startPeriod, b.startPeriod) <= Math.min(a.endPeriod, b.endPeriod)
      && (a.weekMask & b.weekMask) !== 0;
  }
  for (const round of range(100)) {
    // Distinct terms avoid reusing a previous catalog from the in-memory index.
    const termId = "term-" + round;
    const codes = range(3 + rand(6)).map(i => "CS" + (100 + i));
    const lessons = [];
    const picked = [];
    for (const code of codes) {
      const classes = range(10 + rand(21)).map(i => ({
        code, jxbId: code + "-" + i, name: "Lesson " + i, jxbzc: "",
        timeSlots: range(1 + rand(3)).map(slot),
      }));
      lessons.push(...classes);
      if (round && rand(4)) picked.push(classes[rand(classes.length)]);
    }
    plan.termId = termId;
    plan.codes = codes.map(code => ({ code }));
    plan.picks = { [termId]: Object.fromEntries(picked.map(l => [l.code, l.jxbId])) };
    catalog.set(termId, { termId, lessons, scheduleParsingVersion: 5 });
    const { entries } = await api.getWatchlistSchedule(id, termId);
    const offered = entries.flatMap(entry => entry.offeredClasses);
    assert.deepEqual(offered.map(c => c.lesson.jxbId), lessons.map(l => l.jxbId));
    for (const [i, lesson] of lessons.entries()) {
      const expected = picked.filter(other => other.code !== lesson.code &&
        lesson.timeSlots.some(a => other.timeSlots.some(b => overlap(a, b))))
        .map(other => other.code + " " + other.name);
      assert.deepEqual(offered[i].conflictsWith, expected, termId + "/" + lesson.jxbId);
    }
    catalog.delete(termId);
  }
  await api.deleteWatchlist(id);
});

test("D: audit, removal and duplication preserve snapshot and modeled rush state", async () => {
  const rand = random(404);
  const termId = "2026-2027_1";
  const fields = ["courseOrder", "lockedCodes", "doneCodes", "excludedCodes"];
  for (const round of range(6)) {
    const { id } = await api.createWatchlist("rush " + round);
    let codes = range(8 + rand(5)).map(i => "CS" + (100 + i));
    await api.setWatchlistTerm(id, termId, "group");
    await api.addCodesToWatchlist(id, codes);
    let model, dropped;
    const subset = () => codes.filter(() => rand(2));
    async function save() {
      const anchor = codes[rand(codes.length)];
      model = { watchlistId: id, termId,
        classRanks: Object.fromEntries(codes.map(c => [c, [c + "-1", c + "-2"]])) };
      for (const field of fields) model[field] = codes.filter(c => c === anchor || rand(2));
      await api.saveRushPlan({ ...structuredClone(model), updatedAt: "" });
    }
    async function audit() {
      dropped = codes.filter(c => c === codes[0] || model.excludedCodes.includes(c) || rand(2));
      const items = Object.fromEntries(codes.map(c => [c,
        { status: dropped.includes(c) ? "dropped" : "matched" }]));
      await api.saveLotteryAudit({ watchlistId: id, termId, items, extraCodes: [], updatedAt: "" });
    }
    async function apply() {
      const run = () => api.applyLotteryAuditToPlan(id, { addDroppedToRush: true });
      const changed = dropped.filter(c => !model.courseOrder.includes(c) ||
        model.doneCodes.includes(c) || model.excludedCodes.includes(c));
      assert.equal((await run()).addedToRushCount, changed.length);
      codes = [...new Set([...codes, ...dropped])];
      model.courseOrder = [...new Set([...model.courseOrder, ...dropped])];
      model.doneCodes = model.doneCodes.filter(c => !dropped.includes(c));
      model.lockedCodes = model.lockedCodes.filter(c => !dropped.includes(c));
      model.excludedCodes = model.excludedCodes.filter(c => !dropped.includes(c));
      const before = await api.getRushPlan(id);
      const again = await run();
      assert.deepEqual([again.addedToRushCount, again.switchedCount, again.addedExtraCount], [0, 0, 0]);
      assert.deepEqual(await api.getRushPlan(id), before);
    }
    async function remove() {
      const removed = [...new Set([model.courseOrder[0] ?? codes[0], ...subset()])]
        .slice(0, Math.min(3, codes.length - 1));
      const keep = c => !removed.includes(c);
      await api.removeCodesFromWatchlist(id, removed);
      codes = codes.filter(keep);
      for (const field of fields) model[field] = model[field].filter(keep);
      for (const c of removed) delete model.classRanks[c];
    }
    async function duplicate() {
      const copy = await api.duplicateWatchlist(id, "copy");
      assert.deepEqual(await api.getRushPlan(copy.id), { ...await api.getRushPlan(id), watchlistId: copy.id });
      assert.equal(await api.getTrialSnapshot(copy.id), null);
      assert.equal(await api.getLotteryAudit(copy.id), null);
      await api.removeCodesFromWatchlist(copy.id, codes);
      await api.deleteWatchlist(copy.id);
    }
    await save();
    const snapshot = structuredClone(await api.saveTrialSnapshot(id));
    assert.deepEqual(snapshot.entries.map(e => e.code), codes);
    const retrySnapshot = () => assert.rejects(api.saveTrialSnapshot(id), /覆盖/);
    const operations = [save, audit, apply, remove, duplicate, retrySnapshot];
    for (const op of [audit, apply, save, remove, retrySnapshot, duplicate,
      ...range(20).map(() => operations[rand(operations.length)])]) {
      await op();
      const { updatedAt, ...actual } = await api.getRushPlan(id);
      assert.deepEqual(actual, model, op.name);
      assert.deepEqual((await api.getWatchlistDetail(id)).groups.map(g => g.code).sort(), [...codes].sort());
      assert.deepEqual(await api.getTrialSnapshot(id), snapshot);
    }
    await api.deleteWatchlist(id);
  }
});
