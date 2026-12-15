import type { BlockPlaceholder, LotteryAuditState, RushPlanState, TrialSnapshot } from "../../types/ipc.ts";
import {
  IDB_NAME, IDB_VERSION, LS_PICKS, LS_PREFIX, LS_STARS, LS_WATCHLISTS,
  STORE_AI, STORE_CATALOG, STORE_COURSES, STORE_PERSONAL, STORE_REVIEWS,
} from "./constants.ts";

export interface StoredWatchlist {
  // v3 extends the v2 record in place. Missing fields represent empty state.
  recommendedClassIds?: Record<string, Record<string, string[]>>;
  blockPlaceholders?: Record<string, BlockPlaceholder[]>;
  snapshot?: TrialSnapshot;
  audit?: LotteryAuditState;
  rushPlans?: Record<string, RushPlanState>;
  syncId: string;
  revision: number;
  picks: Record<string, Record<string, string>>;
  id: string;
  name: string;
  termId: string | null;
  groupName: string;
  codes: Array<{ code: string; note: string; addedAt: string }>;
  createdAt: string;
  updatedAt: string;
}

export function nowIso(): string {
  return new Date().toISOString();
}

export function newPlan(name: string): StoredWatchlist {
  const id = crypto.randomUUID?.() ?? `plan-${Date.now()}-${Math.random().toString(36).slice(2)}`;
  return {
    id, syncId: id, revision: 0, name, termId: "", groupName: "", codes: [], picks: {},
    createdAt: nowIso(), updatedAt: nowIso(),
  };
}

function migratePlans(): StoredWatchlist[] {
  const plans: StoredWatchlist[] = JSON.parse(localStorage.getItem(LS_WATCHLISTS) ?? "[]");
  const picks = JSON.parse(localStorage.getItem(LS_PICKS) ?? "{}");
  if (!Array.isArray(plans) || !picks || typeof picks !== "object" || Array.isArray(picks)) throw new Error();
  if (!plans.length) return [newPlan("我的选课方案")];
  return plans.map(plan => ({
    ...plan,
    // Early versions gave every browser's first plan the same local id.
    syncId: plan.id === "default-plan" ? newPlan(plan.name).id : plan.id,
    revision: 0,
    picks: picks[plan.id] ?? {},
  }));
}

// Each web API instance owns its connection and upgrade lifecycle.
export function createStorage() {
  let dbPromise: Promise<IDBDatabase> | null = null;

  function openIdb(): Promise<IDBDatabase> {
    if (!dbPromise) {
      dbPromise = new Promise((resolve, reject) => {
        const req = indexedDB.open(IDB_NAME, IDB_VERSION);
        req.onupgradeneeded = () => {
          const db = req.result;
          if (!db.objectStoreNames.contains(STORE_PERSONAL)) {
            const personal = db.createObjectStore(STORE_PERSONAL);
            try {
              personal.put(migratePlans(), "plans");
              const stars = JSON.parse(localStorage.getItem(LS_STARS) ?? "[]");
              if (!Array.isArray(stars)) throw new Error();
              personal.put(new Set(stars), "stars");
            } catch {
              req.transaction!.abort();
              return;
            }
          }
          if (!db.objectStoreNames.contains(STORE_CATALOG)) db.createObjectStore(STORE_CATALOG);
          if (!db.objectStoreNames.contains(STORE_COURSES)) db.createObjectStore(STORE_COURSES);
          if (!db.objectStoreNames.contains(STORE_REVIEWS)) db.createObjectStore(STORE_REVIEWS);
          if (!db.objectStoreNames.contains(STORE_AI)) db.createObjectStore(STORE_AI);
        };
        let blocked = false;
        req.onblocked = () => {
          blocked = true;
          dbPromise = null;
          reject(new Error("请关闭其他打开的源课网页，然后刷新此页以继续读取选课数据。"));
        };
        req.onsuccess = () => {
          const db = req.result;
          if (blocked) { db.close(); return; }
          db.onversionchange = () => { db.close(); dbPromise = null; };
          resolve(db);
        };
        req.onerror = () => {
          if (!blocked) dbPromise = null;
          reject(new Error("无法读取这台设备保存的选课数据，请重新打开网页后再试。"));
        };
      });
    }
    return dbPromise;
  }

  async function transact<T>(stores: string | string[], mode: IDBTransactionMode,
    start: (tx: IDBTransaction) => () => T): Promise<T> {
    const db = await openIdb();
    return new Promise((resolve, reject) => {
      const tx = db.transaction(stores, mode);
      tx.onabort = () => reject(new Error(tx.error?.name === "QuotaExceededError"
        ? "本机存储空间不足，请在偏好设置中清理课程缓存后重试。" : "未能完成本次读写，请稍后再试。"));
      try {
        const result = start(tx);
        tx.oncomplete = () => resolve(result());
      } catch (error) {
        tx.abort();
        reject(error);
      }
    });
  }

  function idbGet<T>(store: string, key: string | number): Promise<T | null> {
    return transact(store, "readonly", tx => {
      const req = tx.objectStore(store).get(key);
      return () => (req.result as T) ?? null;
    });
  }

  function idbPut<T>(store: string, key: string | number, value: T): Promise<void> {
    return transact(store, "readwrite", tx => {
      tx.objectStore(store).put(value, key);
      return () => {};
    });
  }

  function idbGetAll<T>(store: string): Promise<T[]> {
    return transact(store, "readonly", tx => {
      const req = tx.objectStore(store).getAll();
      return () => req.result as T[];
    });
  }

  return {
    get dbPromise() { return dbPromise; },
    openIdb, transact, idbGet, idbGetAll, idbPut,
  };
}

export type WebStorage = ReturnType<typeof createStorage>;

export function subscribeCatalogChanges(invalidate: () => void) {
  const catalogEvent = LS_PREFIX + "catalog_changed";
  let channel: BroadcastChannel | undefined;
  if (typeof window !== "undefined") {
    try {
      channel = new BroadcastChannel(catalogEvent);
      channel.onmessage = invalidate;
    } catch { /* Use storage events when BroadcastChannel is unavailable. */ }
    window.addEventListener?.("storage", event => {
      if (event.key === catalogEvent || event.key === null) invalidate();
    });
  }

  return function notifyCatalogChange() {
    channel?.postMessage(null);
    try { localStorage.setItem(catalogEvent, String(Math.random())); } catch { /* Storage may be full. */ }
  };
}
