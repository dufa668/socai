#!/usr/bin/env node
/**
 * socai-batch — mechanical-loop B3：批循环机械记账（plan-next / verify）。零依赖 node 内建，不 spawn 任何 agent。
 *
 * 把「编排者 LLM 读协议做记账」换成脚本：选下一个 feature、跑 gate、判风险、写 schema:2 事件。
 * 决策永远在 stdout 单行 JSON 的 `next` 字段里（"next" | "review" | "fixer" | "none"），编排者只读它。
 *
 * 用法：
 *   node socai-batch.mjs plan-next --slug S [--cwd P]
 *     读 `.socai/S/feature_list.json`（B1 validator，initial:false）选第一条 passes:false 且
 *     depends_on 全 passes:true 的 entry；无 JSON 而 progress.md 有批次表 → Markdown 退路（债 #1）。
 *     只读，不写任何文件（prompt 文件是 B7 的事）。stdout 单行 JSON：
 *       {next:"<id>", source:"json"|"markdown", feature:{…}, remaining:N} / {next:"none", remaining:N}
 *
 *   node socai-batch.mjs verify --slug S --base <sha> --feature <id> [--batch N]
 *                               [--test-cmd "<cmd>"] [--gate-timeout 1200] [--cwd P]
 *     前置即 gate：tree_clean / wip_head（WIP、脏树不是 exit 2 死路，是 gate:<name> → fixer 吃封顶 3）。
 *     tamper 先于一切 eval（I8：对比 feature_list.orig.json，除 passes|commit 外字段）。
 *     从 entry 合成临时 spec `.socai/S/.verify/<id>.spec.md` 喂 lt-execute gate（I2：只调用不改 gate）。
 *     gate 目录解析：`$SOCAI_HOME/gates/` 优先；用仓内副本前 grep LT_DIFF_BASE（旧 vendored gate 对
 *     已 commit diff 假绿，lesson socai-whitelist-committed-diff），否则记 gate_skipped:<name> 跳过。
 *     is-high-risk exit 2 = gate 错误（fail）；>300 行为补充信号。
 *     决策 → 自己 append gate / fixer 事件（run-log.sh，schema:2，origin:"batch"，feature 走 --json payload）。
 *
 * 退出码：0 = 跑完（决策在 stdout JSON），2 = 用法错（不记事件），1 = 内部错误。
 */
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { validateFeatureList } from './.claude/skills/socai/_runtime/feature-list.mjs';

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));

const USAGE = [
  '用法: node socai-batch.mjs plan-next --slug S [--cwd P]',
  '      node socai-batch.mjs verify --slug S --base <sha> --feature <id> [--batch N]',
  '                                 [--test-cmd "<cmd>"] [--gate-timeout 1200] [--cwd P]',
].join('\n');

const TAIL_MAX = 20;

// ---------- 小工具 ----------

function defaultSocaiHome(env) {
  return env.SOCAI_HOME || path.join(env.HOME || '/root', '.local/share/socai');
}

function logRoot(env) {
  return env.SOCAI_LOG_ROOT || path.join(defaultSocaiHome(env), 'logs');
}

function git(args, cwd, env = process.env) {
  return spawnSync('git', args, { cwd, encoding: 'utf8', env });
}

/** tail 截断（≤TAIL_MAX 行，去尾空行）。 */
function tailLines(text, max = TAIL_MAX) {
  const lines = String(text || '').split('\n').map((l) => l.replace(/\s+$/, ''));
  while (lines.length && lines[lines.length - 1] === '') lines.pop();
  return lines.slice(-max);
}

/** 单行 JSON 写出（JSON.stringify 转义换行，stdout 恒单行可 parse）。 */
function writeJson(out, obj) {
  out.write(`${JSON.stringify(obj)}\n`);
}

// ---------- 参数解析 ----------

const FLAG_KEYS = new Set(['slug', 'base', 'feature', 'batch', 'test-cmd', 'gate-timeout', 'cwd']);

/** `--key value` 成对解析；未知 flag / 缺值 → 抛用法错。 */
export function parseFlags(rest) {
  const opts = {};
  for (let i = 0; i < rest.length; i += 2) {
    const key = rest[i];
    if (!key.startsWith('--') || !FLAG_KEYS.has(key.slice(2))) {
      throw new Error(`未知或缺值参数: ${key}`);
    }
    const val = rest[i + 1];
    if (val === undefined) throw new Error(`参数 ${key} 缺值`);
    opts[key.slice(2)] = val;
  }
  return opts;
}

// ---------- plan-next ----------

/** 选第一条 passes:false 且 depends_on 全 passes:true 的 entry（数组序，无则 null）。 */
export function selectNextEntry(entries) {
  const byId = new Map(entries.map((e) => [e.id, e]));
  for (const e of entries) {
    if (e.passes) continue;
    const deps = Array.isArray(e.depends_on) ? e.depends_on : [];
    if (deps.every((d) => byId.get(d)?.passes === true)) return e;
  }
  return null;
}

/** progress.md 批次表（债 #1 Markdown 退路）：`| B1 | 主题 | … |` 行，✅/✓/done 判 done。 */
export function parseBatchTable(text) {
  const rows = [];
  for (const rawLine of String(text || '').split('\n')) {
    const line = rawLine.trim();
    if (!line.startsWith('|') || !line.endsWith('|')) continue;
    const cells = line.slice(1, -1).split('|').map((c) => c.trim());
    if (!/^(B?\d+)$/i.test(cells[0] || '')) continue; // 表头 / 分隔行 / 非批次行
    const done = cells.slice(1).some((c) => /✅|✓|☑|\bdone\b/i.test(c));
    rows.push({ id: cells[0], title: cells[1] || '', done });
  }
  return rows;
}

function runPlanNext(opts, { env, out, err }) {
  if (!opts.slug) {
    err.write(`${USAGE}\nplan-next: 缺 --slug\n`);
    return 2;
  }
  const cwd = path.resolve(opts.cwd || process.cwd());
  const dir = path.join(cwd, '.socai', opts.slug);
  const flPath = path.join(dir, 'feature_list.json');

  if (existsSync(flPath)) {
    let data;
    try {
      data = JSON.parse(readFileSync(flPath, 'utf8'));
    } catch (e) {
      err.write(`plan-next: feature_list.json 不是合法 JSON: ${e.message}\n`);
      return 2;
    }
    const v = validateFeatureList(data, { initial: false });
    for (const msg of v.errors) err.write(`error: ${msg}\n`);
    for (const msg of v.warnings) err.write(`warning: ${msg}\n`);
    if (!v.ok) {
      err.write(`plan-next: feature_list.json 校验失败（errors=${v.errors.length}）\n`);
      return 2;
    }
    const remaining = data.filter((e) => e.passes === false).length;
    const next = selectNextEntry(data);
    if (!next) {
      writeJson(out, { next: 'none', source: 'json', remaining });
      return 0;
    }
    writeJson(out, { next: next.id, source: 'json', feature: next, remaining });
    return 0;
  }

  // 债 #1：B6 前旧 run / lt-plan 产物的 Markdown 批次表退路
  const progressPath = path.join(dir, 'progress.md');
  if (!existsSync(progressPath)) {
    err.write(`plan-next: 无 ${flPath} 且无 ${progressPath}（先跑 initializer / lt-plan）\n`);
    return 2;
  }
  const rows = parseBatchTable(readFileSync(progressPath, 'utf8'));
  if (rows.length === 0) {
    err.write(`plan-next: 无 feature_list.json 且 progress.md 无批次表\n`);
    return 2;
  }
  const pending = rows.filter((r) => !r.done);
  if (pending.length === 0) {
    writeJson(out, { next: 'none', source: 'markdown', remaining: 0 });
    return 0;
  }
  err.write(`⚠️ plan-next: feature_list.json 缺失，退回 progress.md 批次表（债 #1 TODO(socai-debt)，B6 后应消失）\n`);
  writeJson(out, {
    next: pending[0].id,
    source: 'markdown',
    feature: { id: pending[0].id, title: pending[0].title },
    remaining: pending.length,
  });
  return 0;
}

// ---------- verify：路径解析 ----------

/**
 * lt-execute gate 脚本解析（03 spec 修订③）：`$SOCAI_HOME/gates/` 优先；仓内 vendored 副本用前
 * 必须含 LT_DIFF_BASE（旧 gate 只看工作区，clean tree 假绿），否则 gate_skipped。
 * @returns {{path:string} | {skipped:string}} skipped 时带原因（'missing' | 'stale-no-LT_DIFF_BASE'）
 */
export function resolveGate(scriptName, cwd, env) {
  const home = path.join(defaultSocaiHome(env), 'gates', scriptName);
  if (existsSync(home)) return { path: home };
  const vendored = path.join(cwd, '.claude', 'skills', 'lt-execute', 'references', 'gates', scriptName);
  if (existsSync(vendored)) {
    if (readFileSync(vendored, 'utf8').includes('LT_DIFF_BASE')) return { path: vendored };
    return { skipped: `仓内副本 ${scriptName} 未实现 LT_DIFF_BASE（对已 commit diff 假绿）` };
  }
  return { skipped: `gate 脚本不存在（$SOCAI_HOME/gates 与仓内副本都缺）` };
}

/**
 * socai runtime 脚本解析（run-log.sh / is-high-risk.sh / check-source-contract.sh）：
 * 目标仓 vendored → 本仓（socai-batch.mjs 所在 repo，经 symlink 安装也成立）→ $SOCAI_HOME/runtime。
 */
export function resolveRuntime(scriptName, cwd, env) {
  const candidates = [
    path.join(cwd, '.claude', 'skills', 'socai', '_runtime', scriptName),
    path.join(SCRIPT_DIR, '.claude', 'skills', 'socai', '_runtime', scriptName),
    path.join(defaultSocaiHome(env), 'runtime', scriptName),
  ];
  return candidates.find((p) => existsSync(p)) || null;
}

// ---------- verify：tamper（I8） ----------

/** 对比 current 与 orig（按 id 对齐），除 passes|commit 外任何字段 diff → 问题清单。 */
export function tamperDiff(current, orig) {
  const issues = [];
  if (!Array.isArray(current) || !Array.isArray(orig)) return ['feature_list 顶层必须是数组'];
  const cur = new Map(current.map((e) => [e && e.id, e]));
  const base = new Map(orig.map((e) => [e && e.id, e]));
  for (const [id] of base) if (!cur.has(id)) issues.push(`entry 缺失: ${id}`);
  for (const [id] of cur) if (!base.has(id)) issues.push(`entry 新增: ${id}`);
  for (const [id, e] of cur) {
    const o = base.get(id);
    if (!o) continue;
    const keys = new Set([...Object.keys(e), ...Object.keys(o)]);
    for (const k of keys) {
      if (k === 'passes' || k === 'commit') continue; // I8：executor 只许翻 passes / 填 commit
      if (JSON.stringify(e[k]) !== JSON.stringify(o[k])) {
        issues.push(`${id}.${k}: 被改动（仅 passes|commit 许改）`);
      }
    }
  }
  return issues;
}

// ---------- verify：合成临时 spec（I2：喂参不是替代） ----------

export function synthesizeSpec(feature, entry, testCmd) {
  const e = entry || {};
  const head = [
    `# ${feature} — ${e.title || '（无 entry：Markdown/降级模式）'}`,
    '',
    `risk: ${e.risk || 'low'}`,
    `tags: ${(Array.isArray(e.tags) ? e.tags : []).join(', ')}`,
  ];
  if (e.artifact) head.push(`acceptance.artifact: ${e.artifact}`);
  if (e.contract === 'none') head.push('contract: none');
  else if (e.contract) head.push('contract:', e.contract);

  let specSync = '（未声明）';
  if (e.spec_sync && Array.isArray(e.spec_sync.specs)) {
    specSync = e.spec_sync.specs.map((s) => `- \`${s}\``).join('\n');
  } else if (e.spec_sync && e.spec_sync.exempt) {
    specSync = `N/A\nspec-sync: exempt=${e.spec_sync.exempt}`;
  }
  let whitelist = '（未声明）';
  if (Array.isArray(e.whitelist) && e.whitelist.length > 0) {
    whitelist = e.whitelist.map((w) => `- \`${w}\``).join('\n');
  }
  return [
    ...head,
    '',
    '## Spec（行为契约）',
    ...(Array.isArray(e.steps) && e.steps.length ? e.steps.map((s) => `- ${s}`) : ['- （无 entry）']),
    '',
    '## Test（先行）',
    `- \`${testCmd}\``,
    '',
    '## Spec 同步',
    specSync,
    '',
    '## 涉及文件白名单',
    whitelist,
    '',
  ].join('\n');
}

// ---------- verify：事件 ----------

function readRunId(env, slug) {
  try {
    return readFileSync(path.join(logRoot(env), 'current', slug), 'utf8').trim() || null;
  } catch {
    return null;
  }
}

/** attempts 真源 = jsonl：当前 run 已有 fixer 事件数（读不到 → 0）。 */
export function countFixerEvents(env, slug) {
  const runId = readRunId(env, slug);
  if (!runId) return 0;
  try {
    const lines = readFileSync(path.join(logRoot(env), 'runs', `${runId}.jsonl`), 'utf8').split('\n');
    return lines.filter((l) => {
      if (!l.trim()) return false;
      try { return JSON.parse(l).type === 'fixer'; } catch { return false; }
    }).length;
  } catch {
    return 0;
  }
}

function logEvent(type, payload, { slug, batch, cwd, env, err }) {
  const runLog = resolveRuntime('run-log.sh', cwd, env);
  if (!runLog) {
    err.write(`⚠️ run-log.sh 不可用（$SOCAI_HOME/runtime 与仓内副本都缺），${type} 事件未记\n`);
    return;
  }
  const args = ['event', '--slug', slug, '--type', type];
  if (batch !== undefined) args.push('--batch', batch);
  args.push('--json', JSON.stringify(payload));
  const r = spawnSync('bash', [runLog, ...args], { cwd, encoding: 'utf8', env });
  if (r.status !== 0) {
    err.write(`⚠️ run-log ${type} 事件失败: ${(r.stderr || '').trim() || `exit ${r.status}`}\n`);
  }
}

// ---------- verify：内置 gate ----------

/** porcelain 行 → 路径（剥状态列与引号；rename 取新路径）。 */
function porcelainPath(line) {
  let p = line.slice(3);
  const arrow = p.indexOf(' -> ');
  if (arrow >= 0) p = p.slice(arrow + 4);
  if (p.startsWith('"') && p.endsWith('"')) p = p.slice(1, -1);
  return p;
}

/** 工作区脏行（编排者自己的 .socai/ 脚手架不算——untracked 脚手架不是 executor 越权）。 */
function dirtyLines(cwd) {
  const r = git(['status', '--porcelain'], cwd);
  if (r.status !== 0) return null;
  return r.stdout.split('\n').filter((l) => l.trim() && !porcelainPath(l).startsWith('.socai/'));
}

/** base..HEAD 的 commit 列表（sha + subject + 是否治理 commit：只动 plans/ .socai/）。 */
function commitsSince(cwd, base) {
  const r = git(['log', '--format=%H%x09%s', `${base}..HEAD`], cwd);
  if (r.status !== 0) return null;
  return r.stdout.split('\n').filter((l) => l.trim()).map((line) => {
    const tab = line.indexOf('\t');
    const sha = line.slice(0, tab);
    const subject = line.slice(tab + 1);
    const files = (git(['diff-tree', '--no-commit-id', '--name-only', '-r', sha], cwd).stdout || '')
      .split('\n').filter(Boolean);
    const governance = files.length > 0 && files.every((f) => f.startsWith('plans/') || f.startsWith('.socai/'));
    return { sha, subject, governance };
  });
}

// ---------- verify 主流程 ----------

/**
 * verify：前置 gate → tamper → gate 序列 → diff cap → tree 复查 → is-high-risk → 决策 → 事件。
 * 返回退出码（0=跑完，2=用法错）。
 */
export async function runVerify(opts, { env, out, err }) {
  for (const k of ['slug', 'base', 'feature']) {
    if (!opts[k]) {
      err.write(`${USAGE}\nverify: 缺 --${k}\n`);
      return 2;
    }
  }
  const gateTimeout = Number(opts['gate-timeout'] !== undefined ? opts['gate-timeout'] : 1200);
  if (!Number.isFinite(gateTimeout) || gateTimeout <= 0) {
    err.write(`${USAGE}\nverify: --gate-timeout 须为正整数秒\n`);
    return 2;
  }
  const cwd = path.resolve(opts.cwd || process.cwd());
  const slugDir = path.join(cwd, '.socai', opts.slug);
  const flPath = path.join(slugDir, 'feature_list.json');
  const origPath = path.join(slugDir, 'feature_list.orig.json');

  // feature_list（可缺：B6 前 Markdown 降级；JSON 在而 feature 不在 → 用法错）
  let data = null;
  let entry = null;
  if (existsSync(flPath)) {
    try {
      data = JSON.parse(readFileSync(flPath, 'utf8'));
    } catch (e) {
      err.write(`verify: feature_list.json 不是合法 JSON: ${e.message}\n`);
      return 2;
    }
    if (Array.isArray(data)) entry = data.find((e) => e && e.id === opts.feature) || null;
    if (!entry) {
      err.write(`verify: feature "${opts.feature}" 不在 ${flPath}\n`);
      return 2;
    }
  }

  const headR = git(['rev-parse', 'HEAD'], cwd);
  if (headR.status !== 0 || !headR.stdout.trim()) {
    err.write(`verify: 非 git 仓或取 HEAD 失败: ${(headR.stderr || '').trim()}\n`);
    return 2;
  }
  const head = headR.stdout.trim();

  const gates = [];
  const warnings = [];
  let fail = null; // 首个失败 gate 的 name（fail-fast）
  let tamper = 'skipped_no_orig';

  const record = (g) => gates.push(g);
  const failGate = (name, exit, tail) => {
    record({ name, exit, ms: 0, tail: tailLines(tail) });
    fail = fail || name;
  };

  // --- 前置即 gate：tree_clean / wip_head（修订②：WIP/脏树不是 exit 2 死路） ---
  const dirty = dirtyLines(cwd);
  if (dirty === null) {
    err.write(`verify: git status 失败（非 git 仓？）\n`);
    return 2;
  }
  record({ name: 'tree_clean', exit: dirty.length === 0 ? 0 : 2, ms: 0, tail: dirty.slice(0, TAIL_MAX) });
  if (dirty.length > 0) fail = 'tree_clean';

  if (!fail) {
    const commits = commitsSince(cwd, opts.base);
    if (commits === null) {
      err.write(`verify: git log ${opts.base}..HEAD 失败（base 无效？）\n`);
      return 2;
    }
    record({ name: 'wip_head', exit: 0, ms: 0, tail: [] });
    for (const c of commits) {
      if (c.governance) continue; // 治理 commit（只动 plans/ .socai/）不卡 wip
      if (/^wip\(batch\):/.test(c.subject)) {
        gates[gates.length - 1] = {
          name: 'wip_head', exit: 2, ms: 0,
          tail: [`${c.sha.slice(0, 8)} ${c.subject}`],
        };
        fail = 'wip_head';
        break;
      }
    }
  }

  // --- test_cmd 来源：--test-cmd > entry.test_cmd（用法错不记事件） ---
  let testCmd = null;
  if (!fail) {
    testCmd = opts['test-cmd'] || (entry && typeof entry.test_cmd === 'string' ? entry.test_cmd : null);
    if (!testCmd) {
      err.write(`verify: NO_TEST_CMD（--test-cmd 与 entry.test_cmd 都缺）\n`);
      return 2;
    }
  }

  // --- tamper 先于一切 eval（I8） ---
  if (!fail) {
    if (!data) {
      tamper = 'skipped_no_orig';
      err.write(`⚠️ tamper: skipped_no_orig（feature_list.json 缺失，无基线可对比）\n`);
    } else if (!existsSync(origPath)) {
      tamper = 'skipped_no_orig';
      err.write(`⚠️ tamper: skipped_no_orig（feature_list.json 在而 feature_list.orig.json 缺，基线丢失）\n`);
      failGate('missing_orig', 1, 'JSON 已存在而 orig 缺 → 无法排除篡改（I8 基线必须留档）');
    } else {
      let orig = null;
      let parseErr = null;
      try {
        orig = JSON.parse(readFileSync(origPath, 'utf8'));
      } catch (e) {
        parseErr = e.message;
      }
      const issues = parseErr ? [`feature_list.orig.json 不是合法 JSON: ${parseErr}`] : tamperDiff(data, orig);
      if (issues.length > 0) {
        tamper = 'tampered';
        failGate('FEATURE_LIST_TAMPERED', 1, issues);
      } else {
        tamper = 'ok';
      }
    }
  }

  // --- gate 序列（合成临时 spec 喂参，I2） ---
  let synthSpecPath = null;
  if (!fail) {
    const verifyDir = path.join(slugDir, '.verify');
    mkdirSync(verifyDir, { recursive: true });
    synthSpecPath = path.join(verifyDir, `${opts.feature}.spec.md`);
    writeFileSync(synthSpecPath, synthesizeSpec(opts.feature, entry, testCmd));

    const runScriptGate = (name, scriptName, gateArgs) => {
      const res = resolveGate(scriptName, cwd, env);
      if (res.skipped) {
        err.write(`⚠️ gate_skipped:${name} — ${res.skipped}\n`);
        record({ name: `gate_skipped:${name}`, exit: 0, result: 'skipped', tail: [res.skipped] });
        return;
      }
      const t0 = Date.now();
      const r = spawnSync('bash', [res.path, ...gateArgs], {
        cwd, encoding: 'utf8', timeout: gateTimeout * 1000,
        env: { ...env, LT_DIFF_BASE: opts.base },
      });
      const g = {
        name,
        exit: r.status === null ? 1 : r.status,
        ms: Date.now() - t0,
        tail: tailLines(`${r.stdout || ''}\n${r.stderr || ''}${r.error ? `\n${r.error.message}` : ''}`),
      };
      if (r.status === null && r.error && (r.error.code === 'ETIMEDOUT' || /ETIMEDOUT/.test(String(r.error)))) {
        g.tail.push(`gate 超时（>${gateTimeout}s）`);
      }
      record(g);
      if (g.exit !== 0) fail = fail || name;
    };

    // 1. test-gate（永远跑：先行 test + FAIL_TO_PASS）
    runScriptGate('test_gate', 'check-test-gate.sh', [testCmd]);

    // 2. 合同门（entry.contract 声明了才跑）
    if (!fail && entry && entry.contract) {
      const sc = resolveRuntime('check-source-contract.sh', cwd, env);
      if (sc) {
        const t0 = Date.now();
        const r = spawnSync('bash', [sc, synthSpecPath, cwd], { cwd, encoding: 'utf8', timeout: gateTimeout * 1000 });
        record({
          name: 'source_contract',
          exit: r.status === null ? 1 : r.status,
          ms: Date.now() - t0,
          tail: tailLines(`${r.stdout || ''}\n${r.stderr || ''}`),
        });
        if ((r.status ?? 1) !== 0) fail = fail || 'source_contract';
      } else {
        err.write('⚠️ gate_skipped:source_contract — check-source-contract.sh 不可用\n');
        record({ name: 'gate_skipped:source_contract', exit: 0, result: 'skipped', tail: ['runtime 脚本缺失'] });
      }
    }

    // 3. hack-count（目标仓无扫描目录 → n/a 不算 fail）
    if (!fail) {
      if (!existsSync(path.join(cwd, 'apps')) && !existsSync(path.join(cwd, 'packages'))) {
        record({ name: 'hack_count', exit: 0, result: 'n/a', tail: ['目标仓无 apps/ packages/ 扫描目录'] });
      } else {
        runScriptGate('hack_count', 'check-hack-count.sh', [synthSpecPath]);
      }
    }

    // 4. spec-sync（specs/ 存在才跑；exempt 记 exempt）
    if (!fail) {
      if (!existsSync(path.join(cwd, 'specs'))) {
        record({ name: 'spec_sync', exit: 0, result: 'n/a', tail: ['目标仓无 specs/ 目录'] });
      } else {
        runScriptGate('spec_sync', 'check-spec-sync.sh', [synthSpecPath]);
        const g = gates[gates.length - 1];
        if (entry && entry.spec_sync && entry.spec_sync.exempt) g.result = 'exempt';
      }
    }

    // 5. file-whitelist（entry 声明了白名单才跑，否则 n/a + warn——低风险 entry 白名单可缺）
    if (!fail) {
      if (!entry || !Array.isArray(entry.whitelist) || entry.whitelist.length === 0) {
        err.write('⚠️ file_whitelist: n/a（entry 未声明 whitelist，无法机械圈范围）\n');
        record({ name: 'file_whitelist', exit: 0, result: 'n/a', tail: ['entry.whitelist 未声明'] });
      } else {
        runScriptGate('file_whitelist', 'check-file-whitelist.sh', [synthSpecPath]);
      }
    }

    // 6. contract-change（CONTRACT_DIR 存在才跑——B2 删 contract 泛词的前提）
    if (!fail) {
      const contractDir = env.CONTRACT_DIR || 'packages/shared/contracts';
      if (existsSync(path.join(cwd, contractDir))) {
        runScriptGate('contract_change', 'check-contract-change.sh', [synthSpecPath]);
      } else {
        record({ name: 'contract_change', exit: 0, result: 'n/a', tail: [`无 ${contractDir}`] });
      }
    }
  }

  // --- diff cap（只观测） ---
  const numstat = git(['diff', '--numstat', `${opts.base}..HEAD`], cwd);
  const rows = (numstat.stdout || '').split('\n').filter((l) => l.trim());
  const lines = rows.reduce((sum, row) => {
    const [a, d] = row.split('\t');
    return sum + (/^\d+$/.test(a) ? Number(a) : 0) + (/^\d+$/.test(d) ? Number(d) : 0);
  }, 0);
  const files = rows.length;
  if (lines > 400 || files > 8) {
    warnings.push(`DIFF_TOO_LARGE（${lines} 行 / ${files} 文件，cap 400 行 / 8 文件）`);
    err.write(`⚠️ ${warnings[warnings.length - 1]}\n`);
  }

  // --- tree 复查（test-gate 的 cp 恢复无校验） ---
  if (!fail) {
    const dirty2 = dirtyLines(cwd) || [];
    if (dirty2.length > 0) {
      failGate('TREE_NOT_RESTORED', 1, dirty2);
    }
  }

  // --- is-high-risk（exit 2 = gate 错误；>300 行补充信号） ---
  const risk = { high: false, lines, files };
  if (!fail) {
    const ihr = resolveRuntime('is-high-risk.sh', cwd, env);
    if (!ihr) {
      err.write('⚠️ is-high-risk.sh 不可用，风险判定降级为低风险\n');
    } else {
      const r = spawnSync('bash', [ihr, opts.base, 'HEAD', '--explain'], { cwd, encoding: 'utf8', timeout: 60_000 });
      if (r.status === 0) {
        risk.high = true;
        const m = /(^|\n)rule=(\S+)/.exec(r.stdout || '');
        if (m) risk.rule = m[2];
      } else if (r.status === 2) {
        failGate('is_high_risk', 2, `is-high-risk exit 2（gate 错误）:\n${r.stdout || ''}\n${r.stderr || ''}`);
      } // exit 1 = 低风险
    }
    if (!fail && lines > 300) risk.high = true;
  }

  // --- 决策 + 事件 ---
  let next;
  let reason;
  let attempts;
  if (fail) {
    next = 'fixer';
    reason = `gate:${fail}`;
    attempts = countFixerEvents(env, opts.slug) + 1; // 真源 = jsonl
  } else if (risk.high) {
    next = 'review';
  } else {
    next = 'next';
  }

  const failCount = gates.filter((g) => g.exit !== 0).length;
  const gatePayload = {
    schema: 2,
    origin: 'batch',
    feature: opts.feature,
    head,
    exit: fail ? 1 : 0,
    fail: failCount,
    gates,
    risk,
    tamper,
    next,
    ...(reason ? { reason } : {}),
    ...(attempts !== undefined ? { attempts } : {}),
  };
  logEvent('gate', gatePayload, { slug: opts.slug, batch: opts.batch, cwd, env, err });
  if (next === 'fixer') {
    logEvent('fixer', {
      schema: 2, origin: 'batch', feature: opts.feature, reason, attempts,
    }, { slug: opts.slug, batch: opts.batch, cwd, env, err });
  }

  // --- 输出：stderr 摘要 ≤15 行 + stdout 单行 JSON ---
  const summary = [
    `verify ${opts.feature} base=${opts.base.slice(0, 8)} head=${head.slice(0, 8)} → next:${next}${reason ? ` (${reason})` : ''}`,
    `tamper:${tamper} risk:${risk.high ? 'high' : 'low'}${risk.rule ? ` rule=${risk.rule}` : ''} diff:${lines}行/${files}文件`,
    ...gates.map((g) => `  ${g.exit === 0 ? '✓' : '✗'} ${g.name} exit=${g.exit}${g.result ? ` (${g.result})` : ''} ${g.ms !== undefined ? `${g.ms}ms` : ''}`),
    ...warnings.map((w) => `  ⚠️ ${w}`),
  ].slice(0, 15);
  for (const line of summary) err.write(`${line}\n`);

  writeJson(out, {
    next,
    ...(reason ? { reason } : {}),
    ...(attempts !== undefined ? { attempts } : {}),
    risk,
    tamper,
    head,
    feature: opts.feature,
    ...(opts.batch !== undefined ? { batch: Number(opts.batch) || opts.batch } : {}),
    gates,
    ...(warnings.length ? { warnings } : {}),
    ...(next === 'review' ? { delta_base: opts.base } : {}),
  });
  return 0;
}

// ---------- main ----------

/**
 * 主入口。返回退出码（不直接 process.exit，便于单测）。
 * @param {string[]} argv 默认 process.argv.slice(2)
 * @param {{env?:object, stdout?:object, stderr?:object}} hooks 测试注入
 */
export async function main(argv = process.argv.slice(2), hooks = {}) {
  const env = hooks.env || process.env;
  const out = hooks.stdout || process.stdout;
  const err = hooks.stderr || process.stderr;

  const [cmd, ...rest] = argv;
  if (cmd !== 'plan-next' && cmd !== 'verify') {
    err.write(`${USAGE}\n`);
    return 2;
  }
  let opts;
  try {
    opts = parseFlags(rest);
  } catch (e) {
    err.write(`${USAGE}\n${e.message}\n`);
    return 2;
  }
  if (cmd === 'plan-next') return runPlanNext(opts, { env, out, err });
  return runVerify(opts, { env, out, err });
}

// realpathSync 沿 socai-call.mjs:392 模式：经 symlink 调用（~/.local/bin/socai-batch）时
// argv[1] 是软链路径、import.meta.url 已被 node 解到真实路径，不等会让 main 静默不跑。
const isMain = (() => {
  try {
    return process.argv[1] && fileURLToPath(import.meta.url) === realpathSync(process.argv[1]);
  } catch {
    return false;
  }
})();
if (isMain) {
  main().then((code) => process.exit(code)).catch((e) => {
    console.error(`[socai-batch] 未捕获: ${e.stack || e.message}`);
    process.exit(1);
  });
}
