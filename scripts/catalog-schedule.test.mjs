import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { buildScheduleGridBlocks } from "../src/lib/timetable.ts";
import { normalizeCatalogLesson, parseCatalogRows } from "../src/lib/catalogParser.ts";
import { generateAutoSchedules, lessonConflictsWithSlots, matchLessonTeacher } from "../src/lib/scheduleEngine.ts";

const term = "2026-2027_1";
const parse = (sksj, extra = {}) =>
  normalizeCatalogLesson({ kch: "CS1501", kcmc: "课程", sksj, ...extra }, term);
const prefs = { avoidEarly8: false, preferFreeHalfDay: false, preferHighScore: false, avoidLongStreak: false };
const entry = (code, lessons, picked = false) => ({
  code, offeredClasses: lessons.map(lesson => ({ lesson: { ...lesson, code }, picked })),
});

test("同一段的多个节次共用周数，单双周只与对应周次重叠", () => {
  for (const [text, mask] of [
    ["星期一第1-2,9-10节(1-16周(单))", 0x5555],
    ["星期一第1-2节,9-10节{1-16周(双)}", 0xaaaa],
  ]) {
    const slots = parse(text + "；星期三第3-4节(1-16周)").timeSlots;
    assert.deepEqual(slots.map(s => [s.day, s.startPeriod, s.endPeriod, s.weekMask]),
      [[1, 1, 2, mask], [1, 9, 10, mask], [3, 3, 4, 0xffff]]);
    assert.equal(lessonConflictsWithSlots(parse("星期一第10节(1周)"), slots), mask === 0x5555);
  }
});

test("同一条记录里的可读片段和位掩码都参与撞课判断", () => {
  const lesson = parse("星期三第3-4节(1-16周)\n待公布", { xqj: 1, jc: 0x303, zcd: 0xffff });
  for (const text of ["星期一第1节", "星期一第9节", "星期三第4节"]) {
    assert.ok(lessonConflictsWithSlots(parse(text), lesson.timeSlots));
  }
  assert.deepEqual(parse("待定").timeSlots, []);
});

test("缺少班号时两端使用同一规范键，同一老师的不同班都保留", () => {
  const first = parse("", { zjs: "姓名" });
  assert.equal(first.jxbId, 'class:["2026-2027_1","CS1501","","姓名","","",null,null,null,""]');
  assert.equal(first.jxbId, parse("", { zjs: "姓名" }).jxbId);
  assert.notEqual(first.jxbId, parse("星期一第1节", { zjs: "姓名" }).jxbId);
  assert.notEqual(first.jxbId, parse("", { zjs: "姓名", jxbmc: "二班" }).jxbId);
});

test("两门都参与排课时，第十三个班是唯一可行班", () => {
  const lessons = Array.from({ length: 13 }, (_, i) => parse(`星期一第${i + 1}节`));
  const entries = [entry("A", lessons), entry("B", [parse("星期一第1-12节")])];
  const selected = new Set(["A", "B"]);
  const found = generateAutoSchedules(entries, selected, prefs);
  assert.equal(found.status, "found");
  assert.equal(found.plans.length, 1);
  assert.equal(found.plans[0].picks.find(p => p.code === "A").offered.lesson.jxbId, lessons[12].jxbId);
  assert.equal(generateAutoSchedules(entries, selected, prefs, 5, 2).status, "limited");
});

test("两个保留班互撞时无解，时间待定的选班及保留班都会标明", () => {
  const monday = parse("星期一第1节");
  const tuesday = parse("星期二第1节");
  const chosen = new Set(["A"]);
  const solve = entries => generateAutoSchedules(entries, chosen, prefs);
  assert.equal(solve([entry("A", [tuesday]), entry("B", [monday], true),
    entry("C", [monday], true)]).status, "conflict");
  for (const entries of [[entry("A", [parse("")])], [entry("A", [monday]), entry("B", [parse("")], true)]]) {
    const result = solve(entries);
    assert.equal(result.status, "found");
    assert.equal(result.plans[0].hasUnknownTime, true);
  }
  assert.equal(solve([entry("A", [monday])]).plans[0].hasUnknownTime, false);
});

test("保留班和候选班按单双周分别计算半天空闲与连堂", () => {
  const kept = entry("B", [parse("星期一第1-2节(1-16周(单))")], true);
  const compare = lesson => generateAutoSchedules([kept, entry("A", [parse(lesson)])],
    new Set(["A"]), { ...prefs, avoidLongStreak: true, preferFreeHalfDay: true }).plans[0];
  const odd = compare("星期一第3-4节(1-16周(单))");
  const even = compare("星期一第3-4节(1-16周(双))");
  assert.equal(odd.freeHalfDays, 9.5);
  assert.equal(even.freeHalfDays, 9);
  assert.equal(odd.compositeRank, 100 + 9.5 * 6 - 4);
  assert.equal(even.compositeRank, 100 + 9 * 6);
});

test("教师编号优先，姓名按全名匹配，同名不同人时不猜评分", () => {
  const candidates = ["张三", "张三丰", "Dana Lee"].map((name, i) =>
    ({ code: "CS1501", mainTeacher: { id: i + 1, name, code: "T" + i } }));
  const match = fields => matchLessonTeacher(parse("", fields), candidates)?.mainTeacher.id;
  assert.equal(match({ zjs: "张三", main_teacher_id: 2 }), 2);
  assert.equal(match({ zjs: "张三丰", zjsgh: "T0" }), 1);
  assert.equal(match({ zjs: "Ｄana   Lee" }), 3);
  assert.equal(match({ zjs: "张" }), undefined);
  candidates.push({ code: "CS1501", mainTeacher: { id: 4, name: "张三", code: "T3" } });
  assert.equal(match({ zjs: "张三" }), undefined);
});

test("真实 ECE2700J 和 MATH1560J 每次上课的周次、节次和教室在课表中一致", () => {
  const rows = JSON.parse(readFileSync(new URL("../public/catalog/" + term + ".json", import.meta.url)));
  const classes = parseCatalogRows(rows.filter(r => ["ECE2700J", "MATH1560J"].includes(r.kch)), term);
  for (const [id, expected] of [
    ["52B303BA8022B0F0E065F8163EE1DCCC", [
      [1, 9, 10, 16383, "东上院212"], [3, 9, 10, 1092, ""],
      [3, 9, 10, 2184, "下院114"], [3, 9, 10, 13107, "东上院315"],
    ]],
    ["526015C2500E2491E065F8163EE1DCCC", [
      [1, 1, 2, 8191, "东下院405"], [3, 1, 2, 255, "东上院100"],
      [3, 1, 2, 7936, "东中院1-107"], [4, 11, 12, 2730, "下院115"],
    ]],
  ]) {
    const lesson = classes.get(id);
    const fields = s => [s.day, s.startPeriod, s.endPeriod, s.weekMask, s.location];
    assert.deepEqual(lesson.timeSlots.map(fields), expected);
    const grid = buildScheduleGridBlocks({ entries: [{ code: lesson.code,
      offeredClasses: [{ lesson, picked: true, conflictsWith: [] }] }] });
    assert.deepEqual(grid.map(fields), expected);
  }
});
