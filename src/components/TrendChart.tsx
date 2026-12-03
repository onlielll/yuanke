import {
  CartesianGrid,
  Line,
  LineChart,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from "recharts";
import type { TrendPoint } from "@/types/ipc";

export function TrendChart({ trends, sampleOnly }: { trends: TrendPoint[]; sampleOnly?: boolean }) {
  if (!trends || trends.length === 0) {
    return (
      <div className="flex h-36 items-center justify-center rounded-xl border border-dashed border-border text-xs text-muted">
        暂无学期评分趋势数据
      </div>
    );
  }

  return (
    <>
      {sampleOnly && <p className="mb-2 text-[11px] text-muted">按已获取的 {trends.reduce((n, t) => n + t.count, 0)} 条有评分的评价统计</p>}
      <div className="h-44 w-full">
      <ResponsiveContainer width="100%" height="100%">
        <LineChart data={trends} margin={{ top: 8, right: 12, left: -20, bottom: 4 }}>
          <CartesianGrid strokeDasharray="3 3" stroke="var(--line)" vertical={false} />
          <XAxis
            dataKey="semester"
            tick={{ fontSize: 11, fill: "var(--ink-3)" }}
            tickLine={false}
            axisLine={{ stroke: "var(--line)" }}
          />
          <YAxis
            domain={[1, 5]}
            ticks={[1, 2, 3, 4, 5]}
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
            formatter={(value: unknown, name: string) => {
              if (name === "avg") return [Number(value).toFixed(2) + " 分", "学期均分"];
              return [String(value), name];
            }}
            labelFormatter={(label) => `学期：${label}`}
          />
          <Line
            type="monotone"
            dataKey="avg"
            stroke="var(--accent)"
            strokeWidth={2.5}
            dot={{ r: 3.5, fill: "var(--surface)", stroke: "var(--accent)", strokeWidth: 2 }}
            activeDot={{ r: 5, fill: "var(--accent)" }}
          />
        </LineChart>
      </ResponsiveContainer>
      </div>
    </>
  );
}
