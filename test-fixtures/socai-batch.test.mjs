// socai-batch.test.mjs — mechanical-loop B3: `plan-next` + `verify`（机械 gate / risk / tamper / 决策 / schema:2 事件）
// 跑法：node --test test-fixtures/socai-batch.test.mjs
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.join(here, '..');
const BATCH = path.join(root, 'socai-batch.mjs');
const RUN_LOG = path.join(root, '.claude/skills/socai/_runtime/run-log.sh');
const REAL_GATES = path.join(root, '.claude/skills/lt-execute/references/gates');
const SKILL_PATH = path.join(root, '.claude/skills/socai/SKILL.md');
const ORCH_SPEC_PATH = path.join(root, 'specs/socai/orchestration.spec.md');

const GIT_CFG = ['-c', 'user.email=t@t', '-c', 'user.name=t', '-c', 'commit.gpgsign=false'];

function git(dir, args) {
  return spawnSync('git', [...GIT_CFG, ...args], { cwd: dir, encoding: 'utf8' });
}

function runBatch(args, { cwd, env = {} } = {}) {
  return spawnSync(process.execPath, [BATCH, ...args], {
    cwd,
    encoding: 'utf8',
    env: { ...process.env, ...env },
    timeout: 120_000,
    maxBuffer: 16 * 1024 * 1024,
  });
}

function mkTmp(prefix) {
  return mkdtempSync(path.join(tmpdir(), prefix));
}

/** 目录快照（相对路径 + 大小），验「不写任何文件」。 */
function snapDir(d) {
  const out = [];
  const walk = (p, rel) => {
    for (const f of readdirSync(p, { withFileTypes: true })) {
      const rr = rel ? `${rel}/${f.name}` : f.name;
      if (f.isDirectory()) walk(path.join(p, f.name), rr);
      else out.push(`${rr}:${statSync(path.join(p, f.name)).size}`);
    }
  };
  walk(d, '');
  return out.sort().join('|');
}

/** fake $SOCAI_HOME：gates/ 下放可控 gate 脚本（缺的脚本 → 走仓内副本/gate_skipped 路径）。 */
function mkFakeHome(gates = {}) {
  const home = mkTmp('socai-batch-home-');
  mkdirSync(path.join(home, 'gates'), { recursive: true });
  for (const [name, content] of Object.entries(gates)) {
    const p = path.join(home, 'gates', name);
    writeFileSync(p, content);
    chmodSync(p, 0o755);
  }
  return home;
}

const GREEN = '#!/usr/bin/env bash\necho "gate: green"\nexit 0\n';
const greenTestGate = GREEN;

function startRun(logRoot, slug) {
  return execFileSync('bash', [RUN_LOG, 'start', '--slug', slug, '--target-repo', logRoot], {
    encoding: 'utf8',
    env: { ...process.env, SOCAI_LOG_ROOT: logRoot },
  }).trim();
}

function readEvents(logRoot, runId) {
  return readFileSync(path.join(logRoot, 'runs', `${runId}.jsonl`), 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((l) => JSON.parse(l));
}

/** 红→绿仓：check.js 断言 answer===42；base 版 0（红）、HEAD 版 42（绿）——喂真 check-test-gate 的 FAIL_TO_PASS。
 *  extraIgnore：追加进 base 版 .gitignore（fixture 里 untracked 的 vendored gate/runtime 副本不算脏树）。 */
function mkRedGreenRepo({ extraIgnore = '' } = {}) {
  const dir = mkTmp('socai-batch-rg-');
  git(dir, ['init', '-q']);
  writeFileSync(path.join(dir, '.gitignore'), `.socai/\n${extraIgnore}`);
  writeFileSync(
    path.join(dir, 'check.js'),
    "const { answer } = require('./app/feature.js');\n"
      + "if (answer !== 42) { console.error('answer !== 42: ' + answer); process.exit(1); }\n"
      + "console.log('answer ok');\n",
  );
  mkdirSync(path.join(dir, 'app'), { recursive: true });
  writeFileSync(path.join(dir, 'app', 'feature.js'), 'module.exports = { answer: 0 };\n');
  git(dir, ['add', '-A']);
  git(dir, ['commit', '-q', '-m', 'base']);
  const base = git(dir, ['rev-parse', 'HEAD']).stdout.trim();
  writeFileSync(path.join(dir, 'app', 'feature.js'), 'module.exports = { answer: 42 };\n');
  git(dir, ['add', '-A']);
  git(dir, ['commit', '-q', '-m', 'feat: answer 42']);
  return { dir, base };
}

const ENTRY = {
  id: 'fix-answer',
  title: 'answer=42',
  steps: ['改 app/feature.js：answer 0→42'],
  test_cmd: 'node check.js',
  risk: 'low',
  whitelist: ['app/feature.js'],
  spec_sync: { exempt: 'tooling' },
  contract: 'none',
  tags: ['smoke'],
  passes: false,
};

function writeFeatureList(dir, slug, { entries = [ENTRY], orig = null, mutate = null } = {}) {
  const sdir = path.join(dir, '.socai', slug);
  mkdirSync(sdir, { recursive: true });
  const cur = structuredClone(entries);
  if (mutate) mutate(cur);
  writeFileSync(path.join(sdir, 'feature_list.json'), JSON.stringify(cur, null, 2));
  if (orig !== null) writeFileSync(path.join(sdir, 'feature_list.orig.json'), JSON.stringify(orig, null, 2));
}

// ---------- plan-next ----------

test('plan-next: 选第一条 passes:false 且 depends_on 全 passes:true；只读不写任何文件', () => {
  const dir = mkTmp('socai-batch-pn-');
  mkdirSync(path.join(dir, '.socai', 's1'), { recursive: true });
  const base = { title: 'T', steps: ['s'], test_cmd: 'true', risk: 'low' };
  writeFileSync(path.join(dir, '.socai', 's1', 'feature_list.json'), JSON.stringify([
    { id: 'a', ...base, passes: true },
    { id: 'b', ...base, depends_on: ['a'], passes: false },
    { id: 'c', ...base, passes: false },
  ]));
  const before = snapDir(dir);
  try {
    const r = runBatch(['plan-next', '--slug', 's1', '--cwd', dir]);
    assert.equal(r.status, 0, r.stderr);
    assert.equal(r.stdout.trimEnd().split('\n').length, 1, 'stdout 必须单行可 JSON.parse');
    const j = JSON.parse(r.stdout);
    assert.equal(j.next, 'b');
    assert.equal(j.source, 'json');
    assert.equal(j.remaining, 2);
    assert.equal(j.feature.id, 'b');
    assert.deepEqual(j.feature.depends_on, ['a']);
    assert.equal(snapDir(dir), before, 'plan-next 不得写任何文件');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('plan-next: 依赖未满足的 entry 跳过，选拓扑上可做的下一条', () => {
  const dir = mkTmp('socai-batch-pn-');
  mkdirSync(path.join(dir, '.socai', 's2'), { recursive: true });
  const base = { title: 'T', steps: ['s'], test_cmd: 'true', risk: 'low' };
  writeFileSync(path.join(dir, '.socai', 's2', 'feature_list.json'), JSON.stringify([
    { id: 'x', ...base, depends_on: ['y'], passes: false },
    { id: 'y', ...base, passes: false },
    { id: 'z', ...base, depends_on: ['y'], passes: false },
  ]));
  try {
    const r = runBatch(['plan-next', '--slug', 's2', '--cwd', dir]);
    assert.equal(r.status, 0, r.stderr);
    const j = JSON.parse(r.stdout);
    assert.equal(j.next, 'y');
    assert.equal(j.remaining, 3);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('plan-next: 全部完成 → {next:"none", remaining:0}', () => {
  const dir = mkTmp('socai-batch-pn-');
  mkdirSync(path.join(dir, '.socai', 's3'), { recursive: true });
  const base = { title: 'T', steps: ['s'], test_cmd: 'true', risk: 'low', passes: true };
  writeFileSync(path.join(dir, '.socai', 's3', 'feature_list.json'), JSON.stringify([
    { id: 'a', ...base },
    { id: 'b', ...base },
  ]));
  try {
    const r = runBatch(['plan-next', '--slug', 's3', '--cwd', dir]);
    assert.equal(r.status, 0, r.stderr);
    const j = JSON.parse(r.stdout);
    assert.equal(j.next, 'none');
    assert.equal(j.remaining, 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('plan-next: 无 JSON 而 progress.md 有批次表 → Markdown 退路 + stderr warn', () => {
  const dir = mkTmp('socai-batch-pn-');
  mkdirSync(path.join(dir, '.socai', 's4'), { recursive: true });
  writeFileSync(path.join(dir, '.socai', 's4', 'progress.md'), [
    '# progress', '',
    '| 批次 | 主题 | 状态 |',
    '|------|------|------|',
    '| B1 | alpha | ✅ |',
    '| B2 | beta |  |',
    '| B3 | gamma | done |',
    '',
  ].join('\n'));
  try {
    const r = runBatch(['plan-next', '--slug', 's4', '--cwd', dir]);
    assert.equal(r.status, 0, r.stderr);
    const j = JSON.parse(r.stdout);
    assert.equal(j.source, 'markdown');
    assert.equal(j.next, 'B2');
    assert.equal(j.remaining, 1);
    assert.match(r.stderr, /退回|markdown/, '债 #1 退路须 stderr warn');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('plan-next: 非法 feature_list（validator 非 ok）/ 坏 JSON / 无输入 → exit 2', () => {
  const dir = mkTmp('socai-batch-pn-');
  mkdirSync(path.join(dir, '.socai', 's5'), { recursive: true });
  writeFileSync(path.join(dir, '.socai', 's5', 'feature_list.json'), JSON.stringify([
    { id: 'a', title: 'T', steps: ['s'], test_cmd: 'true', risk: 'low', passes: false },
    { id: 'a', title: 'T2', steps: ['s'], test_cmd: 'true', risk: 'low', passes: false },
  ]));
  try {
    const dup = runBatch(['plan-next', '--slug', 's5', '--cwd', dir]);
    assert.equal(dup.status, 2);
    assert.match(dup.stderr, /error:/);
    assert.equal(dup.stdout, '');

    writeFileSync(path.join(dir, '.socai', 's5', 'feature_list.json'), 'not json at all');
    const bad = runBatch(['plan-next', '--slug', 's5', '--cwd', dir]);
    assert.equal(bad.status, 2);
    assert.match(bad.stderr, /合法 JSON/);

    const none = runBatch(['plan-next', '--slug', 'no-such', '--cwd', dir]);
    assert.equal(none.status, 2);
    assert.match(none.stderr, /feature_list\.json/);

    assert.equal(runBatch(['plan-next', '--cwd', dir]).status, 2, '缺 --slug 是用法错');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ---------- verify ----------

test('verify: 全绿低风险（真 gate + FAIL_TO_PASS）→ next:next + 事件 schema:2/head/feature', () => {
  const { dir, base } = mkRedGreenRepo();
  writeFeatureList(dir, 'run1', {
    orig: [ENTRY],
    mutate: (es) => { es[0].passes = true; es[0].commit = 'deadbeef'; },
  });
  const logRoot = mkTmp('socai-batch-log-');
  const runId = startRun(logRoot, 'run1');
  const home = mkTmp('socai-batch-home-');
  cpSync(REAL_GATES, path.join(home, 'gates'), { recursive: true });
  try {
    const r = runBatch(
      ['verify', '--slug', 'run1', '--base', base, '--feature', 'fix-answer', '--batch', '2', '--gate-timeout', '60'],
      { cwd: dir, env: { SOCAI_LOG_ROOT: logRoot, SOCAI_HOME: home } },
    );
    assert.equal(r.status, 0, r.stderr);
    assert.equal(r.stdout.trimEnd().split('\n').length, 1, 'stdout 必须单行可 JSON.parse');
    const j = JSON.parse(r.stdout);
    assert.equal(j.next, 'next');
    assert.equal(j.tamper, 'ok', 'passes/commit 翻转不算篡改（I8）');
    assert.equal(j.risk.high, false);
    assert.equal(j.feature, 'fix-answer');
    assert.equal(j.batch, 2);
    const tg = j.gates.find((g) => g.name === 'test_gate');
    assert.equal(tg.exit, 0, JSON.stringify(tg));
    assert.match(tg.tail.join('\n'), /FAIL_TO_PASS/, '真 test gate 须过 FAIL_TO_PASS');
    assert.ok(j.gates.find((g) => g.name === 'file_whitelist' && g.exit === 0));
    assert.ok(j.gates.find((g) => g.name === 'source_contract' && g.exit === 0), 'contract: none → 合同门跑且绿');
    assert.ok(j.gates.find((g) => g.name === 'hack_count' && g.result === 'n/a'));
    assert.ok(j.gates.find((g) => g.name === 'spec_sync' && g.result === 'n/a'));

    const gate = readEvents(logRoot, runId).filter((e) => e.type === 'gate').pop();
    assert.equal(gate.schema, 2);
    assert.equal(gate.origin, 'batch');
    assert.equal(gate.feature, 'fix-answer', 'feature 走 --json payload');
    assert.equal(gate.head, git(dir, ['rev-parse', 'HEAD']).stdout.trim(), '事件带 head sha');
    assert.equal(gate.exit, 0);
    assert.equal(gate.batch, '2');
    assert.equal(gate.next, 'next');
  } finally {
    rmSync(dir, { recursive: true, force: true });
    rmSync(logRoot, { recursive: true, force: true });
    rmSync(home, { recursive: true, force: true });
  }
});

test('verify: 目标仓 specs/ 存在 → spec-sync 真跑（真 gate + LT_DIFF_BASE）', () => {
  const dir = mkTmp('socai-batch-ss-');
  git(dir, ['init', '-q']);
  writeFileSync(path.join(dir, '.gitignore'), '.socai/\n');
  writeFileSync(
    path.join(dir, 'check.js'),
    "const { answer } = require('./app/feature.js');\n"
      + "if (answer !== 42) { console.error('answer !== 42'); process.exit(1); }\n",
  );
  mkdirSync(path.join(dir, 'app'), { recursive: true });
  writeFileSync(path.join(dir, 'app', 'feature.js'), 'module.exports = { answer: 0 };\n');
  mkdirSync(path.join(dir, 'specs'), { recursive: true });
  writeFileSync(path.join(dir, 'specs', 'README.md'), '# specs\n');
  git(dir, ['add', '-A']);
  git(dir, ['commit', '-q', '-m', 'base']);
  const base = git(dir, ['rev-parse', 'HEAD']).stdout.trim();
  writeFileSync(path.join(dir, 'app', 'feature.js'), 'module.exports = { answer: 42 };\n');
  writeFileSync(path.join(dir, 'specs', 'foo.spec.md'), '# foo\n');
  git(dir, ['add', '-A']);
  git(dir, ['commit', '-q', '-m', 'feat: answer 42 + sync spec']);
  const logRoot = mkTmp('socai-batch-log-');
  const home = mkTmp('socai-batch-home-');
  cpSync(REAL_GATES, path.join(home, 'gates'), { recursive: true });
  const entryWith = (specSync) => [
    { ...ENTRY, whitelist: ['app/feature.js', 'specs/foo.spec.md'], spec_sync: specSync },
  ];
  try {
    // 声明的 spec 在 diff 里 → 真 spec-sync 绿
    writeFeatureList(dir, 'ss1', {
      entries: entryWith({ specs: ['specs/foo.spec.md'] }),
      orig: entryWith({ specs: ['specs/foo.spec.md'] }),
    });
    const ok = runBatch(
      ['verify', '--slug', 'ss1', '--base', base, '--feature', 'fix-answer', '--gate-timeout', '60'],
      { cwd: dir, env: { SOCAI_LOG_ROOT: logRoot, SOCAI_HOME: home } },
    );
    assert.equal(ok.status, 0, ok.stderr);
    const jOk = JSON.parse(ok.stdout);
    const gOk = jOk.gates.find((g) => g.name === 'spec_sync');
    assert.equal(gOk.exit, 0, JSON.stringify(gOk));
    assert.equal(gOk.result, undefined, '真跑了 spec-sync，不是 n/a');

    // 声明了但 diff 没改 → spec-sync 红 → fixer
    writeFeatureList(dir, 'ss1', {
      entries: entryWith({ specs: ['specs/other.spec.md'] }),
      orig: entryWith({ specs: ['specs/other.spec.md'] }),
    });
    const bad = runBatch(
      ['verify', '--slug', 'ss1', '--base', base, '--feature', 'fix-answer', '--gate-timeout', '60'],
      { cwd: dir, env: { SOCAI_LOG_ROOT: logRoot, SOCAI_HOME: home } },
    );
    assert.equal(bad.status, 0, bad.stderr);
    const jBad = JSON.parse(bad.stdout);
    assert.equal(jBad.next, 'fixer');
    assert.equal(jBad.reason, 'gate:spec_sync');
  } finally {
    rmSync(dir, { recursive: true, force: true });
    rmSync(logRoot, { recursive: true, force: true });
    rmSync(home, { recursive: true, force: true });
  }
});

test('verify: test_gate fail → next:fixer + fixer 事件 reason:gate:test_gate attempts（真源 jsonl）', () => {
  const { dir, base } = mkRedGreenRepo();
  writeFeatureList(dir, 'run2', { orig: [ENTRY] });
  const logRoot = mkTmp('socai-batch-log-');
  const runId = startRun(logRoot, 'run2');
  const home = mkFakeHome({
    'check-test-gate.sh': '#!/usr/bin/env bash\necho "test gate: forced red" >&2\nexit 1\n',
  });
  try {
    const r1 = runBatch(
      ['verify', '--slug', 'run2', '--base', base, '--feature', 'fix-answer', '--gate-timeout', '30'],
      { cwd: dir, env: { SOCAI_LOG_ROOT: logRoot, SOCAI_HOME: home } },
    );
    assert.equal(r1.status, 0, 'gate 红 = 决策 fixer，不是 exit 2 死路');
    const j1 = JSON.parse(r1.stdout);
    assert.equal(j1.next, 'fixer');
    assert.equal(j1.reason, 'gate:test_gate');
    assert.equal(j1.attempts, 1);
    const ev1 = readEvents(logRoot, runId);
    const fixer1 = ev1.filter((e) => e.type === 'fixer').pop();
    assert.equal(fixer1.reason, 'gate:test_gate');
    assert.equal(fixer1.attempts, 1);
    assert.equal(fixer1.feature, 'fix-answer');
    assert.equal(fixer1.origin, 'batch');
    assert.equal(fixer1.schema, 2);
    const gate1 = ev1.filter((e) => e.type === 'gate').pop();
    assert.equal(gate1.next, 'fixer');
    assert.equal(gate1.exit, 1);

    // 第二轮 fail：attempts 真源 = jsonl 已有 fixer 事件数
    const r2 = runBatch(
      ['verify', '--slug', 'run2', '--base', base, '--feature', 'fix-answer', '--gate-timeout', '30'],
      { cwd: dir, env: { SOCAI_LOG_ROOT: logRoot, SOCAI_HOME: home } },
    );
    const j2 = JSON.parse(r2.stdout);
    assert.equal(j2.next, 'fixer');
    assert.equal(j2.attempts, 2, 'attempts 从 jsonl 数，不是重置');
    const fixer2 = readEvents(logRoot, runId).filter((e) => e.type === 'fixer').pop();
    assert.equal(fixer2.attempts, 2);
  } finally {
    rmSync(dir, { recursive: true, force: true });
    rmSync(logRoot, { recursive: true, force: true });
    rmSync(home, { recursive: true, force: true });
  }
});

test('verify: diff 触 high-risk 路径规则（auth/）→ next:review + rule=path: + delta_base', () => {
  const dir = mkTmp('socai-batch-risk-');
  git(dir, ['init', '-q']);
  writeFileSync(path.join(dir, '.gitignore'), '.socai/\n');
  writeFileSync(path.join(dir, 'check.js'), 'process.exit(0);\n');
  mkdirSync(path.join(dir, 'app'), { recursive: true });
  writeFileSync(path.join(dir, 'app', 'feature.js'), 'module.exports = { answer: 0 };\n');
  git(dir, ['add', '-A']);
  git(dir, ['commit', '-q', '-m', 'base']);
  const base = git(dir, ['rev-parse', 'HEAD']).stdout.trim();
  mkdirSync(path.join(dir, 'auth'), { recursive: true });
  writeFileSync(path.join(dir, 'auth', 'x.ts'), 'export const x = 1;\n');
  writeFileSync(path.join(dir, 'app', 'feature.js'), 'module.exports = { answer: 42 };\n');
  git(dir, ['add', '-A']);
  git(dir, ['commit', '-q', '-m', 'feat: touch auth']);
  writeFeatureList(dir, 'run3', { orig: [ENTRY] });
  const logRoot = mkTmp('socai-batch-log-');
  const home = mkFakeHome({ 'check-test-gate.sh': greenTestGate });
  try {
    const r = runBatch(
      ['verify', '--slug', 'run3', '--base', base, '--feature', 'fix-answer', '--gate-timeout', '30'],
      { cwd: dir, env: { SOCAI_LOG_ROOT: logRoot, SOCAI_HOME: home } },
    );
    assert.equal(r.status, 0, r.stderr);
    const j = JSON.parse(r.stdout);
    assert.equal(j.next, 'review');
    assert.equal(j.delta_base, base);
    assert.equal(j.risk.high, true);
    assert.ok(j.risk.rule.startsWith('path:'), `rule 须 path: 前缀，实际 ${j.risk.rule}`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
    rmSync(logRoot, { recursive: true, force: true });
    rmSync(home, { recursive: true, force: true });
  }
});

test('verify: wip_head（非治理 commit 的 wip(batch):）→ gate 事件 + next:fixer（非 exit 2）', () => {
  const dir = mkTmp('socai-batch-wip-');
  git(dir, ['init', '-q']);
  writeFileSync(path.join(dir, '.gitignore'), '.socai/\n');
  mkdirSync(path.join(dir, 'app'), { recursive: true });
  writeFileSync(path.join(dir, 'app', 'feature.js'), 'module.exports = { answer: 0 };\n');
  git(dir, ['add', '-A']);
  git(dir, ['commit', '-q', '-m', 'base']);
  const base = git(dir, ['rev-parse', 'HEAD']).stdout.trim();
  mkdirSync(path.join(dir, 'plans'), { recursive: true });
  writeFileSync(path.join(dir, 'plans', 'notes.md'), '# gov\n');
  git(dir, ['add', '-A']);
  git(dir, ['commit', '-q', '-m', 'wip(batch): gov notes']);
  writeFileSync(path.join(dir, 'app', 'feature.js'), 'module.exports = { answer: 42 };\n');
  git(dir, ['add', '-A']);
  git(dir, ['commit', '-q', '-m', 'wip(batch): real work']);
  writeFeatureList(dir, 'run4', { orig: [ENTRY] });
  const logRoot = mkTmp('socai-batch-log-');
  const runId = startRun(logRoot, 'run4');
  const home = mkFakeHome({ 'check-test-gate.sh': greenTestGate });
  try {
    const r = runBatch(
      ['verify', '--slug', 'run4', '--base', base, '--feature', 'fix-answer', '--gate-timeout', '30'],
      { cwd: dir, env: { SOCAI_LOG_ROOT: logRoot, SOCAI_HOME: home } },
    );
    assert.equal(r.status, 0, r.stderr);
    const j = JSON.parse(r.stdout);
    assert.equal(j.next, 'fixer');
    assert.equal(j.reason, 'gate:wip_head');
    const wip = j.gates.find((g) => g.name === 'wip_head');
    assert.equal(wip.exit, 2);
    assert.match(wip.tail.join(' '), /real work/);
    assert.doesNotMatch(wip.tail.join(' '), /gov notes/, 'plans/ 治理 commit 不卡 wip_head');
    const ev = readEvents(logRoot, runId);
    assert.ok(ev.some((e) => e.type === 'gate' && e.next === 'fixer'), '脏/WIP 必记 gate 事件，不是静默');
    assert.ok(ev.some((e) => e.type === 'fixer' && e.reason === 'gate:wip_head'));
  } finally {
    rmSync(dir, { recursive: true, force: true });
    rmSync(logRoot, { recursive: true, force: true });
    rmSync(home, { recursive: true, force: true });
  }
});

test('verify: 脏工作区（非 .socai）→ gate:tree_clean + next:fixer', () => {
  const { dir, base } = mkRedGreenRepo();
  writeFeatureList(dir, 'run5', { orig: [ENTRY] });
  writeFileSync(path.join(dir, 'stray-wip.txt'), 'half done\n');
  const logRoot = mkTmp('socai-batch-log-');
  const home = mkFakeHome({ 'check-test-gate.sh': greenTestGate });
  try {
    const r = runBatch(
      ['verify', '--slug', 'run5', '--base', base, '--feature', 'fix-answer', '--gate-timeout', '30'],
      { cwd: dir, env: { SOCAI_LOG_ROOT: logRoot, SOCAI_HOME: home } },
    );
    assert.equal(r.status, 0, r.stderr);
    const j = JSON.parse(r.stdout);
    assert.equal(j.next, 'fixer');
    assert.equal(j.reason, 'gate:tree_clean');
    assert.ok(j.gates.find((g) => g.name === 'tree_clean' && g.exit === 2));
  } finally {
    rmSync(dir, { recursive: true, force: true });
    rmSync(logRoot, { recursive: true, force: true });
    rmSync(home, { recursive: true, force: true });
  }
});

test('verify: gate 把工作区弄脏 → TREE_NOT_RESTORED 复查 fail', () => {
  const { dir, base } = mkRedGreenRepo();
  writeFeatureList(dir, 'run6', { orig: [ENTRY] });
  const logRoot = mkTmp('socai-batch-log-');
  const home = mkFakeHome({
    'check-test-gate.sh': '#!/usr/bin/env bash\ntouch stray-after-gate.txt\necho "test gate green but leaks"\nexit 0\n',
  });
  try {
    const r = runBatch(
      ['verify', '--slug', 'run6', '--base', base, '--feature', 'fix-answer', '--gate-timeout', '30'],
      { cwd: dir, env: { SOCAI_LOG_ROOT: logRoot, SOCAI_HOME: home } },
    );
    assert.equal(r.status, 0, r.stderr);
    const j = JSON.parse(r.stdout);
    assert.equal(j.next, 'fixer');
    assert.equal(j.reason, 'gate:TREE_NOT_RESTORED');
    assert.ok(j.gates.find((g) => g.name === 'TREE_NOT_RESTORED' && g.exit === 1));
  } finally {
    rmSync(dir, { recursive: true, force: true });
    rmSync(logRoot, { recursive: true, force: true });
    rmSync(home, { recursive: true, force: true });
  }
});

test('verify: tamper（steps 被改）→ fail FEATURE_LIST_TAMPERED 且不 eval test_cmd', () => {
  const { dir, base } = mkRedGreenRepo();
  writeFeatureList(dir, 'run7', {
    orig: [ENTRY],
    mutate: (es) => { es[0].steps = ['偷偷改了步骤']; },
  });
  const logRoot = mkTmp('socai-batch-log-');
  const home = mkFakeHome({
    'check-test-gate.sh': '#!/usr/bin/env bash\ntouch gate-eval-marker.txt\necho "eval happened"\nexit 0\n',
  });
  try {
    const r = runBatch(
      ['verify', '--slug', 'run7', '--base', base, '--feature', 'fix-answer', '--gate-timeout', '30'],
      { cwd: dir, env: { SOCAI_LOG_ROOT: logRoot, SOCAI_HOME: home } },
    );
    assert.equal(r.status, 0, r.stderr);
    const j = JSON.parse(r.stdout);
    assert.equal(j.tamper, 'tampered');
    assert.equal(j.next, 'fixer');
    assert.equal(j.reason, 'gate:FEATURE_LIST_TAMPERED');
    assert.equal(existsSync(path.join(dir, 'gate-eval-marker.txt')), false, '被篡改的 test_cmd 不许先 eval');
  } finally {
    rmSync(dir, { recursive: true, force: true });
    rmSync(logRoot, { recursive: true, force: true });
    rmSync(home, { recursive: true, force: true });
  }
});

test('verify: JSON 在而 orig 缺 → fail missing_orig + tamper:skipped_no_orig warn', () => {
  const { dir, base } = mkRedGreenRepo();
  writeFeatureList(dir, 'run8', {}); // 只写 JSON，不写 orig
  const logRoot = mkTmp('socai-batch-log-');
  const home = mkFakeHome({ 'check-test-gate.sh': greenTestGate });
  try {
    const r = runBatch(
      ['verify', '--slug', 'run8', '--base', base, '--feature', 'fix-answer', '--gate-timeout', '30'],
      { cwd: dir, env: { SOCAI_LOG_ROOT: logRoot, SOCAI_HOME: home } },
    );
    assert.equal(r.status, 0, r.stderr);
    const j = JSON.parse(r.stdout);
    assert.equal(j.tamper, 'skipped_no_orig');
    assert.equal(j.next, 'fixer');
    assert.equal(j.reason, 'gate:missing_orig');
    assert.match(r.stderr, /skipped_no_orig/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
    rmSync(logRoot, { recursive: true, force: true });
    rmSync(home, { recursive: true, force: true });
  }
});

test('verify: 无 feature_list.json（B6 前降级）→ skipped_no_orig warn 但继续跑', () => {
  const { dir, base } = mkRedGreenRepo();
  const logRoot = mkTmp('socai-batch-log-');
  const home = mkFakeHome({ 'check-test-gate.sh': greenTestGate });
  try {
    const r = runBatch(
      ['verify', '--slug', 'run9', '--base', base, '--feature', 'legacy-batch', '--test-cmd', 'true', '--gate-timeout', '30'],
      { cwd: dir, env: { SOCAI_LOG_ROOT: logRoot, SOCAI_HOME: home } },
    );
    assert.equal(r.status, 0, r.stderr);
    const j = JSON.parse(r.stdout);
    assert.equal(j.tamper, 'skipped_no_orig');
    assert.equal(j.feature, 'legacy-batch');
    assert.equal(j.next, 'next');
    assert.match(r.stderr, /skipped_no_orig/);
    assert.ok(j.gates.find((g) => g.name === 'file_whitelist' && g.result === 'n/a'));
  } finally {
    rmSync(dir, { recursive: true, force: true });
    rmSync(logRoot, { recursive: true, force: true });
    rmSync(home, { recursive: true, force: true });
  }
});

test('verify: 仓内副本无 LT_DIFF_BASE → gate_skipped:<name>（不假绿也不 fail）', () => {
  const { dir, base } = mkRedGreenRepo({ extraIgnore: '.claude/\n' });
  const staleGates = path.join(dir, '.claude', 'skills', 'lt-execute', 'references', 'gates');
  mkdirSync(staleGates, { recursive: true });
  writeFileSync(path.join(staleGates, 'check-test-gate.sh'), '#!/usr/bin/env bash\necho "stale vendored gate"\n');
  const logRoot = mkTmp('socai-batch-log-');
  const home = mkFakeHome({}); // 空 gates/ → 无全局副本
  try {
    const r = runBatch(
      ['verify', '--slug', 'run10', '--base', base, '--feature', 'fix-answer', '--test-cmd', 'true', '--gate-timeout', '30'],
      { cwd: dir, env: { SOCAI_LOG_ROOT: logRoot, SOCAI_HOME: home } },
    );
    assert.equal(r.status, 0, r.stderr);
    const j = JSON.parse(r.stdout);
    const skipped = j.gates.find((g) => g.name === 'gate_skipped:test_gate');
    assert.ok(skipped, JSON.stringify(j.gates));
    assert.match(r.stderr, /gate_skipped:test_gate/);
    assert.equal(j.next, 'next', 'skipped 不算 fail，其余信号照常');
  } finally {
    rmSync(dir, { recursive: true, force: true });
    rmSync(logRoot, { recursive: true, force: true });
    rmSync(home, { recursive: true, force: true });
  }
});

test('verify: fake $SOCAI_HOME/gates 优先于仓内 vendored 副本', () => {
  const { dir, base } = mkRedGreenRepo({ extraIgnore: '.claude/\n' });
  const vendored = path.join(dir, '.claude', 'skills', 'lt-execute', 'references', 'gates');
  mkdirSync(vendored, { recursive: true });
  writeFileSync(path.join(vendored, 'check-test-gate.sh'), '#!/usr/bin/env bash\n# LT_DIFF_BASE ok\necho "VENDORED-RAN"\nexit 0\n');
  const logRoot = mkTmp('socai-batch-log-');
  const home = mkFakeHome({
    'check-test-gate.sh': '#!/usr/bin/env bash\necho "FAKE-GATE-RAN"\nexit 0\n',
  });
  try {
    const r = runBatch(
      ['verify', '--slug', 'run11', '--base', base, '--feature', 'fix-answer', '--test-cmd', 'true', '--gate-timeout', '30'],
      { cwd: dir, env: { SOCAI_LOG_ROOT: logRoot, SOCAI_HOME: home } },
    );
    assert.equal(r.status, 0, r.stderr);
    const j = JSON.parse(r.stdout);
    const tg = j.gates.find((g) => g.name === 'test_gate');
    assert.equal(tg.exit, 0);
    assert.match(tg.tail.join('\n'), /FAKE-GATE-RAN/);
    assert.doesNotMatch(tg.tail.join('\n'), /VENDORED-RAN/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
    rmSync(logRoot, { recursive: true, force: true });
    rmSync(home, { recursive: true, force: true });
  }
});

test('verify: is-high-risk exit 2（fake vendored）→ gate 错误 → next:fixer', () => {
  const { dir, base } = mkRedGreenRepo({ extraIgnore: '.claude/\n' });
  const rt = path.join(dir, '.claude', 'skills', 'socai', '_runtime');
  mkdirSync(rt, { recursive: true });
  writeFileSync(path.join(rt, 'is-high-risk.sh'), '#!/usr/bin/env bash\necho "fake is-high-risk: boom" >&2\nexit 2\n');
  writeFeatureList(dir, 'run12', { orig: [ENTRY] });
  const logRoot = mkTmp('socai-batch-log-');
  const home = mkFakeHome({ 'check-test-gate.sh': greenTestGate });
  try {
    const r = runBatch(
      ['verify', '--slug', 'run12', '--base', base, '--feature', 'fix-answer', '--gate-timeout', '30'],
      { cwd: dir, env: { SOCAI_LOG_ROOT: logRoot, SOCAI_HOME: home } },
    );
    assert.equal(r.status, 0, r.stderr);
    const j = JSON.parse(r.stdout);
    assert.equal(j.next, 'fixer');
    assert.equal(j.reason, 'gate:is_high_risk');
    assert.ok(j.gates.find((g) => g.name === 'is_high_risk' && g.exit === 2));
  } finally {
    rmSync(dir, { recursive: true, force: true });
    rmSync(logRoot, { recursive: true, force: true });
    rmSync(home, { recursive: true, force: true });
  }
});

test('verify: 用法错 → exit 2 且不记事件', () => {
  const { dir, base } = mkRedGreenRepo();
  writeFeatureList(dir, 'run13', {
    orig: [ENTRY],
    mutate: (es) => { delete es[0].test_cmd; },
  });
  const logRoot = mkTmp('socai-batch-log-');
  const runId = startRun(logRoot, 'run13');
  const home = mkFakeHome({ 'check-test-gate.sh': greenTestGate });
  const env = { cwd: dir, env: { SOCAI_LOG_ROOT: logRoot, SOCAI_HOME: home } };
  const ok = ['verify', '--slug', 'run13', '--base', base, '--feature', 'fix-answer'];
  try {
    assert.equal(runBatch(['verify', '--base', base, '--feature', 'x'], env).status, 2, '缺 --slug');
    assert.equal(runBatch(['verify', '--slug', 'run13', '--feature', 'x'], env).status, 2, '缺 --base');
    assert.equal(runBatch(['verify', '--slug', 'run13', '--base', base], env).status, 2, '缺 --feature');
    assert.equal(runBatch([...ok, '--wat', '1'], env).status, 2, '未知 flag');
    assert.equal(runBatch(['verify', '--slug', 'run13', '--base', base, '--feature', 'nope'], env).status, 2, 'feature 不在列表');
    const noCmd = runBatch(ok, env);
    assert.equal(noCmd.status, 2, 'entry 无 test_cmd 又无 --test-cmd → NO_TEST_CMD');
    assert.match(noCmd.stderr, /NO_TEST_CMD/);

    writeFileSync(path.join(dir, '.socai', 'run13', 'feature_list.json'), 'broken');
    assert.equal(runBatch(ok, env).status, 2, 'feature_list 坏 JSON');

    assert.deepEqual(readEvents(logRoot, runId).map((e) => e.type), ['run_start'], '用法错不得记事件');
  } finally {
    rmSync(dir, { recursive: true, force: true });
    rmSync(logRoot, { recursive: true, force: true });
    rmSync(home, { recursive: true, force: true });
  }
});

// ---------- 协议锚点 ----------

test('协议锚点：SKILL.md 步骤 2.2 走 socai-batch verify；orchestration.spec 有 socai-batch 协议节', () => {
  const skill = readFileSync(SKILL_PATH, 'utf8');
  assert.match(skill, /socai-batch\.mjs verify/, 'SKILL.md 2.2 须改为跑 socai-batch verify 读 next');
  assert.match(skill, /socai-batch\.mjs plan-next/, 'SKILL.md 2.1 须提 plan-next');
  const spec = readFileSync(ORCH_SPEC_PATH, 'utf8');
  assert.match(spec, /socai-batch 协议/, 'orchestration.spec.md 缺 socai-batch 协议节');
});
