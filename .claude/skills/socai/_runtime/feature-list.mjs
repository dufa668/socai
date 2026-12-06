#!/usr/bin/env node
/**
 * feature-list — feature_list.json 契约校验（I7，mechanical-loop B1）。
 *
 * 执行单元从 Markdown 批次换成 JSON：initializer（B6）产出
 * `.socai/<slug>/feature_list.json`，写完先过本门，非 0 不得进 executor；
 * B3 socai-batch plan-next 也用同一 validator（initial:false，中途 passes:true 合法）。
 *
 * entry 契约：
 *   { id: ^[a-z0-9-]+$ 且唯一, title, steps:[≥1], test_cmd: 非空字符串,
 *     e2e_cmd?, risk: "low"|"high", paths?, depends_on?, whitelist?,
 *     spec_sync?: {specs:[…]} | {exempt:token}, contract?, artifact?, tags?,
 *     spec_path?, wave?: 正整数（计划期定的波次；同 wave 可并行，依赖须在更小 wave；无则运行时
 *     贪心回退）， passes:false, commit? }
 *   非 trivial entry（risk:high；diff 规模的 triviality 由 initializer 判断）：
 *   whitelist 与 spec_sync 必填——B3 verify 从 entry 合成 gate 参数（03）。
 *
 * errors（fail）：缺必填字段 / 类型错 / 重复 id / depends_on 引用不存在或有环 /
 *   初始文件含 passes:true（initializer 产出时）
 * warnings（不 fail）：test_cmd 为裸 npm test|pnpm test|cargo test|go test .
 *   （无路径/过滤器）→ TEST_CMD_BROAD:<id>
 *
 * 零依赖（node 内建）。CLI：
 *   node feature-list.mjs <file>
 *     exit 0 = ok（warnings 仍列 stderr）；exit 1 = errors 非空或文件不是合法 JSON；
 *     exit 2 = 缺参数 / 读文件失败
 *   node feature-list.mjs --table <file> [--wide]
 *     渲染人读表（# | id | risk | passes | deps | files | test_cmd | title）；只读不改文件。
 *     errors 非空 → stderr 逐条列 error、表照打（方便看哪条坏）、exit 1；ok → exit 0。
 */
import { readFileSync, realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const ID_RE = /^[a-z0-9-]+$/;

const TABLE_HEADER = '# | id | risk | passes | deps | files | test_cmd | title';
const WAVE_TABLE_HEADER = '# | wave | id | risk | passes | deps | files | test_cmd | title';

/** 裸测试命令（无路径/过滤器）→ 只警告不拒：initializer 应消除它（B6）。 */
const BROAD_TEST_CMDS = new Set(['npm test', 'pnpm test', 'cargo test', 'go test .']);

const OPTIONAL_STRINGS = ['e2e_cmd', 'contract', 'artifact', 'spec_path', 'commit'];
const OPTIONAL_STRING_ARRAYS = ['paths', 'whitelist', 'tags', 'depends_on'];

function isPlainObject(v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

function checkOptionalString(e, key, who, errors) {
  if (e[key] === undefined) return;
  if (typeof e[key] !== 'string' || !e[key].trim()) {
    errors.push(`${who}: 可选字段 ${key} 若填必须是非空字符串`);
  }
}

function checkOptionalStringArray(e, key, who, errors) {
  if (e[key] === undefined) return;
  if (!Array.isArray(e[key]) || e[key].length === 0 || !e[key].every((x) => typeof x === 'string' && x.trim())) {
    errors.push(`${who}: 可选字段 ${key} 若填必须是 ≥1 条非空字符串的数组`);
  }
}

/** DFS 找 depends_on 环，返回环路径（如 [a,b,c,a]）或 null；只报第一个环（确定性：按 entry 顺序）。 */
function findDependsOnCycle(order, depsOf) {
  const WHITE = 0;
  const GRAY = 1;
  const BLACK = 2;
  const color = new Map();
  const stack = [];
  let cycle = null;
  const dfs = (id) => {
    color.set(id, GRAY);
    stack.push(id);
    for (const dep of depsOf(id)) {
      if (cycle) return true;
      const c = color.get(dep) ?? WHITE;
      if (c === GRAY) {
        cycle = stack.slice(stack.indexOf(dep)).concat(dep);
        return true;
      }
      if (c === WHITE && dfs(dep)) return true;
    }
    stack.pop();
    color.set(id, BLACK);
    return false;
  };
  for (const id of order) {
    if ((color.get(id) ?? WHITE) === WHITE && dfs(id)) break;
  }
  return cycle;
}

/**
 * 校验 feature_list。
 * @param {unknown} obj 已 JSON.parse 的 feature_list
 * @param {{initial?: boolean}} opts initial=true（默认，initializer 产出）时 passes:true 报错；
 *   B3 plan-next 对中途列表传 initial:false（executor 翻 passes 合法，I8 只许改 passes/commit）
 * @returns {{ok: boolean, errors: string[], warnings: string[]}}
 */
export function validateFeatureList(obj, { initial = true } = {}) {
  const errors = [];
  const warnings = [];
  if (!Array.isArray(obj)) {
    errors.push(`顶层必须是数组，实际 ${obj === null ? 'null' : typeof obj}`);
    return { ok: false, errors, warnings };
  }

  const indexOf = new Map(); // 合法 id → 首个出现下标（查重复）
  const rawIds = new Set(); // 所有字符串 id（查 depends_on 引用，坏 id 自有报错不重复罚）
  const depEdges = new Map(); // id → depends_on 数组（查环）
  const idOrder = [];

  for (let i = 0; i < obj.length; i += 1) {
    const e = obj[i];
    const label = `entry[${i}]`;
    if (!isPlainObject(e)) {
      errors.push(`${label}: 必须是对象`);
      continue;
    }
    const id = typeof e.id === 'string' ? e.id.trim() : '';
    const who = id ? `${label} (id=${id})` : label;

    if (!id) errors.push(`${who}: 缺必填字段 id`);
    else if (!ID_RE.test(id)) errors.push(`${who}: id 必须匹配 ^[a-z0-9-]+$`);
    else if (indexOf.has(id)) errors.push(`${who}: 重复 id（与 entry[${indexOf.get(id)}] 冲突）`);
    else indexOf.set(id, i);

    if (typeof e.title !== 'string' || !e.title.trim()) errors.push(`${who}: 缺/空必填字段 title`);
    if (!Array.isArray(e.steps) || e.steps.length < 1 || !e.steps.every((s) => typeof s === 'string' && s.trim())) {
      errors.push(`${who}: steps 必须是 ≥1 条非空字符串的数组`);
    }
    if (typeof e.test_cmd !== 'string' || !e.test_cmd.trim()) {
      errors.push(`${who}: 缺/空必填字段 test_cmd（verify 要机械跑它，I7）`);
    } else if (BROAD_TEST_CMDS.has(e.test_cmd.trim())) {
      warnings.push(`TEST_CMD_BROAD:${id || label}`);
    }
    if (e.risk !== 'low' && e.risk !== 'high') errors.push(`${who}: risk 必须是 "low"|"high"`);
    if (typeof e.passes !== 'boolean') errors.push(`${who}: 缺必填字段 passes（boolean）`);
    else if (initial && e.passes) {
      errors.push(`${who}: 初始 feature_list 的 passes 必须是 false（翻 passes 是 executor 收工的事，I8）`);
    }

    for (const key of OPTIONAL_STRINGS) checkOptionalString(e, key, who, errors);
    for (const key of OPTIONAL_STRING_ARRAYS) checkOptionalStringArray(e, key, who, errors);
    if (e.wave !== undefined && (typeof e.wave !== 'number' || !Number.isInteger(e.wave) || e.wave < 1)) {
      errors.push(`${who}: 可选字段 wave 若填必须是 ≥1 的整数`);
    }

    if (e.spec_sync !== undefined) {
      const s = e.spec_sync;
      const hasSpecs = isPlainObject(s)
        && Array.isArray(s.specs) && s.specs.length > 0
        && s.specs.every((x) => typeof x === 'string' && x.trim());
      const hasExempt = isPlainObject(s) && typeof s.exempt === 'string' && !!s.exempt.trim();
      if (hasSpecs === hasExempt) {
        errors.push(`${who}: spec_sync 必须二选一：非空 {specs:[…]} 或 {exempt:token}`);
      }
      // 口径钉死（复盘 2026-12-02 §4）：check-spec-sync 只认 specs/ 前缀——initializer 把
      // plans/ 计划文档写进 specs，executor 侧结构性无解（tamper 对照锁死两份 JSON）。
      // 计划文档用 {exempt:token}，正式行为契约才进 specs/。
      if (hasSpecs) {
        const bad = s.specs.filter((x) => !String(x).trim().startsWith('specs/'));
        if (bad.length) {
          errors.push(`${who}: spec_sync.specs 只认 specs/ 前缀（plans/ 等计划文档走 {exempt:token}）: ${bad.join(', ')}`);
        }
      }
    }

    // 非 trivial（risk:high）必填 whitelist + spec_sync：B3 verify 从 entry 合成 gate 参数
    if (e.risk === 'high') {
      if (!Array.isArray(e.whitelist) || e.whitelist.length === 0) {
        errors.push(`${who}: risk:high（非 trivial）必须填 whitelist（B3 verify 从 entry 合成 gate 参数，I7）`);
      }
      if (e.spec_sync === undefined) {
        errors.push(`${who}: risk:high（非 trivial）必须填 spec_sync（I7）`);
      }
    }

    if (id && ID_RE.test(id) && !rawIds.has(id)) {
      rawIds.add(id);
      idOrder.push(id);
    }
    if (Array.isArray(e.depends_on)) depEdges.set(id, e.depends_on);
  }

  // depends_on 引用存在性
  for (const [id, deps] of depEdges) {
    const who = `entry[${indexOf.get(id) ?? '?'}] (id=${id})`;
    const seen = new Set();
    for (const ref of deps) {
      if (!rawIds.has(ref) && !seen.has(ref)) {
        errors.push(`${who}: depends_on 引用不存在的 id "${ref}"`);
        seen.add(ref);
      }
    }
  }

  // depends_on 环
  const cycle = findDependsOnCycle(idOrder, (id) => (depEdges.get(id) || []).filter((d) => rawIds.has(d)));
  if (cycle) errors.push(`depends_on 有环: ${cycle.join(' -> ')}`);

  // wave 一致性（计划期定波次，审的东西 == 跑的东西）。只在全部 entry 都填了合法 wave 时校验——
  // 部分entry 无 wave 是向后兼容形态（运行时贪心回退），此时三条全跳过。
  if (obj.length > 0 && obj.every((e) => isPlainObject(e) && typeof e.wave === 'number' && Number.isInteger(e.wave) && e.wave >= 1)) {
    checkWaves(obj, indexOf, depEdges, rawIds, errors);
  }

  return { ok: errors.length === 0, errors, warnings };
}

/** wave 三条一致性校验（前置条件：全部 entry 都有 ≥1 的整数 wave）。 */
function checkWaves(obj, indexOf, depEdges, rawIds, errors) {
  const waveOfId = (id) => {
    const i = indexOf.get(id);
    return i === undefined ? null : obj[i].wave;
  };

  // 1) wave 值集合必须是 1..max 连续
  const distinct = [...new Set(obj.map((e) => e.wave))].sort((a, b) => a - b);
  const max = distinct[distinct.length - 1];
  if (distinct.length !== max) {
    errors.push(`wave 不连续（须为 1..${max} 每波至少一个 entry，实际 ${distinct.join(',')}）`);
  }

  // 2) depends_on 引用的 entry 的 wave 须 < 自身（依赖先跑）
  for (const [id, deps] of depEdges) {
    const w = waveOfId(id);
    if (w === null) continue;
    const seen = new Set();
    for (const ref of deps) {
      const wd = waveOfId(ref);
      if (wd !== null && wd >= w && !seen.has(ref)) {
        errors.push(`entry[${indexOf.get(id)}] (id=${id}): wave 与 depends_on 冲突（依赖 ${ref} 在 wave ${wd}，不早于自身 wave ${w}）`);
        seen.add(ref);
      }
    }
  }

  // 3) 同 wave 两两 whitelist 无交集（任一方空 whitelist 视为相交——无法证明不相交就不许并行）
  const byWave = new Map();
  obj.forEach((e, i) => {
    if (!byWave.has(e.wave)) byWave.set(e.wave, []);
    byWave.get(e.wave).push(e);
  });
  for (const [w, members] of byWave) {
    for (let a = 0; a < members.length; a += 1) {
      for (let b = a + 1; b < members.length; b += 1) {
        const ea = members[a];
        const eb = members[b];
        const wa = Array.isArray(ea.whitelist) ? ea.whitelist : [];
        const wb = Array.isArray(eb.whitelist) ? eb.whitelist : [];
        const shared = wa.filter((p) => wb.includes(p));
        if (wa.length === 0 || wb.length === 0 || shared.length > 0) {
          const why = shared.length > 0 ? `共 ${shared.join(', ')}` : '一方 whitelist 为空视为相交';
          errors.push(`同 wave 白名单相交（wave ${w}: ${ea.id} × ${eb.id}，${why}）`);
        }
      }
    }
  }
}

const TITLE_MAX = 60; // --table 默认截断长度；--wide 不截

/** test_cmd 去表内噪音前缀："node --test " 与 "test-fixtures/"（只在开头匹配一次）。 */
function shortTestCmd(cmd) {
  let s = cmd;
  if (s.startsWith('node --test ')) s = s.slice('node --test '.length);
  if (s.startsWith('test-fixtures/')) s = s.slice('test-fixtures/'.length);
  return s;
}

/** --table 行渲染：只读展示，不假设 entry 合法（坏字段给空值，不抛）。wave=null 表示无 wave 列。 */
function renderRow(n, e, { wide, wave = null }) {
  const o = isPlainObject(e) ? e : {};
  const deps = Array.isArray(o.depends_on) && o.depends_on.length > 0 ? o.depends_on.join(',') : '-';
  const files = Array.isArray(o.whitelist) ? o.whitelist.length : 0;
  const title = typeof o.title === 'string' ? o.title : '';
  const shown = wide || title.length <= TITLE_MAX ? title : `${title.slice(0, TITLE_MAX)}…`;
  const waveCell = wave === null ? '' : `${wave} | `;
  return (
    `${n} | ${waveCell}${typeof o.id === 'string' ? o.id : ''} | ${typeof o.risk === 'string' ? o.risk : ''}`
    + ` | ${o.passes === true ? '[x]' : '[ ]'} | ${deps} | ${files}`
    + ` | ${shortTestCmd(typeof o.test_cmd === 'string' ? o.test_cmd : '')} | ${shown}`
  );
}

const isWave = (e) => isPlainObject(e) && typeof e.wave === 'number' && Number.isInteger(e.wave) && e.wave >= 1;

/** --table：全部 entry 有 wave → 按 wave 升序分组，每组一行组头（wave 号 / entry 数 / 并行）；否则现状。 */
function renderTable(data, { wide = false } = {}) {
  if (!Array.isArray(data)) return '';
  const grouped = data.length > 0 && data.every(isWave);
  if (!grouped) {
    const lines = [TABLE_HEADER];
    data.forEach((e, i) => lines.push(renderRow(i + 1, e, { wide })));
    return `${lines.join('\n')}\n`;
  }
  const lines = [WAVE_TABLE_HEADER];
  const order = data.map((_, i) => i).sort((a, b) => data[a].wave - data[b].wave || a - b);
  let prev = null;
  order.forEach((idx, pos) => {
    const w = data[idx].wave;
    if (w !== prev) {
      const count = data.filter((e) => e.wave === w).length;
      lines.push(`# wave ${w} · ${count} entries · 并行`);
      prev = w;
    }
    lines.push(renderRow(pos + 1, data[idx], { wide, wave: w }));
  });
  return `${lines.join('\n')}\n`;
}

/** CLI 入口（可测）：返回退出码，不直接 process.exit。 */
export function runCli(argv) {
  const table = argv[0] === '--table';
  const rest = table ? argv.slice(1) : argv;
  const wide = rest.includes('--wide');
  const file = rest.find((a) => a !== '--wide');
  if (!file) {
    process.stderr.write(table ? 'usage: node feature-list.mjs --table <file> [--wide]\n' : 'usage: node feature-list.mjs <file>\n');
    return 2;
  }
  let raw;
  try {
    raw = readFileSync(file, 'utf8');
  } catch (e) {
    process.stderr.write(`feature-list: 读文件失败 ${file}: ${e.message}\n`);
    return 2;
  }
  let data;
  try {
    data = JSON.parse(raw);
  } catch (e) {
    process.stderr.write(`feature-list: 不是合法 JSON: ${e.message}\n`);
    return 1;
  }
  if (table) {
    // initial:false：中途列表（executor 已翻 passes）是 --table 的常态输入
    const r = validateFeatureList(data, { initial: false });
    for (const msg of r.errors) process.stderr.write(`error: ${msg}\n`);
    for (const msg of r.warnings) process.stderr.write(`warning: ${msg}\n`);
    process.stdout.write(renderTable(data, { wide }));
    return r.ok ? 0 : 1;
  }
  const r = validateFeatureList(data);
  for (const msg of r.errors) process.stderr.write(`error: ${msg}\n`);
  for (const msg of r.warnings) process.stderr.write(`warning: ${msg}\n`);
  process.stderr.write(`feature-list: ${r.ok ? 'ok' : 'invalid'}（errors=${r.errors.length} warnings=${r.warnings.length}）\n`);
  return r.ok ? 0 : 1;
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
