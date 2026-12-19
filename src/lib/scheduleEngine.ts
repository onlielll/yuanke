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

export type AutoScheduleOptions = Partial<AutoSchedulePreferences> & {
  groupName?: string | null;
};

export interface AutoSchedulePreferences {
  avoidEvening?: boolean;
  excludeUnknownTime?: boolean;
  avoidEarly8: boolean;
  preferFreeHalfDay: boolean;
  preferHighScore: boolean;
  avoidLongStreak: boolean;
}

export interface AutoScheduleResult {
  reason?: string;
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

const STEM_PREFIX_RE =
  /^(CS|SE|EE|ECE|EI|ICE|IS|AI|ME|AE|CE|MSE|NAOE|BME|MATH|PHY|PHYS|CHEM|BIO|BIOL|LIFE|ECOL|AGRO|STAT|ENVR|ENER|NIS|PE|MARX|TH|MIL|ENGI|ENGR|DATA|ROBOT|AERO|NUCL|MAT|OPT|GEOS|OCEA|AGRI|PHAR|MED|NURS|VETE)/;
const NON_HUMANITIES_KEYWORD_RE =
  /(编程|MATLAB|Python|C\+\+|Java|算法|数据结构|机器学习|深度学习|神经网络|人工智能|编译器|操作系统|数据库|计算机网络|微机原理|嵌入式|单片机|集成电路|电路|模拟电子|数字电子|信号与系统|自动控制|力学|动力学|流体|热力学|电磁|量子|物理|化学|生物|生态|基因|细胞|农业|医学|临床|药理|解剖|船舶|海洋工程|航空|航天|机械|材料|焊接|土木|结构工程|能源|核工程|数学|高等数学|线性代数|概率论|微积分|数理方程|实验|实习|金工|工程图学|制图)/i;

export function matchesGenedModule(lesson: CatalogLesson, moduleKey: string): boolean {
  const code = lesson.code.toUpperCase();
  const nature = lesson.courseNature || "";
  const isExplicitGened = /(通识|公选|公共选修|新生研讨)/.test(nature);
  if (/必修/.test(nature) && !isExplicitGened) {
    return false;
  }
  const hay = `${nature} ${lesson.department} ${lesson.note} ${lesson.name}`;
  const courseNumMatch = code.match(/(\d{4})/);
  const courseNum = courseNumMatch ? Number(courseNumMatch[1]) : 0;
  if (!isExplicitGened && (/\(研\)|（研）|研究生/.test(hay) || courseNum >= 5000)) {
    return false;
  }
  if (moduleKey === "人文学科" || moduleKey === "艺术修养（2022）" || moduleKey === "中华优秀传统文化（2022）") {
    if (STEM_PREFIX_RE.test(code)) return false;
    if (NON_HUMANITIES_KEYWORD_RE.test(lesson.name)) return false;
    return (
      /^(ART|HUM|HIST|PHIL|CHIN|LIT|MUS|FL|LA)/.test(code) ||
      /(人文|艺术|历史|哲学|文学|音乐|媒体|艺术设计|工业设计|视觉设计|服装设计|设计思维|建筑美学|影视|外语|英语|法语|德语|日语|西班牙语|汉语|语言学|文化|审美)/.test(hay)
    );
  }
  if (moduleKey === "社会科学") {
    if (STEM_PREFIX_RE.test(code)) return false;
    if (NON_HUMANITIES_KEYWORD_RE.test(lesson.name)) return false;
    return (
      /^(SOC|ECON|LAW|POL|PUB|PSY|BUS|FIN|MGT)/.test(code) ||
      /(社会|经济|法学|法律|政治|心理|管理|金融|国际|传播|凯原|安泰|国务)/.test(hay)
    );
  }
  if (moduleKey === "自然科学") {
    return (
      /^(MATH|PHY|PHYS|CHEM|BIO|LIFE|ASTR|GEO|OCEA|STAT)/.test(code) ||
      /(自然|物理|化学|生物|生命|天文|数学|海洋|地球|药学|医学|农生)/.test(hay)
    );
  }
  if (moduleKey === "工程科学与技术") {
    return (
      /^(CS|EE|ECE|ICE|ME|AE|CE|SE|MSE|AI|IS|ENGR|NAOE|BME)/.test(code) ||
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

// A split week range or two adjacent cells can describe the same occupied periods.
export function slotsSignature(slots: TimeSlot[]): string {
  if (!slots.length) return "";
  const board = buildOccupancyBoard(slots);
  let key = "";
  for (let i = 0; i < board.length; i++) {
    if (board[i]) key += i + ":" + board[i] + "|";
  }
  return key;
}

export function timePattern(c: OfferedClassView) {
  return slotsSignature(c.lesson.timeSlots);
}

export function ownMajorClasses(entry: ScheduleCourseEntry, group: string, timed = false) {
  const pool = timed ? entry.offeredClasses.filter(c => c.lesson.timeSlots.length) : entry.offeredClasses;
  return scopedClasses(pool, entry.recommendedJxbIds, group, c => c.lesson);
}

export function scopedClasses<T>(pool: T[], ids: string[] | undefined, group: string, lesson: (item: T) => CatalogLesson) {
  if (ids?.length) return pool.filter(c => ids.includes(lesson(c).jxbId));
  const own = group ? pool.filter(c => lessonMatchesGroup(lesson(c).jxbzc, group)) : [];
  return own.length ? own : pool;
}

export function lessonMatchesGroup(jxbzc: string, groupName: string): boolean {
  const target = groupName.trim();
  if (!target || !jxbzc) return false;
  return jxbzc
    .split(/[;；]/)
    .map((s) => s.trim())
    .some((name) => name === target);
}

/**
 * Compute all courses currently occupying the timetable (explicitly picked classes PLUS
 * unpicked fixed single-pattern courses scoped to `groupName` when set) that conflict with `lesson`,
 * excluding `lesson.code` itself. Keeps CourseSlotInspector & RushList 100% consistent with the grid.
 */
export function effectiveConflictsForClass(
  lesson: CatalogLesson,
  entries: ScheduleCourseEntry[],
  groupName?: string | null
): string[] {
  if (!lesson.timeSlots.length) return [];
  const targetGroup = groupName?.trim() || "";
  const conflicts: string[] = [];
  for (const entry of entries) {
    if (entry.code === lesson.code) continue;
    const picked = entry.offeredClasses.find((c) => c.picked);
    if (picked) {
      if (lessonConflictsWithSlots(lesson, picked.lesson.timeSlots)) {
        conflicts.push(`${entry.code} ${picked.lesson.name || entry.courseName || ""}`.trim());
      }
      continue;
    }
    const pool = ownMajorClasses(entry, targetGroup, true);
    const patterns = new Set(pool.map(timePattern));
    if (patterns.size === 1 && lessonConflictsWithSlots(lesson, pool[0].lesson.timeSlots)) {
      conflicts.push(`${entry.code} ${pool[0].lesson.name || entry.courseName || ""}`.trim());
    }
  }
  return conflicts;
}

export function collectOccupiedSlots(entries: ScheduleCourseEntry[], groupName?: string): TimeSlot[] {
  const result: TimeSlot[] = [];
  const targetGroup = groupName?.trim() || "";
  for (const entry of entries) {
    const picked = entry.offeredClasses.find((c) => c.picked);
    if (picked) {
      result.push(...picked.lesson.timeSlots);
      continue;
    }
    // Also treat fixed single-slot required courses (scoped to own major when groupName is set) as occupied
    const pool = ownMajorClasses(entry, targetGroup, true);
    if (pool.length > 0) {
      const patterns = new Set(pool.map(timePattern));
      if (patterns.size === 1) {
        result.push(...pool[0].lesson.timeSlots);
      }
    }
  }
  return result;
}

export function conflictingCatalogClasses(
  entries: ScheduleCourseEntry[],
  lessons: CatalogLesson[],
  groupName?: string
) {
  const occupied = buildOccupancyBoard(collectOccupiedSlots(entries, groupName));
  const codes = new Set(entries.map(entry => entry.code));
  const alternatives = new Map<string, OccupancyBoard>();
  const conflicts = new Set<string>();
  for (const lesson of lessons) {
    let board = occupied;
    if (codes.has(lesson.code)) {
      let other = alternatives.get(lesson.code);
      if (!other) {
        other = buildOccupancyBoard(
          collectOccupiedSlots(entries.filter(entry => entry.code !== lesson.code), groupName)
        );
        alternatives.set(lesson.code, other);
      }
      board = other;
    }
    if (lessonConflictsWithBoard(lesson, board)) conflicts.add(lesson.jxbId);
  }
  return conflicts;
}

interface CompiledCandidate {
  offered: OfferedClassView;
  cells: Uint8Array;
  masks: Uint32Array;
  early8: number;
  hasUnknownTime: boolean;
}

function compileCandidate(offered: OfferedClassView): CompiledCandidate {
  const slots = offered.lesson.timeSlots;
  const board = buildOccupancyBoard(slots);
  const cells = Uint8Array.from(board.keys()).filter(i => board[i] !== 0);
  return { offered, cells, masks: Uint32Array.from(cells, i => board[i]),
    early8: slots.filter(s => s.startPeriod <= 2).length, hasUnknownTime: cells.length === 0 };
}

function popcount(mask: number) {
  let count = 0;
  for (; mask; mask &= mask - 1) count++;
  return count;
}

// Each set bit is a real week. A streak of length n contributes n - 3
// four-period windows, only in weeks shared by all four periods.
function weeklyStats(board: Uint32Array, weeks: number) {
  let busy = 0, streaks = 0;
  for (let d = 0; d < 7; d++) {
    const base = d * 14;
    let am = 0, pm = 0;
    for (let i = base; i < base + 14; i++) {
      if (!board[i]) continue;
      if (i < base + 5) am |= board[i];
      else if (i < base + 10) pm |= board[i];
      if (i >= base + 3) streaks += popcount(board[i] & board[i - 1] & board[i - 2] & board[i - 3]);
    }
    if (d < 5) busy += popcount(am) + popcount(pm);
  }
  return { freeHalfDays: 10 - busy / weeks, penalty: streaks / weeks };
}

/**
 * Automatic non-conflicting timetable generator (L1-cache Uint32Array bitmask backtracking).
 * Generates up to `maxResults` ranked schedules.
 */
export function generateAutoSchedules(
  entries: ScheduleCourseEntry[],
  selectedCodes: Set<string>,
  prefs: AutoScheduleOptions,
  maxResults = 5,
  maxNodes = 12000,
  options: AutoScheduleOptions = {}
): AutoScheduleResult {
  const avoidEvening = options.avoidEvening ?? prefs.avoidEvening;
  const excludeUnknown = options.excludeUnknownTime ?? prefs.excludeUnknownTime;
  const targetGroup = (options.groupName ?? prefs.groupName ?? "").trim();
  // Use the same semester length for every candidate, including weeks 17–32.
  let weeks = 16;
  for (const entry of entries) for (const c of entry.offeredClasses) {
    for (const slot of c.lesson.timeSlots) weeks = Math.max(weeks, 32 - Math.clz32(slot.weekMask));
  }
  const label = (e: ScheduleCourseEntry) => `${e.courseName || e.offeredClasses[0]?.lesson.name || e.code}（${e.code}）`;
  // Initialize L1-cache bitmask board with already-picked classes AND unpicked fixed courses NOT in selectedCodes
  const kept: Array<{ entry: ScheduleCourseEntry; compiled: CompiledCandidate }> = [];
  const board = new Uint32Array(98);
  for (const e of entries) {
    if (selectedCodes.has(e.code)) continue;
    const picked = e.offeredClasses.find((c) => c.picked);
    if (picked) {
      const other = kept.find(k => lessonConflictsWithSlots(picked.lesson, k.compiled.offered.lesson.timeSlots));
      if (other) return { status: "conflict", plans: [], reason: `${label(other.entry)} 与 ${label(e)} 的保留班次冲突。` };
      if (excludeUnknown && !picked.lesson.timeSlots.length) {
        return { status: "unavailable", plans: [], reason: `${label(e)} 的保留班次时间待定。` };
      }
      kept.push({ entry: e, compiled: compileCandidate(picked) });
      addSlotsToBoard(board, picked.lesson.timeSlots);
      continue;
    }
    const pool = ownMajorClasses(e, targetGroup, true);
    if (pool.length > 0) {
      const patterns = new Set(pool.map(timePattern));
      if (patterns.size === 1) {
        addSlotsToBoard(board, pool[0].lesson.timeSlots);
      }
    }
  }

  const activeEntries = entries
    .filter((e) => selectedCodes.has(e.code) && e.offeredClasses.length > 0)
    .map((e) => {
      const candidatePool = ownMajorClasses(e, targetGroup);
      const viable = candidatePool.filter(
        (c) => !(excludeUnknown && !c.lesson.timeSlots.length) &&
          !(avoidEvening && c.lesson.timeSlots.some(s => s.endPeriod >= 11)) &&
          !lessonConflictsWithBoard(c.lesson, board)
      );
      const priority = (c: OfferedClassView) => {
        const candidateBoard = board.slice();
        addSlotsToBoard(candidateBoard, c.lesson.timeSlots);
        const { freeHalfDays, penalty } = weeklyStats(candidateBoard, weeks);
        return (prefs.preferHighScore ? (c.matchedCourse?.rating.score ?? 0) * 12 : 0)
          - (prefs.avoidEarly8 ? c.lesson.timeSlots.filter(s => s.startPeriod <= 2).length * 14 : 0)
          + (prefs.preferFreeHalfDay ? freeHalfDays * 6 : 0) - (prefs.avoidLongStreak ? penalty * 8 : 0);
      };
      const priorities = new Map(viable.map(c => [c, priority(c)]));
      const sorted = [...viable].sort((a, b) => {
        const diff = priorities.get(b)! - priorities.get(a)!;
        if (diff) return diff;
        if (a.picked !== b.picked) return a.picked ? -1 : 1;
        const sa = a.matchedCourse?.rating.score ?? 0;
        const sb = b.matchedCourse?.rating.score ?? 0;
        if (sb !== sa) return sb - sa;
        return (b.matchedCourse?.rating.count ?? 0) - (a.matchedCourse?.rating.count ?? 0);
      });
      // Deduplicate identical time-slot patterns, keeping highest-rated teacher per slot pattern
      const byPattern = new Map<string, CompiledCandidate>();
      for (const c of sorted) {
        const key = timePattern(c) || c.lesson.jxbId;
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
  for (const { entry, candidates } of activeEntries) {
    if (candidates.length || new Set(entry.offeredClasses.map(timePattern)).size !== 1) continue;
    const other = kept.find(k => lessonConflictsWithSlots(entry.offeredClasses[0].lesson, k.compiled.offered.lesson.timeSlots));
    if (other) return { status: "conflict", plans: [], reason: `${label(entry)} 与 ${label(other.entry)} 冲突。` };
  }
  const fixed = activeEntries.filter(a => a.candidates.length === 1);
  for (const [i, a] of fixed.entries()) for (const b of fixed.slice(i + 1)) {
    if (lessonConflictsWithSlots(a.candidates[0].offered.lesson, b.candidates[0].offered.lesson.timeSlots)) {
      return { status: "conflict", plans: [], reason: `${label(a.entry)} 与 ${label(b.entry)} 冲突。` };
    }
  }
  if (activeEntries.some((a) => a.candidates.length === 0)) {
    for (const { entry, candidates } of activeEntries) {
      if (candidates.length > 0) continue;
      const nonConflicting = entry.offeredClasses.filter(c => !lessonConflictsWithBoard(c.lesson, board));
      if (nonConflicting.length > 0) {
        if (excludeUnknown && nonConflicting.every(c => !c.lesson.timeSlots.length)) {
          return {
            status: "unavailable",
            plans: [],
            reason: `${label(entry)} 所有不冲突班次均时间待定，请取消「排除时间待定班次」后再试。`,
          };
        }
        if (avoidEvening && nonConflicting.some(c => c.lesson.timeSlots.some(s => s.endPeriod >= 11))) {
          return {
            status: "unavailable",
            plans: [],
            reason: `${label(entry)} 当前仅有晚间（11–14 节）班次，请取消「尽量避开晚课」后再试。`,
          };
        }
      }
    }
    return { status: "conflict", plans: [] };
  }

  const best: GeneratedSchedulePlan[] = [];
  const chosen: Array<{ entry: ScheduleCourseEntry; compiled: CompiledCandidate }> = [];
  let exploredNodes = 0;
  let budgetReached = false;

  function dfs(idx: number) {
    if (idx === activeEntries.length) {
      recordPlan();
      return;
    }
    const { entry, candidates } = activeEntries[idx];
    for (let ci = 0; ci < candidates.length; ci++) {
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

  function recordPlan() {
    let early8Count = 0, totalCredits = 0, scoreSum = 0, scoredCount = 0;
    let hasUnknownTime = false;
    for (const { entry, compiled: c } of [...kept, ...chosen]) {
      totalCredits += entry.credit || c.offered.lesson.credit || 0;
      const rating = c.offered.matchedCourse?.rating;
      if (rating && rating.count > 0 && rating.score > 0) {
        scoreSum += rating.score;
        scoredCount++;
      }
      early8Count += c.early8;
      hasUnknownTime ||= c.hasUnknownTime;
    }
    const { freeHalfDays, penalty: longStreakPenalty } = weeklyStats(board, weeks);
    const avgScore = scoredCount > 0 ? scoreSum / scoredCount : null;

    let rank = 100;
    if (prefs.avoidEarly8) rank -= early8Count * 14;
    if (prefs.preferFreeHalfDay) rank += freeHalfDays * 6;
    if (prefs.preferHighScore && avgScore !== null) rank += avgScore * 12;
    if (prefs.avoidLongStreak) rank -= longStreakPenalty * 8;

    if (best.length >= maxResults && rank <= (best.at(-1)?.compositeRank ?? Infinity)) return;
    const id = JSON.stringify(chosen.map(s => [s.entry.code, s.compiled.offered.lesson.jxbId]));
    if (best.some(p => p.id === id)) return;
    const plan = {
      id,
      hasUnknownTime,
      picks: chosen.map((s) => ({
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
    const position = best.findIndex(p => p.compositeRank < rank);
    best.splice(position < 0 ? best.length : position, 0, plan);
    if (best.length > maxResults) best.pop();
  }

  dfs(0);
  return { status: best.length ? "found" : budgetReached ? "limited" : "conflict", plans: best };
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
    name: Array.from(name.trim()).slice(0, 16).join("") || "搭子",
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
    // Dropping an invalid meeting would advertise occupied periods as free.
    if (!parsed.slots.every(s => s && Number.isInteger(s.d) && s.d >= 1 && s.d <= 7 &&
        Number.isInteger(s.s) && Number.isInteger(s.e) && s.s >= 1 && s.s <= s.e && s.e <= 14 &&
        Number.isInteger(s.w) && s.w > 0 && s.w <= 0xffffffff)) return null;
    return {
      v: 1,
      name: Array.from(String(parsed.name || "搭子")).slice(0, 16).join(""),
      termId: String(parsed.termId || ""),
      slots: parsed.slots.map(({ d, s, e, w }) => ({ d, s, e, w })),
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
  { label: "晚间 11-14 节", startPeriod: 11, endPeriod: 14 },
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
        if (board[base + p - 1] !== 0) {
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

export interface IndexedSmartPickLesson {
  lesson: CatalogLesson;
  isPe: boolean;
  dayBits: number;
  hasEarly8: boolean;
  searchHay: string;
}

export interface SmartPickMatch {
  lesson: CatalogLesson;
  exactBand: boolean;
  matchedCourse: CourseItem | null;
  score: number;
  reviewCount: number;
  inWatchlist: boolean;
  hasConflict: boolean;
  conflictNames: string[];
}

export interface SmartPickHiddenCounts {
  conflict: number;
  early8: number;
  existing: number;
  campus: number;
  category: number;
  dayPeriod: number;
  keywordTotal: number;
}

export interface SmartPickFilterInput {
  indexedLessons: IndexedSmartPickLesson[];
  entries: ScheduleCourseEntry[];
  groupName?: string | null;
  myOccupiedBoard: OccupancyBoard;
  genedCategory: string;
  officialCommunityCategories: ReadonlySet<string>;
  categoryCourses: CourseItem[] | null;
  campus: string;
  dayFilter: number;
  periodBand: string;
  bandStart: number;
  bandEnd: number;
  initialSlotFilter?: { day: number; period: number; endPeriod?: number; weekMask?: number; initialQuery?: string } | null;
  initialSlotBand?: string;
  avoidEarly8: boolean;
  onlyNonConflict: boolean;
  showExisting?: boolean;
  keyword: string;
}

export interface SmartPickFilterResult {
  items: SmartPickMatch[];
  hidden: SmartPickHiddenCounts;
}

export function filterSmartPickLessons(input: SmartPickFilterInput): SmartPickFilterResult {
  const {
    indexedLessons,
    entries,
    groupName,
    myOccupiedBoard,
    genedCategory,
    officialCommunityCategories,
    categoryCourses,
    campus,
    dayFilter,
    periodBand,
    bandStart,
    bandEnd,
    initialSlotFilter,
    initialSlotBand,
    avoidEarly8,
    onlyNonConflict,
    showExisting = false,
    keyword,
  } = input;

  const q = keyword.trim().toLowerCase();
  const existingCodes = new Set(entries.map((e) => e.code));
  const boardExcludingCode = new Map<string, OccupancyBoard>();
  const getBoardExcluding = (code: string): OccupancyBoard => {
    let cached = boardExcludingCode.get(code);
    if (!cached) {
      const others = entries.filter((e) => e.code !== code);
      cached = buildOccupancyBoard(collectOccupiedSlots(others, groupName ?? undefined));
      boardExcludingCode.set(code, cached);
    }
    return cached;
  };

  // Precompute occupied entries with their effective slots so conflict names are fast & exact.
  const targetGroup = groupName?.trim() || "";
  const occupiedEntries: Array<{ code: string; label: string; slots: TimeSlot[] }> = [];
  for (const entry of entries) {
    const picked = entry.offeredClasses.find((c) => c.picked);
    if (picked) {
      if (picked.lesson.timeSlots.length > 0) {
        occupiedEntries.push({
          code: entry.code,
          label: entry.courseName || entry.code,
          slots: picked.lesson.timeSlots,
        });
      }
      continue;
    }
    const pool = ownMajorClasses(entry, targetGroup, true);
    if (pool.length > 0) {
      const patterns = new Set(pool.map(timePattern));
      if (patterns.size === 1 && pool[0].lesson.timeSlots.length > 0) {
        occupiedEntries.push({
          code: entry.code,
          label: entry.courseName || entry.code,
          slots: pool[0].lesson.timeSlots,
        });
      }
    }
  }

  const hasAuthoritativeCommunity = Boolean(
    officialCommunityCategories.has(genedCategory) && categoryCourses && categoryCourses.length > 0
  );
  const communityByCode = new Map<string, CourseItem[]>();
  if (categoryCourses && categoryCourses.length > 0) {
    for (const c of categoryCourses) {
      const arr = communityByCode.get(c.code);
      if (arr) arr.push(c);
      else communityByCode.set(c.code, [c]);
    }
  }

  const matched: SmartPickMatch[] = [];
  const hidden: SmartPickHiddenCounts = {
    conflict: 0,
    early8: 0,
    existing: 0,
    campus: 0,
    category: 0,
    dayPeriod: 0,
    keywordTotal: 0,
  };

  for (let i = 0; i < indexedLessons.length; i++) {
    const item = indexedLessons[i];
    const l = item.lesson;

    if (q && !item.searchHay.includes(q)) continue;
    if (q) hidden.keywordTotal += 1;

    const inWatchlist = existingCodes.has(l.code);
    const passesExisting = Boolean(q) || showExisting || genedCategory === "__PE__" || !inWatchlist;
    const passesCampus = !campus || l.campus.includes(campus);

    let matchedCourse: CourseItem | null = null;
    let passesCategory = true;
    if (genedCategory === "__PE__") {
      if (!item.isPe) {
        passesCategory = false;
      } else {
        matchedCourse = matchLessonTeacher(l, communityByCode.get(l.code) ?? []);
        if (
          initialSlotFilter?.initialQuery?.toLowerCase() === q &&
          q &&
          !l.code.toLowerCase().startsWith(q)
        ) {
          passesCategory = false;
        }
      }
    } else if (hasAuthoritativeCommunity) {
      const candidates = communityByCode.get(l.code);
      if (!candidates || candidates.length === 0) {
        passesCategory = false;
      } else {
        matchedCourse = matchLessonTeacher(l, candidates);
      }
    } else if (genedCategory) {
      if (!matchesGenedModule(l, genedCategory)) {
        passesCategory = false;
      }
    }

    let passesDayPeriod = true;
    if (
      initialSlotFilter?.endPeriod &&
      dayFilter === initialSlotFilter.day &&
      periodBand === initialSlotBand &&
      !l.timeSlots.some(
        (s) =>
          s.day === dayFilter &&
          s.startPeriod === initialSlotFilter.period &&
          s.endPeriod === initialSlotFilter.endPeriod &&
          (!initialSlotFilter.weekMask || (s.weekMask & initialSlotFilter.weekMask) !== 0)
      )
    ) {
      passesDayPeriod = false;
    } else if (dayFilter > 0) {
      if ((item.dayBits & (1 << dayFilter)) === 0) {
        passesDayPeriod = false;
      } else if (periodBand) {
        const overlapsBand = l.timeSlots.some(
          (s) => s.day === dayFilter && s.endPeriod >= bandStart && s.startPeriod <= bandEnd
        );
        if (!overlapsBand) passesDayPeriod = false;
      }
    } else if (periodBand) {
      const overlapsBand = l.timeSlots.some(
        (s) => s.endPeriod >= bandStart && s.startPeriod <= bandEnd
      );
      if (!overlapsBand) passesDayPeriod = false;
    }

    const passesEarly8 = !avoidEarly8 || !item.hasEarly8;
    const board = inWatchlist ? getBoardExcluding(l.code) : myOccupiedBoard;
    const hasConflict = lessonConflictsWithBoard(l, board);
    const passesConflict = !onlyNonConflict || !hasConflict;

    if (
      passesExisting &&
      passesCampus &&
      passesCategory &&
      passesDayPeriod &&
      passesEarly8 &&
      passesConflict
    ) {
      const conflictNames: string[] = [];
      if (hasConflict) {
        for (let oi = 0; oi < occupiedEntries.length; oi++) {
          const occ = occupiedEntries[oi];
          if (occ.code === l.code) continue;
          if (lessonConflictsWithSlots(l, occ.slots)) {
            if (!conflictNames.includes(occ.label)) conflictNames.push(occ.label);
            if (conflictNames.length >= 2) break;
          }
        }
      }

      const exactBand =
        !periodBand ||
        l.timeSlots.some(
          (s) =>
            (dayFilter === 0 || s.day === dayFilter) &&
            s.startPeriod >= bandStart &&
            s.endPeriod <= bandEnd
        );
      const score = matchedCourse && matchedCourse.rating.count > 0 ? matchedCourse.rating.score : -1;
      const reviewCount = matchedCourse?.rating.count ?? 0;

      matched.push({
        lesson: l,
        exactBand,
        matchedCourse,
        score,
        reviewCount,
        inWatchlist,
        hasConflict,
        conflictNames,
      });
      continue;
    }

    // Single-blocker diagnostics so empty-state suggestions are always actionable.
    const failedCount =
      Number(!passesExisting) +
      Number(!passesCampus) +
      Number(!passesCategory) +
      Number(!passesDayPeriod) +
      Number(!passesEarly8) +
      Number(!passesConflict);
    if (failedCount === 1) {
      if (!passesConflict) hidden.conflict += 1;
      else if (!passesEarly8) hidden.early8 += 1;
      else if (!passesExisting) hidden.existing += 1;
      else if (!passesCampus) hidden.campus += 1;
      else if (!passesCategory) {
        // Switching out of __PE__ to "" re-enables existing-course exclusion when no keyword is set.
        if (genedCategory !== "__PE__" || Boolean(q) || showExisting || !inWatchlist) {
          hidden.category += 1;
        }
      }
      else if (!passesDayPeriod) hidden.dayPeriod += 1;
    }
  }

  matched.sort((a, b) => {
    if (a.hasConflict !== b.hasConflict) return Number(a.hasConflict) - Number(b.hasConflict);
    if (b.score !== a.score) return b.score - a.score;
    if (b.reviewCount !== a.reviewCount) return b.reviewCount - a.reviewCount;
    return Number(b.exactBand) - Number(a.exactBand);
  });

  return { items: matched, hidden };
}
