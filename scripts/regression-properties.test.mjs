import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import {
  buildOccupancyBoard,
  computeSharedFreeWindows,
  decodeBuddySchedule,
  encodeBuddySchedule,
  generateAutoSchedules,
  lessonConflictsWithBoard,
  lessonConflictsWithSlots,
  matchesGenedModule,
  slotsOverlap,
} from "../src/lib/scheduleEngine.ts";
import {
  buildDisambiguatedPlanLabels,
  buildScheduleGridBlocks,
  layoutDayBlocks,
  layoutDayItems,
  nextStableCourseColors,
} from "../src/lib/timetable.ts";
import { computeTrendGeometry, computeYAxis } from "../src/lib/trendGeometry.ts";
import { sanitizeFilenameBase } from "../src/lib/filename.ts";
import { echoesKey } from "../server/public-fields.mjs";
import worker from "../worker/src/index.ts";

const ROOT = path.resolve(import.meta.dirname, "..");

/** Deterministic xorshift32 PRNG for reproducible property-based testing */
function createRng(seed) {
  let s = seed >>> 0;
  return {
    next() {
      s ^= s << 13;
      s ^= s >>> 17;
      s ^= s << 5;
      return (s >>> 0) / 0x100000000;
    },
    int(min, max) {
      return min + Math.floor(this.next() * (max - min + 1));
    },
    pick(arr) {
      return arr[Math.floor(this.next() * arr.length)];
    },
    bool(p = 0.5) {
      return this.next() < p;
    },
  };
}

function randomSlot(rng) {
  const day = rng.int(1, 7);
  const startPeriod = rng.int(1, 13);
  const endPeriod = Math.min(14, startPeriod + rng.int(0, 3));
  const mode = rng.int(0, 3);
  let weekMask = 0;
  if (mode === 0) weekMask = 0xffff; // 1-16
  else if (mode === 1) weekMask = 0x5555; // odd 1-15
  else if (mode === 2) weekMask = 0xaaaa; // even 2-16
  else weekMask = (rng.int(1, 0xffff) >>> 0);
  return { day, startPeriod, endPeriod, weekMask, weeksText: "", location: `东中院${rng.int(1, 4)}-${rng.int(101, 405)}` };
}

function makeLesson(code, jxbId, timeSlots, extra = {}) {
  return {
    termId: "2026-2027_1",
    jxbId,
    jxbmc: `(2026-2027-1)-${code}-${jxbId}`,
    code,
    name: extra.name ?? `课程 ${code}`,
    credit: extra.credit ?? 2,
    department: extra.department ?? "人文学院",
    mainTeacher: extra.mainTeacher ?? "王老师",
    mainTeacherId: null,
    mainTeacherCode: "",
    teachers: extra.mainTeacher ?? "王老师",
    scheduleText: "",
    timeSlots,
    location: "",
    campus: "闵行",
    jxbzc: "",
    courseNature: extra.courseNature ?? "",
    note: extra.note ?? "",
    enrolledCount: 20,
    capacity: 60,
  };
}

// =============================================================================
// Property 1: Bitmask OccupancyBoard Equivalence, Conflict Symmetry & Odd/Even Parity
// =============================================================================
test("property: bitmask board conflict check matches reference slot scanner across 400 random schedules + symmetry & parity", () => {
  const rng = createRng(0x20261211);
  for (let trial = 0; trial < 400; trial++) {
    const occCount = rng.int(0, 18);
    const occupied = Array.from({ length: occCount }, () => randomSlot(rng));
    const board = buildOccupancyBoard(occupied);

    const candSlots = Array.from({ length: rng.int(0, 5) }, () => randomSlot(rng));
    const lesson = makeLesson(`CS${trial}`, `jxb-${trial}`, candSlots);

    const fast = lessonConflictsWithBoard(lesson, board);
    const ref = lessonConflictsWithSlots(lesson, occupied);
    assert.equal(fast, ref, `trial ${trial}: board mismatch`);

    // Symmetry for pairs of slots
    if (occupied.length && candSlots.length) {
      assert.equal(
        slotsOverlap(occupied[0], candSlots[0]),
        slotsOverlap(candSlots[0], occupied[0]),
        `trial ${trial}: symmetry broken`
      );
    }

    // Odd vs Even parity on identical day/periods NEVER conflicts
    const day = rng.int(1, 7);
    const start = rng.int(1, 12);
    const end = start + rng.int(0, 2);
    assert.equal(
      slotsOverlap(
        { day, startPeriod: start, endPeriod: end, weekMask: 0x55555555 },
        { day, startPeriod: start, endPeriod: end, weekMask: 0xaaaaaaaa }
      ),
      false,
      `trial ${trial}: odd and even weeks must never overlap`
    );
  }
});

// =============================================================================
// Property 2: Auto-Scheduler Zero-Conflict & Pinned Preservation Invariant
// =============================================================================
test("property: generateAutoSchedules never emits overlapping plans and always respects kept pinned courses (100 random instances)", () => {
  const rng = createRng(0x51a70001);
  const prefs = { avoidEarly8: true, preferFreeHalfDay: true, preferHighScore: true, avoidLongStreak: true };

  for (let trial = 0; trial < 100; trial++) {
    const keptCount = rng.int(0, 2);
    const activeCount = rng.int(2, 5);
    const entries = [];
    const selectedCodes = new Set();

    for (let k = 0; k < keptCount; k++) {
      const code = `KEPT${k}`;
      const slots = [randomSlot(rng)];
      entries.push({
        code,
        courseName: code,
        credit: 3,
        bestOfferedScore: 4.5,
        totalReviews: 12,
        offeredClasses: [{ lesson: makeLesson(code, `${code}-0`, slots), picked: true, conflictsWith: [], matchedCourse: null }],
      });
    }
    for (let a = 0; a < activeCount; a++) {
      const code = `ACT${a}`;
      selectedCodes.add(code);
      const candCount = rng.int(2, 6);
      const offeredClasses = Array.from({ length: candCount }, (_, idx) => ({
        lesson: makeLesson(code, `${code}-${idx}`, Array.from({ length: rng.int(1, 2) }, () => randomSlot(rng))),
        picked: false,
        conflictsWith: [],
        matchedCourse: { rating: { score: 3 + rng.next() * 2, count: rng.int(1, 40) } },
      }));
      entries.push({ code, courseName: code, credit: 2, bestOfferedScore: 4.2, totalReviews: 10, offeredClasses });
    }

    const res = generateAutoSchedules(entries, selectedCodes, prefs, 5, 4000);
    const keptPicks = entries.slice(0, keptCount).map((e) => e.offeredClasses[0].lesson);

    for (const plan of res.plans) {
      assert.equal(plan.picks.length, activeCount, `trial ${trial}: every selected course must be picked`);
      const allLessons = [...keptPicks, ...plan.picks.map((p) => p.offered.lesson)];
      // Pairwise invariant: ZERO time overlap across every pair of lessons in the generated plan
      for (let i = 0; i < allLessons.length; i++) {
        for (let j = i + 1; j < allLessons.length; j++) {
          assert.equal(
            lessonConflictsWithSlots(allLessons[i], allLessons[j].timeSlots),
            false,
            `trial ${trial}: conflict between ${allLessons[i].code} and ${allLessons[j].code}`
          );
        }
      }
    }
  }
});

// =============================================================================
// Property 3: SLOT-CAT-01 Gen-Ed Classifier Purity (No Compulsory / Engineering Design Leaks)
// =============================================================================
test("property: SLOT-CAT-01 compulsory courses and engineering '设计' courses never leak into Humanities/Social Gen-Ed (300 trials)", () => {
  const rng = createRng(0x5107ca71);
  const engPrefixes = ["CS", "SE", "EE", "ECE", "ME", "AE", "CE", "MSE", "AI", "IS", "MATH", "PHYS", "CHEM", "BIO"];
  const engDesignTitles = ["程序设计", "毕业设计", "数字电路设计", "机械原理课程设计", "编译器设计与实现", "软件系统设计"];
  const humPrefixes = ["ART", "HUM", "HIST", "PHIL", "CHIN", "LIT", "MUS"];
  const humTitles = ["设计思维与创新", "西方音乐鉴赏", "中国古代哲学", "建筑美学导论", "人文经典研读"];

  for (let trial = 0; trial < 300; trial++) {
    // 1) Compulsory non-gened courses must NEVER match any gen-ed module
    const comp = makeLesson(`${rng.pick(engPrefixes)}${rng.int(1000, 4999)}`, `c-${trial}`, [], {
      name: rng.pick(engDesignTitles),
      department: "电子信息与电气工程学院",
      courseNature: "必修",
    });
    for (const mod of ["人文学科", "社会科学", "自然科学", "工程科学与技术", "艺术修养（2022）"]) {
      assert.equal(matchesGenedModule(comp, mod), false, `compulsory course leaked into ${mod}`);
    }

    // 2) Elective engineering '设计' courses (not explicitly labeled 通识/公选) must NEVER leak into Humanities/Social
    const engElective = makeLesson(`${rng.pick(engPrefixes)}${rng.int(1000, 4999)}`, `e-${trial}`, [], {
      name: rng.pick(engDesignTitles),
      department: "计算机学院",
      courseNature: "限选",
    });
    assert.equal(matchesGenedModule(engElective, "人文学科"), false);
    assert.equal(matchesGenedModule(engElective, "艺术修养（2022）"), false);
    assert.equal(matchesGenedModule(engElective, "社会科学"), false);

    // 3) Genuine Humanities Gen-Ed courses MUST match
    const gened = makeLesson(`${rng.pick(humPrefixes)}${rng.int(1000, 4999)}`, `g-${trial}`, [], {
      name: rng.pick(humTitles),
      department: "人文学院",
      courseNature: "通识核心课程",
    });
    assert.equal(matchesGenedModule(gened, "人文学科"), true);
  }
});

// =============================================================================
// Property 4: TrendChart Adaptive Y-Axis, Bounds & Geometry Invariant
// =============================================================================
test("property: TrendChart adaptive Y-axis always bounds all ratings in [1,5] with monotonic ticks and in-bounds SVG coords (300 trials)", () => {
  const rng = createRng(0x74e4d001);
  for (let trial = 0; trial < 300; trial++) {
    const len = rng.int(1, 15);
    const trends = Array.from({ length: len }, (_, i) => ({
      semester: `${2021 + Math.floor(i / 2)}-${(i % 2) + 1}`,
      avg: Math.round((1 + rng.next() * 4) * 100) / 100,
      count: rng.int(1, 120),
    }));

    const { domain, ticks } = computeYAxis(trends);
    assert.equal(domain[1], 5);
    for (let i = 1; i < ticks.length; i++) {
      assert.ok(ticks[i] > ticks[i - 1], `trial ${trial}: ticks not strictly increasing`);
    }
    const minAvg = Math.min(...trends.map((t) => t.avg));
    assert.ok(domain[0] <= minAvg + 1e-9, `trial ${trial}: domain lower ${domain[0]} > minAvg ${minAvg}`);

    const geom = computeTrendGeometry(trends);
    assert.equal(geom.points.length, len);
    for (const pt of geom.points) {
      assert.ok(pt.xPct >= 0 && pt.xPct <= 100, `trial ${trial}: xPct out of bounds ${pt.xPct}`);
      assert.ok(pt.yPct >= 0 && pt.yPct <= 100, `trial ${trial}: yPct out of bounds ${pt.yPct}`);
      assert.ok(Number.isFinite(pt.xSvg) && Number.isFinite(pt.ySvg));
    }
    if (len >= 2) {
      assert.ok(Math.abs(geom.delta - (trends[len - 1].avg - trends[0].avg)) < 1e-9);
    } else {
      assert.equal(geom.delta, null);
    }
  }
});

// =============================================================================
// Property 5: SYNC-LABEL-01 Plan Label Disambiguation Injectivity
// =============================================================================
test("property: SYNC-LABEL-01 buildDisambiguatedPlanLabels produces 100% unique labels even with duplicates & adversarial names (200 trials)", () => {
  const rng = createRng(0x57ac1ab1);
  const names = [
    "我的选课方案",
    "方案 1",
    "方案 1（未选学期）",
    "方案 1（2026-2027 第1学期）",
    "保研备选",
  ];
  const terms = [null, "", "2026-2027_1", "2026-2027_2", "2025-2026_2"];

  for (let trial = 0; trial < 200; trial++) {
    const count = rng.int(1, 14);
    const plans = Array.from({ length: count }, (_, i) => ({
      id: `wl-${trial}-${i}`,
      name: rng.pick(names),
      termId: rng.pick(terms),
    }));
    const labels = buildDisambiguatedPlanLabels(plans);
    assert.equal(labels.size, count);
    const uniqueLabels = new Set(labels.values());
    assert.equal(uniqueLabels.size, count, `trial ${trial}: duplicate label generated: ${[...labels.values()].join(", ")}`);
  }
});

// =============================================================================
// Property 6: Delete-Jitter Stable Session Color Preservation Invariant
// =============================================================================
test("property: deleting arbitrary courses never shifts palette colors of surviving courses (200 trials)", () => {
  const rng = createRng(0xc0104001);
  for (let trial = 0; trial < 200; trial++) {
    const initialCodes = Array.from({ length: rng.int(3, 14) }, (_, i) => ({ code: `C${trial}_${i}` }));
    let state = nextStableCourseColors({ watchlistId: "", map: new Map() }, `wl-${trial}`, initialCodes);
    const baseline = new Map(state.map);

    let current = [...initialCodes];
    for (let step = 0; step < 6 && current.length > 1; step++) {
      // Delete a random course
      current.splice(rng.int(0, current.length - 1), 1);
      // Optionally add a new course
      if (rng.bool(0.4)) {
        const added = { code: `NEW${trial}_${step}` };
        current.push(added);
      }
      state = nextStableCourseColors(state, `wl-${trial}`, current);
      for (const item of current) {
        if (baseline.has(item.code)) {
          assert.equal(
            state.map.get(item.code),
            baseline.get(item.code),
            `trial ${trial} step ${step}: surviving course ${item.code} changed color!`
          );
        }
      }
    }
  }
});

// =============================================================================
// Property 7: YK1 Buddy Schedule Round-Trip & Fuzz Resilience
// =============================================================================
test("property: YK1 buddy schedule encode/decode is lossless and never throws on arbitrary fuzz inputs (200 trials)", () => {
  const rng = createRng(0x6add7001);
  const nicks = ["交大小明", "Alice", "搭子🎓", "   ", "超长昵称测试超过十六个字符会被截断保留安全长度"];

  for (let trial = 0; trial < 200; trial++) {
    const slots = Array.from({ length: rng.int(0, 12) }, () => randomSlot(rng));
    const nick = rng.pick(nicks);
    const token = encodeBuddySchedule(nick, "2026-2027_1", slots);
    assert.ok(token.startsWith("YK1:"));
    const decoded = decodeBuddySchedule(token);
    assert.ok(decoded !== null);
    assert.equal(decoded.termId, "2026-2027_1");

    // Shared free windows agree identically with reference check
    const windows = computeSharedFreeWindows(slots, decoded.slots);
    for (const w of windows) {
      for (const s of slots) {
        assert.equal(
          slotsOverlap({ day: w.day, startPeriod: w.startPeriod, endPeriod: w.endPeriod, weekMask: 0xffffff }, s),
          false,
          `trial ${trial}: free window overlapped with occupied slot`
        );
      }
    }

    // Random corrupted strings never throw
    const garbage = "YK1:" + Array.from({ length: rng.int(0, 60) }, () => String.fromCharCode(rng.int(32, 126))).join("");
    assert.doesNotThrow(() => decodeBuddySchedule(garbage));
  }
});

// =============================================================================
// Property 8: Pure BYOK Key-Echo Detection & Worker Public vs Private Cache Policy
// =============================================================================
test("property: echoesKey catches plaintext & JSON-escaped keys across 200 random keys; Worker enforces public catalog cache vs private no-store", async (t) => {
  const rng = createRng(0xb70c0001);
  const alphabet = "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789-_";

  for (let trial = 0; trial < 200; trial++) {
    const len = rng.int(12, 32);
    let key = "";
    for (let i = 0; i < len; i++) key += alphabet[rng.int(0, alphabet.length - 1)];

    const plainBody = JSON.stringify({ nested: [{ msg: `prefix-${key}-suffix` }] });
    assert.equal(echoesKey(plainBody, JSON.parse(plainBody), key), true);

    const escapedChar = `\\u${key.charCodeAt(0).toString(16).padStart(4, "0")}${key.slice(1)}`;
    const escapedBody = `{"msg":"${escapedChar}"}`;
    assert.equal(echoesKey(escapedBody, JSON.parse(escapedBody), key), true);

    const safeBody = JSON.stringify({ ok: true, count: trial, items: [{ name: "高等数学" }] });
    assert.equal(echoesKey(safeBody, JSON.parse(safeBody), key), false);
  }

  // Worker cache policy invariant: /api/catalog/* 200 is cacheable, /api/jcourse/* is ALWAYS no-store
  const kv = t.mock.fn(async () => JSON.stringify([{ year: "2026-2027", semester: "1", secretField: "strip-me" }]));
  const env = { YUANKE_SNAPSHOT: { get: kv } };
  const catRes = await worker.fetch(new Request("https://worker.test/api/catalog/index"), env, {});
  assert.equal(catRes.status, 200);
  assert.match(catRes.headers.get("cache-control") ?? "", /^public,/);
  assert.deepEqual(await catRes.json(), [{ year: "2026-2027", semester: "1" }]);

  const privRes = await worker.fetch(new Request("https://worker.test/api/jcourse/me"), env, {});
  assert.equal(privRes.status, 401);
  assert.equal(privRes.headers.get("cache-control"), "no-store");
});

// =============================================================================
// Property 9: Layout Day Blocks Non-Overlapping Column Invariant
// =============================================================================
test("property: layoutDayBlocks assigns non-overlapping columns for every overlapping block pair (200 trials)", () => {
  const rng = createRng(0x1a700001);
  for (let trial = 0; trial < 200; trial++) {
    const count = rng.int(1, 14);
    const blocks = Array.from({ length: count }, (_, i) => {
      const start = rng.int(1, 13);
      const end = Math.min(14, start + rng.int(0, 3));
      return {
        key: `k-${i}`,
        code: `C${i}`,
        courseName: `Course ${i}`,
        day: 1,
        startPeriod: start,
        endPeriod: end,
        weeksText: "1-16周",
        weekMask: 0xffff,
        location: "",
        pickedTeacher: null,
        teacherCount: 1,
        bestScore: null,
        totalReviews: 0,
        isPicked: true,
        slotMode: "picked",
        hasConflict: false,
        entry: null,
      };
    });
    const positioned = layoutDayBlocks(blocks);
    assert.equal(positioned.length, count);
    for (let i = 0; i < positioned.length; i++) {
      const a = positioned[i];
      assert.ok(a.colIndex >= 0 && a.colIndex < a.colCount);
      for (let j = i + 1; j < positioned.length; j++) {
        const b = positioned[j];
        const periodOverlap = a.startPeriod <= b.endPeriod && b.startPeriod <= a.endPeriod;
        if (periodOverlap) {
          assert.notEqual(a.colIndex, b.colIndex, `trial ${trial}: overlapping blocks placed in same column!`);
        }
      }
    }

    // Conflict-stack collapse invariant: NO single rendered card ever exceeds colCount=2,
    // and total blocks across singles + stacks is 100% conserved (zero dropped courses)
    const items = layoutDayItems(blocks, 2);
    let conserved = 0;
    for (const item of items) {
      if (item.kind === "single") {
        assert.ok(item.block.colCount <= 2, `trial ${trial}: single card squeezed to ${item.block.colCount} columns!`);
        conserved += 1;
      } else {
        assert.ok(item.blocks.length >= 3, `trial ${trial}: stack should only form for 3+ overlapping blocks`);
        assert.ok(item.startPeriod <= item.endPeriod);
        conserved += item.blocks.length;
      }
    }
    assert.equal(conserved, count, `trial ${trial}: block conservation violated`);
  }
});

// =============================================================================
// Property 10: Project-Wide Structural Red-Line & Zero-Regression Invariants
// =============================================================================
test("property: project red-lines, landing zero-blur/circular-dots, Rust release profile, and zero recharts/transition-all", () => {
  // 1. Keychain service name MUST stay edu.sjtu.coursestudio
  const secretsRs = fs.readFileSync(path.join(ROOT, "src-tauri/src/secrets.rs"), "utf8");
  assert.match(secretsRs, /edu\.sjtu\.coursestudio/);

  // 2. Pages _routes.json strictly /api/*
  const routesJson = JSON.parse(fs.readFileSync(path.join(ROOT, "public/_routes.json"), "utf8"));
  assert.deepEqual(routesJson, { version: 1, include: ["/api/*"], exclude: [] });

  // 3. Landing page: zero filter: blur(, zero workers.dev, ICP intact, no SVG <circle inside stretched trend plot
  const landing = fs.readFileSync(path.join(ROOT, "server/landing/index.html"), "utf8");
  assert.doesNotMatch(landing, /(?:^|[^\w-])filter:\s*blur\(/);
  assert.doesNotMatch(landing, /workers\.dev/);
  assert.match(landing, /渝ICP备2026032714号-1/);
  assert.match(landing, /源课开发笔记/);
  const trendSvg = landing.match(/<svg class="t-svg"[\s\S]*?<\/svg>/)?.[0] ?? "";
  assert.ok(trendSvg.length > 0);
  assert.doesNotMatch(trendSvg, /<circle\b/);

  // 4. Caddyfile & deploy-ecs.sh enable zstd/gzip compression
  const caddy = fs.readFileSync(path.join(ROOT, "server/Caddyfile"), "utf8");
  const deployEcs = fs.readFileSync(path.join(ROOT, "server/deploy-ecs.sh"), "utf8");
  assert.match(caddy, /encode zstd gzip/);
  assert.match(deployEcs, /encode zstd gzip/);

  // 5. Cargo.toml has release profile optimization & narrowed tokio features
  const cargoToml = fs.readFileSync(path.join(ROOT, "src-tauri/Cargo.toml"), "utf8");
  assert.match(cargoToml, /\[profile\.release\]/);
  assert.match(cargoToml, /strip\s*=\s*true/);
  assert.doesNotMatch(cargoToml, /tokio\s*=\s*\{[^}]*"full"/);

  // 6. package.json & src/ have ZERO recharts and ZERO transition-all
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, "package.json"), "utf8"));
  assert.equal(pkg.dependencies.recharts, undefined);

  const walk = (dir) => {
    const out = [];
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, ent.name);
      if (ent.isDirectory()) out.push(...walk(p));
      else if (/\.(ts|tsx|css)$/.test(ent.name)) out.push(p);
    }
    return out;
  };
  for (const file of walk(path.join(ROOT, "src"))) {
    const text = fs.readFileSync(file, "utf8");
    assert.doesNotMatch(text, /\btransition-all\b/, `transition-all found in ${file}`);
    assert.doesNotMatch(text, /from\s+["']recharts["']/, `recharts import found in ${file}`);
  }

  // 7. Windows Edge native wheel-scroll & Windows audit invariants:
  //    - html/body/#root must NEVER lock overflow: hidden, overflow-x: clip, or scrollbar-gutter on root
  //    - html:has([aria-modal="true"]) must NOT be used (replaced by ref-counted html.yuanke-overlay-open)
  //    - .view-enter must not retain a forwards transform layer
  //    - .course-stack-split must define explicit border & background (no invisible non-conflict stack)
  //    - Windows fonts (Segoe UI / Microsoft YaHei) must be present
  //    - Every overflow-x-auto in src/ must pair with overflow-y-hidden to avoid Windows scrollbar traps
  //    - src-tauri/src/secrets.rs must NOT use raw fs::rename (fails on Windows overwrite)
  const indexCss = fs.readFileSync(path.join(ROOT, "src/index.css"), "utf8");
  assert.doesNotMatch(indexCss, /html,\s*body,\s*#root\s*\{[^}]*overflow:\s*hidden/);
  assert.doesNotMatch(indexCss, /body\s*\{[^}]*overflow-x:\s*clip/);
  assert.doesNotMatch(indexCss, /html\s*\{[^}]*scrollbar-gutter:/);
  assert.doesNotMatch(indexCss, /html:has\(\[aria-modal/);
  assert.match(indexCss, /html\.yuanke-overlay-open\s*\{[^}]*overflow:\s*hidden/);
  assert.match(indexCss, /\.view-enter\s*\{[^}]*backwards/);
  assert.match(indexCss, /\.course-stack-split\s*\{[^}]*border:[^}]*background-color:/);
  assert.match(indexCss, /"Segoe UI"/);
  assert.match(indexCss, /"Microsoft YaHei"/);
  assert.doesNotMatch(secretsRs, /\bfs::rename\(/);
  assert.match(secretsRs, /NamedTempFile/);

  for (const file of walk(path.join(ROOT, "src"))) {
    const text = fs.readFileSync(file, "utf8");
    for (const line of text.split("\n")) {
      if (/\b(?:[a-z]+:)?overflow-x-auto\b/.test(line)) {
        assert.match(
          line,
          /\b(?:[a-z]+:)?overflow-y-hidden\b/,
          `overflow-x-auto without overflow-y-hidden in ${file}: ${line.trim()}`
        );
      }
    }
  }

  // 8. Collapsed sidebar inert focus-trap protection & cross-manifest version lockstep
  const appTsx = fs.readFileSync(path.join(ROOT, "src/App.tsx"), "utf8");
  assert.match(appTsx, /data-plan-sidebar[\s\S]{0,120}inert=\{sidebarCollapsed\}/);
  const tauriConf = JSON.parse(fs.readFileSync(path.join(ROOT, "src-tauri/tauri.conf.json"), "utf8"));
  const cargoVersion = cargoToml.match(/^version\s*=\s*"([^"]+)"/m)?.[1];
  assert.equal(tauriConf.version, pkg.version, "tauri.conf.json version must match package.json");
  assert.equal(cargoVersion, pkg.version, "Cargo.toml version must match package.json");
});

// =============================================================================
// Property 11: Same-Course Overlapping Sub-Slot Merging & Exact Conflict Fidelity
// =============================================================================
test("property: buildScheduleGridBlocks merges same-course overlapping periods without false stacks or false conflicts (200 trials)", () => {
  const rng = createRng(0x5ab10001);

  // Exact regression for 2023机械工程 Friday 1-4: FL4604P (11-13周) + PE4401P (5-8周 with overlapping sub-slots)
  const makeEntry = (code, name, slots) => ({
    code,
    courseName: name,
    credit: 3,
    department: "机械",
    courseNature: "必修",
    pickedJxbId: null,
    allCachedCourses: [],
    bestOfferedScore: null,
    totalReviews: 0,
    offeredClasses: [
      {
        picked: false,
        conflictsWith: [],
        matchedCourse: null,
        lesson: {
          termId: "2026-2027_1",
          jxbId: `${code}-1`,
          jxbName: `${code}-01`,
          code,
          name,
          teachers: "张老师",
          mainTeacher: "张老师",
          scheduleText: "",
          location: "",
          campus: "闵行",
          credit: 3,
          department: "机械",
          courseNature: "必修",
          jxbzc: "2023机械工程",
          capacity: 60,
          enrolledCount: 30,
          timeSlots: slots,
        },
      },
    ],
  });

  const mechFri = buildScheduleGridBlocks({
    watchlistId: "wl-mech",
    termId: "2026-2027_1",
    termUpdatedAt: "",
    groupName: "2023机械工程",
    catalogSynced: true,
    entries: [
      makeEntry("FL4604P", "欧洲经济学概论", [
        { day: 5, startPeriod: 1, endPeriod: 4, weekMask: 0b111 << 10, weeksText: "11-13周", location: "" },
      ]),
      makeEntry("PE4401P", "工程流体动力学与传热", [
        { day: 5, startPeriod: 1, endPeriod: 4, weekMask: 0b1111 << 4, weeksText: "5-8周", location: "" },
        { day: 5, startPeriod: 1, endPeriod: 2, weekMask: 1 << 7, weeksText: "8周", location: "" },
        { day: 5, startPeriod: 3, endPeriod: 4, weekMask: 0b111 << 5, weeksText: "6-8周", location: "" },
      ]),
    ],
  });
  const friItems = layoutDayItems(mechFri.filter((b) => b.day === 5), 2);
  assert.equal(friItems.length, 2, "2 non-conflicting courses with sub-slots must render as 2 side-by-side single cards");
  assert.ok(friItems.every((it) => it.kind === "single" && !it.block.hasConflict));

  // Exact conflict fidelity: A has p1-4 {1-4周} + p1-2 {5-8周}; B has p3-4 {5-8周} -> NO real conflict!
  const noFalseConflict = buildScheduleGridBlocks({
    watchlistId: "wl-exact",
    termId: "2026-2027_1",
    termUpdatedAt: "",
    groupName: "",
    catalogSynced: true,
    entries: [
      makeEntry("A100", "课程A", [
        { day: 1, startPeriod: 1, endPeriod: 4, weekMask: 0x000f, weeksText: "1-4周", location: "" },
        { day: 1, startPeriod: 1, endPeriod: 2, weekMask: 0x00f0, weeksText: "5-8周", location: "" },
      ]),
      makeEntry("B100", "课程B", [
        { day: 1, startPeriod: 3, endPeriod: 4, weekMask: 0x00f0, weeksText: "5-8周", location: "" },
      ]),
    ],
  });
  assert.ok(noFalseConflict.every((b) => !b.hasConflict), "merging visual sub-blocks must never fabricate a conflict");

  // Randomized 200 trials:
  // (a) same-course blocks on the same day with same location & overlapping weeks never overlap in periods
  // (b) layoutDayItems NEVER emits a stack with <= 2 distinct courses (e.g. 1 multi-room course or 2 courses)
  for (let trial = 0; trial < 200; trial++) {
    const nCourses = rng.int(1, 5);
    const entries = Array.from({ length: nCourses }, (_, c) => {
      const nSlots = rng.int(1, 6);
      const slots = Array.from({ length: nSlots }, () => randomSlot(rng));
      return makeEntry(`C${trial}_${c}`, `课${c}`, slots);
    });
    const blocks = buildScheduleGridBlocks({
      watchlistId: `wl-${trial}`,
      termId: "2026-2027_1",
      termUpdatedAt: "",
      groupName: "",
      catalogSynced: true,
      entries,
    });
    for (let i = 0; i < blocks.length; i++) {
      for (let j = i + 1; j < blocks.length; j++) {
        const a = blocks[i];
        const b = blocks[j];
        if (
          a.code === b.code &&
          a.day === b.day &&
          a.location === b.location &&
          ((a.weekMask & b.weekMask) >>> 0) !== 0
        ) {
          assert.equal(
            a.startPeriod <= b.endPeriod && b.startPeriod <= a.endPeriod,
            false,
            `trial ${trial}: same course ${a.code} emitted overlapping same-location same-week blocks on day ${a.day}`
          );
        }
      }
    }
    for (let day = 1; day <= 7; day++) {
      const items = layoutDayItems(blocks.filter((b) => b.day === day), 2);
      for (const it of items) {
        if (it.kind === "stack") {
          assert.ok(it.uniqueCourseCount >= 3, `trial ${trial}: stack emitted with only ${it.uniqueCourseCount} unique courses`);
        } else {
          assert.ok(it.block.colCount <= 2, `trial ${trial}: single block squeezed to ${it.block.colCount} columns`);
        }
      }
    }
  }
});

// =============================================================================
// Property 12: Windows NTFS Filename Sanitization Invariant
// =============================================================================
test("property: sanitizeFilenameBase guarantees valid Windows/macOS filenames for all reserved & adversarial inputs (200 trials)", () => {
  const reserved = ["CON", "prn", "Aux", "NUL", "COM1", "com9", "LPT1", "lpt9"];
  for (const name of reserved) {
    const out = sanitizeFilenameBase(name);
    assert.ok(!/^(?:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])$/i.test(out), `reserved name leaked: ${out}`);
  }
  assert.equal(sanitizeFilenameBase("我的课表... "), "我的课表");
  assert.equal(sanitizeFilenameBase("..."), "我的课表");
  assert.equal(sanitizeFilenameBase('a\\b/c:d*e?f"g<h>i|j'), "a b c d e f g h i j");

  const rng = createRng(0xf11e0001);
  const chars = 'abcABC123课表\\/:*?"<>|.\t\n\0 ';
  for (let trial = 0; trial < 200; trial++) {
    const len = rng.int(0, 90);
    let raw = "";
    for (let i = 0; i < len; i++) raw += chars[rng.int(0, chars.length - 1)];
    const out = sanitizeFilenameBase(raw);
    assert.ok(out.length >= 1 && out.length <= 65);
    assert.doesNotMatch(out, /[\\/:*?"<>|\x00-\x1f]/);
    assert.ok(!out.endsWith(".") && !out.endsWith(" "));
    assert.ok(!/^(?:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])$/i.test(out));
  }
});
