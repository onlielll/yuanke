import { useViewSignal } from "@/lib/useViewSignal";
import React from "react";
import {
  CalendarCheck,
  Check,
  Copy,
  Filter,
  HeartHandshake,
  Loader2,
  MapPin,
  Plus,
  Sparkles,
  Wand2,
} from "lucide-react";
import { api, copyTextSafe, isTauriRuntime } from "@/lib/tauri";
import { cn, extractErrorMessage } from "@/lib/utils";
import type {
  CatalogLesson,
  CourseItem,
  WatchlistSchedulePayload,
} from "@/types/ipc";
import {
  type AutoSchedulePreferences,
  type BuddySchedulePayload,
  buildOccupancyBoard,
  collectOccupiedSlots,
  computeSharedFreeWindows,
  decodeBuddySchedule,
  encodeBuddySchedule,
  filterSmartPickLessons,
  generateAutoSchedules,
  type GeneratedSchedulePlan,
  type AutoScheduleResult,
  isPeCourse,
  lessonConflictsWithBoard,
  matchesGenedModule,
} from "@/lib/scheduleEngine";
import { Badge, Button, Card, Input, Modal, SegmentedControl, Select } from "@/components/ui/primitives";
import { RatingBadge } from "@/components/RatingBadge";

import { useEffectiveLessons } from "@/lib/watchlistQueries";

export type ScheduleToolTab = "smart_pick" | "auto_plan" | "buddy";

const OFFICIAL_COMMUNITY_CATEGORIES = new Set([
  "人文学科",
  "社会科学",
  "自然科学",
  "工程科学与技术",
  "艺术修养（2022）",
  "中华优秀传统文化（2022）",
]);

const GENED_FILTERS = [
  { value: "", label: "全部类别" },
  { value: "__PE__", label: "体育课" },
  { value: "人文学科", label: "人文学科" },
  { value: "社会科学", label: "社会科学" },
  { value: "自然科学", label: "自然科学" },
  { value: "工程科学与技术", label: "工程科学与技术" },
  { value: "艺术修养（2022）", label: "艺术修养（2022）" },
  { value: "中华优秀传统文化（2022）", label: "中华优秀传统文化" },
  { value: "通识核心课程", label: "全部通识核心" },
  { value: "公共选修课", label: "公共选修课" },
  { value: "新生研讨课", label: "新生研讨课" },
];

const DAY_FILTERS = [
  { value: "0", label: "全部星期" },
  { value: "1", label: "周一" },
  { value: "2", label: "周二" },
  { value: "3", label: "周三" },
  { value: "4", label: "周四" },
  { value: "5", label: "周五" },
  { value: "6", label: "周六" },
  { value: "7", label: "周日" },
];

const PERIOD_BANDS = [
  { value: "", label: "全部时段", start: 1, end: 14 },
  { value: "early", label: "早 1-2 节", start: 1, end: 2 },
  { value: "morning", label: "上午 3-5 节", start: 3, end: 5 },
  { value: "afternoon", label: "下午 6-10 节", start: 6, end: 10 },
  { value: "evening", label: "晚间 11-14 节", start: 11, end: 14 },
];

function periodToBand(period: number): string {
  if (period <= 2) return "early";
  if (period <= 5) return "morning";
  if (period <= 10) return "afternoon";
  return "evening";
}

const CAMPUS_FILTERS = [
  { value: "", label: "全部校区" },
  { value: "闵行", label: "闵行校区" },
  { value: "徐汇", label: "徐汇校区" },
];

const DAYS = ["", "周一", "周二", "周三", "周四", "周五", "周六", "周日"];

export function ScheduleToolsModal({
  open,
  hasJcourseKey,
  initialTab = "smart_pick",
  initialCategory = "通识核心课程",
  initialSlotFilter = null,
  initialBuddyToken = "",
  onClose,
  watchlistId,
  watchlistName,
  schedule,
  onApplied,
  onOpenTeacher,
}: {
  open: boolean;
  hasJcourseKey: boolean;
  initialTab?: ScheduleToolTab;
  initialCategory?: string;
  initialSlotFilter?: { day: number; period: number; endPeriod?: number; weekMask?: number; initialQuery?: string } | null;
  initialBuddyToken?: string;
  onClose: () => void;
  watchlistId: string | null;
  watchlistName: string;
  schedule: WatchlistSchedulePayload | undefined;
  onApplied: () => Promise<void>;
  onOpenTeacher?: (name: string, teacherId?: number | null) => void;
}) {
  const viewSignal = useViewSignal();
  const [tab, setTab] = React.useState<ScheduleToolTab>(initialTab);
  const [termId, setTermId] = React.useState<string>("");
  const [loadedTermId, setLoadedTermId] = React.useState<string>("");
  const [catalogPages, setAllLessons] = React.useState<CatalogLesson[]>([]);
  const allLessons = useEffectiveLessons(loadedTermId, catalogPages);
  const [catalogLoading, setCatalogLoading] = React.useState(false);
  const catalogReqSeqRef = React.useRef(0);
  const [error, setError] = React.useState<string | null>(null);
  const [addedPickByCode, setAddedPickByCode] = React.useState<Record<string, string>>({});
  const planScopeRef = React.useRef("");
  const smartPickListRef = React.useRef<HTMLDivElement | null>(null);
  const currentPlanScope = `${watchlistId ?? ""}:${schedule?.termId ?? ""}`;
  planScopeRef.current = currentPlanScope;
  React.useEffect(() => {
    setAddedPickByCode({});
    setShowExistingCourses(false);
    setVisibleLimit(80);
  }, [open, watchlistId, schedule?.termId]);

  // Tab 1: Smart Pick filters
  const [genedCategory, setGenedCategory] = React.useState(initialCategory);
  const [campus, setCampus] = React.useState("闵行");
  const [dayFilter, setDayFilter] = React.useState<string>("0");
  const [periodBand, setPeriodBand] = React.useState<string>("");
  const [keyword, setKeyword] = React.useState("");
  const [avoidEarly8Pick, setAvoidEarly8Pick] = React.useState(false);
  const [onlyNonConflict, setOnlyNonConflict] = React.useState(true);
  const [showExistingCourses, setShowExistingCourses] = React.useState(false);
  const [visibleLimit, setVisibleLimit] = React.useState(80);
  const [categoryLoading, setCategoryLoading] = React.useState(false);
  const [categoryFallbackNote, setCategoryFallbackNote] = React.useState<string | null>(null);
  const [categoryCourses, setCategoryCourses] = React.useState<CourseItem[] | null>(null);
  const categoryCacheRef = React.useRef<Map<string, CourseItem[]>>(new Map());

  // Tab 2: Auto Plan
  const [selectedCodes, setSelectedCodes] = React.useState<Set<string>>(new Set());
  const [prefs, setPrefs] = React.useState<AutoSchedulePreferences>({
    avoidEarly8: true,
    avoidEvening: false,
    preferFreeHalfDay: true,
    preferHighScore: true,
    avoidLongStreak: true,
    excludeUnknownTime: false,
  });
  const [result, setResult] = React.useState<AutoScheduleResult | null>(null);
  const [applyingPlanId, setApplyingPlanId] = React.useState<string | null>(null);

  // Tab 3: Buddy Schedule
  const [myNickname, setMyNickname] = React.useState("我");
  const [copiedCode, setCopiedCode] = React.useState(false);
  const [copiedLink, setCopiedLink] = React.useState(false);
  const [buddyInput, setBuddyInput] = React.useState(initialBuddyToken);
  const [buddyData, setBuddyData] = React.useState<BuddySchedulePayload | null>(null);
  const [buddyFilterCat, setBuddyFilterCat] = React.useState("通识核心课程");

  React.useEffect(() => {
    if (open) {
      setTab(initialTab);
      setError(null);
      setGenedCategory(initialCategory);
      setShowExistingCourses(false);
      setVisibleLimit(80);
      if (initialSlotFilter) {
        setDayFilter(String(initialSlotFilter.day));
        setPeriodBand(periodToBand(initialSlotFilter.period));
        setKeyword(initialSlotFilter.initialQuery ?? "");
        if (initialSlotFilter.endPeriod) {
          setOnlyNonConflict(true);
          setAvoidEarly8Pick(false);
          setCampus("");
        }
      } else {
        setDayFilter("0");
        setPeriodBand("");
      }
      if (initialBuddyToken) {
        setBuddyInput(initialBuddyToken);
        const decoded = decodeBuddySchedule(initialBuddyToken);
        if (decoded) {
          if (decoded.termId && schedule?.termId && decoded.termId !== schedule.termId) {
            setBuddyData(null);
            setError(
              `对方口令为「${decoded.termId.replace("_", " 第")}学期」，与当前方案（${schedule.termId.replace("_", " 第")}学期）不同，无法比较共同空闲时段。`
            );
          } else {
            setBuddyData(decoded);
          }
        }
      }
    }
  }, [open, initialTab, initialCategory, initialSlotFilter, initialBuddyToken]);

  React.useEffect(() => {
    setResult(null);
    if (!open || !schedule) return;
    const initial = new Set(
      schedule.entries.filter((e) => e.offeredClasses.length > 0).map((e) => e.code)
    );
    setSelectedCodes(initial);
  }, [open, watchlistId, schedule?.watchlistId, schedule?.termId, schedule?.entries]);

  // Load ALL semester lessons for Tab 1 & Tab 3 (paginated until total, race-safe across term switches)
  React.useEffect(() => {
    if (!open) return;
    if (tab !== "smart_pick" && tab !== "buddy") return;
    const expectedTerm = schedule?.termId || termId;
    if (expectedTerm && loadedTermId === expectedTerm && allLessons.length > 0) return;

    const seq = ++catalogReqSeqRef.current;
    const controller = new AbortController();
    setCatalogLoading(true);
    setError(null);
    (async () => {
      try {
        let target = schedule?.termId || termId;
        if (!target) {
          const sems = await api.listCatalogSemesters(false, controller.signal);
          if (sems.length > 0) target = sems[0].termId;
        }
        if (!target || catalogReqSeqRef.current !== seq) return;
        await api.syncCatalogSemester(target, false, controller.signal);
        const collected: CatalogLesson[] = [];
        let offset = 0;
        const pageSize = 2000;
        for (let guard = 0; guard < 20; guard++) {
          if (catalogReqSeqRef.current !== seq) return;
          const res = await api.queryCatalogLessons({
            termId: target,
            limit: pageSize,
            offset,
          });
          collected.push(...res.items);
          offset += res.items.length;
          if (res.items.length === 0 || collected.length >= res.total) break;
        }
        if (catalogReqSeqRef.current === seq) {
          setTermId(target);
          setLoadedTermId(target);
          setAllLessons(collected);
        }
      } catch (e) {
        if (catalogReqSeqRef.current === seq) setError(extractErrorMessage(e));
      } finally {
        if (catalogReqSeqRef.current === seq) setCatalogLoading(false);
      }
    })();
    return () => { controller.abort(); catalogReqSeqRef.current++; };
  }, [open, tab, schedule?.termId, termId, loadedTermId, allLessons.length]);

  const myOccupiedSlots = React.useMemo(
    () => (schedule ? collectOccupiedSlots(schedule.entries, schedule.groupName) : []),
    [schedule]
  );

  const myOccupiedBoard = React.useMemo(
    () => buildOccupancyBoard(myOccupiedSlots),
    [myOccupiedSlots]
  );

  const activeLessons = React.useMemo(() => {
    const expected = schedule?.termId || termId;
    if (expected && loadedTermId !== expected) return [];
    return allLessons;
  }, [allLessons, loadedTermId, schedule?.termId, termId]);

  const indexedLessons = React.useMemo(
    () =>
      activeLessons.map((lesson) => {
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
      }),
    [activeLessons]
  );

  // Fetch official community category list when user picks a precise gen-ed module
  React.useEffect(() => {
    if (!open || tab !== "smart_pick") return;
    const prefix = genedCategory === "__PE__" ? initialSlotFilter?.initialQuery : "";
    if (!hasJcourseKey || (!prefix && !OFFICIAL_COMMUNITY_CATEGORIES.has(genedCategory))) {
      setCategoryCourses(null);
      setCategoryFallbackNote(
        !hasJcourseKey && OFFICIAL_COMMUNITY_CATEGORIES.has(genedCategory)
          ? "未连接选课社区，当前按开课目录的课程性质与名称近似筛选（已排除专业必修课）；填写个人 Key 后可按社区模块精确筛选。"
          : null
      );
      setCategoryLoading(false);
      return;
    }
    const cached = categoryCacheRef.current.get(prefix || genedCategory);
    if (cached) {
      setCategoryCourses(cached);
      setCategoryFallbackNote(null);
      setCategoryLoading(false);
      return;
    }

    const controller = new AbortController();
    setCategoryCourses(null);
    setCategoryLoading(true);
    setCategoryFallbackNote(null);
    (async () => {
      try {
        const items: CourseItem[] = [];
        let page = 1;
        let total = Infinity;
        for (let guard = 0; guard < 15; guard++) {
          if (controller.signal.aborted) return;
          const res = await api.searchCourses({
            query: prefix || "",
            categories: prefix ? null : [genedCategory],
            orderBy: "rating_score",
            page,
            pageSize: 100,
          }, controller.signal);
          items.push(...res.items);
          total = res.total;
          if (res.items.length === 0 || items.length >= total) break;
          page += 1;
        }
        if (!controller.signal.aborted) {
          categoryCacheRef.current.set(prefix || genedCategory, items);
          setCategoryCourses(items);
        }
      } catch {
        if (!controller.signal.aborted) {
          setCategoryCourses(null);
          setCategoryFallbackNote("未连接选课社区，当前按开课院系与课号近似筛选。");
        }
      } finally {
        if (!controller.signal.aborted) setCategoryLoading(false);
      }
    })();

    return () => {
      controller.abort();
    };
  }, [open, tab, genedCategory, hasJcourseKey, initialSlotFilter]);

  const schedulePickedByCode = React.useMemo(() => {
    const map = new Map<string, string>();
    for (const e of schedule?.entries ?? []) {
      if (e.pickedJxbId) map.set(e.code, e.pickedJxbId);
    }
    return map;
  }, [schedule?.entries]);

  const isLessonPicked = (lesson: CatalogLesson) => {
    const activeJxb = addedPickByCode[lesson.code] ?? schedulePickedByCode.get(lesson.code);
    return activeJxb === lesson.jxbId;
  };

  React.useEffect(() => {
    setVisibleLimit(80);
    if (smartPickListRef.current) smartPickListRef.current.scrollTop = 0;
  }, [genedCategory, campus, dayFilter, periodBand, keyword, onlyNonConflict, avoidEarly8Pick, showExistingCourses]);

  // Tab 1 filtered lessons (with official category intersection, conflict labeling & accurate diagnostics)
  const smartPick = React.useMemo(() => {
    const band = PERIOD_BANDS.find((b) => b.value === periodBand) ?? PERIOD_BANDS[0];
    return filterSmartPickLessons({
      indexedLessons,
      entries: schedule?.entries ?? [],
      groupName: schedule?.groupName,
      myOccupiedBoard,
      genedCategory,
      officialCommunityCategories: OFFICIAL_COMMUNITY_CATEGORIES,
      categoryCourses,
      campus,
      dayFilter: Number(dayFilter),
      periodBand,
      bandStart: band.start,
      bandEnd: band.end,
      initialSlotFilter,
      initialSlotBand: initialSlotFilter ? periodToBand(initialSlotFilter.period) : undefined,
      avoidEarly8: avoidEarly8Pick,
      onlyNonConflict,
      showExisting: showExistingCourses,
      keyword,
    });
  }, [
    indexedLessons,
    initialSlotFilter,
    categoryCourses,
    schedule?.entries,
    schedule?.groupName,
    campus,
    genedCategory,
    dayFilter,
    periodBand,
    avoidEarly8Pick,
    onlyNonConflict,
    showExistingCourses,
    myOccupiedBoard,
    keyword,
  ]);
  const smartPickResults = React.useMemo(
    () => smartPick.items.slice(0, visibleLimit),
    [smartPick.items, visibleLimit]
  );
  const activeTermLabel = React.useMemo(() => {
    const raw = schedule?.termId || termId;
    return raw ? `${raw.replace("_", " 第")}学期` : "";
  }, [schedule?.termId, termId]);

  // Tab 3 buddy calculations
  const myShareToken = React.useMemo(() => {
    return encodeBuddySchedule(
      myNickname || watchlistName || "我",
      schedule?.termId || termId || "",
      myOccupiedSlots
    );
  }, [myNickname, watchlistName, schedule?.termId, termId, myOccupiedSlots]);

  const sharedFreeWindows = React.useMemo(() => {
    if (!buddyData) return [];
    return computeSharedFreeWindows(myOccupiedSlots, buddyData.slots);
  }, [myOccupiedSlots, buddyData]);

  const buddyRecommendedLessons = React.useMemo(() => {
    if (!buddyData) return [];
    const combinedBoard = buildOccupancyBoard([
      ...myOccupiedSlots,
      ...buddyData.slots.map((s) => ({
        day: s.d,
        startPeriod: s.s,
        endPeriod: s.e,
        weekMask: s.w,
      })),
    ]);
    const out: CatalogLesson[] = [];
    for (const item of indexedLessons) {
      const l = item.lesson;
      if (l.timeSlots.length === 0) continue;
      if (buddyFilterCat === "__PE__") {
        if (!item.isPe) continue;
      } else if (buddyFilterCat) {
        if (!matchesGenedModule(l, buddyFilterCat)) continue;
      }
      if (lessonConflictsWithBoard(l, combinedBoard)) continue;
      out.push(l);
      if (out.length >= 40) break;
    }
    return out;
  }, [indexedLessons, myOccupiedSlots, buddyData, buddyFilterCat]);

  const handleAddLessonToWatchlist = async (lesson: CatalogLesson) => {
    if (!watchlistId) return;
    const expected = schedule?.termId || termId;
    if (expected && loadedTermId !== expected) return;
    const scopeAtStart = planScopeRef.current;
    try {
      setError(null);
      await api.addCodesToWatchlist(watchlistId, [lesson.code]);
      const targetTerm = schedule?.termId || termId;
      if (targetTerm) {
        if (!schedule?.termId) {
          await api.setWatchlistTerm(watchlistId, targetTerm, schedule?.groupName || null);
        }
        await api.setWatchlistPick(watchlistId, lesson.code, targetTerm, lesson.jxbId);
      }
      if (planScopeRef.current === scopeAtStart) {
        setAddedPickByCode((prev) => ({ ...prev, [lesson.code]: lesson.jxbId }));
      }
      await onApplied();
      if (hasJcourseKey && !viewSignal.current?.aborted) {
        void api.syncWatchlistCodes(watchlistId, [lesson.code], false, viewSignal.current, true)
          .then(onApplied).catch(() => {});
      }
    } catch (e) {
      setError(extractErrorMessage(e));
    }
  };

  const handleGeneratePlans = () => {
    if (!schedule) return;
    setError(null);
    const res = generateAutoSchedules(schedule.entries, selectedCodes, prefs, 5, 12000, {
      groupName: schedule.groupName,
    });
    setResult(res);
  };

  const handleApplyPlan = async (plan: GeneratedSchedulePlan) => {
    if (!watchlistId || !schedule?.termId) return;
    setApplyingPlanId(plan.id);
    setError(null);
    try {
      const picks = Object.fromEntries(plan.picks.map(p => [p.code, p.offered.lesson.jxbId]));
      const expected = Object.fromEntries(schedule.entries.map(e => [e.code, e.pickedJxbId]));
      await api.applySchedulePicks(watchlistId, schedule.termId, picks, expected, plan.hasUnknownTime);
      await onApplied();
      requestAnimationFrame(() => onClose());
    } catch (e) {
      setError(extractErrorMessage(e));
    } finally {
      setApplyingPlanId(null);
    }
  };

  const handleCopyMyToken = async (asLink: boolean) => {
    const content =
      asLink && !isTauriRuntime()
        ? `${window.location.origin}${window.location.pathname}#buddy=${myShareToken}`
        : myShareToken;
    try {
      setError(null);
      await copyTextSafe(content);
      if (asLink) {
        setCopiedLink(true);
        setTimeout(() => setCopiedLink(false), 2000);
      } else {
        setCopiedCode(true);
        setTimeout(() => setCopiedCode(false), 2000);
      }
    } catch (e) {
      setError(extractErrorMessage(e));
    }
  };

  const handleParseBuddy = () => {
    const decoded = decodeBuddySchedule(buddyInput);
    if (!decoded) {
      setBuddyData(null);
      setError("无法识别这段课表口令，请确认完整复制了以 YK1: 开头的内容。");
      return;
    }
    if (decoded.termId && schedule?.termId && decoded.termId !== schedule.termId) {
      setBuddyData(null);
      setError(
        `对方口令为「${decoded.termId.replace("_", " 第")}学期」，与当前方案（${schedule.termId.replace("_", " 第")}学期）不同，无法比较共同空闲时段。`
      );
      return;
    }
    setError(null);
    setBuddyData(decoded);
  };

  return (
    <Modal
      open={open}
      onClose={onClose}
      title="选课助手工具箱"
      subtitle="不撞课筛通识、避早八自动排课、和搭子拼课表"
      maxWidth="max-w-4xl"
    >
      <div className="space-y-4">
        <SegmentedControl
          value={tab}
          onChange={(next) => {
            setTab(next);
            setError(null);
          }}
          options={[
            { value: "smart_pick", icon: Filter, label: "不撞课淘好课" },
            { value: "auto_plan", icon: Wand2, label: "智能排课" },
            { value: "buddy", icon: HeartHandshake, label: "搭子拼课表" },
          ]}
        />

        {error && (
          <div className="rounded-lg border border-bad/30 bg-bad-soft px-3 py-2 text-xs text-bad">
            {error}
          </div>
        )}

        {/* TAB 1: Smart Pick */}
        {tab === "smart_pick" && (
          <div className="space-y-3">
            <Card className="p-3.5 space-y-2.5 bg-surface-subtle/35">
              <div className="flex flex-wrap items-center gap-2">
                <Select
                  value={genedCategory}
                  onChange={(e) => setGenedCategory(e.target.value)}
                  className="w-32 shrink-0"
                >
                  {GENED_FILTERS.map((f) => (
                    <option key={f.value} value={f.value}>
                      {f.label}
                    </option>
                  ))}
                </Select>
                <Select
                  value={campus}
                  onChange={(e) => setCampus(e.target.value)}
                  className="w-28 shrink-0"
                >
                  {CAMPUS_FILTERS.map((f) => (
                    <option key={f.value} value={f.value}>
                      {f.label}
                    </option>
                  ))}
                </Select>
                <Select
                  value={dayFilter}
                  onChange={(e) => setDayFilter(e.target.value)}
                  className="w-26 shrink-0"
                >
                  {DAY_FILTERS.map((f) => (
                    <option key={f.value} value={f.value}>
                      {f.label}
                    </option>
                  ))}
                </Select>
                <Select
                  value={periodBand}
                  onChange={(e) => setPeriodBand(e.target.value)}
                  className="w-32 shrink-0"
                >
                  {PERIOD_BANDS.map((f) => (
                    <option key={f.value} value={f.value}>
                      {f.label}
                    </option>
                  ))}
                </Select>
                <Input
                  value={keyword}
                  onChange={(e) => setKeyword(e.target.value)}
                  placeholder={
                    genedCategory === "__PE__"
                      ? "搜项目或老师（如 羽毛球、游泳、篮球）…"
                      : "搜课程名、老师或星期…"
                  }
                  className="min-w-[160px] flex-1"
                />
              </div>

              {initialSlotFilter &&
                dayFilter === String(initialSlotFilter.day) &&
                periodBand === periodToBand(initialSlotFilter.period) && (
                  <div className="flex items-center justify-between gap-2 rounded-lg bg-accent-soft/60 px-2.5 py-1.5 text-[11.5px] text-secondary">
                    <span>
                      已按{" "}
                      <strong className="font-medium text-foreground">
                        {DAYS[initialSlotFilter.day]} ·{" "}
                        {PERIOD_BANDS.find((b) => b.value === periodBand)?.label}
                      </strong>
                      （第 {initialSlotFilter.period}{initialSlotFilter.endPeriod ? "–" + initialSlotFilter.endPeriod : ""} 节）筛选，可随时切回全部时段。
                    </span>
                    <button
                      type="button"
                      onClick={() => setPeriodBand("")}
                      className="shrink-0 font-medium text-accent hover:underline cursor-pointer"
                    >
                      看全天
                    </button>
                  </div>
                )}

              <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                <div className="flex flex-wrap items-center gap-3">
                  <label className="inline-flex items-center gap-1.5 cursor-pointer text-secondary">
                    <input
                      type="checkbox"
                      checked={onlyNonConflict}
                      onChange={(e) => setOnlyNonConflict(e.target.checked)}
                      className="rounded border-border accent-accent"
                    />
                    自动隐藏与当前课表冲突的班次
                  </label>
                  <label className="inline-flex items-center gap-1.5 cursor-pointer text-secondary">
                    <input
                      type="checkbox"
                      checked={avoidEarly8Pick}
                      onChange={(e) => setAvoidEarly8Pick(e.target.checked)}
                      className="rounded border-border accent-accent"
                    />
                    避开早八（1-2 节）
                  </label>
                </div>
                <span className="text-[11px] text-muted">
                  {activeTermLabel ? `${activeTermLabel} · ` : ""}
                  当前已占 {myOccupiedSlots.length} 个时段 · 匹配 {smartPick.items.length} 班
                  {smartPick.items.length > smartPickResults.length
                    ? `（展示前 ${smartPickResults.length} 班）`
                    : ""}
                </span>
              </div>
            </Card>

            {categoryFallbackNote && (
              <div className="rounded-lg border border-warn/25 bg-warn-soft/35 px-3 py-1.5 text-[11.5px] text-warn">
                {categoryFallbackNote}
              </div>
            )}

            {!catalogLoading && categoryLoading && (
              <p className="text-xs text-muted">已按开课目录筛选，正在核对社区分类和评分…</p>
            )}
            {catalogLoading ? (
              <div className="flex h-48 items-center justify-center gap-2 text-xs text-muted">
                <Loader2 className="h-4 w-4 animate-spin text-accent" />
                正在加载本学期全校开课目录…
              </div>
            ) : smartPickResults.length === 0 ? (
              <div className="rounded-xl border border-dashed border-border px-4 py-10 text-center text-xs text-muted space-y-2.5">
                {smartPick.hidden.conflict > 0 ? (
                  <>
                    <p>找到 {smartPick.hidden.conflict} 个匹配班次，但均与当前课表时间冲突而被隐藏。</p>
                    <Button variant="outline" size="sm" onClick={() => setOnlyNonConflict(false)}>
                      显示冲突班次
                    </Button>
                  </>
                ) : smartPick.hidden.early8 > 0 ? (
                  <>
                    <p>找到 {smartPick.hidden.early8} 个匹配班次，但均包含早八（1-2 节）而被隐藏。</p>
                    <Button variant="outline" size="sm" onClick={() => setAvoidEarly8Pick(false)}>
                      取消“避开早八”
                    </Button>
                  </>
                ) : smartPick.hidden.campus > 0 ? (
                  <>
                    <p>当前校区无匹配班次，其他校区另有 {smartPick.hidden.campus} 个匹配班次。</p>
                    <Button variant="outline" size="sm" onClick={() => setCampus("")}>
                      查看全部校区
                    </Button>
                  </>
                ) : smartPick.hidden.category > 0 ? (
                  <>
                    <p>当前类别下无匹配班次，其他类别下另有 {smartPick.hidden.category} 个匹配班次。</p>
                    <Button variant="outline" size="sm" onClick={() => setGenedCategory("")}>
                      切换全部类别
                    </Button>
                  </>
                ) : smartPick.hidden.dayPeriod > 0 ? (
                  <>
                    <p>当前星期/时段无匹配班次，其他时间另有 {smartPick.hidden.dayPeriod} 个匹配班次。</p>
                    <Button
                      variant="outline"
                      size="sm"
                      onClick={() => {
                        setDayFilter("0");
                        setPeriodBand("");
                      }}
                    >
                      查看全部星期与时段
                    </Button>
                  </>
                ) : smartPick.hidden.existing > 0 ? (
                  <>
                    <p>找到 {smartPick.hidden.existing} 个匹配班次，对应课程已在当前选课方案中。</p>
                    <Button variant="outline" size="sm" onClick={() => setShowExistingCourses(true)}>
                      显示已在方案中的课
                    </Button>
                  </>
                ) : smartPick.hidden.keywordTotal > 0 ? (
                  <>
                    <p>
                      本学期开课库中共找到 {smartPick.hidden.keywordTotal} 个匹配班次，被当前多项筛选条件过滤。
                    </p>
                    <Button
                      variant="outline"
                      size="sm"
                      onClick={() => {
                        setGenedCategory("");
                        setCampus("");
                        setDayFilter("0");
                        setPeriodBand("");
                        setOnlyNonConflict(false);
                        setAvoidEarly8Pick(false);
                        setShowExistingCourses(true);
                      }}
                    >
                      重置筛选查看全部
                    </Button>
                  </>
                ) : (
                  <p>
                    {keyword.trim()
                      ? `在${activeTermLabel || "本学期"}全校开课目录中未找到包含「${keyword.trim()}」的班次。`
                      : "没有找到符合条件的班次，可放宽类别、校区或时间筛选试试。"}
                  </p>
                )}
              </div>
            ) : (
              <div ref={smartPickListRef} className="max-h-[380px] overflow-y-auto space-y-2 pr-1">
                {smartPickResults.map(({ lesson: l, matchedCourse, inWatchlist, hasConflict, conflictNames }) => {
                  const added = isLessonPicked(l);
                  return (
                    <div
                      key={l.jxbId}
                      className="flex items-center justify-between gap-3 rounded-xl border border-border bg-surface px-3.5 py-2.5 text-xs hover:border-accent/40 transition-colors"
                    >
                      <div className="min-w-0 space-y-0.5">
                        <div className="flex flex-wrap items-center gap-1.5">
                          <span className="font-mono font-semibold text-accent">{l.code}</span>
                          <span className="font-semibold text-foreground truncate">{l.name}</span>
                          <Badge tone="neutral">{l.credit} 学分</Badge>
                          {inWatchlist && <Badge tone="accent">已在方案</Badge>}
                          {hasConflict && (
                            <Badge tone="warn">
                              {conflictNames.length > 0
                                ? `与 ${conflictNames.join("、")} 冲突`
                                : "与当前课表冲突"}
                            </Badge>
                          )}
                          {matchedCourse && matchedCourse.categories.length > 0 ? (
                            matchedCourse.categories.slice(0, 2).map((cat) => (
                              <Badge key={cat} tone="warn">
                                {cat}
                              </Badge>
                            ))
                          ) : (
                            l.courseNature && <Badge tone="neutral">{l.courseNature}</Badge>
                          )}
                        </div>
                        <div className="flex flex-wrap items-center gap-2.5 text-[11.5px] text-secondary">
                          {onOpenTeacher && (l.mainTeacher || l.teachers) ? (
                            <button
                              type="button"
                              onClick={() =>
                                onOpenTeacher(
                                  l.mainTeacher || l.teachers,
                                  matchedCourse?.mainTeacher?.id ?? null
                                )
                              }
                              title="查看该老师全部历史课程评分"
                              className="font-medium text-foreground hover:text-accent hover:underline cursor-pointer"
                            >
                              {l.mainTeacher || l.teachers}
                            </button>
                          ) : (
                            <span className="font-medium text-foreground">
                              {l.mainTeacher || l.teachers || "待定"}
                            </span>
                          )}
                          <span>{l.scheduleText || "时间待定"}</span>
                          {l.campus && (
                            <span className="inline-flex items-center gap-0.5 text-muted">
                              <MapPin className="h-3 w-3" />
                              {l.campus}
                            </span>
                          )}
                        </div>
                      </div>
                      <div className="flex shrink-0 items-center gap-2.5">
                        {matchedCourse && matchedCourse.rating.count > 0 && (
                          <div className="text-right">
                            <RatingBadge
                              score={matchedCourse.rating.score}
                              count={matchedCourse.rating.count}
                              size="sm"
                            />
                            <div className="mt-0.5 text-[10px] text-muted">
                              {matchedCourse.rating.count} 条
                            </div>
                          </div>
                        )}
                        <Button
                          variant={added ? "secondary" : "outline"}
                          size="sm"
                          disabled={added || !watchlistId}
                          onClick={() => handleAddLessonToWatchlist(l)}
                        >
                          {added ? (
                            <>
                              <Check className="h-3.5 w-3.5 text-ok" />
                              已选定
                            </>
                          ) : inWatchlist ? (
                            <>
                              <Plus className="h-3.5 w-3.5" />
                              换选此班
                            </>
                          ) : (
                            <>
                              <Plus className="h-3.5 w-3.5" />
                              加入方案
                            </>
                          )}
                        </Button>
                      </div>
                    </div>
                  );
                })}
                {smartPick.items.length > smartPickResults.length && (
                  <div className="pt-1 text-center">
                    <Button
                      variant="ghost"
                      size="sm"
                      onClick={() => setVisibleLimit((prev) => prev + 80)}
                    >
                      加载更多（还有 {smartPick.items.length - smartPickResults.length} 班）
                    </Button>
                  </div>
                )}
              </div>
            )}
          </div>
        )}

        {/* TAB 2: Auto Plan */}
        {tab === "auto_plan" && (
          <div className="space-y-3.5">
            {!schedule || schedule.entries.length === 0 ? (
              <div className="rounded-xl border border-dashed border-border py-12 text-center text-xs text-muted">
                当前方案还没有课程，请先添加候选课程并同步本学期开课信息。
              </div>
            ) : (
              <>
                <Card className="p-3.5 space-y-3 bg-surface-subtle/35">
                  <div className="text-xs font-semibold text-foreground">
                    1. 勾选参与自动排课的课程（共 {selectedCodes.size} 门）
                  </div>
                  <div className="flex flex-wrap gap-1.5">
                    {schedule.entries.map((e) => {
                      const disabled = e.offeredClasses.length === 0;
                      const checked = selectedCodes.has(e.code);
                      return (
                        <button
                          key={e.code}
                          type="button"
                          disabled={disabled}
                          onClick={() => {
                            setResult(null);
                            setSelectedCodes((prev) => {
                              const next = new Set(prev);
                              if (next.has(e.code)) next.delete(e.code);
                              else next.add(e.code);
                              return next;
                            });
                          }}
                          className={cn(
                            "inline-flex items-center gap-1.5 rounded-lg border px-2.5 py-1 text-xs transition-colors cursor-pointer",
                            disabled && "opacity-40 cursor-not-allowed",
                            checked
                              ? "border-accent bg-accent-soft text-accent font-medium"
                              : "border-border bg-surface text-secondary hover:text-foreground"
                          )}
                        >
                          <span>{e.courseName || e.code}</span>
                          <span className="font-mono text-[10.5px] opacity-75">
                            ({e.offeredClasses.length}班)
                          </span>
                        </button>
                      );
                    })}
                  </div>

                  <div className="flex flex-wrap items-center justify-between gap-2 pt-1 border-t border-border/60">
                    <div className="flex flex-wrap items-center gap-3 text-xs text-secondary">
                      {[
                        { key: "avoidEarly8" as const, label: "尽量不要早八" },
                        { key: "avoidEvening" as const, label: "尽量避开晚课" },
                        { key: "preferFreeHalfDay" as const, label: "尽量留空闲半天" },
                        { key: "preferHighScore" as const, label: "优先高分老师" },
                        { key: "avoidLongStreak" as const, label: "避免连上 4 节" },
                        { key: "excludeUnknownTime" as const, label: "排除时间待定班次" },
                      ].map((opt) => (
                        <label key={opt.key} className="inline-flex items-center gap-1.5 cursor-pointer">
                          <input
                            type="checkbox"
                            checked={Boolean(prefs[opt.key])}
                            onChange={(e) => {
                              setResult(null);
                              setPrefs((prev) => ({ ...prev, [opt.key]: e.target.checked }));
                            }}
                            className="rounded border-border accent-accent"
                          />
                          {opt.label}
                        </label>
                      ))}
                    </div>
                    <Button
                      variant="primary"
                      size="sm"
                      disabled={selectedCodes.size === 0}
                      onClick={handleGeneratePlans}
                    >
                      <Sparkles className="h-3.5 w-3.5" />
                      生成排课方案
                    </Button>
                  </div>
                </Card>

                {result && result.status !== "found" && (
                  <div className="rounded-xl border border-warn/30 bg-warn-soft/40 p-4 text-xs text-warn">
                    {result.reason
                      ? result.reason
                      : result.status === "limited"
                        ? "班次组合较多，这次还没找出合适的排法。可以先选定几门课的班次，再排其余课程。"
                        : result.status === "unavailable"
                          ? "请勾选本学期有开班的课程。"
                          : "这些课程和想保留的班次无法全部错开。可以把已选班次也勾上重新排，或移除一门撞课的课程。"}
                  </div>
                )}

                {result?.status === "found" && (
                  <div className="max-h-[340px] overflow-y-auto space-y-2.5 pr-1">
                    {result.plans.map((plan, idx) => (
                      <Card key={plan.id} className="p-3.5 space-y-2.5">
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <div className="flex flex-wrap items-center gap-2">
                            <Badge tone="accent">推荐方案 #{idx + 1}</Badge>
                            {plan.hasUnknownTime && <Badge tone="warn">有班次时间待定，仍可能撞课</Badge>}
                            <Badge tone={plan.early8Count === 0 ? "ok" : "warn"}>
                              早八 {plan.early8Count} 次
                            </Badge>
                            {!plan.hasUnknownTime && <Badge tone="neutral">平均每周空闲 {plan.freeHalfDays} 个半天</Badge>}
                            {plan.avgScore !== null && (
                              <Badge tone="ok">均分 {plan.avgScore.toFixed(2)}</Badge>
                            )}
                            <span className="text-xs text-muted">
                              共 {plan.totalCredits.toFixed(1)} 学分
                            </span>
                          </div>
                          <Button
                            variant="primary"
                            size="sm"
                            disabled={applyingPlanId !== null}
                            onClick={() => handleApplyPlan(plan)}
                          >
                            {applyingPlanId === plan.id ? (
                              <Loader2 className="h-3.5 w-3.5 animate-spin" />
                            ) : (
                              <CalendarCheck className="h-3.5 w-3.5" />
                            )}
                            采用此方案
                          </Button>
                        </div>

                        <div className="grid grid-cols-1 gap-1.5 sm:grid-cols-2">
                          {plan.picks.map((p) => (
                            <div
                              key={p.code}
                              className="flex items-center justify-between rounded-lg bg-surface-subtle/60 px-2.5 py-1.5 text-xs"
                            >
                              <div className="min-w-0 truncate">
                                <span className="font-medium text-foreground">{p.courseName}</span>
                                <span className="ml-1.5 text-secondary">
                                  {p.offered.lesson.mainTeacher || "待定"}
                                </span>
                              </div>
                              <span className="shrink-0 text-[11px] text-muted ml-2">
                                {p.offered.lesson.scheduleText.slice(0, 14) || "时间待定"}
                              </span>
                            </div>
                          ))}
                        </div>
                      </Card>
                    ))}
                  </div>
                )}
              </>
            )}
          </div>
        )}

        {/* TAB 3: Buddy Schedule */}
        {tab === "buddy" && (
          <div className="space-y-3.5">
            <Card className="p-3.5 space-y-2.5 bg-surface-subtle/35">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="text-xs font-semibold text-foreground">
                  第一步：把你的课表口令发给对象或室友（纯本地生成，不上传服务器）
                </span>
                <div className="flex items-center gap-1.5">
                  <Input
                    value={myNickname}
                    onChange={(e) => setMyNickname(e.target.value)}
                    placeholder="你的昵称"
                    className="h-7 w-24 text-xs"
                  />
                  <Button variant="outline" size="sm" onClick={() => handleCopyMyToken(false)}>
                    {copiedCode ? <Check className="h-3.5 w-3.5 text-ok" /> : <Copy className="h-3.5 w-3.5" />}
                    {copiedCode ? "已复制口令" : "复制口令"}
                  </Button>
                  {!isTauriRuntime() && (
                    <Button variant="primary" size="sm" onClick={() => handleCopyMyToken(true)}>
                      {copiedLink ? <Check className="h-3.5 w-3.5" /> : <Copy className="h-3.5 w-3.5" />}
                      {copiedLink ? "已复制链接" : "复制分享链接"}
                    </Button>
                  )}
                </div>
              </div>

              <div className="flex items-center gap-2 pt-2 border-t border-border/60">
                <Input
                  value={buddyInput}
                  onChange={(e) => setBuddyInput(e.target.value)}
                  placeholder="第二步：粘贴 Ta 发来的 YK1:... 课表口令或链接"
                  className="flex-1 text-xs"
                />
                <Button variant="primary" size="sm" onClick={handleParseBuddy}>
                  对比空闲时段
                </Button>
              </div>
            </Card>

            {buddyData && (
              <div className="space-y-3">
                <Card className="p-3.5 space-y-2">
                  <div className="flex items-center justify-between text-xs">
                    <span className="font-semibold text-foreground">
                      你与「{buddyData.name}」的共同空闲时段（周一至周五）
                    </span>
                    <Badge tone="ok">共 {sharedFreeWindows.length} 个黄金时段</Badge>
                  </div>
                  {sharedFreeWindows.length === 0 ? (
                    <p className="text-xs text-muted">
                      工作日暂无完全重叠的大段空闲时间，可以试试看单节或周末时段。
                    </p>
                  ) : (
                    <div className="flex flex-wrap gap-1.5">
                      {sharedFreeWindows.map((w, i) => (
                        <Badge key={i} tone="ok">
                          {DAYS[w.day]} {w.label}
                        </Badge>
                      ))}
                    </div>
                  )}
                </Card>

                <div className="space-y-2">
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-xs font-semibold text-foreground">
                      两人都不会撞课的推荐课程（共 {buddyRecommendedLessons.length} 班）
                    </span>
                    <Select
                      value={buddyFilterCat}
                      onChange={(e) => setBuddyFilterCat(e.target.value)}
                      className="w-32"
                    >
                      {GENED_FILTERS.map((f) => (
                        <option key={f.value} value={f.value}>
                          {f.label}
                        </option>
                      ))}
                    </Select>
                  </div>

                  {catalogLoading ? (
                    <div className="flex h-32 items-center justify-center gap-2 text-xs text-muted">
                      <Loader2 className="h-4 w-4 animate-spin text-accent" />
                      正在匹配本学期全校课程…
                    </div>
                  ) : (
                    <div className="max-h-[240px] overflow-y-auto space-y-1.5 pr-1">
                      {buddyRecommendedLessons.map((l) => {
                        const added = isLessonPicked(l);
                        return (
                          <div
                            key={l.jxbId}
                            className="flex items-center justify-between gap-2 rounded-lg border border-border bg-surface px-3 py-2 text-xs"
                          >
                            <div className="min-w-0 truncate">
                              <span className="font-mono font-semibold text-accent mr-1.5">
                                {l.code}
                              </span>
                              <span className="font-medium text-foreground mr-2">{l.name}</span>
                              <span className="text-secondary mr-2">
                                {l.mainTeacher || "待定"}
                              </span>
                              <span className="text-muted">{l.scheduleText}</span>
                            </div>
                            <Button
                              variant={added ? "secondary" : "outline"}
                              size="sm"
                              disabled={added || !watchlistId}
                              onClick={() => handleAddLessonToWatchlist(l)}
                            >
                              {added ? "已加入" : "一起选"}
                            </Button>
                          </div>
                        );
                      })}
                    </div>
                  )}
                </div>
              </div>
            )}
          </div>
        )}
      </div>
    </Modal>
  );
}
