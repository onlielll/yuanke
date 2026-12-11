import type { TrendPoint } from "@/types/ipc";

export function computeYAxis(trends: TrendPoint[]): { domain: [number, number]; ticks: number[] } {
  const values = trends.map((t) => t.avg).filter((v) => Number.isFinite(v));
  if (values.length === 0) return { domain: [1, 5], ticks: [1, 3, 5] };
  const minVal = Math.min(...values);
  let lower = 1;
  if (minVal >= 3.8) lower = 3.5;
  else if (minVal >= 3.3) lower = 3;
  else if (minVal >= 2.3) lower = 2;
  const step = lower >= 3.5 ? 0.5 : 1;
  const ticks: number[] = [];
  for (let v = lower; v <= 5.0001; v = Math.round((v + step) * 10) / 10) {
    ticks.push(v);
  }
  return { domain: [lower, 5], ticks };
}

export interface TrendPlotPoint {
  index: number;
  semester: string;
  avg: number;
  count: number;
  xPct: number;
  yPct: number;
  xSvg: number;
  ySvg: number;
}

export interface TrendGeometry {
  domain: [number, number];
  ticks: number[];
  points: TrendPlotPoint[];
  linePath: string;
  areaPath: string;
  latest: TrendPoint | null;
  delta: number | null;
  sparseIndices: Set<number>;
}

export const TREND_SVG_W = 240;
export const TREND_SVG_H = 100;
export const TREND_PAD_LEFT = 14;
export const TREND_PAD_RIGHT = 14;
export const TREND_PAD_TOP = 18;
export const TREND_PAD_BOTTOM = 10;

export function clampNum(v: number, min: number, max: number): number {
  return v < min ? min : v > max ? max : v;
}

function buildMonotonePath(pts: TrendPlotPoint[]): string {
  if (pts.length === 0) return "";
  if (pts.length === 1) return `M ${pts[0].xSvg.toFixed(1)} ${pts[0].ySvg.toFixed(1)}`;
  let d = `M ${pts[0].xSvg.toFixed(1)} ${pts[0].ySvg.toFixed(1)}`;
  for (let i = 0; i < pts.length - 1; i++) {
    const p0 = pts[i];
    const p1 = pts[i + 1];
    const dx = (p1.xSvg - p0.xSvg) * 0.42;
    const c1x = p0.xSvg + dx;
    const c2x = p1.xSvg - dx;
    d += ` C ${c1x.toFixed(1)} ${p0.ySvg.toFixed(1)}, ${c2x.toFixed(1)} ${p1.ySvg.toFixed(1)}, ${p1.xSvg.toFixed(1)} ${p1.ySvg.toFixed(1)}`;
  }
  return d;
}

export function computeTrendGeometry(trends: TrendPoint[]): TrendGeometry {
  const { domain, ticks } = computeYAxis(trends);
  const [minY, maxY] = domain;
  const spanY = Math.max(0.01, maxY - minY);
  const plotW = TREND_SVG_W - TREND_PAD_LEFT - TREND_PAD_RIGHT;
  const plotH = TREND_SVG_H - TREND_PAD_TOP - TREND_PAD_BOTTOM;

  const valid = trends.filter((t) => Number.isFinite(t.avg));
  const points: TrendPlotPoint[] = valid.map((t, idx) => {
    const tX = valid.length === 1 ? 0.5 : idx / (valid.length - 1);
    const xSvg = TREND_PAD_LEFT + tX * plotW;
    const normY = clampNum((t.avg - minY) / spanY, 0, 1);
    const ySvg = TREND_PAD_TOP + (1 - normY) * plotH;
    return {
      index: idx,
      semester: t.semester,
      avg: t.avg,
      count: t.count,
      xSvg,
      ySvg,
      xPct: (xSvg / TREND_SVG_W) * 100,
      yPct: (ySvg / TREND_SVG_H) * 100,
    };
  });

  const linePath = buildMonotonePath(points);
  const baseY = TREND_SVG_H - TREND_PAD_BOTTOM;
  const areaPath =
    points.length >= 2
      ? `${linePath} L ${points[points.length - 1].xSvg.toFixed(1)} ${baseY} L ${points[0].xSvg.toFixed(1)} ${baseY} Z`
      : "";

  const first = valid[0] ?? null;
  const last = valid[valid.length - 1] ?? null;
  const delta = valid.length >= 2 && first && last ? last.avg - first.avg : null;

  const sparseIndices = new Set<number>();
  if (valid.length > 0) {
    sparseIndices.add(0);
    sparseIndices.add(valid.length - 1);
    if (valid.length > 7) {
      let minIdx = 0;
      let maxIdx = 0;
      valid.forEach((t, idx) => {
        if (t.avg < valid[minIdx].avg) minIdx = idx;
        if (t.avg > valid[maxIdx].avg) maxIdx = idx;
      });
      sparseIndices.add(minIdx);
      sparseIndices.add(maxIdx);
    }
  }

  return { domain, ticks, points, linePath, areaPath, latest: last, delta, sparseIndices };
}
