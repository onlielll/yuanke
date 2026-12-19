import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import test from "node:test";
import { parseCatalogRows } from "../src/lib/catalogParser.ts";
import { shouldAutoCollapseSidebar } from "../src/lib/timetable.ts";
import { applyParsedAuditToDraft, parseLotteryAuditText } from "../src/lib/trialAuditParser.ts";

const termId = "2026-2027_1";
const snapshot = {
  termId, watchlistId: "plan",
  entries: ["CS0501", "MA1001", "FL2533", "PE001C31"].map(code => ({ code, pickedJxbId: code + "-01" })),
};
const catalog = snapshot.entries.flatMap(({ code }) => ["01", "03"].map(id => ({
  termId, code, jxbId: code + "-" + id, jxbmc: "(2026-2027-1)-" + code + "-" + id,
  mainTeacher: "张老师", teachers: "张老师,王老师", scheduleText: "周一 1-2",
})));
const parse = text => parseLotteryAuditText(text, snapshot, catalog);
const draft = {
  termId, watchlistId: "plan", updatedAt: "old", extraCodes: ["EE1000"],
  items: {
    CS0501: { status: "switched", actualJxbId: "old", note: "备注" },
    PE001C31: { status: "switched", actualJxbId: "other", note: "保留" },
  },
};

test("侧栏只在打开桌面面板且宽度为 1280–1439 时让位", () => {
  for (const width of [1024, 1092, 1279, 1280, 1320, 1366, 1439, 1440]) {
    assert.equal(shouldAutoCollapseSidebar(width, false), false);
    assert.equal(shouldAutoCollapseSidebar(width, true), [1280, 1320, 1366, 1439].includes(width));
  }
});

test("教学班优先于课号，支持全角、大小写、换班和新增课程", () => {
  const before = structuredClone(snapshot);
  const parsed = parse("（2026-2027-1）-cs0501-01 MA1001 (2026-2027-1)-MA1001-03\n外语ＦＬ２５３３，EE1000 ee1000 (2026-2027-1)-AI1234-10");
  assert.deepEqual(parsed, {
    matchedCodes: [{ code: "CS0501", exactClass: true }, { code: "FL2533", exactClass: false }],
    switchedItems: [{ code: "MA1001", actualJxbId: "MA1001-03", teacher: "张老师", scheduleText: "周一 1-2" }],
    missingCodes: ["PE001C31"], extraCodes: ["AI1234", "EE1000"],
  });
  assert.deepEqual(snapshot, before);
});

test("未解析的班号不算匹配或落选，班号后缀和无关文本不生成课号", () => {
  const parsed = parse("HTML123 HTTP404 ISO9001 UTF888 prefixCS0501_suffix abcdefg1234 (2026-2027-1)-CS0501-FL2533");
  assert.deepEqual(parsed.matchedCodes, []);
  assert.deepEqual(parsed.extraCodes, []);
  assert.deepEqual(parsed.unresolvedCodes, ["CS0501"]);
  assert.deepEqual(parsed.missingCodes, ["MA1001", "FL2533", "PE001C31"]);
  assert.deepEqual(applyParsedAuditToDraft(draft, parsed, { markMissingAsDropped: true }).items.CS0501, draft.items.CS0501);
});

test("部分粘贴仅在勾选后标记落选，保留备注、手填课号和原草稿", () => {
  const before = structuredClone(draft);
  const parsed = parse("CS0501 (2026-2027-1)-MA1001-03 EE1000 AI1234");
  for (const markMissingAsDropped of [false, true]) {
    const next = applyParsedAuditToDraft(draft, parsed, { markMissingAsDropped });
    assert.deepEqual(next.items.CS0501, { status: "matched", actualJxbId: null, note: "备注" });
    assert.deepEqual(next.items.MA1001, { status: "switched", actualJxbId: "MA1001-03" });
    assert.deepEqual(next.items.PE001C31, markMissingAsDropped
      ? { status: "dropped", actualJxbId: null, note: "保留" } : draft.items.PE001C31);
    assert.equal(next.items.FL2533?.status, markMissingAsDropped ? "dropped" : undefined);
    assert.deepEqual(next.extraCodes, ["EE1000", "AI1234"]);
    assert.deepEqual(draft, before);
  }
});

test("属性：每门课只归类一次，重复粘贴、顺序和大小写不影响匹配", () => {
  for (let n = 0; n < 256; n++) {
    const tokens = snapshot.entries.map(({ code }, i) =>
      ["", code, catalog[2*i].jxbmc, catalog[2*i+1].jxbmc][(n >> (2*i)) & 3]);
    const parsed = parse(tokens.join(" "));
    assert.deepEqual(parse([...tokens, ...tokens].reverse().join("，").toLowerCase()), parsed);
    const codes = [...parsed.matchedCodes, ...parsed.switchedItems].map(item => item.code);
    assert.deepEqual([...codes, ...parsed.missingCodes].sort(), snapshot.entries.map(e => e.code).sort());
    const next = applyParsedAuditToDraft(draft, parsed, { markMissingAsDropped: false });
    for (const code of parsed.missingCodes) assert.deepEqual(next.items[code], draft.items[code]);
  }
});

test("真实目录中的教学班可单独识别，同名不同 ID 的班次留给学生确认", () => {
  const data = JSON.parse(readFileSync(new URL(`../public/catalog/${termId}.json`, import.meta.url)));
  const lessons = parseCatalogRows(data, termId);
  for (const lesson of lessons.values()) {
    const { code, jxbId: pickedJxbId, jxbmc } = lesson;
    const plan = { termId, entries: [{ code, pickedJxbId }] };
    const parsed = parseLotteryAuditText(jxbmc, plan, [lesson]);
    assert.deepEqual(parsed.matchedCodes, [{ code, exactClass: true }], jxbmc);
  }
  const duplicate = { ...catalog[0], jxbId: "another" };
  const parsed = parseLotteryAuditText(duplicate.jxbmc, snapshot, [...catalog, duplicate]);
  assert.deepEqual(parsed.unresolvedCodes, ["CS0501"]);
  assert.deepEqual(parsed.switchedItems, []);
});

test("生产构建保留独立依赖包、延迟加载与版本信息，所有 JS 小于 500 kB 且无旧服务地址", async () => {
  const dist = new URL("../dist/", import.meta.url);
  if (!existsSync(dist)) {
    const { build } = await import("vite");
    await build({ logLevel: "error" });
  }
  const chunks = [];
  for (const file of readdirSync(dist, { recursive: true, withFileTypes: true })) {
    if (!file.isFile()) continue;
    const bytes = readFileSync(file.parentPath + "/" + file.name);
    assert.equal(bytes.includes("workers.dev"), false, file.name);
    if (file.name.endsWith(".js")) {
      assert.ok(bytes.length < 500_000, file.name);
      chunks.push(file.name);
    }
  }
  for (const name of ["vendor-react", "vendor-query", "vendor-icons", "timetableImageExport",
    "icsExport", "planWorkbook", "saveTimetable", "TrialAuditModal", "SearchPage"]) {
    assert.ok(chunks.some(file => file.startsWith(name + "-")), name);
  }
  const version = JSON.parse(readFileSync(new URL("version.json", dist)));
  assert.ok(version.buildId);
  assert.equal(version.version, JSON.parse(readFileSync(new URL("../package.json", dist))).version);
});

test("海选核对区分落选、待筛选、换班及未定班次，重复课号不能覆盖明确结果", () => {
  const text = [
    "CS0501 (2026-2027-1)-CS0501-01 未选上",
    "CS0501 (2026-2027-1)-CS0501-03 已选上",
    "MA1001\t待筛选", "FL2533 落选", "PE001C31 已退选", "AI1234 退选",
  ].join("\n");
  const result = parse(text);
  assert.deepEqual(result.matchedCodes, []);
  assert.deepEqual(result.switchedItems.map(i => i.actualJxbId), ["CS0501-03"]);
  assert.deepEqual(result.droppedCodes, ["FL2533", "PE001C31"]);
  assert.deepEqual(result.unresolvedCodes, ["MA1001"]);
  assert.deepEqual(result.extraCodes, []);
  const next = applyParsedAuditToDraft(draft, result, {markMissingAsDropped:true});
  assert.equal(next.items.MA1001, undefined);
  assert.equal(next.items.FL2533.status, "dropped");
  assert.equal(next.items.PE001C31.note, "保留");
  assert.deepEqual(parse("CS0501 未选上 MA1001 已选上").droppedCodes, ["CS0501"]);
  assert.deepEqual(parse("CS0501\n落选").droppedCodes, ["CS0501"]);
  assert.deepEqual(parse("CS0501 CS0501-01 CS0501-03").unresolvedCodes, ["CS0501"]);
  assert.deepEqual(parse("CS0501 (2026-2027-2)-CS0501-01").unresolvedCodes, ["CS0501"]);
  assert.deepEqual(parseLotteryAuditText("MA1001", { ...snapshot, entries: [{code:"MA1001",pickedJxbId:null}] }, catalog).unresolvedCodes, ["MA1001"]);
});

test("核对只读可见结果行及右栏 ID，忽略推荐班、隐藏内容与退选操作按钮", () => {
  const html = `<table id="tjkbtable"><tr><td><a class="link-kc" data-jxb_id="CS0501-01">CS0501</a></td></tr></table>
    <li right_jxb_id="CS0501-03">已选上<button>退选</button></li>
    <li><span title="(2026-2027-1)-MA1001-01">数学</span>待筛选</li>
    <div hidden>PE001C31</div><script>EE1234</script>
    <table><tr><td>FL2533</td><td>未选上</td></tr></table>`;
  const result = parse(html);
  assert.deepEqual(result.switchedItems.map(i => i.actualJxbId), ["CS0501-03"]);
  assert.deepEqual(result.droppedCodes, ["FL2533"]);
  assert.deepEqual(result.unresolvedCodes, ["MA1001"]);
  assert.deepEqual(result.missingCodes, ["PE001C31"]);
  assert.deepEqual(result.extraCodes, []);
  const termId = "2026-2027_2";
  const lesson = { ...catalog[0], termId, jxbId:"2026202702CS050101", jxbmc:"(2026-2027-2)-CS0501-01" };
  const plan = {termId, entries:[{code:"CS0501",pickedJxbId:lesson.jxbId}]};
  for (const input of [lesson.jxbId, '<li right_jxb_id="'+lesson.jxbId+'">已选上</li>',
    '<div class="timetable_con"><span title="'+lesson.jxbmc+'">课程</span></div>']) {
    assert.deepEqual(parseLotteryAuditText(input,plan,[lesson]).matchedCodes, [{code:"CS0501",exactClass:true}]);
  }
});

test("状态位于首列或嵌套单元格，缺失目录与异学期班号均不误落选", () => {
  assert.deepEqual(parse("  未选上 (2026-2027-1)-CS0501-01").droppedCodes,["CS0501"]);
  assert.deepEqual(parse("待筛选\nCS0501").unresolvedCodes,["CS0501"]);
  assert.deepEqual(parse("已选课程 CS0501 未选上").droppedCodes,["CS0501"]);
  assert.deepEqual(parse('<li right_jxb_id="CS0501-01"><div>教师</div><div>待筛选</div></li>').unresolvedCodes,["CS0501"]);
  assert.deepEqual(parse('<li right_jxb_id="CS0501-01"><a href="#">退选</a></li>').matchedCodes,[{code:"CS0501",exactClass:true}]);
  assert.deepEqual(parse("(2026-2027-2)-CS0501-01 未选上").unresolvedCodes,["CS0501"]);
  assert.deepEqual(parseLotteryAuditText("CS0501-01",snapshot,[]).unresolvedCodes,["CS0501"]);
});

test("未定班且未提及的课不会因勾选落选被清空，计划外未中班次不补加", () => {
  const mixed = {...snapshot, entries:[...snapshot.entries,{code:"AA1234",pickedJxbId:null}]};
  const result = parseLotteryAuditText("CS0501\n(2026-2027-1)-AI1234-01 未选上\n(2026-2027-1)-EE1234-01 待筛选",mixed,catalog);
  assert.deepEqual(result.extraCodes,[]);
  assert.equal(applyParsedAuditToDraft(draft,result,{markMissingAsDropped:true}).items.AA1234,undefined);
});

test("两学期真实班名和右栏 ID 按目录归属核对，同名和学期矛盾不猜班", () => {
  for (const termId of ["2026-2027_1","2026-2027_2"]) {
    const data = JSON.parse(readFileSync(new URL(`../public/catalog/${termId}.json`, import.meta.url)));
    const lessons = [...parseCatalogRows(data, termId).values()];
    const groups = Object.groupBy(lessons,l=>l.code);
    for (const {code,jxbId,jxbmc} of lessons) {
      const group = groups[code];
      const plan = {termId,entries:[{code,pickedJxbId:jxbId}]};
      const parse = text => parseLotteryAuditText(text, plan, group);
      const foreign = jxbmc.startsWith("(") && !jxbmc.startsWith("("+termId.replace("_","-")+")");
      const ambiguous = group.filter(c=>c.jxbmc===jxbmc).length > 1;
      const win = parse(jxbmc+" 已选上");
      const loss = parse(jxbmc+" 未选上");
      assert.deepEqual(win.extraCodes,[],jxbmc);
      if (foreign || ambiguous) assert.deepEqual(win.unresolvedCodes,[code],jxbmc);
      else assert.deepEqual(win.matchedCodes,[{code,exactClass:true}],jxbmc);
      assert.deepEqual(foreign ? loss.unresolvedCodes : loss.droppedCodes,[code],jxbmc);
      const row = status => parse(`<li right_jxb_id="${jxbId}"><span title="${jxbmc}">班次</span>${status}</li>`);
      assert.deepEqual(row("已选上").matchedCodes,[{code,exactClass:true}],jxbId);
      assert.deepEqual(row("待筛选").unresolvedCodes,[code],jxbId);
    }
  }
});
