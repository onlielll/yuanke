import { echoesKey, publicFields } from "../../server/public-fields.mjs";

interface Env {
  JCOURSE_KEY?: string;
  ALLOWED_ORIGINS?: string;
  YUANKE_SNAPSHOT?: { get(key: string, type?: "text" | "json"): Promise<unknown> };
  ASSETS?: { fetch(request: Request): Promise<Response> };
}

interface ExecutionContext {
  waitUntil(promise: Promise<unknown>): void;
}

type Resource = "index" | "term" | "courses" | "course" | "reviews" | "teachers" | "teacher" | "teacherCourses";

interface Route {
  resource: Resource;
  id: string;
  upstream: URL;
  hours: number;
  query: readonly string[];
  jcourse: boolean;
}

const CATALOG = "https://geek.sjtu.edu.cn/course-plus-data/";
const JCOURSE = "https://course.sjtu.plus/api/";
const PAGINATION = ["page", "page_size"] as const;
const RULES: Array<{
  resource: Resource;
  path: RegExp;
  file: string;
  hours: number;
  query?: readonly string[];
  jcourse?: true;
}> = [
  { resource: "index", path: /^\/api\/catalog\/index$/, file: "lessonData_index.json", hours: 6 },
  {
    resource: "term",
    path: /^\/api\/catalog\/term\/([0-9]{4}-[0-9]{4})[-_]([123])$/,
    file: "lessonData_$1_$2.json",
    hours: 6,
  },
  {
    resource: "courses",
    path: /^\/api\/jcourse\/courses$/,
    file: "course/",
    hours: 12,
    query: ["q", "department", "categories", "order_by", ...PAGINATION],
    jcourse: true,
  },
  {
    resource: "course",
    path: /^\/api\/jcourse\/course\/([0-9]+)$/,
    file: "course/$1",
    hours: 24,
    jcourse: true,
  },
  {
    resource: "reviews",
    path: /^\/api\/jcourse\/course\/([0-9]+)\/reviews$/,
    file: "course/$1/review/",
    hours: 24,
    query: ["order_by", ...PAGINATION],
    jcourse: true,
  },
  {
    resource: "teachers",
    path: /^\/api\/jcourse\/teachers$/,
    file: "teacher/",
    hours: 24,
    query: ["q", ...PAGINATION],
    jcourse: true,
  },
  {
    resource: "teacher",
    path: /^\/api\/jcourse\/teacher\/([0-9]+)$/,
    file: "teacher/$1",
    hours: 24,
    jcourse: true,
  },
  {
    resource: "teacherCourses",
    path: /^\/api\/jcourse\/teacher\/([0-9]+)\/courses$/,
    file: "teacher/$1/course",
    hours: 24,
    query: ["order_by", ...PAGINATION],
    jcourse: true,
  },
];

function findRoute(path: string): Route | undefined {
  for (const rule of RULES) {
    const match = rule.path.exec(path);
    if (match) {
      return {
        resource: rule.resource,
        id: match.slice(1).join("_"),
        upstream: new URL(path.replace(rule.path, rule.file), rule.jcourse ? JCOURSE : CATALOG),
        hours: rule.hours,
        query: rule.query ?? [],
        jcourse: rule.jcourse === true,
      };
    }
  }
}

function error(status: number, message: string): Response {
  return Response.json({ ok: false, error: message }, { status });
}

function originHeader(request: Request, env: Env): string | null {
  const allowed = env.ALLOWED_ORIGINS?.trim();
  const origin = request.headers.get("Origin");
  if (!allowed || allowed === "*") return "*";
  return origin && allowed.split(",").some((entry) => entry.trim() === origin) ? origin : null;
}

function withCors(response: Response, origin: string | null): Response {
  const headers = new Headers(response.headers);
  headers.set("Cache-Control", "no-store");
  headers.set("Vary", "Origin");
  headers.set("Access-Control-Allow-Methods", "GET, OPTIONS");
  headers.set("Access-Control-Allow-Headers", "Content-Type");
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

function applyQuery(route: Route, query: URLSearchParams, key?: string): boolean {
  for (const [name, value] of query) {
    if (
      !route.query.includes(name) ||
      (name !== "categories" && route.upstream.searchParams.has(name)) ||
      !validQueryValue(name, value) ||
      (key && value.includes(key))
    ) {
      return false;
    }
    route.upstream.searchParams.append(name, value);
  }
  if (route.query.includes("page_size") && !route.upstream.searchParams.has("page_size")) {
    route.upstream.searchParams.set("page_size", "20");
  }
  route.upstream.searchParams.sort();
  return true;
}

async function fetchUpstream(url: URL, key?: string): Promise<Response> {
  const headers = new Headers({ Accept: "application/json" });
  if (key) headers.set("Authorization", `Bearer ${key}`);
  const options = { method: "GET", headers, redirect: "manual" } as const;
  const response = await fetch(url, options);

  // The review API also has a canonical URL without the trailing slash.
  if (url.pathname.endsWith("/review/") && (response.status === 307 || response.status === 308)) {
    const canonical = new URL(url);
    canonical.pathname = canonical.pathname.slice(0, -1);
    const location = response.headers.get("Location");
    if (location && new URL(location, url).href === canonical.href) {
      return fetch(canonical, options);
    }
  }
  return response;
}

async function proxy(url: URL, route: Route, key: string | undefined, ctx: ExecutionContext): Promise<Response> {
  const edge = (caches as CacheStorage & { default: Cache }).default;
  const cacheUrl = new URL(url.pathname, url.origin);
  cacheUrl.search = route.upstream.search;
  // Previous cache entries predate public-field projection.
  cacheUrl.searchParams.set("__proxy_version", "4");
  const cacheKey = new Request(cacheUrl, { method: "GET" });
  const cached = await edge.match(cacheKey).catch(() => undefined);
  if (cached) {
    const hit = new Response(cached.body, cached);
    hit.headers.set("X-Cache", "HIT");
    return hit;
  }

  let response: Response;
  try {
    const upstream = await fetchUpstream(route.upstream, key);
    if (upstream.status === 200 && !upstream.headers.get("content-type")?.toLowerCase().includes("application/json")) {
      response = error(503, "上游暂时触发安全校验，请稍后重试或使用桌面客户端");
    } else if (upstream.status === 200) {
      const body = await upstream.text();
      const parsed = JSON.parse(body);
      if (echoesKey(body, parsed, key)) return error(503, "暂时无法读取课程数据，请稍后再试");
      response = Response.json(publicFields(route.resource, parsed), {
        headers: {
          "Content-Type": "application/json; charset=utf-8",
          "Cache-Control": `public, max-age=${route.hours * 3600}`,
        },
      });
      ctx.waitUntil(edge.put(cacheKey, response.clone()).catch(() => undefined));
    } else {
      const status = upstream.status >= 400 && upstream.status <= 599 ? upstream.status : 502;
      response = error(status, "上游服务暂时无法提供数据");
      const retryAfter = upstream.headers.get("Retry-After");
      if (status === 429 && retryAfter && /^[0-9]{1,10}$/.test(retryAfter)) {
        response.headers.set("Retry-After", retryAfter);
      }
    }
  } catch (cause) {
    response = cause instanceof SyntaxError
      ? error(503, "上游响应不是有效 JSON，请稍后重试")
      : error(502, "无法连接上游服务");
  }
  response.headers.set("X-Cache", "MISS");
  return response;
}

type SnapshotKV = NonNullable<Env["YUANKE_SNAPSHOT"]>;
interface Teacher {
  id: number;
  name: string;
  tid?: string;
  code?: string;
  department?: string;
}
interface Course {
  id: number;
  code: string;
  name: string;
  department?: string;
  categories?: string[] | null;
  rating?: { score?: number; count?: number } | null;
  main_teacher?: Teacher | null;
}
interface CourseSnapshot {
  courses: Course[];
  byId: Map<number, Course>;
  teachers: Map<number, { teacher: Teacher; courses: Course[] }>;
}

const courseCache = new WeakMap<SnapshotKV, { expires: number; data: CourseSnapshot }>();
const courseRefreshes = new WeakMap<SnapshotKV, Promise<CourseSnapshot | null>>();
const kvHeaders = { "X-Cache": "KV-HIT" };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

async function readKV(env: Env, key: string, type: "text" | "json"): Promise<unknown> {
  try {
    return await env.YUANKE_SNAPSHOT?.get(key, type);
  } catch {
    return null;
  }
}

async function courseSnapshot(env: Env): Promise<CourseSnapshot | null> {
  const kv = env.YUANKE_SNAPSHOT;
  if (!kv) return null;
  const cached = courseCache.get(kv);
  if (cached && cached.expires > Date.now()) return cached.data;
  const pending = courseRefreshes.get(kv);
  if (pending) return pending;
  const refresh = loadCourseSnapshot(env).then(data => {
    if (data) courseCache.set(kv, { expires: Date.now() + 300_000, data });
    return data ?? cached?.data ?? null;
  }).finally(() => courseRefreshes.delete(kv));
  courseRefreshes.set(kv, refresh);
  return refresh;
}

async function loadCourseSnapshot(env: Env): Promise<CourseSnapshot | null> {
  const source = await readKV(env, "jcourse:courses:all", "json");
  if (env.JCOURSE_KEY && JSON.stringify(source)?.includes(env.JCOURSE_KEY)) return null;
  const rows = publicFields("courses", source);
  if (!Array.isArray(rows) || !rows.every((row): row is Course =>
    isRecord(row) && typeof row.id === "number" && typeof row.code === "string" &&
    typeof row.name === "string"
  )) return null;

  const data: CourseSnapshot = { courses: rows, byId: new Map(), teachers: new Map() };
  for (const course of rows) {
    data.byId.set(course.id, course);
    const teacher = course.main_teacher;
    if (!teacher || !Number.isSafeInteger(teacher.id)) continue;
    const group = data.teachers.get(teacher.id);
    if (group) group.courses.push(course);
    else data.teachers.set(teacher.id, { teacher, courses: [course] });
  }
  return data;
}

function paginate<T>(rows: T[], query: URLSearchParams): Response {
  const page = Number(query.get("page") ?? 1);
  const pageSize = Number(query.get("page_size") ?? 20);
  const start = (page - 1) * pageSize;
  return Response.json({
    items: rows.slice(start, start + pageSize), count: rows.length, total: rows.length,
    page, page_size: pageSize,
  }, { headers: kvHeaders });
}

function matches(q: string, ...fields: unknown[]): boolean {
  return !q || fields.some(field => typeof field === "string" && field.toLowerCase().includes(q));
}

function coursePage(rows: Course[], query: URLSearchParams): Response {
  const q = query.get("q")?.trim().toLowerCase() ?? "";
  const department = query.get("department");
  const categories = query.getAll("categories").filter(Boolean);
  const filtered = rows.filter(course =>
    matches(q, course.code, course.name, course.department, course.main_teacher?.name) &&
    (!department || department === course.department) &&
    (!categories.length || (Array.isArray(course.categories) && course.categories.some(category => categories.includes(category))))
  );
  switch (query.get("order_by")) {
    case "rating_score":
      filtered.sort((a, b) => (b.rating?.score ?? 0) - (a.rating?.score ?? 0) || a.id - b.id);
      break;
    case "-rating_score":
      filtered.sort((a, b) => (a.rating?.score ?? 0) - (b.rating?.score ?? 0) || a.id - b.id);
      break;
    case "rating_count":
      filtered.sort((a, b) => (b.rating?.count ?? 0) - (a.rating?.count ?? 0) || a.id - b.id);
      break;
    case "id":
      filtered.sort((a, b) => a.id - b.id);
      break;
    case null:
      if (q) {
        const exact = (course: Course) => Number(course.code.toLowerCase() === q || course.name.toLowerCase() === q);
        filtered.sort((a, b) => exact(b) - exact(a) || a.id - b.id);
      }
  }
  return paginate(filtered, query);
}

async function fromSnapshot(route: Route, env: Env): Promise<Response | null> {
  if (route.resource === "reviews") return null;
  if (route.resource === "index" || route.resource === "term") {
    const key = route.resource === "index" ? "catalog:index" : `catalog:term:${route.id}`;
    const body = await readKV(env, key, "text");
    if (typeof body !== "string") return null;
    try {
      const parsed = JSON.parse(body);
      if (echoesKey(body, parsed, env.JCOURSE_KEY)) return null;
      return Response.json(publicFields(route.resource, parsed), { headers: kvHeaders });
    } catch { return null; }
  }

  const data = await courseSnapshot(env);
  if (!data) return null;
  const query = route.upstream.searchParams;
  if (route.resource === "courses") return coursePage(data.courses, query);
  if (route.resource === "course") {
    const course = data.byId.get(Number(route.id));
    if (!course) return env.JCOURSE_KEY ? null : error(404, "快照中没有该课程");
    return Response.json(course, { headers: kvHeaders });
  }
  if (route.resource === "teachers") {
    const q = query.get("q")?.trim().toLowerCase() ?? "";
    const teachers = Array.from(data.teachers.values(), group => group.teacher)
      .filter(t => matches(q, t.name, t.tid, t.code, t.department));
    if (!teachers.length && q && env.JCOURSE_KEY) return null;
    return paginate(teachers, query);
  }
  const group = data.teachers.get(Number(route.id));
  if (!group) return env.JCOURSE_KEY ? null : error(404, "快照中没有该教师");
  if (route.resource === "teacherCourses") return coursePage(group.courses, query);
  return Response.json({ ...group.teacher, courses: group.courses }, { headers: kvHeaders });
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
  if (url.pathname === "/api/health") {
    const meta = await readKV(env, "meta", "json");
    return Response.json({
      ok: true,
      hasKey: Boolean(env.JCOURSE_KEY),
      hasSnapshot: Boolean(meta),
      snapshotUpdatedAt: isRecord(meta) ? meta.updatedAt ?? null : null,
      snapshotCourseCount: isRecord(meta) ? meta.courseCount ?? 0 : 0,
      mode: "cloudflare-worker",
    });
  }
  const route = findRoute(url.pathname);
  if (!route) {
    const invalidId = /^\/api\/(?:catalog\/term\/[^/]+|jcourse\/teacher\/[^/]+(?:\/courses)?|jcourse\/course\/[^/]+(?:\/reviews)?)$/
      .test(url.pathname);
    return invalidId ? error(400, "课程、教师或学期 ID 格式无效") : error(404, "接口不存在");
  }
  if (!applyQuery(route, url.searchParams, env.JCOURSE_KEY)) return error(400, "查询参数无效");

  if (route.resource === "course" && env.JCOURSE_KEY) {
    const detail = await proxy(url, route, env.JCOURSE_KEY, ctx);
    if (detail.ok) return detail;
    return await fromSnapshot(route, env) ?? detail;
  }
  const snapshot = await fromSnapshot(route, env);
  if (snapshot) return snapshot;
  if (route.jcourse && !env.JCOURSE_KEY) return error(503, "尚未配置 JCOURSE_KEY");
  return proxy(url, route, route.jcourse ? env.JCOURSE_KEY : undefined, ctx);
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
    return withCors(response, origin);
  },
};
