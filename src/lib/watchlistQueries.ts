import { useEffect, useMemo, useSyncExternalStore } from "react";
import { useIsFetching, useQuery, useQueryClient, type QueryClient } from "@tanstack/react-query";
import { api } from "./tauri.ts";
import { hasWebJcourseKey, webApi } from "./webApi.ts";
import { applyToLessons, applyOverridesToSchedule, lessonTimeSnapshot, subscribeLessonTimes } from "./lessonTimeOverrides.ts";
import type { CatalogLesson, WatchlistSchedulePayload, WatchlistSummary } from "../types/ipc.ts";

export const ratingRecoveryKey = ["watchlist-rating-recovery"] as const;

// Search and the tools modal retain paged catalog results outside React Query.
export function useEffectiveLessons(term: string, lessons: CatalogLesson[]) {
  const snapshot = useSyncExternalStore(subscribeLessonTimes, lessonTimeSnapshot, lessonTimeSnapshot);
  return useMemo(() => applyToLessons(term, lessons), [term, lessons, snapshot]);
}

export function refreshLessonTimes(client: QueryClient) {
  client.setQueriesData<WatchlistSchedulePayload>({ queryKey: ["watchlist-schedule"] },
    schedule => schedule && applyOverridesToSchedule(schedule, false));
  return Promise.all(["watchlist-schedule", "catalog-lessons", "audit-removed-lessons"].map(key =>
    client.invalidateQueries({ queryKey: [key] })
  ));
}

function refreshSchedules(client: QueryClient) {
  return Promise.all([
    client.invalidateQueries({ queryKey: ["watchlist-schedule"] }),
    client.invalidateQueries({ queryKey: ["watchlists"] }),
  ]);
}

export function refreshCommunityQueries(client: QueryClient) {
  client.removeQueries({ queryKey: ratingRecoveryKey });
  client.removeQueries({ queryKey: ["course-detail"] });
  client.removeQueries({ queryKey: ["starred-summaries"] });
  for (const key of ["app-status", "watchlist-schedule", "watchlist-detail", "watchlists", "starred-courses"]) {
    void client.invalidateQueries({ queryKey: [key] });
  }
}

export async function recoverMissingRatings(client: QueryClient, schedule: WatchlistSchedulePayload) {
  if (!hasWebJcourseKey()) return;
  if (client.getQueryData([...ratingRecoveryKey, schedule.watchlistId]) === true) return;
  const codes = schedule.entries.filter(entry => !entry.allCachedCourses.some(course =>
    course.rating.count > 0 && course.rating.score > 0)).map(entry => entry.code).sort();
  if (!schedule.catalogSynced || !codes.length) return;

  await client.fetchQuery({
    queryKey: [...ratingRecoveryKey, schedule.watchlistId, codes],
    staleTime: Infinity,
    gcTime: Infinity,
    retry: false,
    queryFn: async ({ signal }) => {
      const result = await webApi.syncWatchlistCodes(schedule.watchlistId, codes, true, signal);
      if (result.failed || result.cancelled || signal.aborted) {
        throw new Error("评分暂未更新，请稍后再试。");
      }
      await Promise.all([
        refreshSchedules(client),
        client.invalidateQueries({ queryKey: ["watchlist-detail"] }),
        client.invalidateQueries({ queryKey: ["cache-stats"] }),
        client.invalidateQueries({ queryKey: ["starred-courses"] }),
      ]);
      return true;
    },
  });
}

export async function loadWatchlistCatalog(client: QueryClient, term: string, signal?: AbortSignal) {
  const catalog = await api.syncCatalogSemester(term, false, signal);
  signal?.throwIfAborted();
  if (catalog.lessonCount > 0) await refreshSchedules(client);
  return catalog;
}

// Keep the active plan's catalog and schedule observed while Settings is open.
export function useWatchlistSchedule(plan: WatchlistSummary | null, hasJcourseKey: boolean) {
  const client = useQueryClient();
  const term = plan?.termId;
  useEffect(() => subscribeLessonTimes(() => { void refreshLessonTimes(client); }), [client]);
  const catalogQuery = useQuery({
    queryKey: ["catalog-sync", term],
    queryFn: ({ signal }) => loadWatchlistCatalog(client, term!, signal),
    enabled: !!term && !!plan?.codeCount,
    retry: false,
  });
  const scheduleQuery = useQuery({
    queryKey: ["watchlist-schedule", plan?.id, term],
    queryFn: () => api.getWatchlistSchedule(plan!.id, term || null),
    enabled: !!plan && (!plan.codeCount ? !!term : !term || !catalogQuery.isPending),
  });
  const schedule = scheduleQuery.data;

  useEffect(() => () => {
    void client.cancelQueries({ queryKey: [...ratingRecoveryKey, plan?.id] });
  }, [client, plan?.id, hasJcourseKey]);

  const recoveringRatings = useIsFetching({ queryKey: [...ratingRecoveryKey, plan?.id] }) > 0;
  const recoveringCatalog = !!plan?.codeCount && (
    (!schedule && (catalogQuery.isFetching || scheduleQuery.isPending) && !catalogQuery.isError) ||
    (!!term && !schedule?.catalogSynced && (catalogQuery.isFetching || scheduleQuery.isFetching))
  );
  const recovering = recoveringCatalog || recoveringRatings;
  return { catalogQuery, schedule, recovering };
}
