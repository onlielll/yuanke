import { echoesKey, publicFields } from "../../server/public-fields.mjs";

interface Env {
  ALLOWED_ORIGINS?: string;
  YUANKE_SNAPSHOT?: { get(key: string, type: "text"): Promise<unknown> };
  ASSETS?: { fetch(request: Request): Promise<Response> };
}

interface ExecutionContext {
  waitUntil(promise: Promise<unknown>): void;
}

const CATALOG = "https://geek.sjtu.edu.cn/course-plus-data/";
const JCOURSE = "https://course.sjtu.plus/api/";
const PAGINATION = ["page", "page_size"] as const;

const communityRoutes: Array<{ path: RegExp; upstream: string; query?: readonly string[] }> = [
  { path: /^courses$/, upstream: "course/", query: ["q", "department", "categories", "order_by", ...PAGINATION] },
  { path: /^course\/([0-9]+)$/, upstream: "course/$1" },
  { path: /^course\/([0-9]+)\/reviews$/, upstream: "course/$1/review/", query: ["order_by", ...PAGINATION] },
  { path: /^course\/([0-9]+)\/trend$/, upstream: "course/$1/review/trend" },
  { path: /^teachers$/, upstream: "teacher/", query: ["q", ...PAGINATION] },
  { path: /^teacher\/([0-9]+)$/, upstream: "teacher/$1" },
  { path: /^teacher\/([0-9]+)\/courses$/, upstream: "teacher/$1/course", query: ["order_by", ...PAGINATION] },
  { path: /^me$/, upstream: "auth/me" },
];

function error(status: number, message: string): Response {
  return Response.json({ ok: false, error: message }, { status });
}

function originHeader(request: Request, env: Env): string | null {
  const allowed = env.ALLOWED_ORIGINS?.trim();
  const origin = request.headers.get("Origin");
  if (!allowed || allowed === "*") return "*";
  return origin && allowed.split(",").some((entry) => entry.trim() === origin) ? origin : null;
}

function withCors(response: Response, origin: string | null, allowPublicCache = false): Response {
  const headers = new Headers(response.headers);
  if (!allowPublicCache || response.status !== 200 || !headers.get("Cache-Control")?.startsWith("public")) {
    headers.set("Cache-Control", "no-store");
  }
  headers.set("Vary", "Origin");
  headers.set("Access-Control-Allow-Methods", "GET, OPTIONS");
  headers.set("Access-Control-Allow-Headers", "Content-Type, X-Jcourse-Key");
  headers.set("Access-Control-Expose-Headers", "X-Cache, Retry-After");
  if (origin) headers.set("Access-Control-Allow-Origin", origin);
  return new Response(response.body, { status: response.status, headers });
}

function validQueryValue(name: string, value: string): boolean {
  if (value.length > 200 || /[\u0000-\u001f\u007f]/.test(value)) return false;
  switch (name) {
    case "page":
    case "page_size": {
      const number = Number(value);
      const max = name === "page_size" ? 100 : Number.MAX_SAFE_INTEGER;
      return /^[0-9]+$/.test(value) && number >= 1 && number <= max;
    }
    case "order_by":
      return value === "" || /^-?[a-zA-Z][a-zA-Z0-9_]{0,63}$/.test(value);
    default:
      return true;
  }
}

function applyQuery(upstream: URL, allowed: readonly string[], query: URLSearchParams, key: string): boolean {
  for (const [name, value] of query) {
    if (
      !allowed.includes(name) ||
      (name !== "categories" && upstream.searchParams.has(name)) ||
      !validQueryValue(name, value) ||
      value.includes(key)
    ) {
      return false;
    }
    upstream.searchParams.append(name, value);
  }
  if (allowed.includes("page_size") && !upstream.searchParams.has("page_size")) {
    upstream.searchParams.set("page_size", "20");
  }
  upstream.searchParams.sort();
  return true;
}

function retryHeaders(upstream: Response, key?: string): Headers {
  const headers = new Headers();
  const delay = upstream.headers.get("Retry-After");
  if (upstream.status === 429 && delay && /^[0-9]{1,10}$/.test(delay) && !(key && delay.includes(key))) {
    headers.set("Retry-After", delay);
  }
  return headers;
}

function upstreamError(upstream: Response, key?: string): Response {
  const status = upstream.status >= 400 && upstream.status <= 599 ? upstream.status : 502;
  return Response.json({ ok: false, error: "上游服务暂时无法提供数据" }, { status, headers: retryHeaders(upstream, key) });
}

async function community(request: Request, url: URL, signal: AbortSignal): Promise<Response> {
  const key = request.headers.get("X-Jcourse-Key")?.trim();
  if (!key) return error(401, "请先在偏好设置中填写你的选课社区 API Key");
  const path = url.pathname.slice("/api/jcourse/".length);
  const rule = communityRoutes.find(rule => rule.path.test(path));
  if (!rule) {
    return /^(?:course|teacher)\/[^/]+(?:\/(?:reviews|trend|courses))?$/.test(path)
      ? error(400, "课程或教师 ID 格式无效") : error(404, "接口不存在");
  }
  const upstream = new URL(path.replace(rule.path, rule.upstream), JCOURSE);
  if (!applyQuery(upstream, rule.query ?? [], url.searchParams, key)) return error(400, "查询参数无效");

  const options = {
    signal,
    method: "GET", redirect: "manual", cache: "no-store",
    headers: new Headers({ Accept: "application/json", Authorization: `Bearer ${key}` }),
  } as const;
  try {
    let response = await fetch(upstream, options);
    if (upstream.pathname.endsWith("/review/") && (response.status === 307 || response.status === 308)) {
      // Only the canonical spelling of the same review URL may receive the credential.
      const canonical = new URL(upstream);
      canonical.pathname = canonical.pathname.slice(0, -1);
      const location = response.headers.get("Location");
      if (location && new URL(location, upstream).href === canonical.href) {
        await response.body?.cancel();
        response = await fetch(canonical, options);
      }
    }
    if (response.status === 204 || response.status === 205) return new Response(null, { status: response.status });
    if (response.status >= 300 && response.status < 400) return error(502, "上游返回意外重定向");
    if (!response.headers.get("Content-Type")?.toLowerCase().includes("application/json")) {
      return response.ok ? error(503, "上游响应不是有效 JSON，请稍后重试") : upstreamError(response, key);
    }
    const body = await response.text();
    if (echoesKey(body, JSON.parse(body), key)) return error(502, "暂时无法读取课程数据，请稍后再试");
    const headers = retryHeaders(response, key);
    headers.set("Content-Type", "application/json; charset=utf-8");
    return new Response(body, { status: response.status, headers });
  } catch (cause) {
    if (signal.aborted) return error(504, "服务响应较慢，请稍后再试");
    return cause instanceof SyntaxError
      ? error(503, "上游响应不是有效 JSON，请稍后重试")
      : error(502, "无法连接上游服务");
  }
}

async function catalog(url: URL, env: Env, ctx: ExecutionContext, signal: AbortSignal): Promise<Response> {
  const isIndex = url.pathname === "/api/catalog/index";
  const term = /^\/api\/catalog\/term\/([0-9]{4}-[0-9]{4})[-_]([123])$/.exec(url.pathname);
  if (!isIndex && !term) {
    return /^\/api\/catalog\/term\/[^/]+$/.test(url.pathname)
      ? error(400, "学期 ID 格式无效") : error(404, "接口不存在");
  }
  if (url.search) return error(400, "查询参数无效");
  const id = term ? term[1] + "_" + term[2] : "index";
  const resource = isIndex ? "index" : "term";
  const edge = typeof caches !== "undefined" ? (caches as CacheStorage & { default?: Cache }).default : undefined;
  const cacheUrl = new URL(url);
  cacheUrl.searchParams.set("__proxy_version", "5");
  const cacheKey = new Request(cacheUrl);
  const cached = await edge?.match(cacheKey).catch(() => undefined);
  if (cached) {
    const response = new Response(cached.body, cached);
    response.headers.set("X-Cache", "HIT");
    return response;
  }
  try {
    const snapshot = await env.YUANKE_SNAPSHOT?.get(isIndex ? "catalog:index" : "catalog:term:" + id, "text");
    if (typeof snapshot === "string") {
      const response = Response.json(publicFields(resource, JSON.parse(snapshot)), {
        headers: { "Cache-Control": "public, max-age=3600, stale-while-revalidate=86400", "X-Cache": "KV-HIT" },
      });
      if (edge && typeof ctx?.waitUntil === "function") {
        ctx.waitUntil(edge.put(cacheKey, response.clone()).catch(() => undefined));
      }
      return response;
    }
  } catch { /* Fetch the public catalog if the snapshot is unavailable. */ }

  try {
    const upstream = await fetch(new URL(`lessonData_${id}.json`, CATALOG), {
      headers: { Accept: "application/json" }, redirect: "manual", signal,
    });
    if (upstream.status !== 200) return upstreamError(upstream);
    if (!upstream.headers.get("content-type")?.toLowerCase().includes("application/json")) {
      return error(503, "上游暂时触发安全校验，请稍后重试或使用桌面客户端");
    }
    const response = Response.json(publicFields(resource, await upstream.json()), {
      headers: { "Cache-Control": "public, max-age=21600", "X-Cache": "MISS" },
    });
    if (edge && typeof ctx?.waitUntil === "function") {
      ctx.waitUntil(edge.put(cacheKey, response.clone()).catch(() => undefined));
    }
    return response;
  } catch (cause) {
    if (signal.aborted) return error(504, "服务响应较慢，请稍后再试");
    return cause instanceof SyntaxError
      ? error(503, "上游响应不是有效 JSON，请稍后重试")
      : error(502, "无法连接上游服务");
  }
}

async function handle(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
  if (request.method === "OPTIONS") {
    const method = request.headers.get("Access-Control-Request-Method");
    if (method && method !== "GET" && method !== "OPTIONS") {
      return error(405, "只支持 GET 和 OPTIONS");
    }
    return new Response(null, { status: 204, headers: { "Access-Control-Max-Age": "600" } });
  }
  if (request.method !== "GET") {
    const response = error(405, "只支持 GET 和 OPTIONS");
    response.headers.set("Allow", "GET, OPTIONS");
    return response;
  }

  const url = new URL(request.url);
  if (url.pathname === "/api/health") return Response.json({ ok: true, mode: "cloudflare-worker-byok", byokOnly: true });
  const controller = new AbortController();
  const abort = () => controller.abort();
  if (request.signal.aborted) abort();
  else request.signal.addEventListener("abort", abort, { once: true });
  const deadline = setTimeout(abort, 8000);
  try {
    if (url.pathname.startsWith("/api/jcourse/")) return await community(request, url, controller.signal);
    if (url.pathname.startsWith("/api/catalog/")) return await catalog(url, env, ctx, controller.signal);
    return error(404, "接口不存在");
  } finally {
    clearTimeout(deadline);
    request.signal.removeEventListener("abort", abort);
  }
}

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const url = new URL(request.url);
    if (!url.pathname.startsWith("/api/") && env.ASSETS) {
      return env.ASSETS.fetch(request);
    }
    const origin = originHeader(request, env);
    const response = !origin && request.headers.has("Origin")
      ? error(403, "此来源不在允许列表中")
      : await handle(request, env, ctx);
    const isPublicCatalog = request.method === "GET" && url.pathname.startsWith("/api/catalog/");
    return withCors(response, origin, isPublicCatalog);
  },
};
