import { api, onAiChunk, onAppConnectionChange } from "./tauri.ts";
import { buildAiScopeKey } from "./web/ai.ts";
import { extractErrorMessage } from "./utils.ts";
import type { AiChunkEvent, AiSummaryRecord } from "../types/ipc.ts";

export interface AiTaskSnapshot {
  scopeKey: string;
  requestId: string;
  status: "running" | "done" | "error";
  content: string;
  record: AiSummaryRecord | null;
  error: string | null;
}

interface ActiveTask {
  snapshot: AiTaskSnapshot;
  promise: Promise<AiSummaryRecord>;
}

export interface AiTaskManagerDeps {
  onAiChunk: (cb: (chunk: AiChunkEvent) => void) => Promise<() => void>;
  onConnectionChange: (cb: () => void) => () => void;
  summarizeCourseAi: (requestId: string, courseId: number, forceRefresh: boolean) => Promise<AiSummaryRecord>;
  compareCoursesAi: (requestId: string, courseIds: number[], forceRefresh: boolean) => Promise<AiSummaryRecord>;
}

const MAX_SETTLED_TASKS = 32;

export function pickLatestSummary(
  cached: AiSummaryRecord | null | undefined,
  taskRecord: AiSummaryRecord | null | undefined
): AiSummaryRecord | null {
  if (cached && taskRecord) {
    return (cached.createdAt || "") >= (taskRecord.createdAt || "") ? cached : taskRecord;
  }
  return cached ?? taskRecord ?? null;
}

export function aiScopeKey(scope: "course" | "compare", courseIds: number[]): string {
  return buildAiScopeKey(scope, courseIds);
}

export function createAiTaskManager(deps: AiTaskManagerDeps) {
  const tasks = new Map<string, ActiveTask>();
  const requestToScope = new Map<string, string>();
  const listeners = new Map<string, Set<(snap: AiTaskSnapshot | null) => void>>();
  let chunkListenerReady: Promise<void> | null = null;
  let chunkUnlisten: (() => void) | null = null;
  let connectionUnlisten: (() => void) | null = null;
  let disposed = false;
  let generationEpoch = 0;

  function notify(scopeKey: string) {
    const set = listeners.get(scopeKey);
    if (!set) return;
    const snap = tasks.get(scopeKey)?.snapshot ?? null;
    for (const cb of set) cb(snap);
  }

  function pruneSettledTasks() {
    let settled = 0;
    for (const task of tasks.values()) {
      if (task.snapshot.status !== "running") settled += 1;
    }
    if (settled <= MAX_SETTLED_TASKS) return;
    for (const [key, task] of tasks.entries()) {
      if (settled <= MAX_SETTLED_TASKS) break;
      if (task.snapshot.status !== "running" && !listeners.has(key)) {
        tasks.delete(key);
        settled -= 1;
      }
    }
  }

  function clearAiTasks() {
    generationEpoch += 1;
    const keys = [...tasks.keys()];
    tasks.clear();
    requestToScope.clear();
    for (const k of keys) notify(k);
  }

  function ensureListeners(): Promise<void> {
    if (disposed) {
      disposed = false;
    }
    if (!connectionUnlisten) {
      connectionUnlisten = deps.onConnectionChange(() => {
        clearAiTasks();
      });
    }
    if (!chunkListenerReady) {
      chunkListenerReady = deps
        .onAiChunk((chunk) => {
          const scopeKey = requestToScope.get(chunk.requestId);
          if (!scopeKey) return;
          const task = tasks.get(scopeKey);
          if (!task || task.snapshot.requestId !== chunk.requestId || task.snapshot.status !== "running") {
            return;
          }
          if (chunk.error) {
            task.snapshot = {
              ...task.snapshot,
              status: "error",
              error: chunk.error,
            };
            notify(scopeKey);
            return;
          }
          if (chunk.delta) {
            task.snapshot = {
              ...task.snapshot,
              content: task.snapshot.content + chunk.delta,
            };
            notify(scopeKey);
          }
        })
        .then((unlisten) => {
          if (disposed) {
            unlisten();
            return;
          }
          chunkUnlisten = unlisten;
        })
        .catch(() => {
          chunkListenerReady = null;
        });
    }
    return chunkListenerReady;
  }

  function dispose() {
    disposed = true;
    clearAiTasks();
    listeners.clear();
    chunkUnlisten?.();
    chunkUnlisten = null;
    chunkListenerReady = null;
    connectionUnlisten?.();
    connectionUnlisten = null;
  }

  function getAiTaskSnapshot(scopeKey: string): AiTaskSnapshot | null {
    return tasks.get(scopeKey)?.snapshot ?? null;
  }

  function subscribeAiTask(
    scopeKey: string,
    cb: (snap: AiTaskSnapshot | null) => void
  ): () => void {
    void ensureListeners();
    let set = listeners.get(scopeKey);
    if (!set) {
      set = new Set();
      listeners.set(scopeKey, set);
    }
    set.add(cb);
    cb(tasks.get(scopeKey)?.snapshot ?? null);
    return () => {
      set?.delete(cb);
      if (set && set.size === 0) listeners.delete(scopeKey);
    };
  }

  function launchTask(
    scopeKey: string,
    prefix: string,
    runner: (requestId: string) => Promise<AiSummaryRecord>
  ): Promise<AiSummaryRecord> {
    const ready = ensureListeners();
    const existing = tasks.get(scopeKey);
    if (existing && existing.snapshot.status === "running") {
      return existing.promise;
    }
    const previousRecord = existing?.snapshot.record ?? null;
    const requestId = `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    const epoch = generationEpoch;
    requestToScope.set(requestId, scopeKey);

    const snapshot: AiTaskSnapshot = {
      scopeKey,
      requestId,
      status: "running",
      content: "",
      record: previousRecord,
      error: null,
    };

    const promise = ready
      .then(() => {
        if (generationEpoch !== epoch) {
          throw new Error("连接设置已更改，请重新生成。");
        }
        return runner(requestId);
      })
      .then(
        (record) => {
          requestToScope.delete(requestId);
          if (generationEpoch === epoch) {
            const cur = tasks.get(scopeKey);
            if (cur && cur.snapshot.requestId === requestId) {
              cur.snapshot = {
                scopeKey,
                requestId,
                status: "done",
                content: record.content,
                record,
                error: null,
              };
              pruneSettledTasks();
              notify(scopeKey);
            }
          }
          return record;
        },
        (err) => {
          requestToScope.delete(requestId);
          if (generationEpoch === epoch) {
            const cur = tasks.get(scopeKey);
            if (cur && cur.snapshot.requestId === requestId) {
              cur.snapshot = {
                ...cur.snapshot,
                status: "error",
                record: previousRecord,
                error: extractErrorMessage(err),
              };
              pruneSettledTasks();
              notify(scopeKey);
            }
          }
          throw err;
        }
      );

    // Prevent unhandled rejection noise when UI triggers fire-and-forget background tasks.
    promise.catch(() => {});

    tasks.set(scopeKey, { snapshot, promise });
    notify(scopeKey);
    return promise;
  }

  function startCourseAiTask(
    courseId: number,
    forceRefresh: boolean
  ): Promise<AiSummaryRecord> {
    const scopeKey = buildAiScopeKey("course", [courseId]);
    return launchTask(scopeKey, "sum", (requestId) =>
      deps.summarizeCourseAi(requestId, courseId, forceRefresh)
    );
  }

  function startCompareAiTask(
    courseIds: number[],
    forceRefresh: boolean
  ): Promise<AiSummaryRecord> {
    const sorted = [...new Set(courseIds.filter((id) => Number.isSafeInteger(id) && id > 0))].sort((a, b) => a - b);
    const scopeKey = buildAiScopeKey("compare", sorted);
    return launchTask(scopeKey, "cmp", (requestId) =>
      deps.compareCoursesAi(requestId, sorted, forceRefresh)
    );
  }

  return {
    getAiTaskSnapshot,
    subscribeAiTask,
    startCourseAiTask,
    startCompareAiTask,
    clearAiTasks,
    dispose,
  };
}

const defaultManager = createAiTaskManager({
  onAiChunk,
  onConnectionChange: onAppConnectionChange,
  summarizeCourseAi: (requestId, courseId, forceRefresh) =>
    api.summarizeCourseAi(requestId, courseId, forceRefresh),
  compareCoursesAi: (requestId, courseIds, forceRefresh) =>
    api.compareCoursesAi(requestId, courseIds, forceRefresh),
});

export const {
  getAiTaskSnapshot,
  subscribeAiTask,
  startCourseAiTask,
  startCompareAiTask,
  clearAiTasks,
} = defaultManager;
