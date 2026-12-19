import assert from "node:assert/strict";
import test from "node:test";
import { db, ls } from "./web-test-env.mjs";
import { jwImportNotice, withRatingResult, matchJwPasteWithCatalog, parseJwPaste } from "../src/lib/jwPasteParser.ts";
import {
  applyOverridesToSchedule, clearLessonTimeOverrides, formatSlotsScheduleText,
  getLessonTimeOverrideCount, readLessonTimeOverrides, reconcileAndApplyToLessons,
  removeLessonTimeOverride, saveLessonTimeOverrides, slotsSignature, saveJwTimeDiffs, subscribeLessonTimes,
} from "../src/lib/lessonTimeOverrides.ts";
import { buildCalendar } from "../src/lib/icsExport.ts";
import { planRows } from "../src/lib/planWorkbook.ts";
import { buildScheduleGridBlocks } from "../src/lib/timetable.ts";
import { collectOccupiedSlots } from "../src/lib/scheduleEngine.ts";
const { api } = await import("../src/lib/tauri.ts");

const termId = "2026-2027_1";
const jxbId = "A";
const slot = { day: 1, startPeriod: 3, endPeriod: 4, weekMask: 0xffff, weeksText: "1-16周", location: "东上院" };
const moved = { ...slot, day: 2, location: "" };
const lesson = {
  termId, jxbId, jxbmc: "(2026-2027-1)-CS1501-01", code: "CS1501", name: "编程",
  mainTeacher: "张老师", jxbzc: "", teachers: "", courseNature: "", department: "", note: "",
  location: slot.location, credit: 2, scheduleText: formatSlotsScheduleText([slot]), timeSlots: [slot],
};
const override = { termId, jxbId, slots: [moved], scheduleText: formatSlotsScheduleText([moved]), updatedAt: 123 };
const other = { ...lesson, code: "MA1001", name: "数学", jxbId: "B", timeSlots: [moved] };
const schedule = (...lessons) => ({ termId, groupName: "", entries: lessons.map(l => ({
  code: l.code, courseName: l.name, pickedJxbId: l.jxbId,
  offeredClasses: [{ lesson: l, picked: true, matchedCourse: null, conflictsWith: [] }],
})) });
const pasted = parseJwPaste(`<header>2026-2027 学年 第 1 学期 星期一 星期二 星期三 星期四 星期五</header>
<table id="tjkbtable"><tr><td data-xqj="2" data-djj="3" rowspan="2">
<a class="link-kc" data-jxb_id="A">编程(1-16周)</a>
<a class="link-kc" data-jxb_id="A">编程(1-16周)</a>
</td></tr></table><li right_jxb_id="A">已选</li>`, "");
test.beforeEach(() => clearLessonTimeOverrides());

test("full grid deduplicates meetings and supports time-only reimport against effective times", () => {
  const preview = matchJwPasteWithCatalog(pasted, [lesson], schedule(lesson));
  assert.equal(preview.toAddCourses.length, 0);
  assert.deepEqual(preview.timeDiffs, [{
    code: lesson.code, courseName: lesson.name, jxbId, jxbmc: lesson.jxbmc, teacher: lesson.mainTeacher,
    oldScheduleText: "星期一第3-4节{1-16周}", newScheduleText: "星期二第3-4节{1-16周}", newSlots: [moved],
  }]);
  saveLessonTimeOverrides([override]);
  const effective = reconcileAndApplyToLessons(termId, [lesson]);
  assert.deepEqual(matchJwPasteWithCatalog(pasted, effective).timeDiffs, []);
  const personal = { ...pasted, source: "personal_timetable", entries: [], selected: pasted.entries };
  assert.deepEqual(matchJwPasteWithCatalog(personal, [lesson]).timeDiffs, []);
  clearLessonTimeOverrides();
  assert.equal(matchJwPasteWithCatalog(personal, [lesson]).timeDiffs.length, 1);
});

test("partial copies, sidebar-only classes and unmatched items cannot override times", () => {
  for (const parsed of [{ ...pasted, isPartialCopy: true }, { ...pasted, entries: [] },
    { ...pasted, entries: [], selected: pasted.entries }]) {
    assert.deepEqual(matchJwPasteWithCatalog(parsed, [lesson]).timeDiffs, []);
  }
  assert.deepEqual(matchJwPasteWithCatalog(pasted, [other]).timeDiffs, []);
});

test("omitted weeks inherit both uniform mask and label, including odd weeks", () => {
  const input = structuredClone(pasted);
  input.entries[0].meetings = [{ ...moved, rawWeeks: "" }];
  for (const [weekMask, weeksText] of [[0x7ff, "1-11周"], [0x5555, "1-15周(单)"]]) {
    const fixed = { ...lesson, timeSlots: [{ ...moved, weekMask, weeksText }] };
    assert.deepEqual(matchJwPasteWithCatalog(input, [fixed]).timeDiffs, []);
    const changed = { ...lesson, timeSlots: [{ ...slot, weekMask, weeksText }] };
    const [diff] = matchJwPasteWithCatalog(input, [changed]).timeDiffs;
    assert.deepEqual(diff.newSlots, [{ ...moved, weekMask, weeksText }]);
  }
});

test("signatures ignore order, rooms and labels, while formatting preserves parity", () => {
  const even = { ...moved, weekMask: 0xaaaa, weeksText: "" };
  assert.equal(slotsSignature([even, slot]), slotsSignature([{ ...slot, location: "", weeksText: "" }, even]));
  assert.notEqual(slotsSignature([even]), slotsSignature([moved]));
  assert.equal(formatSlotsScheduleText([slot, even]), "星期一第3-4节{1-16周}; 星期二第3-4节{2-16周(双)}");
});

test("schedule refresh recalculates both sides of conflicts and preserves static rooms and data", () => {
  saveLessonTimeOverrides([override]);
  const original = schedule(lesson, other);
  const result = applyOverridesToSchedule(original);
  const [a, b] = result.entries.map(e => e.offeredClasses[0]);
  assert.equal(a.timeOverridden, true);
  assert.equal(a.lesson.timeOverridden, true);
  assert.equal(a.lesson.scheduleText, override.scheduleText);
  assert.deepEqual(a.lesson.timeSlots, [{ ...moved, location: slot.location }]);
  assert.deepEqual(a.conflictsWith, ["MA1001 数学"]);
  assert.deepEqual(b.conflictsWith, ["CS1501 编程"]);
  assert.deepEqual(original, schedule(lesson, other));
  assert.equal(planRows(result)[0][6], override.scheduleText);
  assert.equal(buildScheduleGridBlocks(result)[0].day, 2);
  assert.equal(collectOccupiedSlots(result.entries, "")[0].day, 2);
  assert.match(buildCalendar(result, "2026-09-07").content, /DTSTART;TZID=Asia\/Shanghai:20260908T/);
  saveLessonTimeOverrides([{ ...override, slots: [{ ...moved, day: 3 }] }]);
  assert.deepEqual(applyOverridesToSchedule(original).entries[1].offeredClasses[0].conflictsWith, []);
});

test("both boundaries prune only when fresh static data matches", () => {
  for (const apply of [l => reconcileAndApplyToLessons(termId, [l])[0],
    l => applyOverridesToSchedule(schedule(l)).entries[0].offeredClasses[0].lesson]) {
    saveLessonTimeOverrides([override]);
    const effective = apply(lesson);
    assert.equal(effective.timeOverridden, true);
    assert.equal(effective.timeSlots[0].location, slot.location);
    apply(effective);
    assert.equal(getLessonTimeOverrideCount(), 1);
    const updated = apply({ ...lesson, timeSlots: [{ ...moved, location: "新教室" }] });
    assert.ok(!updated.timeOverridden);
    assert.equal(updated.timeSlots[0].location, "新教室");
    assert.equal(getLessonTimeOverrideCount(), 0);
  }
});

test("remove, term clear and global clear restore catalog times independently", () => {
  const second = { ...override, termId: "2026-2027_2" };
  saveLessonTimeOverrides([override, second]);
  assert.deepEqual(readLessonTimeOverrides()[termId + "::A"], override);
  removeLessonTimeOverride(termId, jxbId);
  assert.equal(reconcileAndApplyToLessons(termId, [lesson])[0], lesson);
  assert.equal(getLessonTimeOverrideCount(), 1);
  saveLessonTimeOverrides([override]);
  clearLessonTimeOverrides(termId);
  assert.deepEqual(Object.values(readLessonTimeOverrides()), [second]);
  assert.deepEqual(applyOverridesToSchedule(schedule(lesson)), schedule(lesson));
  clearLessonTimeOverrides();
  assert.equal(getLessonTimeOverrideCount(), 0);
});

test("storage failure is nonfatal and quota errors preserve previous entries", t => {
  const storage = globalThis.localStorage;
  t.after(() => { globalThis.localStorage = storage; });
  saveLessonTimeOverrides([override]);
  assert.ok(ls.has("yuanke_lesson_time_overrides_v1"));
  globalThis.localStorage = { ...storage, setItem() { throw new Error("quota"); } };
  assert.equal(saveLessonTimeOverrides([{ ...override, jxbId: "B" }]), false);
  assert.equal(getLessonTimeOverrideCount(), 1);
  delete globalThis.localStorage;
  assert.deepEqual(readLessonTimeOverrides(), {});
  assert.equal(saveLessonTimeOverrides([override]), false);
});

test("Web API applies across plans, validates auto picks, captures snapshots and clears cache", async () => {
  const { id } = await api.createWatchlist("计划一");
  await api.setWatchlistTerm(id, termId, "");
  await api.addCodesToWatchlist(id, [lesson.code, other.code]);
  db.stores.get("catalog_terms").set(termId, { termId, scheduleParsingVersion: 5, lessons: [lesson, other] });
  const copy = await api.duplicateWatchlist(id, "计划二");
  saveLessonTimeOverrides([override]);
  assert.equal((await api.queryCatalogLessons({termId})).items[0].timeOverridden, true);
  for (const plan of [id, copy.id]) {
    assert.equal((await api.getWatchlistSchedule(plan)).entries[0].offeredClasses[0].timeOverridden, true);
  }
  const picks = { CS1501: "A", MA1001: "B" };
  const expected = { CS1501: null, MA1001: null };
  await assert.rejects(api.applySchedulePicks(id, termId, picks, expected, false), /重叠/);
  await api.setWatchlistPick(id, lesson.code, termId, jxbId);
  assert.equal((await api.saveTrialSnapshot(id)).entries[0].scheduleText, override.scheduleText);
  removeLessonTimeOverride(termId, jxbId);
  await api.applySchedulePicks(copy.id, termId, picks, expected, false);
  saveLessonTimeOverrides([override]);
  await api.clearCache("all");
  assert.equal(getLessonTimeOverrideCount(), 0);
});

test("Desktop IPC carries term-specific validation slots and effective Excel and trial times", async t => {
  const calls = new Map();
  globalThis.window = { __TAURI_INTERNALS__: { invoke: async (cmd, args) => {
    calls.set(cmd, args);
    if (cmd === "query_catalog_lessons") return { items: [lesson], total: 1 };
    if (cmd === "get_watchlist_schedule") return schedule(lesson);
  } } };
  t.after(() => { delete globalThis.window; });
  const { api: desktop } = await import("../src/lib/tauri.ts?desktop-times");
  saveLessonTimeOverrides([override, { ...override, termId: "other", slots: [slot] }]);
  assert.equal((await desktop.queryCatalogLessons({ termId })).items[0].scheduleText, override.scheduleText);
  await assert.rejects(desktop.applyJwImport({ mode: "new_plan", preview: {termId:""} }), /学期/);
  assert.ok(!calls.has("create_watchlist"));
  localStorage.setItem("yuanke_desktop_jw_scope_v1", JSON.stringify({["id:"+termId]:{ids:{CS1501:["A"]},blocks:[]}}));
  await desktop.applySchedulePicks("id", termId, { CS1501: "A" }, { CS1501: null }, false);
  assert.deepEqual(calls.get("apply_schedule_picks").slotOverrides, { A: [moved] });
  assert.deepEqual(calls.get("apply_schedule_picks").recommendedIds, { CS1501: ["A"] });
  await desktop.exportExcel({ watchlistId: "id", filePath: "plan.xlsx" });
  assert.equal(calls.get("export_excel").planRows[0][6], override.scheduleText);
  await desktop.saveTrialSnapshot("id");
  assert.equal(calls.get("save_trial_snapshot").scheduleTexts[termId + "::A"], override.scheduleText);
  await desktop.clearCache("all");
  assert.equal(getLessonTimeOverrideCount(), 0);
});

function grid(cells) {
  return parseJwPaste(`<header>2026-2027 学年 第 1 学期 星期一 星期二 星期三 星期四 星期五</header>
    <table id="tjkbtable"><tr>${cells.map(([day, start, label]) =>
      `<td data-xqj="${day}" data-djj="${start}" rowspan="2"><a class="link-kc" data-jxb_id="A">编程${label}</a></td>`
    ).join("")}</tr></table>`, "");
}

test("mixed weeks follow the moved meeting and room, regardless of copy order", () => {
  const odd = { ...slot, day: 3, weekMask: 0x5555, weeksText: "1-15周(单)", location: "南楼" };
  const source = { ...lesson, timeSlots: [slot, odd] };
  const input = grid([[2,3,""],[1,3,"(1-16周)"],[2,3,""]]);
  const preview = matchJwPasteWithCatalog(input, [source]);
  assert.deepEqual(preview.timeDiffs[0].newSlots.map(s => s.weekMask), [0x5555,0xffff]);
  assert.equal(saveJwTimeDiffs(termId, preview.timeDiffs), "saved");
  const [effective] = reconcileAndApplyToLessons(termId, [source]);
  assert.deepEqual(effective.timeSlots.map(s => s.location), ["南楼",slot.location]);
  assert.equal(buildCalendar(schedule(effective), "2026-09-07").eventCount, 24);
});

test("split ranges, explicit duplicates, and multiple periods compare by occupied weeks", () => {
  for (const cells of [
    [[1,3,"(1-16周（单）)"], [1,3,"(1-16周（双）)"]],
    [[1,3,"(1-8、9-16周)(第3、4节)"]],
    [[1,3,"(1-16周)(第3节)"], [1,4,"(1-16周)(第4节)"]],
  ]) {
    const p = matchJwPasteWithCatalog(grid(cells), [lesson]);
    assert.deepEqual([p.timeDiffs,p.skippedTimes], [[],[]]);
  }
  const [diff] = matchJwPasteWithCatalog(grid([[2,3,"(1,3,5周)"],[2,3,""],[2,3,"(1,3,5周)"]]), [lesson]).timeDiffs;
  assert.deepEqual(diff.newSlots.map(s => s.weekMask), [21]);
});

test("incomplete, ambiguous or invalid cells do not replace a whole class", () => {
  assert.deepEqual(matchJwPasteWithCatalog(grid([[2,3,""]]),[{...lesson,timeSlots:[]}]).timeDiffs, []);
  const mixed = { ...lesson, timeSlots: [slot, {...slot, day: 3, weekMask: 5}] };
  const personal = parseJwPaste(`<td id="1-3" rowspan="2"><div class="timetable_con">${lesson.jxbmc}(3-4节)1-16周</div></td>`, "");
  for (const parsed of [personal, grid([[2,3,""],[4,1,""]]), grid([[1,3,""],[0,3,""]]),
    grid([[2,3,"(1-33周)"]]),grid([[2,3,"(2周(单))"]]),grid([[2.5,3,"(1-16周)"]])]) {
    const p = matchJwPasteWithCatalog(parsed, [mixed]);
    assert.deepEqual(p.timeDiffs, []);
    assert.deepEqual(p.skippedTimes,[lesson.jxbmc]);
    assert.equal(p.matchedCourses.length,1);
  }
});

test("raw, cached and effective lessons agree on second moves and explicit resets, stale preview loses", () => {
  saveLessonTimeOverrides([override]);
  const [effective] = reconcileAndApplyToLessons(termId, [lesson]);
  const original = grid([[1,3,"(1-16周)"]]);
  const pending = matchJwPasteWithCatalog(original, [effective]);
  assert.equal(pending.timeDiffs[0].restoreCatalog, true);
  assert.deepEqual(pending, matchJwPasteWithCatalog(original, [lesson]));
  const move = matchJwPasteWithCatalog(grid([[3,3,"(1-16周)"]]),[lesson]);
  assert.equal(move.timeDiffs[0].oldScheduleText, override.scheduleText);
  assert.equal(saveJwTimeDiffs(termId, move.timeDiffs), "saved");
  assert.equal(saveJwTimeDiffs(termId, pending.timeDiffs), "stale");
  const reset = matchJwPasteWithCatalog(original,[effective]);
  assert.match(reset.timeDiffs[0].oldScheduleText, /星期三/);
  assert.equal(saveJwTimeDiffs(termId, reset.timeDiffs), "saved");
  assert.equal(getLessonTimeOverrideCount(), 0);
  assert.deepEqual(reconcileAndApplyToLessons(termId, [effective]),[lesson]);
});

test("cache, count and conflict badges update on local changes and storage events", async t => {
  const { QueryClient } = await import("@tanstack/react-query");
  const { refreshLessonTimes } = await import("../src/lib/watchlistQueries.ts");
  const client = new QueryClient();
  const key = ["watchlist-schedule","cached",termId];
  client.setQueryData(key, schedule(lesson,other));
  globalThis.window = new EventTarget();
  const counts = [];
  const off = subscribeLessonTimes(() => {
    counts.push(getLessonTimeOverrideCount());
    void refreshLessonTimes(client);
  });
  t.after(() => { off(); delete globalThis.window; client.clear(); });
  const live = () => client.getQueryData(key).entries[0].offeredClasses[0];
  saveLessonTimeOverrides([override]);
  assert.equal(live().lesson.scheduleText, override.scheduleText);
  assert.equal(live().conflictsWith.length, 1);
  clearLessonTimeOverrides();
  assert.equal(live().lesson.scheduleText, lesson.scheduleText);
  assert.deepEqual(live().conflictsWith, []);
  const storageKey = "yuanke_lesson_time_overrides_v1";
  ls.set(storageKey, JSON.stringify({[termId+"::A"]:override}));
  window.dispatchEvent(Object.assign(new Event("storage"),{key:storageKey}));
  assert.equal(live().lesson.scheduleText,override.scheduleText);
  await api.clearCache("all");
  assert.deepEqual(counts, [1,0,1,0]);
  assert.equal(live().lesson.scheduleText,lesson.scheduleText);
});

test("invalid storage records and missing terms cannot create phantom calibrations or plans", async () => {
  for (const entry of [{...override,termId:""}, {...override,slots:[{...slot,location:null}]},
    {...override,slots:[{...slot,weekMask:0}]}]) {
    assert.equal(saveLessonTimeOverrides([entry]),false);
    assert.equal(getLessonTimeOverrideCount(),0);
  }
  const preview = {...matchJwPasteWithCatalog(pasted,[lesson]),termId:""};
  const before = await api.readSyncPlans();
  for (const mode of ["new_plan","calibrate"]) {
    await assert.rejects(api.applyJwImport({watchlistId:"missing",mode,preview}),/学期/);
  }
  assert.deepEqual(await api.readSyncPlans(),before);
});

test("only timetable anchors calibrate, and duplicate PE blocks retain both week ranges", () => {
  const block = odd => `<a class="link-kc" data-bklx_id="pe">体育4板块(1-16周(${odd}))</a>`;
  const parsed = parseJwPaste(`<header>2026-2027 学年 第 1 学期 星期一 星期二 星期三 星期四 星期五</header>
    <table id="tjkbtable"><tr><td id="1-3" rowspan="2">${block("单")}${block("双")}
    <a class="link-kc" data-jxb_id="A">编程(1-16周)</a></td></tr></table>
    <aside><td id="3-1"><a class="link-kc" data-jxb_id="A">编程(1-8周)</a></td></aside>`,"");
  assert.deepEqual(parsed.blocks.map(b=>b.weekMask),[0xffff]);
  assert.deepEqual(matchJwPasteWithCatalog(parsed,[lesson]).timeDiffs,[]);
});

test("preserve separate odd/even rooms at an unchanged position when another meeting moves", () => {
  const odd = {...slot, weekMask:0x5555, weeksText:"1-15周(单)"};
  const even = {...slot, weekMask:0xaaaa, weeksText:"2-16周(双)", location:"西楼"};
  const raw = {...lesson,timeSlots:[odd,even,{...slot,day:3,location:"南楼"}]};
  const preview = matchJwPasteWithCatalog(grid([[1,3,""],[4,3,"(1-16周)"]]),[raw]);
  assert.equal(saveJwTimeDiffs(termId,preview.timeDiffs),"saved");
  const [effective] = reconcileAndApplyToLessons(termId,[raw]);
  assert.deepEqual(effective.timeSlots.map(s=>s.location),[slot.location,"西楼","南楼"]);
  assert.equal(matchJwPasteWithCatalog(grid([[1,3,""],[4,3,"(1-16周)"]]),[effective]).timeDiffs.length,0);
});

test("time-only and new-plan notices survive rating sync, including stale or failed calibration", () => {
  const rating = {tone:"ok",text:"已更新评分"};
  assert.match(jwImportNotice(false,0,1).text,/当前方案.*校准 1 个教学班/);
  assert.match(withRatingResult(jwImportNotice(true,2,2),rating).text,/新建.*2 门课.*校准 2 个教学班.*评分/);
  assert.equal(withRatingResult(jwImportNotice(true,1,"failed"),rating).tone,"warn");
  assert.match(withRatingResult(jwImportNotice(false,1,"stale"),rating).text,/保留最新校准/);
  assert.doesNotMatch(jwImportNotice(false,0,0).text,/校准/);
});

test("Web time-only and new-plan imports share effective schedules, Excel rows and fixed-course checks", async t => {
  const { id } = await api.createWatchlist("校准测试");
  await api.setWatchlistTerm(id,termId,"");
  await api.addCodesToWatchlist(id,[lesson.code,other.code]);
  db.stores.get("catalog_terms").set(termId,{termId,scheduleParsingVersion:5,lessons:[lesson,other]});
  const preview = matchJwPasteWithCatalog(pasted,[lesson,other],await api.getWatchlistSchedule(id));
  const first = await api.applyJwImport({watchlistId:id,mode:"calibrate",preview});
  assert.deepEqual(first,{watchlistId:id,addedCodes:[]});
  assert.equal(saveJwTimeDiffs(termId,preview.timeDiffs),"saved");
  const copy = await api.applyJwImport({watchlistId:id,mode:"new_plan",preview});
  assert.deepEqual(copy.addedCodes,[lesson.code]);
  assert.notEqual(copy.watchlistId,id);
  for (const plan of [id,copy.watchlistId]) {
    const active = await api.getWatchlistSchedule(plan);
    assert.equal(active.entries[0].offeredClasses[0].lesson.scheduleText,override.scheduleText);
    assert.equal(active.entries[0].pickedJxbId,jxbId);
  }
  await assert.rejects(api.applySchedulePicks(id,termId,{CS1501:"A"},{CS1501:"A",MA1001:null},false),/固定/);
  let file;
  t.mock.method(URL,"createObjectURL",blob => {file=blob;return "blob:plan";});
  globalThis.document = {createElement:()=>({click(){},remove(){}}),body:{appendChild(){}}};
  globalThis.window = {setTimeout(){}};
  t.after(()=>{delete globalThis.document;delete globalThis.window;});
  await api.exportExcel({watchlistId:copy.watchlistId,filePath:"test.xlsx"});
  assert.ok((await file.text()).includes(override.scheduleText));
});

test("rendered JW preview distinguishes a reset, skipped times and new-plan first pick per course", async t => {
  const {createServer} = await import("vite");
  const {createElement} = await import("react");
  const {renderToStaticMarkup} = await import("react-dom/server");
  const server = await createServer({
    server:{middlewareMode:true, hmr:false, ws:false, watch:null},
    optimizeDeps:{noDiscovery:true,include:[]},
  });
  t.after(()=>server.close());
  const {JwPreview} = await server.ssrLoadModule("/src/components/JwPreview.tsx");
  saveLessonTimeOverrides([override]);
  const input = grid([[1,3,"(1-16周)"]]);
  input.selected = ["A","A2"].map((jxbId,i)=>({jxbId,meetings:[],statusLabel:i?"待筛选":"已选"}));
  const preview = matchJwPasteWithCatalog(input,[lesson,{...lesson,jxbId:"A2"}],schedule(lesson));
  const render = (mode,data=preview) => renderToStaticMarkup(createElement(JwPreview,{
    data,mode,checkedTimes:new Set(["A"]),setCheckedTimes(){},setMode(){},differentTerm:false,hasCourses:true,
  }));
  const samePlan = render("calibrate");
  assert.match(samePlan,/恢复课程库时间/);
  assert.match(samePlan,/影响本学期的所有方案/);
  assert.doesNotMatch(samePlan,/将自动同步教务状态/);
  const fresh = render("new_plan");
  assert.match(fresh,/将自动同步教务状态.*已选/);
  assert.doesNotMatch(fresh,/待筛选/);
  assert.match(render("calibrate",matchJwPasteWithCatalog(grid([[1,3,"(1-33周)"]]),[lesson])),/保留原时间/);
});
