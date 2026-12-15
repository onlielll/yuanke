import assert from "node:assert/strict";
import test from "node:test";
import {
  buildScheduleGridBlocks, layoutDayItems, placeholderMatchesWeekScope,
  slotMatchesWeekScope, weekScopeLabel, weekScopeMask,
} from "../src/lib/timetable.ts";
import { imageStats, timetableImage, timetableWallpaperImage } from "../src/lib/timetableImageExport.ts";

const slot = weekMask => ({ day: 1, startPeriod: 1, endPeriod: 2, location: "", weekMask });
const entry = (code, mask, picked = true) => ({
  code, credit: 2, offeredClasses: [{ picked, lesson: { jxbId: code, timeSlots: [slot(mask)] } }],
});
const grid = (entries, weekScope) => buildScheduleGridBlocks({ entries }, null, { weekScope });

test("周次范围覆盖第32周、未知周次和体育板块", () => {
  const scopes = ["all","odd","even","first_half","second_half"];
  assert.deepEqual(scopes.map(weekScopeMask), [0xffffffff,0x55555555,0xaaaaaaaa,0xff,0xffffff00]);
  assert.deepEqual(scopes.map(weekScopeLabel), ["","单周","双周","前8周","后8周"]);
  assert.ok(scopes.every(s => slotMatchesWeekScope(0,s)));
  const block = { ...slot(0x80000000), title:"体育4板块", codePrefix:"PE004" };
  assert.deepEqual(scopes.map(s => placeholderMatchesWeekScope(block,s)), [true,false,true,false,true]);
});

test("单双周、前后半学期只为当前班次分栏，移除虚假堆叠", () => {
  for (const [a,b,first,second] of [[0x5555,0xaaaa,"odd","even"],[0xff,0x3ff00,"first_half","second_half"]]) {
    const entries = [entry("A",a),entry("B",b,false),entry("C",b)];
    assert.equal(layoutDayItems(grid(entries))[0].kind,"stack");
    const [one] = layoutDayItems(grid(entries,first));
    assert.equal(one.block.code,"A");
    assert.equal(one.block.colCount,1);
    const pair = grid(entries,second);
    assert.deepEqual(pair.map(x=>x.code),["B","C"]);
    assert.ok(pair.every(x=>x.hasConflict));
    assert.ok(layoutDayItems(pair).every(x=>x.kind==="single" && x.block.colCount===2));
  }
});

test("仅在视图外重叠的班次不撞课，原始时间片不变", () => {
  const entries = [entry("A",0b011),entry("B",0b110,false)];
  entries[0].offeredClasses[0].lesson.timeSlots.push(slot(0b10));
  const original = structuredClone(entries);
  assert.ok(grid(entries,"even").every(b=>b.hasConflict));
  assert.deepEqual(grid(entries,"odd").map(b=>[b.hasConflict,b.rawSlots[0].weekMask]),[[false,1],[false,4]]);
  assert.deepEqual(entries, original);
});

test("图片和壁纸附加视图名，早八按周次去重，学分仍是全学期", async t => {
  const entries = [entry("A",0xffff),entry("B",0x5555)];
  assert.deepEqual(imageStats(entries,"odd"),{pickedCount:2,credits:4,earlyMornings:8});
  assert.equal(imageStats(entries).earlyMornings,16);
  const labels = [];
  const ctx = new Proxy({fillText: value=>labels.push(value), measureText:()=>({width:1})},
    {get:(o,k)=>o[k] ?? (()=>{})});
  globalThis.document = {createElement:()=>({getContext:()=>ctx,toBlob:cb=>cb(new Blob())})};
  globalThis.getComputedStyle = ()=>({getPropertyValue:()=>""});
  t.after(()=>{delete globalThis.document; delete globalThis.getComputedStyle;});
  for (const render of [timetableImage,timetableWallpaperImage]) {
    labels.length = 0;
    await render("方案","2026-2027_2",entries,[],new Map(),"odd");
    assert.equal(labels[0],"2026-2027 学年 · 第 2 学期 · 单周");
    if (render===timetableImage) assert.match(labels[2],/早八 8 次/);
  }
});

test("候选排序只看视图内占用，隐藏班次和悬停预览不占列", () => {
  const occupied = entry("A",0b011);
  const options = entry("B",0b001,false);
  options.offeredClasses.push(entry("free",0b110,false).offeredClasses[0],entry("hidden",0b010,false).offeredClasses[0]);
  const blocks = grid([occupied,options],"odd");
  assert.deepEqual(blocks.map(b=>[b.candidateJxbId,b.hasConflict]),[["A",false],["free",false],["B",true]]);
  const picked = entry("C",0b010);
  picked.offeredClasses.push(entry("hover",0b001,false).offeredClasses[0]);
  assert.deepEqual(buildScheduleGridBlocks({entries:[picked]},"C",{weekScope:"odd",hoveredJxbId:"hover"}),[]);
});
