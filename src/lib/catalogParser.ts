import type { CatalogLesson, TimeSlot } from "../types/ipc.ts";

const DAY_CHAR: Record<string, number> = {
  一: 1,
  二: 2,
  三: 3,
  四: 4,
  五: 5,
  六: 6,
  日: 7,
  天: 7,
  "1": 1,
  "2": 2,
  "3": 3,
  "4": 4,
  "5": 5,
  "6": 6,
  "7": 7,
};

const weekMaskCache = new Map<string, number | null>();
const descriptionSlotCache = new Map<string, TimeSlot[]>();

export function parseWeekMask(weeksText: string): number | null {
  const cached = weekMaskCache.get(weeksText);
  if (cached !== undefined) return cached;
  let mask = 0;
  for (const range of weeksText.replace(/\s/g, "").split(/[,，、]/)) {
    const match = range.match(/^第?(\d{1,2})周?(?:[-~至到]第?(\d{1,2})周?)?(?:\(([单双])周?\)|([单双]))?周?$/);
    if (!match) {
      if (weekMaskCache.size < 4096) weekMaskCache.set(weeksText, null);
      return null;
    }
    const start = Number(match[1]);
    const end = Number(match[2] ?? match[1]);
    if (start < 1 || end < start || end > 32) {
      if (weekMaskCache.size < 4096) weekMaskCache.set(weeksText, null);
      return null;
    }
    const parity = match[3] ?? match[4];
    for (let week = start; week <= end; week++) {
      if (!parity || (week % 2 === 1) === (parity === "单")) mask |= 1 << (week - 1);
    }
  }
  const result = mask >>> 0;
  if (weekMaskCache.size < 4096) weekMaskCache.set(weeksText, result);
  return result;
}

const segments = /[;；\n]/;
const range = /^第?(\d{1,2})(?:[-~至到]第?(\d{1,2}))?节?$/;
const schedule = /(?:星期|礼拜|周)([一二三四五六日天1-7])([第0-9至到~节,、-]+节)(?:\{([^}]*)\}|\(((?:[^()]|\([单双]周?\))*)\))?/g;

function unsigned(value: unknown, max = 0xffffffff): number | null {
  if (value == null || !/^\d+$/.test(String(value).trim())) return null;
  const number = Number(value);
  return number <= max ? number : null;
}

function parseScheduleText(text: string, jxdd: string, cdmc: string, day: number | null,
  periods: number | null, weeks: number | null): TimeSlot[] {
  const slots: TimeSlot[] = [];
  const locations = jxdd.split(segments);
  const parts = text.split(segments);
  const aligned = locations.length === parts.length;
  const rooms = cdmc.split(segments);
  const location = (i: number) =>
    (aligned ? locations[i]?.trim() : "") || (rooms.length === 1 ? rooms[0] : rooms.length === parts.length ? rooms[i] : "").trim();
  let incomplete = false;
  for (const [i, segment] of parts.entries()) {
    const normalized = segment.normalize("NFKC").replace(/\s/g, "").replace(/[–—−]/g, "-").replace(/〜/g, "~");
    if (!normalized) continue;
    const matches = [...normalized.matchAll(schedule)];
    if (matches.map(m => m[0]).join("") !== normalized) incomplete = true;
    for (const match of matches) {
      const weeksText = match[3] ?? match[4] ?? "";
      const parsedWeeks = parseWeekMask(weeksText);
      if (weeksText && parsedWeeks === null) incomplete = true;
      for (const part of match[2].split(/[,、]/)) {
        const bounds = part.match(range);
        const startPeriod = Number(bounds?.[1]);
        const endPeriod = Number(bounds?.[2] ?? startPeriod);
        if (!bounds || startPeriod < 1 || endPeriod < startPeriod || endPeriod > 14) {
          incomplete = true;
          continue;
        }
        slots.push({ day: DAY_CHAR[match[1]], startPeriod, endPeriod, weeksText,
          weekMask: parsedWeeks ?? weeks ?? 0xffff, location: location(i) });
      }
    }
  }
  if (!aligned && slots.length === locations.length && slots.length > 1) {
    slots.forEach((slot, i) => { slot.location = locations[i].trim() || slot.location; });
  }
  if ((incomplete || !slots.length) && day && day <= 7 && periods) {
    // Only add weeks and periods not already accounted for by the readable segments.
    let previous: TimeSlot | undefined;
    for (let p = 1; p <= 14; p++) {
      if (!(periods & (1 << (p - 1)))) continue;
      let missing = weeks ?? 0xffff;
      for (const s of slots) {
        if (s.day === day && p >= s.startPeriod && p <= s.endPeriod) missing &= ~s.weekMask;
      }
      missing >>>= 0;
      if (!missing) continue;
      if (previous && previous.endPeriod === p - 1 && previous.weekMask === missing) {
        previous.endPeriod = p;
      } else {
        previous = { day, startPeriod: p, endPeriod: p, weekMask: missing, weeksText: "", location: location(0) };
        slots.push(previous);
      }
    }
  }
  return slots;
}

export function repairTeacherName(name: string): string {
  // Course+ ships this spelling with replacement question marks.
  return name.replace(/Miko[？?]aj[？?]Bojańczyk/g, "Mikołaj Bojańczyk");
}

type CatalogRow = Record<string, unknown>;

function slotSignature(slots: TimeSlot[]): string {
  if (slots.length === 0) return "";
  let key = "";
  for (let i = 0; i < slots.length; i++) {
    const s = slots[i];
    if (i > 0) key += "|";
    key += `${s.day},${s.startPeriod},${s.endPeriod},${s.weekMask},${s.weeksText},${s.location}`;
  }
  return key;
}

// sksj describes the class as a whole. Only the numeric fields identify which
// meeting cdmc belongs to. jxdd can omit empty rooms and lose alignment.
function classSlots(rows: CatalogRow[]): TimeSlot[] {
  const exact: TimeSlot[] = [];
  const descriptions = new Map<string, TimeSlot[]>();
  for (const row of rows) {
    const day = unsigned(row.xqj, 7);
    const periods = unsigned(row.jc);
    const weeks = unsigned(row.zcd);
    const room = String(row.cdmc ?? "").trim();
    const places = String(row.jxdd ?? "").split(segments).map(v => v.trim());
    const unique = [...new Set(places.filter(Boolean))];
    const hasMasks = !!(day && periods && (periods & 0x3fff) && weeks);
    if (hasMasks) {
      const aligned = !room && unique.length > 1
        ? parseScheduleText(String(row.sksj ?? ""), String(row.jxdd), "", null, periods, weeks) : [];
      let prev: TimeSlot | undefined;
      for (let p = 1; p <= 14; p++) {
        if (!(periods & (1 << (p - 1)))) continue;
        const rooms = new Set(aligned.filter(s => s.day === day && s.startPeriod <= p &&
          s.endPeriod >= p && (s.weekMask & weeks) !== 0).map(s => s.location));
        const location = room || (unique.length === 1 ? unique[0] : rooms.size === 1 ? [...rooms][0] : "");
        if (prev && prev.endPeriod === p - 1 && prev.location === location) {
          prev.endPeriod = p;
        } else {
          prev = { day, startPeriod: p, endPeriod: p, weekMask: weeks, weeksText: "", location };
          exact.push(prev);
        }
      }
      // Merge duplicate day/period/location records if multiple rows describe the same meeting
      if (exact.length > 1) {
        const merged: TimeSlot[] = [];
        for (const slot of exact) {
          const same = merged.find(
            (s) => s.day === slot.day && s.startPeriod === slot.startPeriod &&
              s.endPeriod === slot.endPeriod && s.location === slot.location
          );
          if (same) same.weekMask = (same.weekMask | slot.weekMask) >>> 0;
          else merged.push(slot);
        }
        exact.length = 0;
        exact.push(...merged);
      }
    }
    const description = String(row.sksj ?? "");
    let slots: TimeSlot[];
    if (hasMasks) {
      const cacheKey = `${description}\0${weeks}`;
      const cached = descriptionSlotCache.get(cacheKey);
      if (cached) {
        slots = cached;
      } else {
        slots = parseScheduleText(description, "", "", null, periods, weeks);
        if (descriptionSlotCache.size < 4096) descriptionSlotCache.set(cacheKey, slots);
      }
    } else {
      slots = parseScheduleText(description, String(row.jxdd ?? ""), room, day, periods, weeks);
    }
    descriptions.set(slotSignature(slots), slots);
  }
  // Retain any readable times that have no corresponding numeric record.
  const result = [...exact];
  for (const slots of descriptions.values()) {
    for (const slot of slots) {
      let previous: TimeSlot | undefined;
      for (let p = slot.startPeriod; p <= slot.endPeriod; p++) {
        let missing = slot.weekMask;
        for (const known of exact) {
          if (known.day !== slot.day || p < known.startPeriod || p > known.endPeriod) continue;
          if (known.weekMask === slot.weekMask) known.weeksText = slot.weeksText;
          missing = slot.weeksText ? missing & ~known.weekMask : 0;
        }
        missing >>>= 0;
        if (!missing) continue;
        if (previous?.endPeriod === p - 1 && previous.weekMask === missing) previous.endPeriod = p;
        else {
          previous = { ...slot, startPeriod: p, endPeriod: p, weekMask: missing,
            weeksText: missing === slot.weekMask ? slot.weeksText : "" };
          result.push(previous);
        }
      }
    }
  }
  return result.filter((slot, i) => !result.some((other, j) =>
    i !== j && slot.day === other.day && slot.location === other.location &&
    other.startPeriod <= slot.startPeriod && other.endPeriod >= slot.endPeriod &&
    ((other.weekMask & slot.weekMask) >>> 0) === slot.weekMask &&
    (j < i || other.startPeriod < slot.startPeriod || other.endPeriod > slot.endPeriod || other.weekMask !== slot.weekMask)));
}

export function parseCatalogRows(rows: CatalogRow[], termId: string): Map<string, CatalogLesson> {
  const groups = new Map<string, { lesson: CatalogLesson; rows: CatalogRow[] }>();
  for (const row of rows) {
    const lesson = lessonMetadata(row, termId);
    if (!lesson) continue;
    const group = groups.get(lesson.jxbId);
    if (group) group.rows.push(row);
    else groups.set(lesson.jxbId, { lesson, rows: [row] });
  }
  const lessons = new Map<string, CatalogLesson>();
  for (const [id, { lesson, rows }] of groups) {
    lesson.timeSlots = classSlots(rows);
    lessons.set(id, lesson);
  }
  return lessons;
}

export function normalizeCatalogLesson(row: CatalogRow, termId: string): CatalogLesson | null {
  const lesson = lessonMetadata(row, termId);
  if (lesson) lesson.timeSlots = classSlots([row]);
  return lesson;
}

function lessonMetadata(row: Record<string, unknown>, termId: string): CatalogLesson | null {
  const code = String(row.kch ?? "").replace(/\s/g, "").replace(/[a-z]/g, c => c.toUpperCase());
  if (!code) return null;
  const jxdd = String(row.jxdd ?? "").trim();
  const cdmc = String(row.cdmc ?? "").trim();
  const location = jxdd || cdmc;
  const scheduleText = String(row.sksj ?? "").trim();
  const jxbmc = String(row.jxbmc ?? "").trim();
  const rawMainTeacher = String(row.zjs ?? "").trim();
  const day = unsigned(row.xqj, 255);
  const periods = unsigned(row.jc);
  const weeks = unsigned(row.zcd);
  const jxbId = String(row.jxb_id ?? "").trim() || "class:" + JSON.stringify([
    termId, code, jxbmc, rawMainTeacher, String(row.jszc ?? "").trim(), scheduleText,
    day, periods, weeks, location,
  ]);

  return {
    termId,
    jxbId,
    jxbmc,
    code,
    name: String(row.kcmc || code).trim(),
    credit: Number(row.xf || 0) || 0,
    department: String(row.kkxy || "").trim(),
    mainTeacher: repairTeacherName(rawMainTeacher),
    mainTeacherId: unsigned(row.main_teacher_id),
    mainTeacherCode: String(row.zjsgh ?? "").trim(),
    teachers: repairTeacherName(String(row.jszc || rawMainTeacher).trim()),
    scheduleText,
    timeSlots: [],
    location,
    campus: String(row.xqmc || "").trim(),
    jxbzc: String(row.jxbzc || "").trim(),
    courseNature: String(row.kcxzmc || "").trim(),
    note: String(row.xkbz || "").trim(),
    enrolledCount: Number(row.xkrs || 0) || 0,
    capacity: Number(row.jxbrs || 0) || 0,
  };
}
