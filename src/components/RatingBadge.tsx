import { cn, formatScore, getRatingTier } from "@/lib/utils";
import type { RatingInfo } from "@/types/ipc";

export function RatingBadge({
  score,
  count,
  size = "md",
}: {
  score: number | null | undefined;
  count: number;
  size?: "sm" | "md" | "lg";
}) {
  const tier = getRatingTier(score, count);
  return (
    <span
      className={cn(
        "inline-flex items-center justify-center rounded-md font-mono font-semibold tabular-nums",
        tier === "high" && "bg-ok-soft text-ok",
        tier === "mid" && "bg-warn-soft text-warn",
        tier === "low" && "bg-bad-soft text-bad",
        tier === "none" && "bg-surface-subtle text-muted",
        size === "sm" && "px-1.5 py-0.5 text-xs",
        size === "md" && "px-2 py-0.5 text-sm",
        size === "lg" && "px-2.5 py-1 text-lg"
      )}
    >
      {formatScore(score, count)}
    </span>
  );
}

/**
 * Compact 5-star stacked horizontal micro-bar for table rows
 */
export function MiniDistributionBar({ rating }: { rating: RatingInfo }) {
  const dist = rating.distribution ?? [0, 0, 0, 0, 0];
  const total = dist.reduce((a, b) => a + b, 0);
  if (total === 0 || total !== rating.count) {
    return null;
  }
  const colors = [
    "bg-bad/80",
    "bg-bad/55",
    "bg-warn/75",
    "bg-ok/65",
    "bg-ok",
  ];
  return (
    <div
      className="flex h-2 w-20 overflow-hidden rounded-full bg-surface-subtle"
      title={`1星:${dist[0]} · 2星:${dist[1]} · 3星:${dist[2]} · 4星:${dist[3]} · 5星:${dist[4]}`}
    >
      {dist.map((n, idx) => {
        const pct = (n / total) * 100;
        if (pct <= 0) return null;
        return <div key={idx} className={colors[idx]} style={{ width: `${pct}%` }} />;
      })}
    </div>
  );
}

export function RatingDistributionBars({
  rating,
  reviews,
}: {
  rating: RatingInfo;
  reviews?: Array<{ rating: number }>;
}) {
  let dist = rating.distribution ?? [0, 0, 0, 0, 0];
  let total = dist.reduce((a, b) => a + b, 0);
  let footnote: string | null = null;

  if (total !== rating.count && reviews && reviews.length > 0) {
    const derived: [number, number, number, number, number] = [0, 0, 0, 0, 0];
    let derivedTotal = 0;
    for (const r of reviews) {
      const star = Math.round(Number(r.rating));
      if (star >= 1 && star <= 5) {
        derived[star - 1] += 1;
        derivedTotal += 1;
      }
    }
    if (derivedTotal > 0) {
      dist = derived;
      total = derivedTotal;
      if (derivedTotal !== rating.count) {
        footnote =
          reviews.length >= rating.count
            ? `基于 ${derivedTotal} 条含星级评价`
            : `基于已加载的 ${derivedTotal} 条评价`;
      }
    }
  }

  const max = Math.max(...dist, 1);
  if (total === 0 && rating.count > 0) {
    return <p className="text-xs text-muted">暂时没有完整的星级分布</p>;
  }
  return (
    <div className="space-y-1.5">
      {[5, 4, 3, 2, 1].map((star) => {
        const val = dist[star - 1] ?? 0;
        const pct = (val / max) * 100;
        const share = total > 0 ? Math.round((val / total) * 100) : 0;
        return (
          <div key={star} className="grid grid-cols-[34px_1fr_54px] items-center gap-2 text-xs">
            <span className="text-right font-medium text-secondary">{star} 星</span>
            <div className="h-2.5 overflow-hidden rounded-full bg-surface-subtle">
              <div
                className={cn(
                  "h-full rounded-full transition-[width] duration-300",
                  star >= 4 ? "bg-ok" : star === 3 ? "bg-warn" : "bg-bad"
                )}
                style={{ width: `${pct}%` }}
              />
            </div>
            <span className="font-mono text-right text-muted tabular-nums">
              {val} <span className="opacity-70">({share}%)</span>
            </span>
          </div>
        );
      })}
      {footnote && <p className="pt-0.5 text-[11px] text-muted">{footnote}</p>}
    </div>
  );
}
