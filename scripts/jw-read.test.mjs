import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { runInNewContext } from "node:vm";
import { parseJwStructuredExtract } from "../src/lib/jwPasteParser.ts";

const rust = readFileSync(new URL("../src-tauri/src/jw_window.rs", import.meta.url), "utf8");
const script = rust.split('READ_PAGE: &str = r##"')[1].split('"##;')[0];

// Minimal DOM for the injected script. Only the collector's selectors are needed.
function el(tag, attrs, ...children) {
  const node = {
    nodeType: 1, id: attrs.id ?? "", rowSpan: attrs.rowspan, children: [],
    getClientRects: () => [{}],
    getAttribute: key => attrs[key] ?? null,
    hasAttribute: key => key in attrs,
    matches: selector => selector.split(/,\s*/).some(s =>
      s === tag || s === "#" + attrs.id || s === "." + attrs.class ||
      s === tag + "." + attrs.class || (s.startsWith("[") && s.slice(1,-1) in attrs)),
    closest: selector => node.matches(selector) ? node : node.parentElement?.closest(selector),
    querySelectorAll: selector => node.children.flatMap(c => c.nodeType === 1
      ? [...(c.matches(selector) ? [c] : []), ...c.querySelectorAll(selector)] : []),
    querySelector: selector => node.querySelectorAll(selector)[0],
  };
  node.children = children.map(child => Object.assign(
    typeof child === "string" ? {nodeType:3,textContent:child} : child, {parentElement:node}));
  return node;
}
function doc(...children) {
  const body = el("body",{},...children);
  return {
    title:"姓名：测试人",body,querySelectorAll:body.querySelectorAll,
    defaultView:{getComputedStyle:()=>({visibility:"visible"})},
    createTreeWalker(root,_,filter) {
      const walk = n => {
        const result = filter.acceptNode(n);
        if (result===2) return [];
        return [...(result===1?[n]:[]),...(n.children??[]).flatMap(walk)];
      };
      const it = root.children.flatMap(walk).values();
      return {nextNode:()=>it.next().value};
    },
  };
}

function extract(contentDocument) {
  const location = {href:"https://i.sjtu.edu.cn/course?ticket=secret"};
  const document = doc("姓名：测试人 学号 1234567890 CS1501",el("input",{value:"secret"}),
    el("div",{hidden:true},"MATH1205H"),el("iframe",{}),Object.assign(el("iframe",{}),{contentDocument}));
  runInNewContext(script, {document, location, window:{location}, URL, TextEncoder, TextDecoder,
    Node:{ELEMENT_NODE:1},NodeFilter:{FILTER_ACCEPT:1,FILTER_REJECT:2,FILTER_SKIP:3}});
  const raw = decodeURIComponent(new URL(location.href).hash.slice(1));
  assert.doesNotMatch(raw,/secret|测试人|1234567890|MATH1205H/);
  return JSON.parse(raw);
}

test("注入脚本读取同源框架的可见课程和侧栏，跳过隐藏内容及不可访问框架",()=>{
  const link = el("a",{class:"link-kc","data-jxb_id":"a","data-kch_id":"ME2234",other:"secret"},
    "系统模型(1-15周(单))",el("span",{hidden:true},"secret"));
  const payload = extract(doc("2026-2027 学年 第 2 学期 试选",
    el("table",{id:"tjkbtable"},el("tr",{},el("td",{"data-xqj":"2","data-djj":"3",rowspan:2},link))),
    el("li",{right_jxb_id:"a"},"已选"),
    el("li",{},el("span",{title:"(2026-2027-2)-PE004C02-07"},"网球"),"待筛选")));
  assert.equal(payload.text,"CS1501");
  const result = parseJwStructuredExtract(JSON.stringify(payload.structured));
  assert.equal(result.entries[0].meetings[0].endPeriod,4);
  assert.equal(result.entries[0].meetings[0].weekMask,0x5555);
  assert.deepEqual(result.selected.map(s=>s.statusLabel),["已选","待筛选"]);
});

test("个人课表只采集标题、教学班和时间，超限时保留课号回退",()=>{
  const payload = extract(doc(el("td",{id:"1-7",rowspan:2},el("div",{class:"timetable_con"},
    el("span",{class:"title"},"网球◇"),"(7-8节)2-17周","(2026-2027-2)-PE004C02-07","姓名：测试人"))));
  assert.equal(payload.structured.personal[0].text,"7-8节2-17周");
  const large = extract(doc(el("a",{class:"link-kc","data-jxb_id":"a"},"课".repeat(17000))));
  assert.equal(large.structured,undefined);
  assert.equal(large.text,"CS1501");
});

test("个人课表保留省略周单位的间断周与多节次，校验星期列", () => {
  const payload = extract(doc("星期一星期二星期三星期四星期五",el("td",{id:"1-7",rowspan:2},el("div",{class:"timetable_con"},
    el("span",{class:"title"},"网球"),"(7、8节)1，3，5周","(2026-2027-2)-PE004C02-07"))));
  const result = parseJwStructuredExtract(JSON.stringify(payload.structured));
  assert.equal(result.hasWeekdayHeaders,true);
  assert.deepEqual(result.entries[0].meetings.map(m=>[m.startPeriod,m.weekMask]),[[7,21],[8,21]]);
});

test("desktop reread invalidates both previous results before IPC and listens only on the active JW tab", () => {
  const dialog = readFileSync(new URL("../src/components/ImportWatchlistDialog.tsx", import.meta.url), "utf8");
  const reset = dialog.slice(dialog.indexOf("const clearPastePreview"),dialog.indexOf("}, []);",dialog.indexOf("const clearPastePreview")));
  assert.match(reset,/setJwResult\(null\)/);
  assert.match(reset,/setPreview\(null\)/);
  assert.match(dialog,/if \(!open \|\| !desktop \|\| tab !== "jw"\) return;[\s\S]{0,140}onJwExtracted/);
  assert.match(dialog,/const handleReadJw = async \(\) => \{\s*clearPastePreview\(\);[\s\S]{0,140}await api.readJwImportWindow/);
});
