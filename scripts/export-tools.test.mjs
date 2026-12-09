import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { buildCalendar, isTermMonday, periodTimes } from "../src/lib/icsExport.ts";
import { courseColorMap, layoutDayBlocks, parityBadge } from "../src/lib/timetable.ts";
import { cardColors, imageStats } from "../src/lib/timetableImageExport.ts";

const term = "2026-2027_1";
const index = JSON.parse(readFileSync(new URL("../public/catalog/index.json", import.meta.url)));
const monday = index.find(row => row.year + "_" + row.semester === term).first_day;
const slot = (day, startPeriod, endPeriod, weekMask, location = "") =>
  ({ day, startPeriod, endPeriod, weekMask, location });
function entry(code, slots, picked = true, fields = {}) {
  return {
    code, credit: 2.5, offeredClasses: [{ picked, lesson: {
      code, name: "课程" + code, teachers: "李老师", jxbId: code + "-1", location: "东上院",
      timeSlots: slots, ...fields,
    } }],
  };
}
const plan = (...entries) => ({ termId: term, entries });
const unfold = content => content.replace(/\r\n /g, "");
const events = content => unfold(content).split("BEGIN:VEVENT\r\n").slice(1).map(s => s.split("END:VEVENT")[0]);
const starts = content => events(content).map(s => s.match(/DTSTART;TZID=Asia\/Shanghai:(\d+T\d+)/)[1]);

test("开学周一、同课跨天、单双周及不连续周次各自落在正确的日期", () => {
  assert.equal(monday, "2026-09-14");
  const { content } = buildCalendar(plan(entry("A", [
    slot(1, 1, 2, 0b00101), slot(4, 3, 4, 0b01010), slot(7, 14, 14, 0x80000001),
  ]), entry("B", [slot(2, 1, 14, 1)], false)), monday);
  assert.deepEqual(starts(content), [
    "20260914T080000", "20260928T080000", "20260924T100000",
    "20261008T100000", "20260920T204500", "20270425T204500",
  ]);
  assert.match(content, /DTEND;TZID=Asia\/Shanghai:20270425T213000/);
  assert.match(content, /BEGIN:VTIMEZONE\r\nTZID:Asia\/Shanghai/);
  assert.match(content, /第 32 周/);
});

test("交大 14 节上下课时间", () => {
  const expected = [
    "08:00-08:45", "08:55-09:40", "10:00-10:45", "10:55-11:40", "12:00-12:45",
    "12:55-13:40", "14:00-14:45", "14:55-15:40", "16:00-16:45", "16:55-17:40",
    "18:00-18:45", "18:55-19:40", "19:50-20:35", "20:45-21:30",
  ];
  assert.deepEqual(expected.map((_, i) => {
    const { start, end } = periodTimes(i + 1);
    return start + "-" + end;
  }), expected);
});

test("特殊字符、UTF-8 行长、换行与重复导出的事件标识", () => {
  const oddName = "导论,专题;\\实践\n" + "实验🧪".repeat(30);
  const schedule = plan(entry("C001", [slot(1, 1, 1, 1, "教室,一;二"), slot(1, 1, 1, 1, "教室,一;二")],
    true, { name: oddName, teachers: "张\\李\r\n周老师" }));
  const { content, eventCount } = buildCalendar(schedule, monday, new Date("2026-01-01T00:00:00Z"));
  assert.equal(eventCount, 1);
  assert.ok(content.endsWith("END:VCALENDAR\r\n"));
  assert.doesNotMatch(content.replaceAll("\r\n", ""), /[\r\n]/);
  assert.ok(content.split("\r\n").every(line => Buffer.byteLength(line) <= 75));
  const [event] = events(content);
  assert.ok(event.includes(String.raw`SUMMARY:导论\,专题\;\\实践\n` + "实验🧪".repeat(30)));
  assert.ok(event.includes(String.raw`LOCATION:教室\,一\;二`));
  assert.ok(event.includes(String.raw`DESCRIPTION:教师：张\\李\n周老师\n课号：C001\n第 1 周`));
  assert.ok(event.includes("DTSTAMP:20260101T000000Z"));
  const uid = text => events(text).map(e => e.match(/^UID:(.+)$/m)[1]);
  assert.deepEqual(uid(content), uid(buildCalendar(schedule, monday).content));
  const multi = uid(buildCalendar(plan(entry("A", [slot(1, 1, 1, 3), slot(2, 1, 1, 1)])), monday).content);
  assert.equal(new Set(multi).size, 3);
});

test("缺失或错误的开学日期、未选班、上课时间待定", () => {
  for (const date of ["", "2026-09-15", "2026-02-30"]) assert.equal(isTermMonday(date), false);
  assert.throws(() => buildCalendar(plan(entry("A", [slot(1, 1, 2, 1)])), ""), /开学第一周的周一/);
  assert.throws(() => buildCalendar(plan(entry("A", [], false)), monday), /选定班次/);
  assert.throws(() => buildCalendar(plan(entry("A", [slot(1, 1, 2, 0)])), monday), /时间还没公布/);
  assert.equal(buildCalendar(plan(entry("A", []), entry("B", [slot(1, 1, 1, 1)])), monday).unscheduledCount, 1);
});

test("图片只统计已定课程，同一天的早八只算一次，色号与周课表一致", () => {
  const entries = [entry("A", [slot(1, 1, 2, 5), slot(1, 1, 2, 5)]), entry("B", [slot(1, 2, 3, 3)]),
    entry("C", [slot(2, 1, 2, 0xffff)], false)];
  assert.deepEqual(imageStats(entries), { pickedCount: 2, credits: 5, earlyMornings: 3 });
  const colors = courseColorMap("AABCDEFGHI".split("").map(code => ({ code })));
  assert.deepEqual([...colors.values()], [0, 1, 2, 3, 4, 5, 6, 7, 0]);
  const style = { getPropertyValue: key => key };
  assert.deepEqual(cardColors(style, 5, true), { background: "--course-5-fill", text: "--course-5-text", border: "--course-5-fill" });
  assert.deepEqual(cardColors(style, 5, false), { background: "--course-5-tint", text: "--course-5-ink", border: "--course-5-dash" });
  assert.deepEqual([parityBadge(0x5555), parityBadge(0xaaaa), parityBadge(0xffff)], ["单", "双", null]);
  assert.deepEqual(layoutDayBlocks([
    { code: "A", startPeriod: 1, endPeriod: 2 }, { code: "B", startPeriod: 2, endPeriod: 3 },
  ]).map(b => [b.colIndex, b.colCount]), [[0, 2], [1, 2]]);
});

test("Excel 直接导出本地教学班、未匹配课号和数值，公式样式文本作为普通字符串保存", async () => {
  const { planRows, planWorkbook } = await import("../src/lib/planWorkbook.ts");
  const rows = planRows({ entries: [
    { code: "CS0001", courseName: "=中文<&", credit: 2, offeredClasses: [
      { lesson: { jxbmc: "01", mainTeacher: "王老师", scheduleText: "周一", location: "东上" }, picked: true },
    ] },
    { code: "MA0001", courseName: "待匹配", credit: 0, offeredClasses: [] },
  ] });
  assert.deepEqual(rows.map(row => [row[0], row[3]]), [["CS0001", "已选"], ["MA0001", "待选班"]]);
  const blob = planWorkbook(rows);
  assert.match(blob.type, /spreadsheetml/);
  const bytes = Buffer.from(await blob.arrayBuffer());
  const end = bytes.length - 22;
  assert.equal(bytes.readUInt32LE(end), 0x06054b50);
  let offset = bytes.readUInt32LE(end + 16);
  const files = new Map();
  const { crc32 } = await import("node:zlib");
  for (let i = 0; i < bytes.readUInt16LE(end + 10); i++) {
    assert.equal(bytes.readUInt32LE(offset), 0x02014b50);
    const length = bytes.readUInt16LE(offset + 28);
    const name = bytes.toString("utf8", offset + 46, offset + 46 + length);
    const local = bytes.readUInt32LE(offset + 42);
    const start = local + 30 + length;
    const content = bytes.subarray(start, start + bytes.readUInt32LE(offset + 20));
    assert.equal(crc32(content), bytes.readUInt32LE(offset + 16));
    files.set(name, content.toString());
    offset += 46 + length;
  }
  assert.match(files.get("xl/workbook.xml"), /选课方案/);
  const sheet = files.get("xl/worksheets/sheet1.xml");
  assert.match(sheet, /=中文&lt;&amp;/);
  assert.match(sheet, /<v>2<\/v>/);
  assert.doesNotMatch(sheet, /<f>/);
});
