import { applyToLessons, formatSlotsScheduleText, slotsSignature } from "./lessonTimeOverrides.ts";
import type { BlockPlaceholder, CatalogLesson, JwCourse, JwImportPreview, JwTimeDiff, TimeSlot, JwSelection, WatchlistSchedulePayload } from "../types/ipc.ts";
import { weekRanges } from "./timetable.ts";
import { parseWeekMask } from "./catalogParser.ts";
import { previewExtractCourseCodes } from "./courseParser.ts";

interface Meeting {
  day: number;
  startPeriod: number;
  endPeriod: number;
  rawWeeks: string;
  weekMask: number;
}
interface Item {
  jxbId: string;
  jxbmc: string;
  courseName: string;
  courseInternalId?: string;
  kklxdm?: string;
  meetings: Meeting[];
  incompleteTime?: boolean;
  statusLabel?: string;
}
interface Timetable {
  kind: "timetable";
  source: JwImportPreview["source"];
  termId: string;
  phase: string;
  entries: Item[];
  selected: Item[];
  blocks: BlockPlaceholder[];
  isPartialCopy: boolean;
  hasWeekdayHeaders?: boolean;
  partialReason: string;
}

interface Fragment {
  tag: string;
  attrs: Record<string, string>;
  parent?: Fragment;
  text: string;
  hidden?: boolean;
}

const entities: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " " };
function decode(value: string) {
  return value.replace(/&(amp|lt|gt|quot|apos|nbsp|#\d+|#x[\da-f]+);/gi, (_, key: string) => {
    const named = entities[key.toLowerCase()];
    if (named !== undefined) return named;
    if (key.startsWith("#")) {
      const n = Number(key.slice(1).replace(/^x/i, "0x"));
      if (Number.isInteger(n) && n >= 0 && n <= 0x10ffff) return String.fromCodePoint(n);
    }
    return "";
  });
}

// DOMParser can fetch subresources even in an inert document. Rebuild only
// structural divs and numeric references. No input attribute reaches the DOM.
function fragments(html: string, audit = false) {
  const root: Fragment = { tag: "", attrs: {}, text: "" };
  const nodes = [root];
  const stack = [root];
  const markup: string[] = [];
  const browser = !audit && typeof DOMParser !== "undefined";
  const tokens = /<!--[\s\S]*?-->|<\/?[a-zA-Z][\w:-]*(?:"[^"]*"|'[^']*'|[^"'<>])*>|[^<]+|</g;
  const withoutScripts = html.replace(/<(script|style|textarea|iframe)\b[^>]*>[\s\S]*?(?:<\/\1\s*>|$)/gi, "");
  for (const [token] of withoutScripts.matchAll(tokens)) {
    if (token.startsWith("<!--")) continue;
    const parent = stack.at(-1)!;
    const tag = token.match(/^<\/?([\w:-]+)/)?.[1].toLowerCase();
    if (!tag) {
      if (!parent.hidden) {
        if (browser) markup.push(token === "<" ? "&lt;" : token);
        else parent.text += audit ? decode(token).replace(/\s+/g, " ") : decode(token);
      }
      continue;
    }
    if (token.startsWith("</")) {
      let i = stack.length - 1;
      while (i && stack[i].tag !== tag) i--;
      if (i) while (stack.length > i) {
        const node = stack.pop()!;
        if (browser) markup.push("</div>");
        else if (audit && node.tag === "a" && node.text.trim() === "退选") continue;
        else if (audit && (/^(tr|li)$/.test(node.tag) || node.attrs.right_jxb_id ||
          node.attrs["data-jxb_id"] || has(node, "timetable_con"))) {
          node.parent!.text += "\n" + node.text.replace(/\s+/g, " ") + "\n";
        } else if (audit && /^(p|div)$/.test(node.tag)) node.parent!.text += "\n" + node.text + "\n";
        else node.parent!.text += node.text;
      }
      continue;
    }
    if (tag === "br") {
      if (!parent.hidden) {
        if (browser) markup.push(" ");
        else parent.text += "\n";
      }
      continue;
    }
    if (/^(input|img|meta|link|base|hr|source|embed|area|col|param|track|wbr)$/.test(tag)) continue;
    const attrs: Record<string, string> = Object.create(null);
    for (const [, name, a, b, c] of token.matchAll(/\s+([\w:-]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+)))?/g)) {
      if (/^(id|class|title|rowspan|hidden|style|right_jxb_id|jxbmc|data-(xqj|djj|jxb_id|bklx_id|kch_id|kklxdm|jxbmc))$/i.test(name))
        attrs[name.toLowerCase()] = decode(a ?? b ?? c ?? "").trim();
    }
    const hidden = parent.hidden || (audit && (tag === "button" || attrs.id === "tjkbtable" ||
      attrs.class?.split(/\s+/).includes("link-kc"))) ||
      /^(script|style|textarea|select|template|noscript|iframe|object)$/.test(tag)
      || "hidden" in attrs || (!!attrs.style && /display\s*:\s*none|visibility\s*:\s*hidden/i.test(attrs.style));
    const node: Fragment = { tag, attrs, parent, text: "", hidden };
    if (!hidden && audit) {
      const name = attrs["data-jxbmc"] || attrs.jxbmc || (attrs.title?.includes("-") ? attrs.title : "");
      const id = attrs.right_jxb_id || attrs["data-jxb_id"];
      if (id || name || tag === "td") node.text = ` ${id || ""} ${name} `;
    }
    if (!hidden) nodes.push(node);
    if (browser) markup.push(hidden ? "<div>" : `<div data-i="${nodes.length - 1}">`);
    stack.push(node);
  }
  if (browser) {
    const doc = new DOMParser().parseFromString(markup.join(""), "text/html");
    root.text = doc.body.textContent ?? "";
    for (const el of doc.querySelectorAll("[data-i]")) nodes[Number(el.getAttribute("data-i"))].text = el.textContent ?? "";
  } else {
    while (stack.length > 1) {
      const node = stack.pop()!;
      node.parent!.text += node.text;
    }
  }
  return nodes;
}

// Keep result rows separate and recover class identifiers lost by text/plain clipboard data.
export function auditClipboardText(html: string) {
  return fragments(html, true)[0].text;
}

function closest(node: Fragment | undefined, test: (n: Fragment) => boolean): Fragment | undefined {
  while (node && !test(node)) node = node.parent;
  return node;
}
const has = (n: Fragment, cls: string) => n.attrs.class?.split(/\s+/).includes(cls);
const section = /\((\d{4}-\d{4})-([123])\)-[\w]+-[\w]+/;
// Keep comma-separated ranges together even if only the last has a unit.
const weeks = /(?:第?\d{1,2}(?:[-~至到]第?\d{1,2})?周?(?:\([单双]周?\)|[单双])?[,、])*第?\d{1,2}(?:[-~至到]第?\d{1,2})?(?:周(?:\([单双]周?\)|[单双]周?)?|\([单双]周?\)周)/g;
const periods = /(?:第?\d{1,2}(?:[-~至到]第?\d{1,2})?[,、])*第?\d{1,2}(?:[-~至到]第?\d{1,2})?节/g;

function meeting(n: Fragment): Meeting[] {
  const cell = closest(n, x => x.tag === "td" || !!x.attrs["data-xqj"])?.attrs ?? {};
  const coords = cell.id?.match(/^([1-7])[-_](\d+)$/);
  const text = n.text.normalize("NFKC").replace(/\s/g, "").replace(/[–—]/g, "-");
  const day = Number(cell["data-xqj"] || coords?.[1]) || " 一二三四五六日".indexOf(text.match(/星期([一二三四五六日])/)?.[1] ?? "");
  if (!Number.isInteger(day) || day < 1 || day > 7) return [];
  const labels = text.match(weeks) ?? [];
  const bands = text.match(periods) ?? [];
  // Multiple independent week/period pairs cannot safely be cross-multiplied.
  if (labels.length > 1 && bands.length > 1) return [];
  const rawWeeks = labels.join(",");
  const weekMask = rawWeeks ? parseWeekMask(rawWeeks) : 0xffff;
  if (!weekMask) return [];
  const start = Number(cell["data-djj"] || coords?.[2]);
  const ranges = bands.length ? bands.flatMap(band => band.slice(0, -1).split(/[,、]/).map(part => {
    const [first, last = first] = part.replace(/第/g, "").split(/[-~至到]/).map(Number);
    return [first, last];
  })) : [[start, start + Number(cell.rowspan || 1) - 1]];
  if (ranges.some(([a, b]) => !Number.isInteger(a) || !Number.isInteger(b) || a < 1 || b < a || b > 14)) return [];
  return ranges.map(([startPeriod, endPeriod]) => ({ day, startPeriod, endPeriod, rawWeeks, weekMask }));
}

export function parseJwPaste(html: string, plainText: string, fallbackTerm = ""): Timetable |
  { kind: "codes"; codes: string[] } | { kind: "plain_text_stripped"; message: string } {
  return parseFragments(fragments(html), plainText, fallbackTerm);
}

type StructuredRow = Record<string, unknown>;
function record(value: unknown): value is StructuredRow {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

export function parseJwStructuredExtract(structuredJson: string, fallbackTerm = ""): Timetable | null {
  if (typeof structuredJson !== "string" || new TextEncoder().encode(structuredJson).length > 48 * 1024) return null;
  let data: unknown;
  try { data = JSON.parse(structuredJson); } catch { return null; }
  if (!record(data)) return null;
  const recommended = data.source === "recommended_selection_grid";
  if (!recommended && data.source !== "personal_timetable") return null;
  const rows = recommended ? data.links : data.personal;
  const sidebar = recommended ? data.sidebar ?? [] : [];
  if (!Array.isArray(rows) || !rows.length || !Array.isArray(sidebar)) return null;
  if (data.headerText != null && typeof data.headerText !== "string") return null;
  const root: Fragment = { tag: "", attrs: {}, text: data.headerText ?? "" };
  const nodes = [root];
  const table = recommended && data.hasTable === true;
  let gridRow: Fragment | undefined;
  if (table) {
    const parent = { tag: "table", attrs: { id: "tjkbtable" }, text: "" };
    gridRow = { tag: "tr", attrs: {}, text: "", parent };
    nodes.push(parent, gridRow);
  }
  // Use the same inert fragment representation as paste. No JSON field becomes HTML.
  for (const row of rows) {
    if (!record(row) || typeof row.text !== "string" ||
        ![row.jxbId, row.kchId, row.kklxdm, row.bklxId, row.title, row.jxbmc].every(v => v == null || typeof v === "string")) return null;
    const { day = 0, startPeriod = 0, endPeriod = startPeriod } = row;
    if (typeof day !== "number" || typeof startPeriod !== "number" || typeof endPeriod !== "number" ||
        ![day, startPeriod, endPeriod].every(Number.isInteger) || day < 0 || day > 7 ||
        startPeriod < 0 || endPeriod < startPeriod || endPeriod > 14) return null;
    const parent: Fragment = { tag: "td", text: "", parent: gridRow, attrs: {
      "data-xqj": String(day), "data-djj": String(startPeriod), rowspan: String(endPeriod - startPeriod + 1),
    } };
    nodes.push(parent);
    if (recommended) {
      if (!row.jxbId && !row.bklxId && !row.text.includes("板块")) return null;
      const attrs: Record<string, string> = { class: "link-kc" };
      for (const [key, value] of Object.entries({ jxb_id: row.jxbId, kch_id: row.kchId, kklxdm: row.kklxdm, bklx_id: row.bklxId })) {
        if (typeof value === "string") attrs["data-" + key] = value;
      }
      nodes.push({ tag: "a", attrs, text: row.text, parent });
    } else {
      const item = { tag: "div", attrs: { class: "timetable_con", jxbmc: String(row.jxbmc ?? "") }, text: row.text, parent };
      nodes.push(item, { tag: "span", attrs: { class: "title" }, text: String(row.title ?? ""), parent: item });
    }
  }
  for (const row of sidebar) {
    if (!record(row) || ![row.jxbId, row.jxbmc, row.status].every(v => v == null || typeof v === "string") ||
        !(row.jxbId || row.jxbmc)) return null;
    nodes.push({ tag: "li", attrs: { right_jxb_id: String(row.jxbId ?? ""), jxbmc: String(row.jxbmc ?? "") },
      text: String(row.status || "已选") });
  }
  const result = parseFragments(nodes, "", fallbackTerm, data.hasWeekdayHeaders === true);
  return result.kind === "timetable" && result.source === data.source ? result : null;
}

function parseFragments(nodes: Fragment[], plainText: string, fallbackTerm: string, weekdays = false): ReturnType<typeof parseJwPaste> {
  const text = nodes[0].text;
  const table = nodes.find(n => n.attrs.id === "tjkbtable");
  const links = nodes.filter(n => n.tag === "a" && has(n, "link-kc") &&
    (!table || closest(n, parent => parent === table)));
  const recommended = links.some(n => n.attrs["data-jxb_id"] || n.attrs["data-bklx_id"] && n.attrs["data-bklx_id"] !== "0")
    || !!table && links.some(n => n.text.includes("板块"));
  const personal = nodes.filter(n => has(n, "timetable_con"));
  const fullName = (n: Fragment) => [n.attrs["data-jxbmc"], n.attrs.jxbmc, n.attrs.title, n.text]
    .map(v => v?.match(section)?.[0]).find(Boolean) ?? "";
  const named = nodes.filter(n => fullName(n));
  const parents = new Set(named.map(n => n.parent));
  const leafNames = named.filter(n => !parents.has(n));
  if (!recommended && !personal.length && !named.length) {
    const codes = previewExtractCourseCodes(plainText);
    if (!codes.length && /星期[一二三四五六日]|\d+[-~]\d+周|板块|试选|海选|本学期选课要求/.test(plainText))
      return { kind: "plain_text_stripped", message: "检测到粘贴的是纯文本，班次信息已丢失。请直接在教务推荐课表网页按 Ctrl/Cmd+A 全选、Ctrl/Cmd+C 复制后直接粘贴到这里（不要经记事本或微信中转）；若浏览器不支持，请切到「按专业载入」。" };
    return { kind: "codes", codes };
  }
  const header = text.match(/(\d{4})\s*[-–—]\s*(\d{4})\s*(?:学年[度]?)?\s*第?\s*([123一二三])\s*学期/);
  const shortHeader = text.match(/\b(20\d{2})-(20\d{2})-([123])\b/);
  const nameTerm = named.length && fullName(named[0]).match(section);
  const idTerm = links.map(n => n.attrs["data-jxb_id"]?.match(/^(20\d{2})(20\d{2})0([123])[A-Z]/i)).find(Boolean);
  const termId = header ? `${header[1]}-${header[2]}_${Number(header[3]) || " 一二三".indexOf(header[3])}`
    : shortHeader ? `${shortHeader[1]}-${shortHeader[2]}_${shortHeader[3]}`
    : nameTerm ? `${nameTerm[1]}_${nameTerm[2]}`
    : idTerm ? `${idTerm[1]}-${idTerm[2]}_${idTerm[3]}`
    : fallbackTerm;
  const phase = text.match(/试选|海选|抢选|补退选|补选|退选|初选/)?.[0] ?? "";
  const entries = new Map<string, Item>();
  const selected = new Map<string, Item>();
  const blocks = new Map<string, BlockPlaceholder>();
  const reasons: string[] = [];
  const hasWeekdayHeaders = weekdays || ["星期一", "星期二", "星期三", "星期四", "星期五"].every(d => text.includes(d));
  if (recommended) {
    if (table?.tag !== "table" || !nodes.some(n => n.tag === "tr" && closest(n, p => p === table))) reasons.push("缺少完整表格");
    const hasPageHeader = Boolean(header || shortHeader || /本学期选课要求|剩余\s*\d+\s*小时/.test(text));
    if (!hasPageHeader) reasons.push("缺少学期页头");
    const days = new Set(nodes.filter(n => n.tag === "td").map(n => n.attrs["data-xqj"]));
    const hasWeekdayCells = ["1", "2", "3", "4", "5"].every(d => days.has(d));
    if (!hasWeekdayHeaders && !hasWeekdayCells) reasons.push("星期列不全");
    for (const n of links) {
      const a = n.attrs;
      const jxbId = a["data-jxb_id"] ?? "";
      const courseName = n.text.trim()
        .replace(/(?:[（(]第?[\d\s,，、至~周-]+[周节](?:[（(][单双]周?[)）])?[)）]\s*)+$/, "")
        .replace(/<板块>/g, "").trim();
      const meetings = meeting(n);
      if (a["data-bklx_id"] && a["data-bklx_id"] !== "0" || n.text.includes("<板块>") || courseName.endsWith("板块")) {
        const pe = courseName.normalize("NFKC").match(/体育\s*\(?([1-4])/);
        for (const { rawWeeks, ...slot } of meetings) {
          const id = `${courseName}:${slot.day}:${slot.startPeriod}`;
          const other = blocks.get(id);
          if (other && other.endPeriod === slot.endPeriod) {
            other.weekMask = (other.weekMask | slot.weekMask) >>> 0;
            other.weeksText = weekRanges(other.weekMask);
          } else {
            blocks.set(id, { id, title: courseName, codePrefix: pe ? "PE00" + pe[1] : "", weeksText: rawWeeks, ...slot });
          }
        }
        if (!meetings.length) reasons.push("板块缺少时段");
        continue;
      }
      const key = jxbId || String(entries.size);
      const entry: Item = entries.get(key) ?? { jxbId, courseName, jxbmc: fullName(n), courseInternalId: a["data-kch_id"], kklxdm: a["data-kklxdm"], meetings: [] as Meeting[] };
      if (!meetings.length) entry.incompleteTime = true;
      entry.meetings.push(...meetings);
      entries.set(key, entry);
    }
  }
  const side = nodes.filter(n => (n.attrs.right_jxb_id || n.attrs["data-jxb_id"]) && !has(n, "link-kc"));
  const stateText = /待筛选|已选上|已选中?|未选上?|已退|落选|选上/;
  const ignoredState = /未选|已退|落选/;

  const rows = recommended ? [...side, ...leafNames] : personal.length ? personal : leafNames;
  for (const n of rows) {
    if (recommended && closest(n, x => x === table || has(x, "link-kc"))) continue;
    // A personal timetable row can contain several independent weekday cells.
    // Only associate sibling status fields inside a single sidebar record.
    const row = recommended
      ? closest(n, x => /^(tr|li)$/.test(x.tag))
        ?? closest(n, x => stateText.test(x.text) && !x.text.includes("选课信息") &&
          (x.tag === "div" || !!x.attrs.right_jxb_id || !!x.attrs["data-jxb_id"]))
        ?? closest(n, x => !!x.attrs.right_jxb_id || !!x.attrs["data-jxb_id"]) ?? n
      : n;
    const idNode = side.includes(n) ? n : side.find(x => closest(x, p => p === row));
    const jxbId = idNode?.attrs.right_jxb_id || idNode?.attrs["data-jxb_id"] || "";
    const jxbmc = fullName(n) || fullName(row) || fullName(leafNames.find(x => closest(x, p => p === row)) ?? n);
    const status = row.text.match(stateText)?.[0];
    if (recommended && (!status && !idNode?.attrs.right_jxb_id && !/选课信息|已选/.test(text) || ignoredState.test(status ?? ""))) continue;
    const title = nodes.find(x => has(x, "title") && closest(x, p => p === row));
    const courseName = title?.text.replace(/[◇◆]/g, "").trim() ?? "";
    const key = jxbId || jxbmc || `missing-${selected.size}`;
    if (recommended && selected.has(key)) continue;
    const item: Item = selected.get(key) ?? { jxbId, jxbmc, courseName, meetings: [] as Meeting[], statusLabel: status ?? "已选" };
    const times = meeting(n);
    if (!recommended && !times.length) item.incompleteTime = true;
    item.meetings.push(...times);
    selected.set(key, item);
    if (!recommended) entries.set(key, item);
  }
  return { kind: "timetable", source: recommended ? "recommended_selection_grid" : "personal_timetable",
    termId, phase, hasWeekdayHeaders: recommended ? undefined : hasWeekdayHeaders, entries: [...entries.values()], selected: [...selected.values()], blocks: [...blocks.values()],
    isPartialCopy: !!reasons.length, partialReason: [...new Set(reasons)].join("、") };
}

function position(s: Meeting | TimeSlot) {
  return [s.day, s.startPeriod, s.endPeriod].join("-");
}

function resolveMeetings(list: Meeting[], slots: TimeSlot[]): TimeSlot[] | null {
  if (!list.length) return null;
  const groups = new Map<string, Meeting[]>();
  for (const m of list) {
    const group = groups.get(position(m)) ?? [];
    group.push(m);
    groups.set(position(m), group);
  }
  // Eliminate unchanged positions first, independent of the order of grid cells.
  const remaining = slots.filter(s => !groups.has(position(s)));
  const result: TimeSlot[] = [];
  for (const [key, group] of groups) {
    const { day, startPeriod, endPeriod } = group[0];
    const explicit = group.filter(m => m.rawWeeks);
    let weekMask = 0;
    let weeksText = "";
    if (explicit.length) {
      for (const m of explicit) weekMask = (weekMask | m.weekMask) >>> 0;
      weeksText = explicit.find(m => m.weekMask === weekMask)?.rawWeeks ?? "";
    } else {
      const same = slots.filter(s => position(s) === key);
      const possible = same.length ? same : remaining.length ? remaining : slots;
      if (!same.length && new Set(possible.map(s => s.weekMask)).size > 1) return null;
      for (const s of possible) weekMask = (weekMask | s.weekMask) >>> 0;
      // An unlabeled cell with no reference has no reliable week range.
      if (!possible.length) return null;
      weeksText = possible.find(s => s.weekMask === weekMask)?.weeksText ?? "";
    }
    if (!weekMask) return null;
    result.push({ day, startPeriod, endPeriod, weekMask, weeksText, location: "" });
  }
  return result;
}

export function matchJwPasteWithCatalog(parsed: Timetable, lessons: CatalogLesson[], current?: WatchlistSchedulePayload): JwImportPreview {
  const termId = parsed.termId || current?.termId || lessons[0]?.termId || "";
  const byId = new Map<string, CatalogLesson>();
  const byName = new Map<string, CatalogLesson | null>();
  for (const lesson of applyToLessons(termId, lessons)) {
    if (!termId || lesson.termId !== termId) continue;
    byId.set(lesson.jxbId, lesson);
    if (lesson.jxbmc) byName.set(lesson.jxbmc, byName.has(lesson.jxbmc) ? null : lesson);
  }
  const courses = new Map<string, JwCourse>();
  const selected = new Map<string, JwSelection>();
  const unmatched = new Set<string>();
  const meetings = new Map<string, Meeting[]>();
  const incomplete = new Set<string>();
  const grid = new Set(parsed.entries);
  const seen = new Set<string>();
  for (const item of new Set([...parsed.entries, ...parsed.selected])) {
    const lesson = byId.get(item.jxbId) ?? byName.get(item.jxbmc);
    if (!lesson) {
      unmatched.add([item.courseName, item.jxbId, item.jxbmc].filter(Boolean).join(" ") || "缺少教学班名称");
      continue;
    }
    if (!parsed.isPartialCopy && (grid.has(item) || parsed.source === "personal_timetable")) {
      if (item.incompleteTime) incomplete.add(lesson.jxbId);
      const list = meetings.get(lesson.jxbId) ?? [];
      list.push(...item.meetings);
      meetings.set(lesson.jxbId, list);
    }
    const { code, jxbId } = lesson;
    const course = courses.get(code) ?? { code, courseName: lesson.name, recommendedJxbIds: [] as string[], matchedLessonCount: 0 };
    if (!seen.has(jxbId)) course.matchedLessonCount++;
    seen.add(jxbId);
    if (item.statusLabel) selected.set(jxbId, { code, jxbId, statusLabel: item.statusLabel });
    else if (!course.recommendedJxbIds.includes(jxbId)) course.recommendedJxbIds.push(jxbId);
    courses.set(code, course);
  }
  const timeDiffs: JwTimeDiff[] = [];
  const skippedTimes: string[] = [];
  for (const [jxbId, list] of meetings) {
    const lesson = byId.get(jxbId)!;
    const slots = lesson.timeSlots;
    const newSlots = resolveMeetings(list, slots);
    const partialPersonal = parsed.source === "personal_timetable" && !parsed.hasWeekdayHeaders &&
      new Set(list.map(position)).size < new Set(slots.map(position)).size;
    if (!newSlots || incomplete.has(jxbId) || partialPersonal) {
      skippedTimes.push(lesson.jxbmc || jxbId);
      continue;
    }
    if (slotsSignature(newSlots) === slotsSignature(slots)) continue;
    timeDiffs.push({
      ...(lesson.timeOverridden ? { previousOverride: slotsSignature(slots) } : {}),
      ...(lesson.catalogTime && slotsSignature(lesson.catalogTime.timeSlots) === slotsSignature(newSlots)
        ? { restoreCatalog: true } : {}),
      code: lesson.code, courseName: lesson.name, jxbId: lesson.jxbId, jxbmc: lesson.jxbmc,
      teacher: lesson.mainTeacher || lesson.teachers || "待定教师",
      oldScheduleText: lesson.scheduleText || formatSlotsScheduleText(slots) || "时间待定",
      newScheduleText: formatSlotsScheduleText(newSlots), newSlots,
    });
  }
  const existing = new Map(current?.entries.map(e => [e.code, e.pickedJxbId]));
  const courseNamesByCode: Record<string, string> = {};
  for (const e of current?.entries ?? []) {
    if (e.courseName) courseNamesByCode[e.code] = e.courseName;
  }
  for (const c of courses.values()) {
    if (c.courseName) courseNamesByCode[c.code] = c.courseName;
  }
  const matchedCourses = [...courses.values()];
  const selectedFromJw = [...selected.values()];
  const toCalibrateCourses = matchedCourses.filter(c => existing.has(c.code) && c.recommendedJxbIds.length);
  return {
    termId, termLabel: termId ? termId.replace("_", " 第") + "学期" : "当前学期", phase: parsed.phase, source: parsed.source,
    sourceLabel: parsed.source === "personal_timetable" ? "个人课表" : "推荐课表",
    isPartialCopy: parsed.isPartialCopy, partialReason: parsed.partialReason,
    timeDiffs, skippedTimes, blocks: parsed.blocks, matchedCourses, selectedFromJw, unmatchedItems: [...unmatched],
    toAddCourses: matchedCourses.filter(c => !existing.has(c.code)), toCalibrateCourses,
    keptExistingCourses: [...existing.keys()].filter(code => !courses.has(code)),
    outOfRecommendationPicks: toCalibrateCourses.filter(c => existing.get(c.code) && !c.recommendedJxbIds.includes(existing.get(c.code)!)).map(c => c.code),
    autoPickPreview: selectedFromJw.filter((s, i) => !existing.get(s.code) && selectedFromJw.findIndex(x => x.code === s.code) === i),
    preservedPicks: selectedFromJw.filter(s => existing.get(s.code) && existing.get(s.code) !== s.jxbId).map(s => s.code),
    courseNamesByCode,
  };
}

export type JwImportNotice = { tone: "ok" | "warn" | "bad"; text: string };

export function jwImportNotice(fresh: boolean, added: number, calibrated?: number | "failed" | "stale"): JwImportNotice {
  const plan = fresh ? "已新建教务课表方案（" + added + " 门课）。"
    : added ? "已同步教务课表（新增 " + added + " 门课），原有选班与排序已保留。"
    : "已同步当前方案，原有选班与排序已保留。";
  if (calibrated === "stale") return { tone: "warn", text: plan + "预览后时间有变动，已保留最新校准。请重新粘贴核对。" };
  if (calibrated === "failed") return { tone: "warn", text: plan + "时间校准保存失败。请检查本地存储空间后重新粘贴。" };
  return { tone: "ok", text: plan + (calibrated ? "已按教务校准 " + calibrated + " 个教学班的时间。" : "") };
}

export function withRatingResult(notice: JwImportNotice | null, result: JwImportNotice): JwImportNotice {
  if (!notice) return result;
  return { tone: result.tone === "ok" ? notice.tone : result.tone, text: notice.text + " " + result.text };
}

export function jwPlanName(preview: JwImportPreview, plans: { name: string }[]) {
  const base = `教务${preview.sourceLabel}（${preview.termLabel}）`;
  let name = base;
  for (let i = 2; plans.some(p => p.name === name); i++) name = base + " " + i;
  return name;
}

export function mergeJwBlocks(old: BlockPlaceholder[] = [], incoming: BlockPlaceholder[]) {
  const result = [...old];
  for (const block of incoming) {
    const index = result.findIndex(b => b.id === block.id || b.title === block.title && b.day === block.day && b.startPeriod === block.startPeriod);
    if (index < 0) result.push(block);
    else result[index] = block;
  }
  return result;
}
