import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { buildScheduleGridBlocks, layoutDayItems, getConflictingCodesFor } from "../src/lib/timetable.ts";
import { computeReviewOverlaps, computeReviewOverlapGroups } from "../src/lib/planReview.ts";
import { collectOccupiedSlots, computeSharedFreeWindows, decodeBuddySchedule, encodeBuddySchedule, generateAutoSchedules } from "../src/lib/scheduleEngine.ts";
import { normalizeCatalogLesson, parseCatalogRows } from "../src/lib/catalogParser.ts";
import { buildCalendar } from "../src/lib/icsExport.ts";
import { sanitizeFilenameBase } from "../src/lib/filename.ts";
import { handlePreloadError } from "../src/lib/webVersionCheck.ts";

const termId = "2026-2027_1";
const slot = (day, startPeriod = 1, endPeriod = 2, weekMask = 0xffff, location = "") =>
  ({ day, startPeriod, endPeriod, weekMask, location, weeksText: "" });
const entry = (code, patterns, picked = false) => ({ code, courseName: "课程" + code,
  offeredClasses: patterns.map((timeSlots, i) => ({ picked, conflictsWith: [],
    lesson: { jxbId: code + i, code, timeSlots } })) });
const fixed = (code, ...slots) => entry(code, [slots]);
const picked = (code, ...slots) => entry(code, [slots], true);

test("完整时间集合去重，2–3 种全铺，4 种起仅聚焦预览，onlyPicked 排除全部待选", () => {
  for (const n of [1, 2, 3, 4, 20]) {
    const patterns = Array.from({ length: n }, (_, i) => [slot(1, 1, 2, 1 << i), slot(4)]);
    const options = entry("A", [...patterns, [...patterns[0]].reverse()]);
    const schedule = { entries: [options, fixed("B", slot(1, 2, 2, 1)), picked("C", slot(5))] };
    const blocks = buildScheduleGridBlocks(schedule);
    const a = blocks.filter(b => b.code === "A");
    assert.equal(a.length, n <= 3 ? n * 2 : 0);
    if (n === 1) {
      assert.ok(a.every(b => b.slotMode === "fixed" && !b.optionIndex));
    } else if (n <= 3) {
      for (let i = 1; i <= n; i++) {
        const group = a.filter(b => b.optionIndex === i);
        assert.equal(group.length, 2);
        assert.ok(group.every(b => b.optionCount === n && b.slotMode === "multi_preview" &&
          b.candidateJxbId === group[0].candidateJxbId));
      }
      assert.equal(a.filter(b => b.hasConflict).length, 1);
      assert.ok(!blocks.find(b => b.code === "B").hasConflict);
    } else {
      assert.ok(buildScheduleGridBlocks(schedule, "A").some(b => b.code === "A"));
    }
    assert.deepEqual(buildScheduleGridBlocks(schedule, "A", { onlyPicked: true }).map(b => b.code), ["C"]);
    if (n > 1) assert.deepEqual(collectOccupiedSlots(schedule.entries), [slot(1, 2, 2, 1), slot(5)]);
  }
});

test("堆叠展示合并周次，按原始时间片判定真实冲突和核对时间，错周共存不受影响", () => {
  const entries = [
    picked("MATH2316P", slot(1, 1, 4, 1, "甲"), slot(1, 1, 2, 2, "乙")),
    fixed("动力系统", slot(1, 3, 4, 2)), fixed("B", slot(1, 2, 3, 2)), fixed("C", slot(1, 1, 4, 4)),
    entry("选项", [[slot(1)], [slot(2)]]),
  ];
  const blocks = buildScheduleGridBlocks({ entries });
  const [stack] = layoutDayItems(blocks.filter(b => b.day === 1));
  assert.equal(stack.kind, "stack");
  assert.equal(stack.blocks.find(b => b.code === "MATH2316P").weekMask, 3);
  assert.deepEqual(getConflictingCodesFor(stack, "MATH2316P"), ["B"]);
  assert.deepEqual(getConflictingCodesFor(stack, "C"), []);
  assert.deepEqual(computeReviewOverlaps({ entries }).map(p => [p.left.code, p.right.code, ...p.times]), [
    ["MATH2316P", "B", "周一 第2节（2周）"], ["动力系统", "B", "周一 第3节（2周）"],
  ]);
  // Connected conflict clusters group 3+ colliding courses together while preserving exact per-code conflicts
  const groups = computeReviewOverlapGroups({ entries });
  assert.equal(groups.length, 1);
  assert.deepEqual(groups[0].entries.map(e => e.code), ["B", "MATH2316P", "动力系统"]);
  assert.deepEqual(groups[0].conflictsByCode["MATH2316P"], ["B"]);
  assert.deepEqual(groups[0].conflictsByCode["动力系统"], ["B"]);
  assert.deepEqual(groups[0].conflictsByCode["B"], ["MATH2316P", "动力系统"]);
  // Hovered 4+ pattern class renders live preview even beyond the 7-pattern cap
  const manyPatterns = Array.from({ length: 10 }, (_, i) => [slot(2, 1, 2, 1 << i)]);
  const bigCourse = entry("BIG", manyPatterns);
  const hoveredBlocks = buildScheduleGridBlocks({ entries: [bigCourse] }, "BIG", { hoveredJxbId: "BIG9" });
  assert.ok(hoveredBlocks.some(b => b.candidateJxbId === "BIG9"));
});

test("交叠的周次不扩大节次矩形，备选和主块身份独立，混合堆叠仍可打开", () => {
  const original = [slot(1, 1, 3, 3), slot(1, 2, 4, 6), slot(1, 1, 4, 8)];
  const blocks = buildScheduleGridBlocks({ entries: [fixed("A", ...original)] });
  assert.equal(new Set(blocks.map(b => b.key)).size, blocks.length);
  for (let p = 1; p <= 4; p++) {
    const mask = parts => parts.reduce((m, s) => m | (p >= s.startPeriod && p <= s.endPeriod ? s.weekMask : 0), 0);
    assert.equal(mask(blocks), mask(original));
  }
  const preview = entry("P", [[slot(1)], [slot(1, 2, 3)], [slot(1, 2, 4)]]);
  const alternatives = buildScheduleGridBlocks({ entries: [preview] });
  assert.ok(alternatives.every(b => !b.hasConflict));
  const singles = layoutDayItems(alternatives);
  assert.equal(singles.filter(s => s.block.isAlternative).length, 2);

  // Persistent 2-3 option courses colliding with 2+ other courses collapse into a readable stack (no 6-column slivers)
  const real = [fixed("X", slot(1)), fixed("Y", slot(1)), fixed("Z", slot(1, 1, 2, 0x10000))];
  const persistentItems = layoutDayItems(buildScheduleGridBlocks({ entries: [preview, ...real] }));
  assert.equal(persistentItems.length, 1);
  assert.equal(persistentItems[0].kind, "stack");
  assert.equal(persistentItems[0].uniqueCourseCount, 4);
  assert.deepEqual(getConflictingCodesFor(persistentItems[0], "X"), ["Y"]);

  // Transient 4+ pattern focus previews stay isolated so opening a stack never invalidates its ID
  const transient = entry("T", [[slot(1)], [slot(1, 2, 3)], [slot(1, 2, 4)], [slot(3)]]);
  const [mixed, ...cards] = layoutDayItems(buildScheduleGridBlocks({ entries: [transient, ...real] }, "T").filter(b => b.day === 1));
  assert.equal(mixed.kind, "stack");
  assert.equal(mixed.id, layoutDayItems(buildScheduleGridBlocks({ entries: real }))[0].id);
  assert.equal(cards.filter(c => c.block.isAlternative).length, 3);
  assert.deepEqual(getConflictingCodesFor(mixed, "X"), ["Y"]);
});

test("同段时间全部解析，真实目录去重与回填后导出 iCalendar", () => {
  const text = "周一1-2节{1-16周(单)} 周三3-4节{1-16周(双)}";
  const parse = data => normalizeCatalogLesson({ kch: "A", ...data }, termId).timeSlots;
  assert.deepEqual(parse({ sksj: text }).map(s => [s.day, s.weekMask]), [[1, 0x5555], [3, 0xaaaa]]);
  const numeric = { xqj: 3, jc: 12, zcd: 65535, sksj: "周一1-2节;周三3-4节" };
  assert.equal(parse({ ...numeric, jxdd: "甲;乙" })[0].location, "乙");
  assert.equal(parse({ ...numeric, jxdd: "甲;乙;丙" })[0].location, "");
  const rows = JSON.parse(readFileSync(new URL("../public/catalog/" + termId + ".json", import.meta.url)));
  const calendar = lesson => buildCalendar({ termId, entries: [{ offeredClasses: [{ picked: true, lesson }] }] }, "2026-09-14");
  for (const [name, count, room] of [["ENVR9001-160-M01", 16, "陈瑞球楼219"], ["MATH4703-01", 16, "东上院100"], ["CHEM4406-01", 32, "上院207"]]) {
    const [lesson] = parseCatalogRows(rows.filter(r => r.jxbmc?.endsWith(name)), termId).values();
    const result = calendar(lesson);
    assert.equal(result.eventCount, count);
    assert.equal(result.content.split("LOCATION:" + room + "\r\n").length - 1, count);
    assert.ok(lesson.timeSlots.every(s => s.location === room));
    if (count === 16 && name.startsWith("ENVR")) {
      assert.equal(lesson.timeSlots.length, 1);
      assert.equal(calendar({ ...lesson, timeSlots: [...lesson.timeSlots, slot(5, 5, 5, 131070, room)] }).eventCount, 16);
    }
  }
});

test("排课偏好在有限搜索前参与排序，超过 80 个解后仍可替换最优组合", () => {
  const active = entry("A", [[slot(1, 11, 14)], [], [slot(1)], [slot(2, 6, 7)]]);
  const solve = (prefs, nodes) => generateAutoSchedules([active], new Set(["A"]), prefs, 3, nodes).plans;
  const opts = { avoidEvening: true, excludeUnknownTime: true, avoidEarly8: true };
  assert.deepEqual(solve(opts).map(p => p.picks[0].offered.lesson.jxbId), ["A3", "A2"]);
  assert.equal(solve(opts, 1)[0].picks[0].offered.lesson.jxbId, "A3");
  const eveningOnly = generateAutoSchedules([entry("EV", [[slot(1, 11, 13)]])], new Set(["EV"]), { avoidEvening: true }, 3);
  assert.equal(eveningOnly.status, "unavailable");
  assert.match(eveningOnly.reason ?? "", /晚间/);
  // Every A candidate costs one half day alone. Only the last one shares B's half day.
  const a = entry("A", [...Array.from({ length: 81 }, (_, i) => [slot(1, 1, 2, i + 1)]), [slot(2, 3, 4)]]);
  const result = generateAutoSchedules([a, fixed("B", slot(2))], new Set(["A", "B"]), { preferFreeHalfDay: true }, 1);
  assert.equal(result.plans[0].picks.find(p => p.code === "A").offered.lesson.jxbId, "A81");
});

test("连堂逐周计算，固定班互撞报告课程名与课号，搭子覆盖第 32 周第 14 节", () => {
  const result = generateAutoSchedules([picked("A", slot(1, 1, 2, 1)), fixed("B", slot(1, 3, 4, 4))],
    new Set(["B"]), { avoidLongStreak: true });
  assert.equal(result.plans[0].compositeRank, 100);
  assert.equal(result.plans[0].freeHalfDays, 10 - 2 / 16);
  const reason = generateAutoSchedules([picked("A", slot(1)), picked("B", slot(1))], new Set(), {}).reason;
  assert.match(reason, /课程A（A）.*课程B（B）/);
  const late = slot(1, 14, 14, 0x80000000);
  const buddy = decodeBuddySchedule(encodeBuddySchedule("课".repeat(15) + "😀多", termId, [late]));
  assert.equal(buddy.name, "课".repeat(15) + "😀");
  for (const windows of [computeSharedFreeWindows([], buddy.slots), computeSharedFreeWindows([late], [])]) {
    assert.ok(!windows.some(w => w.day === 1 && w.startPeriod === 11));
    assert.ok(windows.some(w => w.day === 2 && w.endPeriod === 14));
  }
});

test("设备名按第一段转义，截断保留 emoji，离线预载失败不刷新", t => {
  for (const name of ["CON.backup", "lPt²", "COM¹.foo", "COM³"]) {
    assert.doesNotMatch(sanitizeFilenameBase(name), /^(CON|LPT²|COM[¹³])(?:\.|$)/i);
  }
  assert.equal(sanitizeFilenameBase("😀".repeat(65)), "😀".repeat(64));
  const old = Object.getOwnPropertyDescriptor(globalThis, "navigator");
  Object.defineProperty(globalThis, "navigator", { configurable: true, value: { onLine: false } });
  t.after(() => { if (old) Object.defineProperty(globalThis, "navigator", old); else delete globalThis.navigator; });
  const fail = () => assert.fail("离线不应触发刷新或写入会话标记");
  handlePreloadError({ preventDefault: fail }, "build", { location: { reload: fail },
    sessionStorage: { getItem: () => null, setItem: fail } });
});

test("不同分段的同一固定时段保留占用，错误搭子时段不能变成空闲", () => {
  const reserved = entry("B", [[slot(1)], [slot(1,1,2,0x5555), slot(1,1,2,0xaaaa)]]);
  assert.equal(generateAutoSchedules([fixed("A",slot(1)),reserved],new Set(["A"]),{}).status,"conflict");
  const ok = {d:1,s:1,e:2,w:0x80000000};
  for (const invalid of [{...ok,w:0},{...ok,w:undefined},{...ok,d:1.5},{...ok,s:3},{...ok,e:15}]) {
    const encoded = Buffer.from(JSON.stringify({v:1,termId,slots:[ok,invalid]})).toString("base64url");
    assert.equal(decodeBuddySchedule("YK1:"+encoded),null);
  }
});
