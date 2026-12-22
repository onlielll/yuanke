import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { parseCatalogRows } from "../src/lib/catalogParser.ts";
import { exportMenuPosition } from "../src/lib/exportMenuPosition.ts";
import { buildScheduleGridBlocks, focusForBlock, layoutDayItems } from "../src/lib/timetable.ts";
import { imageBlocks } from "../src/lib/timetableImageExport.ts";
import { timePattern } from "../src/lib/scheduleEngine.ts";
import {
  dismissPreviewPatterns,
  pruneDismissedPreviewPatterns,
  readDismissedPreviewPatterns,
  resetDismissedPreviewMemoryForTests,
  restorePreviewPatterns,
  subscribeDismissedPreviewPatterns,
} from "../src/lib/dismissedPreviewPatterns.ts";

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
  assert.deepEqual(expanded, initial);
  const alt = expanded.find(b => b.isAlternative);
  assert.equal(alt.candidateJxbId, "周二班");
  assert.equal(alt.hasConflict, true);
  assert.deepEqual(focusForBlock(main.code, alt), { activeCode: main.code, candidateJxbId: "周二班" });
  assert.equal(focusForBlock(main.code, main).activeCode, null);
});

test("隐藏冲突备选时段只移除该时段并重算选项编号，悬停时仍可实时预览", () => {
  const l1 = lesson("周一班", 1);
  const l2 = lesson("周二班", 2);
  const l3 = lesson("周三班", 3);
  const schedule = {
    entries: [
      entry("PHY1224H", [l1, l2, l3]),
      entry("B", [lesson("已选", 2)], true),
    ],
  };
  const p2 = timePattern({ lesson: l2 });
  const p3 = timePattern({ lesson: l3 });

  const afterOne = buildScheduleGridBlocks(schedule, null, {
    dismissedPatterns: { PHY1224H: [p2] },
  });
  const phyAfterOne = afterOne.filter((b) => b.code === "PHY1224H");
  assert.equal(phyAfterOne.length, 2);
  assert.ok(phyAfterOne.every((b) => b.candidateJxbId !== "周二班"));
  assert.deepEqual(
    phyAfterOne.map((b) => [b.optionIndex, b.optionCount]),
    [[1, 2], [2, 2]]
  );

  // Dismissing a second pattern leaves 1 visible option with no redundant 1/1 badge,
  // while keeping previewKind="persistent" so 3-course slots still collapse into a ConflictStack.
  const afterTwo = buildScheduleGridBlocks(schedule, null, {
    dismissedPatterns: { PHY1224H: [p2, p3] },
  });
  const phyAfterTwo = afterTwo.filter((b) => b.code === "PHY1224H");
  assert.equal(phyAfterTwo.length, 1);
  assert.equal(phyAfterTwo[0].previewKind, "persistent");
  assert.equal(phyAfterTwo[0].optionCount, undefined);
  assert.equal(phyAfterTwo[0].optionIndex, undefined);

  const threeCourseSchedule = {
    entries: [
      entry("PHY1224H", [l1, l2]),
      entry("A", [lesson("a1", 1)], true),
      entry("C", [lesson("c1", 1)], true),
    ],
  };
  const stackedBlocks = buildScheduleGridBlocks(threeCourseSchedule, null, {
    dismissedPatterns: { PHY1224H: [p2] },
  });
  const day1Items = layoutDayItems(stackedBlocks.filter((b) => b.day === 1));
  assert.equal(day1Items.length, 1);
  assert.equal(day1Items[0].kind, "stack");

  // Hovering a dismissed class while focused still shows its transient preview with previewKind="hover"
  const hovered = buildScheduleGridBlocks(schedule, "PHY1224H", {
    hoveredJxbId: "周二班",
    dismissedPatterns: { PHY1224H: [p2] },
  });
  const hoveredAlt = hovered.find((b) => b.code === "PHY1224H" && b.candidateJxbId === "周二班");
  assert.ok(hoveredAlt);
  assert.equal(hoveredAlt.previewKind, "hover");
  assert.equal(hoveredAlt.hasConflict, true);
});

test("dismissedPreviewPatterns 学期隔离、异常存储降级、自动清理与 PNG 导出一致", () => {
  resetDismissedPreviewMemoryForTests();
  const store = new Map();
  globalThis.localStorage = {
    getItem: (k) => (store.has(k) ? store.get(k) : null),
    setItem: (k, v) => store.set(k, String(v)),
    removeItem: (k) => store.delete(k),
  };
  try {
    const l1 = lesson("周一班", 1);
    const l2 = lesson("周二班", 2);
    const p1 = timePattern({ lesson: l1 });
    const p2 = timePattern({ lesson: l2 });

    dismissPreviewPatterns("plan-1", "2026-2027_2", "PHY1224H", [p2]);
    assert.deepEqual(readDismissedPreviewPatterns("plan-1", "2026-2027_2"), { PHY1224H: [p2] });
    assert.deepEqual(readDismissedPreviewPatterns("plan-1", "2026-2027_1"), {});

    // PNG export honors dismissed preview patterns for the matching term
    const schedule = {
      watchlistId: "plan-1",
      termId: "2026-2027_2",
      entries: [entry("PHY1224H", [l1, l2])],
    };
    const pngBlocks = imageBlocks(schedule, false, "all");
    assert.equal(pngBlocks.length, 1);
    assert.equal(pngBlocks[0].day, 1);

    // Unsynced catalog preserves valid dismissals for existing unpicked courses
    dismissPreviewPatterns("plan-1", "2026-2027_2", "PHY1224H", [p2]);
    pruneDismissedPreviewPatterns("plan-1", "2026-2027_2", [entry("PHY1224H", [])], "", false);
    assert.deepEqual(readDismissedPreviewPatterns("plan-1", "2026-2027_2"), { PHY1224H: [p2] });

    // Pruning drops stale pattern keys (no longer offered) and picked/removed courses
    dismissPreviewPatterns("plan-1", "2026-2027_2", "PHY1224H", ["stale-pattern"]);
    pruneDismissedPreviewPatterns("plan-1", "2026-2027_2", [entry("PHY1224H", [l1, l2])]);
    assert.deepEqual(readDismissedPreviewPatterns("plan-1", "2026-2027_2"), { PHY1224H: [p2] });

    pruneDismissedPreviewPatterns("plan-1", "2026-2027_2", [
      { ...entry("PHY1224H", [l1, l2], true), pickedJxbId: "周一班" },
    ]);
    assert.deepEqual(readDismissedPreviewPatterns("plan-1", "2026-2027_2"), {});

    // Simulated QuotaExceededError on second write keeps in-memory state ahead of stale storage
    dismissPreviewPatterns("plan-q", "2026-2027_2", "PHY1224H", [p1]);
    let failWrites = true;
    globalThis.localStorage = {
      getItem: (k) => (store.has(k) ? store.get(k) : null),
      setItem: (k, v) => {
        if (failWrites) throw new Error("QuotaExceededError");
        store.set(k, String(v));
      },
      removeItem: (k) => store.delete(k),
    };
    dismissPreviewPatterns("plan-q", "2026-2027_2", "PHY1224H", [p2]);
    assert.deepEqual(readDismissedPreviewPatterns("plan-q", "2026-2027_2"), { PHY1224H: [p1, p2] });
    failWrites = false;
    restorePreviewPatterns("plan-q", "2026-2027_2", "PHY1224H");
    assert.deepEqual(readDismissedPreviewPatterns("plan-q", "2026-2027_2"), {});

    dismissPreviewPatterns("plan-1", "2026-2027_2", "PHY1224H", [p1]);
    restorePreviewPatterns("plan-1", "2026-2027_2", "PHY1224H");
    assert.deepEqual(readDismissedPreviewPatterns("plan-1", "2026-2027_2"), {});

    // Blocked localStorage getter & quota failure fall back to in-memory state and still notify
    let notified = 0;
    const unsub = subscribeDismissedPreviewPatterns(() => { notified++; });
    Object.defineProperty(globalThis, "localStorage", {
      configurable: true,
      get() { throw new Error("SecurityError"); },
    });
    dismissPreviewPatterns("plan-2", "2026-2027_2", "PHY1224H", [p2]);
    assert.equal(notified, 1);
    assert.deepEqual(readDismissedPreviewPatterns("plan-2", "2026-2027_2"), { PHY1224H: [p2] });
    assert.equal(imageBlocks({ ...schedule, watchlistId: "plan-2" }, false, "all").length, 1);
    unsub();
  } finally {
    resetDismissedPreviewMemoryForTests();
    delete globalThis.localStorage;
  }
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
