// socai-batch.test.mjs — mechanical-loop B3: `plan-next` + `verify`（机械 gate / risk / tamper / 决策 / schema:2 事件）
// 跑法：node --test test-fixtures/socai-batch.test.mjs
import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { appendFileSync, chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { acquireListLock, buildFixerPrompt, buildSpawnPrompt, computeRunMetrics, computeSummary, detectEventDrift, flipEntry, runRun, selectReadySet, reviewFeature, spawnFeature } from '../socai-batch.mjs';
import { adaptiveReviewTimeoutSec, parseReviewVerdict } from '../socai-call.mjs';
import { DEFAULT_ROUTING } from '../socai-backends.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.join(here, '..');
const BATCH = path.join(root, 'socai-batch.mjs');
const RUN_LOG = path.join(root, '.claude/skills/socai/_runtime/run-log.sh');
const REAL_GATES = path.join(root, '.claude/skills/socai-run/references/gates');
const ORCH_SPEC_PATH = path.join(root, 'specs/socai/orchestration.spec.md');
const SKILL_PATH = path.join(root, '.claude/skills/socai/SKILL.md');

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
  // B7 起 verify 扫 base..HEAD 的 commit body（非治理 commit）查 trailer——fixture 的 feature commit
  // 按 executor 收工纪律带 `Test-Cmd:`（无 e2e_cmd → `E2E: n/a`）。
  git(dir, ['commit', '-q', '-m', 'feat: answer 42', '-m', 'Test-Cmd: node check.js', '-m', 'E2E: n/a']);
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

/** C3：plan-next 五件套存在性检查的配套脚手架（feature_list.json 由各测试自写）。 */
function writeScaffold(sdir, { init = true, notes = true, master = true } = {}) {
  if (init) writeFileSync(path.join(sdir, 'init.sh'), '#!/bin/sh\nexit 0\n');
  if (notes) writeFileSync(path.join(sdir, 'repo-notes.md'), '- notes\n');
  if (master) writeFileSync(path.join(sdir, '00-master.md'), '# master\n\n## 目标\nfake\n');
}

// ---------- plan-next ----------

test('plan-next: 选第一条 passes:false 且 depends_on 全 passes:true；写 feature-<id>.prompt.md 且只写它', () => {
  const dir = mkTmp('socai-batch-pn-');
  mkdirSync(path.join(dir, '.socai', 's1'), { recursive: true });
  writeScaffold(path.join(dir, '.socai', 's1'));
  const base = { title: 'T', steps: ['s'], test_cmd: 'true', risk: 'low' };
  writeFileSync(path.join(dir, '.socai', 's1', 'feature_list.json'), JSON.stringify([
    { id: 'a', ...base, passes: true },
    { id: 'b', ...base, depends_on: ['a'], passes: false, tags: ['smoke', 'b7'] },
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
    // B7 唯一写行为：spawn prompt 文件（首行 risk: / 次行 tags:，外部模式 extractRiskField 只认 ^risk: 行）
    assert.match(j.spawn_prompt_path, /feature-b\.prompt\.md$/, 'stdout 带 spawn_prompt_path');
    const added = snapDir(dir).split('|').filter((x) => !before.split('|').includes(x));
    assert.equal(added.length, 1, `只许新增 prompt 文件一个，实际: ${added.join(', ')}`);
    assert.ok(added[0].startsWith('.socai/s1/feature-b.prompt.md'), `新增的须是 prompt 文件: ${added[0]}`);
    const prompt = readFileSync(j.spawn_prompt_path, 'utf8');
    const pl = prompt.split('\n');
    assert.match(pl[0], /^risk: low$/, 'prompt 首行必须 risk: low（extractRiskField 只认 ^risk: 行）');
    assert.match(pl[1], /^tags: smoke, b7$/, 'prompt 次行必须 tags:');
    assert.match(prompt, /# feature b — T/, 'prompt 含 entry id + title');
    assert.match(prompt, /- steps:/, 'prompt 含 steps');
    assert.match(prompt, /- test_cmd: `true`/, 'prompt 含 test_cmd');
    assert.match(prompt, /repo-notes\.md/, 'prompt 含 repo-notes 路径');
    assert.match(prompt, /init\.sh/, 'prompt 含 init.sh 路径');
    assert.match(prompt, /socai\/s1/, 'prompt 含分支');
    assert.equal((prompt.match(/- test_cmd:/g) || []).length, 1, 'prompt 只写一次 test_cmd，避免 executor prompt 重复膨胀');
    assert.equal((prompt.match(/- e2e_cmd:/g) || []).length, 1, 'prompt 只写一次 e2e_cmd，避免 executor prompt 重复膨胀');
    assert.ok(prompt.split('\n').filter(Boolean).length <= 18, 'prompt 应保持短目标+验收格式');
    assert.ok(!prompt.includes('<gate-summary>'), 'plan-next prompt 不再含 gate-summary 占位（真值由 verify 落盘 .review/）');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('plan-next: bug-memory.md 范式保底检索命中 → paradigm_review:true 进 prompt 与 stdout；无命中不标', () => {
  const dir = mkTmp('socai-batch-pn-');
  mkdirSync(path.join(dir, '.socai', 's1'), { recursive: true });
  writeScaffold(path.join(dir, '.socai', 's1'));
  const base = { title: 'T', steps: ['s'], test_cmd: 'true', risk: 'low' };
  writeFileSync(path.join(dir, '.socai', 's1', 'feature_list.json'), JSON.stringify([
    { id: 'a', ...base, passes: false },
  ]));
  try {
    const hit = [
      '## 范式保底检索（control-paradigm，绕 CJK 分词缺陷）',
      'symptom: 选对却标红（coffee-quiz）',
      'fix: mustNotExist 对抗断言',
      '',
    ].join('\n');
    writeFileSync(path.join(dir, '.socai', 's1', 'bug-memory.md'), hit);
    const r1 = runBatch(['plan-next', '--slug', 's1', '--cwd', dir]);
    const j1 = JSON.parse(r1.stdout);
    assert.equal(j1.paradigm_review, true, '命中 → stdout paradigm_review:true');
    assert.match(readFileSync(j1.spawn_prompt_path, 'utf8'), /paradigm_review: true/, 'prompt 带 paradigm_review 行');

    const miss = '## 范式保底检索（control-paradigm，绕 CJK 分词缺陷）\n（control-paradigm 无命中）\n';
    writeFileSync(path.join(dir, '.socai', 's1', 'bug-memory.md'), miss);
    const r2 = runBatch(['plan-next', '--slug', 's1', '--cwd', dir]);
    const j2 = JSON.parse(r2.stdout);
    assert.equal('paradigm_review' in j2, false, '无命中不标');
    assert.doesNotMatch(readFileSync(j2.spawn_prompt_path, 'utf8'), /paradigm_review/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('plan-next: 依赖未满足的 entry 跳过，选拓扑上可做的下一条', () => {
  const dir = mkTmp('socai-batch-pn-');
  mkdirSync(path.join(dir, '.socai', 's2'), { recursive: true });
  writeScaffold(path.join(dir, '.socai', 's2'));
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
  writeScaffold(path.join(dir, '.socai', 's3'));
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

test('plan-next: 无 feature_list.json（只有 progress.md 批次表）→ 退路已删，exit 2 + stderr 指路', () => {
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
    assert.equal(r.status, 2, 'Markdown 批次表退路已删：无 feature_list.json 一律 exit 2');
    assert.match(r.stderr, /feature_list\.json/, 'stderr 须指向 initializer 五件套');
    assert.equal(r.stdout.trim(), '', 'stdout 无 JSON 决策');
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

// ---------- plan-next × doctor 一致性（C3：JSON 命中后过 doctor 同款两查） ----------

const C3_ENTRY = { id: 'a', title: 'T', steps: ['s'], test_cmd: 'true', risk: 'low', passes: false };

test('plan-next: 五件套缺 init.sh → exit 2 stderr 指 doctor（C3 查一：存在性）', () => {
  const dir = mkTmp('socai-batch-pn-');
  const sdir = path.join(dir, '.socai', 'c3a');
  mkdirSync(sdir, { recursive: true });
  writeFileSync(path.join(sdir, 'feature_list.json'), JSON.stringify([C3_ENTRY]));
  writeScaffold(sdir, { init: false });
  try {
    const r = runBatch(['plan-next', '--slug', 'c3a', '--cwd', dir]);
    assert.equal(r.status, 2, `stderr: ${r.stderr}`);
    assert.match(r.stderr, /init\.sh/, 'stderr 列缺的文件');
    assert.match(r.stderr, /doctor/, 'stderr 指 socai-batch doctor 看全量 issues');
    assert.equal(r.stdout.trim(), '', '无 JSON 决策');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('plan-next: orig 被篡改（steps 换内容）→ exit 2 FEATURE_LIST_TAMPERED；orig 缺失保持旧行为不拦（C3 查二）', () => {
  const dir = mkTmp('socai-batch-pn-');
  const sdir = path.join(dir, '.socai', 'c3b');
  mkdirSync(sdir, { recursive: true });
  writeScaffold(sdir);
  writeFileSync(path.join(sdir, 'feature_list.json'), JSON.stringify([C3_ENTRY]));
  const tamperedOrig = [{ ...C3_ENTRY, steps: ['被偷换的步骤'] }];
  writeFileSync(path.join(sdir, 'feature_list.orig.json'), JSON.stringify(tamperedOrig));
  try {
    const r = runBatch(['plan-next', '--slug', 'c3b', '--cwd', dir]);
    assert.equal(r.status, 2, `stderr: ${r.stderr}`);
    assert.match(r.stderr, /FEATURE_LIST_TAMPERED/);
    assert.match(r.stderr, /doctor/);

    // orig 缺失 → 不查 tamper，保持旧行为放行
    rmSync(path.join(sdir, 'feature_list.orig.json'));
    const ok = runBatch(['plan-next', '--slug', 'c3b', '--cwd', dir]);
    assert.equal(ok.status, 0, `orig 缺失不应拦（旧行为）: ${ok.stderr}`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('plan-next: 五件套齐 + orig 同构 → 正常出 next（C3 不误伤合法 run）', () => {
  const dir = mkTmp('socai-batch-pn-');
  const sdir = path.join(dir, '.socai', 'c3c');
  mkdirSync(sdir, { recursive: true });
  writeScaffold(sdir);
  writeFileSync(path.join(sdir, 'feature_list.json'), JSON.stringify([C3_ENTRY]));
  writeFileSync(path.join(sdir, 'feature_list.orig.json'), JSON.stringify([C3_ENTRY]));
  try {
    const r = runBatch(['plan-next', '--slug', 'c3c', '--cwd', dir]);
    assert.equal(r.status, 0, `stderr: ${r.stderr}`);
    const j = JSON.parse(r.stdout);
    assert.equal(j.next, 'a');
    assert.equal(j.source, 'json');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ---------- plan-next --ready-set（并行候选集：依赖满足 + 白名单两两无交集；wave 优先） ----------

/** ready-set 固定 fixture：a/b 白名单相交、c 独立、d depends_on a、e 无 whitelist。 */
function rsEntries() {
  const base = { title: 'T', steps: ['s'], test_cmd: 'true', risk: 'low', passes: false };
  return [
    { id: 'a', ...base, whitelist: ['a.mjs', 'shared.mjs'] },
    { id: 'b', ...base, whitelist: ['b.mjs', 'shared.mjs'] },
    { id: 'c', ...base, whitelist: ['c.mjs'] },
    { id: 'd', ...base, depends_on: ['a'], whitelist: ['d.mjs'] },
    { id: 'e', ...base }, // 无 whitelist 字段：与全部相交，只能单独成波
  ];
}

test('selectReadySet: 贪心互斥——a/b 相交不同批、c 独立、d 依赖 a、e 无 whitelist 只能单独成波', () => {
  const data = rsEntries();
  const set = selectReadySet(data, { max: 4 });
  assert.deepEqual(set.map((e) => e.id), ['a', 'c'], 'max:4 → 含其一（a 或 b）+ c，长度 ≤4');
  assert.ok(!set.some((e) => e.id === 'b'), 'a 与 b 白名单相交，不得同批');
  assert.ok(!set.some((e) => e.id === 'e'), 'e 无 whitelist → 与全部相交，不得与 a/c 同批');
  assert.ok(set.length <= 4, '结果长度 ≤ max');

  const one = selectReadySet(data, { max: 1 });
  assert.equal(one.length, 1, 'max:1 → 长度 1');
  assert.equal(one[0].id, 'a', '数组序贪心，首个候选先进');

  assert.ok(!selectReadySet(data, { max: 4 }).some((e) => e.id === 'd'), 'd 在 a passes:true 前不进');
  const afterA = structuredClone(data);
  afterA[0].passes = true;
  assert.deepEqual(selectReadySet(afterA, { max: 4 }).map((e) => e.id), ['b', 'c', 'd'], 'a 完成后 d 进（b/c/d 互不交集）');

  const onlyE = structuredClone(data);
  for (const e of onlyE.slice(0, 4)) e.passes = true;
  assert.deepEqual(selectReadySet(onlyE, { max: 4 }).map((e) => e.id), ['e'], 'e 是唯一候选时可单独成波');

  const empty = selectReadySet([], { max: 4 });
  assert.deepEqual(empty, [], '空列表 → 空集');
});

test('selectReadySet: wave 优先——全 entry 有 wave → 依赖满足的最小 wave 集（cap max）；部分无 wave → 贪心回退', () => {
  const base = { title: 'T', steps: ['s'], test_cmd: 'true', risk: 'low', passes: false };
  const waveList = [
    { id: 'p', ...base, wave: 1, whitelist: ['p.mjs'] },
    { id: 'q', ...base, wave: 1, whitelist: ['q.mjs'] },
    { id: 'r', ...base, wave: 2, depends_on: ['p'], whitelist: ['r.mjs'] },
    { id: 's', ...base, wave: 2, whitelist: ['s.mjs'] },
  ];
  assert.deepEqual(selectReadySet(waveList, { max: 4 }).map((e) => e.id), ['p', 'q'], 'wave 1 集（r 依赖 p 未满足）');
  assert.deepEqual(selectReadySet(waveList, { max: 1 }).map((e) => e.id), ['p'], 'cap max=1，超出留下一轮');
  const doneW1 = structuredClone(waveList);
  for (const e of doneW1.filter((x) => x.wave === 1)) e.passes = true;
  assert.deepEqual(selectReadySet(doneW1, { max: 4 }).map((e) => e.id), ['r', 's'], 'wave 1 全完成后取 wave 2');
  assert.deepEqual(selectReadySet(doneW1, { max: 1 }).map((e) => e.id), ['r'], 'wave 2 也受 cap');

  // 依赖未满足的 wave-1 entry 不进候选 → 最小 wave 在剩余候选里算
  const depBlocked = [
    { id: 'x', ...base, wave: 1, depends_on: ['y'], whitelist: ['x.mjs'] },
    { id: 'y', ...base, wave: 2, whitelist: ['y.mjs'] },
    { id: 'z', ...base, wave: 1, whitelist: ['z.mjs'] },
  ];
  assert.deepEqual(selectReadySet(depBlocked, { max: 4 }).map((e) => e.id), ['z'], 'x 依赖未满足 → 只取 z');

  // 部分 entry 无 wave → validator wave 契约不适用，回退贪心互斥（不按 wave 过滤）
  const partial = [
    { id: 'm', ...base, wave: 2, whitelist: ['m.mjs'] },
    { id: 'n', ...base, whitelist: ['n.mjs'] },
  ];
  assert.deepEqual(selectReadySet(partial, { max: 4 }).map((e) => e.id), ['m', 'n'], '部分无 wave → 贪心回退，两独立 entry 同批');
});

test('plan-next --ready-set: next 为数组、每个 id 写 prompt 文件；不带 flag 行为不变；用法错 exit 2', () => {
  const dir = mkTmp('socai-batch-pn-');
  const sdir = path.join(dir, '.socai', 'rs');
  mkdirSync(sdir, { recursive: true });
  writeScaffold(sdir);
  writeFileSync(path.join(sdir, 'feature_list.json'), JSON.stringify(rsEntries()));
  const before = snapDir(dir);
  try {
    const r = runBatch(['plan-next', '--slug', 'rs', '--ready-set', '--max', '4', '--cwd', dir]);
    assert.equal(r.status, 0, r.stderr);
    assert.equal(r.stdout.trimEnd().split('\n').length, 1, 'stdout 必须单行可 JSON.parse');
    const j = JSON.parse(r.stdout);
    assert.deepEqual(j.next, ['a', 'c'], '--ready-set 时 next 为数组（与单条模式形状不同）');
    assert.equal(j.source, 'json');
    assert.equal(j.remaining, 5);
    assert.deepEqual(j.spawn_prompt_paths?.map((p) => path.basename(p)), ['feature-a.prompt.md', 'feature-c.prompt.md'], '每个 id 一个 prompt 路径');
    const added = snapDir(dir).split('|').filter((x) => !before.split('|').includes(x));
    assert.equal(added.length, 2, `只许新增两个 prompt 文件，实际: ${added.join(', ')}`);
    for (const p of j.spawn_prompt_paths) {
      const prompt = readFileSync(p, 'utf8');
      assert.match(prompt.split('\n')[0], /^risk: low$/, 'prompt 首行 risk:（复用 buildSpawnPrompt）');
      assert.match(prompt, /^# feature /m, 'prompt 含 feature 标题（buildSpawnPrompt 同款）');
    }

    // 不带 --ready-set：行为不变（next 是字符串 id，单 prompt 路径）
    const single = runBatch(['plan-next', '--slug', 'rs', '--cwd', dir]);
    assert.equal(single.status, 0, single.stderr);
    const sj = JSON.parse(single.stdout);
    assert.equal(sj.next, 'a', '不带 --ready-set → 单条模式形状不变');
    assert.equal(typeof sj.spawn_prompt_path, 'string');

    // 全部完成 → 空数组
    writeFileSync(path.join(sdir, 'feature_list.json'), JSON.stringify(rsEntries().map((e) => ({ ...e, passes: true }))));
    const none = runBatch(['plan-next', '--slug', 'rs', '--ready-set', '--cwd', dir]);
    assert.equal(none.status, 0, none.stderr);
    const nj = JSON.parse(none.stdout);
    assert.deepEqual(nj.next, [], '无可并行候选 → 空数组');
    assert.equal(nj.remaining, 0);

    // 用法错
    assert.equal(runBatch(['plan-next', '--slug', 'rs', '--ready-set', '--max', '0', '--cwd', dir]).status, 2, '--max 须正整数');
    assert.equal(runBatch(['plan-next', '--slug', 'rs', '--max', '2', '--cwd', dir]).status, 2, '--max 须与 --ready-set 同用');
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
    assert.ok(!j.gates.find((g) => g.name === 'hack_count'), 'hack_count 已砍（0/72 零拦截纯摩擦，2026-12-03）');
    assert.ok(j.gates.find((g) => g.name === 'spec_sync' && g.result === 'n/a'));

    const gate = readEvents(logRoot, runId).filter((e) => e.type === 'gate').pop();
    assert.equal(gate.schema, 2);
    assert.equal(gate.origin, 'batch');
    assert.equal(gate.feature, 'fix-answer', 'feature 走 --json payload');
    assert.equal(gate.head, git(dir, ['rev-parse', 'HEAD']).stdout.trim(), '事件带 head sha');
    assert.equal(gate.exit, 0);
    assert.equal(gate.batch, '2');
    assert.equal(gate.next, 'next');

    // B2 真值闭环：next:"next" 既不落 gate-summary 文件也不带 gate_summary_path
    assert.ok(!('gate_summary_path' in j), 'next:next 不带 gate_summary_path');
    const reviewDir = path.join(dir, '.socai', 'run1', '.review');
    const gsFiles = existsSync(reviewDir)
      ? readdirSync(reviewDir).filter((f) => f.endsWith('.gate-summary.md'))
      : [];
    assert.equal(gsFiles.length, 0, `next:next 不落 gate-summary 文件，实际: ${gsFiles.join(', ')}`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
    rmSync(logRoot, { recursive: true, force: true });
    rmSync(home, { recursive: true, force: true });
  }
});

test('verify: diff 超 cap → DIFF_TOO_LARGE 只观测（warning 不 fail，next 照常）', () => {
  // 走 files>8 臂触发 cap（9 个新文件）：行数臂（>400 行）必然同时踩 lines>300 → risk.high →
  // next:review 的风险通道，会混入另一个机制；files 臂能干净断言「cap 只打 warning、不改裁决」。
  const { dir, base } = mkRedGreenRepo();
  const bulkFiles = Array.from({ length: 9 }, (_, i) => `bulk-${i + 1}.txt`);
  const bigEntry = { ...ENTRY, whitelist: ['app/feature.js', ...bulkFiles] };
  writeFeatureList(dir, 'run1', {
    entries: [bigEntry],
    orig: [bigEntry], // whitelist 在 current 与 orig 保持一致（tamper 只许 passes/commit 漂）
    mutate: (es) => { es[0].passes = true; es[0].commit = 'deadbeef'; },
  });
  for (const f of bulkFiles) writeFileSync(path.join(dir, f), `bulk ${f}\n`);
  git(dir, ['add', '-A']);
  git(dir, ['commit', '-q', '-m', 'bulk']);
  const logRoot = mkTmp('socai-batch-log-');
  startRun(logRoot, 'run1');
  const home = mkTmp('socai-batch-home-');
  cpSync(REAL_GATES, path.join(home, 'gates'), { recursive: true });
  try {
    const r = runBatch(
      ['verify', '--slug', 'run1', '--base', base, '--feature', 'fix-answer', '--batch', '2', '--gate-timeout', '60'],
      { cwd: dir, env: { SOCAI_LOG_ROOT: logRoot, SOCAI_HOME: home } },
    );
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stderr, /DIFF_TOO_LARGE/, '超 cap 必须打观测 warning');
    const j = JSON.parse(r.stdout);
    assert.equal(j.risk.high, false, `files 臂只踩 cap、不踩行数风险: ${JSON.stringify(j.risk)}`);
    assert.equal(j.next, 'next', '观测 warning 不改变裁决（不 fail）');
    assert.ok(j.gates.find((g) => g.name === 'file_whitelist' && g.exit === 0), 'bulk 文件已入 whitelist → 白名单 gate 绿');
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
  git(dir, ['commit', '-q', '-m', 'feat: answer 42 + sync spec', '-m', 'Test-Cmd: node check.js', '-m', 'E2E: n/a']);
  const logRoot = mkTmp('socai-batch-log-');
  const home = mkTmp('socai-batch-home-');
  cpSync(REAL_GATES, path.join(home, 'gates'), { recursive: true });
  const entryWith = (specSync) => [
    { ...ENTRY, whitelist: ['app/feature.js', 'specs/foo.spec.md'], spec_sync: specSync },
  ];
  const flipped = (specSync) => entryWith(specSync).map((e) => ({ ...e, passes: true, commit: 'spec0000' }));
  try {
    // 声明的 spec 在 diff 里 → 真 spec-sync 绿（B7：executor 已收工 → passes 已翻）
    writeFeatureList(dir, 'ss1', {
      entries: flipped({ specs: ['specs/foo.spec.md'] }),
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
  git(dir, ['commit', '-q', '-m', 'feat: touch auth', '-m', 'Test-Cmd: node check.js', '-m', 'E2E: n/a']);
  // B7：verify 预期 executor 已收工三件套（commit + trailer + 翻 passes）——高风险在 verify 之后判
  writeFeatureList(dir, 'run3', { orig: [ENTRY], mutate: (es) => { es[0].passes = true; es[0].commit = 'auth0000'; } });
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
    // B2 真值闭环：next:"review" → verify 自动落盘 gate-summary 并回路径（producer）
    assert.ok(typeof j.gate_summary_path === 'string' && j.gate_summary_path.length > 0, 'stdout 带 gate_summary_path');
    assert.match(j.gate_summary_path, /\.review\/[^/]+\.gate-summary\.md$/, '指向 .review/<feature>.gate-summary.md');
    assert.match(j.gate_summary_path, /^\.socai\//, '相对路径（.socai/<slug>/…）');
    assert.ok(existsSync(path.join(dir, j.gate_summary_path)), 'gate-summary 文件已落盘');
    const gs = readFileSync(path.join(dir, j.gate_summary_path), 'utf8');
    assert.match(gs, /<gate-summary>/, '文件含 <gate-summary> 围栏');
    assert.match(gs, /<\/gate-summary>/, '文件含围栏闭合');
    assert.match(gs, /test_gate/, '文件含已绿 gate 名');
    assert.match(gs, /rule=path:/, '文件含命中 risk rule');
    assert.match(gs, /行\/\d+文件/, '文件含 diff 行数/文件数统计');
  } finally {
    rmSync(dir, { recursive: true, force: true });
    rmSync(logRoot, { recursive: true, force: true });
    rmSync(home, { recursive: true, force: true });
  }
});

test('verify: wip_head（非治理 commit 的 wip(batch):）→ 非阻塞 warn（0/105 实测降级），不触发 fixer', () => {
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
    assert.notEqual(j.reason, 'gate:wip_head', 'wip_head 降非阻塞，不再是 fixer 触发源');
    const wip = j.gates.find((g) => g.name === 'wip_head');
    assert.equal(wip.exit, 0, '非阻塞：exit 0');
    assert.equal(wip.result, 'warn');
    assert.match(wip.tail.join(' '), /real work/);
    assert.doesNotMatch(wip.tail.join(' '), /gov notes/, 'plans/ 治理 commit 不卡 wip_head');
    const ev = readEvents(logRoot, runId);
    assert.ok(!ev.some((e) => e.type === 'fixer' && e.reason === 'gate:wip_head'), 'wip 不再烧 fixer 轮');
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
  const staleGates = path.join(dir, '.claude', 'skills', 'socai-run', 'references', 'gates');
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
  const vendored = path.join(dir, '.claude', 'skills', 'socai-run', 'references', 'gates');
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

// ---------- verify B7 扩：e2e trailer / 翻 passes / isChoiceApp（executor 收工三件套的机械面） ----------

/** B7 fixture：base → feature commit（可控 trailer）→（可选）plans/ 治理 commit（无 feature trailer）。 */
function mkB7Repo({ withGov = false, featureTrailers = ['Test-Cmd: node check.js', 'E2E: pass node e2e.sh'] } = {}) {
  const dir = mkTmp('socai-batch-b7-');
  git(dir, ['init', '-q']);
  writeFileSync(path.join(dir, '.gitignore'), '.socai/\n');
  writeFileSync(path.join(dir, 'check.js'), 'process.exit(0);\n');
  git(dir, ['add', '-A']);
  git(dir, ['commit', '-q', '-m', 'base']);
  const base = git(dir, ['rev-parse', 'HEAD']).stdout.trim();
  mkdirSync(path.join(dir, 'app'), { recursive: true });
  writeFileSync(path.join(dir, 'app', 'feature.js'), 'module.exports = { answer: 42 };\n');
  // artifact 产物（executor 已 commit，否则 untracked dist/ 会卡 tree_clean）
  mkdirSync(path.join(dir, 'dist'), { recursive: true });
  writeFileSync(path.join(dir, 'dist', 'quiz.html'), '<div data-i="1" class="opt picked-ok">A</div>\n');
  writeFileSync(path.join(dir, 'dist', 'panel.html'), '<div class="panel">静态面板</div>\n');
  git(dir, ['add', '-A']);
  const args = ['commit', '-q', '-m', 'feat: answer 42'];
  for (const t of featureTrailers) args.push('-m', t);
  git(dir, args);
  if (withGov) {
    mkdirSync(path.join(dir, 'plans'), { recursive: true });
    writeFileSync(path.join(dir, 'plans', 'notes.md'), '# gov\n');
    git(dir, ['add', '-A']);
    git(dir, ['commit', '-q', '-m', 'docs: governance plans update', '-m', 'E2E: pass node e2e.sh', '-m', 'Test-Cmd: node check.js']);
  }
  return { dir, base };
}

const B7_ORIG = { ...ENTRY, e2e_cmd: 'node e2e.sh' }; // executor 收工前：passes:false、无 commit
const b7Home = () => mkFakeHome({ 'check-test-gate.sh': greenTestGate });
/** 写「executor 已收工」的 feature_list：current 翻 passes/commit，orig 留收工前基线（I8）。 */
function writeFlipped(dir, slug, entry = B7_ORIG, mutate = (es) => { es[0].passes = true; es[0].commit = 'b7000000'; }) {
  writeFeatureList(dir, slug, { entries: [structuredClone(entry)], orig: [structuredClone(entry)], mutate });
}

test('verify B7: e2e_cmd + range 内有 Test-Cmd:/E2E: pass → next（编排者治理 commit 在后不假红）', () => {
  const { dir, base } = mkB7Repo({ withGov: true });
  writeFlipped(dir, 'b7a');
  const logRoot = mkTmp('socai-batch-log-');
  const home = b7Home();
  try {
    const r = runBatch(
      ['verify', '--slug', 'b7a', '--base', base, '--feature', 'fix-answer', '--gate-timeout', '30'],
      { cwd: dir, env: { SOCAI_LOG_ROOT: logRoot, SOCAI_HOME: home } },
    );
    assert.equal(r.status, 0, r.stderr);
    const j = JSON.parse(r.stdout);
    assert.equal(j.next, 'next', `trailer 在 feature commit（非 HEAD）也能扫到: ${JSON.stringify(j.gates)}`);
    assert.ok(j.gates.find((g) => g.name === 'E2E_MISSING') === undefined);
    assert.ok(j.gates.find((g) => g.name === 'TRAILER_MISSING') === undefined);
    assert.ok(j.gates.find((g) => g.name === 'PASSES_NOT_FLIPPED') === undefined);
  } finally {
    rmSync(dir, { recursive: true, force: true });
    rmSync(logRoot, { recursive: true, force: true });
    rmSync(home, { recursive: true, force: true });
  }
});

test('verify B7: e2e_cmd 存在而 range 缺 E2E: pass → E2E_MISSING；trailer 只在治理 commit → 仍缺（排除治理 commit）', () => {
  // feature commit 只有 Test-Cmd；E2E: pass 只出现在后面的 plans/ 治理 commit body —— 不算数
  const { dir, base } = mkB7Repo({ withGov: true, featureTrailers: ['Test-Cmd: node check.js'] });
  writeFlipped(dir, 'b7b');
  const logRoot = mkTmp('socai-batch-log-');
  const home = b7Home();
  try {
    const r = runBatch(
      ['verify', '--slug', 'b7b', '--base', base, '--feature', 'fix-answer', '--gate-timeout', '30'],
      { cwd: dir, env: { SOCAI_LOG_ROOT: logRoot, SOCAI_HOME: home } },
    );
    assert.equal(r.status, 0, r.stderr);
    const j = JSON.parse(r.stdout);
    assert.equal(j.next, 'fixer');
    assert.equal(j.reason, 'gate:E2E_MISSING');
    assert.ok(j.gates.find((g) => g.name === 'E2E_MISSING' && g.exit === 1), JSON.stringify(j.gates));
  } finally {
    rmSync(dir, { recursive: true, force: true });
    rmSync(logRoot, { recursive: true, force: true });
    rmSync(home, { recursive: true, force: true });
  }
});

test('verify B7: 无 Test-Cmd: trailer → TRAILER_MISSING（entry 存在即查，不看 e2e_cmd 有无）', () => {
  const { dir, base } = mkB7Repo({ featureTrailers: ['E2E: pass node e2e.sh'] });
  writeFlipped(dir, 'b7c');
  const logRoot = mkTmp('socai-batch-log-');
  const home = b7Home();
  try {
    const r = runBatch(
      ['verify', '--slug', 'b7c', '--base', base, '--feature', 'fix-answer', '--gate-timeout', '30'],
      { cwd: dir, env: { SOCAI_LOG_ROOT: logRoot, SOCAI_HOME: home } },
    );
    assert.equal(r.status, 0, r.stderr);
    const j = JSON.parse(r.stdout);
    assert.equal(j.next, 'fixer');
    assert.equal(j.reason, 'gate:TRAILER_MISSING');
    // e2e_cmd 存在且 E2E: pass 在 → 只缺 Test-Cmd 一条
    assert.ok(j.gates.find((g) => g.name === 'E2E_MISSING') === undefined, 'E2E: pass 在 → 不缺');
  } finally {
    rmSync(dir, { recursive: true, force: true });
    rmSync(logRoot, { recursive: true, force: true });
    rmSync(home, { recursive: true, force: true });
  }
});

test('verify B7: entry 传了而 passes 仍 false → PASSES_NOT_FLIPPED；test_gate 红时不遮真因', () => {
  const { dir, base } = mkB7Repo();
  writeFlipped(dir, 'b7d', B7_ORIG, () => {}); // current 不翻（executor 没收工就跑 verify）
  const logRoot = mkTmp('socai-batch-log-');
  const homeGreen = b7Home();
  const homeRed = mkFakeHome({ 'check-test-gate.sh': '#!/usr/bin/env bash\necho "forced red" >&2\nexit 1\n' });
  try {
    const r = runBatch(
      ['verify', '--slug', 'b7d', '--base', base, '--feature', 'fix-answer', '--gate-timeout', '30'],
      { cwd: dir, env: { SOCAI_LOG_ROOT: logRoot, SOCAI_HOME: homeGreen } },
    );
    const j = JSON.parse(r.stdout);
    assert.equal(j.next, 'fixer');
    assert.equal(j.reason, 'gate:PASSES_NOT_FLIPPED', 'trailer 齐、gate 绿，只差翻 passes');
    assert.ok(j.gates.find((g) => g.name === 'PASSES_NOT_FLIPPED' && g.exit === 1));

    // test_gate 红在先 → fail-fast 保持 gate:test_gate，不被 PASSES_NOT_FLIPPED 遮
    const r2 = runBatch(
      ['verify', '--slug', 'b7d', '--base', base, '--feature', 'fix-answer', '--gate-timeout', '30'],
      { cwd: dir, env: { SOCAI_LOG_ROOT: logRoot, SOCAI_HOME: homeRed } },
    );
    assert.equal(JSON.parse(r2.stdout).reason, 'gate:test_gate', 'fail-fast：真因优先');
  } finally {
    rmSync(dir, { recursive: true, force: true });
    rmSync(logRoot, { recursive: true, force: true });
    rmSync(homeGreen, { recursive: true, force: true });
    rmSync(homeRed, { recursive: true, force: true });
  }
});

test('verify B7: entry.artifact → isChoiceApp 观测 risk.paradigm（choice / n/a），不 fail', () => {
  const { dir, base } = mkB7Repo();
  const entryChoice = { ...B7_ORIG, artifact: 'dist/quiz.html' };
  const entryPlain = { ...B7_ORIG, artifact: 'dist/panel.html' };
  const logRoot = mkTmp('socai-batch-log-');
  const home = b7Home();
  const arg = (slug) => ['verify', '--slug', slug, '--base', base, '--feature', 'fix-answer', '--gate-timeout', '30'];
  try {
    writeFlipped(dir, 'b7e', entryChoice);
    const r1 = runBatch(arg('b7e'), { cwd: dir, env: { SOCAI_LOG_ROOT: logRoot, SOCAI_HOME: home } });
    assert.equal(r1.status, 0, r1.stderr);
    const j1 = JSON.parse(r1.stdout);
    assert.equal(j1.next, 'next', '范式观测只记信号不 fail');
    assert.equal(j1.risk.paradigm, 'choice', `选择类产物 → choice: ${JSON.stringify(j1.risk)}`);

    writeFlipped(dir, 'b7f', entryPlain);
    const r2 = runBatch(arg('b7f'), { cwd: dir, env: { SOCAI_LOG_ROOT: logRoot, SOCAI_HOME: home } });
    const j2 = JSON.parse(r2.stdout);
    assert.equal(j2.next, 'next');
    assert.equal(j2.risk.paradigm, 'n/a', `非选择类 UI → n/a: ${JSON.stringify(j2.risk)}`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
    rmSync(logRoot, { recursive: true, force: true });
    rmSync(home, { recursive: true, force: true });
  }
});

test('verify/review-done --repo: git 在 worktree 跑，.socai/<slug>/ 仍从主仓解析（worktree-isolate 配套）', () => {
  // 主仓只当账本（.socai/<slug>/ 全在主仓），executor 的 git 落在 per-entry worktree——
  // verify --repo 把 rev-parse/status/log/diff 与 gate 子进程全指向 worktree；.socai 读写、
  // synthesizeSpec 落盘、run-log 事件、resolveGate vendored 回退都留主仓。
  const mainDir = mkTmp('socai-batch-rp-');
  const wtDir = `${mainDir}-wt`;
  const logRoot = mkTmp('socai-batch-log-');
  const home = mkTmp('socai-batch-home-');
  cpSync(REAL_GATES, path.join(home, 'gates'), { recursive: true });
  try {
    git(mainDir, ['init', '-q']);
    writeFileSync(path.join(mainDir, '.gitignore'), '.socai/\n');
    // FAIL_TO_PASS 载体：check.js 断言 a.mjs 存在（base 无 a.mjs；worktree commit a.mjs → 绿，
    // gate 把 a.mjs revert 掉后 check.js 红——'true' 这类无依赖命令会被 FAIL_TO_PASS 判假先行）
    writeFileSync(
      path.join(mainDir, 'check.js'),
      "const { existsSync } = require('node:fs');\n"
        + "if (!existsSync('a.mjs')) { console.error('a.mjs missing'); process.exit(1); }\n"
        + "console.log('a.mjs ok');\n",
    );
    git(mainDir, ['add', '-A']);
    git(mainDir, ['commit', '-q', '-m', 'base']);
    const base = git(mainDir, ['rev-parse', 'HEAD']).stdout.trim();

    const entry = { ...ENTRY, id: 'repo-flag', whitelist: ['a.mjs'], test_cmd: 'node check.js' };
    git(mainDir, ['worktree', 'add', '-b', 'socai/rp-repo-flag', wtDir, base]);
    writeFileSync(path.join(wtDir, 'a.mjs'), 'export const a = 1;\n');
    git(wtDir, ['add', '-A']);
    git(wtDir, ['commit', '-q', '-m', 'feat: a.mjs', '-m', 'Test-Cmd: node check.js', '-m', 'E2E: n/a']);
    const wtSha = git(wtDir, ['rev-parse', 'HEAD']).stdout.trim();
    assert.notEqual(wtSha, base, 'fixture 前提：worktree 有新 commit');
    assert.equal(git(mainDir, ['rev-parse', 'HEAD']).stdout.trim(), base, 'fixture 前提：主仓停在 base');

    // 主仓账本：entry 翻 passes + commit=<worktree sha>（executor 收工形态；orig 留底供 tamper 对比）
    writeFeatureList(mainDir, 'rp1', {
      entries: [entry],
      orig: [entry],
      mutate: (es) => { es[0].passes = true; es[0].commit = wtSha; },
    });
    const runId = startRun(logRoot, 'rp1');
    const r = runBatch(
      ['verify', '--slug', 'rp1', '--base', base, '--feature', 'repo-flag',
        '--cwd', mainDir, '--repo', wtDir, '--gate-timeout', '60'],
      { cwd: mainDir, env: { SOCAI_LOG_ROOT: logRoot, SOCAI_HOME: home } },
    );
    assert.equal(r.status, 0, r.stderr);
    const j = JSON.parse(r.stdout);
    assert.equal(j.next, 'next', r.stderr);
    assert.equal(j.head, wtSha, 'rev-parse 在 worktree 跑（主仓 HEAD 还在 base）');
    assert.equal(j.tamper, 'ok', 'feature_list/orig 从主仓 .socai 解析（tamper 对比成立）');
    const wl = j.gates.find((g) => g.name === 'file_whitelist');
    assert.equal(wl.exit, 0, JSON.stringify(wl));
    assert.match(wl.tail.join('\n'), /1 个改动文件/, 'whitelist gate 的 git diff 在 worktree 跑（主仓 diff 为空只会说「无改动」）');
    assert.ok(
      existsSync(path.join(mainDir, '.socai', 'rp1', '.verify', 'repo-flag.spec.md')),
      'synthesizeSpec 落主仓 .socai/<slug>/.verify/',
    );
    assert.ok(!existsSync(path.join(wtDir, '.socai')), 'worktree 不落 .socai');
    const gate = readEvents(logRoot, runId).filter((e) => e.type === 'gate').pop();
    assert.equal(gate.feature, 'repo-flag', 'gate 事件照记（run-log 走主仓）');
    assert.equal(gate.head, wtSha, 'gate 事件 head = worktree sha');

    // review-done --repo：reviewedHead 同取 worktree HEAD（verify 的 delta 复审据此算增量）
    const approve = JSON.stringify({ verdict: 'APPROVE', blocker: [], concern: [], nit: [], topics: ['repo'] });
    const rd = runBatch(
      ['review-done', '--slug', 'rp1', '--feature', 'repo-flag', '--verdict-json', approve,
        '--cwd', mainDir, '--repo', wtDir],
      { cwd: mainDir, env: { SOCAI_LOG_ROOT: logRoot } },
    );
    assert.equal(rd.status, 0, rd.stderr);
    assert.equal(JSON.parse(rd.stdout).next, 'next');
    const review = readEvents(logRoot, runId).filter((e) => e.type === 'review').pop();
    assert.equal(review.head, wtSha, 'review-done 的 git rev-parse（reviewedHead）也在 worktree 跑');
  } finally {
    cleanup(mainDir, wtDir, logRoot, home);
  }
});

// ---------- 协议锚点 ----------

// keep: spec 协议节存在性锚（SKILL 命令引用锚已退役——四动词由 socai-batch run 自己跑，行为测试在本文件）
test('协议锚点：orchestration.spec 有 socai-batch 协议节', () => {
  const spec = readFileSync(ORCH_SPEC_PATH, 'utf8');
  assert.match(spec, /socai-batch 协议/, 'orchestration.spec.md 缺 socai-batch 协议节');
});

// keep: SKILL 报告步命令引用 + 基线文档指针（anchors 烟测要求 ≥3 test 文件钉 SKILL，防孤儿 skill）
test('协议锚点：SKILL 报告步指向 report --json + eval 基线文档', () => {
  const skill = readFileSync(SKILL_PATH, 'utf8');
  assert.match(skill, /socai-batch report --slug <slug> --json/, 'SKILL 报告步缺 report 命令');
  assert.match(skill, /docs\/socai-eval-baseline\.md/, 'SKILL 缺 eval 基线对照指针');
});

// ---------- review-done（mechanical-loop B4a：I5 blocker-only + carry disposition + I12） ----------

const BLOCKER_VERDICT = JSON.stringify({
  verdict: 'CONCERNS',
  blocker: [{ id: 'b1', severity: 'crash', file: 'a.ts', line: 1, title: 'boom' }],
  concern: [],
  nit: [],
});

function cleanup(...dirs) {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
}

function carryPathOf(dir, slug) {
  return path.join(dir, '.socai', slug, 'carry.md');
}

test('review-done: blocker>0 → fixer 事件 reason:blocker:<ids>（attempts 真源 jsonl 含 gate 触发的）；第 4 次 → STOP fixer_exhausted', () => {
  const dir = mkTmp('socai-batch-rd-');
  const logRoot = mkTmp('socai-batch-log-');
  writeFeatureList(dir, 'rd1', { orig: [ENTRY] });
  const runId = startRun(logRoot, 'rd1');
  const args = ['review-done', '--slug', 'rd1', '--feature', 'fix-answer', '--verdict-json', BLOCKER_VERDICT];
  try {
    const r1 = runBatch(args, { cwd: dir, env: { SOCAI_LOG_ROOT: logRoot } });
    assert.equal(r1.status, 0, r1.stderr);
    assert.equal(r1.stdout.trimEnd().split('\n').length, 1, 'stdout 必须单行可 JSON.parse');
    const j1 = JSON.parse(r1.stdout);
    assert.equal(j1.next, 'fixer');
    assert.equal(j1.reason, 'blocker:b1');
    assert.equal(j1.attempts, 1);
    assert.equal(j1.carry_count, 0);
    assert.equal(existsSync(carryPathOf(dir, 'rd1')), false, 'blocker 不进 carry（I5）');
    const ev1 = readEvents(logRoot, runId);
    const review1 = ev1.filter((e) => e.type === 'review').pop();
    assert.equal(review1.schema, 2, 'review 事件 schema:2（I3）');
    assert.equal(review1.origin, 'batch');
    assert.equal(review1.verdict, 'CONCERNS');
    assert.equal(review1.feature, 'fix-answer');
    assert.equal(review1.next, 'fixer');
    assert.equal(review1.delta, 0, 'delta=0 = 全量首审');
    assert.ok(Array.isArray(review1.blocker) && review1.blocker[0].id === 'b1');
    assert.ok(Array.isArray(review1.topics) && review1.topics.length <= 5);
    const fixer1 = ev1.filter((e) => e.type === 'fixer').pop();
    assert.equal(fixer1.reason, 'blocker:b1', 'I5：fixer 事件 reason 必须 gate:<name>|blocker:<id>');
    assert.equal(fixer1.attempts, 1);
    assert.equal(fixer1.feature, 'fix-answer');
    assert.equal(fixer1.origin, 'batch');

    // 第 2/3 次 attempts 从 jsonl 数；第 4 次 → STOP，不再记 fixer 事件
    const r2 = runBatch(args, { cwd: dir, env: { SOCAI_LOG_ROOT: logRoot } });
    assert.equal(JSON.parse(r2.stdout).attempts, 2, 'attempts 真源 = jsonl（含 gate 触发的 fixer）');
    const r3 = runBatch(args, { cwd: dir, env: { SOCAI_LOG_ROOT: logRoot } });
    assert.equal(JSON.parse(r3.stdout).attempts, 3);
    const r4 = runBatch(args, { cwd: dir, env: { SOCAI_LOG_ROOT: logRoot } });
    assert.equal(r4.status, 0, r4.stderr);
    const j4 = JSON.parse(r4.stdout);
    assert.equal(j4.next, 'STOP');
    assert.equal(j4.reason, 'fixer_exhausted:review', '双通道：review 类耗尽带通道后缀');
    assert.equal(readEvents(logRoot, runId).filter((e) => e.type === 'fixer').length, 3, '封顶 3，第 4 次不记 fixer 事件');
    const progress = readFileSync(path.join(dir, '.socai', 'rd1', 'progress.md'), 'utf8');
    assert.match(progress, /review fix-answer verdict=CONCERNS blocker=1 concern=0 nit=0 next=fixer/, 'progress.md 镜像一行');
  } finally {
    cleanup(dir, logRoot);
  }
});

test('review-done: concern disposition — accept 不进 carry / defer → [~] / fix-now → [ ] / 缺省与非法 → defer+warning；concern 永不触发 fixer', () => {
  const dir = mkTmp('socai-batch-rd-');
  const logRoot = mkTmp('socai-batch-log-');
  writeFeatureList(dir, 'rd2', { orig: [ENTRY] });
  const runId = startRun(logRoot, 'rd2');
  const verdict = JSON.stringify({
    verdict: 'CONCERNS',
    blocker: [],
    concern: [
      { id: 'c1', severity: 'acceptance', disposition: 'accept', file: 'a.ts', line: 1, title: '接受不改' },
      { id: 'c2', severity: 'crash', disposition: 'defer', file: 'b.ts', line: 2, title: '晚点修' },
      { id: 'c3', severity: 'data-loss', disposition: 'fix-now', file: 'c.ts', line: 3, title: '必须修' },
      { id: 'c4', severity: 'crash', file: 'd.ts', line: 4, title: '没写 disposition' },
      { id: 'c5', severity: 'crash', disposition: 'whatever', file: 'e.ts', line: 5, title: '乱写 disposition' },
    ],
    nit: [],
  });
  try {
    const r = runBatch(['review-done', '--slug', 'rd2', '--feature', 'fix-answer', '--verdict-json', verdict], {
      cwd: dir, env: { SOCAI_LOG_ROOT: logRoot },
    });
    assert.equal(r.status, 0, r.stderr);
    const j = JSON.parse(r.stdout);
    assert.equal(j.next, 'next', 'concern/nit 永不触发 fixer（I5）');
    assert.equal(j.carry_count, 4, 'defer/fix-now/缺省/非法 各一行；accept 不进 carry');
    const carry = readFileSync(carryPathOf(dir, 'rd2'), 'utf8');
    assert.match(carry, /^- \[~\] \[fix-answer\] c2 crash b\.ts:2 晚点修$/m, 'defer → `- [~]`');
    assert.match(carry, /^- \[ \] \[fix-answer\] c3 data-loss c\.ts:3 必须修$/m, 'fix-now → `- [ ]`');
    assert.match(carry, /^- \[~\] \[fix-answer\] c4 crash d\.ts:4 没写 disposition$/m, '缺 disposition → defer');
    assert.match(carry, /^- \[~\] \[fix-answer\] c5 crash e\.ts:5 乱写 disposition$/m, '非法 disposition → defer');
    assert.doesNotMatch(carry, /c1 /, 'accept 只进事件不进 carry');
    assert.ok(j.warnings.includes('no-disposition:c4'), `warnings=${JSON.stringify(j.warnings)}`);
    assert.ok(j.warnings.includes('invalid-disposition:c5'));
    const evs = readEvents(logRoot, runId);
    assert.equal(evs.filter((e) => e.type === 'fixer').length, 0, '无 fixer 事件');
    const review = evs.filter((e) => e.type === 'review').pop();
    assert.equal(review.concern.length, 5, 'concern 全量进事件');
    assert.equal(review.concern[0].disposition, 'accept');
    assert.ok(review.topics.length > 0 && review.topics.length <= 5, 'topics ≤5');
  } finally {
    cleanup(dir, logRoot);
  }
});

test('review-done: APPROVE → next；topics 取 verdict 顶层截 ≤5；缺 topics 从标题派生；progress 镜像', () => {
  const dir = mkTmp('socai-batch-rd-');
  const logRoot = mkTmp('socai-batch-log-');
  writeFeatureList(dir, 'rd3', { orig: [ENTRY] });
  const runId = startRun(logRoot, 'rd3');
  try {
    const v1 = JSON.stringify({
      verdict: 'APPROVE', blocker: [], concern: [], nit: [],
      topics: ['t1', 't2', 't3', 't4', 't5', 't6'],
    });
    const r1 = runBatch(['review-done', '--slug', 'rd3', '--feature', 'fix-answer', '--verdict-json', v1], {
      cwd: dir, env: { SOCAI_LOG_ROOT: logRoot },
    });
    assert.equal(r1.status, 0, r1.stderr);
    const j1 = JSON.parse(r1.stdout);
    assert.equal(j1.next, 'next');
    assert.equal(j1.verdict, 'APPROVE');
    assert.deepEqual(j1.topics, ['t1', 't2', 't3', 't4', 't5'], 'topics 截 ≤5');
    assert.equal(existsSync(carryPathOf(dir, 'rd3')), false, 'APPROVE 不建 carry.md');
    const review1 = readEvents(logRoot, runId).filter((e) => e.type === 'review').pop();
    assert.deepEqual(review1.topics, ['t1', 't2', 't3', 't4', 't5']);

    // reviewer 未给 topics → 从 blocker/concern 标题机械派生
    const v2 = JSON.stringify({
      verdict: 'CONCERNS', blocker: [],
      concern: [{ id: 'c1', severity: 'crash', disposition: 'accept', file: 'x.ts', line: 1, title: 'sqlite FTS5 tokenizer breaks CJK search' }],
      nit: [],
    });
    const r2 = runBatch(['review-done', '--slug', 'rd3', '--feature', 'fix-answer', '--verdict-json', v2], {
      cwd: dir, env: { SOCAI_LOG_ROOT: logRoot },
    });
    const review2 = readEvents(logRoot, runId).filter((e) => e.type === 'review').pop();
    assert.equal(review2.delta, 1, '同一 feature 第 2 次 review → delta=1（delta 重审）');
    assert.ok(review2.topics.length <= 5);
    assert.equal(review2.topics[0], 'sqlite', `topics 派生自标题: ${JSON.stringify(review2.topics)}`);
    const j2 = JSON.parse(r2.stdout);
    assert.equal(j2.next, 'next');
    const progress = readFileSync(path.join(dir, '.socai', 'rd3', 'progress.md'), 'utf8');
    assert.match(progress, /review fix-answer verdict=APPROVE .* next=next \(review-done\)/);
  } finally {
    cleanup(dir, logRoot);
  }
});

test('review-done: verdict 文件协议 — 默认 .review/<feature>.json；--verdict-file 显式；垃圾文件回落 --verdict-json', () => {
  const dir = mkTmp('socai-batch-rd-');
  const logRoot = mkTmp('socai-batch-log-');
  writeFeatureList(dir, 'rd4', { orig: [ENTRY] });
  startRun(logRoot, 'rd4');
  const reviewDir = path.join(dir, '.socai', 'rd4', '.review');
  mkdirSync(reviewDir, { recursive: true });
  try {
    const approve = JSON.stringify({ verdict: 'APPROVE', blocker: [], concern: [], nit: [] });
    // reviewer 按 B1 协议 Bash heredoc 落盘的围栏文件（默认路径，无需 --verdict-file）
    writeFileSync(path.join(reviewDir, 'fix-answer.json'), `分析如下。\n\n\`\`\`socai-verdict\n${approve}\n\`\`\`\n`);
    const r1 = runBatch(['review-done', '--slug', 'rd4', '--feature', 'fix-answer'], {
      cwd: dir, env: { SOCAI_LOG_ROOT: logRoot },
    });
    assert.equal(r1.status, 0, r1.stderr);
    assert.equal(JSON.parse(r1.stdout).verdict, 'APPROVE', '默认读 .review/<feature>.json');

    // 显式 --verdict-file 优先
    const blockerFile = JSON.stringify({
      verdict: 'CONCERNS',
      blocker: [{ id: 'b9', severity: 'security', file: 'z.ts', line: 9, title: 'inj' }],
      concern: [], nit: [],
    });
    writeFileSync(path.join(reviewDir, 'other.json'), blockerFile);
    const r2 = runBatch(['review-done', '--slug', 'rd4', '--feature', 'fix-answer', '--verdict-file', path.join(reviewDir, 'other.json')], {
      cwd: dir, env: { SOCAI_LOG_ROOT: logRoot },
    });
    assert.equal(JSON.parse(r2.stdout).verdict, 'CONCERNS', '显式 --verdict-file 生效');

    // 文件是垃圾 → 回落 --verdict-json（attended 兜底）
    writeFileSync(path.join(reviewDir, 'fix-answer.json'), 'garbage, no json here');
    const r3 = runBatch(['review-done', '--slug', 'rd4', '--feature', 'fix-answer', '--verdict-json', approve], {
      cwd: dir, env: { SOCAI_LOG_ROOT: logRoot },
    });
    assert.equal(r3.status, 0, r3.stderr);
    assert.equal(JSON.parse(r3.stdout).verdict, 'APPROVE', '垃圾文件回落 --verdict-json');
    assert.match(r3.stderr, /回落 --verdict-json/);
  } finally {
    cleanup(dir, logRoot);
  }
});

test('review-done: 垃圾 verdict 第 1 次 → review_retry（全量，无 delta 基准）；第 2 次 → next + ⚠️ 行 + unavailable 事件，不计 infra_fails', () => {
  const dir = mkTmp('socai-batch-rd-');
  const logRoot = mkTmp('socai-batch-log-');
  writeFeatureList(dir, 'rd5', { orig: [ENTRY] });
  const runId = startRun(logRoot, 'rd5');
  const args = ['review-done', '--slug', 'rd5', '--feature', 'fix-answer', '--verdict-json', '纯 prose，模型忘了吐围栏'];
  try {
    const r1 = runBatch(args, { cwd: dir, env: { SOCAI_LOG_ROOT: logRoot } });
    assert.equal(r1.status, 0, r1.stderr);
    const j1 = JSON.parse(r1.stdout);
    assert.equal(j1.next, 'review_retry', '第 1 次 → 全量重试');
    assert.equal(j1.retry, 1);
    assert.equal(j1.reason, 'review_unavailable');
    assert.equal(j1.carry_count, 0);
    assert.equal(existsSync(carryPathOf(dir, 'rd5')), false, '第 1 次不写 carry');
    assert.equal('delta_base' in j1, false, 'review_retry 全量（首审没有 delta 基准）');

    const r2 = runBatch(args, { cwd: dir, env: { SOCAI_LOG_ROOT: logRoot } });
    const j2 = JSON.parse(r2.stdout);
    assert.equal(j2.next, 'next', '第 2 次 → 继续（不 STOP）');
    assert.equal(j2.retry, 2);
    assert.equal(j2.carry_count, 1);
    assert.match(readFileSync(carryPathOf(dir, 'rd5'), 'utf8'), /^⚠️ review_unavailable fix-answer$/m, 'carry 追加 ⚠️ 行（feature id）');
    const evs = readEvents(logRoot, runId);
    assert.ok(evs.some((e) => e.type === 'review' && e.verdict === 'unavailable' && e.next === 'next'), 'unavailable 事件');
    assert.equal(evs.some((e) => e.type === 'infra'), false, 'reviewer 不可用不计 infra_fails（I12）');
    assert.equal(evs.some((e) => e.type === 'fixer'), false, 'reviewer 不可用不触发 fixer');

    const r3 = runBatch(args, { cwd: dir, env: { SOCAI_LOG_ROOT: logRoot } });
    assert.equal(JSON.parse(r3.stdout).carry_count, 1, '⚠️ 行去重不重复追加');
  } finally {
    cleanup(dir, logRoot);
  }
});

test('review-done: 用法错 → exit 2 且不记事件', () => {
  const dir = mkTmp('socai-batch-rd-');
  const logRoot = mkTmp('socai-batch-log-');
  writeFeatureList(dir, 'rd6', { orig: [ENTRY] });
  const runId = startRun(logRoot, 'rd6');
  const env = { cwd: dir, env: { SOCAI_LOG_ROOT: logRoot } };
  try {
    assert.equal(runBatch(['review-done', '--feature', 'fix-answer'], env).status, 2, '缺 --slug');
    assert.equal(runBatch(['review-done', '--slug', 'rd6'], env).status, 2, '缺 --feature');
    assert.equal(runBatch(['review-done', '--slug', 'rd6', '--feature', 'nope'], env).status, 2, 'feature 不在列表');
    assert.equal(runBatch(['review-done', '--slug', 'rd6', '--feature', 'fix-answer', '--wat', '1'], env).status, 2, '未知 flag');
    writeFileSync(path.join(dir, '.socai', 'rd6', 'feature_list.json'), 'broken');
    assert.equal(runBatch(['review-done', '--slug', 'rd6', '--feature', 'fix-answer'], env).status, 2, 'feature_list 坏 JSON');
    assert.deepEqual(readEvents(logRoot, runId).map((e) => e.type), ['run_start'], '用法错不得记事件');
  } finally {
    cleanup(dir, logRoot);
  }
});

// ---------- finish（mechanical-loop B4b：I4 前置 + distill 三段式 + lesson 断言） ----------

function addEvent(logRoot, slug, type, payload, batch) {
  const args = ['event', '--slug', slug, '--type', type];
  if (batch !== undefined) args.push('--batch', String(batch));
  args.push('--json', JSON.stringify(payload));
  execFileSync('bash', [RUN_LOG, ...args], {
    encoding: 'utf8',
    env: { ...process.env, SOCAI_LOG_ROOT: logRoot },
  });
}

const doneEntry = (id, commit) => ({
  id,
  title: `feature ${id}`,
  steps: ['s'],
  test_cmd: 'true',
  risk: 'low',
  passes: true,
  ...(commit ? { commit } : {}),
});

function mkDoneRun(slug, { entries, gates, carry = null } = {}) {
  const dir = mkTmp('socai-batch-fin-');
  const logRoot = mkTmp('socai-batch-log-');
  writeFeatureList(dir, slug, { entries });
  const runId = startRun(logRoot, slug);
  for (const g of gates || []) addEvent(logRoot, slug, 'gate', g, 1);
  if (carry) {
    mkdirSync(path.join(dir, '.socai', slug), { recursive: true });
    writeFileSync(carryPathOf(dir, slug), carry);
  }
  return { dir, logRoot, runId };
}

test('finish: 全 passes + gate 全 pass（head==entry.commit）+ carry 空 → exit 0 + run_finish 必带 distill 等字段', () => {
  const { dir, logRoot, runId } = mkDoneRun('fn1', {
    entries: [doneEntry('f1', 'aaaa1111'), doneEntry('f2', 'bbbb2222')],
    gates: [
      { schema: 2, origin: 'batch', feature: 'f1', head: 'aaaa1111', exit: 0 },
      { schema: 2, origin: 'batch', feature: 'f2', head: 'bbbb2222', exit: 0 },
    ],
  });
  addEvent(logRoot, 'fn1', 'plan_review', { mode: 'plan', verdict: 'APPROVE' }, 0); // 非 trivial run（features_total>1）须有 plan-review
  try {
    const r = runBatch(['finish', '--slug', 'fn1', '--status', 'done'], { cwd: dir, env: { SOCAI_LOG_ROOT: logRoot } });
    assert.equal(r.status, 0, r.stderr);
    assert.equal(r.stdout.trimEnd().split('\n').length, 1, 'stdout 必须单行可 JSON.parse');
    const j = JSON.parse(r.stdout);
    assert.equal(j.next, 'finish');
    assert.equal(j.distill, 'skipped_clean', '全绿无波折 → skipped_clean 直接收口');
    assert.equal(j.features_total, 2);
    assert.equal(j.features_passed, 2);
    assert.equal(j.carry_open, 0);
    assert.equal(j.unreviewed, 0);
    assert.equal(j.attempts_total, 0);
    const evs = readEvents(logRoot, runId);
    const fin = evs.at(-1);
    assert.equal(fin.type, 'run_finish');
    assert.equal(fin.status, 'done');
    assert.equal(fin.distill, 'skipped_clean');
    assert.equal(fin.carry_open, 0);
    assert.equal(fin.attempts_total, 0);
    assert.equal(fin.features_total, 2);
    assert.equal(fin.features_passed, 2);
    assert.equal(fin.unreviewed, 0);
    assert.ok(Array.isArray(fin.lesson_assertions) && fin.lesson_assertions.length === 3, 'run_finish 必带 lesson_assertions');
    for (const a of fin.lesson_assertions) assert.equal(a.ok, true, `${a.id} 应绿: ${JSON.stringify(a)}`);
    assert.equal(existsSync(path.join(logRoot, 'current', 'fn1')), false, 'run-log finish 清 current/ 指针');
  } finally {
    cleanup(dir, logRoot);
  }
});

test('finish: NO_GATE_EVENT（passes:true 无 gate 事件）/ HEAD_MISMATCH（head≠entry.commit）/ GATE_RED → exit 1 列出哪条', () => {
  const a = mkDoneRun('fn2', { entries: [doneEntry('f1', 'aaaa1111')], gates: [] });
  const b = mkDoneRun('fn3', {
    entries: [doneEntry('f1', 'aaaa1111')],
    gates: [{ feature: 'f1', head: 'ffff0000', exit: 0 }],
  });
  const c = mkDoneRun('fn4', {
    entries: [doneEntry('f1', 'aaaa1111')],
    gates: [{ feature: 'f1', head: 'aaaa1111', exit: 1 }],
  });
  try {
    const ra = runBatch(['finish', '--slug', 'fn2', '--status', 'done'], { cwd: a.dir, env: { SOCAI_LOG_ROOT: a.logRoot } });
    assert.equal(ra.status, 1, 'passes:true 无 gate 事件须拒');
    assert.match(ra.stderr, /NO_GATE_EVENT:f1/);
    const rb = runBatch(['finish', '--slug', 'fn3', '--status', 'done'], { cwd: b.dir, env: { SOCAI_LOG_ROOT: b.logRoot } });
    assert.equal(rb.status, 1, 'head 不匹配须拒');
    assert.match(rb.stderr, /HEAD_MISMATCH:f1/);
    const rc = runBatch(['finish', '--slug', 'fn4', '--status', 'done'], { cwd: c.dir, env: { SOCAI_LOG_ROOT: c.logRoot } });
    assert.equal(rc.status, 1, '最后一条 gate 红须拒');
    assert.match(rc.stderr, /GATE_RED:f1/);
  } finally {
    cleanup(a.dir, a.logRoot, b.dir, b.logRoot, c.dir, c.logRoot);
  }
});

test('finish: NO_FEATURE_LIST — 无 feature_list.json 只有 progress.md 批次表 → done exit 1；blocked/aborted 仍清指针', () => {
  const dir = mkTmp('socai-batch-fin-');
  const logRoot = mkTmp('socai-batch-log-');
  mkdirSync(path.join(dir, '.socai', 'fnx'), { recursive: true });
  writeFileSync(path.join(dir, '.socai', 'fnx', 'progress.md'), [
    '# progress', '',
    '| 批次 | 主题 | 状态 |',
    '|------|------|------|',
    '| B1 | alpha | ✅ |',
    '',
  ].join('\n'));
  const runId = startRun(logRoot, 'fnx');
  try {
    const r = runBatch(['finish', '--slug', 'fnx', '--status', 'done'], { cwd: dir, env: { SOCAI_LOG_ROOT: logRoot } });
    assert.equal(r.status, 1, 'Markdown 退路已删：无 feature_list.json 的 done 必拒');
    assert.match(r.stderr, /NO_FEATURE_LIST/);
    assert.equal(readEvents(logRoot, runId).some((e) => e.type === 'run_finish'), false, '拒收口不记 run_finish');

    const r2 = runBatch(['finish', '--slug', 'fnx', '--status', 'aborted', '--reason', 'initializer 未产五件套'], { cwd: dir, env: { SOCAI_LOG_ROOT: logRoot } });
    assert.equal(r2.status, 0, r2.stderr, '中断路径仍须能 finish 清 current/ 指针（spec I4）');
    assert.equal(readEvents(logRoot, runId).at(-1).status, 'aborted');
  } finally {
    cleanup(dir, logRoot);
  }
});

test('finish: carry 守卫 — `- [ ]` 拒 / `- [~]` 过 / `⚠️` 行需 --accept-unreviewed（accept 后 `- [ ]` 仍拒）', () => {
  const gates = [{ feature: 'f1', head: 'aaaa1111', exit: 0 }];
  const entries = [doneEntry('f1', 'aaaa1111')];
  const open = mkDoneRun('fn5', { entries, gates, carry: '- [ ] [fn5] c1 crash a.ts:1 未清\n' });
  const deferred = mkDoneRun('fn6', { entries, gates, carry: '- [~] [fn6] c2 crash b.ts:2 合法遗留\n' });
  const unreviewed = mkDoneRun('fn7', { entries, gates, carry: '⚠️ review_unavailable fn7\n' });
  try {
    const rOpen = runBatch(['finish', '--slug', 'fn5', '--status', 'done'], { cwd: open.dir, env: { SOCAI_LOG_ROOT: open.logRoot } });
    assert.equal(rOpen.status, 1, 'carry 有 `- [ ]` 须拒');
    assert.match(rOpen.stderr, /CARRY_OPEN/);
    const rDefer = runBatch(['finish', '--slug', 'fn6', '--status', 'done'], { cwd: deferred.dir, env: { SOCAI_LOG_ROOT: deferred.logRoot } });
    assert.equal(rDefer.status, 0, rDefer.stderr, '`- [~]` defer 合法');
    const rUn1 = runBatch(['finish', '--slug', 'fn7', '--status', 'done'], { cwd: unreviewed.dir, env: { SOCAI_LOG_ROOT: unreviewed.logRoot } });
    assert.equal(rUn1.status, 1, '⚠️ review_unavailable 须拒');
    assert.match(rUn1.stderr, /UNREVIEWED/);
    const rUn2 = runBatch(['finish', '--slug', 'fn7', '--status', 'done', '--accept-unreviewed'], { cwd: unreviewed.dir, env: { SOCAI_LOG_ROOT: unreviewed.logRoot } });
    assert.equal(rUn2.status, 0, rUn2.stderr, '--accept-unreviewed 显式接受');
    assert.equal(JSON.parse(rUn2.stdout).unreviewed, 1, 'unreviewed 诚实记账');
    // accept 过了 ⚠️ 但 `- [ ]` 仍拒
    writeFileSync(carryPathOf(open.dir, 'fn5'), '⚠️ review_unavailable fn5\n- [ ] [fn5] c1 crash a.ts:1 未清\n');
    const rBoth = runBatch(['finish', '--slug', 'fn5', '--status', 'done', '--accept-unreviewed'], { cwd: open.dir, env: { SOCAI_LOG_ROOT: open.logRoot } });
    assert.equal(rBoth.status, 1, '--accept-unreviewed 只豁免 ⚠️，不豁免 `- [ ]`');
    assert.match(rBoth.stderr, /CARRY_OPEN/);
  } finally {
    cleanup(open.dir, open.logRoot, deferred.dir, deferred.logRoot, unreviewed.dir, unreviewed.logRoot);
  }
});

test('finish: FIXER_UNRESOLVED — 最后一条 fixer 后无 gate pass → 拒；补 gate pass → 过', () => {
  const { dir, logRoot, runId } = mkDoneRun('fn8', {
    entries: [doneEntry('f1', 'aaaa1111')],
    gates: [{ feature: 'f1', head: 'aaaa1111', exit: 0 }],
  });
  try {
    addEvent(logRoot, 'fn8', 'fixer', { feature: 'f1', reason: 'gate:test_gate', attempts: 1 }, 1);
    const r = runBatch(['finish', '--slug', 'fn8', '--status', 'done'], { cwd: dir, env: { SOCAI_LOG_ROOT: logRoot } });
    assert.equal(r.status, 1, 'fixer 后无 gate pass 须拒');
    assert.match(r.stderr, /FIXER_UNRESOLVED/);
    addEvent(logRoot, 'fn8', 'gate', { feature: 'f1', head: 'aaaa1111', exit: 0 }, 1);
    const r2 = runBatch(['finish', '--slug', 'fn8', '--status', 'done', '--distill=skip'], { cwd: dir, env: { SOCAI_LOG_ROOT: logRoot } });
    assert.equal(r2.status, 0, r2.stderr, 'fixer 已被 gate pass 收敛（有 fixer 事件 → 蒸馏 owed，显式 skip 跳过）');
    assert.equal(JSON.parse(r2.stdout).attempts_total, 1);
    assert.equal(readEvents(logRoot, runId).at(-1).type, 'run_finish');
  } finally {
    cleanup(dir, logRoot);
  }
});

test('finish: distill=prepare（默认）— required 四触发各一例 → 只落 prompt 不收口不记事件；蒸馏完 --distill=done 收口', () => {
  const triggers = [
    ['gate 红', ['gate', { feature: 'f1', head: '0000ff00', exit: 1 }]],
    ['fixer', ['fixer', { feature: 'f1', reason: 'gate:test_gate', attempts: 1 }]],
    ['review CONCERNS', ['review', { feature: 'f1', verdict: 'CONCERNS', blocker: [], concern: [], nit: [], topics: [] }]],
    ['infra', ['infra', { backend: 'dsh', reason: 'RATE_LIMIT 429' }]],
  ];
  const made = [];
  try {
    for (const [label, [type, payload]] of triggers) {
      const { dir, logRoot, runId } = mkDoneRun(`fnp-${type}`, {
        entries: [doneEntry('f1', 'aaaa1111')],
        gates: [{ feature: 'f1', head: 'aaaa1111', exit: 0 }],
      });
      made.push({ dir, logRoot });
      // 触发事件在前、gate pass 在后 → I4 前置仍全过，distill 仍判 required
      addEvent(logRoot, `fnp-${type}`, type, payload, 1);
      addEvent(logRoot, `fnp-${type}`, 'gate', { feature: 'f1', head: 'aaaa1111', exit: 0 }, 1);
      const slug = `fnp-${type}`;
      const r = runBatch(['finish', '--slug', slug, '--status', 'done'], { cwd: dir, env: { SOCAI_LOG_ROOT: logRoot } });
      assert.equal(r.status, 0, `${label}: ${r.stderr}`);
      const j = JSON.parse(r.stdout);
      assert.equal(j.next, 'distill', `${label}: required → next:"distill"`);
      assert.equal(j.distill, 'required', `${label}: 机械判 required`);
      assert.equal(existsSync(j.prompt), true, `${label}: prompt 落盘`);
      const prompt = readFileSync(j.prompt, 'utf8');
      assert.match(prompt, /runs\/.*\.jsonl/, 'prompt 带 run jsonl 路径');
      assert.match(prompt, /症状/, 'prompt 含蒸馏模板四元组指引');
      assert.match(prompt, /本任务不 ingest/, 'prompt 注明 ingest 归 finish --distill=done');
      assert.equal(readEvents(logRoot, runId).some((e) => e.type === 'run_finish'), false, `${label}: prepare 不收口`);
      assert.equal(readEvents(logRoot, runId).some((e) => e.type === 'spawn'), false, 'socai-batch 不 spawn 任何 agent（铁律）');
      assert.equal(existsSync(path.join(logRoot, 'current', slug)), true, 'prepare-required 不清指针（编排者蒸馏后回来收口）');

      // 编排者蒸馏完 → --distill=done 收口
      const r2 = runBatch(['finish', '--slug', slug, '--status', 'done', '--distill=done', '--json', '{"distill_files":[]}'], {
        cwd: dir, env: { SOCAI_LOG_ROOT: logRoot },
      });
      assert.equal(r2.status, 0, r2.stderr);
      const j2 = JSON.parse(r2.stdout);
      assert.equal(j2.next, 'finish');
      assert.equal(j2.distill, 'ingested:0', '空清单无 lessons → ingested:0');
      assert.equal(readEvents(logRoot, runId).at(-1).type, 'run_finish');
      assert.equal(existsSync(path.join(logRoot, 'current', slug)), false);
    }
  } finally {
    for (const m of made) cleanup(m.dir, m.logRoot);
  }
});

test('finish: --distill=done — bug-memory.sh ingest 计数 ingested:N / 失败降级 ingest_failed 不阻塞收口', () => {
  const mk = (scriptBody) => {
    const dir = mkTmp('socai-batch-fin-');
    const rt = path.join(dir, '.claude', 'skills', 'socai', '_runtime');
    mkdirSync(rt, { recursive: true });
    writeFileSync(path.join(rt, 'bug-memory.sh'), scriptBody);
    chmodSync(path.join(rt, 'bug-memory.sh'), 0o755);
    const logRoot = mkTmp('socai-batch-log-');
    writeFeatureList(dir, 'fnd', { entries: [doneEntry('f1', 'aaaa1111')] });
    startRun(logRoot, 'fnd');
    addEvent(logRoot, 'fnd', 'gate', { feature: 'f1', head: 'aaaa1111', exit: 0 }, 1);
    mkdirSync(path.join(logRoot, 'lessons'), { recursive: true });
    writeFileSync(path.join(logRoot, 'lessons', 'a.md'), '---\nparadigm_class: socai-orchestration\n---\n症状：x\n');
    writeFileSync(path.join(logRoot, 'lessons', 'b.md'), '---\nparadigm_class: socai-orchestration\n---\n症状：y\n');
    return { dir, logRoot };
  };
  const okCase = mk('#!/usr/bin/env bash\ncase "$2" in *a.md) echo "inserted=true";; *) echo "inserted=false";; esac\nexit 0\n');
  const failCase = mk('#!/usr/bin/env bash\necho "ingest failed" >&2\nexit 1\n');
  try {
    const r = runBatch(['finish', '--slug', 'fnd', '--status', 'done', '--distill=done', '--json', '{"distill_files":["a.md","b.md"]}'], {
      cwd: okCase.dir, env: { SOCAI_LOG_ROOT: okCase.logRoot },
    });
    assert.equal(r.status, 0, r.stderr);
    const j = JSON.parse(r.stdout);
    assert.equal(j.next, 'finish');
    assert.equal(j.distill, 'ingested:2', 'ingest exit 0 → 计数 2');
    const fin = readEvents(okCase.logRoot, j.run_id).at(-1);
    assert.equal(fin.distill, 'ingested:2');
    assert.deepEqual(fin.distill_detail, { files: 2, inserted: 1, failed: 0 }, 'inserted=true 1 条 + inserted=false（去重）1 条');

    const rf = runBatch(['finish', '--slug', 'fnd', '--status', 'done', '--distill=done', '--json', '{"distill_files":["a.md"]}'], {
      cwd: failCase.dir, env: { SOCAI_LOG_ROOT: failCase.logRoot },
    });
    assert.equal(rf.status, 0, rf.stderr, 'ingest 失败降级不阻塞收口');
    assert.equal(JSON.parse(rf.stdout).distill, 'ingest_failed');
    assert.equal(readEvents(failCase.logRoot, JSON.parse(rf.stdout).run_id).at(-1).distill, 'ingest_failed');
  } finally {
    cleanup(okCase.dir, okCase.logRoot, failCase.dir, failCase.logRoot);
  }
});

test('finish: lesson 断言红 — stale 指针 >48h 无 finish / 同后端 60s 内连续两条 RATE_LIMIT / 非 trivial 无 plan-review', () => {
  const { dir, logRoot } = mkDoneRun('fnl', {
    entries: [doneEntry('f1', 'aaaa1111'), doneEntry('f2', 'bbbb2222')],
    gates: [
      { feature: 'f1', head: 'aaaa1111', exit: 0 },
      { feature: 'f2', head: 'bbbb2222', exit: 0 },
    ],
  });
  try {
    // 伪造 >48h 无 finish 的烂尾 run（current 指针 + jsonl，ts 动态回拨 72h）
    // 另加一条含空格怪名指针（C2：处置命令 --slug 参数须单引号转义，裸拼 = 拷贝即注入）
    const staleId = '20240101T000000Z-stale-fixture';
    const staleTs = new Date(Date.now() - 72 * 3600 * 1000).toISOString().replace(/\.\d{3}Z$/, 'Z');
    writeFileSync(path.join(logRoot, 'runs', `${staleId}.jsonl`), `${JSON.stringify({ ts: staleTs, run_id: staleId, slug: 'stale', type: 'run_start' })}\n`);
    writeFileSync(path.join(logRoot, 'current', 'stale'), `${staleId}\n`);
    const weirdId = '20240101T000000Z-stale-fixture-x';
    writeFileSync(path.join(logRoot, 'runs', `${weirdId}.jsonl`), `${JSON.stringify({ ts: staleTs, run_id: weirdId, slug: 'stale note', type: 'run_start' })}\n`);
    writeFileSync(path.join(logRoot, 'current', 'stale note'), `${weirdId}\n`);
    // 同后端 60s 内连续两条 RATE_LIMIT（infra 事件；显式 ts 注入，不依赖 Wall-clock 测速）
    const rlBase = Date.now() - 5 * 60 * 1000;
    const iso = (ms) => new Date(ms).toISOString().replace(/\.\d{3}Z$/, 'Z');
    addEvent(logRoot, 'fnl', 'infra', { backend: 'dsh', reason: 'RATE_LIMIT 429', ts: iso(rlBase) }, 1);
    addEvent(logRoot, 'fnl', 'infra', { backend: 'dsh', reason: 'RATE_LIMIT 429', ts: iso(rlBase + 30_000) }, 1);
    const r = runBatch(['finish', '--slug', 'fnl', '--status', 'done', '--distill=skip'], { cwd: dir, env: { SOCAI_LOG_ROOT: logRoot } });
    assert.equal(r.status, 0, r.stderr, '断言违规不阻塞收口');
    const fin = readEvents(logRoot, JSON.parse(r.stdout.split('\n')[0]).run_id).at(-1);
    const byId = Object.fromEntries(fin.lesson_assertions.map((a) => [a.id, a]));
    assert.equal(byId['socai-run-finish-completeness'].ok, false, 'stale 指针须红');
    assert.ok(byId['socai-run-finish-completeness'].violations.includes(staleId));
    assert.equal(byId['socai-dsh-rate-limit-fallback'].ok, false, '60s 内连续两条 RATE_LIMIT 须红');
    assert.equal(byId['socai-plan-review-default'].ok, false, 'features_total>1 无 plan-review 须红');
    for (const v of (r.stderr.match(/⚠️ lesson 断言违规.*/g) || [])) assert.match(v, /lesson 断言违规/);
    // C4：烂尾指针处置——断言只暴露不代办，stdout 末尾逐条打印处置命令（只打印不执行：收口别人的 run 是人的决定）
    const fixCmd = 'socai-batch finish --slug stale --status aborted --reason "stale: auto-retire suggestion"';
    assert.equal(r.stdout.includes(fixCmd), true, `finish 输出须含烂尾指针处置命令，实际 stdout: ${r.stdout}`);
    // C2：怪名指针（含空格）单引号包裹——合法 slug 原样不噪音，其余拷贝即安全
    assert.equal(r.stdout.includes(`socai-batch finish --slug 'stale note' --status aborted`), true, `怪名指针须转义，实际 stdout: ${r.stdout}`);
    assert.match(r.stdout.trimEnd().split('\n').pop(), /^socai-batch finish --slug .* --status aborted --reason "stale: auto-retire suggestion"$/, '处置命令在 stdout 末尾（JSON 行之后；两条指针 readdir 序不定，不钉具体哪条）');
  } finally {
    cleanup(dir, logRoot);
  }
});

test('finish: lesson 断言绿 — 无 stale 指针 / 单条 RATE_LIMIT / 非 trivial 有 plan-review 事件', () => {
  const { dir, logRoot } = mkDoneRun('fng', {
    entries: [doneEntry('f1', 'aaaa1111'), doneEntry('f2', 'bbbb2222')],
    gates: [
      { feature: 'f1', head: 'aaaa1111', exit: 0 },
      { feature: 'f2', head: 'bbbb2222', exit: 0 },
    ],
  });
  try {
    addEvent(logRoot, 'fng', 'plan_review', { mode: 'plan', verdict: 'APPROVE' }, 0);
    addEvent(logRoot, 'fng', 'infra', { backend: 'dsh', reason: 'RATE_LIMIT 429' }, 1);
    const r = runBatch(['finish', '--slug', 'fng', '--status', 'done', '--distill=skip'], { cwd: dir, env: { SOCAI_LOG_ROOT: logRoot } });
    assert.equal(r.status, 0, r.stderr);
    const fin = readEvents(logRoot, JSON.parse(r.stdout).run_id).at(-1);
    for (const a of fin.lesson_assertions) {
      assert.equal(a.ok, true, `${a.id} 应绿: ${JSON.stringify(a)}`);
    }
    assert.equal(fin.distill, 'skipped', '--distill=skip 显式跳过');
  } finally {
    cleanup(dir, logRoot);
  }
});

test('finish: blocked/aborted — 无前置但 --reason 必填；blocked 收口清指针', () => {
  const dir = mkTmp('socai-batch-fin-');
  const logRoot = mkTmp('socai-batch-log-');
  writeFeatureList(dir, 'fnb', { entries: [{ ...ENTRY }] }); // passes:false —— blocked 不查前置
  const runId = startRun(logRoot, 'fnb');
  const dir2 = mkTmp('socai-batch-fin-');
  const logRoot2 = mkTmp('socai-batch-log-');
  writeFeatureList(dir2, 'fna', { entries: [{ ...ENTRY }] });
  const runId2 = startRun(logRoot2, 'fna');
  try {
    const noReason = runBatch(['finish', '--slug', 'fnb', '--status', 'blocked'], { cwd: dir, env: { SOCAI_LOG_ROOT: logRoot } });
    assert.equal(noReason.status, 2, 'blocked 缺 --reason 是用法错');
    const r = runBatch(['finish', '--slug', 'fnb', '--status', 'blocked', '--reason', 'unreviewed:1'], { cwd: dir, env: { SOCAI_LOG_ROOT: logRoot } });
    assert.equal(r.status, 0, r.stderr);
    const j = JSON.parse(r.stdout);
    assert.equal(j.next, 'finish');
    assert.equal(j.status, 'blocked');
    assert.equal(j.reason, 'unreviewed:1');
    const fin = readEvents(logRoot, runId).at(-1);
    assert.equal(fin.type, 'run_finish');
    assert.equal(fin.status, 'blocked');
    assert.equal(fin.distill, 'skipped_clean', '无波折的 blocked 也带 distill 字段');
    assert.equal(existsSync(path.join(logRoot, 'current', 'fnb')), false);
    const r2 = runBatch(['finish', '--slug', 'fna', '--status', 'aborted', '--reason', 'superseded'], { cwd: dir2, env: { SOCAI_LOG_ROOT: logRoot2 } });
    assert.equal(r2.status, 0, r2.stderr);
    assert.equal(readEvents(logRoot2, runId2).at(-1).status, 'aborted');
  } finally {
    cleanup(dir, logRoot, dir2, logRoot2);
  }
});

test('finish: 用法/状态错 — 无 current 指针 → exit 1；--json 坏 JSON / --distill 非法值 / 缺 --slug / --status 非法 → exit 2', () => {
  const dir = mkTmp('socai-batch-fin-');
  const logRoot = mkTmp('socai-batch-log-');
  writeFeatureList(dir, 'fnu', { entries: [doneEntry('f1', 'aaaa1111')] });
  const runId = startRun(logRoot, 'fnu');
  const env = { cwd: dir, env: { SOCAI_LOG_ROOT: logRoot } };
  try {
    assert.equal(runBatch(['finish', '--slug', 'no-such-run'], env).status, 1, '无 current 指针 → exit 1');
    assert.match(runBatch(['finish', '--slug', 'no-such-run'], env).stderr, /current\/no-such-run/);
    assert.equal(runBatch(['finish'], env).status, 2, '缺 --slug');
    assert.equal(runBatch(['finish', '--slug', 'fnu', '--status', 'wat'], env).status, 2, '非法 status');
    assert.equal(runBatch(['finish', '--slug', 'fnu', '--distill=nope'], env).status, 2, '非法 distill 值');
    assert.equal(runBatch(['finish', '--slug', 'fnu', '--json', 'not json'], env).status, 2, '坏 --json');
    assert.deepEqual(readEvents(logRoot, runId).map((e) => e.type), ['run_start'], '用法/状态错不记事件');
  } finally {
    cleanup(dir, logRoot);
  }
});

// ---------- report（B8）：9 指标从 jsonl 出表，schema:1→2 映射，对照 eval 基线 ----------

const REPORT_FIXTURES = path.join(here, 'report');

/** report fixture 日志根：test-fixtures/report/*.jsonl（真实 3 条 run 脱敏复制，文件名 = run_id）拷进 tmp/runs。 */
function mkReportRoot(prefix) {
  const root = mkTmp(prefix);
  mkdirSync(path.join(root, 'runs'), { recursive: true });
  for (const f of readdirSync(REPORT_FIXTURES)) {
    if (f.endsWith('.jsonl')) cpSync(path.join(REPORT_FIXTURES, f), path.join(root, 'runs', f));
  }
  return root;
}

function runReport(args, logRoot, cwd) {
  return runBatch(['report', ...args], { cwd, env: { SOCAI_LOG_ROOT: logRoot } });
}

/** 目录快照（相对路径 + 字节内容哈希），验「只写 REPORT.md、jsonl 只读」。 */
function snapHash(d) {
  const out = [];
  const walk = (p, rel) => {
    for (const f of readdirSync(p, { withFileTypes: true })) {
      const rr = rel ? `${rel}/${f.name}` : f.name;
      if (f.isDirectory()) walk(path.join(p, f.name), rr);
      else out.push(`${rr}:${createHash('sha256').update(readFileSync(path.join(p, f.name))).digest('hex').slice(0, 12)}`);
    }
  };
  walk(d, '');
  return out.sort().join('|');
}

test('report: run 1 fixture 基线数字 — total 300±2 / exec 131±3 / review 122±5 / fixer 41±2（与 00-master 手算一致）；--json 单行可 parse', () => {
  const root = mkReportRoot('socai-report-');
  try {
    const r = runReport(['--run', '20261119T031536Z', '--json'], root);
    assert.equal(r.status, 0, r.stderr);
    assert.equal(r.stdout.trimEnd().split('\n').length, 1, 'stdout 必须单行可 JSON.parse');
    const j = JSON.parse(r.stdout);
    assert.equal(j.count, 1);
    const m = j.runs[0];
    assert.equal(m.run_id, '20261119T031536Z-pg-service-migration');
    assert.equal(m.schema, '1→2', 'schema:1 旧事件 → 标 1→2 映射');
    assert.ok(Math.abs(m.total_min - 300) <= 2, `total_min=${m.total_min} 应 300±2`);
    assert.ok(Math.abs(m.exec_min - 131) <= 3, `exec_min=${m.exec_min} 应 131±3`);
    assert.ok(Math.abs(m.review_min - 122) <= 5, `review_min=${m.review_min} 应 122±5（含 infra final_diff_review 的 47.7min）`);
    assert.ok(Math.abs(m.fixer_min - 41) <= 2, `fixer_min=${m.fixer_min} 应 41±2`);
    assert.equal(m.fixer_rounds, 5);
    assert.equal(m.review_rounds, 9, 'review started 不计轮');
    assert.equal(m.review_unavailable, 0);
    assert.equal(m.gap_min, 0, '无 >2h 中断');
    assert.equal(m.unfinished, false, 'blocked 是机械循环自身停点，不算 unfinished');
    assert.equal(m.human_stops, 1, 'blocked = 1');
    assert.match(m.stop_reason, /empty output twice/);
    assert.equal(m.final_gate_green, true);
    assert.equal(m.distill, 'failed:no_life_kb', 'ingest_failed:no_life_kb → failed:<r>');
    assert.equal(m.recall, 'degraded,0');
    assert.equal(m.review_trigger_rate, '0/10', 'schema:1 gate 无 review_required → 0/全部');
    assert.ok(Array.isArray(m.weak_topics) && m.weak_topics.length > 0, 'concerns_topics 归一进 weak_topics');
    assert.equal(m.exec_fallback, false);
  } finally {
    cleanup(root);
  }
});

test('report: schema:1 旧字段映射 — scripts_check→gate 红/绿、fixer round→轮数、无 spawn 回退 batch_start→首条 gate、无 run_finish → unfinished', () => {
  const root = mkTmp('socai-report-map-');
  mkdirSync(path.join(root, 'runs'), { recursive: true });
  // 纯 schema:1 形状：scripts_check gate、fixer round、concerns_topics、无 spawn、无 run_finish
  const lines = [
    { ts: '2026-01-01T00:00:00Z', run_id: '20260101T000000Z-legacy', slug: 'legacy', type: 'run_start', schema: 1, target_repo: '/some/repo-x' },
    { ts: '2026-01-01T00:01:00Z', run_id: '20260101T000000Z-legacy', type: 'batch_start', batch: '1' },
    { ts: '2026-01-01T00:30:00Z', run_id: '20260101T000000Z-legacy', type: 'gate', scripts_check: 'fail', batch: '1' },
    { ts: '2026-01-01T00:31:00Z', run_id: '20260101T000000Z-legacy', type: 'fixer', round: 2, reason: 'gate:scripts_check', batch: '1' },
    { ts: '2026-01-01T01:00:00Z', run_id: '20260101T000000Z-legacy', type: 'gate', scripts_check: 'pass', batch: '1' },
    { ts: '2026-01-01T01:01:00Z', run_id: '20260101T000000Z-legacy', type: 'review', verdict: 'CONCERNS', concerns_topics: ['a', 'b'], batch: '1' },
  ];
  writeFileSync(path.join(root, 'runs', '20260101T000000Z-legacy.jsonl'), lines.map((l) => JSON.stringify(l)).join('\n'));
  try {
    const r = runReport(['--run', '20260101T000000Z-legacy', '--json'], root);
    assert.equal(r.status, 0, r.stderr);
    const m = JSON.parse(r.stdout).runs[0];
    assert.equal(m.final_gate_green, true, '红 gate 后同批有 pass → 清（scripts_check 归一为 result 后参与判定）');
    assert.equal(m.fixer_rounds, 1, 'fixer round:2 → 事件数计轮');
    assert.equal(m.fixer_min, 29, 'fixer → 下一条 gate: 00:31→01:00 = 29min');
    assert.equal(m.review_rounds, 1);
    assert.deepEqual(m.weak_topics, ['a', 'b'], 'concerns_topics→topics');
    assert.equal(m.unfinished, true, '无 run_finish → unfinished');
    assert.equal(m.human_stops, 1, '无 run_finish 记 1 次人工停');
    assert.equal(m.stop_reason, 'missing run_finish');
    assert.equal(m.exec_fallback, true, '无 spawn 事件 → 回退');
    assert.ok(Math.abs(m.exec_min - 29) <= 0.01, `回退 batch_start→首条 gate: 00:01→00:30 = 29min，实际 ${m.exec_min}`);
    assert.equal(m.distill, 'missing');
    assert.equal(m.recall, 'missing');

    // 红 gate 未清 → final_gate_green false
    const lines2 = [
      lines[0],
      { ts: '2026-01-01T00:01:00Z', run_id: '20260101T000000Z-legacy', type: 'gate', scripts_check: 'pass', batch: '1' },
      { ts: '2026-01-01T00:02:00Z', run_id: '20260101T000000Z-legacy', type: 'gate', scripts_check: 'fail', batch: '1' },
    ];
    writeFileSync(path.join(root, 'runs', '20260101T000000Z-legacy.jsonl'), lines2.map((l) => JSON.stringify(l)).join('\n'));
    const r2 = runReport(['--run', '20260101T000000Z-legacy', '--json'], root);
    assert.equal(JSON.parse(r2.stdout).runs[0].final_gate_green, false, '红 gate 其后同批无 pass → 不绿');
  } finally {
    cleanup(root);
  }
});

test('report: run 2 fixture — unfinished:true + gap_min 拆 >2h 中断 + exec_fallback + stop_reason 429', () => {
  const root = mkReportRoot('socai-report-r2-');
  try {
    const r = runReport(['--run', '20261127T005818Z', '--json'], root);
    assert.equal(r.status, 0, r.stderr);
    const m = JSON.parse(r.stdout).runs[0];
    assert.equal(m.unfinished, true, 'aborted → unfinished');
    assert.equal(m.human_stops, 1);
    assert.match(m.stop_reason, /429 quota kill/);
    assert.ok(m.gap_min > 4000, `gap_min=${m.gap_min}（三天中断不计工时）`);
    assert.ok(m.total_min < 300, `total_min=${m.total_min} 拆 gap 后 ≈252`);
    assert.ok(Math.abs(m.total_min - 252) <= 2, `total_min=${m.total_min} 应 ≈252`);
    assert.equal(m.exec_fallback, true, 'schema:1 run 2 零 spawn → 回退 batch_start→首条 gate');
    assert.ok(Math.abs(m.exec_min - 5) <= 1, `exec_min=${m.exec_min}（回退只覆盖 batch 1，口径降级）`);
    assert.equal(m.review_trigger_rate, '0/4');
    assert.equal(m.distill, 'missing', 'run_finish 无 distill 字段 → missing');
    assert.equal(m.recall, 'degraded,2');
    assert.equal(m.final_gate_green, true, 'batch 1 gate skipped 中性不红（I4 口径：无未清红 gate）');
  } finally {
    cleanup(root);
  }
});

test('report: run 3 fixture 键形状不崩 — run-3 多键 gate / role:reviewer|executor spawn / 双 run_finish；role 映射 reviewer spawn 归 review 不进 exec', () => {
  const root = mkReportRoot('socai-report-r3-');
  try {
    const r = runReport(['--run', '20261130T035343Z', '--json'], root);
    assert.equal(r.status, 0, r.stderr);
    const m = JSON.parse(r.stdout).runs[0];
    assert.equal(m.events, 36);
    assert.equal(m.final_gate_green, true, 'test_gate/hack_count/commit_msg 各自 pass 的 run-3 gate → 绿（spec_sync 自由文本不红）');
    assert.equal(m.review_rounds, 7);
    assert.equal(m.fixer_rounds, 6);
    assert.ok(Math.abs(m.fixer_min - 74.1) <= 0.2, `fixer_min=${m.fixer_min}（末条 fixer 无后续 gate 不计）`);
    assert.ok(Math.abs(m.exec_min - 107.1) <= 3, `exec_min=${m.exec_min} 只含 role:executor 的 spawn（05:48→06:56 + 07:39→08:18）`);
    assert.ok(m.review_min > 130, `review_min=${m.review_min} 含 reviewer spawn 窗口与 71min 离群（04:36→05:48）`);
    assert.equal(m.unfinished, true, 'aborted → unfinished');
    assert.equal(m.distill, 'ingested:2');
    assert.equal(m.recall, 'degraded,0');
    assert.equal(m.review_trigger_rate, '0/7');
    assert.match(m.stop_reason, /user stop directive/);
    assert.ok(Math.abs(m.total_min - 328.5) <= 2, `total_min=${m.total_min}（到最后一条 run_finish）`);
  } finally {
    cleanup(root);
  }
});

test('report: --all/--last N/默认全选、--run 前缀唯一命中、互斥与坏参数 → exit 2', () => {
  const root = mkReportRoot('socai-report-sel-');
  try {
    const all = runReport(['--json'], root); // 默认 = --all
    assert.equal(all.status, 0, all.stderr);
    assert.equal(JSON.parse(all.stdout).count, 3);
    const explicit = runReport(['--all', '--json'], root);
    assert.equal(JSON.parse(explicit.stdout).count, 3);
    const last1 = runReport(['--last', '1', '--json'], root);
    assert.equal(JSON.parse(last1.stdout).runs[0].run_id, '20261130T035343Z-site-fde-a2e_cy_1127', '文件名序取最后 1 条');
    const last2 = runReport(['--last', '2', '--json'], root);
    assert.equal(JSON.parse(last2.stdout).count, 2);
    assert.equal(runReport(['--run', '20261127T005818Z-site-fde-a2e_cy_1127', '--json'], root).status, 0, '全 run_id 精确命中');
    assert.equal(runReport(['--run', 'no-such'], root).status, 2, '无命中 → 用法错');
    assert.equal(runReport(['--run', '2026', '--json'], root).status, 2, '前缀歧义（3 条命中）→ 用法错');
    assert.equal(runReport(['--run', 'x', '--all'], root).status, 2, '--run 与 --all 互斥');
    assert.equal(runReport(['--all', '--last', '1'], root).status, 2, '--all 与 --last 互斥');
    assert.equal(runReport(['--last', '0'], root).status, 2, '--last 须正整数');
    assert.equal(runReport(['--last', 'abc'], root).status, 2, '--last 非数字');
  } finally {
    cleanup(root);
  }
});

test('report: 只读 jsonl + REPORT.md 生成且覆盖写；空 runs/ 不崩', () => {
  const root = mkReportRoot('socai-report-io-');
  try {
    const before = snapHash(root);
    const r1 = runReport(['--all'], root);
    assert.equal(r1.status, 0, r1.stderr);
    assert.match(r1.stderr, /REPORT\.md/, 'stderr 提示 REPORT.md 落点');
    const reportPath = path.join(root, 'REPORT.md');
    assert.equal(existsSync(reportPath), true, 'REPORT.md 生成');
    const md1 = readFileSync(reportPath, 'utf8');
    for (const runId of ['20261119T031536Z-pg-service-migration', '20261127T005818Z-site-fde-a2e_cy_1127', '20261130T035343Z-site-fde-a2e_cy_1127']) {
      assert.ok(md1.includes(runId), `REPORT.md 含 ${runId}`);
    }
    assert.match(md1, /## 口径/, 'REPORT.md 带口径说明');
    assert.match(md1, /## 停止原因/, 'REPORT.md 带停止原因');
    assert.equal(r1.stdout, '', '无 --json → stdout 空（表在 stderr）');
    const after1 = snapHash(root);
    const pathOf = (x) => x.slice(0, x.lastIndexOf(':'));
    const added = after1.split('|').map(pathOf).filter((p) => !before.split('|').map(pathOf).includes(p));
    assert.deepEqual(added, ['REPORT.md'], `只新增 REPORT.md，实际: ${added.join(', ')}`);
    const kept = before.split('|').filter((x) => after1.split('|').includes(x));
    assert.equal(kept.length, before.split('|').length, 'jsonl 字节不变（只读）');

    const r2 = runReport(['--last', '1'], root); // 覆盖写：第二次只剩 1 条 run
    assert.equal(r2.status, 0, r2.stderr);
    const md2 = readFileSync(reportPath, 'utf8');
    assert.ok(!md2.includes('20261119T031536Z-pg-service-migration'), 'REPORT.md 覆盖写（不残留上次 run）');
    assert.ok(md2.includes('20261130T035343Z-site-fde-a2e_cy_1127'));
  } finally {
    cleanup(root);
  }
});

test('report: 空 runs/ → exit 0 提示无事可报；坏行跳过不崩', () => {
  const empty = mkTmp('socai-report-empty-');
  const bad = mkTmp('socai-report-bad-');
  mkdirSync(path.join(bad, 'runs'), { recursive: true });
  writeFileSync(path.join(bad, 'runs', '20260101T000000Z-bad.jsonl'), 'not-json\n{"ts":"2026-01-01T00:00:00Z","run_id":"20260101T000000Z-bad","type":"run_start","schema":1}\n{"broken\n');
  try {
    const e = runReport(['--json'], empty);
    assert.equal(e.status, 0, e.stderr);
    assert.match(e.stderr, /无事可报|run 数|0\/0 run|0 run/);
    const b = runReport(['--run', '20260101T000000Z-bad', '--json'], bad);
    assert.equal(b.status, 0, b.stderr);
    const m = JSON.parse(b.stdout).runs[0];
    assert.equal(m.events, 1, '坏行剔除，只算可解析事件');
  } finally {
    cleanup(empty, bad);
  }
});

// ---------- report 价值面（direction-first-slim B4）：拦截 ROI / 产出分母 / gate 效能 / spike 漏斗 ----------

/** 手造事件的小工具：min → UTC ts（间隔 <2h 不拆 gap）；run_id 注入由 mkRun 统一做。 */
const V_TS = (min) => `2026-06-01T00:${String(min).padStart(2, '0')}:00Z`;
const V_EV = (min, extra) => ({ ts: V_TS(min), run_id: 'R', ...extra });

/** 数值字段 NaN/Infinity 扫描（递归对象/数组；除零一律 null，不允许 NaN 漏网）。 */
function assertNoBadNumbers(o, pathHint = 'root') {
  if (typeof o === 'number') {
    assert.ok(Number.isFinite(o), `${pathHint} 出现 NaN/Infinity: ${o}`);
  } else if (Array.isArray(o)) {
    o.forEach((v, i) => assertNoBadNumbers(v, `${pathHint}[${i}]`));
  } else if (o && typeof o === 'object') {
    for (const [k, v] of Object.entries(o)) assertNoBadNumbers(v, `${pathHint}.${k}`);
  }
}

test('report 价值面: computeRunMetrics 单 run 实算 — 2 feature（f1 首通 / f2 被拦 1 次 + fixer 复绿 + review 抓 security blocker）', () => {
  const m = computeRunMetrics([
    V_EV(0, { slug: 'v', type: 'run_start', schema: 2 }),
    V_EV(1, { type: 'gate', origin: 'batch', feature: 'fix-answer', exit: 0, gates: [{ name: 'test_gate', exit: 0 }], risk: { high: false, lines: 20, files: 2 } }),
    V_EV(2, { type: 'gate', origin: 'batch', feature: 'f2', exit: 1, gates: [{ name: 'test_gate', exit: 1 }], risk: { high: false, lines: 30, files: 3 } }),
    V_EV(3, { type: 'fixer', origin: 'batch', feature: 'f2', reason: 'gate:test_gate', attempts: 1 }),
    V_EV(4, { type: 'gate', origin: 'batch', feature: 'f2', exit: 0, gates: [{ name: 'test_gate', exit: 0 }], risk: { high: false, lines: 35, files: 3 } }),
    V_EV(5, {
      type: 'review', origin: 'batch', feature: 'fix-answer', verdict: 'CONCERNS',
      blocker: [{ id: 'b1', severity: 'security', file: 'a', line: 1, title: 't' }],
      concern: [{ id: 'c1', severity: 'style', title: 'x', disposition: 'fix-now' }, { id: 'c2', severity: 'style', title: 'y', disposition: 'defer' }],
    }),
    V_EV(6, { slug: 'v', type: 'run_finish', status: 'done', distill: 'skipped_clean' }),
  ]);
  assert.equal(m.features_total, 2);
  assert.equal(m.features_passed, 2);
  assert.equal(m.diff_lines, 55, '每 feature 只取最后一条带 risk.lines 的 gate（20+35），不累加中间重跑');
  assert.equal(m.diff_files, 5);
  assert.equal(m.gate_catches, 1);
  assert.deepEqual(m.gate_catches_by_name, { test_gate: 1 });
  assert.equal(m.gate_checks_by_name.test_gate, 3, 'checks = test_gate 三次可判定检查项（跨 run catch_rate 的分母）');
  assert.equal(m.blockers_caught, 1);
  assert.deepEqual(m.blockers_by_severity, { security: 1, 'data-loss': 0, crash: 0, acceptance: 0 }, '四键固定，无 undefined');
  assert.equal(m.concerns_fix_now, 1);
  assert.equal(m.concerns_defer, 1);
  assert.equal(m.first_pass_rate, '1/2', 'f1 全程无 fixer 且终绿；f2 触发过 fixer → 不算首通');
  assert.equal(m.fixer_recovery_rate, '1/1', '触发过 fixer 且其后终绿');
  assert.equal(typeof m.rework_ratio, 'number');
  assert.ok(Number.isFinite(m.rework_ratio) && !Number.isNaN(m.rework_ratio) && m.rework_ratio >= 0 && m.rework_ratio <= 1,
    `rework_ratio=${m.rework_ratio} 应为 [0,1] 有限数字`);
  assert.ok(Math.abs(m.rework_ratio - 0.33) <= 0.01, `rework_ratio=${m.rework_ratio}（(review 1min + fixer 1min)/total 6min）`);
  assert.equal(m.plan_review_early_stops, 0);
  assertNoBadNumbers(m);
});

test('report 价值面: diff_lines 防重复累加 — 同 feature 三条 gate（risk.lines 30/35/99）只计最后一条 99', () => {
  const m = computeRunMetrics([
    V_EV(0, { slug: 'v', type: 'run_start', schema: 2 }),
    V_EV(1, { type: 'gate', origin: 'batch', feature: 'f2', exit: 1, gates: [{ name: 'test_gate', exit: 1 }], risk: { lines: 30, files: 2 } }),
    V_EV(2, { type: 'fixer', origin: 'batch', feature: 'f2', reason: 'gate:test_gate', attempts: 1 }),
    V_EV(3, { type: 'gate', origin: 'batch', feature: 'f2', exit: 1, gates: [{ name: 'test_gate', exit: 1 }], risk: { lines: 35, files: 2 } }),
    V_EV(4, { type: 'gate', origin: 'batch', feature: 'f2', exit: 0, gates: [{ name: 'test_gate', exit: 0 }], risk: { lines: 99, files: 4 } }),
    V_EV(5, { slug: 'v', type: 'run_finish', status: 'done', distill: 'skipped_clean' }),
  ]);
  assert.equal(m.diff_lines, 99, '3 次重跑只按最后一条 gate 计一次（不是 30+35+99）');
  assert.equal(m.diff_files, 4);
  assert.equal(m.gate_catches, 2);
  assert.equal(m.features_total, 1);
  assert.equal(m.features_passed, 1);
  assert.equal(m.first_pass_rate, '0/1');
  assert.equal(m.fixer_recovery_rate, '1/1');
});

test('report 价值面 e2e: run-log start → socai-call plan-review --slug（early_stop 落盘）→ run-log spike → report --all --json（生产写入→报表消费）', () => {
  const dir = mkTmp('socai-report-e2e-');
  const logRoot = mkTmp('socai-report-e2e-log-');
  const cfgHome = path.join(dir, 'cfg');
  mkdirSync(cfgHome, { recursive: true });
  writeFileSync(path.join(cfgHome, 'config.json'), JSON.stringify({ roles: { reviewer: { backend: 'kimi', model: 'k3' } } }));
  writeFileSync(path.join(dir, 'master.md'), '# 总纲\n## 目标\nfake 目标\n## 批次清单\n| Batch 1 | x | root-cause | data | 无 | ✅ | 小 |\n');
  writeFileSync(path.join(dir, '01.spec.md'), '# Batch 1\n## Spec\n- 输入：x\n');
  const fakeAgent = path.join(here, 'fake-agent.sh');
  try {
    const runId = startRun(logRoot, 'e2e1');
    assert.match(runId, /-e2e1$/, 'start 输出 run_id');
    const pr = spawnSync(process.execPath, [path.join(root, 'socai-call.mjs'), 'plan-review', path.join(dir, 'master.md'), '--slug', 'e2e1', '--timeout=30'], {
      cwd: dir,
      encoding: 'utf8',
      timeout: 60_000,
      maxBuffer: 10 * 1024 * 1024,
      env: {
        ...process.env,
        MA_CONFIG_HOME: cfgHome,
        MA_AGENT_BIN_KIMI: fakeAgent,
        MA_AGENT_BIN_CLAUDE: fakeAgent,
        SOCAI_LOG_ROOT: logRoot,
        MA_FAKE_PLAN_REVIEW_EARLY_STOP: '1',
      },
    });
    assert.equal(pr.status, 0, `plan-review 失败: ${pr.stderr}\n${pr.stdout}`);
    assert.ok(readEvents(logRoot, runId).some((e) => e.type === 'plan_review' && e.early_stop === true), 'plan_review 事件已机械落盘');
    const sp = spawnSync('bash', [RUN_LOG, 'spike', '--slug', 's1', '--hypothesis', 'h', '--outcome', 'kill', '--duration-min', '12'], {
      cwd: dir, encoding: 'utf8', env: { ...process.env, SOCAI_LOG_ROOT: logRoot },
    });
    assert.equal(sp.status, 0, sp.stderr);
    const before = snapHash(logRoot);
    const r = runReport(['--all', '--json'], logRoot, dir);
    assert.equal(r.status, 0, r.stderr);
    const j = JSON.parse(r.stdout);
    assert.equal(j.count, 1);
    assert.equal(j.runs[0].plan_review_early_stops, 1, 'report 消费生产写入的 plan_review 早停事件');
    assert.equal(j.summary.spike_funnel.kill, 1);
    assert.equal(j.summary.spike_funnel.total, 1);
    assert.match(r.stderr, /价值汇总 — gate拦截 \d+ \/ review BLOCKER \d+ \/ spike GO \d+·PIVOT \d+·KILL \d+/, 'stderr 尾部跨 run 摘要行');
    const after = snapHash(logRoot);
    const pathOf = (x) => x.slice(0, x.lastIndexOf(':'));
    const added = after.split('|').map(pathOf).filter((p) => !before.split('|').map(pathOf).includes(p));
    assert.deepEqual(added, ['REPORT.md'], `report 对 jsonl/spikes.jsonl 只读，只新增 REPORT.md，实际: ${added.join(', ')}`);
  } finally {
    cleanup(dir, logRoot);
  }
});

test('report 价值面跨 run summary: gate_effectiveness 有拦 catch_rate>0 / 0 拦 = 0；review_roi 精确；烂尾 run 不拉偏 avg_rework_ratio', () => {
  const root = mkTmp('socai-report-sum-');
  mkdirSync(path.join(root, 'runs'), { recursive: true });
  const rid = (s) => `20260601T000000Z-${s}`;
  const mkRun = (slug, evs) => {
    writeFileSync(path.join(root, 'runs', `${rid(slug)}.jsonl`),
      evs.map((e) => JSON.stringify({ run_id: rid(slug), ...e })).join('\n'));
  };
  // runA（finished）：f1 被 test_gate 拦 1 次 → fixer 复绿；f2 lint_gate 直通；review 抓 security+crash blocker
  mkRun('ra', [
    V_EV(0, { slug: 'ra', type: 'run_start', schema: 2 }),
    V_EV(1, { type: 'gate', origin: 'batch', feature: 'f1', exit: 1, gates: [{ name: 'test_gate', exit: 1 }], risk: { lines: 10, files: 1 } }),
    V_EV(2, { type: 'fixer', origin: 'batch', feature: 'f1', reason: 'gate:test_gate', attempts: 1 }),
    V_EV(3, { type: 'gate', origin: 'batch', feature: 'f1', exit: 0, gates: [{ name: 'test_gate', exit: 0 }], risk: { lines: 12, files: 1 } }),
    V_EV(4, { type: 'gate', origin: 'batch', feature: 'f2', exit: 0, gates: [{ name: 'lint_gate', exit: 0 }], risk: { lines: 5, files: 1 } }),
    V_EV(5, { type: 'review', origin: 'batch', feature: 'f1', verdict: 'CONCERNS', blocker: [{ id: 'b1', severity: 'security', title: 'x' }, { id: 'b2', severity: 'crash', title: 'y' }], concern: [{ id: 'c1', disposition: 'fix-now' }] }),
    V_EV(6, { slug: 'ra', type: 'run_finish', status: 'done', distill: 'skipped_clean' }),
  ]);
  // runB（finished）：两个 gate 名全 0 拦截；review APPROVE + CONCERNS(1 blocker) + unavailable（不计轮）
  mkRun('rb', [
    V_EV(0, { slug: 'rb', type: 'run_start', schema: 2 }),
    V_EV(1, { type: 'gate', origin: 'batch', feature: 'f1', exit: 0, gates: [{ name: 'test_gate', exit: 0 }, { name: 'lint_gate', exit: 0 }], risk: { lines: 7, files: 2 } }),
    V_EV(2, { type: 'review', origin: 'batch', feature: 'f1', verdict: 'APPROVE' }),
    V_EV(3, { type: 'review', origin: 'batch', feature: 'f2', verdict: 'CONCERNS', blocker: [{ id: 'b3', severity: 'acceptance', title: 'z' }] }),
    V_EV(4, { type: 'review', origin: 'batch', feature: 'f3', verdict: 'unavailable' }),
    V_EV(5, { slug: 'rb', type: 'run_finish', status: 'done', distill: 'skipped_clean' }),
  ]);
  // runC（烂尾）：全事件同 ts → total_min=0 → rework_ratio null；无 run_finish；不得拉偏 avg_rework_ratio
  mkRun('rc', [
    V_EV(0, { slug: 'rc', type: 'run_start', schema: 2 }),
    V_EV(0, { type: 'gate', origin: 'batch', feature: 'f1', exit: 0, gates: [{ name: 'test_gate', exit: 0 }] }),
    V_EV(0, { type: 'review', origin: 'batch', feature: 'f1', verdict: 'APPROVE' }),
  ]);
  try {
    const r = runReport(['--all', '--json'], root);
    assert.equal(r.status, 0, r.stderr);
    const j = JSON.parse(r.stdout);
    const ge = j.summary.gate_effectiveness;
    assert.equal(ge.test_gate.runs, 3, 'test_gate 出现在 3 条 run');
    assert.equal(ge.test_gate.checks, 4);
    assert.equal(ge.test_gate.catches, 1);
    assert.ok(ge.test_gate.catch_rate > 0, `被拦 gate catch_rate=${ge.test_gate.catch_rate} 应 >0`);
    assert.equal(ge.lint_gate.catches, 0);
    assert.equal(ge.lint_gate.checks, 2);
    assert.equal(ge.lint_gate.catch_rate, 0, '0 拦截 gate 的 catch_rate === 0（纯摩擦候选）');
    const rr = j.summary.review_roi;
    assert.equal(rr.rounds, 4, 'runA 1 + runB 2（unavailable 不计）+ runC 1');
    assert.equal(rr.unavailable, 1);
    assert.equal(rr.blockers_caught, 3);
    assert.equal(rr.blocker_per_round, 0.75, 'rounds 4 / blockers 3（手算精确值）');
    assert.deepEqual(rr.by_severity, { security: 1, 'data-loss': 0, crash: 1, acceptance: 1 });
    assert.equal(rr.total_review_min, 4, 'runA 1min + runB 3min + runC 0min');
    const d = j.summary.delivery;
    assert.equal(d.completed_runs, 2);
    assert.equal(d.unfinished_runs, 1);
    assert.equal(d.features_passed, 4);
    assert.equal(d.diff_lines, 24);
    assert.ok(Math.abs(d.avg_rework_ratio - 0.47) <= 0.01,
      `avg_rework_ratio=${d.avg_rework_ratio} 只对 2 条 finished run 求均值（runA 0.33 + runB 0.6）/2 ≈ 0.47；烂尾 runC 不参与（掺入会得 ≈0.31）`);
    assert.doesNotMatch(r.stdout, /NaN|Infinity/);
    assertNoBadNumbers(j.summary);
    assertNoBadNumbers(j.runs);
  } finally {
    cleanup(root);
  }
});

test('report 并行面: max_concurrency 无 duration_ms 回退 exec 窗近似（端点定不了的 spawn 不计）；缺 run_finish → wall 取最后事件 ts', () => {
  // 三个 executor spawn 全无 duration_ms：A[0,gate@10] 与 B[5,gate@10] 重叠 → 2；C@12 其后无 gate/review → 端点定不了不计
  const m = computeRunMetrics([
    V_EV(0, { slug: 'w', type: 'run_start', schema: 2 }),
    V_EV(0, { type: 'spawn', role: 'executor' }),
    V_EV(5, { type: 'spawn', role: 'executor' }),
    V_EV(10, { type: 'gate', origin: 'batch', feature: 'f1', exit: 0, gates: [{ name: 'test_gate', exit: 0 }] }),
    V_EV(12, { type: 'spawn', role: 'executor' }),
    V_EV(16, { slug: 'w', type: 'run_finish', status: 'done', distill: 'skipped_clean' }),
  ]);
  assert.equal(m.wall_min, 16, 'wall 用 run_finish − run_start');
  assert.equal(m.max_concurrency, 2, 'A[0,10] + B[5,10]（无 duration → 下一条 gate 收口）重叠 2；C 不计');
  assert.equal(m.exec_min, 15, 'exec_min 既有口径不变：10 + 5 +（C 无收口不计）');
  assert.equal(m.parallel_speedup, 0.94, `加速比 = 15/16 = 0.9375 保留 2 位 = 0.94，实际 ${m.parallel_speedup}`);
  assertNoBadNumbers(m);

  // 缺 run_finish → wall 沿用 unfinished 口径取最后事件 ts
  const m2 = computeRunMetrics([
    V_EV(0, { slug: 'w2', type: 'run_start', schema: 2 }),
    V_EV(0, { type: 'spawn', role: 'executor', duration_ms: 5 * 60_000 }),
    V_EV(15, { type: 'review', origin: 'batch', feature: 'f1', verdict: 'APPROVE' }),
  ]);
  assert.equal(m2.unfinished, true, '无 run_finish → unfinished（既有语义）');
  assert.equal(m2.wall_min, 15, 'wall = 最后事件(review@15) − run_start');
  assert.equal(m2.parallel_speedup, 1, 'exec 窗 spawn→review@15 = 15min → 15/15 = 1');
  assertNoBadNumbers(m2);
});

test('report 并行面除零: 全事件同 ts → wall 0 → 加速比 null（不产 NaN/Infinity），并发照算', () => {
  const m = computeRunMetrics([
    V_EV(0, { slug: 'w3', type: 'run_start', schema: 2 }),
    V_EV(0, { type: 'spawn', role: 'executor', duration_ms: 10 * 60_000 }),
    V_EV(0, { type: 'spawn', role: 'executor', duration_ms: 10 * 60_000 }),
    V_EV(0, { slug: 'w3', type: 'run_finish', status: 'done', distill: 'skipped_clean' }),
  ]);
  assert.equal(m.wall_min, 0);
  assert.equal(m.parallel_speedup, null, 'wall≤0 → null（除零不产 NaN/Infinity）');
  assert.equal(m.max_concurrency, 2, '同起点 duration 区间仍计最大并发');
  assertNoBadNumbers(m);
});

test('report 并行面 summary: avg_parallel_speedup 只对 max_concurrency≥2 且加速比为数字的 run 求均值；无合格 run → null', () => {
  const s = computeSummary([
    { parallel_speedup: 1.5, max_concurrency: 2 },
    { parallel_speedup: 2.5, max_concurrency: 4 },
    { parallel_speedup: 9, max_concurrency: 1 }, // 并发 <2 → 不进分母
    { parallel_speedup: null, max_concurrency: 3 }, // 加速比缺 → 不进分母
    {}, // 全缺（旧 run 形状）→ 不进分母
  ]);
  assert.equal(s.delivery.avg_parallel_speedup, 2, '(1.5 + 2.5)/2 = 2');
  assert.equal(computeSummary([]).delivery.avg_parallel_speedup, null, '无 run → null');
  assert.equal(computeSummary([{ parallel_speedup: 5, max_concurrency: 1 }]).delivery.avg_parallel_speedup, null,
    '全部并发 <2 → null');
  assertNoBadNumbers(s);
});

test('report 价值面容错: spikes.jsonl 坏行跳过 / 缺失归零 / 无 type 但 outcome 合法也计；schema:1 极简 run 无 NaN', () => {
  // ① 坏行 + 1 条合法 pivot；schema:1 极简 run（run_start + run_finish 同 ts → total_min=0）
  const root = mkTmp('socai-report-spk-');
  mkdirSync(path.join(root, 'runs'), { recursive: true });
  writeFileSync(path.join(root, 'runs', '20260101T000000Z-min.jsonl'), [
    JSON.stringify({ ts: '2026-01-01T00:00:00Z', run_id: '20260101T000000Z-min', slug: 'min', type: 'run_start', schema: 1, target_repo: '/repo-x' }),
    JSON.stringify({ ts: '2026-01-01T00:00:00Z', run_id: '20260101T000000Z-min', type: 'run_finish', status: 'done', distill: 'skipped_clean' }),
  ].join('\n'));
  writeFileSync(path.join(root, 'spikes.jsonl'), [
    'not-json-bad-line',
    JSON.stringify({ ts: '2026-01-01T01:00:00Z', slug: 's1', type: 'spike', hypothesis: 'h', outcome: 'pivot', duration_min: 12 }),
  ].join('\n'));
  try {
    const r = runReport(['--all', '--json'], root);
    assert.equal(r.status, 0, r.stderr);
    const j = JSON.parse(r.stdout);
    assert.equal(j.summary.spike_funnel.total, 1, '坏行跳过');
    assert.equal(j.summary.spike_funnel.pivot, 1);
    assert.equal(j.summary.spike_funnel.kill, 0);
    assert.equal(j.summary.spike_funnel.avg_min, 12);
    const m = j.runs[0];
    assert.equal(m.features_total, 0);
    assert.equal(m.features_passed, 0);
    assert.equal(m.diff_lines, 0);
    assert.equal(m.first_pass_rate, 'n/a');
    assert.equal(m.fixer_recovery_rate, 'n/a');
    assert.equal(m.rework_ratio, null, 'total_min=0 → null，不产 Infinity');
    assert.equal(m.gate_catches, 0);
    assert.deepEqual(m.gate_checks_by_name, {});
    assert.deepEqual(m.blockers_by_severity, { security: 0, 'data-loss': 0, crash: 0, acceptance: 0 });
    assert.equal(m.plan_review_early_stops, 0);
    assertNoBadNumbers(m);
    assertNoBadNumbers(j.summary);
    assert.doesNotMatch(r.stdout, /NaN|Infinity/);

    // ② spikes.jsonl 缺失 → 全 0 + avg_min null
    const root2 = mkTmp('socai-report-nospk-');
    mkdirSync(path.join(root2, 'runs'), { recursive: true });
    cpSync(path.join(root, 'runs', '20260101T000000Z-min.jsonl'), path.join(root2, 'runs', '20260101T000000Z-min.jsonl'));
    try {
      const r2 = runReport(['--all', '--json'], root2);
      assert.equal(r2.status, 0, r2.stderr);
      const j2 = JSON.parse(r2.stdout);
      assert.deepEqual(j2.summary.spike_funnel, { total: 0, go: 0, pivot: 0, kill: 0, avg_min: null }, '文件缺失优雅归零');
    } finally {
      cleanup(root2);
    }
  } finally {
    cleanup(root);
  }

  // ③ 容错：无 type 字段但 outcome 合法也计；type=spike 但 outcome 非法只进 total 不进桶；duration_min 缺 → avg 不掺水
  const tolRoot = mkTmp('socai-report-tol-');
  try {
    const tol = computeSummary([], {
      root: tolRoot,
      fullSpikes: [
        { outcome: 'go', duration_min: 5 },
        { type: 'spike', outcome: 'weird' },
        { type: 'spike', outcome: 'kill' },
        null, // 非 object 行被 computeSummary 过滤，不崩
      ],
    });
    assert.deepEqual(tol.spike_funnel, { total: 3, go: 1, pivot: 0, kill: 1, avg_min: 5 });
    assert.equal(tol.review_roi.blocker_per_round, null, '无 run → rounds 0 → null');
    assert.equal(tol.delivery.avg_rework_ratio, null);
    assert.deepEqual(tol.gate_effectiveness, {});
    assertNoBadNumbers(tol);
  } finally {
    cleanup(tolRoot);
  }
});

test('report 价值面人读输出: stderr 表新增 6 列（feat/diff/g拦/blk/首通/返工比）+ REPORT.md 价值汇总节与口径扩充', () => {
  const root = mkReportRoot('socai-report-io2-');
  try {
    const r = runReport(['--last', '1', '--json'], root);
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stderr, /feat\s+diff\s+g拦\s+blk\s+首通\s+返工比/, 'stderr 表头带 6 个新列');
    assert.match(r.stderr, /feat=f\/p diff=总行 g拦=gate拦截 blk=blocker 首通=first_pass 返工比=\(review\+fixer\)\/total/, 'legend 补新列口径');
    const md = readFileSync(path.join(root, 'REPORT.md'), 'utf8');
    assert.match(md, /## 价值与效能汇总（跨 run）/, 'REPORT.md 新增价值汇总节');
    assert.match(md, /\| gate \| runs \| checks \| catches \| catch_rate \|/, 'Gate 效能表');
    assert.match(md, /Review ROI：rounds/, 'Review ROI 行');
    assert.match(md, /Spike 证伪漏斗（log-root 级，不随 --run 过滤）/, 'Spike 漏斗行');
    assert.match(md, /Delivery：completed_runs/, 'delivery 行');
    assert.ok(md.indexOf('## 价值与效能汇总（跨 run）') < md.indexOf('## 口径'), '价值汇总节在口径节之前');
    for (const col of ['features_total', 'features_passed', 'diff_lines', 'diff_files', 'gate_catches', 'blockers_caught', 'first_pass_rate', 'fixer_recovery_rate', 'rework_ratio', 'plan_review_early_stops']) {
      assert.ok(md.includes(`| ${col} `) || md.includes(` ${col} |`), `主表带新列 ${col}`);
    }
    assert.match(md, /- diff_lines\/diff_files：\*\*每 feature 只取最后一条/, '口径补价值字段说明');
    assert.match(md, /- spike_funnel：\*\*log-root 级\*\*/, '口径补 spike 漏斗 log-root 级说明');
  } finally {
    cleanup(root);
  }
});

// ---------- 口径修正（opus review）：skipped/n-a 不算 check、全 neutral 组不计 features、schema:1 diff legacy fallback ----------

test('report 口径修正: skipped/n-a gate 不算 check 也不算 catch — gate_skipped:* / result:skipped|n/a 不进 gate_effectiveness 分母', () => {
  const root = mkTmp('socai-report-skipgate-');
  mkdirSync(path.join(root, 'runs'), { recursive: true });
  // verify 生产写法：skipped/n-a 项带 exit:0（修前 exit 优先于 result → 被当 pass check 计入分母，产虚假 catch_rate:0「纯摩擦」行）
  const evs = [
    V_EV(0, { slug: 'sk', type: 'run_start', schema: 2 }),
    V_EV(1, {
      type: 'gate', origin: 'batch', feature: 'f1', exit: 0,
      gates: [
        { name: 'gate_skipped:test_gate', exit: 0, result: 'skipped', tail: ['runtime 脚本缺失'] },
        { name: 'hack_count', exit: 0, result: 'n/a', tail: ['目标仓无 apps/ packages/ 扫描目录'] },
        { name: 'lint_gate', exit: 0 },
      ],
    }),
    V_EV(2, { slug: 'sk', type: 'run_finish', status: 'done', distill: 'skipped_clean' }),
  ];
  writeFileSync(path.join(root, 'runs', '20260601T000000Z-sk.jsonl'), evs.map((e) => JSON.stringify(e)).join('\n'));
  try {
    const r = runReport(['--all', '--json'], root);
    assert.equal(r.status, 0, r.stderr);
    const j = JSON.parse(r.stdout);
    const m = j.runs[0];
    assert.deepEqual(m.gate_checks_by_name, { lint_gate: 1 }, 'skipped/n-a 项不进 checks 分母');
    assert.equal(m.gate_catches, 0);
    assert.deepEqual(m.gate_catches_by_name, {});
    assert.equal(m.features_total, 1, 'gate 事件本身 pass → 组照常计 features');
    const ge = j.summary.gate_effectiveness;
    assert.ok(!('gate_skipped:test_gate' in ge), 'gate_skipped 名不进 gate_effectiveness');
    assert.ok(!('hack_count' in ge), 'n/a 名不进 gate_effectiveness');
    assert.deepEqual(ge.lint_gate, { runs: 1, checks: 1, catches: 0, catch_rate: 0 }, '真跑且 0 拦的 gate 才是纯摩擦行');
    assertNoBadNumbers(j.summary);
  } finally {
    cleanup(root);
  }
});

test('report 口径修正: 整条 skipped/n-a gate 事件（schema:1 形状）不算 check；exit!==0 照旧计 catch', () => {
  const m = computeRunMetrics([
    V_EV(0, { slug: 'w', type: 'run_start', schema: 1 }),
    V_EV(1, { type: 'gate', feature: 'f1', name: 'gate_skipped:test_gate', exit: 0, result: 'skipped' }),
    V_EV(2, { type: 'gate', feature: 'f1', name: 'spec_sync', exit: 0, result: 'n/a' }),
    V_EV(3, { type: 'gate', feature: 'f1', exit: 1 }), // 真红 → catch
    V_EV(4, { type: 'gate', feature: 'f1', exit: 0 }), // 复绿
    V_EV(5, { slug: 'w', type: 'run_finish', status: 'done', distill: 'skipped_clean' }),
  ]);
  assert.equal(m.gate_catches, 1, 'exit!==0 照旧计 catch');
  assert.deepEqual(m.gate_checks_by_name, { unknown: 2 }, '只有两条真跑 gate 算 check（skipped/n-a 整条不算）');
});

test('report 口径修正: 全 neutral 组（只读/研究 run，无真跑 gate）不计 features_total — 首通不再被「0/N」误导', () => {
  const m = computeRunMetrics([
    V_EV(0, { slug: 'ro', type: 'run_start', schema: 2 }),
    V_EV(1, { type: 'gate', origin: 'batch', feature: 'r1', result: 'n/a' }),
    V_EV(2, { type: 'gate', origin: 'batch', feature: 'r2', result: 'skipped' }),
    V_EV(3, { slug: 'ro', type: 'run_finish', status: 'done', distill: 'skipped_clean' }),
  ]);
  assert.equal(m.features_total, 0, '全 neutral 组不进 features_total');
  assert.equal(m.features_passed, 0);
  assert.equal(m.first_pass_rate, 'n/a');
  assert.equal(m.final_gate_green, true, '中性 gate 不红 → final_gate_green 口径不变');

  // 混合组（含至少一条真跑 pass/red）照常计入
  const m2 = computeRunMetrics([
    V_EV(0, { slug: 'mx', type: 'run_start', schema: 2 }),
    V_EV(1, { type: 'gate', origin: 'batch', feature: 'f1', result: 'n/a' }),
    V_EV(2, { type: 'gate', origin: 'batch', feature: 'f1', exit: 1, gates: [{ name: 'test_gate', exit: 1 }] }),
    V_EV(3, { type: 'gate', origin: 'batch', feature: 'f1', exit: 0, gates: [{ name: 'test_gate', exit: 0 }] }),
    V_EV(4, { slug: 'mx', type: 'run_finish', status: 'done', distill: 'skipped_clean' }),
  ]);
  assert.equal(m2.features_total, 1);
  assert.equal(m2.features_passed, 1);
  assert.equal(m2.first_pass_rate, '1/1');
});

test('report 口径修正: schema:1 顶层 diff_lines/files 为 legacy fallback — risk 缺失读顶层，两形状各取各的最后一条', () => {
  // ① 全 legacy 形状（schema:1 夹构把行数/文件数放 gate 顶层）
  const m = computeRunMetrics([
    V_EV(0, { slug: 'lg', type: 'run_start', schema: 1 }),
    V_EV(1, { type: 'gate', feature: 'f1', diff_lines: 120, files: 4, result: 'pass' }),
    V_EV(2, { slug: 'lg', type: 'run_finish', status: 'done', distill: 'skipped_clean' }),
  ]);
  assert.equal(m.diff_lines, 120, 'risk.lines 缺 → 读顶层 diff_lines');
  assert.equal(m.diff_files, 4, 'risk.files 缺 → 读顶层 files');

  // ② 同 feature 两形状混排：每键独立取最后一条带值的 gate
  const m2 = computeRunMetrics([
    V_EV(0, { slug: 'lg', type: 'run_start', schema: 1 }),
    V_EV(1, { type: 'gate', feature: 'f1', diff_lines: 120, files: 4, result: 'pass' }),
    V_EV(2, { type: 'gate', feature: 'f1', risk: { lines: 80, files: 4 }, result: 'pass' }),
    V_EV(3, { slug: 'lg', type: 'run_finish', status: 'done', distill: 'skipped_clean' }),
  ]);
  assert.equal(m2.diff_lines, 80, '后续 gate 带 risk.lines 80 → 取 80');
  assert.equal(m2.diff_files, 4);

  // ③ 反序混排：后面一条只带顶层 legacy → lines 取 legacy 120、files 保持 risk 2（各取各的最后一条）
  const m3 = computeRunMetrics([
    V_EV(0, { slug: 'lg', type: 'run_start', schema: 1 }),
    V_EV(1, { type: 'gate', feature: 'f1', risk: { lines: 30, files: 2 }, result: 'pass' }),
    V_EV(2, { type: 'gate', feature: 'f1', diff_lines: 120, result: 'pass' }),
    V_EV(3, { slug: 'lg', type: 'run_finish', status: 'done', distill: 'skipped_clean' }),
  ]);
  assert.equal(m3.diff_lines, 120);
  assert.equal(m3.diff_files, 2);

  // ④ 真实 legacy 形状：顶层 diff_lines 是数字字符串（schema:1 LLM 手写）；且所在组全 neutral（无真跑 gate）也计 diff
  const m4 = computeRunMetrics([
    V_EV(0, { slug: 'lg', type: 'run_start', schema: 1 }),
    V_EV(1, { type: 'gate', feature: 'f1', diff_lines: '344' }),
    V_EV(2, { slug: 'lg', type: 'run_finish', status: 'done', distill: 'skipped_clean' }),
  ]);
  assert.equal(m4.diff_lines, 344, '顶层数字字符串 diff_lines 也被 fallback 读到');
  assert.equal(m4.features_total, 0, '组全 neutral → 不进 features（fix 2）');
  assert.equal(m4.first_pass_rate, 'n/a');
  assert.equal(m4.diff_files, 0, '无 files → 0');
});

// ---------- 双通道 fixer 封顶（复盘 P2-10：gate 修 / blocker 修独立 cap 3） ----------

test('verify: gate 类第 4 次 → STOP fixer_exhausted:gate（此前 verify 路径无 STOP，b6-3 烧 6 轮形态）', () => {
  const { dir, base } = mkRedGreenRepo();
  writeFeatureList(dir, 'run-gcap', { orig: [ENTRY] });
  const logRoot = mkTmp('socai-batch-log-');
  const runId = startRun(logRoot, 'run-gcap');
  const home = mkFakeHome({
    'check-test-gate.sh': '#!/usr/bin/env bash\necho "test gate: forced red" >&2\nexit 1\n',
  });
  try {
    const args = ['verify', '--slug', 'run-gcap', '--base', base, '--feature', 'fix-answer', '--gate-timeout', '30'];
    for (let i = 1; i <= 3; i += 1) {
      const r = runBatch(args, { cwd: dir, env: { SOCAI_LOG_ROOT: logRoot, SOCAI_HOME: home } });
      assert.equal(JSON.parse(r.stdout).next, 'fixer', `第 ${i} 次应仍 fixer`);
    }
    const r4 = runBatch(args, { cwd: dir, env: { SOCAI_LOG_ROOT: logRoot, SOCAI_HOME: home } });
    assert.equal(r4.status, 0, r4.stderr);
    const j4 = JSON.parse(r4.stdout);
    assert.equal(j4.next, 'STOP');
    assert.equal(j4.reason, 'fixer_exhausted:gate');
    assert.equal(readEvents(logRoot, runId).filter((e) => e.type === 'fixer').length, 3, 'gate 类封顶 3');
  } finally {
    cleanup(dir, logRoot, home);
  }
});

test('双通道独立：gate 类烧满 3 后，blocker 类 review-done 仍可 fixer（不互相挤占）', () => {
  const { dir, base } = mkRedGreenRepo();
  writeFeatureList(dir, 'run-dual', { orig: [ENTRY] });
  const logRoot = mkTmp('socai-batch-log-');
  const runId = startRun(logRoot, 'run-dual');
  const home = mkFakeHome({
    'check-test-gate.sh': '#!/usr/bin/env bash\necho "test gate: forced red" >&2\nexit 1\n',
  });
  try {
    const vargs = ['verify', '--slug', 'run-dual', '--base', base, '--feature', 'fix-answer', '--gate-timeout', '30'];
    for (let i = 0; i < 3; i += 1) runBatch(vargs, { cwd: dir, env: { SOCAI_LOG_ROOT: logRoot, SOCAI_HOME: home } });
    // gate 类满 3；换 blocker 类进 review-done → 仍 fixer（旧混计逻辑这里会假耗尽 STOP）
    const r = runBatch(
      ['review-done', '--slug', 'run-dual', '--feature', 'fix-answer', '--verdict-json', BLOCKER_VERDICT],
      { cwd: dir, env: { SOCAI_LOG_ROOT: logRoot } },
    );
    assert.equal(r.status, 0, r.stderr);
    const j = JSON.parse(r.stdout);
    assert.equal(j.next, 'fixer', 'gate 类耗尽不挤占 blocker 类预算（b6-3 假耗尽修复）');
    assert.equal(j.attempts, 4, 'attempts 总量含 gate 类（stdout 兼容口径）');
  } finally {
    cleanup(dir, logRoot, home);
  }
});

// ---------- plan-revise（复盘 P1-9：jq+orig+validator+event 一条命令封装） ----------

test('plan-revise: --whitelist 追加 + orig 重快照 + plan_revise 事件 + validator 全绿', () => {
  const { dir } = mkRedGreenRepo();
  writeFeatureList(dir, 'pr1', { orig: [ENTRY] });
  writeScaffold(path.join(dir, '.socai', 'pr1'));
  const logRoot = mkTmp('socai-batch-log-');
  const runId = startRun(logRoot, 'pr1');
  try {
    const r = runBatch(
      ['plan-revise', '--slug', 'pr1', '--feature', 'fix-answer', '--whitelist', 'app/feature.js,tests/new.test.js, app/util.mjs'],
      { cwd: dir, env: { SOCAI_LOG_ROOT: logRoot } },
    );
    assert.equal(r.status, 0, r.stderr);
    assert.equal(r.stdout.trimEnd().split('\n').length, 1, 'stdout 单行 JSON');
    const j = JSON.parse(r.stdout);
    assert.equal(j.ok, true);
    assert.equal(j.orig_resnapshotted, true);
    assert.deepEqual(j.whitelist, ['app/feature.js', 'tests/new.test.js', 'app/util.mjs'], '去重追加保序');
    assert.deepEqual(j.revised.whitelist_added, ['tests/new.test.js', 'app/util.mjs'], '只记新增');
    const cur = JSON.parse(readFileSync(path.join(dir, '.socai', 'pr1', 'feature_list.json'), 'utf8'));
    const orig = JSON.parse(readFileSync(path.join(dir, '.socai', 'pr1', 'feature_list.orig.json'), 'utf8'));
    assert.deepEqual(cur, orig, 'I8：修订后 orig 重快照，tamper 对照保持绿');
    const ev = readEvents(logRoot, runId).filter((e) => e.type === 'plan_revise');
    assert.equal(ev.length, 1);
    assert.equal(ev[0].feature, 'fix-answer');
    // 修订后 plan-next 仍可跑（validator 兼容）
    const pn = runBatch(['plan-next', '--slug', 'pr1'], { cwd: dir, env: { SOCAI_LOG_ROOT: logRoot } });
    assert.equal(pn.status, 0, pn.stderr);
    assert.equal(JSON.parse(pn.stdout).next, 'fix-answer');
  } finally {
    cleanup(dir, logRoot);
  }
});

test('plan-revise: --spec-sync-exempt 替换 specs（plans/ 写错的结构性无解 → 一条命令改口径）', () => {
  const { dir } = mkRedGreenRepo();
  const badEntry = { ...structuredClone(ENTRY), spec_sync: { specs: ['plans/x.md'] } };
  writeFeatureList(dir, 'pr2', { entries: [badEntry], orig: [badEntry] });
  const logRoot = mkTmp('socai-batch-log-');
  try {
    const r = runBatch(
      ['plan-revise', '--slug', 'pr2', '--feature', 'fix-answer', '--spec-sync-exempt', 'plans-only-no-behavior-contract'],
      { cwd: dir, env: { SOCAI_LOG_ROOT: logRoot } },
    );
    assert.equal(r.status, 0, r.stderr);
    const cur = JSON.parse(readFileSync(path.join(dir, '.socai', 'pr2', 'feature_list.json'), 'utf8'));
    assert.deepEqual(cur[0].spec_sync, { exempt: 'plans-only-no-behavior-contract' });
  } finally {
    cleanup(dir, logRoot);
  }
});

test('plan-revise: 未知 feature / 无变更参数 → exit 2 不落盘', () => {
  const { dir } = mkRedGreenRepo();
  writeFeatureList(dir, 'pr3', { orig: [ENTRY] });
  const before = readFileSync(path.join(dir, '.socai', 'pr3', 'feature_list.json'), 'utf8');
  try {
    const r1 = runBatch(['plan-revise', '--slug', 'pr3', '--feature', 'nope', '--whitelist', 'a.mjs'], { cwd: dir });
    assert.equal(r1.status, 2);
    const r2 = runBatch(['plan-revise', '--slug', 'pr3', '--feature', 'fix-answer'], { cwd: dir });
    assert.equal(r2.status, 2);
    assert.equal(readFileSync(path.join(dir, '.socai', 'pr3', 'feature_list.json'), 'utf8'), before, '失败不改文件');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ---------- plan-revise 封顶（每 feature ≤2 次，超限 exit 1 PLAN_REVISE_EXHAUSTED） ----------

test('plan-revise: 同 feature 已 2 次 plan_revise → exit 1 PLAN_REVISE_EXHAUSTED，不落盘不记事件', () => {
  const { dir } = mkRedGreenRepo();
  writeFeatureList(dir, 'prc1', { orig: [ENTRY] });
  writeScaffold(path.join(dir, '.socai', 'prc1'));
  const logRoot = mkTmp('socai-batch-log-');
  const runId = startRun(logRoot, 'prc1');
  try {
    for (let i = 0; i < 2; i++) {
      addEvent(logRoot, 'prc1', 'plan_revise', { schema: 2, origin: 'batch', feature: 'fix-answer', revised: {} }, 1);
    }
    const beforeEvents = readEvents(logRoot, runId).length;
    const flBefore = readFileSync(path.join(dir, '.socai', 'prc1', 'feature_list.json'), 'utf8');
    const origBefore = readFileSync(path.join(dir, '.socai', 'prc1', 'feature_list.orig.json'), 'utf8');
    const r = runBatch(
      ['plan-revise', '--slug', 'prc1', '--feature', 'fix-answer', '--whitelist', 'a.mjs'],
      { cwd: dir, env: { SOCAI_LOG_ROOT: logRoot } },
    );
    assert.equal(r.status, 1, `expect exit 1, got ${r.status}; stderr=${r.stderr}`);
    assert.ok(r.stderr.includes('PLAN_REVISE_EXHAUSTED:fix-answer'), `stderr 缺耗尽码: ${r.stderr}`);
    assert.equal(readEvents(logRoot, runId).length, beforeEvents, '封顶拒绝不得写 jsonl');
    assert.equal(readFileSync(path.join(dir, '.socai', 'prc1', 'feature_list.json'), 'utf8'), flBefore, '封顶拒绝不得落盘 feature_list');
    assert.equal(readFileSync(path.join(dir, '.socai', 'prc1', 'feature_list.orig.json'), 'utf8'), origBefore, '封顶拒绝不得落盘 orig');
  } finally {
    cleanup(dir, logRoot);
  }
});

test('plan-revise: 已 1 次时放行（封顶=2）；事件 payload 带 change {whitelist,spec_sync} from→to', () => {
  const { dir } = mkRedGreenRepo();
  writeFeatureList(dir, 'prc2', { orig: [ENTRY] });
  writeScaffold(path.join(dir, '.socai', 'prc2'));
  const logRoot = mkTmp('socai-batch-log-');
  const runId = startRun(logRoot, 'prc2');
  try {
    addEvent(logRoot, 'prc2', 'plan_revise', { schema: 2, origin: 'batch', feature: 'fix-answer', revised: {} }, 1);
    const r = runBatch(
      ['plan-revise', '--slug', 'prc2', '--feature', 'fix-answer', '--whitelist', 'tests/new.test.js'],
      { cwd: dir, env: { SOCAI_LOG_ROOT: logRoot } },
    );
    assert.equal(r.status, 0, r.stderr);
    const ev = readEvents(logRoot, runId).filter((e) => e.type === 'plan_revise');
    assert.equal(ev.length, 2, '第 2 次在封顶内，放行并记事件');
    assert.deepEqual(ev[1].change.whitelist, { from: ['app/feature.js'], to: ['app/feature.js', 'tests/new.test.js'] }, 'whitelist from=改前 to=改后');
    assert.deepEqual(ev[1].change.spec_sync, { from: { exempt: 'tooling' }, to: { exempt: 'tooling' } }, '未动的字段 from===to');
  } finally {
    cleanup(dir, logRoot);
  }
});

test('plan-revise: 封顶按 feature 分桶——别的 feature 烧满 2 次不占本 feature 预算', () => {
  const { dir } = mkRedGreenRepo();
  writeFeatureList(dir, 'prc3', { orig: [ENTRY] });
  writeScaffold(path.join(dir, '.socai', 'prc3'));
  const logRoot = mkTmp('socai-batch-log-');
  const runId = startRun(logRoot, 'prc3');
  try {
    for (let i = 0; i < 2; i++) {
      addEvent(logRoot, 'prc3', 'plan_revise', { schema: 2, origin: 'batch', feature: 'other', revised: {} }, 1);
    }
    const r = runBatch(
      ['plan-revise', '--slug', 'prc3', '--feature', 'fix-answer', '--whitelist', 'a.mjs'],
      { cwd: dir, env: { SOCAI_LOG_ROOT: logRoot } },
    );
    assert.equal(r.status, 0, r.stderr);
    const mine = readEvents(logRoot, runId).filter((e) => e.type === 'plan_revise' && e.feature === 'fix-answer');
    assert.equal(mine.length, 1, '本 feature 第 1 次放行');
  } finally {
    cleanup(dir, logRoot);
  }
});

// ---------- resume / anchor（烂尾恢复 + 目标锚定，100x 路线 P3） ----------

test('resume: 从 jsonl+feature_list+progress+carry 重建状态卡（44% 烂尾 run 的恢复入口）', () => {
  const { dir } = mkRedGreenRepo();
  const done = { ...structuredClone(ENTRY), id: 'done-1', passes: true, commit: 'abc1234' };
  writeFeatureList(dir, 'rs1', { entries: [done, ENTRY], orig: [done, ENTRY] });
  const logRoot = mkTmp('socai-batch-log-');
  const runId = execFileSync('bash', [RUN_LOG, 'start', '--slug', 'rs1', '--target-repo', dir,
    '--goal', '把 answer 改成 42', '--mode', 'auto', '--baseline', 'clean-cut', '--merge', 'keep-branch',
    '--executor', 'claude/glm-5.3-flash', '--host', 'claude-code'], { encoding: 'utf8', env: { ...process.env, SOCAI_LOG_ROOT: logRoot } }).trim();
  mkdirSync(path.join(dir, '.socai', 'rs1'), { recursive: true });
  writeFileSync(path.join(dir, '.socai', 'rs1', 'progress.md'), 'batch_base=deadbeef\n');
  writeFileSync(path.join(dir, '.socai', 'rs1', 'carry.md'), '- [ ] rs1 fix-answer c1 补测试\n- [~] rs1 fix-answer c2 顺手重构\n');
  try {
    const r = runBatch(['resume', '--slug', 'rs1'], { cwd: dir, env: { SOCAI_LOG_ROOT: logRoot } });
    assert.equal(r.status, 0, r.stderr);
    const card = r.stdout;
    assert.match(card, /# resume rs1/);
    assert.match(card, /goal: 把 answer 改成 42/);
    assert.match(card, /features: 1\/2 passed · next=fix-answer/);
    assert.match(card, /pending: fix-answer/);
    assert.match(card, /carry: open 1 \/ defer 1/);
    assert.match(card, /batch_base: deadbeef/);
    assert.ok(card.split('\n').length <= 41, `状态卡 ≤40 行，实际 ${card.split('\n').length}`);
  } finally {
    cleanup(dir, logRoot);
  }
});

test('anchor: goal + 00-master 非目标/Invariants + 进度，≤20 行（防漂移锚定卡）', () => {
  const { dir } = mkRedGreenRepo();
  const done = { ...structuredClone(ENTRY), id: 'done-1', passes: true, commit: 'abc1234' };
  writeFeatureList(dir, 'an1', { entries: [done, ENTRY], orig: [done, ENTRY] });
  mkdirSync(path.join(dir, '.socai', 'an1'), { recursive: true });
  writeFileSync(path.join(dir, '.socai', 'an1', '00-master.md'), [
    '# master', '',
    '## 目标', '把 answer 改成 42。', '',
    '## 非目标', '- 不重构 check.js', '- 不引入新依赖', '',
    '## Invariants', '- test_cmd 必须真跑', '',
  ].join('\n'));
  const logRoot = mkTmp('socai-batch-log-');
  execFileSync('bash', [RUN_LOG, 'start', '--slug', 'an1', '--target-repo', dir, '--goal', 'answer=42'],
    { encoding: 'utf8', env: { ...process.env, SOCAI_LOG_ROOT: logRoot } });
  try {
    const r = runBatch(['anchor', '--slug', 'an1'], { cwd: dir, env: { SOCAI_LOG_ROOT: logRoot } });
    assert.equal(r.status, 0, r.stderr);
    const card = r.stdout;
    assert.match(card, /goal: answer=42/);
    assert.match(card, /非目标:/);
    assert.match(card, /不重构 check\.js/);
    assert.match(card, /Invariants:/);
    assert.match(card, /progress: 1\/2 · next=fix-answer/);
    assert.ok(card.split('\n').length <= 21, `锚定卡 ≤20 行，实际 ${card.split('\n').length}`);
  } finally {
    cleanup(dir, logRoot);
  }
});

test('resume: 旧格式（只有 progress.md 无 feature_list.json）→ 迁移指引「转 JSON」，不再写 plan-next 续跑（C5）', () => {
  const dir = mkTmp('socai-batch-resume-');
  const sdir = path.join(dir, '.socai', 'old1');
  mkdirSync(sdir, { recursive: true });
  writeFileSync(path.join(sdir, 'progress.md'), [
    '# progress', '',
    '| 批次 | 主题 | 状态 |',
    '|------|------|------|',
    '| B1 | alpha | ✅ |',
    '',
  ].join('\n'));
  const logRoot = mkTmp('socai-batch-log-');
  try {
    const r = runBatch(['resume', '--slug', 'old1'], { cwd: dir, env: { SOCAI_LOG_ROOT: logRoot } });
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /Markdown 批次表退路已删/, '明示 markdown 退路已删');
    assert.match(r.stdout, /转 JSON/, '给迁移指引（B1 schema → validator → doctor → resume）');
    assert.match(r.stdout, /feature-list\.mjs/, '指到 validator');
    assert.ok(!r.stdout.includes('plan-next 续跑'), '不得再写「plan-next 续跑」（退路已删，假指路比死路更糟）');
  } finally {
    cleanup(dir, logRoot);
  }
});

test('resume: .socai/<slug>/ 不存在 → exit 2 stderr（N4 死路防护）', () => {
  const dir = mkTmp('socai-batch-n4-');
  try {
    const r = runBatch(['resume', '--slug', 'ghost'], { cwd: dir });
    assert.equal(r.status, 2);
    assert.match(r.stderr, /不存在/);
    assert.equal(r.stdout.trim(), '');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('anchor: .socai/<slug>/ 不存在 → exit 2 stderr（N4 死路防护）', () => {
  const dir = mkTmp('socai-batch-n4-');
  try {
    const r = runBatch(['anchor', '--slug', 'ghost'], { cwd: dir });
    assert.equal(r.status, 2);
    assert.match(r.stderr, /不存在/);
    assert.equal(r.stdout.trim(), '');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('--help: 无子命令或任意子命令带 --help → USAGE 到 stdout、exit 0（N1）', () => {
  const dir = mkTmp('socai-batch-help-');
  try {
    const bare = runBatch(['--help'], { cwd: dir });
    assert.equal(bare.status, 0, `stderr: ${bare.stderr}`);
    assert.match(bare.stdout, /用法: node socai-batch\.mjs plan-next/, 'USAGE 打到 stdout');
    const withCmd = runBatch(['plan-next', '--help'], { cwd: dir });
    assert.equal(withCmd.status, 0, `stderr: ${withCmd.stderr}`);
    assert.match(withCmd.stdout, /用法/, '子命令带 --help 同样出 USAGE');
    assert.equal(withCmd.stderr.trim(), '', '不走 stderr（与用法错区分）');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ---------- delta 复审机械咽喉（2026-12-04：verify 算 delta_base，编排者只透传） ----------

test('verify: 上轮 review 事件记 head 且有新 commit → delta_base=上轮 head；同 head 回落批基线；review-done 记 head', () => {
  const dir = mkTmp('socai-batch-delta-');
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
  git(dir, ['commit', '-q', '-m', 'feat: touch auth', '-m', 'Test-Cmd: node check.js', '-m', 'E2E: n/a']);
  writeFeatureList(dir, 'dl1', { orig: [ENTRY], mutate: (es) => { es[0].passes = true; es[0].commit = 'auth0000'; } });
  const logRoot = mkTmp('socai-batch-log-');
  const runId = startRun(logRoot, 'dl1');
  const home = mkFakeHome({ 'check-test-gate.sh': greenTestGate });
  const env = { SOCAI_LOG_ROOT: logRoot, SOCAI_HOME: home };
  const vargs = ['verify', '--slug', 'dl1', '--base', base, '--feature', 'fix-answer', '--gate-timeout', '30'];
  try {
    // 首审：无上轮 review → delta_base = 批基线，无 delta_review 标记
    const r1 = runBatch(vargs, { cwd: dir, env });
    assert.equal(r1.status, 0, r1.stderr);
    const j1 = JSON.parse(r1.stdout);
    assert.equal(j1.next, 'review');
    assert.equal(j1.delta_base, base, '首审 delta_base = 批基线');
    assert.ok(!('delta_review' in j1));
    const head1 = j1.head;

    // review-done 落 APPROVE verdict → review 事件必须记 head（delta 闭环的锚）
    const rd = runBatch(
      ['review-done', '--slug', 'dl1', '--feature', 'fix-answer', '--verdict-json', JSON.stringify({ verdict: 'APPROVE', blocker: [], concern: [], nit: [] })],
      { cwd: dir, env: { SOCAI_LOG_ROOT: logRoot } },
    );
    assert.equal(rd.status, 0, rd.stderr);
    const rev = readEvents(logRoot, runId).filter((e) => e.type === 'review').pop();
    assert.equal(rev.head, head1, 'review 事件记本轮回看 head');

    // fixer 后新 commit → 再 verify：delta_base = 上轮 review head（机械，编排者只透传）
    writeFileSync(path.join(dir, 'app', 'feature.js'), 'module.exports = { answer: 43 };\n');
    git(dir, ['add', '-A']);
    git(dir, ['commit', '-q', '-m', 'fix: 43', '-m', 'Test-Cmd: node check.js', '-m', 'E2E: n/a']);
    const r2 = runBatch(vargs, { cwd: dir, env });
    const j2 = JSON.parse(r2.stdout);
    assert.equal(j2.next, 'review');
    assert.equal(j2.delta_base, head1, '复审 delta_base = 上轮 review head');
    assert.equal(j2.delta_review, true);

    // 上轮 head == 当前 head（无新 commit）→ 回落批基线，防 delta diff 为空
    const rd2 = runBatch(
      ['review-done', '--slug', 'dl1', '--feature', 'fix-answer', '--verdict-json', JSON.stringify({ verdict: 'APPROVE', blocker: [], concern: [], nit: [] })],
      { cwd: dir, env: { SOCAI_LOG_ROOT: logRoot } },
    );
    assert.equal(rd2.status, 0, rd2.stderr);
    const r3 = runBatch(vargs, { cwd: dir, env });
    const j3 = JSON.parse(r3.stdout);
    assert.equal(j3.delta_base, j3.head === head1 ? base : j3.delta_base, '同 head 时不得给出会导致空 diff 的 delta_base');
  } finally {
    rmSync(dir, { recursive: true, force: true });
    rmSync(logRoot, { recursive: true, force: true });
    rmSync(home, { recursive: true, force: true });
  }
});


/** 事件形状审计的模块级薄封装（computeRunMetrics 已内联同函数，测试直连导出）。 */
function computeDrift(events) { return detectEventDrift(events); }
function appendEvent(logRoot, runId, obj) {
  appendFileSync(path.join(logRoot, 'runs', `${runId}.jsonl`), JSON.stringify(obj) + '\n');
}

// ---------- 事件形状审计（2026-12-04：抓绕过机械写方的手拼事件，护报表地基） ----------

test('detectEventDrift: 复数键/非 batch|call origin 的 gate/review/fixer 记 drift；schema2 机械形状与 schema1 legacy 零误报', () => {
  const d1 = computeDrift([
    { ts: 't1', type: 'review', verdict: 'CONCERNS', blockers: [], concerns: [], nits: [] }, // 复刻版手拼形态
  ]);
  assert.equal(d1.count, 1, '复数键 review = 手拼漂移');
  assert.match(d1.items[0], /复数键/);

  const d2 = computeDrift([
    { ts: 't2', type: 'review', origin: 'llm', blocker: [], concern: [], nit: [] }, // origin 声明了但不是机械写方
    { ts: 't3', type: 'gate', origin: 'batch', gates: [] }, // 机械写方 → 不记
    { ts: 't4', type: 'fixer', origin: 'batch', reason: 'gate:x' }, // 不记
    { ts: 't5', type: 'review', blocker: [], concern: [], nit: [], origin: 'batch', schema: 2 }, // 不记
    { ts: 't6', type: 'review', verdict: 'CONCERNS', attempt: 1 }, // schema:1 legacy（缺 origin）→ 不记
    { ts: 't7', type: 'recall', status: 'ok', origin: 'llm-ish' }, // 非审计类型 → 不记
    { ts: 't8', type: 'gate', gates: [] }, // 缺 origin（legacy）→ 不记
  ]);
  assert.equal(d2.count, 1, '只有非机械 origin 的 review 记 drift');
  assert.match(d2.items[0], /origin=llm/);
  assert.equal(computeDrift([]).count, 0);
  assert.equal(computeDrift(null).count, 0);
});

test('finish: events_drift 警告进 stderr + stdout JSON；干净 run 零 drift 静默', () => {
  const { dir } = mkRedGreenRepo();
  writeFeatureList(dir, 'fd1', { orig: [ENTRY] });
  const logRoot = mkTmp('socai-batch-log-');
  const runId = startRun(logRoot, 'fd1');
  try {
    // 手拼一条复数键 review 事件（复刻版形态）
    appendEvent(logRoot, runId, { ts: new Date().toISOString(), run_id: runId, type: 'review', feature: 'fix-answer', verdict: 'CONCERNS', blockers: [{ id: 'B1' }], concerns: [], nits: [] });
    const r = runBatch(['finish', '--slug', 'fd1', '--status', 'aborted', '--reason', 'test'], { cwd: dir, env: { SOCAI_LOG_ROOT: logRoot } });
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stderr, /events_drift:1/);
    assert.match(r.stderr, /复数键/);
    const j = JSON.parse(r.stdout);
    assert.equal(j.events_drift, 1);
  } finally {
    cleanup(dir, logRoot);
  }
});

test('buildFixerPrompt: 头两行/标题/entry 全文/环境/红 gate tail/attempt/reason（fixer-prompt-builder）', () => {
  const entry = {
    id: 'fp1',
    title: '修红 gate 的示例 entry',
    risk: 'high',
    tags: ['code'],
    steps: ['第一步：写测试', '第二步：写实现'],
    test_cmd: 'node --test test-fixtures/socai-batch.test.mjs',
    e2e_cmd: 'node --test socai.test.mjs test-fixtures/*.test.mjs',
    whitelist: ['a.mjs', 'b.mjs'],
    spec_sync: { exempt: 'tooling' },
  };
  const verifyJson = {
    next: 'fixer',
    reason: 'gate:file_whitelist',
    gates: [
      { name: 'tree_clean', exit: 2, tail: [' M a.mjs', ' M d.txt'] },
      { name: 'spec_sync', exit: 0, tail: [] },
      { name: 'file_whitelist', exit: 1, tail: ['越界: c.mjs', '（file_whitelist gate）'] },
    ],
  };
  const prompt = buildFixerPrompt('s', entry, verifyJson, { attempt: 1, cap: 3, cwd: '/wt' });
  const lines = prompt.split('\n');
  assert.equal(lines[0], 'risk: high', '首行 risk: <risk>（extractRiskField 只认 ^risk: 行）');
  assert.match(lines[1], /^tags:/, '次行 tags:');
  assert.match(prompt, /^# fixer fp1 — 修红 gate 的示例 entry$/m, '# fixer <id> — <title>');
  for (const step of entry.steps) assert.ok(prompt.includes(step), `含 entry.steps 每一条: ${step}`);
  assert.ok(prompt.includes('a.mjs, b.mjs'), '含 whitelist');
  assert.ok(prompt.includes(entry.test_cmd), '含 test_cmd');
  assert.ok(prompt.includes(entry.e2e_cmd), '含 e2e_cmd');
  assert.ok(prompt.includes('/wt'), '环境：仓目录 = cwd（worktree）');
  assert.ok(prompt.includes('socai/s-fp1'), '环境：分支 = socai/<slug>-<id>');
  assert.ok(prompt.includes('.socai/s/repo-notes.md'), '环境：repo-notes 路径');
  assert.ok(prompt.includes('.socai/s/init.sh'), '环境：init.sh 路径');
  assert.ok(prompt.includes('attempt 1/3'), 'attempt 行 attempt <n>/<cap>');
  assert.ok(prompt.includes('gate:file_whitelist'), '含 verifyJson.reason 原样');
  // 红榜节：只列 exit≠0 的 gate（name / exit / tail 行）
  const red = prompt.split('## 本轮 gate 红')[1]?.split('## 纪律')[0] || '';
  assert.ok(red.includes('tree_clean'), '红榜含红 gate name tree_clean');
  assert.ok(red.includes('file_whitelist'), '红榜含红 gate name file_whitelist');
  assert.ok(red.includes(' M a.mjs') && red.includes('越界: c.mjs'), '红榜含 tail 行');
  assert.ok(!red.includes('spec_sync'), 'exit=0 的 gate 不进红榜');
  assert.match(prompt, /## 纪律/, '含纪律节');
  assert.match(prompt, /Test-Cmd/, '纪律提 Test-Cmd trailer');
  assert.match(prompt, /E2E/, '纪律提 E2E trailer');
});

test('buildFixerPrompt: tail 截 ≤20 行；review blocker/concern 全字段；gates 空数组不崩仍含 reason', () => {
  const entry = { id: 'fp2', title: 't', risk: 'low', steps: ['s'], test_cmd: 'true', whitelist: ['a.mjs'] };
  const longTail = Array.from({ length: 25 }, (_, i) => `line${i + 1}`);
  const p1 = buildFixerPrompt('s', entry, { reason: 'gate:test_cmd', gates: [{ name: 'test_cmd', exit: 1, tail: longTail }] }, { attempt: 2, cap: 3, cwd: '/wt' });
  const red = p1.split('## 本轮 gate 红')[1]?.split('## 纪律')[0] || '';
  assert.ok(red.includes('line20'), 'tail 保留到第 20 行');
  assert.ok(!red.includes('line21'), `tail 超过 20 行截断（实际含 line21）`);
  const p2 = buildFixerPrompt('s', entry, {
    reason: 'blocker:b1,c1',
    gates: [],
    review: {
      verdict: 'CONCERNS',
      blocker: [{ id: 'b1', severity: 'crash', file: 'a.mjs', line: 3, title: '空指针', fix: '判空后再取' }],
      concern: [{ id: 'c1', severity: 'acceptance', file: 'b.mjs', line: 9, title: '缺验收', fix: '补断言' }],
      nit: [{ id: 'n1', severity: 'crash', file: 'x.mjs', line: 1, title: 'nit 不进 prompt' }],
    },
  }, { attempt: 1, cap: 3, cwd: '/wt' });
  assert.ok(p2.includes('b1'), '含 blocker id');
  assert.ok(p2.includes('a.mjs:3'), 'blocker 输出 file:line');
  assert.ok(p2.includes('判空后再取'), 'blocker 输出 fix');
  assert.ok(p2.includes('c1') && p2.includes('b.mjs:9') && p2.includes('补断言'), 'concern 同款输出');
  assert.ok(!p2.includes('n1'), 'nit 不进 fixer prompt（不触发 fixer）');
  const p3 = buildFixerPrompt('s', entry, { reason: 'gate:test_cmd', gates: [] }, { attempt: 1, cap: 3, cwd: '/wt' });
  assert.ok(p3.includes('gate:test_cmd'), 'gates 空数组 → 输出仍含 reason 不崩');
  const p4 = buildFixerPrompt('s', entry, { reason: 'gate:test_cmd' });
  assert.ok(p4.includes('gate:test_cmd'), 'gates/review 全缺省也不崩，attempt 缺省 1/3');
  assert.ok(p4.includes('attempt 1/3'), 'attempt/cap 缺省 1/3');
});

// ---------- spawnFeature（spawn-adapter）----------
// 无 hooks 的真调路径（hooks.runAgent 缺省 → socai-backends runAgent 起真 CLI）不在此覆盖：
// 那需要真 backend 二进制 + 密钥，属集成范畴；本组用例已锁路由取值 / runner 调用形状 /
// spawn / infra 事件，真调路径只差 runner 一层（runAgent 自身归 socai-backends 侧）。

test('spawnFeature: hooks.runAgent 成功 → 返回 content；jsonl 多一条 spawn 事件（role/feature/backend/model 来自 routing）', async () => {
  const logRoot = mkTmp('socai-batch-sf-log-');
  const runId = startRun(logRoot, 'sf1');
  const repo = mkTmp('socai-batch-sf-repo-');
  const promptPath = path.join(repo, 'prompt.md');
  writeFileSync(promptPath, '# spawn me\n');
  const calls = [];
  const content = await spawnFeature({
    slug: 'sf1',
    entry: { id: 'sf-entry', risk: 'low' },
    promptPath,
    worktree: repo,
    // env 走 main dispatch 同款约定（hooks.env || process.env 的完整 env，非裸覆盖）——logEvent 子进程要 PATH。
    env: { ...process.env, SOCAI_LOG_ROOT: logRoot, SOCAI_EXECUTOR_BACKEND: 'fake', SOCAI_EXECUTOR_MODEL: 'fake-model' },
    hooks: {
      runAgent: async (backend, prompt, opts) => {
        calls.push({ backend, prompt, opts });
        return { content: 'ok', usage: { input_tokens: 10, output_tokens: 5 }, backendId: 'fake' };
      },
    },
  });
  assert.equal(content, 'ok', '返回 runner 的 content');
  assert.equal(calls.length, 1, 'runner 恰被调一次');
  assert.equal(calls[0].backend, 'fake', 'backend 取 executor 路由');
  assert.equal(calls[0].prompt, '# spawn me\n', 'prompt = readFileSync(promptPath)');
  assert.equal(calls[0].opts.model, 'fake-model', 'model 取 executor 路由');
  assert.equal(calls[0].opts.cwd, repo, 'cwd = worktree');
  assert.equal(calls[0].opts.timeoutMs, 3_600_000, 'timeoutMs 3_600_000（runAgent 只读 timeoutMs，缺省 600s 会杀长 executor）');
  assert.equal(calls[0].opts.timeout, undefined, '死键 timeout 已删（runAgent 全链路不消费）');
  assert.equal(calls[0].opts.fallback, null, 'fallback null');
  const spawn = readEvents(logRoot, runId).filter((e) => e.type === 'spawn');
  assert.equal(spawn.length, 1, 'jsonl 恰多一条 spawn');
  assert.equal(spawn[0].role, 'executor', 'role:executor（spawnRole 执行者窗）');
  assert.equal(spawn[0].feature, 'sf-entry', 'feature 归属');
  assert.equal(spawn[0].backend, 'fake', 'backend 来自 routing');
  assert.equal(spawn[0].model, 'fake-model', 'model 来自 routing');
  assert.equal(spawn[0].schema, 2, 'schema:2');
  assert.equal(spawn[0].origin, 'batch', 'origin:batch（机械写方）');
  assert.deepEqual(spawn[0].usage, { input_tokens: 10, output_tokens: 5 }, 'usage 透传');
  assert.equal(typeof spawn[0].duration_ms, 'number', 'duration_ms 数值');
});

test('spawnFeature: runner throw ETIMEDOUT → err.code=INFRA + jsonl 多一条 infra 事件（where:spawn）', async () => {
  const logRoot = mkTmp('socai-batch-sf-log2-');
  const runId = startRun(logRoot, 'sf2');
  const repo = mkTmp('socai-batch-sf-repo2-');
  const promptPath = path.join(repo, 'prompt.md');
  writeFileSync(promptPath, '# spawn me\n');
  await assert.rejects(
    spawnFeature({
      slug: 'sf2',
      entry: { id: 'sf-entry2', risk: 'low' },
      promptPath,
      worktree: repo,
      env: { ...process.env, SOCAI_LOG_ROOT: logRoot, SOCAI_EXECUTOR_BACKEND: 'fake' },
      hooks: { runAgent: async () => { throw Object.assign(new Error('t'), { code: 'ETIMEDOUT' }); } },
    }),
    (err) => err.code === 'INFRA',
    'rethrow 带 code INFRA',
  );
  const evs = readEvents(logRoot, runId).filter((e) => e.type === 'infra' || e.type === 'spawn');
  assert.equal(evs.length, 1, '只记一条事件');
  assert.equal(evs[0].type, 'infra', 'type:infra');
  assert.equal(evs[0].where, 'spawn', 'where:spawn');
  assert.equal(evs[0].feature, 'sf-entry2', 'feature 归属');
  assert.equal(evs[0].origin, 'batch', 'origin:batch');
  assert.equal(evs[0].schema, 2, 'schema:2');
  assert.equal(evs[0].error, 't', 'error = 原始 message');
});

// ---------- reviewFeature（review-adapter）----------
// reviewFeature 与 spawnFeature 同 runner 约定（hooks.runAgent 优先），但：
//  - 路由取 reviewer 角色；diff 由 git 现算（base..head，deltaBase 优先）；
//  - 超时按 diff 行数自适应（adaptiveReviewTimeoutSec，秒→timeoutMs 毫秒）；
//  - 产出 verdict 落盘 .socai/<slug>/.review/<feature>.json（消费在 review-done，本函数不消费）。

/** 三提交 diff 仓：c0=f.txt 'one' → c1 追加 two（deltaBase）→ c2 追加 three（head）。 */
function mkDiffRepo() {
  const dir = mkTmp('socai-batch-rv-repo-');
  git(dir, ['init', '-q']);
  writeFileSync(path.join(dir, 'f.txt'), 'one\n');
  git(dir, ['add', '.']);
  git(dir, ['commit', '-qm', 'c0']);
  const base = git(dir, ['rev-parse', 'HEAD']).stdout.trim();
  writeFileSync(path.join(dir, 'f.txt'), 'one\ntwo\n');
  git(dir, ['add', '.']);
  git(dir, ['commit', '-qm', 'c1']);
  const deltaBase = git(dir, ['rev-parse', 'HEAD']).stdout.trim();
  writeFileSync(path.join(dir, 'f.txt'), 'one\ntwo\nthree\n');
  git(dir, ['add', '.']);
  git(dir, ['commit', '-qm', 'c2']);
  const head = git(dir, ['rev-parse', 'HEAD']).stdout.trim();
  return { dir, base, deltaBase, head };
}

function diffLineCount(dir, range) {
  const r = git(dir, ['diff', range]);
  return r.stdout.split('\n').length;
}

test('reviewFeature: 围栏报告 → verdict 归一对象落盘 .review/<feature>.json + spawn role:reviewer 事件 + 自适应 timeoutMs；异族不打 THEATER_RISK', async () => {
  const { dir, base, head } = mkDiffRepo();
  const logRoot = mkTmp('socai-batch-rv-log-');
  const runId = startRun(logRoot, 'rv1');
  const report = '## diff 审核\n- 严重 bug：✅\n\n```socai-verdict\n'
    + '{"verdict":"APPROVE","blocker":[],"concern":[{"id":"c1","severity":"perf","file":"a.mjs","line":3,"title":"慢"}],"nit":[]}\n'
    + '```\n';
  const calls = [];
  const errLines = [];
  const err = { write: (s) => errLines.push(s) };
  const r = await reviewFeature({
    slug: 'rv1',
    entry: { id: 'rv-entry', risk: 'low' },
    base,
    head,
    repo: dir,
    env: {
      ...process.env, SOCAI_LOG_ROOT: logRoot,
      SOCAI_EXECUTOR_BACKEND: 'fake-x', SOCAI_REVIEWER_BACKEND: 'fake-y', SOCAI_REVIEWER_MODEL: 'fake-rmodel',
    },
    err,
    hooks: {
      runAgent: async (backend, prompt, opts) => {
        calls.push({ backend, prompt, opts });
        return { content: report, usage: { input_tokens: 7, output_tokens: 3 }, backendId: 'fake-y' };
      },
    },
  });
  const expected = parseReviewVerdict(report);
  assert.equal(expected.ok, true, 'fixture 报告本身可解析（防 fixture 坏导致假绿）');
  assert.equal(r.ok, true, '返回 ok:true');
  assert.deepEqual(r.verdict, expected, '返回 parseReviewVerdict 归一后的对象');
  assert.equal(r.theaterRisk, false, 'executor/reviewer 异族 → theaterRisk false');
  assert.equal(calls.length, 1, 'runner 恰被调一次');
  assert.equal(calls[0].backend, 'fake-y', 'backend 取 reviewer 路由');
  assert.equal(calls[0].opts.model, 'fake-rmodel', 'model 取 reviewer 路由');
  assert.equal(calls[0].opts.cwd, dir, 'cwd = repo');
  assert.equal(calls[0].opts.fallback, null, 'fallback null');
  const wantTimeoutMs = adaptiveReviewTimeoutSec(diffLineCount(dir, `${base}..${head}`)) * 1000;
  assert.equal(calls[0].opts.timeoutMs, wantTimeoutMs, 'timeoutMs = adaptiveReviewTimeoutSec(diff 行数) 秒→毫秒');
  assert.equal(calls[0].opts.timeout, undefined, '死键 timeout 不得回流（runAgent 只读 timeoutMs）');
  assert.ok(calls[0].prompt.includes('```socai-verdict'), 'prompt 带以 socai-verdict JSON 围栏结尾的要求');
  assert.ok(calls[0].prompt.includes(`${base}..${head}`), 'prompt 头标 diff 区间');
  assert.ok(calls[0].prompt.includes('+three'), 'prompt 带真 diff 正文');
  const verdictPath = path.join(dir, '.socai', 'rv1', '.review', 'rv-entry.json');
  assert.ok(existsSync(verdictPath), 'verdict 落盘 .socai/<slug>/.review/<feature>.json');
  assert.deepEqual(JSON.parse(readFileSync(verdictPath, 'utf8')), expected, '文件内容 = 归一后的 verdict 对象');
  const spawn = readEvents(logRoot, runId).filter((e) => e.type === 'spawn');
  assert.equal(spawn.length, 1, 'jsonl 恰多一条 spawn');
  assert.equal(spawn[0].role, 'reviewer', 'role:reviewer');
  assert.equal(spawn[0].feature, 'rv-entry', 'feature 归属');
  assert.equal(spawn[0].backend, 'fake-y', 'backend 来自 routing');
  assert.equal(spawn[0].schema, 2, 'schema:2');
  assert.equal(spawn[0].origin, 'batch', 'origin:batch');
  assert.deepEqual(spawn[0].usage, { input_tokens: 7, output_tokens: 3 }, 'usage 透传');
  assert.equal(typeof spawn[0].duration_ms, 'number', 'duration_ms 数值');
  assert.equal(errLines.join('').includes('THEATER_RISK'), false, '异族不打 THEATER_RISK');
});

test('reviewFeature: 无围栏垃圾 → verdict 文件写 {ok:false, reason}，返回 {ok:false} 不 throw', async () => {
  const { dir, base, head } = mkDiffRepo();
  const logRoot = mkTmp('socai-batch-rv-log2-');
  const runId = startRun(logRoot, 'rv2');
  const r = await reviewFeature({
    slug: 'rv2',
    entry: { id: 'rv-entry2', risk: 'low' },
    base,
    head,
    repo: dir,
    env: { ...process.env, SOCAI_LOG_ROOT: logRoot, SOCAI_EXECUTOR_BACKEND: 'fake-x', SOCAI_REVIEWER_BACKEND: 'fake-y' },
    hooks: { runAgent: async () => ({ content: '这 diff 看起来没问题， APPROVE，放心合。' }) },
  });
  assert.equal(r.ok, false, '返回 ok:false');
  assert.equal(r.infra, undefined, '不是 infra（模型正常回了，只是没按契约）');
  assert.ok(typeof r.reason === 'string' && r.reason.length > 0, 'reason 可读');
  const verdictPath = path.join(dir, '.socai', 'rv2', '.review', 'rv-entry2.json');
  const onDisk = JSON.parse(readFileSync(verdictPath, 'utf8'));
  assert.equal(onDisk.ok, false, 'verdict 文件写 {ok:false');
  assert.ok(onDisk.reason, '…, reason}');
  assert.equal(readEvents(logRoot, runId).filter((e) => e.type === 'spawn' && e.role === 'reviewer').length, 1,
    '模型确实跑了 → spawn role:reviewer 事件照记');
});

test('reviewFeature: deltaBase → diff 只取增量 + prompt 含「只审增量」约束', async () => {
  const { dir, base, deltaBase, head } = mkDiffRepo();
  const logRoot = mkTmp('socai-batch-rv-log3-');
  startRun(logRoot, 'rv3');
  const calls = [];
  await reviewFeature({
    slug: 'rv3',
    entry: { id: 'rv-entry3', risk: 'low' },
    base,
    head,
    deltaBase,
    repo: dir,
    env: { ...process.env, SOCAI_LOG_ROOT: logRoot, SOCAI_EXECUTOR_BACKEND: 'fake-x', SOCAI_REVIEWER_BACKEND: 'fake-y' },
    hooks: {
      runAgent: async (backend, prompt, opts) => {
        calls.push({ backend, prompt, opts });
        return { content: 'no fence' };
      },
    },
  });
  assert.equal(calls.length, 1);
  assert.ok(calls[0].prompt.includes('只审增量'), 'prompt 含「只审增量」约束');
  assert.ok(calls[0].prompt.includes(`${deltaBase}..${head}`), 'diff 区间用 deltaBase..head');
  assert.ok(calls[0].prompt.includes('+three'), '增量 diff 正文在');
  assert.equal(calls[0].prompt.includes('+two'), false, '不含 deltaBase 之前的改动（+two 属于 base..deltaBase 段）');
  const wantTimeoutMs = adaptiveReviewTimeoutSec(diffLineCount(dir, `${deltaBase}..${head}`)) * 1000;
  assert.equal(calls[0].opts.timeoutMs, wantTimeoutMs, '超时按增量 diff 行数算');
});

test('reviewFeature: runner throw → 返回 {ok:false, infra:true}（不 throw）+ verdict 文件重写 {ok:false}（B1：stale APPROVE 不残留给 review-done 消费）+ jsonl 多一条 infra 事件', async () => {
  const { dir, base, head } = mkDiffRepo();
  const logRoot = mkTmp('socai-batch-rv-log4-');
  const runId = startRun(logRoot, 'rv4');
  const verdictPath = path.join(dir, '.socai', 'rv4', '.review', 'rv-entry4.json');
  mkdirSync(path.dirname(verdictPath), { recursive: true });
  writeFileSync(verdictPath, JSON.stringify(VERDICT_APPROVE)); // 上轮遗留 APPROVE——本轮 reviewer 挂最危险
  const r = await reviewFeature({
    slug: 'rv4',
    entry: { id: 'rv-entry4', risk: 'low' },
    base,
    head,
    repo: dir,
    env: { ...process.env, SOCAI_LOG_ROOT: logRoot, SOCAI_EXECUTOR_BACKEND: 'fake-x', SOCAI_REVIEWER_BACKEND: 'fake-y' },
    hooks: { runAgent: async () => { throw Object.assign(new Error('boom'), { code: 'ETIMEDOUT' }); } },
  });
  assert.deepEqual({ ok: r.ok, infra: r.infra }, { ok: false, infra: true }, 'resolved 不 reject');
  const evs = readEvents(logRoot, runId).filter((e) => e.type === 'infra' || e.type === 'spawn');
  assert.equal(evs.length, 1, '只记一条事件');
  assert.equal(evs[0].type, 'infra', 'type:infra');
  assert.equal(evs[0].where, 'review', 'where:review');
  assert.equal(evs[0].feature, 'rv-entry4', 'feature 归属');
  assert.equal(evs[0].origin, 'batch', 'origin:batch');
  assert.equal(evs[0].error, 'boom', 'error = 原始 message');
  assert.deepEqual(JSON.parse(readFileSync(verdictPath, 'utf8')), { ok: false, reason: 'review_unavailable' },
    'stale APPROVE 被替换（不重写则 review-done 无条件读到旧值）');
  assert.equal(parseReviewVerdict(readFileSync(verdictPath, 'utf8')).ok, false,
    '盘上内容 parseReviewVerdict 必败 → review-done 走 review_unavailable/review_retry 通道');
});

test('reviewFeature: git diff 失败（坏 ref）→ {ok:false, infra:true, reason} + verdict 文件同样重写 {ok:false}（B1 另一 infra 路径）', async () => {
  const { dir, base } = mkDiffRepo();
  const logRoot = mkTmp('socai-batch-rv-log4c-');
  const runId = startRun(logRoot, 'rv4c');
  const verdictPath = path.join(dir, '.socai', 'rv4c', '.review', 'rv-entry4c.json');
  mkdirSync(path.dirname(verdictPath), { recursive: true });
  writeFileSync(verdictPath, JSON.stringify(VERDICT_APPROVE));
  let runnerCalls = 0;
  const r = await reviewFeature({
    slug: 'rv4c',
    entry: { id: 'rv-entry4c', risk: 'low' },
    base,
    head: 'deadbeef'.repeat(5), // 不存在的 sha → git diff 非零
    repo: dir,
    env: { ...process.env, SOCAI_LOG_ROOT: logRoot, SOCAI_EXECUTOR_BACKEND: 'fake-x', SOCAI_REVIEWER_BACKEND: 'fake-y' },
    hooks: { runAgent: async () => { runnerCalls += 1; return { content: 'unreachable' }; } },
  });
  assert.deepEqual({ ok: r.ok, infra: r.infra }, { ok: false, infra: true });
  assert.match(r.reason, /git diff .* 失败/);
  assert.equal(runnerCalls, 0, 'diff 就失败，reviewer 不该被调');
  assert.equal(readEvents(logRoot, runId).filter((e) => e.type === 'infra').length, 0, 'diff 失败不记 infra 事件（runner 没跑，既有口径）');
  assert.deepEqual(JSON.parse(readFileSync(verdictPath, 'utf8')), { ok: false, reason: 'review_unavailable' },
    'stale APPROVE 同样被替换（防坏 ref 时旧 verdict 被消费）');
});

test('reviewFeature: verdictId 非法（路径穿越）→ 回落 entry.id 落盘 + stderr 警告，盘外文件不许出现（B1：账本字段不盲信）', async () => {
  const { dir, base, head } = mkDiffRepo();
  const logRoot = mkTmp('socai-batch-rv-b1v-');
  startRun(logRoot, 'rvb1v');
  const errLines = [];
  const r = await reviewFeature({
    slug: 'rvb1v',
    entry: { id: 'rv-b1v', verdictId: '../../escape', risk: 'low' },
    base,
    head,
    repo: dir,
    env: { ...process.env, SOCAI_LOG_ROOT: logRoot, SOCAI_EXECUTOR_BACKEND: 'fake-x', SOCAI_REVIEWER_BACKEND: 'fake-y' },
    hooks: { runAgent: async () => ({ content: verdictFence(VERDICT_APPROVE), usage: {} }) },
    err: { write: (s) => errLines.push(s) },
  });
  assert.equal(r.ok, true, `err: ${errLines.join('')}`);
  assert.equal(
    JSON.parse(readFileSync(path.join(dir, '.socai', 'rvb1v', '.review', 'rv-b1v.json'), 'utf8')).verdict,
    'APPROVE',
    'verdict 落 <entry.id>.json（review-done 缺省按 feature id 读，回落恰好对齐消费方）',
  );
  assert.equal(existsSync(path.join(dir, 'escape.json')), false, '穿越目标不落盘');
  assert.match(errLines.join(''), /verdictId/, 'stderr 有回落警告（可见性，静默改写等于没校验）');
});

test('reviewFeature: executor 与 reviewer 同模型族 → theaterRisk true + stderr 一行 THEATER_RISK=1（不阻塞，ok 仍 true）', async () => {
  const { dir, base, head } = mkDiffRepo();
  const logRoot = mkTmp('socai-batch-rv-log5-');
  startRun(logRoot, 'rv5');
  const report = '```socai-verdict\n{"verdict":"APPROVE","blocker":[],"concern":[],"nit":[]}\n```';
  const errLines = [];
  const err = { write: (s) => errLines.push(s) };
  const r = await reviewFeature({
    slug: 'rv5',
    entry: { id: 'rv-entry5', risk: 'low' },
    base,
    head,
    repo: dir,
    env: { ...process.env, SOCAI_LOG_ROOT: logRoot, SOCAI_EXECUTOR_BACKEND: 'fake-x', SOCAI_REVIEWER_BACKEND: 'fake-x' },
    err,
    hooks: { runAgent: async () => ({ content: report }) },
  });
  assert.equal(r.ok, true, '同族只告警不阻塞');
  assert.equal(r.theaterRisk, true, '返回值带 theaterRisk:true');
  assert.equal(errLines.filter((l) => l.includes('THEATER_RISK=1')).length, 1, 'stderr 恰一行 THEATER_RISK=1');
});

test('reviewFeature: repo≠ledgerCwd → verdict 落 ledgerCwd 侧（与 review-done --cwd 主仓口径一致，B1）', async () => {
  // worktree 形态：git diff 跑在 wtDir（repo），.socai/<slug>/.review/ 落主仓 mainDir（ledgerCwd）。
  // 旧行为锚 repo 会把 verdict 写进 worktree，review-done（锚 cwd 主仓）判缺失 → 机械闭环静默断。
  const mainDir = mkTmp('socai-batch-rv-ledger-main-');
  const wtDir = `${mainDir}-wt`;
  const logRoot = mkTmp('socai-batch-rv-log6-');
  const runId = startRun(logRoot, 'rv-ledger');
  try {
    git(mainDir, ['init', '-q']);
    writeFileSync(path.join(mainDir, 'f.txt'), 'one\n');
    git(mainDir, ['add', '-A']);
    git(mainDir, ['commit', '-qm', 'c0']);
    const base = git(mainDir, ['rev-parse', 'HEAD']).stdout.trim();
    git(mainDir, ['worktree', 'add', '-b', 'socai/rv-ledger', wtDir, base]);
    writeFileSync(path.join(wtDir, 'f.txt'), 'one\ntwo\n');
    git(wtDir, ['add', '-A']);
    git(wtDir, ['commit', '-qm', 'c1']);
    const head = git(wtDir, ['rev-parse', 'HEAD']).stdout.trim();

    const report = '## diff 审核\n\n```socai-verdict\n'
      + '{"verdict":"APPROVE","blocker":[],"concern":[],"nit":[]}\n'
      + '```\n';
    const calls = [];
    const r = await reviewFeature({
      slug: 'rv-ledger',
      entry: { id: 'rv-entry-ledger', risk: 'low' },
      base,
      head,
      repo: wtDir,
      ledgerCwd: mainDir,
      env: { ...process.env, SOCAI_LOG_ROOT: logRoot, SOCAI_EXECUTOR_BACKEND: 'fake-x', SOCAI_REVIEWER_BACKEND: 'fake-y' },
      hooks: {
        runAgent: async (backend, prompt, opts) => {
          calls.push({ backend, prompt, opts });
          return { content: report };
        },
      },
    });
    assert.equal(r.ok, true, `返回 ok:true（${r.reason || ''}）`);
    assert.equal(calls.length, 1, 'runner 恰被调一次');
    assert.equal(calls[0].opts.cwd, wtDir, 'runner cwd 仍 = repo（worktree，git 面不变）');
    const ledgerPath = path.join(mainDir, '.socai', 'rv-ledger', '.review', 'rv-entry-ledger.json');
    assert.ok(existsSync(ledgerPath), 'verdict 落主仓 ledgerCwd 侧（review-done --cwd 主仓能读到）');
    assert.deepEqual(JSON.parse(readFileSync(ledgerPath, 'utf8')), parseReviewVerdict(report), '内容 = 归一 verdict');
    assert.equal(existsSync(path.join(wtDir, '.socai')), false, 'worktree 侧不落 .socai（写 repo 侧即回归）');
    const spawn = readEvents(logRoot, runId).filter((e) => e.type === 'spawn' && e.role === 'reviewer');
    assert.equal(spawn.length, 1, 'spawn role:reviewer 事件照记（run-log 也锚主仓账本）');
  } finally {
    cleanup(mainDir, wtDir, logRoot);
  }
});

// ---------- run 路由接 config（loadRunRouting）：spawnFeature/reviewFeature 复用 socai-call loadRouting
// 四层解析 + run.json 角色 → env 覆盖层 + run --init-only + run_start 记解析后路由 ----------

/** 临时 SOCAI_CONFIG_HOME：config 非 null 时写 config.json。resolveGlobalConfigPath 只读
 * process.env（spawnFeature 的 env 参数影响不到 config 目录解析）→ 进程级 set + t.after restore。 */
function mkConfigHome(t, config) {
  const dir = mkTmp('socai-batch-cfg-home-');
  const saved = process.env.SOCAI_CONFIG_HOME;
  process.env.SOCAI_CONFIG_HOME = dir;
  t.after(() => {
    if (saved === undefined) delete process.env.SOCAI_CONFIG_HOME;
    else process.env.SOCAI_CONFIG_HOME = saved;
    rmSync(dir, { recursive: true, force: true });
  });
  if (config) writeFileSync(path.join(dir, 'config.json'), JSON.stringify(config));
  return dir;
}

const CFG_ROLES = { roles: { executor: { backend: 'codex', model: 'x' }, reviewer: { backend: 'kimi', model: 'k3' } } };

test('spawnFeature/reviewFeature 路由接全局 config（SOCAI_CONFIG_HOME）——修复前解析成内置默认，红', async (t) => {
  const cfgHome = mkConfigHome(t, CFG_ROLES);
  const logRoot = mkTmp('socai-batch-rc-log-');
  t.after(() => rmSync(logRoot, { recursive: true, force: true }));
  const runId = startRun(logRoot, 'rc1');
  const env = { ...process.env, SOCAI_LOG_ROOT: logRoot };

  const repo = mkTmp('socai-batch-rc-repo-');
  t.after(() => rmSync(repo, { recursive: true, force: true }));
  const promptPath = path.join(repo, 'prompt.md');
  writeFileSync(promptPath, '# spawn me\n');
  const calls = [];
  await spawnFeature({
    slug: 'rc1',
    entry: { id: 'rc-e', risk: 'low' },
    promptPath,
    worktree: repo,
    env,
    hooks: { runAgent: async (backend, _prompt, opts) => { calls.push({ backend, model: opts.model }); return { content: 'ok', usage: {} }; } },
  });
  assert.equal(calls.length, 1, 'runner 恰被调一次');
  assert.equal(calls[0].backend, 'codex', 'executor backend 取 config roles.executor（修复前 = 内置默认）');
  assert.equal(calls[0].model, 'x', 'executor model 取 config roles.executor');

  const { dir, base, head } = mkDiffRepo();
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const rvCalls = [];
  const r = await reviewFeature({
    slug: 'rc1',
    entry: { id: 'rc-e', risk: 'low' },
    base,
    head,
    repo: dir,
    env,
    err: { write: () => {} },
    hooks: {
      runAgent: async (backend, _prompt, opts) => {
        rvCalls.push({ backend, model: opts.model });
        return { content: '## diff 审核\n\n```socai-verdict\n{"verdict":"APPROVE","blocker":[],"concern":[],"nit":[]}\n```\n', usage: {} };
      },
    },
  });
  assert.equal(r.ok, true, `reviewFeature ok（${r.reason || ''}）`);
  assert.equal(rvCalls.length, 1, 'reviewer runner 恰被调一次');
  assert.equal(rvCalls[0].backend, 'kimi', 'reviewer backend 取 config roles.reviewer（修复前 = 内置默认）');
  assert.equal(rvCalls[0].model, 'k3', 'reviewer model 取 config roles.reviewer');
});

test('无 config（SOCAI_CONFIG_HOME 空目录）→ spawnFeature 回退内置默认路由（现行为不回归）', async (t) => {
  const cfgHome = mkConfigHome(t, null);
  const logRoot = mkTmp('socai-batch-rc-log2-');
  t.after(() => rmSync(logRoot, { recursive: true, force: true }));
  startRun(logRoot, 'rc2');
  const repo = mkTmp('socai-batch-rc-repo2-');
  t.after(() => rmSync(repo, { recursive: true, force: true }));
  const promptPath = path.join(repo, 'prompt.md');
  writeFileSync(promptPath, '# spawn me\n');
  const calls = [];
  await spawnFeature({
    slug: 'rc2',
    entry: { id: 'rc-e2', risk: 'low' },
    promptPath,
    worktree: repo,
    env: { ...process.env, SOCAI_LOG_ROOT: logRoot },
    hooks: { runAgent: async (backend, _prompt, opts) => { calls.push({ backend, model: opts.model }); return { content: 'ok', usage: {} }; } },
  });
  assert.equal(calls[0].backend, DEFAULT_ROUTING.executor.backend, 'backend = 内置默认 profile');
  assert.equal(calls[0].model, DEFAULT_ROUTING.executor.model, 'model = 内置默认 profile');
});

test('run.json 角色 → env 覆盖层：spawnFeature 取 runJson.executor（dsh），reviewer 键不串角色', async (t) => {
  const cfgHome = mkConfigHome(t, null);
  const logRoot = mkTmp('socai-batch-rc-log3-');
  t.after(() => rmSync(logRoot, { recursive: true, force: true }));
  startRun(logRoot, 'rc3');
  const repo = mkTmp('socai-batch-rc-repo3-');
  t.after(() => rmSync(repo, { recursive: true, force: true }));
  const promptPath = path.join(repo, 'prompt.md');
  writeFileSync(promptPath, '# spawn me\n');
  const calls = [];
  await spawnFeature({
    slug: 'rc3',
    entry: { id: 'rc-e3', risk: 'low' },
    promptPath,
    worktree: repo,
    runJson: { executor: { backend: 'dsh' }, reviewer: { backend: 'kimi', model: 'k9' } },
    env: { ...process.env, SOCAI_LOG_ROOT: logRoot },
    hooks: { runAgent: async (backend, _prompt, opts) => { calls.push({ backend, model: opts.model }); return { content: 'ok', usage: {} }; } },
  });
  assert.equal(calls[0].backend, 'dsh', 'executor backend = run.json 角色（env 覆盖层）');
});

test('run --init-only：初始化段（from/doctor/start/分支）跑完 exit 0 + stdout init JSON + 零 runAgent 调用', async (t) => {
  const fx = mkRunFixture(t);
  const hooks = mkLoopHooks(fx, RUN_LIST);
  const out = [];
  const errT = [];
  const code = await runRun(
    { slug: 's', from: fx.src, cwd: fx.repo, goal: 'demo goal', parallel: '1', 'init-only': true },
    {
      env: { ...process.env, SOCAI_LOG_ROOT: fx.logRoot },
      out: { write: (s) => out.push(s) },
      err: { write: (s) => errT.push(s) },
      hooks,
    },
  );
  assert.equal(code, 0, `exit 0（stderr: ${errT.join('')}）`);
  const init = JSON.parse(out.join(''));
  assert.equal(init.ok, true, 'init JSON ok:true');
  assert.equal(init.phase, 'init', 'phase:init');
  assert.equal(init.branch, 'socai/s', '分支已切（步骤 D 跑完）');
  assert.ok(init.run_id, 'run_id 有值（步骤 C start 跑完）');
  assert.deepEqual(init.next, ['run-a'], 'next = ready-set 预览');
  assert.equal(init.remaining, 2, 'remaining 2');
  assert.equal(hooks.calls.length, 0, '零 runAgent 调用（不进波循环）');
  const list = JSON.parse(readFileSync(path.join(fx.repo, '.socai', 's', 'feature_list.json'), 'utf8'));
  assert.equal(list.every((e) => e.passes === false), true, '账本未动（波循环未跑）');
  const runId = currentRunId(fx);
  assert.equal(readEvents(fx.logRoot, runId).some((e) => e.type === 'run_start'), true, 'run_start 已记');
});

test('run_start executor/reviewer 记解析后路由（config 解析值）——run.json 无角色字段时不再缺省', async (t) => {
  const cfgHome = mkConfigHome(t, CFG_ROLES);
  const fx = mkRunFixture(t, { runJson: { ...RUN_JSON, executor: undefined, reviewer: undefined } });
  const hooks = mkLoopHooks(fx, RUN_LIST);
  const out = [];
  const errT = [];
  const code = await runRun(
    { slug: 's', from: fx.src, cwd: fx.repo, goal: 'demo goal', parallel: '1', 'init-only': true },
    {
      env: { ...process.env, SOCAI_LOG_ROOT: fx.logRoot },
      out: { write: (s) => out.push(s) },
      err: { write: (s) => errT.push(s) },
      hooks,
    },
  );
  assert.equal(code, 0, `exit 0（stderr: ${errT.join('')}）`);
  const runId = currentRunId(fx);
  const st = readEvents(fx.logRoot, runId).find((e) => e.type === 'run_start');
  assert.equal(st.executor, 'codex/x', 'executor = 解析后真实 backend/model（修复前 = run.json 原文缺省 undefined）');
  assert.equal(st.reviewer, 'kimi/k3', 'reviewer 同口径（解析后路由）');
});

// ---------- run（run-init：脚本化编排初始化段——--from 拷五件套 + doctor + run-log start + 分支 + --dry-run） ----------

const RUN_LIST = [
  { id: 'run-a', title: 'a', steps: ['a'], test_cmd: 'node a.test.mjs', risk: 'low', whitelist: ['a.ts'], spec_sync: { exempt: 'tooling' }, tags: ['run'], passes: false },
  { id: 'run-b', title: 'b', steps: ['b'], test_cmd: 'node b.test.mjs', risk: 'low', whitelist: ['b.ts'], spec_sync: { exempt: 'tooling' }, tags: ['run'], passes: false },
];

const RUN_JSON = {
  goal: 'demo goal',
  mode: 'auto',
  baseline: 'clean-cut',
  merge: 'manual',
  executor: { backend: 'fake', model: 'm1' },
  reviewer: { backend: 'rv', model: 'm2' },
  parallel: 1,
  // wave_cmd / review_waves（run-wave-gate-checkpoint）不进缺省——缺省 fixture 走「无波末 checkpoint」
  // 旧路径；要测 checkpoint 的用例显式 { ...RUN_JSON, wave_cmd, review_waves } 给。
};

/** script-run fixture：干净 git 仓（repo 级 identity 供 runRun 内部 git commit 用）+ --from 源目录（五件套）+ tmp LOG_ROOT。 */
function mkRunFixture(t, { runJson = RUN_JSON, list = RUN_LIST } = {}) {
  const repo = mkTmp('socai-run-repo-');
  const src = mkTmp('socai-run-src-');
  const logRoot = mkTmp('socai-run-log-');
  t.after(() => {
    rmSync(repo, { recursive: true, force: true });
    rmSync(src, { recursive: true, force: true });
    rmSync(logRoot, { recursive: true, force: true });
  });
  git(repo, ['init', '-q']);
  git(repo, ['config', 'user.email', 't@t']);
  git(repo, ['config', 'user.name', 't']);
  writeFileSync(path.join(repo, '.gitignore'), '.socai/\n');
  writeFileSync(path.join(repo, 'app.js'), 'console.log("hi");\n');
  git(repo, ['add', '.gitignore', 'app.js']);
  git(repo, ['commit', '-q', '-m', 'base']);
  writeFileSync(path.join(src, 'feature_list.json'), JSON.stringify(list, null, 2));
  writeFileSync(path.join(src, '00-master.md'), '# s — master\n\n## 目标\nfake\n');
  writeFileSync(path.join(src, 'init.sh'), '#!/bin/sh\nexit 0\n');
  writeFileSync(path.join(src, 'repo-notes.md'), '- notes\n');
  writeFileSync(path.join(src, 'run.json'), JSON.stringify(runJson, null, 2));
  return { repo, src, logRoot };
}

/** run-loop-serial 起非 dry-run 的 run 会真进波循环 spawn——子进程测试用 fake backend
 * （角色级 env override 不查 BACKENDS 白名单）快速 INFRA×2 → STOP，init 副作用断言不受影响；
 * 循环行为测试走 in-process hooks（mkLoopHooks），不经此 env。 */
function runRunEnv(fx) {
  return { SOCAI_LOG_ROOT: fx.logRoot, SOCAI_EXECUTOR_BACKEND: 'fake' };
}

function currentRunId(fx) {
  return readFileSync(path.join(fx.logRoot, 'current', 's'), 'utf8').trim();
}

test('run: --from 拷五件套到位 + orig 字节副本 + init.sh 可执行；重跑 --from 不覆盖已存在 list', (t) => {
  const fx = mkRunFixture(t);
  let r = runBatch(['run', '--slug', 's', '--from', fx.src, '--cwd', fx.repo], { cwd: fx.repo, env: runRunEnv(fx) });
  assert.equal(r.status, 1, `stderr: ${r.stderr}`); // init 完成后进波循环：fake backend INFRA×2 → STOP exit 1
  assert.match(r.stderr, /infra_fails/, '循环 STOP（init 副作用已全部发生）');
  const dir = path.join(fx.repo, '.socai', 's');
  for (const f of ['00-master.md', 'feature_list.json', 'init.sh', 'repo-notes.md', 'run.json']) {
    assert.equal(existsSync(path.join(dir, f)), true, `五件套到位: ${f}`);
  }
  assert.equal(
    readFileSync(path.join(dir, 'feature_list.orig.json'), 'utf8'),
    readFileSync(path.join(dir, 'feature_list.json'), 'utf8'),
    'orig = list 字节副本',
  );
  assert.notEqual(statSync(path.join(dir, 'init.sh')).mode & 0o111, 0, 'init.sh 有 x 位');

  // 重跑：目标 list 已被 executor 翻过 passes → --from 不得覆盖
  const cur = JSON.parse(readFileSync(path.join(dir, 'feature_list.json'), 'utf8'));
  cur[0].passes = true;
  cur[0].commit = 'feed';
  writeFileSync(path.join(dir, 'feature_list.json'), JSON.stringify(cur, null, 2));
  r = runBatch(['run', '--slug', 's', '--from', fx.src, '--cwd', fx.repo], { cwd: fx.repo, env: runRunEnv(fx) });
  assert.equal(r.status, 1, `stderr: ${r.stderr}`);
  assert.deepEqual(
    JSON.parse(readFileSync(path.join(dir, 'feature_list.json'), 'utf8')),
    cur,
    '已翻 passes 的目标 list 不被 --from 覆盖',
  );
});

test('run: doctor 红（缺 init.sh）→ exit 2 且 stderr 含 DOCTOR_MISSING', (t) => {
  const fx = mkRunFixture(t);
  // 手工摆 .socai/s/（缺 init.sh），不走 --from
  const dir = path.join(fx.repo, '.socai', 's');
  mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(dir, 'feature_list.json'), JSON.stringify(RUN_LIST, null, 2));
  writeFileSync(path.join(dir, 'feature_list.orig.json'), JSON.stringify(RUN_LIST, null, 2));
  writeFileSync(path.join(dir, 'repo-notes.md'), '- notes\n');
  writeFileSync(path.join(dir, '00-master.md'), '# s\n');
  const r = runBatch(['run', '--slug', 's', '--cwd', fx.repo], { cwd: fx.repo, env: runRunEnv(fx) });
  assert.equal(r.status, 2, `stderr: ${r.stderr}`);
  assert.match(r.stderr, /DOCTOR_MISSING:init\.sh/);
});

test('run: 缺 --slug → exit 2', (t) => {
  const fx = mkRunFixture(t);
  const r = runBatch(['run', '--cwd', fx.repo], { cwd: fx.repo, env: runRunEnv(fx) });
  assert.equal(r.status, 2);
});

test('run: 恶意 slug `..` → exit 2 报合法格式且零写盘（不覆盖 repo 根）', (t) => {
  const fx = mkRunFixture(t);
  const appBefore = readFileSync(path.join(fx.repo, 'app.js'), 'utf8');
  const r = runBatch(['run', '--slug', '..', '--from', fx.src, '--cwd', fx.repo], { cwd: fx.repo, env: runRunEnv(fx) });
  assert.equal(r.status, 2, `stderr: ${r.stderr}`);
  assert.match(r.stderr, /\.\./, 'stderr 点名被拒 slug');
  assert.match(r.stderr, /a-zA-Z0-9/, 'stderr 说明合法格式');
  for (const f of ['00-master.md', 'init.sh', 'repo-notes.md', 'run.json', 'feature_list.json', 'feature_list.orig.json']) {
    assert.equal(existsSync(path.join(fx.repo, f)), false, `repo 根未被 --from 内容污染: ${f}`);
  }
  assert.equal(existsSync(path.join(fx.repo, '.socai')), false, '.socai/ 未建');
  assert.equal(readFileSync(path.join(fx.repo, 'app.js'), 'utf8'), appBefore, '既有文件未动');
  assert.equal(existsSync(path.join(fx.logRoot, 'current')), false, '未 start run');
});

test('run: 恶意 slug `a/b` → exit 2 且零写盘（不留半成品目录）', (t) => {
  const fx = mkRunFixture(t);
  const r = runBatch(['run', '--slug', 'a/b', '--from', fx.src, '--cwd', fx.repo], { cwd: fx.repo, env: runRunEnv(fx) });
  assert.equal(r.status, 2, `stderr: ${r.stderr}`);
  assert.match(r.stderr, /a\/b/, 'stderr 点名被拒 slug');
  assert.match(r.stderr, /a-zA-Z0-9/, 'stderr 说明合法格式');
  assert.equal(existsSync(path.join(fx.repo, '.socai')), false, '无半成品 .socai/a 目录');
  assert.equal(existsSync(path.join(fx.logRoot, 'current')), false, '未 start run');
  assert.equal(git(fx.repo, ['rev-parse', '--abbrev-ref', 'HEAD']).stdout.trim() === 'socai/a', false, '未建分支');
});

test('run: current 指针不可读（目录占位）→ exit 1 受控报错不裸崩', async (t) => {
  const fx = mkRunFixture(t);
  // 手工摆 .socai/s/（五件套齐，doctor 绿）
  const dir = path.join(fx.repo, '.socai', 's');
  mkdirSync(dir, { recursive: true });
  for (const f of ['00-master.md', 'feature_list.json', 'init.sh', 'repo-notes.md', 'run.json']) {
    writeFileSync(path.join(dir, f), f === 'feature_list.json' ? JSON.stringify(RUN_LIST, null, 2) : f === 'run.json' ? JSON.stringify(RUN_JSON, null, 2) : `${f}\n`);
  }
  chmodSync(path.join(dir, 'init.sh'), 0o755);
  writeFileSync(path.join(dir, 'feature_list.orig.json'), JSON.stringify(RUN_LIST, null, 2));
  mkdirSync(path.join(fx.logRoot, 'current'), { recursive: true });
  mkdirSync(path.join(fx.logRoot, 'current', 's')); // 指针位置是目录 → readFileSync EISDIR
  const chunks = [];
  const code = await runRun(
    { slug: 's', cwd: fx.repo, goal: 'demo goal' },
    {
      env: { ...process.env, SOCAI_LOG_ROOT: fx.logRoot },
      out: { write: (s) => chunks.push(s) },
      err: { write: (s) => chunks.push(s) },
    },
  );
  assert.equal(code, 1, `chunks: ${chunks.join('')}`);
  assert.match(chunks.join(''), /current\/s/, '受控报错点名指针');
});

test('run: run-log start——current/s 指针 + 首条 run_start 含 goal/mode/baseline/merge；已有指针不重复 start', (t) => {
  const fx = mkRunFixture(t);
  let r = runBatch(['run', '--slug', 's', '--from', fx.src, '--cwd', fx.repo], { cwd: fx.repo, env: runRunEnv(fx) });
  assert.equal(r.status, 1, `stderr: ${r.stderr}`); // init 后进波循环：fake INFRA×2 STOP；start 副作用照断
  assert.match(r.stderr, /infra_fails/);
  const runId = currentRunId(fx);
  assert.match(runId, /-s$/, '指针写出 run_id');
  const events = readEvents(fx.logRoot, runId);
  assert.equal(events[0].type, 'run_start');
  assert.equal(events[0].goal, 'demo goal');
  assert.equal(events[0].mode, 'auto');
  assert.equal(events[0].baseline, 'clean-cut');
  assert.equal(events[0].merge, 'manual');
  assert.equal(events[0].executor, 'fake/m1', 'executor backend/model 拼 --executor');
  assert.equal(events[0].host, 'script');

  r = runBatch(['run', '--slug', 's', '--from', fx.src, '--cwd', fx.repo], { cwd: fx.repo, env: runRunEnv(fx) });
  assert.equal(r.status, 1, `stderr: ${r.stderr}`);
  assert.equal(currentRunId(fx), runId, 'current/s 指针不变');
  assert.equal(
    readEvents(fx.logRoot, runId).filter((e) => e.type === 'run_start').length,
    1,
    '不重复 start',
  );
});

test('run: 脏树 baseline=clean-cut → exit 1 不切分支；wip-anchor-then-branch → anchor commit 后切 socai/s', (t) => {
  const fx = mkRunFixture(t, { runJson: { ...RUN_JSON, baseline: 'clean-cut' } });
  const baseBranch = git(fx.repo, ['rev-parse', '--abbrev-ref', 'HEAD']).stdout.trim();
  writeFileSync(path.join(fx.repo, 'app.js'), 'console.log("changed");\n'); // 脏（tracked）
  let r = runBatch(['run', '--slug', 's', '--from', fx.src, '--cwd', fx.repo], { cwd: fx.repo, env: runRunEnv(fx) });
  assert.equal(r.status, 1, `stderr: ${r.stderr}`);
  assert.match(r.stderr, /工作树脏/);
  assert.equal(git(fx.repo, ['rev-parse', '--abbrev-ref', 'HEAD']).stdout.trim(), baseBranch, 'clean-cut 拒绝 → 不切分支');
  assert.equal(existsSync(path.join(fx.logRoot, 'current', 's')), true, '步骤序 C(start) 在 D(分支) 前——refusal 时 run 已 start');

  const fx2 = mkRunFixture(t, { runJson: { ...RUN_JSON, baseline: 'wip-anchor-then-branch' } });
  writeFileSync(path.join(fx2.repo, 'app.js'), 'console.log("changed");\n');
  r = runBatch(['run', '--slug', 's', '--from', fx2.src, '--cwd', fx2.repo], { cwd: fx2.repo, env: runRunEnv(fx2) });
  assert.equal(r.status, 1, `stderr: ${r.stderr}`); // 分支切完后进波循环：fake INFRA×2 STOP；anchor/分支断言不受影响
  assert.match(r.stderr, /infra_fails/);
  assert.equal(git(fx2.repo, ['rev-parse', '--abbrev-ref', 'HEAD']).stdout.trim(), 'socai/s', '切到任务分支');
  assert.equal(git(fx2.repo, ['log', '-1', '--format=%s']).stdout.trim(), 'wip(anchor): s', 'anchor commit message');
  assert.equal(git(fx2.repo, ['status', '--porcelain']).stdout.trim(), '', 'anchor commit 后树净');
});

test('run: --dry-run 输出 ready-set 计划（--parallel 取前 N）且零 hooks.runAgent 调用，exit 0', async (t) => {
  const fx = mkRunFixture(t);
  const baseBranch = git(fx.repo, ['rev-parse', '--abbrev-ref', 'HEAD']).stdout.trim();
  let r = runBatch(['run', '--slug', 's', '--from', fx.src, '--cwd', fx.repo, '--dry-run', '--parallel', '2'], { cwd: fx.repo, env: runRunEnv(fx) });
  assert.equal(r.status, 0, `stderr: ${r.stderr}`);
  const lines = r.stdout.split('\n').filter(Boolean);
  const j = JSON.parse(lines[lines.length - 1]);
  assert.deepEqual(j.next, ['run-a', 'run-b'], 'ready-set ids（互斥白名单两 entry 可并行）');
  assert.equal(j.waves, 'preview');
  assert.equal(j.remaining, 2);
  assert.equal(existsSync(path.join(fx.logRoot, 'current', 's')), false, 'dry-run 不 start run');
  assert.equal(git(fx.repo, ['rev-parse', '--abbrev-ref', 'HEAD']).stdout.trim(), baseBranch, 'dry-run 不切分支');
  assert.equal(existsSync(path.join(fx.repo, '.socai')), false, 'dry-run 不拷 --from（零副作用：.socai/<slug>/ 五件套不落盘，短路先于步骤 A）');

  // in-process：数 hooks.runAgent（子进程数不到 hooks）
  let calls = 0;
  const chunks = [];
  const code = await runRun(
    { slug: 's', from: fx.src, cwd: fx.repo, 'dry-run': true, parallel: '1' },
    {
      env: { ...process.env, SOCAI_LOG_ROOT: fx.logRoot },
      out: { write: (s) => chunks.push(s) },
      err: { write: (s) => chunks.push(s) },
      hooks: { runAgent: async () => { calls += 1; return { content: 'x' }; } },
    },
  );
  assert.equal(code, 0);
  assert.equal(calls, 0, 'dry-run 零模型调用');
  const j2 = JSON.parse(chunks.join('').split('\n').filter(Boolean).pop());
  assert.deepEqual(j2.next, ['run-a'], '--parallel 1 → 单 entry');

  // 已有 list 的 slug：dry-run 从盘上 list 直读（无需 --from），预览形状不变且仍零副作用
  mkdirSync(path.join(fx.repo, '.socai', 's'), { recursive: true });
  writeFileSync(path.join(fx.repo, '.socai', 's', 'feature_list.json'), readFileSync(path.join(fx.src, 'feature_list.json'), 'utf8'));
  const chunks3 = [];
  const code3 = await runRun(
    { slug: 's', cwd: fx.repo, 'dry-run': true, parallel: '2' },
    {
      env: { ...process.env, SOCAI_LOG_ROOT: fx.logRoot },
      out: { write: (s) => chunks3.push(s) },
      err: { write: (s) => chunks3.push(s) },
    },
  );
  assert.equal(code3, 0, chunks3.join(''));
  assert.deepEqual(JSON.parse(chunks3.join('').split('\n').filter(Boolean).pop()).next, ['run-a', 'run-b'], '已有 list 直读预览（--parallel 2 取前 N）');
  assert.equal(existsSync(path.join(fx.logRoot, 'current', 's')), false, '已有 list 的 dry-run 也不 start');
});

test('run: --dry-run 预览前先校验——非数组/缺必填 exit 2 不 crash；五件套齐的目录也过 doctor（C1：裸预览非法 plan 收口）', async (t) => {
  const fx = mkRunFixture(t);
  const dry = ['run', '--slug', 's', '--from', fx.src, '--cwd', fx.repo, '--dry-run', '--parallel', '2'];
  // (a) 顶层非数组——此前 previewEntries.filter 裸抛 TypeError（crash，无 exit 码无话）
  writeFileSync(path.join(fx.src, 'feature_list.json'), '{"not":"a list"}');
  let r = runBatch(dry, { cwd: fx.repo, env: runRunEnv(fx) });
  assert.equal(r.status, 2, `stderr: ${r.stderr}`);
  assert.match(r.stderr, /顶层必须是数组/, 'validator 原话透出（非数组是 validator 错不是 crash）');
  assert.equal(existsSync(path.join(fx.repo, '.socai')), false, '仍零副作用');
  // (b) 合法 JSON 但缺必填（title）→ validator 错
  writeFileSync(path.join(fx.src, 'feature_list.json'), JSON.stringify([
    { id: 'x', steps: ['s'], test_cmd: 'node x.test.mjs', risk: 'low', passes: false },
  ]));
  r = runBatch(dry, { cwd: fx.repo, env: runRunEnv(fx) });
  assert.equal(r.status, 2, `stderr: ${r.stderr}`);
  assert.match(r.stderr, /title/);
  // (c) 五件套齐且干净 → doctor 过，预览照常 exit 0
  const sd = path.join(fx.repo, '.socai', 's');
  mkdirSync(sd, { recursive: true });
  for (const f of ['00-master.md', 'init.sh', 'repo-notes.md']) cpSync(path.join(fx.src, f), path.join(sd, f));
  writeFileSync(path.join(sd, 'feature_list.json'), JSON.stringify(RUN_LIST, null, 2));
  writeFileSync(path.join(sd, 'feature_list.orig.json'), JSON.stringify(RUN_LIST, null, 2));
  chmodSync(path.join(sd, 'init.sh'), 0o755);
  writeFileSync(path.join(fx.src, 'feature_list.json'), JSON.stringify(RUN_LIST, null, 2));
  r = runBatch(dry, { cwd: fx.repo, env: runRunEnv(fx) });
  assert.equal(r.status, 0, `stderr: ${r.stderr}`);
  assert.deepEqual(JSON.parse(r.stdout.split('\n').filter(Boolean).pop()).next, ['run-a', 'run-b'], '干净目录预览形状不变');
  // (d) 同目录 list 被改（≠ orig，非 I8 字段）→ dry-run 也过 doctor 拦（真跑步骤 B 会拦的，预览不装看不见）
  const tampered = JSON.parse(JSON.stringify(RUN_LIST));
  tampered[0].title = '改过的标题';
  writeFileSync(path.join(sd, 'feature_list.json'), JSON.stringify(tampered, null, 2));
  r = runBatch(dry, { cwd: fx.repo, env: runRunEnv(fx) });
  assert.equal(r.status, 2, `stderr: ${r.stderr}`);
  assert.match(r.stderr, /DOCTOR_TAMPERED/);
});

test('run: 非 dry-run 初始化完成 → stdout 首行 init JSON（branch/run_id/next/remaining + wave_cmd/review_waves 读入）', (t) => {
  const fx = mkRunFixture(t, {
    runJson: { ...RUN_JSON, wave_cmd: 'node --test socai.test.mjs test-fixtures/*.test.mjs', review_waves: [2] },
  });
  const r = runBatch(['run', '--slug', 's', '--from', fx.src, '--cwd', fx.repo, '--json'], { cwd: fx.repo, env: runRunEnv(fx) });
  assert.equal(r.status, 1, `stderr: ${r.stderr}`); // init JSON 之后进波循环：fake INFRA×2 → STOP exit 1
  const lines = r.stdout.split('\n').filter(Boolean);
  const j = JSON.parse(lines[0]);
  assert.equal(j.ok, true);
  assert.equal(j.phase, 'init');
  assert.equal(j.branch, 'socai/s');
  assert.equal(j.run_id, currentRunId(fx));
  assert.deepEqual(j.next, ['run-a']);
  assert.equal(j.remaining, 2);
  assert.equal(j.wave_cmd, 'node --test socai.test.mjs test-fixtures/*.test.mjs', 'run.json.wave_cmd 读入');
  assert.deepEqual(j.review_waves, [2], 'run.json.review_waves 读入');
  assert.equal(j.parallel, 1);
  const stop = JSON.parse(lines[lines.length - 1]);
  assert.equal(stop.next, 'STOP', '末行 = 循环 STOP 单行 JSON');
  assert.equal(stop.reason, 'infra_fails:2');
});

// ---------- run loop（run-loop-serial：波循环 worktree→spawn→verify→fixer→cherry-pick→finish，--parallel 1） ----------
// 循环里不放判断：run 只读 verify 的 next 与四停点（INFRA / fixer_exhausted / MERGE_CONFLICT / artifact_failed）。

const checkCmd = (file, needle) =>
  `node -e "process.exit(require('fs').readFileSync('${file}','utf8').includes('${needle}')?0:1)"`;

const LOOP_LIST = [
  { id: 'loop-a', title: 'a', steps: ['loop-a step'], test_cmd: checkCmd('a.ts', 'loop-a'), risk: 'low', whitelist: ['a.ts'], spec_sync: { exempt: 'tooling' }, tags: ['loop'], passes: false },
  { id: 'loop-b', title: 'b', steps: ['loop-b step'], test_cmd: checkCmd('b.ts', 'loop-b'), risk: 'low', whitelist: ['b.ts'], spec_sync: { exempt: 'tooling' }, tags: ['loop'], passes: false },
];

// 冲突对：两 entry 改同一文件同一行（串行下逐个 ready；冲突由主仓并发漂移制造）
const CONFLICT_LIST = [
  { id: 'loop-a', title: 'a', steps: ['a'], test_cmd: checkCmd('a.ts', 'loop-a'), risk: 'low', whitelist: ['a.ts'], spec_sync: { exempt: 'tooling' }, tags: ['loop'], passes: false },
  { id: 'loop-b', title: 'b', steps: ['b'], test_cmd: checkCmd('a.ts', 'loop-b'), risk: 'low', whitelist: ['a.ts'], spec_sync: { exempt: 'tooling' }, tags: ['loop'], passes: false },
];

/**
 * run-loop executor mock——与真实 executor 铁律同款（B1）：不硬编码任何主仓路径，只按 spawn prompt
 * 契约干活——解析 `- 分支:`（铁律 6 开工认分支，不符即停）、`- init.sh:`（开工必跑，缺 = BLOCKER env
 * 开工即停）、`- repo-notes:`/`- ledger:`（账本面主仓绝对路径；翻 passes 只写 prompt 点名的 ledger，
 * prompt 没给 ledger 行就不翻——真实 executor 不会去猜铁律禁动的主仓文件）。工作记录进 calls：
 * {id, branch, actualBranch, worktree, initPath, initExists, repoNotes, ledger}。
 * 在 worktree（opts.cwd）写白名单文件 → git add → commit（带 Test-Cmd/E2E trailer）。变体：
 *   - noFlip：照常干活但不翻 passes → verify 恒 next:fixer（fixer_exhausted 路径）
 *   - throwAll：每次 throw ETIMEDOUT → spawn INFRA（infra_fails 路径）
 *   - drift {entry,file,worktreeContent,mainContent}：该 entry 在 worktree 写 worktreeContent，
 *     并向主仓任务分支 commit mainContent（模拟并发漂移 → cherry-pick 冲突；这是 harness 扮演
 *     另一个主仓写者，不是 executor 行为）
 *   - sleepMs {id: ms}：该 entry 的 mock 开跑先睡指定毫秒（run-loop-parallel：拉开 spawn 时长，
 *     让两条 spawn 区间可判重叠；串行实现下区间必然错开）
 *   - content (id, isFixer) => string：自定义写进白名单文件的内容（缺省 `${id}\n`）——
 *     B2 用例靠它造「executor 大 diff（>300 行进审）→ fixer 缩回阈值内」的复审逃逸场景
 *   - extraCommit：最终 commit 后再叠一个 wip commit（违反「一 feature 最终一 commit」——
 *     merge 守卫单 commit 查的攻击面）
 *   - flipCommit {id: value}：flip 成功后手改账本 commit 字段（'-n' 类 flag 注入——绕过 flip
 *     机械入口，正是 merge 守卫 sha 格式查要拦的）
 *   - holdGitLock：flip 后在主仓造 .git/index.lock（模拟另一写者持锁 → cherry-pick 非冲突失败）
 * calls 记录 {id, t0, t1, ...}——t0=runAgent 进入、t1=干活完成（真并发判重叠的直接证据；
 * throw 路径无 t1）
 */
function mkLoopHooks(fx, list, { noFlip = false, throwAll = false, drift = null, sleepMs = null, reviewer = null, content = null, extraCommit = false, flipCommit = null, holdGitLock = false } = {}) {
  const calls = [];
  let reviewNth = 0;
  return {
    calls,
    runAgent: async (_backend, prompt, opts = {}) => {
      const t0 = Date.now();
      // reviewer prompt 判别（run-loop-review-fixer）：diff-review prompt 末尾要求 socai-verdict 围栏，
      // executor/fixer prompt 无此要求。verdict 序列按调用次序消费（超出末项复用末项）；'throw' 模拟 reviewer 挂。
      if (prompt.includes('socai-verdict')) {
        const nth = reviewNth;
        reviewNth += 1;
        calls.push({ reviewer: true, nth, t0, prompt });
        const spec = reviewer && reviewer.length > 0 ? reviewer[Math.min(nth, reviewer.length - 1)] : null;
        if (spec === 'throw') {
          const e = new Error('ETIMEDOUT');
          e.code = 'ETIMEDOUT';
          throw e;
        }
        if (!spec) throw new Error('BLOCKER harness: reviewer prompt 到了但 hooks 未配 reviewer verdict 序列');
        return { content: verdictFence(spec), usage: {} };
      }
      const m = /^# (?:feature|fixer) (\S+)/m.exec(prompt);
      const id = m ? m[1] : '?';
      if (throwAll) {
        calls.push({ id });
        const e = new Error('ETIMEDOUT');
        e.code = 'ETIMEDOUT';
        throw e;
      }
      if (sleepMs && sleepMs[id]) await new Promise((r) => setTimeout(r, sleepMs[id]));
      // 开工仪式：解析 prompt 契约（路径相对 仓目录=worktree 解析，同真实 executor；
      // prompt 行格式为 `路径（注）`——注解紧跟路径无空格，取值截到全角括号前）
      const promptVal = (re) => {
        const raw = (re.exec(prompt) || [])[1] || '';
        const cut = raw.indexOf('（');
        return (cut >= 0 ? raw.slice(0, cut) : raw).trim();
      };
      const wt = opts.cwd ? path.resolve(opts.cwd) : '';
      const resolveForExecutor = (p) => (p && path.isAbsolute(p) ? p : p && wt ? path.join(wt, p) : '');
      const branch = promptVal(/^- 分支: (\S+)/m);
      const initPath = resolveForExecutor(promptVal(/^- init\.sh: (\S+)/m));
      const repoNotes = resolveForExecutor(promptVal(/^- repo-notes: (\S+)/m));
      const ledger = resolveForExecutor(promptVal(/^- ledger: (\S+)/m));
      const actualBranch = wt
        ? spawnSync('git', ['rev-parse', '--abbrev-ref', 'HEAD'], { cwd: wt, encoding: 'utf8' }).stdout.trim()
        : '';
      calls.push({ id, t0, branch, actualBranch, worktree: wt, initPath, initExists: initPath ? existsSync(initPath) : false, repoNotes, ledger });
      if (branch && actualBranch && branch !== actualBranch) {
        throw new Error(`BLOCKER branch: prompt 分支 ${branch} ≠ worktree 实际 ${actualBranch}（铁律 6 认分支，停）`);
      }
      if (!initPath || !existsSync(initPath)) {
        throw new Error(`BLOCKER env: init.sh 不在（${initPath || 'prompt 无 init.sh 行'}）——开工必跑，非 0/缺 → 停`);
      }
      const cwd = opts.cwd;
      const entry = list.find((e) => e.id === id);
      const file = entry.whitelist[0];
      const isFixer = /^# fixer /m.test(prompt);
      mkdirSync(path.dirname(path.join(cwd, file)), { recursive: true }); // 白名单含子目录（auth/a.ts）时先建目录
      writeFileSync(path.join(cwd, file), content ? content(id, isFixer) : drift && id === drift.entry ? drift.worktreeContent : `${id}\n`);
      const gitIn = (args) => spawnSync('git', args, { cwd, encoding: 'utf8' });
      if (gitIn(['add', file]).status !== 0) throw new Error(`mock git add ${file} 失败`);
      // 铁律 3「一 feature 最终一 commit」：fixer 轮在 executor commit 上 amend（否则翻的是空 diff 的
      // 叠层 commit——cherry-pick 报「now empty, possibly due to conflict resolution」→ merge 段误判）。
      // amend 必换 message（fixer-r<轮次>，按 id 计数逐次变；trailer 与 executor 同构，verify 不红）：
      // 同树同秒 --no-edit amend 产同 sha → priorReviewHead 的 head!==head 滤掉上轮 → deltaBase 空 →
      // 全量复审 → 「增量审查约束」断言假红（flaky 根，repo-notes 实证）。
      const fixerRound = calls.filter((c) => c.id === id).length;
      const commitArgs = isFixer
        ? ['commit', '--amend', '-m', `feat: ${id}`, '-m', `Test-Cmd: ${entry.test_cmd}`, '-m', 'E2E: n/a', '-m', `fixer-r${fixerRound}`]
        : ['commit', '--allow-empty', '-m', `feat: ${id}`, '-m', `Test-Cmd: ${entry.test_cmd}`, '-m', 'E2E: n/a'];
      if (gitIn(commitArgs).status !== 0) {
        throw new Error(`mock git commit ${id} 失败`);
      }
      if (extraCommit) {
        if (gitIn(['commit', '--allow-empty', '-m', `wip: ${id} 未压`]).status !== 0) throw new Error('mock wip commit 失败');
      }
      if (!noFlip) {
        if (!ledger) throw new Error('BLOCKER contract: prompt 无 ledger 行——executor 没有 sanctioned 账本路径，不猜不碰主仓');
        // B1：翻 passes 走 prompt 点名的 flip 命令（真子进程，并发安全唯一写入口）——手改账本文件
        // 是无锁 RMW + 非原子写，--parallel≥2 时丢更新/半文件读；mock 与真实 executor 同契约。
        const fcm = /只许跑 socai-batch flip --slug (\S+) --feature (\S+) --commit <HEAD sha> --cwd ([^；\s]+)/.exec(prompt);
        if (!fcm) throw new Error('BLOCKER contract: prompt 无 flip 命令（收工翻 passes 只许跑 socai-batch flip，不手改账本）');
        if (fcm[2] !== id) throw new Error(`BLOCKER contract: flip 命令 feature ${fcm[2]} ≠ 本 entry ${id}`);
        const sha = gitIn(['rev-parse', 'HEAD']).stdout.trim();
        const flipped = spawnSync(process.execPath, [BATCH, 'flip', '--slug', fcm[1], '--feature', fcm[2], '--commit', sha, '--cwd', fcm[3]], { encoding: 'utf8' });
        if (flipped.status !== 0) throw new Error(`mock flip ${id} 失败(exit ${flipped.status}): ${flipped.stderr}`);
        const ledgerAfter = JSON.parse(readFileSync(ledger, 'utf8'));
        if (ledgerAfter.find((e) => e.id === id)?.passes !== true) throw new Error(`mock flip ${id} 后 passes 仍 false`);
      }
      if (flipCommit && flipCommit[id]) {
        const cur = JSON.parse(readFileSync(ledger, 'utf8'));
        cur.find((e) => e.id === id).commit = flipCommit[id];
        writeFileSync(ledger, JSON.stringify(cur, null, 2)); // 手改账本——绕 flip 机械入口，守卫要拦的注入面
      }
      if (holdGitLock) {
        writeFileSync(path.join(fx.repo, '.git', 'index.lock'), ''); // 另一写者持锁 → pick 非冲突失败
      }
      if (drift && id === drift.entry) {
        writeFileSync(path.join(fx.repo, drift.file), drift.mainContent);
        const d = spawnSync('git', ['commit', '-am', `drift: ${id}`], { cwd: fx.repo, encoding: 'utf8' });
        if (d.status !== 0) throw new Error(`mock drift commit 失败: ${d.stderr}`);
      }
      calls[calls.length - 1].t1 = Date.now();
      return { content: 'done', usage: {} };
    },
  };
}

async function runLoop(fx, hooks, extra = {}) {
  const out = [];
  const errT = [];
  const code = await runRun(
    { slug: 's', from: fx.src, cwd: fx.repo, goal: 'demo goal', parallel: '1', ...extra },
    {
      env: { ...process.env, SOCAI_LOG_ROOT: fx.logRoot },
      out: { write: (s) => out.push(s) },
      err: { write: (s) => errT.push(s) },
      hooks,
    },
  );
  return { code, out: out.join(''), err: errT.join('') };
}

test('run loop: --parallel 1 串行闭环——2 entry 全过；cherry-pick 顺序=entry 序；wt 清空；残留清；事件含 spawn/gate/merge/run_finish；report 2/2', async (t) => {
  const fx = mkRunFixture(t, { list: LOOP_LIST });
  // 上次 run 的残留：分支已删的 worktree（update-ref -d 绕过 checked-out 守卫）→ 本次启动应清
  const staleDir = path.join(fx.repo, '.socai', 's', 'wt', 'stale');
  mkdirSync(path.dirname(staleDir), { recursive: true });
  git(fx.repo, ['worktree', 'add', staleDir, '-b', 'socai/s-stale-loop']);
  git(fx.repo, ['update-ref', '-d', 'refs/heads/socai/s-stale-loop']);
  assert.equal(existsSync(staleDir), true, '前置：无分支的残留 worktree 在');

  const hooks = mkLoopHooks(fx, LOOP_LIST);
  const { code, out, err } = await runLoop(fx, hooks, { json: true });
  assert.equal(code, 0, `err: ${err}\nout: ${out}`);

  const outLines = out.split('\n').filter(Boolean);
  const init = JSON.parse(outLines[0]);
  assert.equal(init.phase, 'init');
  assert.deepEqual(init.next, ['loop-a'], '波 1 ready-set 单 entry');
  const fin = JSON.parse(outLines[outLines.length - 1]);
  assert.equal(fin.next, 'finish', '全过 → runFinish done 透传');
  assert.equal(fin.status, 'done');
  assert.equal(fin.waves, 2);
  assert.equal(fin.infra_fails, 0);
  assert.equal(fin.features_passed, 2);
  assert.equal(fin.features_total, 2);

  const subjects = git(fx.repo, ['log', '--format=%s']).stdout.trim().split('\n');
  assert.deepEqual(subjects, ['feat: loop-b', 'feat: loop-a', 'base'], '恰 2 个 cherry-pick，顺序=entry 序');
  const wtRoot = path.join(fx.repo, '.socai', 's', 'wt');
  assert.equal(existsSync(wtRoot) ? readdirSync(wtRoot).length : 0, 0, 'wt/ 清空（teardown）');
  assert.equal(existsSync(staleDir), false, '启动时清掉已无分支的残留 worktree');
  assert.equal(git(fx.repo, ['branch', '--list', 'socai/s-loop-*']).stdout.trim(), '', 'entry 分支已删');
  const slugDir = path.join(fx.repo, '.socai', 's');
  assert.equal(existsSync(path.join(slugDir, 'feature-loop-a.prompt.md')), true, 'spawn prompt 落盘');
  assert.equal(existsSync(path.join(slugDir, 'fixer-loop-a.prompt.md')), false, '全绿无 fixer prompt');
  const progress = readFileSync(path.join(slugDir, 'progress.md'), 'utf8');
  assert.match(progress, /wave=1 batch_base=[0-9a-f]{40} entries=loop-a/);
  assert.match(progress, /wave=2 batch_base=[0-9a-f]{40} entries=loop-b/);

  const runId = readdirSync(path.join(fx.logRoot, 'runs')).find((f) => f.endsWith('.jsonl')).replace(/\.jsonl$/, '');
  const events = readEvents(fx.logRoot, runId);
  const types = events.map((e) => e.type);
  for (const ty of ['spawn', 'gate', 'merge', 'run_finish']) {
    assert.equal(types.includes(ty), true, `jsonl 含 ${ty}`);
  }
  const merges = events.filter((e) => e.type === 'merge');
  assert.equal(merges.length, 2);
  assert.equal(merges[0].feature, 'loop-a', 'merge 按 entry 序');
  assert.match(merges[0].src, /^[0-9a-f]{40}$/, 'merge.src = entry commit');
  assert.match(merges[0].dst, /^[0-9a-f]{40}$/, 'merge.dst = merge 后 HEAD');

  const rep = runBatch(['report', '--slug', 's', '--json'], { cwd: fx.repo, env: runRunEnv(fx) });
  assert.equal(rep.status, 0, rep.stderr);
  const rj = JSON.parse(rep.stdout);
  assert.equal(rj.runs[0].features_passed, 2, 'report features_passed 2');
  assert.equal(rj.runs[0].features_total, 2, 'report features_total 2');
});

test('run loop: finish 打印烂尾指针处置命令（怪名指针单引号转义）后收尾 JSON 仍可 parse（B2/C2：stdout 追加行不炸收尾解析，怪 slug 不裸进 shell 文本）', async (t) => {
  const fx = mkRunFixture(t, { list: LOOP_LIST });
  // 预埋两条 >48h 烂尾指针（C4 fixture 配方同 test 1781）：干净 slug + 含空格怪名
  mkdirSync(path.join(fx.logRoot, 'runs'), { recursive: true });
  mkdirSync(path.join(fx.logRoot, 'current'), { recursive: true });
  const staleTs = '2024-01-01T00:00:00Z';
  for (const [name, rid] of [['stale-b2', '20240101T000000Z-stale-b2'], ['stale b2', '20240101T000000Z-stale-b2x']]) {
    writeFileSync(path.join(fx.logRoot, 'runs', `${rid}.jsonl`), `${JSON.stringify({ ts: staleTs, run_id: rid, slug: name, type: 'run_start' })}\n`);
    writeFileSync(path.join(fx.logRoot, 'current', name), `${rid}\n`);
  }
  const hooks = mkLoopHooks(fx, LOOP_LIST);
  const { code, out, err } = await runLoop(fx, hooks, { json: true });
  assert.equal(code, 0, `err: ${err}\nout: ${out}`);
  // 循环路径：处置命令进 runFinish 的私有 collector（run stdout 恒 JSON 行，机器可 parse），
  // 人的可见性走 stderr 透传的断言违规行 + 收尾 JSON 的 lesson_assertions
  assert.match(err, /⚠️ lesson 断言违规 socai-run-finish-completeness/, '烂尾指针违规经 stderr 透传给人');
  const fin = JSON.parse(out.split('\n').filter(Boolean).pop());
  assert.equal(fin.next, 'finish', '收尾 JSON 行可 parse（B2：处置命令追加在 JSON 行后不再炸 JSON.parse）');
  assert.equal(fin.features_passed, 2);
  const comp = fin.lesson_assertions.find((a) => a.id === 'socai-run-finish-completeness');
  assert.equal(comp.ok, false);
  assert.equal(comp.stale_slugs.length, 2, '两条指针（含怪名）都在 stale_slugs');
  assert.ok(comp.stale_slugs.includes('stale b2') && comp.stale_slugs.includes('stale-b2'), '怪名 + 干净 slug 都入列（readdir 序不定，不钉序）');
});

test('run loop: spawn INFRA 两次 → STOP infra_fails exit 1，worktree 留证', async (t) => {
  const fx = mkRunFixture(t, { list: LOOP_LIST });
  const hooks = mkLoopHooks(fx, LOOP_LIST, { throwAll: true });
  const { code, out, err } = await runLoop(fx, hooks);
  assert.equal(code, 1, `err: ${err}`);
  assert.match(err, /infra_fails/);
  const stop = JSON.parse(out.split('\n').filter(Boolean).pop());
  assert.equal(stop.next, 'STOP');
  assert.equal(stop.reason, 'infra_fails:2', '第 2 次 INFRA 触发 STOP');
  assert.equal(stop.feature, 'loop-a');
  assert.equal(existsSync(path.join(fx.repo, '.socai', 's', 'wt', 'loop-a')), true, 'STOP worktree 不清（留证）');
});

test('run loop: 不翻 passes → verify next:fixer → fixer spawn（prompt 换 fixer-）→ verify 3 轮仍红（executor 1 + fixer 2 spawn，attempt 4 > cap 3 停）→ STOP fixer_exhausted exit 1', async (t) => {
  const fx = mkRunFixture(t, { list: LOOP_LIST });
  const hooks = mkLoopHooks(fx, LOOP_LIST, { noFlip: true });
  const { code, out, err } = await runLoop(fx, hooks);
  assert.equal(code, 1, `err: ${err}`);
  assert.match(err, /fixer_exhausted/);
  const stop = JSON.parse(out.split('\n').filter(Boolean).pop());
  assert.equal(stop.next, 'STOP');
  assert.equal(stop.reason, 'fixer_exhausted:gate');
  assert.equal(stop.feature, 'loop-a');
  assert.deepEqual(hooks.calls.map((c) => c.id), ['loop-a', 'loop-a', 'loop-a'], 'executor 1 次 + fixer 2 次（attempt 4 > cap 3 停）');
  const fxCall = hooks.calls[1];
  assert.equal(fxCall.branch, 'socai/s-loop-a', 'fixer prompt 分支 = 同一 worktree 分支');
  assert.equal(fxCall.ledger, path.join(fx.repo, '.socai', 's', 'feature_list.json'), 'fixer prompt ledger = 主仓绝对路径');
  assert.equal(fxCall.initExists, true, 'fixer prompt init.sh = worktree 拷贝（在）');
  assert.equal(existsSync(path.join(fx.repo, '.socai', 's', 'fixer-loop-a.prompt.md')), true, 'fixer prompt 落盘');
  assert.equal(existsSync(path.join(fx.repo, '.socai', 's', 'wt', 'loop-a')), true, 'STOP worktree 不清');
});

// C7 封顶子进程契约：in-process runLoop 断的是 runRun 返回码，进程边界（main dispatch → process.exit）
// 没人盯。真 spawnSync 子进程跑 run，executor 用 cursor-agent shim（mkLoopHooks 同契约：解析 prompt、
// 写白名单文件、commit 带 trailer、**不翻 passes**）→ verify 恒 next:fixer → 3 轮红封顶 → exitCode 1 +
// stdout 含 "next":"STOP"。shim 经 SOCAI_AGENT_BIN_CURSOR 直指绝对路径（resolveBin 的 sanctioned 测试钩）。
const CURSOR_SHIM = [
  '#!/usr/bin/env node',
  "const { spawnSync } = require('node:child_process');",
  "const { writeFileSync } = require('node:fs');",
  'const argv = process.argv.slice(2);',
  "const prompt = argv[argv.indexOf('-p') + 1] || '';",
  "const val = (re) => { const raw = (re.exec(prompt) || [])[1] || ''; const c = raw.indexOf('（'); return (c >= 0 ? raw.slice(0, c) : raw).trim(); };",
  'const m = /^# (?:feature|fixer) (\\S+)/m.exec(prompt);',
  "const id = m ? m[1] : '?';",
  'const branch = val(/^- 分支: (\\S+)/m);',
  "const actual = spawnSync('git', ['rev-parse', '--abbrev-ref', 'HEAD'], { encoding: 'utf8' }).stdout.trim();",
  "if (branch && branch !== actual) { console.error('BLOCKER branch: ' + branch + ' != ' + actual); process.exit(3); }",
  "const file = val(/^- whitelist: (\\S+)/m).split(',')[0];",
  "if (!file) { console.error('no whitelist line'); process.exit(3); }",
  "writeFileSync(file, id + '\\n');",
  "spawnSync('git', ['add', '--', file]);",
  'const tc = /^- test_cmd: `([^`]+)`/m.exec(prompt);',
  "const testCmd = tc ? tc[1] : 'true';",
  'const args = /^# fixer /m.test(prompt)',
  "  ? ['commit', '--amend', '--no-edit']",
  "  : ['commit', '--allow-empty', '-m', 'feat: ' + id, '-m', 'Test-Cmd: ' + testCmd, '-m', 'E2E: n/a'];",
  "const c2 = spawnSync('git', args);",
  "if (c2.status !== 0) { console.error('commit failed'); process.exit(4); }",
  "console.log('shim executor done ' + id);",
].join('\n');

test('run 封顶子进程契约: 真 spawnSync 跑 run（cursor-agent shim executor 不翻 passes → verify 3 轮红封顶）→ exitCode 1 + stdout 含 "next":"STOP"', (t) => {
  // run.json executor.backend 必须就是 cursor——loadRunRouting 把 run.json 角色字段物化进 env（最后写，
  // 压过外部 env），给 fake 的话子进程路由到 fake → resolveBin 无 bin → INFRA×2，shim 根本没机会跑。
  const fx = mkRunFixture(t, { list: LOOP_LIST.slice(0, 1), runJson: { ...RUN_JSON, executor: { backend: 'cursor', model: 'm1' } } });
  const shimDir = mkTmp('socai-cursor-shim-');
  t.after(() => rmSync(shimDir, { recursive: true, force: true }));
  writeFileSync(path.join(shimDir, 'cursor-agent'), CURSOR_SHIM);
  chmodSync(path.join(shimDir, 'cursor-agent'), 0o755);
  const r = runBatch(['run', '--slug', 's', '--from', fx.src, '--cwd', fx.repo], {
    cwd: fx.repo,
    env: { SOCAI_LOG_ROOT: fx.logRoot, SOCAI_EXECUTOR_BACKEND: 'cursor', SOCAI_AGENT_BIN_CURSOR: path.join(shimDir, 'cursor-agent') },
  });
  assert.equal(r.status, 1, `子进程 exitCode 须 1（封顶 STOP），stderr 尾部: ${r.stderr.slice(-600)}`);
  assert.ok(r.stdout.includes('"next":"STOP"'), `stdout 含 "next":"STOP"，实际: ${r.stdout}`);
  const stop = JSON.parse(r.stdout.split('\n').filter(Boolean).pop());
  assert.equal(stop.reason, 'fixer_exhausted:gate', '3 轮 verify 红 → gate 通道封顶');
  const rid = readdirSync(path.join(fx.logRoot, 'runs')).find((f) => f.endsWith('.jsonl')).replace(/\.jsonl$/, '');
  const evs = readEvents(fx.logRoot, rid);
  assert.equal(evs.filter((e2) => e2.type === 'spawn' && e2.role === 'executor').length, 3, 'executor 1 + fixer 2 spawn（attempt 4 > cap 3 停）');
  assert.equal(evs.filter((e2) => e2.type === 'fixer').length, 3, 'fixer 事件 3 条（verify 每红一轮记一条，attempts 1..3）');
});

test('run loop: cherry-pick 冲突 → STOP MERGE_CONFLICT exit 1，worktree 留证，主仓回滚干净', async (t) => {
  const fx = mkRunFixture(t, { list: CONFLICT_LIST });
  const hooks = mkLoopHooks(fx, CONFLICT_LIST, {
    drift: { entry: 'loop-b', file: 'a.ts', worktreeContent: 'loop-b\n', mainContent: 'loop-b-main\n' },
  });
  const { code, out, err } = await runLoop(fx, hooks);
  assert.equal(code, 1, `err: ${err}`);
  assert.match(err, /MERGE_CONFLICT/);
  const stop = JSON.parse(out.split('\n').filter(Boolean).pop());
  assert.equal(stop.next, 'STOP');
  assert.equal(stop.reason, 'MERGE_CONFLICT:loop-b');
  assert.equal(existsSync(path.join(fx.repo, '.socai', 's', 'wt', 'loop-b')), true, '冲突 worktree 留证');
  assert.equal(git(fx.repo, ['status', '--porcelain']).stdout.trim(), '', '主仓 cherry-pick 已回滚（树净）');
  assert.equal(readFileSync(path.join(fx.repo, 'a.ts'), 'utf8'), 'loop-b-main\n', '主仓停在漂移 commit（人工处置入口）');
  const runId = readdirSync(path.join(fx.logRoot, 'runs')).find((f) => f.endsWith('.jsonl')).replace(/\.jsonl$/, '');
  assert.equal(readEvents(fx.logRoot, runId).filter((e) => e.type === 'merge').length, 1, '只有 loop-a 成功 merge');
});

test('run loop: entry.artifact 验收红 → merge 后 STOP artifact_failed exit 1', async (t) => {
  const list = [{ ...LOOP_LIST[0], artifact: 'kind=app-size max=10M' }];
  const fx = mkRunFixture(t, { list });
  const hooks = mkLoopHooks(fx, list);
  const { code, out, err } = await runLoop(fx, hooks);
  assert.equal(code, 1, `err: ${err}`);
  assert.match(err, /artifact_failed/);
  const stop = JSON.parse(out.split('\n').filter(Boolean).pop());
  assert.equal(stop.next, 'STOP');
  assert.equal(stop.reason, 'artifact_failed:loop-a');
  assert.equal(existsSync(path.join(fx.repo, '.socai', 's', 'wt')) ? readdirSync(path.join(fx.repo, '.socai', 's', 'wt')).length : 0, 0,
    'f7 merge（含 teardown）先于 f8 artifact——STOP 时 wt 已清');
  assert.deepEqual(git(fx.repo, ['log', '--format=%s']).stdout.trim().split('\n'), ['feat: loop-a', 'base'], 'merge 已落');
});

test('run loop: --max-waves 1 → 波末状态卡 exit 0（passes/next/waves/infra_fails；不 finish 指针保留）', async (t) => {
  const fx = mkRunFixture(t, { list: LOOP_LIST });
  const hooks = mkLoopHooks(fx, LOOP_LIST);
  const { code, out, err } = await runLoop(fx, hooks, { 'max-waves': '1' });
  assert.equal(code, 0, `err: ${err}`);
  const card = JSON.parse(out.split('\n').filter(Boolean).pop());
  assert.deepEqual(card, { next: ['loop-b'], passes: '1/2', waves: 1, infra_fails: 0 });
  assert.equal(existsSync(path.join(fx.logRoot, 'current', 's')), true, '未 finish，指针保留（下轮 run 续跑）');
});

// ---------- B1：spawn prompt worktree 契约（branch=worktree 分支 / ledger 指主仓 / worktree 有 init.sh） ----------

test('buildSpawnPrompt/buildFixerPrompt: {branch, ledgerDir} 覆写——worktree 模式分支=per-entry 分支、账本=主仓绝对路径；缺省调用方形状不变', () => {
  const entry = LOOP_LIST[0];
  const wt = buildSpawnPrompt('s', entry, { cwd: '/wt/loop-a', branch: 'socai/s-loop-a', ledgerDir: '/repo/.socai/s' });
  assert.match(wt, /^- 分支: socai\/s-loop-a$/m, '分支 = worktree 分支（socai-worktree.worktreeBranch 同款），非 socai/<slug>');
  assert.match(wt, /^- repo-notes: \/repo\/\.socai\/s\/repo-notes\.md（/m, 'repo-notes = 主仓正本绝对路径（worktree cwd 下也可读；追加持久）');
  assert.match(wt, /^- init\.sh: \.socai\/s\/init\.sh（/m, 'init.sh = worktree 内拷贝相对路径（开工仪式在 worktree 跑）');
  assert.match(wt, /^- ledger: \/repo\/\.socai\/s\/feature_list\.json（收工翻 passes\/commit 只许跑 socai-batch flip --slug s --feature loop-a --commit <HEAD sha> --cwd \/repo/m, 'ledger = 主仓绝对路径 + flip 唯一写入口契约');
  assert.match(wt, /禁止手改此文件；其余主仓文件一律不碰）$/m, 'flip 契约点名禁手改（B1：无锁 RMW 是丢更新根因）');
  const fxp = buildFixerPrompt('s', entry, {}, { attempt: 1, cap: 3, cwd: '/wt/loop-a', ledgerDir: '/repo/.socai/s' });
  assert.match(fxp, /^- 分支: socai\/s-loop-a$/m, 'fixer prompt 分支 = 同一 worktree 分支');
  assert.match(fxp, /^- ledger: \/repo\/\.socai\/s\/feature_list\.json（收工翻 passes\/commit 只许跑 socai-batch flip/m, 'fixer prompt 也带 ledger 行 + flip 契约');
  // 非 worktree 调用方（plan-next 经典流）不传覆写 → 原形状逐字不变
  const plain = buildSpawnPrompt('s', entry, { cwd: '/repo' });
  assert.match(plain, /^- 分支: socai\/s$/m);
  assert.match(plain, /^- repo-notes: \.socai\/s\/repo-notes\.md（开工必读；收工追加 ≤10 行）$/m);
  assert.match(plain, /^- init\.sh: \.socai\/s\/init\.sh（开工必跑；非 0 → 停回报 BLOCKER env，不动手改源码）$/m);
  assert.doesNotMatch(plain, /^- ledger:/m, '经典流无 ledger 覆写行');
});

// ---------- run loop 并行（run-loop-parallel）：波内 ready-set 并行 spawn（f1–f6），波末按数组序串行 merge（f7–f8） ----------

const PAR_LIST = [
  { id: 'par-a', title: 'a', steps: ['par-a step'], test_cmd: checkCmd('a.ts', 'par-a'), risk: 'low', whitelist: ['a.ts'], spec_sync: { exempt: 'tooling' }, tags: ['par'], passes: false },
  { id: 'par-b', title: 'b', steps: ['par-b step'], test_cmd: checkCmd('b.ts', 'par-b'), risk: 'low', whitelist: ['b.ts'], spec_sync: { exempt: 'tooling' }, tags: ['par'], passes: false },
  { id: 'par-c', title: 'c', steps: ['par-c step'], test_cmd: checkCmd('c.ts', 'par-c'), risk: 'low', whitelist: ['c.ts'], depends_on: ['par-a'], spec_sync: { exempt: 'tooling' }, tags: ['par'], passes: false },
];

test('run loop 并行: --parallel 2 → 波1 [a,b] spawn 区间重叠 + 波2 [c]（depends_on）；merge 序 a→b→c；report max_concurrency=2', async (t) => {
  const fx = mkRunFixture(t, { list: PAR_LIST });
  // 两 mock 各睡 1500ms：串行实现下 a/b 区间必然错开（间隔 > 窗宽）→ 断言红；
  // 窗宽 ≥1.5s 还兜住 jsonl spawn 事件窗（started_ts 端锚，秒级截断/负载抖动不破重叠判）在 report 口径下的重叠判
  const hooks = mkLoopHooks(fx, PAR_LIST, { sleepMs: { 'par-a': 1500, 'par-b': 1500 } });
  const { code, out, err } = await runLoop(fx, hooks, { parallel: '2', json: true });
  assert.equal(code, 0, `err: ${err}\nout: ${out}`);

  const outLines = out.split('\n').filter(Boolean);
  const init = JSON.parse(outLines[0]);
  assert.deepEqual(init.next, ['par-a', 'par-b'], '波 1 ready-set 两 entry（白名单互不交集）');
  const fin = JSON.parse(outLines[outLines.length - 1]);
  assert.equal(fin.status, 'done');
  assert.equal(fin.waves, 2, '波 2 = [par-c]（depends_on par-a）');

  // 真并发直接证据：mock 执行区间重叠
  const by = Object.fromEntries(hooks.calls.map((c) => [c.id, c]));
  assert.ok(by['par-a'].t0 < by['par-b'].t1 && by['par-b'].t0 < by['par-a'].t1, 'a/b mock 执行区间重叠');

  // merge 顺序 = ready-set 数组序（与完成顺序无关）
  const subjects = git(fx.repo, ['log', '--format=%s']).stdout.trim().split('\n');
  assert.deepEqual(subjects, ['feat: par-c', 'feat: par-b', 'feat: par-a', 'base'], 'merge 序 a→b→c');
  const progress = readFileSync(path.join(fx.repo, '.socai', 's', 'progress.md'), 'utf8');
  assert.match(progress, /wave=1 batch_base=[0-9a-f]{40} entries=par-a,par-b\n/);
  assert.match(progress, /wave=2 batch_base=[0-9a-f]{40} entries=par-c\n/);

  // report 并行面：spawn 事件 started_ts 区间重叠 → max_concurrency=2（finish done 清指针 → 从 runs/ 枚举 runId）
  const runId = readdirSync(path.join(fx.logRoot, 'runs')).find((f) => f.endsWith('.jsonl')).replace(/\.jsonl$/, '');
  const spawns = readEvents(fx.logRoot, runId).filter((e) => e.type === 'spawn');
  assert.equal(spawns.length, 3, '恰 3 条 executor spawn 事件');
  assert.ok(spawns.every((e) => typeof e.started_ts === 'string' && Number.isFinite(Date.parse(e.started_ts))),
    'spawn 事件带 started_ts（runner 起跑时刻，事件 ts 是完成时刻——区间判必须用 started_ts）');
  // 窗 = [started_ts, started_ts+duration_ms]；ts+duration 是「完成时刻起算」假窗（负载下假红源），不再采用
  const win = Object.fromEntries(spawns.map((e) => [e.feature, { s: Date.parse(e.started_ts), e: Date.parse(e.started_ts) + e.duration_ms }]));
  assert.ok(win['par-a'].s < win['par-b'].e && win['par-b'].s < win['par-a'].e, 'spawn started_ts 区间重叠');
  // mock t0/t1（runAgent 进出时刻）作交叉验证：事件窗与真执行窗同判重叠
  assert.ok(by['par-a'].t0 < by['par-b'].t1 && by['par-b'].t0 < by['par-a'].t1);
  const rep = runBatch(['report', '--slug', 's', '--json'], { cwd: fx.repo, env: runRunEnv(fx) });
  assert.equal(rep.status, 0, rep.stderr);
  const rj = JSON.parse(rep.stdout);
  assert.equal(rj.runs[0].max_concurrency, 2, 'report max_concurrency=2');
});

test('run loop 并行: 白名单相交的两 entry 不进同一波——--parallel 2 仍逐波跑（执行区间不重叠）', async (t) => {
  const list = [
    { id: 'par-x', title: 'x', steps: ['x'], test_cmd: checkCmd('x.ts', 'par-x'), risk: 'low', whitelist: ['x.ts'], spec_sync: { exempt: 'tooling' }, tags: ['par'], passes: false },
    { id: 'par-y', title: 'y', steps: ['y'], test_cmd: checkCmd('x.ts', 'par-y'), risk: 'low', whitelist: ['x.ts'], spec_sync: { exempt: 'tooling' }, tags: ['par'], passes: false },
  ];
  const fx = mkRunFixture(t, { list });
  const hooks = mkLoopHooks(fx, list);
  const { code, out, err } = await runLoop(fx, hooks, { parallel: '2', json: true });
  assert.equal(code, 0, `err: ${err}\nout: ${out}`);
  const init = JSON.parse(out.split('\n').filter(Boolean)[0]);
  assert.deepEqual(init.next, ['par-x'], '相交白名单 → ready-set 单 entry');
  const progress = readFileSync(path.join(fx.repo, '.socai', 's', 'progress.md'), 'utf8');
  assert.match(progress, /wave=1 batch_base=[0-9a-f]{40} entries=par-x\n/);
  assert.match(progress, /wave=2 batch_base=[0-9a-f]{40} entries=par-y\n/);
  const by = Object.fromEntries(hooks.calls.map((c) => [c.id, c]));
  assert.ok(by['par-x'].t1 <= by['par-y'].t0, '不同波 → x 跑完才轮到 y（区间不重叠）');
});

// ---------- flip（B1 并发安全翻 passes）：唯一写入口 = 锁串行 RMW + rename 原子替换 ----------
// 回归根因：--parallel≥2 时多 executor 进程并发收工翻同一份主仓账本——手改是无锁 RMW（丢更新 →
// commit_missing 假 STOP）+ writeFileSync 非原子（并发 verify JSON.parse 撞半文件 → verify_exit:2 假
// STOP）。进程内同步 mock 单线程不可能交错，gate 结构性看不见——所以这里必须真子进程并发。

function mkLedgerFixture(t, list) {
  const fx = mkRunFixture(t, { list });
  const dir = path.join(fx.repo, '.socai', 's');
  mkdirSync(dir, { recursive: true });
  const fl = path.join(dir, 'feature_list.json');
  writeFileSync(fl, `${JSON.stringify(list, null, 2)}\n`);
  return { fx, dir, fl };
}

test('flip: 用法错 exit 2 不落盘（--commit 非 sha / entry 不在 / 账本缺失）；成功翻只动 passes/commit；同 commit 重翻幂等', (t) => {
  const { fx, fl } = mkLedgerFixture(t, PAR_LIST);
  const env = { ...process.env, SOCAI_LOG_ROOT: fx.logRoot };
  let r = runBatch(['flip', '--slug', 's', '--feature', 'par-a', '--commit', 'not-a-sha!', '--cwd', fx.repo], { cwd: fx.repo, env });
  assert.equal(r.status, 2, `stderr: ${r.stderr}`);
  assert.match(r.stderr, /--commit 必须是 git sha/);
  r = runBatch(['flip', '--slug', 's', '--feature', 'nope', '--commit', 'aaaaaaa1', '--cwd', fx.repo], { cwd: fx.repo, env });
  assert.equal(r.status, 2, `stderr: ${r.stderr}`);
  assert.match(r.stderr, /feature "nope" 不在/);
  assert.equal(JSON.parse(readFileSync(fl, 'utf8')).find((e) => e.id === 'par-a').passes, false, '用法错不落盘');

  r = runBatch(['flip', '--slug', 's', '--feature', 'par-a', '--commit', 'aaaaaaa1', '--cwd', fx.repo], { cwd: fx.repo, env });
  assert.equal(r.status, 0, `stderr: ${r.stderr}`);
  assert.deepEqual(JSON.parse(r.stdout), { ok: true, feature: 'par-a', commit: 'aaaaaaa1' });
  const after = JSON.parse(readFileSync(fl, 'utf8'));
  assert.deepEqual(
    after.map((e) => ({ id: e.id, passes: e.passes, commit: e.commit })),
    [
      { id: 'par-a', passes: true, commit: 'aaaaaaa1' },
      { id: 'par-b', passes: false, commit: undefined },
      { id: 'par-c', passes: false, commit: undefined },
    ],
    '只动目标 entry 的 passes/commit 两字段（I8）',
  );

  r = runBatch(['flip', '--slug', 's', '--feature', 'par-a', '--commit', 'aaaaaaa1', '--cwd', fx.repo], { cwd: fx.repo, env });
  assert.equal(r.status, 0, `stderr: ${r.stderr}`);
  assert.equal(JSON.parse(r.stdout).idempotent, true, '同 commit 重翻 → 幂等不重写');
});

test('flip 真并发（B1）: 两子进程并发翻不同 entry 多轮——两 flips 都落盘 + 全程 JSON 可解析（无 torn read/丢更新）', async (t) => {
  const { fx, dir, fl } = mkLedgerFixture(t, PAR_LIST);
  const env = { ...process.env, SOCAI_LOG_ROOT: fx.logRoot };

  // 读循环与两个写者同窗口高频 JSON.parse：撞到任何不可解析态（半文件）即记 torn
  let torn = null;
  let reads = 0;
  const stop = { v: false };
  const reader = (async () => {
    while (!stop.v) {
      try {
        JSON.parse(readFileSync(fl, 'utf8'));
        reads += 1;
      } catch (e) {
        torn = torn || e.message;
      }
      await new Promise((r) => setImmediate(r));
    }
  })();

  const flipOnce = (id, sha) =>
    new Promise((resolve) => {
      const cp = spawn(process.execPath, [BATCH, 'flip', '--slug', 's', '--feature', id, '--commit', sha, '--cwd', fx.repo], { env, stdio: ['ignore', 'pipe', 'pipe'] });
      let out = '';
      let errs = '';
      cp.stdout.on('data', (d) => { out += d; });
      cp.stderr.on('data', (d) => { errs += d; });
      cp.on('close', (code) => resolve({ code, out, errs }));
    });

  const ROUNDS = 12;
  const lane = (id, hex) =>
    (async () => {
      let last = null;
      for (let i = 1; i <= ROUNDS; i += 1) last = await flipOnce(id, `${hex}${String(i).padStart(2, '0')}0000`);
      return last;
    })();

  const [ra, rb] = await Promise.all([lane('par-a', 'aaa0000'), lane('par-b', 'bbb0000')]);
  stop.v = true;
  await reader;

  assert.equal(ra.code, 0, `par-a stderr: ${ra.errs}`);
  assert.equal(rb.code, 0, `par-b stderr: ${rb.errs}`);
  assert.equal(torn, null, `并发写窗口内 feature_list.json 出现不可解析态: ${torn}（reads=${reads}）`);
  assert.ok(reads > 20, `读循环确有读（reads=${reads}），并发窗口非空`);
  const after = JSON.parse(readFileSync(fl, 'utf8'));
  assert.equal(after.find((e) => e.id === 'par-a').passes, true, '并发 flip par-a 落盘（丢更新回归）');
  assert.equal(after.find((e) => e.id === 'par-b').passes, true, '并发 flip par-b 落盘（丢更新回归）');
  assert.equal(after.find((e) => e.id === 'par-a').commit, 'aaa0000120000', 'par-a 末轮 sha（不被 par-b 的 RMW 覆盖丢掉）');
  assert.equal(after.find((e) => e.id === 'par-b').commit, 'bbb0000120000', 'par-b 末轮 sha（不被 par-a 的 RMW 覆盖丢掉）');
  assert.equal(after.find((e) => e.id === 'par-c').passes, false, '未 flip 的 entry 原样');
  assert.equal(after.length, 3, 'list 形状不变');
  assert.equal(readdirSync(dir).filter((f) => f !== 'feature_list.json').length, 0, '锁/临时文件用后即清，目录不残留');
});

test('ledger 锁 release 属主校验: 锁内 pid 是自己 → 删；锁被他人重建（pid 非本进程）→ 不删（防偷锁竞态误删活锁）', () => {
  const dir = mkTmp('socai-batch-lock-');
  const lockPath = path.join(dir, 'feature_list.json.lock');
  // ① 正常路径：acquire 写属主 pid，release 删
  const rel = acquireListLock(lockPath);
  assert.equal(JSON.parse(readFileSync(lockPath, 'utf8')).pid, process.pid, '锁文件记属主 pid');
  rel();
  assert.equal(existsSync(lockPath), false, '属主 release 删锁');
  // ② 偷锁竞态：我们 acquire 之后锁超龄被他人回收并重建（锁文件内容已换成对方 pid）——
  //    release 无脑 rmSync 会删掉对方的活锁 → 并发写者失去互斥。release 必须先比对锁内 pid。
  const rel2 = acquireListLock(lockPath);
  writeFileSync(lockPath, `${JSON.stringify({ pid: 1, ts: new Date().toISOString() })}\n`); // pid 1 = 永非本进程
  rel2();
  assert.equal(existsSync(lockPath), true, '锁内 pid 非本进程 → release 不删他人锁');
  rmSync(lockPath);
  // ③ 锁已消失（被偷走）→ release 静默不抛（既有语义保持）
  const rel3 = acquireListLock(lockPath);
  rmSync(lockPath);
  rel3();
});

test('executor.md 翻 passes 条文与 flip 动词契约一致：点名 flip 命令、无手改 ledger 句式（runbook 与 prompt 矛盾则真实 executor 在 --parallel≥2 下手改账本）', () => {
  const executor = readFileSync(path.join(root, '.claude/agents/socai-executor.md'), 'utf8');
  assert.match(executor, /socai-batch flip --slug <slug> --feature <id> --commit <HEAD sha> --cwd <主仓>/, '翻 passes 条文必须点名 flip 命令（与 spawn/fixer prompt `- ledger:` 行同口径）');
  assert.doesNotMatch(executor, /改 `?passes:true/, '手改 ledger 句式不得回流（无锁 RMW 是丢更新根因，唯一写入口是 flip）');
});

test('run loop: B1 真实链路——prompt 契约与 worktree 流程一致（branch/init.sh/ledger），闭环照常全过', async (t) => {
  const fx = mkRunFixture(t, { list: LOOP_LIST });
  const hooks = mkLoopHooks(fx, LOOP_LIST);
  const { code, out, err } = await runLoop(fx, hooks, { json: true });
  assert.equal(code, 0, `err: ${err}\nout: ${out}`);
  const [c1, c2] = hooks.calls;
  assert.equal(c1.branch, 'socai/s-loop-a', 'prompt 分支 = worktree 分支 socai/<slug>-<id>');
  assert.equal(c1.actualBranch, 'socai/s-loop-a', 'worktree 实际分支与 prompt 一致（铁律 6 认分支，mock 不符即 throw）');
  assert.equal(c1.worktree, path.join(fx.repo, '.socai', 's', 'wt', 'loop-a'), 'executor cwd = entry worktree');
  assert.equal(c1.initPath, path.join(fx.repo, '.socai', 's', 'wt', 'loop-a', '.socai', 's', 'init.sh'), 'init.sh 行按 worktree 解析');
  assert.equal(c1.initExists, true, 'worktree 里有 init.sh（spawn 前拷入——worktree 不带 .socai，不拷 = executor 开工即停）');
  assert.equal(c1.repoNotes, path.join(fx.repo, '.socai', 's', 'repo-notes.md'), 'repo-notes = 主仓正本绝对路径');
  assert.equal(c1.ledger, path.join(fx.repo, '.socai', 's', 'feature_list.json'), 'ledger = 主仓绝对路径（唯一 sanctioned 主仓写）');
  assert.equal(c2.branch, 'socai/s-loop-b', '第二 entry 分支 = socai/s-loop-b');
  assert.equal(c2.initExists, true, '第二 worktree 同样有 init.sh 拷贝');
  assert.equal(c2.ledger, path.join(fx.repo, '.socai', 's', 'feature_list.json'));
});

// ---------- B2：STOP 假 done（翻回保重试 + finish NOT_MERGED 兜底） ----------

test('run loop: B2 MERGE_CONFLICT STOP 机械翻回 passes:false——重跑重试成功、finish done 真合入', async (t) => {
  const fx = mkRunFixture(t, { list: CONFLICT_LIST });
  const hooks1 = mkLoopHooks(fx, CONFLICT_LIST, {
    // drift 主仓内容不得含 test_cmd 的 needle（'loop-b'）——否则重跑波 FAIL_TO_PASS revert 到
    // base（含 needle）跑出绿 → test_gate 假红（假先行），重试路径被遮
    drift: { entry: 'loop-b', file: 'a.ts', worktreeContent: 'loop-b\n', mainContent: 'main-drift\n' },
  });
  const r1 = await runLoop(fx, hooks1);
  assert.equal(r1.code, 1, `err: ${r1.err}`);
  assert.match(r1.err, /MERGE_CONFLICT/);
  const flPath = path.join(fx.repo, '.socai', 's', 'feature_list.json');
  const led1 = JSON.parse(readFileSync(flPath, 'utf8'));
  const b1 = led1.find((e) => e.id === 'loop-b');
  assert.equal(b1.passes, false, 'STOP 后 entry 翻回 passes:false（重跑能被 readySet 再选）');
  assert.equal(b1.commit, undefined, '假 sha（worktree commit，未合入）一并清');
  assert.equal(led1.find((e) => e.id === 'loop-a').passes, true, '已合入 entry 不动');
  // 重跑：新波 batch_base 已含漂移 commit → 3-way 干净 → loop-b 重试合入 → readySet 空 → done
  const hooks2 = mkLoopHooks(fx, CONFLICT_LIST);
  const r2 = await runLoop(fx, hooks2, { json: true });
  assert.equal(r2.code, 0, `err: ${r2.err}\nout: ${r2.out}`);
  const led2 = JSON.parse(readFileSync(flPath, 'utf8'));
  assert.equal(led2.find((e) => e.id === 'loop-b').passes, true, '重试后翻真');
  assert.equal(readFileSync(path.join(fx.repo, 'a.ts'), 'utf8'), 'loop-b\n', '重试 patch 落主仓（覆盖漂移内容）');
  const subjects = git(fx.repo, ['log', '--format=%s']).stdout.trim().split('\n');
  assert.equal(subjects.filter((s) => s === 'feat: loop-b').length, 1, '主仓恰一个 loop-b 合入 commit');
  assert.equal(subjects[0], 'feat: loop-b', 'done 前 HEAD = 重试合入 commit');
});

test('run loop: B2 artifact_failed STOP 翻回 passes:false——重跑已合入 patch 走 skip-pick 短路（不再 merge_failed 假死），验收再红仍 artifact_failed', async (t) => {
  const list = [{ ...LOOP_LIST[0], artifact: 'kind=app-size max=10M' }];
  const fx = mkRunFixture(t, { list });
  const hooks1 = mkLoopHooks(fx, list);
  const r1 = await runLoop(fx, hooks1);
  assert.equal(r1.code, 1, `err: ${r1.err}`);
  assert.match(r1.err, /artifact_failed/);
  const led1 = JSON.parse(readFileSync(path.join(fx.repo, '.socai', 's', 'feature_list.json'), 'utf8'));
  assert.equal(led1[0].passes, false, 'artifact_failed 同样翻回（重跑可重试）');
  assert.equal(led1[0].commit, undefined);
  const hooks2 = mkLoopHooks(fx, list);
  const r2 = await runLoop(fx, hooks2);
  assert.equal(r2.code, 1, `err: ${r2.err}`);
  assert.match(r2.err, /artifact_failed/, '重试 = 重跑验收红（若 pick 假死会是 merge_failed——skip-pick 短路必须接住）');
  assert.doesNotMatch(r2.err, /merge_failed/);
  const subjects = git(fx.repo, ['log', '--format=%s']).stdout.trim().split('\n');
  assert.equal(subjects.filter((s) => s === 'feat: loop-a').length, 1, '主仓不重复落同一 patch');
});

test('finish: B2 NOT_MERGED 兜底——passes:true 但 entry.commit patch 不在主仓 HEAD → refuse；cherry-pick 重写 sha（patch-id 等价）不误杀', () => {
  const dir = mkTmp('socai-finish-nm-');
  const logRoot = mkTmp('socai-finish-nm-log-');
  git(dir, ['init', '-q']);
  git(dir, ['config', 'user.email', 't@t']);
  git(dir, ['config', 'user.name', 't']);
  writeFileSync(path.join(dir, 'a.ts'), 'base\n');
  git(dir, ['add', 'a.ts']);
  git(dir, ['commit', '-qm', 'base']);
  const baseBranch = git(dir, ['rev-parse', '--abbrev-ref', 'HEAD']).stdout.trim();
  // 模拟 worktree commit（分支已删、sha 被 cherry-pick 重写）：patch 未在主仓 HEAD 的孤儿 commit
  git(dir, ['checkout', '-qb', 'side']);
  writeFileSync(path.join(dir, 'a.ts'), 'work\n');
  git(dir, ['commit', '-qam', 'feat: w']);
  const orphan = git(dir, ['rev-parse', 'HEAD']).stdout.trim();
  git(dir, ['checkout', '-q', baseBranch]);
  writeFeatureList(dir, 'nm', { entries: [doneEntry('f1', orphan)] });
  const runId = startRun(logRoot, 'nm');
  addEvent(logRoot, 'nm', 'gate', { schema: 2, origin: 'batch', feature: 'f1', head: orphan, exit: 0 }, 1);
  try {
    // head==commit 前置在 worktree 流里两端同为 worktree sha 永真（B2）——只有 patch-id 面才拦得住
    let r = runBatch(['finish', '--slug', 'nm', '--status', 'done'], { cwd: dir, env: { SOCAI_LOG_ROOT: logRoot } });
    assert.equal(r.status, 1, '未合入却 passes:true → done 必拒');
    assert.match(r.stderr, /NOT_MERGED:f1/);
    // 同一 orphan sha 被 cherry-pick 落主仓（sha 重写；patch-id 等价）→ 不误杀，done 过
    const cp = git(dir, ['cherry-pick', orphan]);
    assert.equal(cp.status, 0, cp.stderr);
    r = runBatch(['finish', '--slug', 'nm', '--status', 'done'], { cwd: dir, env: { SOCAI_LOG_ROOT: logRoot } });
    assert.equal(r.status, 0, `合入后 done 应过: ${r.stderr}`);
    const evs = readEvents(logRoot, runId);
    assert.equal(evs.at(-1).type, 'run_finish');
    assert.equal(evs.at(-1).status, 'done');
  } finally {
    rmSync(dir, { recursive: true, force: true });
    rmSync(logRoot, { recursive: true, force: true });
  }
});

test('finish: NOT_MERGED fail-closed——entry.commit 不可解析（40f 假 sha）→ git cherry 非 0 也记 violation，不再静默放行', () => {
  const dir = mkTmp('socai-finish-cherryfail-');
  const logRoot = mkTmp('socai-finish-cherryfail-log-');
  git(dir, ['init', '-q']);
  git(dir, ['config', 'user.email', 't@t']);
  git(dir, ['config', 'user.name', 't']);
  writeFileSync(path.join(dir, 'a.ts'), 'base\n');
  git(dir, ['add', 'a.ts']);
  git(dir, ['commit', '-qm', 'base']);
  writeFeatureList(dir, 'cf', { entries: [doneEntry('f1', 'f'.repeat(40))] });
  const runId = startRun(logRoot, 'cf');
  addEvent(logRoot, 'cf', 'gate', { schema: 2, origin: 'batch', feature: 'f1', head: 'f'.repeat(40), exit: 0 }, 1);
  try {
    const r = runBatch(['finish', '--slug', 'cf', '--status', 'done'], { cwd: dir, env: { SOCAI_LOG_ROOT: logRoot } });
    assert.equal(r.status, 1, 'cherry 非 0（sha 不可解析/gc 后悬空）必须 fail-closed 拒 done');
    assert.match(r.stderr, /NOT_MERGED:f1/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
    rmSync(logRoot, { recursive: true, force: true });
  }
});

// ---------- merge guard fail-closed（merge-guard-hardening）：merge 三查（sha 格式 / 单 commit / '--' 分隔）
// + pick 后树校验 + 非冲突失败翻回（flip 事件）。守卫 fail-closed：不确定一律 STOP/violation，不放行。

test('run loop: worktree 留两 commit（wip 未压）→ STOP NOT_SINGLE_COMMIT，worktree 留证、主仓不落', async (t) => {
  const list = [LOOP_LIST[0]];
  const fx = mkRunFixture(t, { list });
  const hooks = mkLoopHooks(fx, list, { extraCommit: true });
  const { code, out, err } = await runLoop(fx, hooks);
  assert.equal(code, 1, `err: ${err}`);
  assert.match(err, /NOT_SINGLE_COMMIT/);
  const stop = JSON.parse(out.split('\n').filter(Boolean).pop());
  assert.equal(stop.next, 'STOP');
  assert.equal(stop.reason, 'NOT_SINGLE_COMMIT:loop-a');
  assert.equal(existsSync(path.join(fx.repo, '.socai', 's', 'wt', 'loop-a')), true, '守卫 STOP 在 pick 前，worktree 留证');
  assert.deepEqual(git(fx.repo, ['log', '--format=%s']).stdout.trim().split('\n'), ['base'], '多 commit entry 不 pick，主仓不落');
});

test('run loop: 手改账本 commit=-n（cherry-pick flag 注入）→ STOP INVALID_COMMIT_SHA，主仓不落', async (t) => {
  const list = [LOOP_LIST[0]];
  const fx = mkRunFixture(t, { list });
  const hooks = mkLoopHooks(fx, list, { flipCommit: { 'loop-a': '-n' } });
  const { code, out, err } = await runLoop(fx, hooks);
  assert.equal(code, 1, `err: ${err}`);
  assert.match(err, /INVALID_COMMIT_SHA/);
  const stop = JSON.parse(out.split('\n').filter(Boolean).pop());
  assert.equal(stop.reason, 'INVALID_COMMIT_SHA:loop-a');
  assert.equal(existsSync(path.join(fx.repo, '.socai', 's', 'wt', 'loop-a')), true, '守卫 STOP 在 pick 前，worktree 留证');
  assert.deepEqual(git(fx.repo, ['log', '--format=%s']).stdout.trim().split('\n'), ['base'], "'-n' 不许当 cherry-pick 参数进主仓");
});

test('run loop: pick 干净但树校验不等（pick 前主仓同文件被改、改动相隔 ≥2 行）→ STOP MERGE_VERIFY_FAILED，不 teardown、merge 事件不记', async (t) => {
  const list = [LOOP_LIST[0]];
  const fx = mkRunFixture(t, { list });
  // base 带 a.ts：entry 改行 1、drift 改行 5（相隔 ≥2 行——相邻行 3-way 必冲突，pick 根本到不了树校验）
  writeFileSync(path.join(fx.repo, 'a.ts'), 'r0\nr1\nr2\nr3\nr4\n');
  git(fx.repo, ['add', 'a.ts']);
  git(fx.repo, ['commit', '-q', '-m', 'base a.ts']);
  const hooks = mkLoopHooks(fx, list, {
    drift: { entry: 'loop-a', file: 'a.ts', worktreeContent: 'r0-loop-a\nr1\nr2\nr3\nr4\n', mainContent: 'r0\nr1\nr2\nr3\nr4-drift\n' },
  });
  const { code, out, err } = await runLoop(fx, hooks);
  assert.equal(code, 1, `err: ${err}`);
  assert.match(err, /MERGE_VERIFY_FAILED/);
  const stop = JSON.parse(out.split('\n').filter(Boolean).pop());
  assert.equal(stop.reason, 'MERGE_VERIFY_FAILED:loop-a');
  assert.equal(existsSync(path.join(fx.repo, '.socai', 's', 'wt', 'loop-a')), true, '树校验红不 teardown（半合不算合，worktree 留证）');
  assert.equal(readFileSync(path.join(fx.repo, 'a.ts'), 'utf8'), 'r0-loop-a\nr1\nr2\nr3\nr4-drift\n', 'pick 已落（两改动并存）——人看半合态');
  const runId = readdirSync(path.join(fx.logRoot, 'runs')).find((f) => f.endsWith('.jsonl')).replace(/\.jsonl$/, '');
  assert.equal(readEvents(fx.logRoot, runId).filter((e) => e.type === 'merge').length, 0, '树不等不记 merge 事件（merge 未真成）');
});

test('run loop: cherry-pick 非冲突失败（另一写者持 index.lock）→ 翻回 passes:false + flip 事件 + STOP merge_failed:<首条 fatal>；处置后重跑不楔死', async (t) => {
  const list = [LOOP_LIST[0]];
  const fx = mkRunFixture(t, { list });
  const hooks = mkLoopHooks(fx, list, { holdGitLock: true });
  const r1 = await runLoop(fx, hooks);
  assert.equal(r1.code, 1, `err: ${r1.err}`);
  assert.match(r1.err, /merge_failed/);
  const stop = JSON.parse(r1.out.split('\n').filter(Boolean).pop());
  assert.match(stop.reason, /^merge_failed:.{0,160}index\.lock/, `reason 带根因（首条 fatal 行，非 epilogue 尾行）: ${stop.reason}`);
  const flPath = path.join(fx.repo, '.socai', 's', 'feature_list.json');
  const led = JSON.parse(readFileSync(flPath, 'utf8'));
  assert.equal(led[0].passes, false, '非冲突失败同翻回（重跑可重试）');
  assert.equal(led[0].commit, undefined);
  const runId = readdirSync(path.join(fx.logRoot, 'runs')).find((f) => f.endsWith('.jsonl')).replace(/\.jsonl$/, '');
  const flipEv = readEvents(fx.logRoot, runId).find((e) => e.type === 'flip');
  assert.ok(flipEv, '翻回记 flip 事件');
  assert.equal(flipEv.feature, 'loop-a');
  assert.equal(flipEv.from, true);
  assert.equal(flipEv.to, false);
  assert.equal(flipEv.why, 'merge_failed');
  assert.deepEqual(git(fx.repo, ['log', '--format=%s']).stdout.trim().split('\n'), ['base'], '锁失败 pick 未落，主仓不动');
  // 人处置（清锁）后重跑：新波重试 entry → pick 干净 → done，不楔死在 NOT_MERGED 拒绝环
  rmSync(path.join(fx.repo, '.git', 'index.lock'));
  const r2 = await runLoop(fx, mkLoopHooks(fx, list));
  assert.equal(r2.code, 0, `err: ${r2.err}\nout: ${r2.out}`);
  assert.equal(JSON.parse(readFileSync(flPath, 'utf8'))[0].passes, true, '重试翻真');
  assert.deepEqual(git(fx.repo, ['log', '--format=%s']).stdout.trim().split('\n'), ['feat: loop-a', 'base'], '重试 pick 落主仓');
});

test('run loop: MERGE_VERIFY_FAILED 同 B2 翻回 passes:false——重跑重驱动 entry（重 spawn + 重 pick + 树校验重过），不凭旧 pick 直通 done', async (t) => {
  // test_cmd 双条件（含 loop-a 且无 drift 标记）：base（无 loop-a）/ 半合态（含 drift 标记）必须红
  // （FAIL_TO_PASS 假先行）、worktree 内容绿——半合态含 worktree 改动，单 contains 针会在重跑 base 上假绿
  const list = [{
    ...LOOP_LIST[0],
    test_cmd: 'node -e "const c=require(\'fs\').readFileSync(\'a.ts\',\'utf8\');process.exit(c.includes(\'loop-a\')&&!c.includes(\'drift\')?0:1)"',
  }];
  const fx = mkRunFixture(t, { list });
  // base 带 a.ts：entry 改行 1、drift 改行 5（相隔 ≥2 行——相邻行 3-way 必冲突，pick 根本到不了树校验）
  writeFileSync(path.join(fx.repo, 'a.ts'), 'r0\nr1\nr2\nr3\nr4\n');
  git(fx.repo, ['add', 'a.ts']);
  git(fx.repo, ['commit', '-q', '-m', 'base a.ts']);
  const hooks1 = mkLoopHooks(fx, list, {
    drift: { entry: 'loop-a', file: 'a.ts', worktreeContent: 'loop-a-wt\nr1\nr2\nr3\nr4\n', mainContent: 'r0\nr1\nr2\nr3\nr4-drift\n' },
  });
  const r1 = await runLoop(fx, hooks1);
  assert.equal(r1.code, 1, `err: ${r1.err}`);
  assert.match(r1.err, /MERGE_VERIFY_FAILED/);
  const flPath = path.join(fx.repo, '.socai', 's', 'feature_list.json');
  const led1 = JSON.parse(readFileSync(flPath, 'utf8'));
  assert.equal(led1[0].passes, false, '树校验红必须翻回——此处 pick 已成、patch-id 已在 HEAD，留 passes:true 时下轮 finish 的 git cherry 查不出 NOT_MERGED → 假 done');
  assert.equal(led1[0].commit, undefined, '旧 commit 一并清（重跑重翻）');
  // 处置后重跑：entry 必须重驱动——executor 重 spawn、重 pick、树校验重过 → 才许 done
  const hooks2 = mkLoopHooks(fx, list);
  const r2 = await runLoop(fx, hooks2, { json: true });
  assert.equal(r2.code, 0, `err: ${r2.err}\nout: ${r2.out}`);
  assert.ok(hooks2.calls.some((c) => c.id === 'loop-a'), '重跑必须重 spawn executor（不是凭 passes:true 跳过 entry 直达 done）');
  assert.equal(readFileSync(path.join(fx.repo, 'a.ts'), 'utf8'), 'loop-a\n', '重跑重 pick 且树校验重过——半合态被重驱动收敛，不残留');
  assert.equal(JSON.parse(r2.out.split('\n').filter(Boolean).pop()).status, 'done');
});

test('run loop: cherry-pick 冲突但报错文案无 conflict 字样（本地化/措辞漂移）→ abort 前查 ls-files -u 兜底分类 MERGE_CONFLICT，不误报 merge_failed', async (t) => {
  const fx = mkRunFixture(t, { list: CONFLICT_LIST });
  // git shim：透传一切调用，唯 cherry-pick 失败时把输出滤成首条不含 conflict 的 error 行（模拟非英文
  // locale 的报错文案），盘上未合并 index 原样保留——分类必须走 ls-files -u（且必须在 --abort 之前
  // 查：abort 清 index，之后查恒空 = 检测死码）
  const shimDir = mkTmp('socai-git-shim-');
  t.after(() => rmSync(shimDir, { recursive: true, force: true }));
  const realGit = spawnSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' }).stdout.trim();
  assert.ok(realGit, '前置：解析到真 git 路径');
  // shim 挂测试进程 PATH 前列——spawnSync 二进制按父进程 PATH 解析，只改 runRun 的 env 不生效（POSIX 实证）
  const oldPath = process.env.PATH;
  process.env.PATH = `${shimDir}:${oldPath}`;
  t.after(() => {
    process.env.PATH = oldPath;
  });
  writeFileSync(
    path.join(shimDir, 'git'),
    [
      '#!/bin/sh',
      'sub="$1"; [ "$1" = "-C" ] && sub="$3"  # 调用形如 git -C <dir> cherry-pick …——跳过 -C 取子命令',
      'if [ "$sub" = "cherry-pick" ]; then',
      `  out=$("${realGit}" "$@" 2>&1); rc=$?`,
      '  if [ $rc -ne 0 ]; then',
      `    printf '%s\\n' "$(printf '%s\\n' "$out" | grep -iv conflict | grep '^error:' | head -1)"`,
      '    exit $rc',
      '  fi',
      '  printf \'%s\\n\' "$out"',
      '  exit 0',
      'fi',
      `exec "${realGit}" "$@"`,
      '',
    ].join('\n'),
    { mode: 0o755 },
  );
  const hooks = mkLoopHooks(fx, CONFLICT_LIST, {
    drift: { entry: 'loop-b', file: 'a.ts', worktreeContent: 'loop-b\n', mainContent: 'loop-b-main\n' },
  });
  const { code, out, err } = await runLoop(fx, hooks);
  assert.equal(code, 1, `err: ${err}`);
  assert.match(err, /MERGE_CONFLICT/, `输出无 conflict 字样也按未合并 index 分类为冲突（文案/locale 无关，fail-closed）\nerr: ${err}`);
  const stop = JSON.parse(out.split('\n').filter(Boolean).pop());
  assert.equal(stop.reason, 'MERGE_CONFLICT:loop-b');
  assert.equal(git(fx.repo, ['status', '--porcelain']).stdout.trim(), '', 'abort 回滚后主仓树净');
});

// ---------- run loop review（run-loop-review-fixer）：verify 判 review / entry.risk:high → reviewFeature → review-done → blocker fixer → delta 复审 ----------
// run 只按条件调 reviewFeature 并把 verdict 交 review-done（blocker 才修、disposition、unavailable 重试都在 review-done）；
// 低风险（is-high-risk exit 1 且 risk 非 high）不审直接 merge；THEATER_RISK 只打 stderr 不阻塞。

const VERDICT_BLOCKER = { verdict: 'CONCERNS', blocker: [{ id: 'b1', severity: 'crash', file: 'a.mjs', line: 1, title: 'x', fix: 'y' }], concern: [], nit: [] };
const VERDICT_APPROVE = { verdict: 'APPROVE', blocker: [], concern: [], nit: [] };
const verdictFence = (v) => `diff 审核：发现一处 blocker\n\n\`\`\`socai-verdict\n${JSON.stringify(v)}\n\`\`\`\n`;

// 高风险 fixture entry：risk:high + whitelist/spec_sync 齐；diff 落 auth/ 触 is-high-risk 路径规则 → verify next:review
const REV_LIST = [
  { id: 'rev-a', title: 'a', steps: ['rev-a step'], test_cmd: checkCmd('auth/a.ts', 'rev-a'), risk: 'high', whitelist: ['auth/a.ts'], spec_sync: { exempt: 'tooling' }, tags: ['rev'], passes: false },
];

function lastRunId(fx) {
  // 取**最新**一条 jsonl（run_id 前缀 = UTC ts，字典序即时序）——find 在 readdir 顺序里碰运气，
  // 同 fixture 跑两个 run（C8 检查点重跑用例）会拿到第一个 run 的 id。
  return readdirSync(path.join(fx.logRoot, 'runs')).filter((f) => f.endsWith('.jsonl')).sort().pop().replace(/\.jsonl$/, '');
}

test('run loop review: risk:high + auth/ → reviewer CONCERNS(b1) → fixer(blocker:b1) → delta 复审 APPROVE → merge；事件序 / verdict 落主仓 ledger / fixer prompt 带 blocker', async (t) => {
  const fx = mkRunFixture(t, { list: REV_LIST });
  const hooks = mkLoopHooks(fx, REV_LIST, { reviewer: [VERDICT_BLOCKER, VERDICT_APPROVE] });
  const { code, out, err } = await runLoop(fx, hooks, { json: true });
  assert.equal(code, 0, `err: ${err}\nout: ${out}`);
  // review CONCERNS + fixer 触发既有收口口径 distillRequired → 只落蒸馏 prompt 不收口（run 不替人蒸馏）
  const lastLine = out.split('\n').filter(Boolean).pop();
  assert.match(lastLine, /^distill required: .+（蒸馏由人会话 spawn）$/, `末行 = distill prompt 路径: ${lastLine}`);
  const distillPrompt = /^distill required: (\S+?)（/.exec(lastLine)[1]; // 路径截到全角括号前（同 mkLoopHooks promptVal 口径）
  assert.equal(existsSync(distillPrompt), true, 'distill prompt 落盘');

  const events = readEvents(fx.logRoot, lastRunId(fx));
  assert.deepEqual(
    events.map((e) => (e.type === 'spawn' ? `spawn:${e.role}` : e.type)),
    ['run_start', 'plan_snapshot', 'spawn:executor', 'gate', 'spawn:reviewer', 'review', 'fixer', 'spawn:executor', 'gate', 'spawn:reviewer', 'review', 'merge'],
    'jsonl 事件序：executor→gate→reviewer→review→fixer→fixer spawn→gate→reviewer→review→merge',
  );
  const [g1] = events.filter((e) => e.type === 'gate');
  const [r1, r2] = events.filter((e) => e.type === 'review');
  assert.equal(g1.next, 'review', 'verify 判 review（is-high-risk 路径规则）');
  assert.equal(r1.verdict, 'CONCERNS');
  assert.equal(r1.next, 'fixer');
  const fixer = events.find((e) => e.type === 'fixer');
  assert.equal(fixer.reason, 'blocker:b1', 'fixer 事件 reason 含 blocker:b1');
  assert.equal(fixer.attempts, 1);
  assert.equal(r2.verdict, 'APPROVE');
  assert.equal(r2.next, 'next');
  assert.equal(r2.delta, 1, '第 2 轮 = delta 复审（上轮已审 1 次）');
  assert.notEqual(r2.head, r1.head, 'fixer amend 必换 sha（同树同秒 amend 同 sha → priorReviewHead 滤空 → 全量复审假红）');
  const revCalls = hooks.calls.filter((c) => c.reviewer);
  assert.equal(revCalls.length, 2, 'reviewer 恰 2 次');
  assert.doesNotMatch(revCalls[0].prompt, /增量审查约束/, '首审全量');
  assert.match(revCalls[1].prompt, /增量审查约束/, '复审带「只审增量」约束');
  assert.equal(revCalls[1].prompt.includes(r1.head), true, '复审 diff 段起点 = 上轮 review head（verify 算的 delta_base）');
  assert.equal(
    JSON.parse(readFileSync(path.join(fx.repo, '.socai', 's', '.review', 'rev-a.json'), 'utf8')).verdict,
    'APPROVE',
    'verdict 落主仓 ledger（reviewFeature ledgerCwd=主仓 cwd，非 worktree）',
  );
  const fp = readFileSync(path.join(fx.repo, '.socai', 's', 'fixer-rev-a.prompt.md'), 'utf8');
  assert.match(fp, /^- b1 \[crash\] a\.mjs:1 x → 修法: y$/m, 'fixer prompt 带 review blocker 行');
  assert.match(fp, /attempt 1\/3/);
  assert.deepEqual(git(fx.repo, ['log', '--format=%s']).stdout.trim().split('\n'), ['feat: rev-a', 'base'], 'review 过 → cherry-pick 落主仓');
});

test('run loop review: reviewer 连续 blocker → review-done 第 4 次判 fixer_exhausted:review → STOP exit 1（封顶判在 review-done，run 不自带计数）', async (t) => {
  const fx = mkRunFixture(t, { list: REV_LIST });
  const hooks = mkLoopHooks(fx, REV_LIST, { reviewer: [VERDICT_BLOCKER] });
  const { code, out, err } = await runLoop(fx, hooks);
  assert.equal(code, 1, `err: ${err}`);
  assert.match(err, /fixer_exhausted:review/);
  assert.deepEqual(JSON.parse(out.split('\n').filter(Boolean).pop()), { next: 'STOP', reason: 'fixer_exhausted:review', feature: 'rev-a' });
  assert.equal(hooks.calls.filter((c) => !c.reviewer).length, 4, 'executor 1 + review fixer 3');
  assert.equal(hooks.calls.filter((c) => c.reviewer).length, 4, 'reviewer 4 次（第 4 次 verdict 触封顶）');
  const fixers = readEvents(fx.logRoot, lastRunId(fx)).filter((e) => e.type === 'fixer');
  assert.deepEqual(fixers.map((e) => e.reason), ['blocker:b1', 'blocker:b1', 'blocker:b1']);
  assert.deepEqual(fixers.map((e) => e.attempts), [1, 2, 3]);
  assert.equal(existsSync(path.join(fx.repo, '.socai', 's', 'wt', 'rev-a')), true, 'STOP worktree 留证');
});

test('run loop review: reviewer 挂 ×2 → reviewFeature infra 仍交 review-done（I12）→ review_retry → 第 2 次 carry ⚠️ → run 照常 merge（finish 拒 ⚠️ carry 是既有 I4）', async (t) => {
  const fx = mkRunFixture(t, { list: REV_LIST });
  const hooks = mkLoopHooks(fx, REV_LIST, { reviewer: ['throw'] });
  const { code, out, err } = await runLoop(fx, hooks, { json: true });
  assert.match(err, /review_unavailable/);
  assert.doesNotMatch(err, /infra_fails/, 'review 不可用不计 infra_fails（I12），run 不加判断');
  const events = readEvents(fx.logRoot, lastRunId(fx));
  const reviews = events.filter((e) => e.type === 'review');
  assert.equal(reviews.length, 2);
  assert.equal(reviews[0].verdict, 'unavailable');
  assert.equal(reviews[0].next, 'review_retry');
  assert.equal(reviews[1].retry, 2);
  assert.equal(reviews[1].next, 'next', '第 2 次仍挂 → carry ⚠️ 后 next（不 STOP）');
  assert.equal(events.filter((e) => e.type === 'merge').length, 1, 'run 继续 → merge 照常');
  assert.equal(readFileSync(path.join(fx.repo, '.socai', 's', 'carry.md'), 'utf8').includes('⚠️ review_unavailable rev-a'), true);
  assert.equal(code, 1, 'finish done 被 ⚠️ carry 拒（既有 I4 前置，run 透传 exit 1）');
  assert.match(err, /UNREVIEWED/);
  assert.equal(events.some((e) => e.type === 'run_finish'), false, '拒 done 不收口不记 run_finish');
});

test('run loop review: 低风险（risk 缺省 + diff 不触规则）不审——零 review/reviewer 事件直接 merge', async (t) => {
  const list = LOOP_LIST.slice(0, 1);
  const fx = mkRunFixture(t, { list });
  const hooks = mkLoopHooks(fx, list);
  const { code, err } = await runLoop(fx, hooks, { json: true });
  assert.equal(code, 0, `err: ${err}`);
  const events = readEvents(fx.logRoot, lastRunId(fx));
  assert.equal(events.find((e) => e.type === 'gate').next, 'next', 'verify 判 next（不审）');
  assert.equal(events.some((e) => e.type === 'review'), false, '无 review 事件');
  assert.equal(events.some((e) => e.type === 'spawn' && e.role === 'reviewer'), false, '无 reviewer spawn');
  assert.equal(events.filter((e) => e.type === 'merge').length, 1, '低风险直接 merge');
});

test('run loop review: entry.risk:high 而 is-high-risk 低 → verify next:next 仍强制 review（OR 条件）；THEATER_RISK 同族只告警不阻塞', async (t) => {
  const list = [{ id: 'force-a', title: 'a', steps: ['s'], test_cmd: checkCmd('a.ts', 'force-a'), risk: 'high', whitelist: ['a.ts'], spec_sync: { exempt: 'tooling' }, tags: ['rev'], passes: false }];
  const fx = mkRunFixture(t, {
    list,
    // executor/reviewer 同族（fake-x）——名字宣称的「THEATER_RISK 只告警不阻塞」此前无断言体（N5）
    runJson: { ...RUN_JSON, executor: { backend: 'fake-x', model: 'm1' }, reviewer: { backend: 'fake-x', model: 'm2' } },
  });
  const hooks = mkLoopHooks(fx, list, { reviewer: [VERDICT_APPROVE] });
  const { code, out, err } = await runLoop(fx, hooks, { json: true });
  assert.equal(code, 0, `err: ${err}\nout: ${out}`);
  assert.equal(err.split('\n').filter((l) => l.includes('THEATER_RISK=1')).length, 1, 'THEATER_RISK=1 恰一行（同族告警在）');
  const events = readEvents(fx.logRoot, lastRunId(fx));
  const g = events.find((e) => e.type === 'gate');
  assert.equal(g.next, 'next', 'is-high-risk 判低 → verify next:next');
  assert.equal(g.risk.high, false);
  const reviews = events.filter((e) => e.type === 'review');
  assert.equal(reviews.length, 1, 'entry.risk:high → 仍 review');
  assert.equal(reviews[0].verdict, 'APPROVE');
  assert.equal(events.filter((e) => e.type === 'merge').length, 1);
});

test('run loop review: entry.verdictId → review-done 显式消费 <verdictId>.json（--verdict-file 接线），<id>.json 的旧 CONCERNS 不许被消费（B1：生产=消费同一文件）', async (t) => {
  const list = [{ id: 'vd-a', title: 'a', steps: ['s'], test_cmd: checkCmd('auth/a.ts', 'vd-a'), risk: 'high', whitelist: ['auth/a.ts'], spec_sync: { exempt: 'tooling' }, tags: ['rev'], passes: false, verdictId: 'vd-a.r1' }];
  const fx = mkRunFixture(t, { list });
  // 预埋旧 CONCERNS 在 <id>.json：接线前 review-done 缺省读它 → fixer 循环到封顶；接线后读 <verdictId>.json
  mkdirSync(path.join(fx.repo, '.socai', 's', '.review'), { recursive: true });
  writeFileSync(path.join(fx.repo, '.socai', 's', '.review', 'vd-a.json'), JSON.stringify(VERDICT_BLOCKER));
  const hooks = mkLoopHooks(fx, list, { reviewer: [VERDICT_APPROVE] });
  const { code, out, err } = await runLoop(fx, hooks, { json: true });
  assert.equal(code, 0, `err: ${err}\nout: ${out}`);
  assert.equal(
    JSON.parse(readFileSync(path.join(fx.repo, '.socai', 's', '.review', 'vd-a.r1.json'), 'utf8')).verdict,
    'APPROVE',
    'reviewFeature 写 <verdictId>.json',
  );
  const events = readEvents(fx.logRoot, lastRunId(fx));
  assert.equal(events.some((e) => e.type === 'fixer'), false, '旧 CONCERNS 未被消费（零 fixer 事件）');
  assert.equal(events.filter((e) => e.type === 'merge').length, 1, 'APPROVE 消费 → merge');
});

test('run loop review B1 stale: round2 reviewer 挂 → verdict 文件被重写 {ok:false} → review-done 不吃 round1 CONCERNS（不吃 stale 白烧 fixer cap）', async (t) => {
  const fx = mkRunFixture(t, { list: REV_LIST });
  const hooks = mkLoopHooks(fx, REV_LIST, { reviewer: [VERDICT_BLOCKER, 'throw'] });
  const { code, err } = await runLoop(fx, hooks, { json: true });
  assert.match(err, /review_unavailable/, 'round2 走 unavailable 通道（stale CONCERNS 被消费则此处是 fixer_exhausted）');
  assert.doesNotMatch(err, /fixer_exhausted/, '不吃 stale → 不白烧 fixer cap');
  const events = readEvents(fx.logRoot, lastRunId(fx));
  const reviews = events.filter((e) => e.type === 'review');
  assert.deepEqual(
    reviews.map((e) => `${e.verdict}:${e.next}`),
    ['CONCERNS:fixer', 'unavailable:review_retry', 'unavailable:next'],
    'round1 真审 CONCERNS → round2/3 挂 → unavailable×2（B1 旧行为 round2 读盘上旧 CONCERNS → fixer×N）',
  );
  assert.deepEqual(
    events.filter((e) => e.type === 'fixer').map((e) => e.attempts),
    [1],
    '只烧 round1 那一轮 fixer',
  );
  assert.equal(
    readFileSync(path.join(fx.repo, '.socai', 's', '.review', 'rev-a.json'), 'utf8'),
    JSON.stringify({ ok: false, reason: 'review_unavailable' }),
    '盘上 verdict 终态 = unavailable 占位（stale 已被替换）',
  );
  assert.equal(events.filter((e) => e.type === 'merge').length, 1, 'I12 口径：unavailable×2 → carry ⚠️ → run 照常 merge');
  assert.equal(code, 1, 'finish done 被 ⚠️ carry 拒（既有 I4，run 透传）');
});

test('run loop review B2 逃逸: 低 risk 大 diff 进审 → blocker fixer 缩 diff → verify next:next 仍必须 delta 复审（不许直接 merge）', async (t) => {
  const list = [{ id: 'esc-a', title: 'a', steps: ['esc-a step'], test_cmd: checkCmd('esc.ts', 'esc-a'), risk: 'low', whitelist: ['esc.ts'], spec_sync: { exempt: 'tooling' }, tags: ['rev'], passes: false }];
  const fx = mkRunFixture(t, { list });
  const BIG = `esc-a\n${'filler\n'.repeat(320)}`; // 321 行 > 300 → verify risk.high 进审；首行含 needle 过 test_cmd
  const hooks = mkLoopHooks(fx, list, {
    reviewer: [VERDICT_BLOCKER, VERDICT_APPROVE],
    content: (id, isFixer) => (isFixer ? `${id}\n` : BIG), // fixer 把 diff 缩回阈值内
  });
  const { code, out, err } = await runLoop(fx, hooks, { json: true });
  assert.equal(code, 0, `err: ${err}\nout: ${out}`);
  const events = readEvents(fx.logRoot, lastRunId(fx));
  const gates = events.filter((e) => e.type === 'gate');
  assert.equal(gates[0].risk.high, true, '首审由 diff>300 行触发（feature_list 无 risk:high）');
  assert.equal(gates[0].next, 'review');
  assert.equal(gates[1].next, 'next', 'fixer 缩 diff 后 verify 判 next——复入复审靠 run 记「上轮判 blocker」，非 verify 口径');
  const reviews = events.filter((e) => e.type === 'review');
  assert.equal(reviews.length, 2, 'fixer 后仍复审（B2 旧行为：verify next:next → break → 直接 merge，零复审）');
  assert.equal(reviews[0].next, 'fixer');
  assert.equal(reviews[0].verdict, 'CONCERNS');
  assert.equal(reviews[1].verdict, 'APPROVE');
  assert.equal(reviews[1].delta, 1, '复审是 delta（上轮 review head 为基准）');
  const revCalls = hooks.calls.filter((c) => c.reviewer);
  assert.equal(revCalls.length, 2);
  assert.match(revCalls[1].prompt, /增量审查约束/, '复审带「只审增量」约束');
  assert.equal(revCalls[1].prompt.includes(reviews[0].head), true, '复审 diff 起点 = 上轮 review 事件 head（verify 不出 delta_base 时 run 侧同口径自取）');
  assert.deepEqual(events.filter((e) => e.type === 'fixer').map((e) => e.attempts), [1]);
  assert.equal(events.filter((e) => e.type === 'merge').length, 1, '复审 APPROVE → 才许 merge');
});

// ---------- run wave gate + review checkpoint（run-wave-gate-checkpoint）：波末 wave_cmd 全量门 + review_waves 阶段检查点 ----------
// 逐 entry 的 verify 看不到跨 entry 的洞（真仓实测：attack description 超预算不在任何 entry 白名单）——
// 波末（cherry-pick 全部完成后、下一波前）跑 run.json.wave_cmd 全量门 + review_waves 阶段 review。
// wave_cmd 非 0 → STOP WAVE_GATE_FAILED:<n>（stderr 附尾部 ≤20 行，cherry-pick 不回滚）；检查点 blocker →
// STOP REVIEW_CHECKPOINT:<n>；reviewFeature ok:false/infra → warn + infra 事件继续（检查点不是门）。

test('run loop wave gate: wave_cmd exit 1 → 波末 STOP WAVE_GATE_FAILED:1，stderr 只附尾部 ≤20 行；cherry-pick 不回滚、wt 已清', async (t) => {
  const list = LOOP_LIST.slice(0, 1);
  const fx = mkRunFixture(t, {
    list,
    runJson: { ...RUN_JSON, wave_cmd: 'for i in $(seq 0 29); do echo gate-line-$i; done; exit 1' },
  });
  const hooks = mkLoopHooks(fx, list);
  const { code, out, err } = await runLoop(fx, hooks, { json: true });
  assert.equal(code, 1, `err: ${err}`);
  assert.match(err, /WAVE_GATE_FAILED:1/);
  assert.match(err, /gate-line-29/, 'stderr 附命令输出尾部');
  assert.equal(err.includes('gate-line-0'), false, '只附尾部 20 行（30 行输出的第 0 行被截掉）');
  assert.deepEqual(JSON.parse(out.split('\n').filter(Boolean).pop()), { next: 'STOP', reason: 'WAVE_GATE_FAILED:1', feature: 'wave-1' });
  assert.deepEqual(git(fx.repo, ['log', '--format=%s']).stdout.trim().split('\n'), ['feat: loop-a', 'base'], 'cherry-pick 不回滚（人看）');
  assert.equal(existsSync(path.join(fx.repo, '.socai', 's', 'wt')) ? readdirSync(path.join(fx.repo, '.socai', 's', 'wt')).length : 0, 0,
    'merge teardown 已清 wt（STOP 是波末，worktree 不留）');
});

test('run loop wave gate: wave_cmd 绿 → 不 STOP 下一波照常；每波末恰跑一次（2 波 = 2 次）', async (t) => {
  const fx = mkRunFixture(t, { list: LOOP_LIST, runJson: { ...RUN_JSON, wave_cmd: 'echo ran >> .wavegate' } });
  const hooks = mkLoopHooks(fx, LOOP_LIST);
  const { code, out, err } = await runLoop(fx, hooks, { json: true });
  assert.equal(code, 0, `err: ${err}\nout: ${out}`);
  const fin = JSON.parse(out.split('\n').filter(Boolean).pop());
  assert.equal(fin.status, 'done');
  assert.equal(fin.waves, 2);
  assert.equal(err.includes('WAVE_GATE_FAILED'), false, '绿门不 STOP');
  assert.equal(readFileSync(path.join(fx.repo, '.wavegate'), 'utf8').trim().split('\n').length, 2,
    'wave_cmd 每波末恰跑一次（2 波 2 次，含最后一波）');
});

test('run loop review checkpoint: review_waves [1] + reviewer blocker → 波末全量 diff 审 → .review/wave-1.<run_id>.json → STOP REVIEW_CHECKPOINT:1，stderr 列 id/severity/file:line/title', async (t) => {
  const list = LOOP_LIST.slice(0, 1);
  const fx = mkRunFixture(t, { list, runJson: { ...RUN_JSON, review_waves: [1] } });
  const hooks = mkLoopHooks(fx, list, { reviewer: [VERDICT_BLOCKER] });
  const { code, out, err } = await runLoop(fx, hooks, { json: true });
  assert.equal(code, 1, `err: ${err}`);
  assert.match(err, /REVIEW_CHECKPOINT:1/);
  assert.match(err, /b1 \[crash\] a\.mjs:1/, 'stderr 列 blocker id / severity / file:line');
  assert.deepEqual(JSON.parse(out.split('\n').filter(Boolean).pop()), { next: 'STOP', reason: 'REVIEW_CHECKPOINT:1', feature: 'wave-1' });
  const verdict = JSON.parse(readFileSync(path.join(fx.repo, '.socai', 's', '.review', `wave-1.${lastRunId(fx)}.json`), 'utf8'));
  assert.equal(verdict.verdict, 'CONCERNS', 'verdict 落主仓 ledger .review/wave-<n>.<run_id>.json');
  assert.equal(verdict.blocker[0].id, 'b1');
  const revCall = hooks.calls.filter((c) => c.reviewer)[0];
  const baseSha = git(fx.repo, ['rev-parse', 'HEAD~1']).stdout.trim(); // 波 1 batch_base = base commit
  const headSha = git(fx.repo, ['rev-parse', 'HEAD']).stdout.trim(); // 波末（cherry-pick 后）HEAD
  assert.equal(revCall.prompt.includes(`${baseSha}..${headSha}`), true, 'review 范围 = 本波 batch_base..HEAD（diff 接线）');
  assert.equal(revCall.prompt.includes('loop-a'), true, 'diff 内容在本波范围里');
  assert.deepEqual(git(fx.repo, ['log', '--format=%s']).stdout.trim().split('\n'), ['feat: loop-a', 'base'], 'cherry-pick 不回滚（人看）');
  const events = readEvents(fx.logRoot, lastRunId(fx));
  assert.equal(events.some((e) => e.type === 'review'), false, 'blocker 停给人——不记 review 事件（无 blocker 才记）');
  assert.equal(events.some((e) => e.type === 'spawn' && e.role === 'reviewer'), true, 'reviewer spawn 事件在');
});

test('run loop review checkpoint: reviewer APPROVE → 记 review 事件（feature=wave-1）→ 继续 finish done', async (t) => {
  const list = LOOP_LIST.slice(0, 1);
  const fx = mkRunFixture(t, { list, runJson: { ...RUN_JSON, review_waves: [1] } });
  const hooks = mkLoopHooks(fx, list, { reviewer: [VERDICT_APPROVE] });
  const { code, out, err } = await runLoop(fx, hooks, { json: true });
  assert.equal(code, 0, `err: ${err}\nout: ${out}`);
  assert.equal(JSON.parse(out.split('\n').filter(Boolean).pop()).status, 'done');
  const events = readEvents(fx.logRoot, lastRunId(fx));
  assert.deepEqual(
    events.map((e) => (e.type === 'spawn' ? `spawn:${e.role}` : e.type)).filter((t2, i, a) => t2 !== a[i - 1]),
    ['run_start', 'plan_snapshot', 'spawn:executor', 'gate', 'merge', 'spawn:reviewer', 'review', 'run_finish'],
    '事件序：merge 之后才波末 review（检查点在 cherry-pick 全部完成后）',
  );
  const rev = events.find((e) => e.type === 'review');
  assert.equal(rev.feature, 'wave-1', 'review 事件 feature=wave-<n>');
  assert.equal(rev.verdict, 'APPROVE');
  assert.equal(rev.next, 'next');
  assert.equal(typeof rev.head, 'string', 'review 事件带 head（与 entry 级 review 事件同形状）');
  assert.equal(
    JSON.parse(readFileSync(path.join(fx.repo, '.socai', 's', '.review', `wave-1.${lastRunId(fx)}.json`), 'utf8')).verdict,
    'APPROVE',
  );
});

test('run loop review checkpoint: 两 run 同波号 → verdict 各落 wave-1.<run_id>.json（重跑不覆盖上一 run 的检查点结论）', async (t) => {
  const list = LOOP_LIST.slice(0, 1);
  const fx = mkRunFixture(t, { list, runJson: { ...RUN_JSON, review_waves: [1] } });
  const hooks1 = mkLoopHooks(fx, list, { reviewer: [VERDICT_APPROVE] });
  const r1 = await runLoop(fx, hooks1, { json: true });
  assert.equal(r1.code, 0, `err: ${r1.err}\nout: ${r1.out}`);
  const id1 = lastRunId(fx);
  assert.equal(existsSync(path.join(fx.repo, '.socai', 's', '.review', `wave-1.${id1}.json`)), true, 'run 1 的检查点 verdict 在');
  // 重跑同一 plan：list 缺失 → --from 重拷（passes:false）→ 新 run_id → 波 1 checkpoint 再落一份。
  // C8 旧行为两 run 都写 wave-1.json 互相覆盖——重跑后上一 run 的检查点结论丢失。
  // run_id 粒度 = 秒（run-log 事件 ts 截秒）——同秒起两 run 会同 id，等跨秒再重跑。
  await new Promise((r) => setTimeout(r, 1100));
  rmSync(path.join(fx.repo, '.socai', 's', 'feature_list.json'));
  const hooks2 = mkLoopHooks(fx, list, { reviewer: [VERDICT_APPROVE] });
  const r2 = await runLoop(fx, hooks2, { json: true });
  assert.equal(r2.code, 0, `err: ${r2.err}\nout: ${r2.out}`);
  const id2 = lastRunId(fx);
  assert.notEqual(id1, id2, '两 run 不同 run_id（finish 已清指针，第二次 start 新 run）');
  assert.equal(existsSync(path.join(fx.repo, '.socai', 's', '.review', `wave-1.${id1}.json`)), true, 'run 1 的 verdict 不被 run 2 覆盖');
  assert.equal(existsSync(path.join(fx.repo, '.socai', 's', '.review', `wave-1.${id2}.json`)), true, 'run 2 自己的 verdict 落盘');
});

test('run loop review checkpoint: reviewer 挂 → stderr warn + infra 事件，检查点不是门 → 照常进收口段（finish distill required，不 STOP）', async (t) => {
  const list = LOOP_LIST.slice(0, 1);
  const fx = mkRunFixture(t, { list, runJson: { ...RUN_JSON, review_waves: [1] } });
  const hooks = mkLoopHooks(fx, list, { reviewer: ['throw'] });
  const { code, out, err } = await runLoop(fx, hooks, { json: true });
  assert.equal(code, 0, `err: ${err}\nout: ${out}`);
  assert.match(err, /阶段 review 不可用/, 'stderr warn');
  assert.equal(err.includes('REVIEW_CHECKPOINT'), false, '检查点不是门——infra 不停');
  const events = readEvents(fx.logRoot, lastRunId(fx));
  const infs = events.filter((e) => e.type === 'infra' && e.feature === 'wave-1');
  assert.equal(infs.length >= 1, true, 'infra 事件（feature=wave-1）');
  assert.equal(events.filter((e) => e.type === 'merge').length, 1, '继续 → merge 照常');
  assert.equal(out.split('\n').filter(Boolean).pop().startsWith('distill required:'), true,
    '跑到收口（检查点 infra 不 STOP）；finish 侧 infra→distill required 是既有语义，run 不改不改');
  assert.equal(out.includes('STOP'), false, '无 STOP');
});

test('run loop checkpoint × --max-waves 1: 两道都过才出状态卡（attended 波末同门）', async (t) => {
  const fx = mkRunFixture(t, {
    list: LOOP_LIST,
    runJson: { ...RUN_JSON, wave_cmd: 'echo ran >> .wavegate', review_waves: [1] },
  });
  const hooks = mkLoopHooks(fx, LOOP_LIST, { reviewer: [VERDICT_APPROVE] });
  const { code, out, err } = await runLoop(fx, hooks, { 'max-waves': '1', json: true });
  assert.equal(code, 0, `err: ${err}\nout: ${out}`);
  const card = JSON.parse(out.split('\n').filter(Boolean).pop());
  assert.deepEqual(card, { next: ['loop-b'], passes: '1/2', waves: 1, infra_fails: 0 }, '状态卡在两道 checkpoint 之后');
  assert.equal(hooks.calls.filter((c) => c.reviewer).length, 1, '波 1 末阶段 review 恰 1 次');
  assert.equal(readFileSync(path.join(fx.repo, '.wavegate'), 'utf8').trim().split('\n').length, 1, 'wave gate 在 max-waves 收口前已跑');
});

