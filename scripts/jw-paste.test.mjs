import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { db } from "./web-test-env.mjs";
import { parseJwPaste, parseJwStructuredExtract, matchJwPasteWithCatalog } from "../src/lib/jwPasteParser.ts";
import { parseCatalogRows } from "../src/lib/catalogParser.ts";
import { defaultRankedClasses } from "../src/lib/rushOrder.ts";
import { countCourseTimePatterns, buildScheduleGridBlocks, selectComparableCourses } from "../src/lib/timetable.ts";
import { collectOccupiedSlots, generateAutoSchedules } from "../src/lib/scheduleEngine.ts";
const { webApi: api } = await import("../src/lib/webApi.ts");

const termId = "2026-2027_2";
const rows = JSON.parse(readFileSync(new URL("../public/catalog/2026-2027_2.json", import.meta.url)));
const lessons = [...parseCatalogRows(rows, termId).values()];
const a = "2026202702ME223412", b = "2026202702ME223413";
const pe = "(2026-2027-2)-PE004C02-07";
const link = (id, name) => `<a class="link-kc" data-jxb_id="${id}" data-kch_id="internal" data-kklxdm="01" data-bklx_id="0">${name}</a>`;
const html = `<header>2026-2027 学年 第 2 学期 试选</header>
<table id="tjkbtable"><tr><th>星期五</th></tr><tr>
<td data-xqj="1" data-djj="7" rowspan="2"><a class="link-kc" data-bklx_id="blk" data-jxb_id="id">体育4板块&lt;板块&gt;(2-17周)</a></td>
<td data-xqj="2"></td><td data-xqj="3" data-djj="1" rowspan="2">
${link(a,"系统模型（A类）(2-16周(双))")}${link(b,"系统模型（A类）(1-15周(单))")}</td>
<td data-xqj="4" data-djj="5" rowspan="2">${link(a,"系统模型（A类）(3周,7周、11周,15周)(第6节)")}</td>
<td data-xqj="5" data-djj="3">${link("unknown","形势与政策")}</td></tr></table>
<aside>选课信息<ul><li right_jxb_id="${a}">已选</li><li><span title="${pe}">网球</span>待筛选</li>
<li data-jxb_id="no">未选</li></ul></aside>`;
const parsed = parseJwPaste(html, "");
const preview = matchJwPasteWithCatalog(parsed, lessons);

test("推荐课表同格多班、分段、单双周、间断周和显式节次", () => {
  assert.equal(parsed.termId, termId);
  assert.equal(parsed.phase, "试选");
  assert.equal(parsed.isPartialCopy, false);
  assert.equal(parsed.entries.length, 3);
  const [first, second] = parsed.entries;
  assert.equal(first.courseName, "系统模型（A类）");
  assert.equal(first.courseInternalId, "internal");
  assert.equal(first.kklxdm, "01");
  assert.equal(first.meetings[0].weekMask, 0xaaaa);
  assert.equal(second.meetings[0].weekMask, 0x5555);
  assert.deepEqual(first.meetings[1], { day: 4, startPeriod: 6, endPeriod: 6, rawWeeks: "3周,7周、11周,15周", weekMask: 0x4444 });
  assert.deepEqual(parsed.blocks, [{ id: "体育4板块:1:7", title: "体育4板块", day: 1, startPeriod: 7, endPeriod: 8, codePrefix: "PE004", weeksText: "2-17周", weekMask: 0x1fffe }]);
});

test("真实目录按教学班 ID 和侧栏名称匹配，已选和待筛选独立于推荐范围", () => {
  assert.deepEqual(preview.matchedCourses.map(c => [c.code, c.recommendedJxbIds,c.matchedLessonCount]), [["ME2234",[a,b],2],["PE004C02",[],1]]);
  assert.deepEqual(preview.selectedFromJw.map(s => [s.code, s.statusLabel]), [["ME2234","已选"],["PE004C02","待筛选"]]);
  assert.deepEqual(preview.unmatchedItems, ["形势与政策 unknown"]);
});

test("个人课表按教学班名称匹配，不保存身份信息或隐藏表单", () => {
  const result = parseJwPaste(`<h1>姓名：测试人</h1><input type="hidden" value="secret">
  <script>${link(a,"secret")}</script><style>.secret{}</style><img src="https://invalid.example">
  <div hidden>${link(b,"secret")}</div><td rowspan="2" id="1-7"><div class="timetable_con text-left">
  <span class="title">网球◇</span><p>(7-8节)2-17周</p><p><span title="教学班名称"></span>${pe}</p></div></td>`, "");
  assert.doesNotMatch(JSON.stringify(result), /测试人|secret|invalid/);
  assert.equal(result.source,"personal_timetable");
  assert.equal(result.entries[0].courseName,"网球");
  assert.equal(result.entries[0].meetings[0].day,1);
  assert.equal(result.entries[0].meetings[0].endPeriod,8);
  assert.equal(matchJwPasteWithCatalog(result, lessons).autoPickPreview[0].code,"PE004C02");
});

test("局部拖选提示、课号兼容与纯文本阻断", () => {
  const partial = parseJwPaste(link(a,"系统模型"), "", termId);
  assert.ok(partial.isPartialCopy && partial.partialReason);
  assert.equal(partial.termId, termId);
  assert.equal(parseJwPaste("<b>星期一</b>", "星期一 2-17周 板块").kind,"plain_text_stripped");
  assert.deepEqual(parseJwPaste("", "星期一 cs1501 MATH1205H"), {kind:"codes", codes:["CS1501","MATH1205H"]});
});

test("校准幂等，保留老师、通识、备注和抢选顺序，新方案独立，删课清理范围", async () => {
  const { id } = await api.createWatchlist("旧方案");
  await api.addCodesToWatchlist(id, ["ME2234", "CS1501"]);
  await api.setWatchlistTerm(id, termId, "原专业");
  db.stores.get("catalog_terms").set(termId, { termId, scheduleParsingVersion: 5, lessons });
  const other = lessons.find(l => l.code === "ME2234" && ![a,b].includes(l.jxbId)).jxbId;
  await api.setWatchlistPick(id,"ME2234",termId,other);
  const raw = () => db.stores.get("personal").get("plans").find(p => p.id === id);
  raw().codes[0].note = "保留";
  const rush = await api.saveRushPlan({...await api.getRushPlan(id), courseOrder:["ME2234"],classRanks:{ME2234:[other]}});
  const diff = matchJwPasteWithCatalog(parsed, lessons, await api.getWatchlistSchedule(id));
  assert.deepEqual(diff.keptExistingCourses, ["CS1501"]);
  assert.deepEqual(diff.outOfRecommendationPicks, ["ME2234"]);
  assert.deepEqual(diff.preservedPicks, ["ME2234"]);
  assert.deepEqual(diff.autoPickPreview.map(s => s.code), ["PE004C02"]);
  for (let i=0;i<2;i++) await api.applyJwImport({watchlistId:id, preview});
  assert.equal(raw().codes[0].note,"保留");
  assert.deepEqual(await api.getRushPlan(id), rush);
  const schedule = await api.getWatchlistSchedule(id);
  assert.equal(schedule.groupName,"原专业");
  assert.equal(schedule.entries.length,3);
  assert.equal(schedule.entries[0].pickedJxbId,other);
  assert.equal(schedule.entries[2].pickedJxbId,preview.selectedFromJw[1].jxbId);
  assert.deepEqual(schedule.entries[0].recommendedJxbIds,[a,b]);
  assert.equal(schedule.blockPlaceholders.length,1);
  const original = structuredClone(raw());
  const copy = await api.duplicateWatchlist(id,"副本");
  await api.removeJwBlock(copy.id,termId,parsed.blocks[0].id);
  await api.removeCodeFromWatchlist(copy.id,"ME2234");
  await api.addCodesToWatchlist(copy.id,["ME2234"]);
  const changed = await api.getWatchlistSchedule(copy.id);
  assert.equal(changed.blockPlaceholders.length,0);
  assert.equal(changed.entries.at(-1).recommendedJxbIds,undefined);
  for (let i=0;i<2;i++) {
    const fresh = await api.applyJwImport({watchlistId:id, preview, mode:"new_plan"});
    assert.equal((await api.getWatchlistSchedule(fresh.watchlistId)).entries[0].pickedJxbId,a);
  }
  assert.deepEqual(raw(),original);
  const names = (await api.listWatchlists()).map(p => p.name);
  assert.equal(new Set(names).size,names.length);
});

test("推荐范围优先于专业，过期 ID 不放宽范围", () => {
  const entry = {code:"ME2234", recommendedJxbIds:[b], offeredClasses:[a,b].map((id,i) => ({
    lesson:{...lessons.find(l=>l.jxbId===id),jxbzc:i?"其他":"专业",timeSlots:[{day:i+1,startPeriod:1,endPeriod:2,weekMask:3}]},
    picked:false,conflictsWith:[],matchedCourse:null
  }))};
  assert.equal(countCourseTimePatterns(entry,"专业").classCount,1);
  assert.equal(collectOccupiedSlots([entry],"专业")[0].day,2);
  assert.equal(buildScheduleGridBlocks({entries:[entry],groupName:"专业"})[0].day,2);
  assert.equal(defaultRankedClasses(entry,"专业")[0].lesson.jxbId,b);
  assert.equal(generateAutoSchedules([entry],new Set(["ME2234"]),{groupName:"专业"}).plans[0].picks[0].offered.lesson.jxbId,b);
  entry.recommendedJxbIds=["expired"];
  assert.deepEqual(defaultRankedClasses(entry,"专业"),[]);
  assert.deepEqual(collectOccupiedSlots([entry],"专业"),[]);
});

test("桌面端只传课程字段，保留本地老师，复制、删课与删除方案清理独立范围", async t => {
  const calls = [];
  globalThis.window = { __TAURI_INTERNALS__: { invoke: async (cmd, args) => {
    calls.push([cmd, args]);
    switch (cmd) {
      case "list_watchlists": return [{ id:"desktop", termId }];
      case "get_watchlist_schedule": return {termId, entries:[{code:"ME2234",pickedJxbId:"local"}]};
      case "duplicate_watchlist": return {id:"copy"};
      case "add_codes_to_watchlist":
      case "set_watchlist_pick":
      case "remove_codes_from_watchlist":
      case "remove_code_from_watchlist":
      case "delete_watchlist": return {};
      default: throw new Error(cmd);
    }
  }}};
  t.after(() => { delete globalThis.window; });
  const {api: desktop} = await import("../src/lib/tauri.ts?desktop-jw");
  await desktop.applyJwImport({watchlistId:"desktop",preview});
  const picks = calls.filter(([cmd])=>cmd==="set_watchlist_pick");
  assert.equal(picks.length,1);
  assert.equal(picks[0][1].code,"PE004C02");
  assert.equal(picks[0][1].expectedPick,"");
  const schedule = async id => desktop.getWatchlistSchedule(id,termId);
  assert.deepEqual((await schedule("desktop")).entries[0].recommendedJxbIds,[a,b]);
  await desktop.duplicateWatchlist("desktop","副本");
  await desktop.removeCodeFromWatchlist("desktop","ME2234");
  assert.deepEqual((await schedule("copy")).entries[0].recommendedJxbIds,[a,b]);
  assert.equal((await schedule("desktop")).entries[0].recommendedJxbIds,undefined);
  await desktop.removeCodesFromWatchlist("copy",["ME2234"]);
  assert.equal((await schedule("copy")).entries[0].recommendedJxbIds,undefined);
  assert.equal((await schedule("copy")).blockPlaceholders.length,1);
  await desktop.deleteWatchlist("copy");
  assert.equal((await schedule("copy")).blockPlaceholders,undefined);
  assert.doesNotMatch(JSON.stringify(calls) + localStorage.getItem("yuanke_desktop_jw_scope_v1"), /link-kc|<table|unknown|选课信息/);
});

test("侧栏同一行的状态、名称与 ID 一起读取，ID 优先，未选不写入", () => {
  const result = parseJwPaste(`${link(a,"课程(2)")}
    <table><tr><td><span data-jxb_id="${b}"></span></td><td title="${pe}">…</td><td>待筛选</td></tr>
    <tr><td><span right_jxb_id="${a}"></span></td><td>未选</td></tr></table>`, "", termId);
  assert.equal(result.entries[0].courseName,"课程(2)");
  assert.deepEqual(matchJwPasteWithCatalog(result, lessons).selectedFromJw, [{code:"ME2234", jxbId:b, statusLabel:"待筛选"}]);
});

test("体育 1–4 前缀，HTML 教学班名称兜底，学期隔离", () => {
  for (let i=1;i<=4;i++) {
    const fragment = parseJwPaste(`<td data-xqj="2" data-djj="3" rowspan="2">${link(a,"体育"+i+"板块")}</td>`, "", termId);
    assert.equal(fragment.blocks[0].codePrefix,"PE00"+i);
  }
  const personal = parseJwPaste(`<p>${pe}</p>`, "");
  assert.equal(personal.source,"personal_timetable");
  assert.equal(matchJwPasteWithCatalog(personal, lessons).selectedFromJw.length,1);
  const otherTerm = matchJwPasteWithCatalog({...personal,termId:"2026-2027_1"}, lessons);
  assert.equal(otherTerm.matchedCourses.length,0);
  assert.deepEqual(otherTerm.unmatchedItems,[pe]);
});

test("进入 DOMParser 的标记只有无资源属性的 div，脚本和隐藏数据已去除", t => {
  let inspected = false;
  globalThis.DOMParser = class {
    parseFromString(value, type) {
      assert.equal(type,"text/html");
      assert.doesNotMatch(value.replace(/<div(?: data-i="\d+")?>|<\/div>/g,""), /<|secret|javascript|example\.org/);
      inspected = true;
      return {body:{textContent:""},querySelectorAll:()=>[]};
    }
  };
  t.after(()=>{delete globalThis.DOMParser;});
  parseJwPaste(`<img src="https://example.org"><script>secret</script><style>secret</style>
    <iframe src="//example.org"></iframe><link rel="stylesheet" href="//example.org">
    <input type="hidden" value="secret"><a href="javascript:secret()">课程</a>
    <div style="display:none">secret</div>`, "");
  assert.ok(inspected);
});

test("真实推荐课表无中文学期标题、周五无课时不误报残缺，且可从 jxb_id 推断学期与解码大写实体", () => {
  const realLike = `<div>剩余 43 小时 本学期选课要求总学分最低 0 最高 50</div>
  <table id="tjkbtable">
    <tr><th>时间</th><th>星期一</th><th>星期二</th><th>星期三</th><th>星期四</th><th>星期五</th></tr>
    <tr><td data-xqj="1" data-djj="3" rowspan="2">${link(a, "系统模型&AMP;控制(2-17周)")}<br>${link(b, "系统模型(2-17周)")}</td></tr>
  </table>`;
  const res = parseJwPaste(realLike, "");
  assert.equal(res.kind, "timetable");
  assert.equal(res.termId, "2026-2027_2");
  assert.equal(res.isPartialCopy, false);
  assert.equal(res.entries[0].courseName, "系统模型&控制");
});

test("对比老师默认只对比当前可选的推荐/本专业老师，不混入外院且不漏选", () => {
  const mk = (id, name, score) => ({
    lesson: { jxbId: `j${id}`, code: "MARX1204", timeSlots: [] },
    matchedCourse: { id, code: "MARX1204", name: "马原", mainTeacher: { name }, rating: { score, count: 20 } },
    picked: false,
    conflictsWith: [],
  });
  const others = Array.from({ length: 8 }, (_, i) => mk(100 + i, `外院${i}`, 4.8 - i * 0.1));
  const major = [mk(1, "祝薇", 4.73), mk(2, "钟晨宁", 4.70), mk(3, "鲍金", 3.46)];
  const entry = { offeredClasses: [...others, ...major], allCachedCourses: [...others, ...major].map(x => x.matchedCourse) };

  // 未展开其他学院时：严格只返回本专业/教务推荐的 3 位老师
  assert.deepEqual(selectComparableCourses(entry, major, others, false).map(c => c.id), [1, 2, 3]);
  // 展开其他学院时：推荐的 3 位必须全部保留在前面，再补足至最多 8 位
  assert.deepEqual(selectComparableCourses(entry, major, others, true).map(c => c.id), [1, 2, 3, 100, 101, 102, 103, 104]);
  // 本学期有开课但可选老师均无社区条目时：不拿外院往年老师冒充
  const noMatch = [{ lesson: { jxbId: "j999", code: "MARX1204", timeSlots: [] }, matchedCourse: null, picked: false, conflictsWith: [] }];
  assert.deepEqual(selectComparableCourses(entry, noMatch, others, false), []);
  // 本学期无开课记录时：仍回退历史缓存按分排序
  assert.deepEqual(selectComparableCourses({ offeredClasses: [], allCachedCourses: entry.allCachedCourses }, [], [], false, 3).map(c => c.id), [100, 1, 101]);
});

const direct = data => parseJwStructuredExtract(JSON.stringify(data));
const grid = {
  source:"recommended_selection_grid", headerText:"2026-2027 学年 第 2 学期 试选",
  hasTable:true, hasWeekdayHeaders:true,
  links:[
    {bklxId:"blk",text:"体育4板块<板块>(2-17周)",day:1,startPeriod:7,endPeriod:8},
    {jxbId:a,text:"系统模型（A类）(2-16周(双))",day:3,startPeriod:1,endPeriod:2},
    {jxbId:b,text:"系统模型（A类）(1-15周(单))",day:3,startPeriod:1,endPeriod:2},
    {jxbId:a,text:"系统模型（A类）(3周,7周、11周,15周)(第6节)",day:4,startPeriod:5,endPeriod:6},
    {jxbId:"unknown",text:"形势与政策",day:5,startPeriod:3,endPeriod:3},
  ].map(row=>({...row,kchId:"internal",kklxdm:"01"})),
  sidebar:[{jxbId:a,status:"已选"},{jxbmc:pe,status:"待筛选"},{jxbId:"no",status:"未选"}],
};

test("结构化推荐课表与粘贴结果完全相同，保留残缺提示与班号学期推断", () => {
  assert.deepEqual(direct(grid),parsed);
  assert.deepEqual(matchJwPasteWithCatalog(direct(grid),lessons),preview);
  const partial = direct({...grid,headerText:"",hasTable:false,hasWeekdayHeaders:false});
  assert.equal(partial.termId,termId);
  assert.equal(partial.partialReason,"缺少完整表格、缺少学期页头、星期列不全");
});

test("结构化个人课表按名称匹配，拒绝异常 JSON 和错误字段类型", () => {
  const data = {source:"personal_timetable",personal:[{jxbmc:pe,title:"网球◇",day:1,startPeriod:7,endPeriod:8,text:"(7-8节)2-17周"}]};
  const result = direct(data);
  assert.equal(result.termId,termId);
  assert.equal(result.entries[0].courseName,"网球");
  assert.equal(result.entries[0].meetings[0].weekMask,0x1fffe);
  assert.equal(matchJwPasteWithCatalog(result,lessons).autoPickPreview[0].code,"PE004C02");
  assert.equal(parseJwStructuredExtract("{broken"),null);
  for (const bad of [null,{},[],{...grid,links:[null]},{...grid,links:[{}]},{...data,personal:[{text:"",day:9}]},
    {...data,headerText:"课".repeat(17000)}]) assert.equal(direct(bad),null);
});

const snapshot = {code:"ME2234",note:"原备注",pickedJxbId:a,recommendedJxbIds:[a,b]};
const block = parsed.blocks[0];
async function restoreAndCheck(client,id) {
  const detail = await client.restoreWatchlistCourses(id,termId,[snapshot]);
  assert.equal(detail.groups[0].note,snapshot.note);
  await client.restoreJwBlock(id,termId,block);
  await client.removeJwBlock(id,termId,block.id);
  for (let i=0;i<2;i++) await client.restoreJwBlock(id,termId,block);
  const schedule = await client.getWatchlistSchedule(id,termId);
  assert.deepEqual(schedule.blockPlaceholders,[block]);
  assert.equal(schedule.entries[0].pickedJxbId,a);
  assert.deepEqual(schedule.entries[0].recommendedJxbIds,[a,b]);
  const again = await client.restoreWatchlistCourses(id,termId,[{...snapshot,note:"过期",pickedJxbId:b}]);
  assert.deepEqual(again.groups.map(g=>g.note),["原备注"]);
  assert.equal((await client.getWatchlistSchedule(id,termId)).entries[0].pickedJxbId,a);
}

test("Web 撤销事务回滚、恢复备注、班次、推荐范围和占位块，保留本地修改",async()=>{
  const {id} = await api.createWatchlist("撤销");
  db.stores.get("catalog_terms").set(termId,{termId,scheduleParsingVersion:5,lessons});
  await api.setWatchlistTerm(id,termId,"");
  await api.addCodesToWatchlist(id,[snapshot.code]);
  await api.removeCodeFromWatchlist(id,snapshot.code);
  const plan = ()=>db.stores.get("personal").get("plans").find(p=>p.id===id);
  const before = structuredClone(plan());
  db.abortNextWrite("personal");
  await assert.rejects(api.restoreWatchlistCourses(id,termId,[snapshot]));
  assert.deepEqual(plan(),before);
  await restoreAndCheck(api,id);
});

test("Desktop 撤销通过 IPC 写备注和条件选班，恢复推荐范围及占位块",async t=>{
  const groups = [];
  let pickedJxbId;
  globalThis.window = {__TAURI_INTERNALS__:{invoke:async(cmd,args)=>{
    switch(cmd) {
      case "add_codes_to_watchlist":
        for (const code of args.codes) if (!groups.some(g=>g.code===code)) groups.push({code,note:args.notes[code]});
        return {groups};
      case "set_watchlist_pick":
        assert.equal(args.expectedPick,"");
        if (pickedJxbId) throw new Error("本地选班已更新，已保留本地选择。");
        pickedJxbId=args.jxbId;
        return;
      case "get_watchlist_schedule": return {termId,entries:[{code:snapshot.code,pickedJxbId}]};
      default: throw new Error(cmd);
    }
  }}};
  t.after(()=>{delete globalThis.window;});
  const {api:desktop} = await import("../src/lib/tauri.ts?undo");
  await restoreAndCheck(desktop,"undo");
});
