import type {
  AiChatPackResult, AiChunkEvent, AiConfigView, AiProviderId, AiSummaryRecord,
  CourseItem, ReviewItem, SaveAiConfigInput, TestAiConnectionInput, TestAiConnectionResult,
} from "../../types/ipc.ts";
import type { WebConnection } from "./connection.ts";
import { loadStoredJcourseKey } from "./connection.ts";
import { LS_AI_CFG, STORE_AI } from "./constants.ts";
import type { WebStorage } from "./storage.ts";
import { nowIso } from "./storage.ts";

interface StoredAiProvider {
  provider: AiProviderId;
  label: string;
  baseUrl: string;
  model: string;
  apiKey: string;
  keyOrigin?: string;
}

interface StoredAiConfig {
  activeProvider: AiProviderId;
  aiPrivacyAccepted: boolean;
  providers: Record<AiProviderId, StoredAiProvider>;
}

function defaultAiConfig(): StoredAiConfig {
  return {
    activeProvider: "deepseek",
    aiPrivacyAccepted: false,
    providers: {
      deepseek: {
        provider: "deepseek",
        label: "DeepSeek",
        baseUrl: "https://api.deepseek.com",
        model: "deepseek-chat",
        apiKey: "",
      },
      gemini: {
        provider: "gemini",
        label: "Gemini",
        baseUrl: "https://generativelanguage.googleapis.com/v1beta/openai",
        model: "gemini-2.5-flash",
        apiKey: "",
      },
      custom: {
        provider: "custom",
        label: "自定义接口",
        baseUrl: "",
        model: "",
        apiKey: "",
      },
    },
  };
}

export function loadAiConfig(): StoredAiConfig {
  try {
    const raw = localStorage.getItem(LS_AI_CFG);
    if (!raw) return defaultAiConfig();
    const parsed = JSON.parse(raw) as Partial<StoredAiConfig>;
    const def = defaultAiConfig();
    return {
      activeProvider: parsed.activeProvider ?? def.activeProvider,
      aiPrivacyAccepted: !!parsed.aiPrivacyAccepted,
      providers: {
        deepseek: { ...def.providers.deepseek, ...(parsed.providers?.deepseek ?? {}) },
        gemini: { ...def.providers.gemini, ...(parsed.providers?.gemini ?? {}) },
        custom: { ...def.providers.custom, ...(parsed.providers?.custom ?? {}) },
      },
    };
  } catch {
    return defaultAiConfig();
  }
}

function saveAiConfigStore(cfg: StoredAiConfig): void {
  localStorage.setItem(LS_AI_CFG, JSON.stringify(cfg));
}

function toAiConfigView(cfg: StoredAiConfig): AiConfigView {
  return {
    activeProvider: cfg.activeProvider,
    aiPrivacyAccepted: cfg.aiPrivacyAccepted,
    providers: (["deepseek", "gemini", "custom"] as AiProviderId[]).map((pid) => {
      const p = cfg.providers[pid];
      return {
        provider: pid,
        label: p.label,
        baseUrl: p.baseUrl,
        model: p.model,
        keyStatus: {
          configured: !!p.apiKey.trim(),
          fingerprint: p.apiKey.trim() ? `••••${p.apiKey.trim().slice(-4)}` : null,
          storageBackend: p.apiKey.trim() ? "file_0600" : "none",
        },
      };
    }),
  };
}

function parseSafeAiBaseUrl(rawUrl: string): URL {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    throw new Error("AI 接口地址格式无效");
  }
  const isLocal =
    parsed.hostname === "localhost" ||
    parsed.hostname === "127.0.0.1" ||
    parsed.hostname === "[::1]";
  if (parsed.protocol !== "https:" && !(isLocal && parsed.protocol === "http:")) {
    throw new Error("远程 AI 接口地址必须使用 HTTPS");
  }
  if (parsed.username || parsed.password) {
    throw new Error("AI 接口地址不能包含账号密码");
  }
  return parsed;
}

function aiEndpoint(raw: string): URL {
  const url = parseSafeAiBaseUrl(raw);
  if (url.search || url.hash) throw new Error("AI 服务地址不能包含查询参数或页面锚点。");
  const path = url.pathname.replace(/\/+$/, "");
  url.pathname = path.endsWith("/chat/completions") ? path : `${path}/chat/completions`;
  return url;
}

export const aiSettings = {
  async getAiConfig(): Promise<AiConfigView> {
    return toAiConfigView(loadAiConfig());
  },

  async saveAiConfig(config: SaveAiConfigInput): Promise<AiConfigView> {
    const cur = loadAiConfig();
    const trimmedUrl = config.baseUrl.trim();
    const origin = trimmedUrl ? aiEndpoint(trimmedUrl).origin : "";
    cur.activeProvider = config.activeProvider;
    if (config.aiPrivacyAccepted != null) {
      cur.aiPrivacyAccepted = config.aiPrivacyAccepted;
    }
    const target = cur.providers[config.provider];
    target.baseUrl = trimmedUrl;
    target.model = config.model.trim();
    const newKey = config.apiKey?.trim();
    if (newKey) {
      if (!origin) throw new Error("请先填写 AI 服务地址，再保存密钥。");
      target.apiKey = newKey;
      target.keyOrigin = origin;
    } else if (!origin || target.keyOrigin !== origin) {
      target.apiKey = "";
      delete target.keyOrigin;
    }
    saveAiConfigStore(cur);
    return toAiConfigView(cur);
  },

  async deleteAiKey(provider: AiProviderId): Promise<AiConfigView> {
    const cur = loadAiConfig();
    cur.providers[provider].apiKey = "";
    delete cur.providers[provider].keyOrigin;
    saveAiConfigStore(cur);
    return toAiConfigView(cur);
  },

  async testAiConnection(input: TestAiConnectionInput, signal?: AbortSignal): Promise<TestAiConnectionResult> {
    const cfg = loadAiConfig();
    const stored = cfg.providers[input.provider];
    let url: URL;
    try {
      url = aiEndpoint(input.baseUrl);
    } catch (e) {
      return { ok: false, latencyMs: 0, message: e instanceof Error ? e.message : "接口地址无效" };
    }
    const canReuseStored =
      stored?.keyOrigin === url.origin;
    const apiKey = (input.apiKey?.trim() || (canReuseStored ? stored.apiKey : "")).trim();
    if (!apiKey) {
      return {
        ok: false,
        latencyMs: 0,
        message: stored?.apiKey
          ? "修改服务地址后需重新填写 API Key"
          : "请先填写 API Key",
      };
    }
    const t0 = Date.now();
    try {
      const res = await fetch(url, {
        signal: AbortSignal.any([AbortSignal.timeout(15000), ...(signal ? [signal] : [])]),
        redirect: "error",
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${apiKey}`,
        },
        body: JSON.stringify({
          model: input.model,
          messages: [{ role: "user", content: "Reply OK" }],
          max_tokens: 8,
        }),
      });
      const ms = Date.now() - t0;
      if (!res.ok) {
        return { ok: false, latencyMs: ms, message: `接口返回 ${res.status}` };
      }
      return { ok: true, latencyMs: ms, message: "连接成功" };
    } catch {
      return {
        ok: false,
        latencyMs: Date.now() - t0,
        message: "浏览器直连失败（该接口可能不支持跨域，推荐使用免配置的网页 AI 对比包）",
      };
    }
  },
};

export function buildAiScopeKey(scope: "course" | "compare", courseIds: number[]): string {
  const unique = [...new Set(courseIds.filter((id) => Number.isSafeInteger(id) && id > 0))];
  if (scope === "compare") {
    unique.sort((a, b) => a - b);
    return `compare:${unique.join(",")}`;
  }
  return `course:${unique[0] ?? 0}`;
}

export function aiSample(reviews: ReviewItem[]) {
  return reviews.filter(review => review.content.trim()).slice(0, 12);
}

export function sampleVersion(course: CourseItem, reviews: ReviewItem[]): string {
  const sample = aiSample(reviews).map((r) => [
    r.id,
    r.semester,
    r.rating,
    r.score,
    r.content.replace(/\s+/g, " ").trim(),
  ]);
  return JSON.stringify([
    course.id,
    course.code,
    course.name,
    course.mainTeacher?.name ?? "",
    course.rating.score,
    course.rating.avg,
    course.rating.count,
    sample,
  ]);
}

export function legacySampleVersion(course: CourseItem, reviews: ReviewItem[]): string {
  return JSON.stringify([
    course.id,
    course.code,
    course.name,
    course.mainTeacher?.name,
    course.rating,
    course.reviewsFetchedAt,
    aiSample(reviews),
  ]);
}

export async function contentFingerprint(versions: string[]): Promise<string> {
  const input = JSON.stringify(versions);
  if (!globalThis.crypto?.subtle) return input;
  const bytes = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(input));
  return Array.from(new Uint8Array(bytes), b => b.toString(16).padStart(2, "0")).join("");
}

export async function summaryKey(scope: string, versions: string[], cfg: StoredAiConfig) {
  const provider = cfg.providers[cfg.activeProvider];
  const input = JSON.stringify([scope, provider.provider, provider.baseUrl, provider.model, versions]);
  const bytes = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(input));
  return scope + ":" + Array.from(new Uint8Array(bytes), b => b.toString(16).padStart(2, "0")).join("");
}

export function createAiSummaries(storage: WebStorage, connection: WebConnection) {
  const aiListeners = new Set<(ev: AiChunkEvent) => void>();
  let aiEpoch = 0;
  let aiAbort = new AbortController();

  function captureAiCacheToken(): { epoch: number; signal: AbortSignal } {
    return { epoch: aiEpoch, signal: aiAbort.signal };
  }

  function invalidateAiCache(): void {
    aiEpoch += 1;
    aiAbort.abort();
    aiAbort = new AbortController();
  }

  async function findCachedSummary(
    scopeKey: string,
    versions: string[],
    legacyCacheKey?: string | null
  ): Promise<AiSummaryRecord | null> {
    const epoch = aiEpoch;
    const all = await storage.idbGetAll<AiSummaryRecord>(STORE_AI);
    const matches = all
      .filter((rec) => rec && rec.scopeKey === scopeKey && typeof rec.content === "string" && rec.content.trim().length > 0)
      .sort((a, b) => (b.createdAt || "").localeCompare(a.createdAt || ""));
    let latest: AiSummaryRecord | null = matches[0] ?? null;
    if (!latest && legacyCacheKey) {
      const legacy = await storage.idbGet<AiSummaryRecord>(STORE_AI, legacyCacheKey);
      if (legacy && typeof legacy.content === "string" && legacy.content.trim().length > 0) {
        const fp = versions.length > 0 ? await contentFingerprint(versions) : legacy.contentFingerprint;
        const migrated: AiSummaryRecord = {
          ...legacy,
          scopeKey,
          ...(fp ? { contentFingerprint: fp } : {}),
        };
        if (epoch === aiEpoch) {
          try {
            await storage.idbPut(STORE_AI, legacy.cacheKey || legacyCacheKey, migrated);
          } catch {
            // Best-effort in-place migration; still return the matched summary.
          }
        }
        latest = migrated;
      }
    }
    if (!latest) return null;
    let isStale = false;
    if (versions.length > 0 && latest.contentFingerprint) {
      const currentFp = await contentFingerprint(versions);
      if (currentFp !== latest.contentFingerprint) isStale = true;
    }
    return { ...latest, fromCache: true, isStale };
  }

  async function summarizePack(
    scope: string,
    scopeKey: string,
    versions: string[],
    pack: AiChatPackResult,
    requestId: string,
    force: boolean,
    signal?: AbortSignal,
    token?: { epoch: number; signal: AbortSignal }
  ) {
    const session = connection.session.signal;
    const epoch = token?.epoch ?? aiEpoch;
    const clearSignal = token?.signal ?? aiAbort.signal;
    const owner = loadStoredJcourseKey()?.key;
    if (epoch !== aiEpoch || clearSignal.aborted) {
      throw new Error("AI 缓存已清理，本次生成已取消。");
    }
    if (!pack.reviewCount) throw new Error("这些课程还没有可供总结的评价。");
    const cfg = loadAiConfig();
    const key = await summaryKey(scope, versions, cfg);
    const fp = await contentFingerprint(versions);
    if (!force) {
      const cached = await storage.idbGet<AiSummaryRecord>(STORE_AI, key);
      if (cached) return { ...cached, scopeKey, contentFingerprint: cached.contentFingerprint ?? fp, fromCache: true, isStale: false };
    }
    const mergedSignal = signal ? AbortSignal.any([clearSignal, signal]) : clearSignal;
    const rec = await runBrowserOpenAiStream(requestId, key, scopeKey, fp, pack.markdown, pack.reviewCount, cfg, mergedSignal);
    session.throwIfAborted();
    if (epoch !== aiEpoch || clearSignal.aborted) {
      throw new Error("AI 缓存已清理，本次生成已取消。");
    }
    if (!owner || owner !== loadStoredJcourseKey()?.key) throw new Error("连接设置已更改，请重新生成。");
    await storage.idbPut(STORE_AI, key, rec);
    return rec;
  }

  async function runBrowserOpenAiStream(
    requestId: string,
    cacheKey: string,
    scopeKey: string,
    fingerprint: string,
    prompt: string,
    sampleCount: number,
    cfg: StoredAiConfig, signal?: AbortSignal
  ): Promise<AiSummaryRecord> {
    if (!cfg.aiPrivacyAccepted) {
      throw new Error("请先在「偏好设置 → AI 评价分析」中勾选允许将公开评价发送至 AI 服务商。");
    }
    const provider = cfg.providers[cfg.activeProvider];
    if (!provider?.apiKey.trim()) {
      throw new Error("未配置内置 AI 密钥，建议直接使用免费的「复制并打开 DeepSeek / 豆包」。");
    }
    const url = aiEndpoint(provider.baseUrl);
    if (provider.keyOrigin !== url.origin) {
      throw new Error("请在偏好设置中重新填写密钥，以确认使用该密钥的 AI 服务地址。");
    }
    const res = await fetch(url, {
      signal: AbortSignal.any([AbortSignal.timeout(60000), connection.session.signal, ...(signal ? [signal] : [])]),
      redirect: "error",
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${provider.apiKey.trim()}`,
      },
      body: JSON.stringify({
        model: provider.model,
        stream: false,
        messages: [
          {
            role: "system",
            content: "你是上海交通大学选课分析助手，请客观精炼地归纳课程真实评价，提醒仅供参考。",
          },
          { role: "user", content: prompt },
        ],
      }),
    });
    if (!res.ok) {
      throw new Error(`AI 服务返回错误 (${res.status})`);
    }
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const data = (await res.json()) as any;
    const message = data?.choices?.[0]?.message?.content;
    if (data?.error || typeof message !== "string" || !message.trim()) throw new Error("AI 服务未返回有效内容。");
    const content = message.trim();
    aiListeners.forEach((cb) => cb({ requestId, delta: content, done: true, error: null }));
    return {
      cacheKey,
      scopeKey,
      provider: provider.provider,
      model: provider.model,
      sampleCount,
      content,
      createdAt: nowIso(),
      fromCache: false,
      isStale: false,
      contentFingerprint: fingerprint,
    };
  }

  function onWebAiChunk(cb: (ev: AiChunkEvent) => void): () => void {
    aiListeners.add(cb);
    return () => aiListeners.delete(cb);
  }

  return { summarizePack, findCachedSummary, captureAiCacheToken, invalidateAiCache, onWebAiChunk };
}
