import type {
  CatalogLesson,
  OfferedClassView,
  ScheduleCourseEntry,
  TimeSlot,
} from "@/types/ipc";

export interface CompactSlot {
  d: number; // 1..7
  s: number; // startPeriod 1..14
  e: number; // endPeriod 1..14
  w: number; // weekMask
}

export interface BuddySchedulePayload {
  v: 1;
  name: string;
  termId: string;
  slots: CompactSlot[];
}

export interface AutoSchedulePreferences {
  avoidEarly8: boolean;
  preferFreeHalfDay: boolean;
  preferHighScore: boolean;
  avoidLongStreak: boolean;
}

export interface GeneratedSchedulePlan {
  id: string;
  picks: Array<{
    code: string;
    courseName: string;
    credit: number;
    offered: OfferedClassView;
  }>;
  totalCredits: number;
  early8Count: number;
  freeHalfDays: number;
  avgScore: number | null;
  scoredCount: number;
  compositeRank: number;
}

export function isPeCourse(input: {
  code?: string;
  name?: string;
  department?: string;
  courseNature?: string;
}): boolean {
  const code = (input.code || "").toUpperCase();
  const name = input.name || "";
  const dept = input.department || "";
  return (
    code.startsWith("PE") ||
    code.startsWith("TH") && name.includes("体育") ||
    name.includes("体育") ||
    dept.includes("体育")
  );
}

export function slotsOverlap(
  a: { day: number; startPeriod: number; endPeriod: number; weekMask: number },
  b: { day: number; startPeriod: number; endPeriod: number; weekMask: number }
): boolean {
  if (a.day !== b.day) return false;
  if (a.endPeriod < b.startPeriod || b.endPeriod < a.startPeriod) return false;
  if (a.weekMask !== 0 && b.weekMask !== 0 && (a.weekMask & b.weekMask) === 0) {
    return false;
  }
  return true;
}

export function lessonConflictsWithSlots(
  lesson: CatalogLesson,
  occupied: Array<{ day: number; startPeriod: number; endPeriod: number; weekMask: number }>,
  exemptPe = true
): boolean {
  if (exemptPe && isPeCourse(lesson)) return false;
  if (lesson.timeSlots.length === 0) return false;
  for (const s of lesson.timeSlots) {
    for (const occ of occupied) {
      if (slotsOverlap(s, occ)) return true;
    }
  }
  return false;
}

export function collectOccupiedSlots(
  entries: ScheduleCourseEntry[],
  exemptPe = true
): TimeSlot[] {
  const result: TimeSlot[] = [];
  for (const entry of entries) {
    if (
      exemptPe &&
      isPeCourse({
        code: entry.code,
        name: entry.courseName,
        department: entry.department,
        courseNature: entry.courseNature,
      })
    ) {
      continue;
    }
    const picked = entry.offeredClasses.find((c) => c.picked);
    if (picked) {
      result.push(...picked.lesson.timeSlots);
      continue;
    }
    // Also treat fixed single-slot required courses as occupied
    const withSlots = entry.offeredClasses.filter((c) => c.lesson.timeSlots.length > 0);
    if (withSlots.length > 0) {
      const patterns = new Set(
        withSlots.map((c) =>
          c.lesson.timeSlots
            .map((s) => `${s.day}-${s.startPeriod}-${s.endPeriod}`)
            .sort()
            .join("|")
        )
      );
      if (patterns.size === 1) {
        result.push(...withSlots[0].lesson.timeSlots);
      }
    }
  }
  return result;
}

/**
 * Automatic non-conflicting timetable generator (backtracking with pruning).
 * Generates up to `maxResults` ranked schedules.
 */
export function generateAutoSchedules(
  entries: ScheduleCourseEntry[],
  selectedCodes: Set<string>,
  prefs: AutoSchedulePreferences,
  maxResults = 5
): GeneratedSchedulePlan[] {
  // Initialize occupied slots with already-picked classes NOT in selectedCodes so new plans never clash with kept classes
  const fixedOccupiedSlots: TimeSlot[] = [];
  for (const e of entries) {
    if (selectedCodes.has(e.code)) continue;
    if (
      isPeCourse({
        code: e.code,
        name: e.courseName,
        department: e.department,
        courseNature: e.courseNature,
      })
    ) {
      continue;
    }
    const picked = e.offeredClasses.find((c) => c.picked);
    if (picked) {
      fixedOccupiedSlots.push(...picked.lesson.timeSlots);
    }
  }

  const activeEntries = entries
    .filter((e) => selectedCodes.has(e.code) && e.offeredClasses.length > 0)
    .map((e) => {
      const peExempt = isPeCourse({
        code: e.code,
        name: e.courseName,
        department: e.department,
        courseNature: e.courseNature,
      });
      // Filter out classes that already clash with kept picked classes BEFORE capping candidates
      const viable = peExempt
        ? e.offeredClasses
        : e.offeredClasses.filter(
            (c) =>
              c.lesson.timeSlots.length === 0 ||
              !c.lesson.timeSlots.some((s) =>
                fixedOccupiedSlots.some((occ) => slotsOverlap(s, occ))
              )
          );
      const sorted = [...viable].sort((a, b) => {
        if (a.picked !== b.picked) return a.picked ? -1 : 1;
        const sa = a.matchedCourse?.rating.score ?? 0;
        const sb = b.matchedCourse?.rating.score ?? 0;
        if (sb !== sa) return sb - sa;
        return (b.matchedCourse?.rating.count ?? 0) - (a.matchedCourse?.rating.count ?? 0);
      });
      // Deduplicate identical time-slot patterns, keeping highest-rated teacher per slot pattern
      const byPattern = new Map<string, OfferedClassView>();
      for (const c of sorted) {
        const key =
          c.lesson.timeSlots
            .map((s) => `${s.day}-${s.startPeriod}-${s.endPeriod}-${s.weekMask}`)
            .sort()
            .join("|") || c.lesson.jxbId;
        if (!byPattern.has(key)) {
          byPattern.set(key, c);
        }
      }
      return {
        entry: e,
        candidates: Array.from(byPattern.values()).slice(0, 12),
        peExempt,
      };
    })
    // Order by fewest candidates first for fast backtracking pruning
    .sort((a, b) => a.candidates.length - b.candidates.length);

  if (activeEntries.length === 0 || activeEntries.some((a) => a.candidates.length === 0)) {
    return [];
  }

  const solutions: Array<Array<{ entry: ScheduleCourseEntry; offered: OfferedClassView }>> = [];
  const chosen: Array<{ entry: ScheduleCourseEntry; offered: OfferedClassView }> = [];
  const occupiedSlots: TimeSlot[] = [...fixedOccupiedSlots];
  let exploredNodes = 0;
  const MAX_NODES = 12000;
  const MAX_RAW_SOLUTIONS = 80;

  function dfs(idx: number) {
    if (solutions.length >= MAX_RAW_SOLUTIONS || exploredNodes >= MAX_NODES) return;
    if (idx === activeEntries.length) {
      solutions.push([...chosen]);
      return;
    }
    const { entry, candidates, peExempt } = activeEntries[idx];
    for (const cand of candidates) {
      exploredNodes += 1;
      if (exploredNodes >= MAX_NODES) return;

      const slots = cand.lesson.timeSlots;
      let clash = false;
      if (!peExempt && slots.length > 0) {
        for (const s of slots) {
          for (const occ of occupiedSlots) {
            if (slotsOverlap(s, occ)) {
              clash = true;
              break;
            }
          }
          if (clash) break;
        }
      }
      if (clash) continue;

      chosen.push({ entry, offered: cand });
      const prevLen = occupiedSlots.length;
      if (!peExempt) {
        occupiedSlots.push(...slots);
      }
      dfs(idx + 1);
      occupiedSlots.length = prevLen;
      chosen.pop();
    }
  }

  dfs(0);

  const scored: GeneratedSchedulePlan[] = solutions.map((sol, idx) => {
    let early8Count = 0;
    let totalCredits = 0;
    let scoreSum = 0;
    let scoredCount = 0;
    let longStreakPenalty = 0;

    // Track morning (1-5) and afternoon (6-10) occupancy Mon..Fri
    const halfDayBusy = new Set<string>();
    const dayPeriods: Record<number, Set<number>> = { 1: new Set(), 2: new Set(), 3: new Set(), 4: new Set(), 5: new Set() };

    for (const item of sol) {
      totalCredits += item.entry.credit || item.offered.lesson.credit || 0;
      const sc = item.offered.matchedCourse?.rating.score ?? 0;
      const cnt = item.offered.matchedCourse?.rating.count ?? 0;
      if (cnt > 0 && sc > 0) {
        scoreSum += sc;
        scoredCount += 1;
      }
      for (const s of item.offered.lesson.timeSlots) {
        if (s.startPeriod <= 2) early8Count += 1;
        if (s.day >= 1 && s.day <= 5) {
          if (s.startPeriod <= 5) halfDayBusy.add(`${s.day}-am`);
          if (s.endPeriod >= 6 && s.startPeriod <= 10) halfDayBusy.add(`${s.day}-pm`);
          for (let p = s.startPeriod; p <= s.endPeriod; p++) {
            dayPeriods[s.day].add(p);
          }
        }
      }
    }

    // Count max consecutive classes >= 4
    for (let d = 1; d <= 5; d++) {
      let streak = 0;
      for (let p = 1; p <= 13; p++) {
        if (dayPeriods[d].has(p)) {
          streak += 1;
          if (streak >= 4) longStreakPenalty += 1;
        } else {
          streak = 0;
        }
      }
    }

    const freeHalfDays = 10 - halfDayBusy.size;
    const avgScore = scoredCount > 0 ? scoreSum / scoredCount : null;

    let rank = 100;
    if (prefs.avoidEarly8) rank -= early8Count * 14;
    if (prefs.preferFreeHalfDay) rank += freeHalfDays * 6;
    if (prefs.preferHighScore && avgScore !== null) rank += avgScore * 12;
    if (prefs.avoidLongStreak) rank -= longStreakPenalty * 8;

    return {
      id: `plan-${idx}-${sol.map((s) => s.offered.lesson.jxbId).join("_")}`,
      picks: sol.map((s) => ({
        code: s.entry.code,
        courseName: s.entry.courseName || s.entry.code,
        credit: s.entry.credit || s.offered.lesson.credit || 0,
        offered: s.offered,
      })),
      totalCredits,
      early8Count,
      freeHalfDays,
      avgScore,
      scoredCount,
      compositeRank: rank,
    };
  });

  scored.sort((a, b) => b.compositeRank - a.compositeRank);

  // Deduplicate plans with identical jxbId set
  const unique: GeneratedSchedulePlan[] = [];
  const seen = new Set<string>();
  for (const plan of scored) {
    const key = plan.picks
      .map((p) => `${p.code}:${p.offered.lesson.jxbId}`)
      .sort()
      .join("|");
    if (!seen.has(key)) {
      seen.add(key);
      unique.push(plan);
      if (unique.length >= maxResults) break;
    }
  }
  return unique;
}

// ---------- Buddy Schedule Share (100% Client-side, Zero Server Load) ----------

function toBase64Url(str: string): string {
  const bytes = new TextEncoder().encode(str);
  let binary = "";
  for (const b of bytes) binary += String.fromCharCode(b);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function fromBase64Url(b64: string): string {
  const norm = b64.replace(/-/g, "+").replace(/_/g, "/");
  const pad = norm.length % 4 === 0 ? "" : "=".repeat(4 - (norm.length % 4));
  const binary = atob(norm + pad);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return new TextDecoder().decode(bytes);
}

export function encodeBuddySchedule(
  name: string,
  termId: string,
  slots: TimeSlot[]
): string {
  // Deduplicate compact slots
  const seen = new Set<string>();
  const compact: CompactSlot[] = [];
  for (const s of slots) {
    const k = `${s.day}-${s.startPeriod}-${s.endPeriod}-${s.weekMask}`;
    if (seen.has(k)) continue;
    seen.add(k);
    compact.push({ d: s.day, s: s.startPeriod, e: s.endPeriod, w: s.weekMask });
  }
  const payload: BuddySchedulePayload = {
    v: 1,
    name: name.trim().slice(0, 16) || "搭子",
    termId,
    slots: compact,
  };
  return `YK1:${toBase64Url(JSON.stringify(payload))}`;
}

export function decodeBuddySchedule(raw: string): BuddySchedulePayload | null {
  try {
    const trimmed = raw.trim();
    const match = trimmed.match(/YK1:([A-Za-z0-9_-]+)/);
    const token = match ? match[1] : trimmed.replace(/^#?buddy=/, "");
    if (!token) return null;
    const parsed = JSON.parse(fromBase64Url(token)) as BuddySchedulePayload;
    if (!parsed || parsed.v !== 1 || !Array.isArray(parsed.slots)) return null;
    return {
      v: 1,
      name: String(parsed.name || "搭子").slice(0, 16),
      termId: String(parsed.termId || ""),
      slots: parsed.slots
        .filter(
          (s) =>
            typeof s.d === "number" &&
            typeof s.s === "number" &&
            typeof s.e === "number" &&
            s.d >= 1 &&
            s.d <= 7 &&
            s.s >= 1 &&
            s.e <= 14
        )
        .map((s) => ({
          d: s.d,
          s: s.s,
          e: s.e,
          w: typeof s.w === "number" ? s.w : 0,
        })),
    };
  } catch {
    return null;
  }
}

export interface FreeWindowBlock {
  day: number;
  label: string;
  startPeriod: number;
  endPeriod: number;
}

const TIME_WINDOWS: Array<{ label: string; startPeriod: number; endPeriod: number }> = [
  { label: "早 1-2 节", startPeriod: 1, endPeriod: 2 },
  { label: "上午 3-5 节", startPeriod: 3, endPeriod: 5 },
  { label: "下午 6-10 节", startPeriod: 6, endPeriod: 10 },
  { label: "晚间 11-13 节", startPeriod: 11, endPeriod: 13 },
];

export function computeSharedFreeWindows(
  mySlots: TimeSlot[],
  buddySlots: CompactSlot[]
): FreeWindowBlock[] {
  const combined = [
    ...mySlots.map((s) => ({
      day: s.day,
      startPeriod: s.startPeriod,
      endPeriod: s.endPeriod,
      weekMask: s.weekMask,
    })),
    ...buddySlots.map((s) => ({
      day: s.d,
      startPeriod: s.s,
      endPeriod: s.e,
      weekMask: s.w,
    })),
  ];

  const free: FreeWindowBlock[] = [];
  for (let day = 1; day <= 5; day++) {
    for (const w of TIME_WINDOWS) {
      const busy = combined.some((occ) =>
        slotsOverlap(
          { day, startPeriod: w.startPeriod, endPeriod: w.endPeriod, weekMask: 0 },
          occ
        )
      );
      if (!busy) {
        free.push({
          day,
          label: w.label,
          startPeriod: w.startPeriod,
          endPeriod: w.endPeriod,
        });
      }
    }
  }
  return free;
}
