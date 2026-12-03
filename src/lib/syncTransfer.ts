import { api } from "@/lib/tauri";

export interface SyncWatchlistSnapshot {
  n: string; // name
  t: string; // termId
  g: string; // groupName
  c: string[]; // course codes
  p: Record<string, string>; // code -> picked jxbId
}

export interface SyncBundleV1 {
  v: 1;
  ts: number;
  stars: number[]; // starred courseIds
  plans: SyncWatchlistSnapshot[];
}

function toBase64Url(str: string): string {
  const bytes = new TextEncoder().encode(str);
  let binary = "";
  for (const b of bytes) binary += String.fromCharCode(b);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function fromBase64Url(b64: string): string {
  const norm = b64.replace(/-/g, "+").replace(/_/g, "/");
  const pad = norm.length % 4 === 0 ? "" : "=".repeat(4 - (norm.length % 4));
  const binary = atob(norm + pad);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return new TextDecoder().decode(bytes);
}

/**
 * Exports all local watchlists, picked classes, and starred course IDs
 * into a compact client-only YKS1:... token (zero server storage).
 */
export async function exportSyncToken(): Promise<{
  token: string;
  planCount: number;
  codeCount: number;
  starCount: number;
}> {
  const [watchlists, starred] = await Promise.all([
    api.listWatchlists(),
    api.listStarredCourses(),
  ]);

  const plans: SyncWatchlistSnapshot[] = [];
  let totalCodes = 0;

  for (const w of watchlists) {
    const detail = await api.getWatchlistDetail(w.id);
    const codes = detail.groups.map((g) => g.code);
    totalCodes += codes.length;
    const picks: Record<string, string> = {};
    if (codes.length > 0 && w.termId) {
      try {
        const sched = await api.getWatchlistSchedule(w.id, w.termId);
        for (const e of sched.entries) {
          if (e.pickedJxbId) picks[e.code] = e.pickedJxbId;
        }
      } catch {
        // ignore schedule read errors
      }
    }
    plans.push({
      n: w.name,
      t: w.termId || "",
      g: w.groupName || "",
      c: codes,
      p: picks,
    });
  }

  const starIds = Array.from(new Set(starred.map((c) => c.id)));
  const bundle: SyncBundleV1 = {
    v: 1,
    ts: Date.now(),
    stars: starIds,
    plans,
  };

  return {
    token: `YKS1:${toBase64Url(JSON.stringify(bundle))}`,
    planCount: plans.length,
    codeCount: totalCodes,
    starCount: starIds.length,
  };
}

const MAX_SYNC_TOKEN_CHARS = 65536;
const MAX_SYNC_PLANS = 20;
const MAX_SYNC_CODES_PER_PLAN = 120;
const MAX_SYNC_STARS = 300;
const VALID_TERM_RE = /^[0-9]{4}-[0-9]{4}_[123]$/;

export function decodeSyncToken(raw: string): SyncBundleV1 | null {
  try {
    const trimmed = raw.trim();
    if (!trimmed || trimmed.length > MAX_SYNC_TOKEN_CHARS) return null;
    const match = trimmed.match(/YKS1:([A-Za-z0-9_-]+)/);
    const b64 = match ? match[1] : trimmed.replace(/^#?sync=/, "");
    if (!b64) return null;
    const parsed = JSON.parse(fromBase64Url(b64)) as SyncBundleV1;
    if (!parsed || parsed.v !== 1 || !Array.isArray(parsed.plans)) return null;

    const starSet = new Set<number>();
    if (Array.isArray(parsed.stars)) {
      for (const rawId of parsed.stars) {
        const n = Number(rawId);
        if (Number.isInteger(n) && n > 0) {
          starSet.add(n);
          if (starSet.size >= MAX_SYNC_STARS) break;
        }
      }
    }

    const plans: SyncWatchlistSnapshot[] = parsed.plans
      .slice(0, MAX_SYNC_PLANS)
      .map((p) => {
        const term = String(p.t || "").trim();
        const safePicks: Record<string, string> = Object.create(null);
        if (p.p && typeof p.p === "object" && !Array.isArray(p.p)) {
          for (const [k, v] of Object.entries(p.p)) {
            if (k === "__proto__" || k === "constructor" || k === "prototype") continue;
            const normCode = String(k).trim().toUpperCase();
            const val = String(v || "").trim();
            if (normCode && val && val.length <= 128) {
              safePicks[normCode] = val;
            }
          }
        }
        const codes = Array.isArray(p.c)
          ? Array.from(
              new Set(
                p.c
                  .map((x) => String(x).trim().toUpperCase())
                  .filter((x) => x.length >= 4 && x.length <= 16)
              )
            ).slice(0, MAX_SYNC_CODES_PER_PLAN)
          : [];
        return {
          n: String(p.n || "同步方案").trim().slice(0, 40) || "同步方案",
          t: VALID_TERM_RE.test(term) ? term : "",
          g: String(p.g || "").trim().slice(0, 60),
          c: codes,
          p: safePicks,
        };
      });

    return {
      v: 1,
      ts: Number(parsed.ts || Date.now()),
      stars: Array.from(starSet),
      plans,
    };
  } catch {
    return null;
  }
}

/**
 * Merges a decoded sync bundle into the current device without deleting existing data.
 */
export async function applySyncBundle(bundle: SyncBundleV1): Promise<{
  mergedPlans: number;
  mergedCodes: number;
  mergedStars: number;
}> {
  const existingLists = await api.listWatchlists();
  const existingStarred = await api.listStarredCourses();
  const starredSet = new Set(existingStarred.map((c) => c.id));

  let mergedPlans = 0;
  let mergedCodes = 0;

  for (const snap of bundle.plans) {
    let target = existingLists.find((w) => w.name === snap.n);
    if (!target) {
      target = await api.createWatchlist(snap.n);
      existingLists.push(target);
    }
    mergedPlans += 1;

    if (snap.t || snap.g) {
      await api.setWatchlistTerm(target.id, snap.t || null, snap.g || null).catch(() => {});
    }
    if (snap.c.length > 0) {
      await api.addCodesToWatchlist(target.id, snap.c);
      mergedCodes += snap.c.length;
    }
    if (snap.t && Object.keys(snap.p).length > 0) {
      for (const [code, jxbId] of Object.entries(snap.p)) {
        await api.setWatchlistPick(target.id, code, snap.t, jxbId).catch(() => {});
      }
    }
  }

  let mergedStars = 0;
  for (const id of Array.from(new Set(bundle.stars))) {
    if (!starredSet.has(id)) {
      try {
        await api.getCourseDetail(id, false).catch(() => {});
        const nowStarred = await api.toggleStarCourse(id);
        if (!nowStarred) {
          // Ensure idempotent "star = true" even if course existed starred outside initial snapshot
          await api.toggleStarCourse(id);
        } else {
          mergedStars += 1;
        }
        starredSet.add(id);
      } catch {
        // skip courses that cannot be fetched offline
      }
    }
  }

  return { mergedPlans, mergedCodes, mergedStars };
}
