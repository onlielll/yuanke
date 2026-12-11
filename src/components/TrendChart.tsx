import React from "react";
import {
  Area,
  AreaChart,
  CartesianGrid,
  LabelList,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from "recharts";
import type { TrendPoint } from "@/types/ipc";

function computeYAxis(trends: TrendPoint[]): { domain: [number, number]; ticks: number[] } {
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

export function TrendChart({ trends, sampleOnly }: { trends: TrendPoint[]; sampleOnly?: boolean }) {
  const gradId = React.useId().replace(/:/g, "");
  const { domain, ticks } = React.useMemo(() => computeYAxis(trends), [trends]);

  const { latest, delta, sparseIndices } = React.useMemo(() => {
    if (trends.length === 0) {
      return { latest: null as TrendPoint | null, delta: null as number | null, sparseIndices: new Set<number>() };
    }
    const first = trends[0];
    const last = trends[trends.length - 1];
    const d = trends.length >= 2 ? last.avg - first.avg : null;
    const sparse = new Set<number>([0, trends.length - 1]);
    if (trends.length > 7) {
      let minIdx = 0;
      let maxIdx = 0;
      trends.forEach((t, idx) => {
        if (t.avg < trends[minIdx].avg) minIdx = idx;
        if (t.avg > trends[maxIdx].avg) maxIdx = idx;
      });
      sparse.add(minIdx);
      sparse.add(maxIdx);
    }
    return { latest: last, delta: d, sparseIndices: sparse };
  }, [trends]);

  const dense = trends.length > 7;

  return (
    <>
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
      <div className="h-44 w-full">
        <ResponsiveContainer width="100%" height="100%">
          <AreaChart data={trends} margin={{ top: 20, right: 16, left: -18, bottom: 4 }}>
            <defs>
              <linearGradient id={`trend-fill-${gradId}`} x1="0" y1="0" x2="0" y2="1">
                <stop offset="0%" stopColor="var(--accent)" stopOpacity={0.18} />
                <stop offset="100%" stopColor="var(--accent)" stopOpacity={0} />
              </linearGradient>
            </defs>
            <CartesianGrid strokeDasharray="3 3" stroke="var(--line)" vertical={false} />
            <XAxis
              dataKey="semester"
              tick={{ fontSize: 11, fill: "var(--ink-3)" }}
              tickLine={false}
              axisLine={{ stroke: "var(--line)" }}
            />
            <YAxis
              domain={domain}
              ticks={ticks}
              tickFormatter={(v: number) => (Number.isInteger(v) ? String(v) : v.toFixed(1))}
              tick={{ fontSize: 11, fill: "var(--ink-3)" }}
              tickLine={false}
              axisLine={false}
            />
            <Tooltip
              contentStyle={{
                backgroundColor: "var(--surface)",
                borderColor: "var(--line)",
                borderRadius: "10px",
                fontSize: "12px",
                color: "var(--ink)",
              }}
              formatter={(value: unknown, _name: string, item: { payload?: TrendPoint }) => {
                const count = item?.payload?.count;
                const scoreText = `${Number(value).toFixed(2)} 分`;
                return [count && count > 0 ? `${scoreText}（${count} 条）` : scoreText, "学期均分"];
              }}
              labelFormatter={(label) => `学期：${label}`}
            />
            <Area
              type="monotone"
              dataKey="avg"
              stroke="var(--accent)"
              strokeWidth={2.4}
              fill={`url(#trend-fill-${gradId})`}
              dot={{ r: 3.6, fill: "var(--surface)", stroke: "var(--accent)", strokeWidth: 2 }}
              activeDot={{ r: 5.2, fill: "var(--accent)", stroke: "var(--surface)", strokeWidth: 1.5 }}
            >
              <LabelList
                dataKey="avg"
                position="top"
                offset={7}
                content={(props) => {
                  const { x, y, value, index } = props;
                  if (typeof x !== "number" || typeof y !== "number" || typeof value !== "number") return null;
                  if (dense && typeof index === "number" && !sparseIndices.has(index)) return null;
                  return (
                    <text
                      x={x}
                      y={y - 7}
                      textAnchor="middle"
                      fill="var(--ink-2)"
                      fontSize={10.5}
                      fontWeight={600}
                      style={{ fontVariantNumeric: "tabular-nums" }}
                    >
                      {value.toFixed(1)}
                    </text>
                  );
                }}
              />
            </Area>
          </AreaChart>
        </ResponsiveContainer>
      </div>
    </>
  );
}
