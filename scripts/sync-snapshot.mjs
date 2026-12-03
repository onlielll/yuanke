import { createHash, randomUUID } from 'node:crypto';
import { promises as fs } from 'node:fs';
import path from 'node:path';

const catalogBase = 'https://geek.sjtu.edu.cn/course-plus-data';
const flags = new Set(process.argv.slice(2));
const dryRun = flags.has('--dry-run');
const stateFile = path.resolve(process.env.STATE_FILE || '.yuanke-sync-state.json');
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const sha256 = value => createHash('sha256').update(value).digest('hex');

class PeakWindow extends Error {}

function checkWindow() {
  const now = new Date();
  const minutes = ((now.getUTCHours() + 8) % 24) * 60 + now.getUTCMinutes();
  if (!flags.has('--force') && minutes >= 11 * 60 + 45 && minutes <= 12 * 60 + 25) {
    throw new PeakWindow();
  }
}

function required(name) {
  const value = process.env[name]?.trim();
  if (!value) throw new Error(`缺少环境变量 ${name}`);
  return value;
}

function retryDelay(header, attempt) {
  if (header && /^\d+$/.test(header)) return Number(header) * 1000;
  const date = header ? Date.parse(header) : NaN;
  return Number.isFinite(date) ? date - Date.now() : 1000 * 2 ** attempt;
}

async function requestJson(url, label, options = {}) {
  for (let attempt = 0; ; attempt++) {
    if (options.method !== 'PUT') checkWindow();
    let response;
    try {
      response = await fetch(url, {
        ...options, redirect: 'error', signal: AbortSignal.timeout(90_000),
      });
    } catch {
      throw new Error(`${label} 请求失败，请检查网络、重定向或超时`);
    }
    if (response.status === 429) {
      const delay = Math.max(250, retryDelay(response.headers.get('retry-after'), attempt));
      await response.body?.cancel();
      if (attempt >= 3 || delay > 2 ** 31 - 1) {
        throw new Error(`${label} 受到限流（HTTP 429），请稍后重新同步`);
      }
      console.log(`${label} 受到限流，${delay} ms 后重试`);
      await sleep(delay);
      continue;
    }
    let data;
    try {
      data = await response.json();
    } catch {
      throw new Error(`${label} 未返回有效 JSON（HTTP ${response.status}）`);
    }
    if (!response.ok) throw new Error(`${label} 请求失败（HTTP ${response.status}）`);
    return data;
  }
}

function pick(object, fields) {
  if (object == null) return object;
  return Object.fromEntries(fields.filter(key => Object.hasOwn(object, key)).map(key => [key, object[key]]));
}

async function fetchCourses(key) {
  const pageSize = 100;
  const courses = [];
  const ids = new Set();
  let expectedTotal;
  let totalPages = 1;
  for (let page = 1; page <= totalPages; page++) {
    if (page > 1) await sleep(250);
    const label = `jcourse 第 ${page} 页`;
    const data = await requestJson(
      `https://course.sjtu.plus/api/course/?page=${page}&page_size=${pageSize}&order_by=id`, label,
      { headers: { Authorization: `Bearer ${key}`, Accept: 'application/json' } },
    );
    if (!Array.isArray(data?.items) || data.items.length > pageSize ||
        !Number.isSafeInteger(data.total) || data.total < 0 ||
        (data.page != null && data.page !== page)) {
      throw new Error(`${label} 分页格式异常`);
    }
    if (page === 1) {
      expectedTotal = data.total;
      if (!expectedTotal) throw new Error('全校课程总数为零，已中止发布');
      totalPages = Math.ceil(expectedTotal / pageSize);
    }
    if (expectedTotal - data.total > expectedTotal * 0.05) {
      throw new Error(`${label} 课程总数从 ${expectedTotal} 降至 ${data.total}，已中止发布`);
    }
    if (page < totalPages && !data.items.length) {
      throw new Error(`${label} 非末页为空，已中止发布`);
    }
    for (const row of data.items) {
      if (!Number.isSafeInteger(row?.id) || ids.has(row.id) ||
          typeof row.code !== 'string' || typeof row.name !== 'string') {
        throw new Error(`${label} 存在重复或无效的课程记录`);
      }
      ids.add(row.id);
      courses.push({
        ...pick(row, ['id', 'code', 'name', 'credit', 'department', 'language', 'target_years', 'categories', 'last_semester']),
        main_teacher: pick(row.main_teacher, ['id', 'name', 'tid', 'code', 'department', 'title']),
        rating: pick(row.rating, ['count', 'avg', 'score', 'distribution']),
      });
    }
    if (courses.length > data.total) {
      throw new Error(`${label} 与课程总数不符，请重新同步`);
    }
    if (page % 30 === 0) console.log(`已拉取课程摘要 ${page}/${totalPages} 页...`);
  }
  const tolerance = Math.min(2, Math.floor(expectedTotal * 0.05));
  if (expectedTotal - courses.length > tolerance) {
    throw new Error(`预计 ${expectedTotal} 门课程，实际拉取 ${courses.length} 门，已中止发布`);
  }
  return courses;
}

async function readState(file) {
  let contents;
  try {
    contents = await fs.readFile(file, 'utf8');
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw new Error('无法读取同步状态文件');
  }
  try {
    return JSON.parse(contents);
  } catch {
    throw new Error('同步状态文件不是有效 JSON');
  }
}

async function writeState(file, data) {
  const temp = `${file}.${randomUUID()}.tmp`;
  await fs.mkdir(path.dirname(file), { recursive: true });
  try {
    await fs.writeFile(temp, JSON.stringify(data) + '\n', { mode: 0o600, flag: 'wx' });
    await fs.rename(temp, file);
  } finally {
    await fs.rm(temp, { force: true });
  }
}

async function main() {
  if ([...flags].some(flag => !['--dry-run', '--force'].includes(flag))) {
    throw new Error('支持的选项为 --dry-run 和 --force');
  }
  checkWindow();
  const key = required('JCOURSE_KEY');
  const account = dryRun ? process.env.CF_ACCOUNT_ID : required('CF_ACCOUNT_ID');
  const namespace = dryRun ? process.env.CF_KV_NAMESPACE_ID : required('CF_KV_NAMESPACE_ID');
  const token = dryRun ? null : required('CF_API_TOKEN');
  const target = account && namespace ? sha256(JSON.stringify([account, namespace])) : null;
  const state = await readState(stateFile);
  // 中断时，已尝试写入的键可能与上次成功发布的哈希不符。
  const pendingFile = stateFile + '.pending';
  const pending = await readState(pendingFile);
  const uncertain = new Set(pending && (!target || pending.target === target) ? pending.keys : []);
  const previous = state && (!target || state.target === target) ? state.hashes : {};

  const index = await requestJson(`${catalogBase}/lessonData_index.json`, 'Course+ 学期索引');
  if (!Array.isArray(index) || !index.length) throw new Error('Course+ 学期索引应为非空数组');
  let termId = '';
  let termUpdatedAt = '';
  for (const entry of index) {
    const id = `${entry?.year}_${entry?.semester}`;
    if (!/^\d{4}-\d{4}_[123]$/.test(id)) throw new Error('Course+ 学期编号无效');
    if (id > termId) {
      termId = id;
      termUpdatedAt = entry.updated_at ?? '';
    }
  }
  const lessons = await requestJson(`${catalogBase}/lessonData_${termId}.json`, `Course+ ${termId}`);
  if (!Array.isArray(lessons)) throw new Error('Course+ 学期开课数据应为数组');
  const courses = await fetchCourses(key);

  const hashes = {};
  const changes = new Map();
  for (const [name, value] of [
    ['catalog:term:' + termId, lessons], ['catalog:index', index], ['jcourse:courses:all', courses],
  ]) {
    const body = JSON.stringify(value);
    hashes[name] = sha256(body);
    if (hashes[name] !== previous?.[name] || uncertain.has(name)) changes.set(name, body);
  }
  console.log(`${termId} 学期，${courses.length} 门课程，${changes.size} 个数据键待上传`);
  if (dryRun || (!changes.size && !uncertain.size)) return;
  checkWindow();

  const base = `https://api.cloudflare.com/client/v4/accounts/${encodeURIComponent(account)}` +
    `/storage/kv/namespaces/${encodeURIComponent(namespace)}/values/`;
  async function put(name, body) {
    const result = await requestJson(base + encodeURIComponent(name), `KV ${name}`, {
      method: 'PUT', headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, body,
    });
    if (result?.success !== true) throw new Error(`Cloudflare 未确认写入 ${name}`);
  }

  await writeState(pendingFile, { target, keys: [...changes.keys()] });
  for (const [name, body] of changes) await put(name, body);
  const meta = { updatedAt: new Date().toISOString(), courseCount: courses.length, termId, termUpdatedAt };
  await put('meta', JSON.stringify(meta));
  await writeState(stateFile, { target, hashes });
  await fs.rm(pendingFile);
  console.log('KV 快照与本地状态已更新');
}

main().catch(error => {
  if (error instanceof PeakWindow) {
    console.log('北京时间 11:45–12:25 为抢场窗口，本次跳过');
  } else {
    console.error(error.message);
    process.exitCode = 1;
  }
});
