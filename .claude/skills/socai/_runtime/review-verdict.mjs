#!/usr/bin/env node
/**
 * review-verdict — review 结论的结构化解析契约（I6，mechanical-loop B1）。
 *
 * reviewer / `socai-call diff-review --format=json` 的报告末尾以 ```socai-verdict JSON 围栏收尾；
 * 本模块把它机械解析成 {ok, verdict, blocker[], concern[], nit[], topics[], warnings[]}，供
 * B3 socai-batch verify / B4a review-done 消费（B1 定义契约；消费决策由 B4a review-done 实现）。
 *
 * finding 结构：{id, severity, file, line, title, unsure?:bool, fix?:string, evidence?:string}
 *   concern 桶额外带 disposition（B4a I5）：reviewer 判 fix-now|accept|defer；
 *   parser 只做归一化与枚举校验——缺省 → defer + warning no-disposition:<id>，
 *   非法值 → defer + warning invalid-disposition:<id>（永不触发 fixer，消费在 review-done）。
 * 顶层可选 topics: [字符串]（review 弱点主题词，review-done 直写事件时截 ≤5）。
 *
 * 容错解析顺序（先命中先赢；一个候选解析成功即返回）：
 *   1. ```socai-verdict 围栏
 *   2. ```json 围栏
 *   3. 裸 JSON 对象（须含 blocker 键，防把普通 JSON 行当 verdict）
 *   4. 全部失败 → {ok:false, reason}
 *
 * severity 白名单（I6）：['security','data-loss','crash','acceptance']
 *   - blocker 项 severity 不在白名单 → 移入 concern + warning `downgraded:<id>`
 *   - concern/nit 项 severity === 'security' → 无条件升入 blocker + warning `upgraded:<id>`
 *   - verdict 字段与数组不一致（如 verdict:APPROVE 但 blocker 非空）→ 以数组为准
 *     （blocker.length>0 ⇒ CONCERNS）+ warning；verdict 字段缺失 → 由数组推导
 *
 * 零依赖（node 内建）。CLI：
 *   node review-verdict.mjs <file>
 *     stdout = 解析结果 JSON；exit 0 = ok:true；exit 2 = ok:false（含缺参数/读文件失败）
 */
import { readFileSync, realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

/** I6：blocker 允许的 severity 全集（顺序即 reviewer.md 的排序）。 */
export const SEVERITY_WHITELIST = ['security', 'data-loss', 'crash', 'acceptance'];

function isPlainObject(v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

/** 取正文中指定 tag 的围栏体（```tag\n…```），大小写不敏感，可多段。 */
function fenceBodies(text, tag) {
  const re = new RegExp('```[ \\t]*' + tag + '[ \\t]*\\r?\\n?([\\s\\S]*?)```', 'gi');
  return [...String(text).matchAll(re)].map((m) => m[1]);
}

/**
 * 裸 JSON 对象候选：扫描括号平衡（跳过字符串/转义）的 {...} 子串，按出现顺序。
 * prose 里的孤立引号/花括号（表格、代码片段）不产生候选或候选 parse 失败被跳过。
 */
function bareJsonObjects(text) {
  const t = String(text);
  const out = [];
  let start = -1;
  let depth = 0;
  let inStr = false;
  let esc = false;
  for (let i = 0; i < t.length; i += 1) {
    const ch = t[i];
    if (inStr) {
      if (esc) esc = false;
      else if (ch === '\\') esc = true;
      else if (ch === '"') inStr = false;
      continue;
    }
    if (ch === '"') {
      if (depth > 0) inStr = true;
      continue;
    }
    if (ch === '{') {
      if (depth === 0) start = i;
      depth += 1;
      continue;
    }
    if (ch === '}') {
      if (depth > 0) {
        depth -= 1;
        if (depth === 0 && start >= 0) {
          out.push(t.slice(start, i + 1));
          start = -1;
        }
      }
    }
  }
  return out;
}

/** finding 归一化：只保留契约字段；缺 id 合成 <bucket首字母><序号> 并记 warning。 */
function normalizeFinding(item, bucket, index, warnings) {
  if (!isPlainObject(item)) {
    warnings.push(`invalid-finding:${bucket}[${index}]`);
    return null;
  }
  let id = typeof item.id === 'string' && item.id.trim() ? item.id.trim() : '';
  if (!id) {
    id = `${bucket[0]}${index + 1}`;
    warnings.push(`no-id:${bucket}[${index}]`);
  }
  const f = {
    id,
    severity: typeof item.severity === 'string' ? item.severity.trim().toLowerCase() : '',
    file: typeof item.file === 'string' ? item.file : '',
    line: Number.isFinite(item.line) ? item.line : null,
    title: typeof item.title === 'string' ? item.title : '',
  };
  if (item.unsure === true) f.unsure = true;
  // 可选 fix/evidence（crew-v6 实证：blocker 带可执行修法降 fixer 转译成本）。缺省不注入键（旧 verdict 字节级兼容）
  if (typeof item.fix === 'string' && item.fix.trim()) f.fix = item.fix.trim();
  if (typeof item.evidence === 'string' && item.evidence.trim()) f.evidence = item.evidence.trim();
  // disposition 只在 concern 桶保留（B4a：blocker 不进 carry，不需要 disposition）
  if (bucket === 'concern' && typeof item.disposition === 'string' && item.disposition.trim()) {
    f.disposition = item.disposition.trim().toLowerCase();
  }
  return f;
}

/** 把已解析的 verdict 对象按 I6 归一化（白名单升降级 + verdict 以数组为准）。 */
function normalizeVerdict(obj) {
  const warnings = [];
  const buckets = {};
  for (const key of ['blocker', 'concern', 'nit']) {
    const raw = obj[key];
    if (raw === undefined || raw === null) buckets[key] = [];
    else if (Array.isArray(raw)) buckets[key] = raw;
    else {
      buckets[key] = [];
      warnings.push(`non-array:${key}`);
    }
  }

  const parsed = {};
  for (const key of ['blocker', 'concern', 'nit']) {
    parsed[key] = [];
    buckets[key].forEach((item, i) => {
      const f = normalizeFinding(item, key, i, warnings);
      if (f) parsed[key].push(f);
    });
  }

  // 降级：blocker severity 不在白名单 → concern
  const blocker = [];
  const downgraded = [];
  for (const f of parsed.blocker) {
    if (SEVERITY_WHITELIST.includes(f.severity)) blocker.push(f);
    else {
      downgraded.push(f);
      warnings.push(`downgraded:${f.id}`);
    }
  }

  // 升级：concern/nit 的 security 无条件入 blocker（快照遍历，防升降级互相重入）
  const concern = [];
  const nit = [];
  const upgraded = [];
  for (const f of parsed.concern) {
    if (f.severity === 'security') {
      upgraded.push(f);
      warnings.push(`upgraded:${f.id}`);
    } else concern.push(f);
  }
  for (const f of parsed.nit) {
    if (f.severity === 'security') {
      upgraded.push(f);
      warnings.push(`upgraded:${f.id}`);
    } else nit.push(f);
  }

  const finalBlocker = [...blocker, ...upgraded];

  // 取证式约束（spike 2026-12-03）：blocker 既无 evidence 也无 fix → 记 no-evidence:<id> 警示。
  // 只警示不降级——裸标题真捕获（如 GPT-5.5 逮的「生产未传 --slug」blocker 只有 title+file:line）
  // 不能误杀；警示供 review-done/编排者核对 theater 型 blocker（言之凿凿无证据）。
  for (const f of finalBlocker) {
    if (!f.evidence && !f.fix) warnings.push(`no-evidence:${f.id}`);
  }

  const computed = finalBlocker.length > 0 ? 'CONCERNS' : 'APPROVE';
  const declared = typeof obj.verdict === 'string' ? obj.verdict.trim().toUpperCase() : '';
  if (declared && declared !== 'APPROVE' && declared !== 'CONCERNS') {
    warnings.push(`verdict-unknown:${obj.verdict.trim()}`);
  } else if (declared && declared !== computed) {
    warnings.push(`verdict-mismatch:${declared}->${computed}`);
  }

  // disposition 枚举校验（B4a I5）：只对最终 concern 桶（含降级项）；缺省/非法 → defer + warning
  const DISPOSITIONS = new Set(['fix-now', 'accept', 'defer']);
  const finalConcern = [...downgraded, ...concern];
  for (const f of finalConcern) {
    if (!f.disposition) {
      f.disposition = 'defer';
      warnings.push(`no-disposition:${f.id}`);
    } else if (!DISPOSITIONS.has(f.disposition)) {
      f.disposition = 'defer';
      warnings.push(`invalid-disposition:${f.id}`);
    }
  }

  // 顶层可选 topics（review 弱点主题词，review-done 写事件时截 ≤5；reviewer 未给时由消费方派生）
  const topics = Array.isArray(obj.topics)
    ? obj.topics.filter((x) => typeof x === 'string' && x.trim()).map((x) => x.trim())
    : [];

  return {
    ok: true,
    verdict: computed,
    blocker: finalBlocker,
    concern: finalConcern,
    nit,
    topics,
    warnings,
  };
}

/**
 * 解析 review 文本为 verdict。失败返回 {ok:false, reason}，不抛错。
 * @param {string} text review 报告全文（prose + 可选围栏/裸 JSON）
 */
export function parseReviewVerdict(text) {
  const t = String(text ?? '');
  const candidates = [
    ...fenceBodies(t, 'socai-verdict').map((body) => ({ source: 'fence:socai-verdict', body })),
    ...fenceBodies(t, 'json').map((body) => ({ source: 'fence:json', body })),
    ...bareJsonObjects(t).map((body) => ({ source: 'bare', body })),
  ];
  let lastError = '';
  for (const c of candidates) {
    let obj;
    try {
      obj = JSON.parse(c.body);
    } catch (e) {
      lastError = `${c.source}: invalid JSON (${e.message})`;
      continue;
    }
    if (!isPlainObject(obj)) {
      lastError = `${c.source}: not a JSON object`;
      continue;
    }
    if (!('blocker' in obj)) {
      lastError = `${c.source}: missing "blocker" key`;
      continue;
    }
    return normalizeVerdict(obj);
  }
  if (lastError) {
    return { ok: false, reason: `no valid verdict JSON found; last error ${lastError}` };
  }
  return { ok: false, reason: 'no ```socai-verdict / ```json fence or bare verdict JSON found' };
}

/** CLI 入口（可测）：返回退出码，不直接 process.exit。 */
export function runCli(argv) {
  const file = argv[0];
  if (!file) {
    process.stderr.write('usage: node review-verdict.mjs <file>\n');
    return 2;
  }
  let raw;
  try {
    raw = readFileSync(file, 'utf8');
  } catch (e) {
    process.stderr.write(`review-verdict: 读文件失败 ${file}: ${e.message}\n`);
    return 2;
  }
  const r = parseReviewVerdict(raw);
  process.stdout.write(`${JSON.stringify(r, null, 2)}\n`);
  if (!r.ok) process.stderr.write(`review-verdict: 解析失败: ${r.reason}\n`);
  return r.ok ? 0 : 2;
}

// realpathSync：经 symlink 调用时 argv[1] 是软链路径、import.meta.url 是真实路径（同 socai-call.mjs:363）。
const isMain = (() => {
  try {
    return process.argv[1] && fileURLToPath(import.meta.url) === realpathSync(process.argv[1]);
  } catch {
    return false;
  }
})();
if (isMain) process.exit(runCli(process.argv.slice(2)));
