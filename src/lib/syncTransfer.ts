import type { SyncPlanTarget } from "@/types/ipc";
import { api } from "@/lib/tauri";
import { extractErrorMessage } from "@/lib/utils";

export interface SyncWatchlistSnapshot {
  id?: string;
  n: string;
  t: string;
  g: string;
  c: string[];
  p: Record<string, string>;
}

export interface SyncBundleV1 {
  v: 1;
  ts: number;
  stars: number[];
  plans: SyncWatchlistSnapshot[];
}

const MAX_CHARS = 65536;
const MAX_PLANS = 20;
const MAX_CODES = 120;
const MAX_STARS = 300;
const MAX_NAME = 40;
const MAX_GROUP = 60;
const TERM = /^[0-9]{4}-[0-9]{4}_[123]$/;
const PREFIX = "YKS1:";
const invalid = "无法识别这段同步口令，请完整复制口令或同步链接。";
const tooLong = `同步口令最多可包含 ${MAX_CHARS} 个字符，当前数据过多。`;

function object(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function validate(value: unknown): asserts value is SyncBundleV1 {
  if (!object(value) || value.v !== 1 || !Number.isFinite(value.ts)
      || !Array.isArray(value.plans) || !Array.isArray(value.stars)) throw new Error(invalid);
  if (value.plans.length > MAX_PLANS) throw new Error(`一次最多可同步 ${MAX_PLANS} 个方案。`);
  if (value.stars.length > MAX_STARS) throw new Error(`一次最多可同步 ${MAX_STARS} 个星标。`);
  if (!value.stars.every(id => Number.isSafeInteger(id) && id > 0)) throw new Error("星标课程的编号无效。");
  for (const plan of value.plans) {
    if (!object(plan) || typeof plan.n !== "string" || !plan.n.trim()
        || typeof plan.g !== "string" || typeof plan.t !== "string"
        || !Array.isArray(plan.c) || !object(plan.p)) throw new Error(invalid);
    if (plan.id !== undefined && (typeof plan.id !== "string" || !/^[\w-]{1,128}$/.test(plan.id))) throw new Error(invalid);
    if (plan.n.length > MAX_NAME) throw new Error(`方案名称最多可填写 ${MAX_NAME} 个字符。`);
    if (plan.g.length > MAX_GROUP) throw new Error(`「${plan.n}」的专业名称超过了 ${MAX_GROUP} 个字符。`);
    if (plan.t && !TERM.test(plan.t)) throw new Error(`「${plan.n}」的学期无效。`);
    if (plan.c.length > MAX_CODES) throw new Error(`每个方案最多可同步 ${MAX_CODES} 个课号，「${plan.n}」已超出上限。`);
    const codes = new Set(plan.c);
    for (const code of codes) {
      if (typeof code !== "string" || code.length < 4 || code.length > 16
          || code !== code.trim().toUpperCase() || /\s/.test(code)) {
        throw new Error(`「${plan.n}」中有无法识别的课号。`);
      }
    }
    for (const [code, picked] of Object.entries(plan.p)) {
      if (!codes.has(code) || typeof picked !== "string" || !picked.trim()) {
        throw new Error(`「${plan.n}」中有选班记录缺少对应的课号或班号。`);
      }
    }
  }
}

function encode(bundle: SyncBundleV1): string {
  validate(bundle);
  const bytes = new TextEncoder().encode(JSON.stringify(bundle));
  if (PREFIX.length + Math.ceil(bytes.length * 4 / 3) > MAX_CHARS) throw new Error(tooLong);
  let binary = "";
  for (const b of bytes) binary += String.fromCharCode(b);
  return PREFIX + btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

export async function exportSyncToken() {
  const [raw, stars] = await Promise.all([api.readSyncPlans(), api.readStarIds()]);
  const plans: SyncWatchlistSnapshot[] = [];
  for (const plan of raw) {
    // Older devices may have kept selections for several semesters in one plan.
    // Keep each semester's classes together, including when its catalog is gone.
    const terms = Object.keys(plan.picks).filter(t => Object.keys(plan.picks[t]).length);
    const mainTerm = plan.termId || terms[0] || "";
    plans.push({
      id: plan.id, n: plan.name, t: mainTerm, g: plan.groupName,
      c: plan.codes, p: plan.picks[mainTerm] ?? {},
    });
    for (const t of terms.filter(t => t !== mainTerm)) {
      const p = plan.picks[t];
      plans.push({ id: plan.id, n: plan.name, t, g: "", c: Object.keys(p), p });
    }
  }
  const token = encode({ v: 1, ts: Date.now(), stars, plans });
  return {
    token, planCount: plans.length, codeCount: plans.reduce((n, p) => n + p.c.length, 0),
    starCount: stars.length,
  };
}

export function readSyncToken(raw: string): SyncBundleV1 {
  const trimmed = raw.trim();
  const fragment = trimmed.indexOf("#sync=");
  const token = fragment >= 0 ? trimmed.slice(fragment + 6) : trimmed.replace(/^sync=/, "");
  const base64 = token.startsWith(PREFIX) ? token.slice(PREFIX.length) : token;
  if (base64.length + PREFIX.length > MAX_CHARS) throw new Error(tooLong);
  let value: unknown;
  try {
    if (!/^[A-Za-z0-9_-]+$/.test(base64)) throw new Error();
    const binary = atob(base64.replace(/-/g, "+").replace(/_/g, "/"));
    const bytes = Uint8Array.from(binary, ch => ch.charCodeAt(0));
    value = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
  } catch {
    throw new Error(invalid);
  }
  validate(value);
  return value;
}

export function decodeSyncToken(raw: string): SyncBundleV1 | null {
  try { return readSyncToken(raw); } catch { return null; }
}

export async function applySyncBundle(bundle: SyncBundleV1, signal?: AbortSignal) {
  encode(bundle);
  const issues: string[] = [];
  let mergedPlans = 0;
  let mergedCodes = 0;
  let mergedStars = 0;
  const catalogs = new Map<string, boolean>();

  for (const snap of bundle.plans) {
    let target: SyncPlanTarget;
    try {
      target = await api.mergeSyncPlan({
        id: snap.id, name: snap.n, termId: snap.t, groupName: snap.g, codes: snap.c,
      });
      mergedPlans++;
      mergedCodes += snap.c.length;
    } catch (error) {
      issues.push(`「${snap.n}」未能保存：${extractErrorMessage(error)}`);
      for (const [code, classId] of Object.entries(snap.p)) {
        issues.push(`「${snap.n}」${code}（班号 ${classId}）：请先恢复选课方案。`);
      }
      continue;
    }
    const picks = Object.entries(snap.p);
    if (!picks.length) continue;
    const termId = target.termId;
    if (termId && !catalogs.has(termId)) {
      try {
        await api.syncCatalogSemester(termId, false);
        catalogs.set(termId, true);
      } catch {
        catalogs.set(termId, false);
      }
    }
    for (const [code, classId] of picks) {
      const semester = termId ? termId.replace("_", " 第") + "学期" : "";
      const label = `「${snap.n}」${semester} · ${code}（班号 ${classId}）`;
      if (!termId) {
        issues.push(`${label}：缺少学期，无法恢复选班。`);
        continue;
      }
      try {
        // A locally cached catalog may still be usable when refreshing failed.
        await api.setWatchlistPick(target.id, code, termId, classId);
      } catch (error) {
        issues.push(catalogs.get(termId)
          ? `${label}：${extractErrorMessage(error)}`
          : `${label}：暂时无法载入本学期的开课目录，请联网后重新导入。`);
      }
    }
  }
  // Restore star IDs even offline. Fetch missing details separately so that
  // restored stars also appear on a device with an empty course cache.
  let pendingStarCount = 0;
  const savedIds: number[] = [];
  for (const id of new Set(bundle.stars)) {
    try {
      if (await api.addStar(id)) mergedStars++;
      savedIds.push(id);
    } catch {
      issues.push(`课程 ${id} 的星标未能保存。`);
    }
  }
  if (savedIds.length) {
    // This cache lookup is an optimization only. A failed lookup falls back
    // to loading each course and cannot prevent the IDs from being restored.
    const cached = await api.listStarredCourses().catch(() => []);
    const visible = new Set(cached.filter(course => course.code).map(course => course.id));
    const missing = savedIds.filter(id => !visible.has(id));
    if (missing.length) {
      const hasJcourseKey = await api.getAppStatus().then(status => status.jcourseKey.configured, () => false);
      if (!hasJcourseKey) {
        pendingStarCount = missing.length;
      } else {
        for (const id of missing) {
          try {
            if (signal?.aborted) break;
            await api.getCourseDetail(id, false, signal);
          } catch {
            issues.push(`课程 ${id} 的星标已保存，课程详情暂时无法载入。联网后可重新导入。`);
          }
        }
      }
    }
  }
  return { mergedPlans, mergedCodes, mergedStars, pendingStarCount, issues };
}
