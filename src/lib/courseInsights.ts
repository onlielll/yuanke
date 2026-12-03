import type { CourseItem, ReviewItem, TrendPoint } from "@/types/ipc";

export interface InsightBadge {
  label: string;
  value: string;
  tone: "ok" | "warn" | "bad" | "neutral";
  detail: string;
}

export interface CourseInsights {
  badges: InsightBadge[];
  recentAlert: string | null;
  sampleCount: number;
}

function countHits(texts: string[], keywords: string[]): number {
  let count = 0;
  for (const t of texts) {
    if (keywords.some((kw) => t.includes(kw))) {
      count += 1;
    }
  }
  return count;
}

/**
 * Pure client-side structured badge & recent-change extractor.
 * Zero LLM API cost; always labeled "由过往点评自动归纳，仅供参考".
 */
export function extractCourseInsights(
  course: CourseItem,
  reviews: ReviewItem[],
  trends: TrendPoint[]
): CourseInsights {
  const texts = reviews.map((r) => `${r.content} ${r.score}`.toLowerCase());
  const sampleCount = reviews.length;
  const badges: InsightBadge[] = [];

  // 1. 给分友好度
  const goodGrade = countHits(texts, [
    "给分好",
    "给分很好",
    "给分高",
    "给分很高",
    "给分不错",
    "给分极好",
    "给分很奶",
    "给分很宽",
    "给分友好",
    "捞",
    "满绩",
    "a+",
    "4.3",
    "优秀率高",
    "海底捞",
  ]);
  const badGrade = countHits(texts, [
    "给分差",
    "给分低",
    "压分",
    "杀手",
    "给分一般",
    "给分不太",
    "给分极差",
    "扣分严",
  ]);
  if (goodGrade >= 2 && goodGrade >= badGrade * 1.5) {
    badges.push({
      label: "给分",
      value: "偏友好",
      tone: "ok",
      detail: `${goodGrade} 条点评提及给分较好`,
    });
  } else if (badGrade >= 2 && badGrade > goodGrade) {
    badges.push({
      label: "给分",
      value: "偏严格",
      tone: "bad",
      detail: `${badGrade} 条点评提及给分偏紧`,
    });
  } else if (course.rating.count >= 5) {
    const score = course.rating.score || course.rating.avg;
    badges.push({
      label: "给分",
      value: score >= 4.2 ? "口碑较好" : score >= 3.3 ? "中等" : "需谨慎",
      tone: score >= 4.2 ? "ok" : score >= 3.3 ? "warn" : "bad",
      detail: `综合评分 ${score.toFixed(1)}`,
    });
  }

  // 2. 作业与任务量
  const lightLoad = countHits(texts, [
    "作业少",
    "没作业",
    "无作业",
    "任务轻",
    "很水",
    "水课",
    "轻松",
    "工作量小",
    "基本没有作业",
  ]);
  const heavyLoad = countHits(texts, [
    "作业多",
    "任务重",
    "工作量大",
    "实验多",
    "很卷",
    "爆肝",
    "每周作业",
    "硬核",
  ]);
  if (lightLoad >= 2 && lightLoad > heavyLoad) {
    badges.push({
      label: "任务量",
      value: "较轻",
      tone: "ok",
      detail: `${lightLoad} 条点评提及较轻松`,
    });
  } else if (heavyLoad >= 2 && heavyLoad >= lightLoad) {
    badges.push({
      label: "任务量",
      value: "偏重",
      tone: "warn",
      detail: `${heavyLoad} 条点评提及作业/任务较多`,
    });
  }

  // 3. 考勤与点名
  const noRoll = countHits(texts, [
    "不点名",
    "不签到",
    "无点名",
    "不考勤",
    "不怎么点名",
    "很少点名",
  ]);
  const strictRoll = countHits(texts, [
    "每次点名",
    "每节课点名",
    "必点名",
    "经常点名",
    "严格考勤",
    "频繁签到",
    "随机点名",
    "随堂小测",
  ]);
  if (noRoll >= 2 && noRoll > strictRoll) {
    badges.push({
      label: "考勤",
      value: "较少点名",
      tone: "ok",
      detail: `${noRoll} 条点评提及较少点名`,
    });
  } else if (strictRoll >= 2 && strictRoll >= noRoll) {
    badges.push({
      label: "考勤",
      value: "较常点名/小测",
      tone: "warn",
      detail: `${strictRoll} 条点评提及点名或随堂小测`,
    });
  } else if (countHits(texts, ["点名", "签到", "考勤"]) >= 2) {
    badges.push({
      label: "考勤",
      value: "有签到记录",
      tone: "neutral",
      detail: "点评中有提及考勤情况",
    });
  }

  // 4. 考核方式
  const examModes: Array<[string, string[]]> = [
    ["论文/大作业", ["论文", "大作业", "课程报告", "结课报告"]],
    ["开卷考试", ["开卷", "半开卷", "带一页纸", "a4纸"]],
    ["闭卷考试", ["闭卷"]],
    ["小组展示", ["pre", "小组展示", "presentation", "答辩"]],
  ];
  const matchedExams: string[] = [];
  for (const [label, kws] of examModes) {
    if (countHits(texts, kws) >= 2) {
      matchedExams.push(label);
    }
  }
  if (matchedExams.length > 0) {
    badges.push({
      label: "考核",
      value: matchedExams.slice(0, 2).join(" + "),
      tone: "neutral",
      detail: "根据点评高频提及归纳",
    });
  }

  // 5. 近年风评变动预警
  let recentAlert: string | null = null;
  if (trends.length >= 3) {
    const recent = trends.slice(-2);
    const earlier = trends.slice(0, -2);
    const recentTotal = recent.reduce((s, t) => s + t.count, 0);
    const earlierTotal = earlier.reduce((s, t) => s + t.count, 0);
    if (recentTotal >= 3 && earlierTotal >= 3) {
      const recentAvg =
        recent.reduce((s, t) => s + t.avg * t.count, 0) / recentTotal;
      const earlierAvg =
        earlier.reduce((s, t) => s + t.avg * t.count, 0) / earlierTotal;
      const diff = recentAvg - earlierAvg;
      if (diff <= -0.6) {
        recentAlert = `近两学期评分明显回落（${earlierAvg.toFixed(1)} → ${recentAvg.toFixed(1)}），建议重点查看最新点评。`;
      } else if (diff >= 0.6) {
        recentAlert = `近两学期评分明显上升（${earlierAvg.toFixed(1)} → ${recentAvg.toFixed(1)}），近期口碑改善。`;
      }
    }
  }

  if (!recentAlert && reviews.length >= 3) {
    const latestReviews = [...reviews]
      .sort((a, b) => (b.createdAt || "").localeCompare(a.createdAt || ""))
      .slice(0, 4);
    const changeHit = latestReviews.find((r) =>
      ["改闭卷", "开始点名", "变严", "改革", "换了", "不再开卷", "新增小测"].some((kw) =>
        r.content.includes(kw)
      )
    );
    if (changeHit) {
      recentAlert = `近期点评（${changeHit.semester || "最新学期"}）提及考核或要求可能有变化，建议留意最新评价。`;
    }
  }

  return {
    badges,
    recentAlert,
    sampleCount,
  };
}
