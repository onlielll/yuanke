import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import test from "node:test";
import { conflictingCatalogClasses } from "../src/lib/scheduleEngine.ts";
import { computeWallpaperLayout, timetableWallpaperImage } from "../src/lib/timetableImageExport.ts";

test("壁纸固定为 9:19.5，周末按需扩展，14 节课都在安全区域内", () => {
  for (let last = 0; last <= 10; last++) {
    const layout = computeWallpaperLayout(last);
    const { width, height, visibleDays, column, left, right, top, bottom, row } = layout;
    assert.deepEqual([width * 2, height * 2], [1080, 2340]);
    assert.equal(width * 19.5, height * 9);
    assert.equal(visibleDays, last <= 5 ? 5 : last === 6 ? 6 : 7);
    assert.deepEqual([left, right, top, bottom, row], [60, 524, 384, 1056, 48]);
    assert.equal(top + row * 14, bottom);
    assert.equal(left + column * visibleDays, right);
  }
});

test("壁纸绘制保留时钟区，按最后上课日显示列，单节课保留单双周和教室", async () => {
  const labels = [];
  const ctx = {
    scale: (...args) => assert.deepEqual(args, [2, 2]),
    measureText: text => ({ width: Array.from(text).length * 10 }),
    fillText: (text, x, y) => labels.push({ text, x, y }),
    beginPath() {}, moveTo() {}, arcTo() {}, closePath() {}, lineTo() {}, stroke() {},
    fill() {}, fillRect() {}, save() {}, restore() {}, clip() {}, setLineDash() {},
  };
  const canvas = {
    getContext: () => ctx,
    toBlob: (done, type) => done(new Blob([], { type })),
  };
  const saved = [globalThis.document, globalThis.getComputedStyle];
  globalThis.document = { createElement: () => canvas };
  globalThis.getComputedStyle = () => ({ getPropertyValue: key => key });
  try {
    for (const day of [0, 3, 6, 7]) {
      labels.length = 0;
      const blocks = day ? [{ day, startPeriod: 14, endPeriod: 14, code: "A",
        courseName: "高等数学", location: "东中院", weekMask: 5, isPicked: true }] : [];
      const blob = await timetableWallpaperImage("方案", "2026-2027_1", [], blocks, new Map());
      assert.deepEqual([canvas.width, canvas.height, blob.type], [1080, 2340, "image/png"]);
      assert.ok(labels.every(({ x, y }) => x >= 0 && x <= 540 && y >= 290 && y < 1170));
      const texts = labels.map(label => label.text);
      assert.equal(texts.includes("周六"), day >= 6);
      assert.equal(texts.includes("周日"), day === 7);
      assert.ok(texts.includes("周五"));
      assert.ok(texts.includes("源课 YuanKe · yuanke-app.xyz"));
      if (day) assert.deepEqual(texts.slice(-4, -1), ["高等数学", "单周", "东中院"]);
    }
  } finally {
    if (saved[0] === undefined) delete globalThis.document;
    else globalThis.document = saved[0];
    if (saved[1] === undefined) delete globalThis.getComputedStyle;
    else globalThis.getComputedStyle = saved[1];
  }
});

test("全校检索改选排除同课，保留其他课的单双周和固定待选时段", () => {
  const lesson = (code, jxbId, weekMask) => ({
    code, jxbId, timeSlots: [{ day: 1, startPeriod: 1, endPeriod: 2, weekMask }],
  });
  const entries = [
    { code: "A", offeredClasses: [{ picked: true, lesson: lesson("A", "a1", 5) }] },
    { code: "B", offeredClasses: [{ picked: false, lesson: lesson("B", "b1", 10) }] },
  ];
  const results = [lesson("A", "a2", 5), lesson("A", "a3", 10), lesson("B", "b2", 5),
    lesson("C", "c1", 15), lesson("C", "c2", 16)];
  assert.deepEqual([...conflictingCatalogClasses(entries, results)], ["a3", "b2", "c1"]);
  assert.equal(conflictingCatalogClasses([], results).size, 0);
});

test("旧导入预览组件已移除", () => {
  assert.equal(existsSync(new URL("../src/components/ImportReviewModal.tsx", import.meta.url)), false);
});

test("README 区分方案迁移和搭子口令，列出两端导出、抢选与海选功能", () => {
  const readme = readFileSync(new URL("../README.md", import.meta.url), "utf8");
  assert.match(readme, /YKS1:.*迁移完整方案/);
  assert.match(readme, /搭子拼课表.*YK1:.*共同空闲时段/);
  for (const feature of ["抢选清单", "海选核对", "手机壁纸", "\\.xlsx"]) {
    assert.match(readme, new RegExp(`^\\| [^|]*${feature}[^|]*\\| 支持 \\| 支持 \\|`, "m"));
  }
});

test("图片和壁纸保留可见体育板块，按周次、仅已选、实际选班隐藏占位", async () => {
  const {imageBlocks} = await import("../src/lib/timetableImageExport.ts");
  const block = {id:"pe",title:"体育4",codePrefix:"PE004",day:7,startPeriod:3,endPeriod:4,weekMask:5};
  const schedule = {entries:[],blockPlaceholders:[block]};
  const [visible] = imageBlocks(schedule,false,"odd");
  assert.deepEqual([visible.courseName,visible.isPicked,visible.weekMask,visible.day],["体育4",false,5,7]);
  assert.deepEqual(imageBlocks(schedule,false,"even"),[]);
  assert.deepEqual(imageBlocks(schedule,true,"all"),[]);
  schedule.entries.push({code:"PE004C02",pickedJxbId:"actual",offeredClasses:[{
    picked:true,lesson:{jxbId:"actual",timeSlots:[{...block,location:"体育馆"}]}
  }]});
  assert.deepEqual(imageBlocks(schedule,false,"all").map(b=>b.code),["PE004C02"]);
});
