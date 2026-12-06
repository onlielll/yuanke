import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { parseCatalogRows } from "../src/lib/catalogParser.ts";
import { exportMenuPosition } from "../src/lib/exportMenuPosition.ts";
import { buildScheduleGridBlocks, focusForBlock } from "../src/lib/timetable.ts";

const term = "2026-2027_1";
const entry = (code, lessons, picked = false, conflictsWith = []) => ({
  code,
  offeredClasses: lessons.map(lesson => ({ lesson, picked, conflictsWith })),
});
const lesson = (jxbId, day, weekMask = 0xffff) => ({
  jxbId, timeSlots: [{ day, startPeriod: 1, endPeriod: 2, weekMask, location: "" }],
});

test("MATH2316P 与 MSE0103 仅周一第 9–10 节、与第 5–12 周相交的课卡标红", () => {
  const rows = JSON.parse(readFileSync(new URL(`../public/catalog/${term}.json`, import.meta.url)));
  const codes = ["MATH2316P", "MSE0103"];
  const classes = parseCatalogRows(rows.filter(row => codes.includes(row.kch)), term);
  const entries = codes.map((code, i) => entry(code,
    [[...classes.values()].find(candidate => candidate.code === code)], true, [codes[1 - i]]));
  const blocks = buildScheduleGridBlocks({ entries });
  const conflicts = blocks.filter(block => block.hasConflict);
  assert.deepEqual(conflicts.map(b => [b.code, b.day, b.startPeriod, b.endPeriod]),
    codes.map(code => [code, 1, 9, 10]));
  assert.equal(conflicts[0].weekMask & conflicts[1].weekMask, 0xff0);
  assert.ok(blocks.some(b => b.code === codes[0] && b.day === 1 && b.startPeriod === 1 && !b.hasConflict));
});

test("两个固定待选班双向标红，调换顺序结果一致，单双周不误撞", () => {
  const a = entry("A", [lesson("a", 1, 0x5555)]);
  const b = entry("B", [lesson("b", 1, 1)]);
  const c = entry("C", [lesson("c", 1, 0xaaaa)]);
  for (const entries of [[a, b, c], [c, b, a]]) {
    const blocks = buildScheduleGridBlocks({ entries });
    assert.ok(blocks.every(block => block.slotMode === "fixed"));
    assert.deepEqual(blocks.filter(b => b.hasConflict).map(b => b.code).sort(), ["A", "B"]);
  }
});

test("点击备选时段定位班次并保留聚焦，再点主课卡才取消", () => {
  const schedule = { entries: [
    entry("PHY1224H", [lesson("周一班", 1), lesson("周二班", 2)]),
    entry("B", [lesson("已选", 2)], true),
  ] };
  const initial = buildScheduleGridBlocks(schedule);
  const main = initial.find(b => b.code === "PHY1224H");
  assert.equal(focusForBlock(null, main).activeCode, main.code);
  const expanded = buildScheduleGridBlocks(schedule, main.code);
  assert.deepEqual(expanded.filter(b => !b.isAlternative), initial);
  const alt = expanded.find(b => b.isAlternative);
  assert.equal(alt.candidateJxbId, "周二班");
  assert.equal(alt.hasConflict, true);
  assert.deepEqual(focusForBlock(main.code, alt), { activeCode: main.code, candidateJxbId: "周二班" });
  assert.equal(focusForBlock(main.code, main).activeCode, null);
});

test("导出菜单留出 12px 边距，在 768 平板避开侧栏，靠近底部时向上展开", () => {
  for (const [vw, vh, right, sidebar, expectedLeft] of [
    [390, 844, 220.92, 0, 12], [768, 1024, 350.02, 232, 244], [768, 1024, 760, 0, 484],
  ]) {
    for (const bottom of [180, vh - 20]) {
      const anchor = { right, top: bottom - 34, bottom };
      const menu = exportMenuPosition(anchor, vw, vh, 188, sidebar);
      assert.equal(menu.left, expectedLeft);
      assert.ok(menu.left >= sidebar + 12 && menu.left + menu.width <= vw - 12);
      assert.ok(menu.top >= 12 && menu.top + 188 <= vh - 12);
      assert.equal(menu.top, bottom === 180 ? bottom + 6 : anchor.top - 194);
    }
  }
});

function rgb(hex) {
  return hex.match(/[\da-f]{2}/gi).map(channel => parseInt(channel, 16));
}
function luminance(rgb) {
  const linear = rgb.map(channel => {
    const s = channel / 255;
    return s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
  });
  return linear[0] * 0.2126 + linear[1] * 0.7152 + linear[2] * 0.0722;
}
function contrast(a, b) {
  const [lo, hi] = [luminance(a), luminance(b)].sort((x, y) => x - y);
  return (hi + 0.05) / (lo + 0.05);
}

test("八种浅色课卡评分徽章均达到 4.5:1，暗色撞课徽章达到 7:1", () => {
  const css = readFileSync(new URL("../src/index.css", import.meta.url), "utf8");
  const declarations = selector => css.split(selector + " {")[1].split("}")[0];
  const style = declarations(".course-score-badge");
  const alpha = Number(style.match(/rgb\(0 0 0 \/ (\d+)%\)/)[1]) / 100;
  const fg = rgb(style.match(/\bcolor: (#[\da-f]{6});/i)[1]);
  const fills = [...declarations(":root").matchAll(/--course-\d-fill: (#[\da-f]{6})/gi)];
  assert.equal(fills.length, 8);
  for (const [, fill] of fills) {
    assert.ok(contrast(fg, rgb(fill).map(value => value * (1 - alpha))) >= 4.5, fill);
  }
  const dark = declarations(".dark");
  const conflictColor = property => {
    const name = declarations(".course-conflict-badge").match(new RegExp(`(?:^|\\s)${property}: var\\((--[a-z-]+)\\)`))[1];
    return rgb(dark.match(new RegExp(name + ": (#[a-f0-9]{6})"))[1]);
  };
  assert.ok(contrast(conflictColor("color"), conflictColor("background-color")) >= 7);
});
