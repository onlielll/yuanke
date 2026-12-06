import { PERIOD_TIMES } from "./timetable.ts";
import type { TimeSlot, WatchlistSchedulePayload } from "@/types/ipc";

const DAY_MS = 86_400_000;
const encoder = new TextEncoder();

export function isTermMonday(value: string) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const date = new Date(value + "T00:00:00Z");
  return date.getUTCDay() === 1 && date.toISOString().slice(0, 10) === value;
}

export function periodTimes(period: number) {
  const start = PERIOD_TIMES[period - 1];
  if (!start) throw new Error("课表里有无法识别的节次，请检查上课时间。");
  const [hour, minute] = start.split(":").map(Number);
  const endMinutes = hour * 60 + minute + 45;
  const end = [Math.floor(endMinutes / 60), endMinutes % 60]
    .map(n => String(n).padStart(2, "0")).join(":");
  return { start, end };
}

function escapeText(value: string) {
  return value.replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, "")
    .replace(/\\/g, "\\\\").replace(/\r\n|\r|\n/g, "\\n")
    .replace(/;/g, "\\;").replace(/,/g, "\\,");
}

// RFC 5545 counts UTF-8 octets, including the leading space on continuation lines.
function fold(line: string) {
  if (encoder.encode(line).length <= 75) return line;
  let result = "";
  let bytes = 0;
  for (const char of line) {
    const length = encoder.encode(char).length;
    if (bytes + length > 75) {
      result += "\r\n ";
      bytes = 1;
    }
    result += char;
    bytes += length;
  }
  return result;
}

function validSlot(slot: TimeSlot) {
  return Number.isInteger(slot.day) && slot.day >= 1 && slot.day <= 7 &&
    Number.isInteger(slot.startPeriod) && Number.isInteger(slot.endPeriod) &&
    slot.startPeriod >= 1 && slot.endPeriod <= 14 && slot.startPeriod <= slot.endPeriod &&
    Number.isInteger(slot.weekMask) && (slot.weekMask >>> 0) !== 0;
}

export function buildCalendar(schedule: WatchlistSchedulePayload, firstDay: string, now = new Date()) {
  const picks = schedule.entries.flatMap(entry => entry.offeredClasses.filter(c => c.picked));
  if (!picks.length) throw new Error("请先在周课表里选定班次，再导出手机日历。");
  if (!isTermMonday(firstDay)) throw new Error("请选择开学第一周的周一。");
  const monday = Date.parse(firstDay + "T00:00:00Z");
  const stamp = now.toISOString().replace(/[-:]/g, "").replace(/\.\d{3}Z$/, "Z");
  const lines = [
    "BEGIN:VCALENDAR", "VERSION:2.0", "PRODID:-//YuanKe//Timetable//ZH-CN", "CALSCALE:GREGORIAN",
    "BEGIN:VTIMEZONE", "TZID:Asia/Shanghai", "BEGIN:STANDARD", "DTSTART:19920101T000000",
    "TZOFFSETFROM:+0800", "TZOFFSETTO:+0800", "TZNAME:CST", "END:STANDARD", "END:VTIMEZONE",
  ];
  let eventCount = 0;
  let unscheduledCount = 0;
  for (const { lesson } of picks) {
    const meetings = new Map<string, { slot: TimeSlot; week: number; rooms: Set<string> }>();
    for (const slot of lesson.timeSlots.filter(validSlot)) {
      for (let week = 1; week <= 32; week++) {
        if (!(slot.weekMask & (1 << (week - 1)))) continue;
        const key = [week, slot.day, slot.startPeriod, slot.endPeriod].join("-");
        const meeting = meetings.get(key) ?? { slot, week, rooms: new Set<string>() };
        const room = slot.location || lesson.location;
        if (room) meeting.rooms.add(room);
        meetings.set(key, meeting);
      }
    }
    if (!meetings.size) unscheduledCount++;
    for (const [key, { slot, week, rooms }] of meetings) {
      const date = new Date(monday + ((week - 1) * 7 + slot.day - 1) * DAY_MS)
        .toISOString().slice(0, 10).replace(/-/g, "");
      const at = (time: string) => date + "T" + time.replace(":", "") + "00";
      const uid = [schedule.termId, lesson.code, lesson.jxbId, key].map(encodeURIComponent).join("/") + "@yuanke";
      const description = [
        `教师：${lesson.teachers || lesson.mainTeacher || "待公布"}`,
        `课号：${lesson.code}`, `第 ${week} 周`,
      ].join("\n");
      lines.push("BEGIN:VEVENT", "UID:" + uid, "DTSTAMP:" + stamp,
        "DTSTART;TZID=Asia/Shanghai:" + at(periodTimes(slot.startPeriod).start),
        "DTEND;TZID=Asia/Shanghai:" + at(periodTimes(slot.endPeriod).end),
        "SUMMARY:" + escapeText(lesson.name || lesson.code),
        "LOCATION:" + escapeText([...rooms].join("、")),
        "DESCRIPTION:" + escapeText(description), "END:VEVENT");
      eventCount++;
    }
  }
  if (!eventCount) throw new Error("已选班次的上课时间还没公布，暂时无法导出日历。");
  lines.push("END:VCALENDAR");
  return { content: lines.map(fold).join("\r\n") + "\r\n", eventCount, unscheduledCount };
}
