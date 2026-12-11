import React from "react";
import type { TrendPoint } from "@/types/ipc";
import {
  clampNum as clamp,
  computeTrendGeometry,
  TREND_PAD_BOTTOM as PAD_BOTTOM,
  TREND_PAD_TOP as PAD_TOP,
  TREND_SVG_H as SVG_H,
  TREND_SVG_W as SVG_W,
} from "@/lib/trendGeometry";

export { computeYAxis, computeTrendGeometry } from "@/lib/trendGeometry";

export function TrendChart({ trends, sampleOnly }: { trends: TrendPoint[]; sampleOnly?: boolean }) {
  const gradId = React.useId().replace(/:/g, "");
  const [activeIdx, setActiveIdx] = React.useState<number | null>(null);
  const geom = React.useMemo(() => computeTrendGeometry(trends), [trends]);
  const { domain, ticks, points, linePath, areaPath, latest, delta, sparseIndices } = geom;

  const dense = points.length > 7;
  const displayTicks = React.useMemo(() => [...ticks].reverse(), [ticks]);
  const activePoint = activeIdx !== null ? (points[activeIdx] ?? null) : null;

  // Decide which x-axis labels to show cleanly without crowding
  const xLabelIndices = React.useMemo(() => {
    const n = points.length;
    if (n <= 6) return new Set(points.map((p) => p.index));
    const step = Math.ceil((n - 1) / 4);
    const keep = new Set<number>([0, n - 1]);
    for (let i = step; i < n - 1; i += step) {
      if (n - 1 - i >= Math.floor(step * 0.6)) keep.add(i);
    }
    return keep;
  }, [points]);

  const spanY = Math.max(0.01, domain[1] - domain[0]);
  const plotH = SVG_H - PAD_TOP - PAD_BOTTOM;

  return (
    <div onMouseLeave={() => setActiveIdx(null)}>
      <div className="mb-1.5 flex flex-wrap items-center justify-between gap-2 text-[11px]">
        {latest ? (
          <div className="inline-flex items-center gap-1.5 text-secondary">
            <span>
              最新 <strong className="font-mono font-semibold text-foreground">{latest.avg.toFixed(2)}</strong>
            </span>
            {delta !== null && (
              <span
                className={
                  delta > 0.04
                    ? "rounded px-1.5 py-0.5 font-mono text-[10.5px] font-medium bg-ok-soft text-ok"
                    : delta < -0.04
                      ? "rounded px-1.5 py-0.5 font-mono text-[10.5px] font-medium bg-bad-soft text-bad"
                      : "rounded px-1.5 py-0.5 font-mono text-[10.5px] font-medium bg-surface-subtle text-muted"
                }
              >
                {delta > 0.04 ? `↑ +${delta.toFixed(2)}` : delta < -0.04 ? `↓ ${delta.toFixed(2)}` : "基本持平"}
              </span>
            )}
          </div>
        ) : (
          <span />
        )}
        {sampleOnly && (
          <span className="text-muted">
            按已获取的 {trends.reduce((n, t) => n + t.count, 0)} 条有评分的评价统计
          </span>
        )}
      </div>

      <div className="grid grid-cols-[1.85rem_minmax(0,1fr)] gap-1.5 items-stretch select-none">
        {/* Y-Axis ticks aligned with SVG vertical plot bounds */}
        <div className="relative h-36 text-[10.5px] font-mono text-muted tabular-nums">
          {displayTicks.map((tick) => {
            const norm = clamp((tick - domain[0]) / spanY, 0, 1);
            const yPct = ((PAD_TOP + (1 - norm) * plotH) / SVG_H) * 100;
            return (
              <span
                key={tick}
                className="absolute right-0.5 -translate-y-1/2 leading-none"
                style={{ top: `${yPct.toFixed(2)}%` }}
              >
                {Number.isInteger(tick) ? String(tick) : tick.toFixed(1)}
              </span>
            );
          })}
        </div>

        {/* Plot canvas: smooth vector curve + true-circle HTML points & crisp interactive tooltip */}
        <div className="relative h-36">
          <svg
            className="absolute inset-0 h-full w-full block overflow-visible"
            viewBox={`0 0 ${SVG_W} ${SVG_H}`}
            preserveAspectRatio="none"
            aria-hidden="true"
          >
            <defs>
              <linearGradient id={`trend-fill-${gradId}`} x1="0" y1="0" x2="0" y2="1">
                <stop offset="0%" stopColor="var(--accent)" stopOpacity={0.2} />
                <stop offset="100%" stopColor="var(--accent)" stopOpacity={0} />
              </linearGradient>
            </defs>
            {ticks.map((tick, idx) => {
              const norm = clamp((tick - domain[0]) / spanY, 0, 1);
              const y = PAD_TOP + (1 - norm) * plotH;
              return (
                <line
                  key={tick}
                  x1={0}
                  y1={y}
                  x2={SVG_W}
                  y2={y}
                  stroke="var(--line)"
                  strokeWidth={1}
                  strokeDasharray={idx === 0 ? undefined : "3 3"}
                  vectorEffect="non-scaling-stroke"
                />
              );
            })}
            {areaPath && <path d={areaPath} fill={`url(#trend-fill-${gradId})`} />}
            {linePath && (
              <path
                d={linePath}
                fill="none"
                stroke="var(--accent)"
                strokeWidth={2.4}
                strokeLinecap="round"
                strokeLinejoin="round"
                vectorEffect="non-scaling-stroke"
              />
            )}
          </svg>

          {/* True-circle HTML data points + numeric labels + hit targets */}
          {points.map((pt) => {
            const isLast = pt.index === points.length - 1;
            const isActive = activeIdx === pt.index;
            const showLabel = isActive || !dense || sparseIndices.has(pt.index);
            return (
              <button
                key={`${pt.semester}-${pt.index}`}
                type="button"
                aria-label={`${pt.semester} 均分 ${pt.avg.toFixed(2)} 分${pt.count > 0 ? `，${pt.count} 条评价` : ""}`}
                onMouseEnter={() => setActiveIdx(pt.index)}
                onFocus={() => setActiveIdx(pt.index)}
                onClick={() => setActiveIdx((cur) => (cur === pt.index ? null : pt.index))}
                className="group absolute -translate-x-1/2 -translate-y-1/2 flex h-7 w-7 items-center justify-center rounded-full bg-transparent cursor-pointer focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent"
                style={{ left: `${pt.xPct.toFixed(2)}%`, top: `${pt.yPct.toFixed(2)}%` }}
              >
                {showLabel && (
                  <span
                    className={`pointer-events-none absolute bottom-[calc(50%+7px)] left-1/2 -translate-x-1/2 whitespace-nowrap font-mono text-[10.5px] font-semibold leading-none tabular-nums ${
                      isLast || isActive ? "text-accent" : "text-secondary"
                    }`}
                  >
                    {pt.avg.toFixed(1)}
                  </span>
                )}
                <span
                  className={`block rounded-full transition-transform duration-150 ${
                    isActive
                      ? "h-2.5 w-2.5 bg-accent ring-3 ring-accent/25 scale-110"
                      : isLast
                        ? "h-2.5 w-2.5 bg-accent border-2 border-surface ring-2 ring-accent/20"
                        : "h-2 w-2 bg-surface border-2 border-accent"
                  }`}
                />
              </button>
            );
          })}

          {/* Crisp hover/tap tooltip clamped horizontally inside canvas */}
          {activePoint && (
            <div
              role="status"
              className="pointer-events-none absolute z-10 rounded-lg border border-border bg-surface px-2.5 py-1.5 text-[11px] shadow-md whitespace-nowrap"
              style={{
                left: `${clamp(activePoint.xPct, 18, 82).toFixed(2)}%`,
                top: activePoint.yPct > 42 ? `${Math.max(4, activePoint.yPct - 36).toFixed(2)}%` : `${Math.min(72, activePoint.yPct + 16).toFixed(2)}%`,
                transform: "translateX(-50%)",
              }}
            >
              <div className="font-medium text-foreground">学期：{activePoint.semester}</div>
              <div className="text-secondary font-mono tabular-nums">
                均分 <strong className="text-accent">{activePoint.avg.toFixed(2)}</strong> 分
                {activePoint.count > 0 ? `（${activePoint.count} 条）` : ""}
              </div>
            </div>
          )}
        </div>
      </div>

      {/* X-Axis semester labels */}
      <div className="relative ml-[2.2rem] mt-1 h-4 text-[10.5px] font-mono text-muted tabular-nums">
        {points.map((pt) => {
          if (!xLabelIndices.has(pt.index)) return null;
          const isFirst = pt.index === 0;
          const isLast = pt.index === points.length - 1;
          const transform =
            points.length === 1
              ? "translateX(-50%)"
              : isFirst
                ? "translateX(0%)"
                : isLast
                  ? "translateX(-100%)"
                  : "translateX(-50%)";
          return (
            <span
              key={`x-${pt.semester}-${pt.index}`}
              className="absolute top-0 whitespace-nowrap leading-none"
              style={{
                left: isFirst && points.length > 1 ? "0%" : isLast && points.length > 1 ? "100%" : `${pt.xPct.toFixed(2)}%`,
                transform,
              }}
            >
              {pt.semester}
            </span>
          );
        })}
      </div>
    </div>
  );
}
