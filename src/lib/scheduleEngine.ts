import type {
  CatalogLesson,
  CourseItem,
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

export interface AutoScheduleResult {
  status: "found" | "conflict" | "limited" | "unavailable";
  plans: GeneratedSchedulePlan[];
}

export interface GeneratedSchedulePlan {
  hasUnknownTime: boolean;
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
  const dept = input.department?.trim() ?? "";
  return (
    /^体育(?:系|部|学院)?(?:[（(].*[）)])?$/.test(dept) ||
    !!input.courseNature?.includes("体育") ||
    (dept === "" && !!input.code?.trim().toUpperCase().startsWith("PE"))
  );
}

export function matchLessonTeacher(lesson: CatalogLesson, candidates: CourseItem[]): CourseItem | null {
  const courses = candidates.filter(c => c.code === lesson.code && c.mainTeacher);
  if (lesson.mainTeacherId) {
    return courses.find(c => c.mainTeacher!.id === lesson.mainTeacherId) ?? null;
  }
  if (lesson.mainTeacherCode) {
    const byCode = courses.find(c => c.mainTeacher!.code === lesson.mainTeacherCode);
    if (byCode) return byCode;
  }
  const token = (name: string) => name.normalize("NFKC").trim().replace(/\s+/g, " ").toLowerCase();
  const names = [lesson.mainTeacher, lesson.teachers].join(",").split(/[,，、;；]/).map(token).filter(Boolean);
  for (const name of names) {
    const matches = courses.filter(c => token(c.mainTeacher!.name) === name &&
      (!lesson.mainTeacherCode || !c.mainTeacher!.code));
    if (matches.length && matches.every(c => c.mainTeacher!.id === matches[0].mainTeacher!.id)) return matches[0];
  }
  return null;
}

export function slotsOverlap(
  a: { day: number; startPeriod: number; endPeriod: number; weekMask: number },
  b: { day: number; startPeriod: number; endPeriod: number; weekMask: number }
): boolean {
  if (a.day !== b.day) return false;
  if (a.endPeriod < b.startPeriod || b.endPeriod < a.startPeriod) return false;
  return (a.weekMask & b.weekMask) !== 0;
}

export function isUnrecognizedCourse(entry: ScheduleCourseEntry): boolean {
  return entry.offeredClasses.length === 0 && (!entry.courseName || entry.courseName === entry.code);
}

export type OccupancyBoard = Uint32Array;

export function buildOccupancyBoard(
  occupied: Array<{ day: number; startPeriod: number; endPeriod: number; weekMask: number }>
): OccupancyBoard {
  const board = new Uint32Array(98);
  for (let i = 0; i < occupied.length; i++) {
    const s = occupied[i];
    const mask = s.weekMask >>> 0;
    if (!mask || s.day < 1 || s.day > 7) continue;
    const base = (s.day - 1) * 14;
    const start = s.startPeriod < 1 ? 1 : s.startPeriod;
    const end = s.endPeriod > 14 ? 14 : s.endPeriod;
    for (let p = start; p <= end; p++) {
      board[base + p - 1] = (board[base + p - 1] | mask) >>> 0;
    }
  }
  return board;
}

export function addSlotsToBoard(
  board: OccupancyBoard,
  slots: Array<{ day: number; startPeriod: number; endPeriod: number; weekMask: number }>
): void {
  for (let i = 0; i < slots.length; i++) {
    const s = slots[i];
    const mask = s.weekMask >>> 0;
    if (!mask || s.day < 1 || s.day > 7) continue;
    const base = (s.day - 1) * 14;
    const start = s.startPeriod < 1 ? 1 : s.startPeriod;
    const end = s.endPeriod > 14 ? 14 : s.endPeriod;
    for (let p = start; p <= end; p++) {
      board[base + p - 1] = (board[base + p - 1] | mask) >>> 0;
    }
  }
}

export function lessonConflictsWithBoard(lesson: CatalogLesson, board: OccupancyBoard): boolean {
  const slots = lesson.timeSlots;
  for (let i = 0; i < slots.length; i++) {
    const s = slots[i];
    const mask = s.weekMask >>> 0;
    if (!mask || s.day < 1 || s.day > 7) continue;
    const base = (s.day - 1) * 14;
    const start = s.startPeriod < 1 ? 1 : s.startPeriod;
    const end = s.endPeriod > 14 ? 14 : s.endPeriod;
    for (let p = start; p <= end; p++) {
      if ((board[base + p - 1] & mask) !== 0) return true;
    }
  }
  return false;
}

export function matchesGenedModule(lesson: CatalogLesson, moduleKey: string): boolean {
  const code = lesson.code.toUpperCase();
  const nature = lesson.courseNature || "";
  const isExplicitGened = /(通识|公选|公共选修|新生研讨)/.test(nature);
  if (/必修/.test(nature) && !isExplicitGened) {
    return false;
  }
  const hay = `${nature} ${lesson.department} ${lesson.note} ${lesson.name}`;
  if (moduleKey === "人文学科" || moduleKey === "艺术修养（2022）" || moduleKey === "中华优秀传统文化（2022）") {
    if (!isExplicitGened && /^(CS|SE|EE|ECE|ME|AE|CE|MSE|AI|IS|MATH|PHYS|CHEM|BIO)/.test(code)) {
      return false;
    }
    return (
      /^(ART|HUM|HIST|PHIL|CHIN|LIT|MUS|FL|LA)/.test(code) ||
      /(人文|艺术|历史|哲学|文学|音乐|媒体|艺术设计|工业设计|视觉设计|服装设计|设计思维|建筑美学|影视|外语|语言|文化|审美)/.test(hay)
    );
  }
  if (moduleKey === "社会科学") {
    if (!isExplicitGened && /^(CS|SE|EE|ECE|ME|AE|CE|MSE|AI|IS|MATH|PHYS|CHEM|BIO)/.test(code)) {
      return false;
    }
    return (
      /^(SOC|ECON|LAW|POL|PUB|PSY|BUS|FIN|MGT)/.test(code) ||
      /(社会|经济|法学|法律|政治|心理|管理|金融|国际|传播|凯原|安泰|国务)/.test(hay)
    );
  }
  if (moduleKey === "自然科学") {
    return (
      /^(MATH|PHYS|CHEM|BIO|LIFE|ASTR|GEO|OCEA|STAT)/.test(code) ||
      /(自然|物理|化学|生物|生命|天文|数学|海洋|地球|药学|医学|农生)/.test(hay)
    );
  }
  if (moduleKey === "工程科学与技术") {
    return (
      /^(CS|EE|ME|AE|CE|SE|MSE|AI|IS|ENGR)/.test(code) ||
      /(工程|信息|计算机|电子|机械|材料|航空|船舶|能源|环境|人工智能)/.test(hay)
    );
  }
  return hay.includes(moduleKey);
}

export function lessonConflictsWithSlots(
  lesson: CatalogLesson,
  occupied: Array<{ day: number; startPeriod: number; endPeriod: number; weekMask: number }>
): boolean {
  const slots = lesson.timeSlots;
  if (slots.length === 0 || occupied.length === 0) return false;
  for (let i = 0; i < slots.length; i++) {
    const slot = slots[i];
    for (let j = 0; j < occupied.length; j++) {
      if (slotsOverlap(slot, occupied[j])) return true;
    }
  }
  return false;
}

export function collectOccupiedSlots(entries: ScheduleCourseEntry[]): TimeSlot[] {
  const result: TimeSlot[] = [];
  for (const entry of entries) {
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
            .map((s) => `${s.day}-${s.startPeriod}-${s.endPeriod}-${s.weekMask}`)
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

interface CompiledCandidate {
  offered: OfferedClassView;
  cells: Uint8Array;
  masks: Uint32Array;
  early8: number;
  hasUnknownTime: boolean;
  oddAmMask: number;
  oddPmMask: number;
  evenAmMask: number;
  evenPmMask: number;
  oddDayPeriods: Uint16Array;
  evenDayPeriods: Uint16Array;
}

function compileCandidate(offered: OfferedClassView): CompiledCandidate {
  const cellMap = new Uint32Array(98);
  let nonZero = 0;
  let early8 = 0;
  let oddAmMask = 0;
  let oddPmMask = 0;
  let evenAmMask = 0;
  let evenPmMask = 0;
  const oddDayPeriods = new Uint16Array(7);
  const evenDayPeriods = new Uint16Array(7);

  for (const s of offered.lesson.timeSlots) {
    const mask = s.weekMask >>> 0;
    if (s.startPeriod <= 2) early8 += 1;
    if (s.day >= 1 && s.day <= 7) {
      const dIdx = s.day - 1;
      const base = dIdx * 14;
      const start = s.startPeriod < 1 ? 1 : s.startPeriod;
      const end = s.endPeriod > 14 ? 14 : s.endPeriod;
      if (mask) {
        for (let p = start; p <= end; p++) {
          const idx = base + p - 1;
          if (cellMap[idx] === 0) nonZero++;
          cellMap[idx] = (cellMap[idx] | mask) >>> 0;
        }
      }
      const periodBits = ((1 << (end - start + 1)) - 1) << (start - 1);
      if (mask & 0x55555555) {
        if (s.day <= 5) {
          if (s.startPeriod <= 5) oddAmMask |= 1 << dIdx;
          if (s.endPeriod >= 6 && s.startPeriod <= 10) oddPmMask |= 1 << dIdx;
        }
        oddDayPeriods[dIdx] |= periodBits;
      }
      if (mask & 0xaaaaaaaa) {
        if (s.day <= 5) {
          if (s.startPeriod <= 5) evenAmMask |= 1 << dIdx;
          if (s.endPeriod >= 6 && s.startPeriod <= 10) evenPmMask |= 1 << dIdx;
        }
        evenDayPeriods[dIdx] |= periodBits;
      }
    }
  }

  const cells = new Uint8Array(nonZero);
  const masks = new Uint32Array(nonZero);
  let k = 0;
  for (let i = 0; i < 98; i++) {
    if (cellMap[i] !== 0) {
      cells[k] = i;
      masks[k] = cellMap[i];
      k++;
    }
  }

  return {
    offered,
    cells,
    masks,
    early8,
    hasUnknownTime: offered.lesson.timeSlots.length === 0,
    oddAmMask,
    oddPmMask,
    evenAmMask,
    evenPmMask,
    oddDayPeriods,
    evenDayPeriods,
  };
}

function popcount5(v: number): number {
  let c = 0;
  let x = v & 0x1f;
  while (x) {
    x &= x - 1;
    c++;
  }
  return c;
}

function streakPenaltyForBits(bits: number): number {
  let streak = 0;
  let penalty = 0;
  for (let p = 0; p < 14; p++) {
    if ((bits & (1 << p)) !== 0) {
      streak++;
      if (streak >= 4) penalty += 0.5;
    } else {
      streak = 0;
    }
  }
  return penalty;
}

/**
 * Automatic non-conflicting timetable generator (L1-cache Uint32Array bitmask backtracking).
 * Generates up to `maxResults` ranked schedules.
 */
export function generateAutoSchedules(
  entries: ScheduleCourseEntry[],
  selectedCodes: Set<string>,
  prefs: AutoSchedulePreferences,
  maxResults = 5,
  maxNodes = 12000
): AutoScheduleResult {
  // Initialize L1-cache bitmask board with already-picked classes NOT in selectedCodes
  const kept: Array<{ entry: ScheduleCourseEntry; compiled: CompiledCandidate }> = [];
  const board = new Uint32Array(98);
  for (const e of entries) {
    if (selectedCodes.has(e.code)) continue;
    const picked = e.offeredClasses.find((c) => c.picked);
    if (picked) {
      if (lessonConflictsWithBoard(picked.lesson, board)) return { status: "conflict", plans: [] };
      kept.push({ entry: e, compiled: compileCandidate(picked) });
      addSlotsToBoard(board, picked.lesson.timeSlots);
    }
  }

  const activeEntries = entries
    .filter((e) => selectedCodes.has(e.code) && e.offeredClasses.length > 0)
    .map((e) => {
      const viable = e.offeredClasses.filter(
        (c) => !lessonConflictsWithBoard(c.lesson, board)
      );
      const sorted = [...viable].sort((a, b) => {
        if (a.picked !== b.picked) return a.picked ? -1 : 1;
        const sa = a.matchedCourse?.rating.score ?? 0;
        const sb = b.matchedCourse?.rating.score ?? 0;
        if (sb !== sa) return sb - sa;
        return (b.matchedCourse?.rating.count ?? 0) - (a.matchedCourse?.rating.count ?? 0);
      });
      // Deduplicate identical time-slot patterns, keeping highest-rated teacher per slot pattern
      const byPattern = new Map<string, CompiledCandidate>();
      for (const c of sorted) {
        const key =
          c.lesson.timeSlots
            .map((s) => `${s.day}-${s.startPeriod}-${s.endPeriod}-${s.weekMask}`)
            .sort()
            .join("|") || c.lesson.jxbId;
        if (!byPattern.has(key)) {
          byPattern.set(key, compileCandidate(c));
        }
      }
      return {
        entry: e,
        candidates: Array.from(byPattern.values()),
      };
    })
    .sort((a, b) => a.candidates.length - b.candidates.length);

  if (!selectedCodes.size || activeEntries.length !== selectedCodes.size) {
    return { status: "unavailable", plans: [] };
  }
  if (activeEntries.some((a) => a.candidates.length === 0)) {
    return { status: "conflict", plans: [] };
  }

  const solutions: Array<Array<{ entry: ScheduleCourseEntry; compiled: CompiledCandidate }>> = [];
  const chosen: Array<{ entry: ScheduleCourseEntry; compiled: CompiledCandidate }> = [];
  let exploredNodes = 0;
  let budgetReached = false;
  const MAX_RAW_SOLUTIONS = 80;

  function dfs(idx: number) {
    if (idx === activeEntries.length) {
      solutions.push([...chosen]);
      return;
    }
    const { entry, candidates } = activeEntries[idx];
    for (let ci = 0; ci < candidates.length; ci++) {
      if (solutions.length >= MAX_RAW_SOLUTIONS) return;
      if (exploredNodes >= maxNodes) { budgetReached = true; return; }
      exploredNodes += 1;

      const cand = candidates[ci];
      const cells = cand.cells;
      const masks = cand.masks;
      const len = cells.length;
      let clash = false;
      for (let i = 0; i < len; i++) {
        if ((board[cells[i]] & masks[i]) !== 0) {
          clash = true;
          break;
        }
      }
      if (clash) continue;

      for (let i = 0; i < len; i++) {
        board[cells[i]] = (board[cells[i]] | masks[i]) >>> 0;
      }
      chosen.push({ entry, compiled: cand });
      dfs(idx + 1);
      chosen.pop();
      for (let i = 0; i < len; i++) {
        board[cells[i]] = (board[cells[i]] ^ masks[i]) >>> 0;
      }
    }
  }

  dfs(0);

  // Precompute kept baseline stats once
  let baseEarly8 = 0;
  let baseCredits = 0;
  let baseScoreSum = 0;
  let baseScoredCount = 0;
  let baseUnknownTime = false;
  let baseOddAm = 0;
  let baseOddPm = 0;
  let baseEvenAm = 0;
  let baseEvenPm = 0;
  const baseOddDay = new Uint16Array(7);
  const baseEvenDay = new Uint16Array(7);

  for (const item of kept) {
    const c = item.compiled;
    baseCredits += item.entry.credit || c.offered.lesson.credit || 0;
    const sc = c.offered.matchedCourse?.rating.score ?? 0;
    const cnt = c.offered.matchedCourse?.rating.count ?? 0;
    if (cnt > 0 && sc > 0) {
      baseScoreSum += sc;
      baseScoredCount += 1;
    }
    baseEarly8 += c.early8;
    if (c.hasUnknownTime) baseUnknownTime = true;
    baseOddAm |= c.oddAmMask;
    baseOddPm |= c.oddPmMask;
    baseEvenAm |= c.evenAmMask;
    baseEvenPm |= c.evenPmMask;
    for (let d = 0; d < 7; d++) {
      baseOddDay[d] |= c.oddDayPeriods[d];
      baseEvenDay[d] |= c.evenDayPeriods[d];
    }
  }

  const oddDay = new Uint16Array(7);
  const evenDay = new Uint16Array(7);

  const scored: GeneratedSchedulePlan[] = solutions.map((sol, idx) => {
    let early8Count = baseEarly8;
    let totalCredits = baseCredits;
    let scoreSum = baseScoreSum;
    let scoredCount = baseScoredCount;
    let hasUnknownTime = baseUnknownTime;
    let oddAm = baseOddAm;
    let oddPm = baseOddPm;
    let evenAm = baseEvenAm;
    let evenPm = baseEvenPm;
    oddDay.set(baseOddDay);
    evenDay.set(baseEvenDay);

    for (let i = 0; i < sol.length; i++) {
      const item = sol[i];
      const c = item.compiled;
      totalCredits += item.entry.credit || c.offered.lesson.credit || 0;
      const sc = c.offered.matchedCourse?.rating.score ?? 0;
      const cnt = c.offered.matchedCourse?.rating.count ?? 0;
      if (cnt > 0 && sc > 0) {
        scoreSum += sc;
        scoredCount += 1;
      }
      early8Count += c.early8;
      if (c.hasUnknownTime) hasUnknownTime = true;
      oddAm |= c.oddAmMask;
      oddPm |= c.oddPmMask;
      evenAm |= c.evenAmMask;
      evenPm |= c.evenPmMask;
      for (let d = 0; d < 7; d++) {
        oddDay[d] |= c.oddDayPeriods[d];
        evenDay[d] |= c.evenDayPeriods[d];
      }
    }

    let longStreakPenalty = 0;
    for (let d = 0; d < 7; d++) {
      if (oddDay[d]) longStreakPenalty += streakPenaltyForBits(oddDay[d]);
      if (evenDay[d]) longStreakPenalty += streakPenaltyForBits(evenDay[d]);
    }

    const busyHalfDays = popcount5(oddAm) + popcount5(oddPm) + popcount5(evenAm) + popcount5(evenPm);
    const freeHalfDays = 10 - busyHalfDays / 2;
    const avgScore = scoredCount > 0 ? scoreSum / scoredCount : null;

    let rank = 100;
    if (prefs.avoidEarly8) rank -= early8Count * 14;
    if (prefs.preferFreeHalfDay) rank += freeHalfDays * 6;
    if (prefs.preferHighScore && avgScore !== null) rank += avgScore * 12;
    if (prefs.avoidLongStreak) rank -= longStreakPenalty * 8;

    return {
      id: `plan-${idx}-${sol.map((s) => s.compiled.offered.lesson.jxbId).join("_")}`,
      hasUnknownTime,
      picks: sol.map((s) => ({
        code: s.entry.code,
        courseName: s.entry.courseName || s.entry.code,
        credit: s.entry.credit || s.compiled.offered.lesson.credit || 0,
        offered: s.compiled.offered,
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
  return { status: unique.length ? "found" : budgetReached ? "limited" : "conflict", plans: unique };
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
  const board = buildOccupancyBoard(mySlots);
  for (let i = 0; i < buddySlots.length; i++) {
    const s = buddySlots[i];
    const mask = s.w >>> 0;
    if (!mask || s.d < 1 || s.d > 7) continue;
    const base = (s.d - 1) * 14;
    const start = s.s < 1 ? 1 : s.s;
    const end = s.e > 14 ? 14 : s.e;
    for (let p = start; p <= end; p++) {
      board[base + p - 1] = (board[base + p - 1] | mask) >>> 0;
    }
  }

  const free: FreeWindowBlock[] = [];
  for (let day = 1; day <= 5; day++) {
    const base = (day - 1) * 14;
    for (let wi = 0; wi < TIME_WINDOWS.length; wi++) {
      const w = TIME_WINDOWS[wi];
      let busy = false;
      for (let p = w.startPeriod; p <= w.endPeriod; p++) {
        if ((board[base + p - 1] & 0xffffff) !== 0) {
          busy = true;
          break;
        }
      }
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
