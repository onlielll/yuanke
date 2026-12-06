import { useEffect } from "react";
import { useQuery, useQueryClient, type QueryClient } from "@tanstack/react-query";
import { api, isTauriRuntime } from "@/lib/tauri";
import { webApi } from "@/lib/webApi";
import type { WatchlistSchedulePayload, WatchlistSummary } from "@/types/ipc";

export const ratingRecoveryKey = ["watchlist-rating-recovery"] as const;

function refreshSchedules(client: QueryClient) {
  return Promise.all([
    client.invalidateQueries({ queryKey: ["watchlist-schedule"] }),
    client.invalidateQueries({ queryKey: ["watchlists"] }),
  ]);
}

export async function recoverMissingRatings(client: QueryClient, schedule: WatchlistSchedulePayload) {
  if (!schedule.catalogSynced || !schedule.entries.length || schedule.entries.some(entry =>
    entry.allCachedCourses.some(course => course.rating.count > 0 && course.rating.score > 0))) return;

  // Cache even an unsuccessful attempt until the next explicit cache clear.
  await client.fetchQuery({
    queryKey: [...ratingRecoveryKey, schedule.watchlistId],
    staleTime: Infinity,
    gcTime: Infinity,
    retry: false,
    queryFn: async ({ signal }) => {
      const codes = schedule.entries.map(entry => entry.code);
      await webApi.syncWatchlistCodes(schedule.watchlistId, codes, true, signal).catch(() => {});
      if (!signal.aborted) {
        await Promise.all([
          refreshSchedules(client),
          client.invalidateQueries({ queryKey: ["watchlist-detail"] }),
          client.invalidateQueries({ queryKey: ["cache-stats"] }),
        ]);
      }
      return true;
    },
  });
}

export async function loadWatchlistCatalog(client: QueryClient, term: string) {
  const catalog = await api.syncCatalogSemester(term, false);
  if (catalog.lessonCount > 0) await refreshSchedules(client);
  return catalog;
}

// Keep the active plan's catalog and schedule observed while Settings is open.
export function useWatchlistSchedule(plan: WatchlistSummary | null) {
  const client = useQueryClient();
  const term = plan?.termId;
  const catalogQuery = useQuery({
    queryKey: ["catalog-sync", term],
    queryFn: () => loadWatchlistCatalog(client, term!),
    enabled: !!term && !!plan?.codeCount,
    retry: false,
  });
  const scheduleQuery = useQuery({
    queryKey: ["watchlist-schedule", plan?.id, term],
    queryFn: () => api.getWatchlistSchedule(plan!.id, term || null),
    enabled: !!plan?.codeCount && (!term || !catalogQuery.isPending),
  });
  const schedule = scheduleQuery.data;
  useEffect(() => {
    if (schedule && !isTauriRuntime()) void recoverMissingRatings(client, schedule).catch(() => {});
  }, [client, schedule, scheduleQuery.dataUpdatedAt]);

  return { catalogQuery, schedule };
}
