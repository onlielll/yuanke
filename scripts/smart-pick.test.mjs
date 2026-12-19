import assert from "node:assert/strict";
import test from "node:test";
import "./web-test-env.mjs";
import {
  buildOccupancyBoard,
  collectOccupiedSlots,
  filterSmartPickLessons,
  isPeCourse,
} from "../src/lib/scheduleEngine.ts";

const OFFICIAL_CATS = new Set([
  "人文学科",
  "社会科学",
  "自然科学",
  "工程科学与技术",
  "艺术修养（2022）",
  "中华优秀传统文化（2022）",
]);

function mkLesson({
  jxbId,
  code,
  name,
  teacher = "胡慈舟",
  campus = "闵行",
  nature = "通识核心课程",
  department = "人文学院",
  day = 1,
  startPeriod = 9,
  endPeriod = 10,
  weekMask = 0xffff,
}) {
  return {
    termId: "2026-2027_2",
    jxbId,
    jxbmc: `(2026-2027-2)-${code}-01`,
    code,
    name,
    credit: 2,
    department,
    mainTeacher: teacher,
    mainTeacherId: null,
    mainTeacherCode: "",
    teachers: teacher,
    scheduleText: `星期${day}第${startPeriod}-${endPeriod}节`,
    timeSlots: [{ day, startPeriod, endPeriod, weeksText: "1-16周", weekMask, location: "下院311" }],
    location: "下院311",
    campus,
    jxbzc: "无",
    courseNature: nature,
    note: "",
    enrolledCount: 0,
    capacity: 40,
  };
}

function indexLessons(lessons) {
  return lessons.map((lesson) => {
    let dayBits = 0;
    let hasEarly8 = false;
    for (const s of lesson.timeSlots) {
      if (s.day >= 1 && s.day <= 7) dayBits |= 1 << s.day;
      if (s.startPeriod <= 2) hasEarly8 = true;
    }
    return {
      lesson,
      isPe: isPeCourse(lesson),
      dayBits,
      hasEarly8,
      searchHay: `${lesson.code} ${lesson.name} ${lesson.mainTeacher} ${lesson.teachers} ${lesson.department} ${lesson.scheduleText} ${lesson.note}`.toLowerCase(),
    };
  });
}

test("keyword search still shows courses already in watchlist, marks inWatchlist, and excludes self-conflict", () => {
  const m1 = mkLesson({ jxbId: "m1", code: "MUSI1003", name: "世界民族音乐鉴赏", day: 1, startPeriod: 9, endPeriod: 10 });
  const m2 = mkLesson({ jxbId: "m2", code: "MUSI1003", name: "世界民族音乐鉴赏", day: 3, startPeriod: 11, endPeriod: 13 });
  const me = mkLesson({ jxbId: "me1", code: "ME2001", name: "设计与制造", nature: "必修", department: "机动", day: 1, startPeriod: 9, endPeriod: 10 });

  const entries = [
    {
      code: "MUSI1003",
      courseName: "世界民族音乐鉴赏",
      credit: 2,
      department: "人文学院",
      courseNature: "通识核心课程",
      pickedJxbId: "m2",
      offeredClasses: [
        { lesson: m1, matchedCourse: null, picked: false, conflictsWith: [] },
        { lesson: m2, matchedCourse: null, picked: true, conflictsWith: [] },
      ],
      allCachedCourses: [],
      bestOfferedScore: null,
      totalReviews: 0,
    },
    {
      code: "ME2001",
      courseName: "设计与制造",
      credit: 3,
      department: "机动",
      courseNature: "必修",
      pickedJxbId: "me1",
      offeredClasses: [{ lesson: me, matchedCourse: null, picked: true, conflictsWith: [] }],
      allCachedCourses: [],
      bestOfferedScore: null,
      totalReviews: 0,
    },
  ];
  const board = buildOccupancyBoard(collectOccupiedSlots(entries));
  const indexed = indexLessons([m1, m2, me]);

  // Searching "世界民族" must NOT hide MUSI1003 even though it's already in entries!
  const res = filterSmartPickLessons({
    indexedLessons: indexed,
    entries,
    myOccupiedBoard: board,
    genedCategory: "",
    officialCommunityCategories: OFFICIAL_CATS,
    categoryCourses: null,
    campus: "闵行",
    dayFilter: 0,
    periodBand: "",
    bandStart: 1,
    bandEnd: 14,
    avoidEarly8: false,
    onlyNonConflict: false,
    keyword: "世界民族",
  });

  assert.equal(res.items.length, 2);
  // m2 (non-conflicting with ME2001, excludes self!) sorts ahead of m1 (conflicts with ME2001)
  assert.equal(res.items[0].lesson.jxbId, "m2");
  assert.equal(res.items[0].inWatchlist, true);
  assert.equal(res.items[0].hasConflict, false);
  assert.deepEqual(res.items[0].conflictNames, []);

  assert.equal(res.items[1].lesson.jxbId, "m1");
  assert.equal(res.items[1].inWatchlist, true);
  assert.equal(res.items[1].hasConflict, true);
  assert.deepEqual(res.items[1].conflictNames, ["设计与制造"]);
});

test("diagnostics accurately report conflict/campus/category/early8 blockers and empty community array falls back cleanly", () => {
  const m1 = mkLesson({ jxbId: "m1", code: "MUSI1003", name: "世界民族音乐鉴赏", campus: "闵行", day: 1, startPeriod: 9, endPeriod: 10 });
  const xh = mkLesson({ jxbId: "xh1", code: "ART1001", name: "徐汇艺术课", campus: "徐汇", day: 2, startPeriod: 1, endPeriod: 2 });
  const busy = mkLesson({ jxbId: "b1", code: "CS1001", name: "必修课", nature: "必修", department: "电院", day: 1, startPeriod: 9, endPeriod: 10 });
  const entries = [
    {
      code: "CS1001",
      courseName: "必修课",
      credit: 3,
      department: "电院",
      courseNature: "必修",
      pickedJxbId: "b1",
      offeredClasses: [{ lesson: busy, matchedCourse: null, picked: true, conflictsWith: [] }],
      allCachedCourses: [],
      bestOfferedScore: null,
      totalReviews: 0,
    },
  ];
  const board = buildOccupancyBoard(collectOccupiedSlots(entries));
  const indexed = indexLessons([m1, xh, busy]);

  // Conflict blocker
  const conflictRes = filterSmartPickLessons({
    indexedLessons: indexed,
    entries,
    myOccupiedBoard: board,
    genedCategory: "",
    officialCommunityCategories: OFFICIAL_CATS,
    categoryCourses: null,
    campus: "闵行",
    dayFilter: 0,
    periodBand: "",
    bandStart: 1,
    bandEnd: 14,
    avoidEarly8: false,
    onlyNonConflict: true,
    keyword: "世界民族",
  });
  assert.equal(conflictRes.items.length, 0);
  assert.equal(conflictRes.hidden.conflict, 1);

  // Campus blocker
  const campusRes = filterSmartPickLessons({
    indexedLessons: indexed,
    entries,
    myOccupiedBoard: board,
    genedCategory: "",
    officialCommunityCategories: OFFICIAL_CATS,
    categoryCourses: null,
    campus: "闵行",
    dayFilter: 0,
    periodBand: "",
    bandStart: 1,
    bandEnd: 14,
    avoidEarly8: false,
    onlyNonConflict: false,
    keyword: "徐汇艺术",
  });
  assert.equal(campusRes.items.length, 0);
  assert.equal(campusRes.hidden.campus, 1);

  // Empty community categoryCourses [] must NOT wipe out valid gened courses (falls back to matchesGenedModule)
  const fallbackRes = filterSmartPickLessons({
    indexedLessons: indexed,
    entries,
    myOccupiedBoard: board,
    genedCategory: "艺术修养（2022）",
    officialCommunityCategories: OFFICIAL_CATS,
    categoryCourses: [],
    campus: "闵行",
    dayFilter: 0,
    periodBand: "",
    bandStart: 1,
    bandEnd: 14,
    avoidEarly8: false,
    onlyNonConflict: false,
    keyword: "世界民族",
  });
  assert.equal(fallbackRes.items.length, 1);
  assert.equal(fallbackRes.items[0].lesson.code, "MUSI1003");
});

test("PE category diagnostic does not promise hidden existing non-PE courses, and weekMask/multi-slot conflicts are exact", () => {
  const oddMask = 0b0101010101010101;
  const evenMask = 0b1010101010101010;
  const existingCourse = mkLesson({ jxbId: "ex1", code: "CS1001", name: "已选课", nature: "必修", day: 1, startPeriod: 3, endPeriod: 4, weekMask: oddMask });
  const multiSlotEven = {
    ...mkLesson({ jxbId: "ms1", code: "HUM2001", name: "单双周测试课", day: 1, startPeriod: 3, endPeriod: 4, weekMask: evenMask }),
    timeSlots: [
      { day: 1, startPeriod: 3, endPeriod: 4, weeksText: "2-16双", weekMask: evenMask, location: "下院" },
      { day: 3, startPeriod: 7, endPeriod: 8, weeksText: "1-16周", weekMask: 0xffff, location: "下院" },
    ],
  };
  const entries = [
    {
      code: "CS1001",
      courseName: "已选课",
      credit: 3,
      department: "电院",
      courseNature: "必修",
      pickedJxbId: "ex1",
      offeredClasses: [{ lesson: existingCourse, matchedCourse: null, picked: true, conflictsWith: [] }],
      allCachedCourses: [],
      bestOfferedScore: null,
      totalReviews: 0,
    },
  ];
  const board = buildOccupancyBoard(collectOccupiedSlots(entries));

  // In __PE__ mode with empty keyword, existingCourse (already in watchlist, non-PE) must NOT be counted in hidden.category
  const peRes = filterSmartPickLessons({
    indexedLessons: indexLessons([existingCourse]),
    entries,
    myOccupiedBoard: board,
    genedCategory: "__PE__",
    officialCommunityCategories: OFFICIAL_CATS,
    categoryCourses: null,
    campus: "闵行",
    dayFilter: 0,
    periodBand: "",
    bandStart: 1,
    bandEnd: 14,
    avoidEarly8: false,
    onlyNonConflict: true,
    keyword: "",
  });
  assert.equal(peRes.items.length, 0);
  assert.equal(peRes.hidden.category, 0);

  // Disjoint weekMask (even vs odd) on slot 1 does NOT conflict
  const multiRes = filterSmartPickLessons({
    indexedLessons: indexLessons([multiSlotEven]),
    entries,
    myOccupiedBoard: board,
    genedCategory: "",
    officialCommunityCategories: OFFICIAL_CATS,
    categoryCourses: null,
    campus: "闵行",
    dayFilter: 0,
    periodBand: "",
    bandStart: 1,
    bandEnd: 14,
    avoidEarly8: false,
    onlyNonConflict: true,
    keyword: "",
  });
  assert.equal(multiRes.items.length, 1);
  assert.equal(multiRes.items[0].hasConflict, false);
});

test("体育占位限定相同节次且周次相交，切换日期后解除限制", () => {
  const lessons = [0x5555,0xaaaa].map((weekMask,i) =>
    mkLesson({jxbId:String(i),code:"PE004C02",name:"网球",department:"体育系",weekMask}));
  const input = {
    indexedLessons:indexLessons(lessons), entries:[], myOccupiedBoard:buildOccupancyBoard([]),
    genedCategory:"__PE__", officialCommunityCategories:OFFICIAL_CATS, categoryCourses:null, campus:"",
    dayFilter:1, periodBand:"pm", bandStart:6,bandEnd:10, initialSlotBand:"pm", keyword:"",
    initialSlotFilter:{day:1,period:9,endPeriod:10,weekMask:0xaaaa},avoidEarly8:false,onlyNonConflict:true,
  };
  assert.deepEqual(filterSmartPickLessons(input).items.map(i => i.lesson.jxbId),["1"]);
  assert.equal(filterSmartPickLessons({...input,dayFilter:0}).items.length,2);
});
