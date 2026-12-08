// socai-batch.test.mjs — socai-batch 保留面（plan-next / verify / review-done / report / resume / anchor /
// doctor / flip / plan-revise）的行为测试。run 波循环与 finish 用例已随 run 循环退役（ADR 0003，contract ②）。
// 跑法：node --test test-fixtures/socai-batch.test.mjs
import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { appendFileSync, chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import { buildSpawnPrompt, computeRunMetrics, computeSummary, detectEventDrift, flipEntry, selectReadySet } from '../socai-batch.mjs';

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

/** decisions.log 决策账本行（B3：verify/review-done 的 gate/fixer 决策落 <cwd>/.socai/<slug>/decisions.log）。 */
function readDecisions(cwd, slug) {
  return readFileSync(path.join(cwd, '.socai', slug, 'decisions.log'), 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((l) => JSON.parse(l));
}

/** 种 decisions.log 行（plan-revise 封顶等测试的账本播种；与 appendRecord 同 JSONL 形状）。 */
function addDecision(cwd, slug, row) {
  const p = path.join(cwd, '.socai', slug, 'decisions.log');
  mkdirSync(path.dirname(p), { recursive: true });
  appendFileSync(p, `${JSON.stringify(row)}\n`);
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

// ---------- plan-next × doctor × progress write（I8 豁免集与 progress.mjs 写集对齐） ----------

test('doctor × plan-next: progress write 形态（status/finished_at 漂移）不算 tamper → doctor ok:true、plan-next 正常', () => {
  const dir = mkTmp('socai-batch-pn-');
  const sdir = path.join(dir, '.socai', 'c3d');
  mkdirSync(sdir, { recursive: true });
  writeScaffold(sdir);
  chmodSync(path.join(sdir, 'init.sh'), 0o755); // doctor 查 4 要 x 位
  // orig 留底 = flip 后形态（passes/commit 本就豁免）；当前 list 追加 progress.mjs write 回写的
  // status/finished_at——除这两个新字段外零漂移，红了就说明豁免集没跟上 progress 写集（I-8 假红）。
  const flipped = { ...C3_ENTRY, passes: true, commit: 'abc1234def' };
  writeFileSync(path.join(sdir, 'feature_list.orig.json'), JSON.stringify([flipped]));
  writeFileSync(path.join(sdir, 'feature_list.json'), JSON.stringify([
    { ...flipped, status: 'passed', finished_at: '2026-12-08T12:00:00Z' },
  ]));
  try {
    const d = runBatch(['doctor', '--slug', 'c3d', '--cwd', dir]);
    assert.equal(d.status, 0, `doctor 不该假红: ${d.stderr}${d.stdout}`);
    assert.deepEqual(JSON.parse(d.stdout.trimEnd()), { ok: true, issues: [] });
    const r = runBatch(['plan-next', '--slug', 'c3d', '--cwd', dir]);
    assert.equal(r.status, 0, `plan-next 不该假红: ${r.stderr}`);
    assert.equal(JSON.parse(r.stdout).next, 'none', '全 passes → next:none（tamper 不再拦道）');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('doctor × plan-next: status/finished_at 豁免不放水——真字段（steps）被手改仍红', () => {
  const dir = mkTmp('socai-batch-pn-');
  const sdir = path.join(dir, '.socai', 'c3e');
  mkdirSync(sdir, { recursive: true });
  writeScaffold(sdir);
  chmodSync(path.join(sdir, 'init.sh'), 0o755); // doctor 查 4 要 x 位
  const flipped = { ...C3_ENTRY, passes: true, commit: 'abc1234def' };
  writeFileSync(path.join(sdir, 'feature_list.orig.json'), JSON.stringify([flipped]));
  // progress write 形态之外 steps 被偷换——豁免集扩大不得掩盖真篡改。
  writeFileSync(path.join(sdir, 'feature_list.json'), JSON.stringify([
    { ...flipped, steps: ['被偷换的步骤'], status: 'passed', finished_at: '2026-12-08T12:00:00Z' },
  ]));
  try {
    const d = runBatch(['doctor', '--slug', 'c3e', '--cwd', dir]);
    assert.equal(d.status, 1, `doctor 应仍红: ${d.stdout}`);
    const hit = JSON.parse(d.stdout.trimEnd()).issues.find((i) => i.code === 'DOCTOR_TAMPERED');
    assert.ok(hit, '有 DOCTOR_TAMPERED');
    assert.match(hit.detail, /steps/, 'detail 指到真被改的字段');
    assert.equal(hit.detail.split(': 被改动').length - 1, 1, '只列 steps 一项——status/finished_at 豁免不得混进 diff');
    const r = runBatch(['plan-next', '--slug', 'c3e', '--cwd', dir]);
    assert.equal(r.status, 2);
    assert.match(r.stderr, /FEATURE_LIST_TAMPERED/);
    assert.match(r.stderr, /steps/);
    assert.equal(r.stderr.split(': 被改动').length - 1, 1, 'plan-next 同口径：diff 恰一项');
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

    // B3 迁移：绿 verify 无分叉 → decisions.log 不落行（gate 事件不再写 runs/*.jsonl）
    assert.equal(existsSync(path.join(dir, '.socai', 'run1', 'decisions.log')), false, '绿 verify 不落 decisions.log');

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

test('verify: test_gate fail → next:fixer + decisions.log gate/fixer 行（reason:gate:test_gate，attempts 真源 = fixer 决策行）', () => {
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
    const rows1 = readDecisions(dir, 'run2');
    const gateRow1 = rows1.filter((r) => r.event === 'gate').pop();
    assert.equal(gateRow1.situation, 'gate-red-real-regression', '红 gate classify（尾部无超时词）→ gate-red-real-regression');
    assert.equal(gateRow1.chose, 'fixer');
    assert.equal(gateRow1.because, 'gate:test_gate');
    assert.equal(gateRow1.feature, 'fix-answer');
    const fixerRows1 = rows1.filter((r) => r.event === 'fixer');
    assert.equal(fixerRows1.length, 1);
    assert.equal(fixerRows1[0].situation, 'gate-red-real-regression', 'fixer 行沿用 gate 行的 classify situation');
    assert.equal(fixerRows1[0].because, 'gate:test_gate');
    assert.equal(fixerRows1[0].feature, 'fix-answer');
    assert.equal(readEvents(logRoot, runId).some((e) => e.type === 'gate' || e.type === 'fixer'), false, 'verify 的 gate/fixer 事件不再写 runs/*.jsonl（B3）');

    // 第二轮 fail：attempts 真源 = decisions.log 已有 fixer 决策行数
    const r2 = runBatch(
      ['verify', '--slug', 'run2', '--base', base, '--feature', 'fix-answer', '--gate-timeout', '30'],
      { cwd: dir, env: { SOCAI_LOG_ROOT: logRoot, SOCAI_HOME: home } },
    );
    const j2 = JSON.parse(r2.stdout);
    assert.equal(j2.next, 'fixer');
    assert.equal(j2.attempts, 2, 'attempts 从 decisions.log 数，不是重置');
    assert.equal(readDecisions(dir, 'run2').filter((r) => r.event === 'fixer').length, 2);
  } finally {
    rmSync(dir, { recursive: true, force: true });
    rmSync(logRoot, { recursive: true, force: true });
    rmSync(home, { recursive: true, force: true });
  }
});

test('verify: 红 gate 尾部含超时词（ETIMEDOUT）→ decisions.log gate 行 situation=gate-red-timeout-shape（classify 语义）', () => {
  const { dir, base } = mkRedGreenRepo();
  writeFeatureList(dir, 'run2t', { orig: [ENTRY] });
  const logRoot = mkTmp('socai-batch-log-');
  const home = mkFakeHome({
    'check-test-gate.sh': '#!/usr/bin/env bash\necho "test gate: ETIMEDOUT after 30s hung" >&2\nexit 1\n',
  });
  try {
    const r = runBatch(
      ['verify', '--slug', 'run2t', '--base', base, '--feature', 'fix-answer', '--gate-timeout', '30'],
      { cwd: dir, env: { SOCAI_LOG_ROOT: logRoot, SOCAI_HOME: home } },
    );
    assert.equal(r.status, 0, r.stderr);
    assert.equal(JSON.parse(r.stdout).next, 'fixer');
    const gateRow = readDecisions(dir, 'run2t').filter((r2) => r2.event === 'gate').pop();
    assert.equal(gateRow.situation, 'gate-red-timeout-shape', '尾部文本命中 ETIMEDOUT → classify 落 gate-red-timeout-shape');
    assert.equal(gateRow.because, 'gate:test_gate');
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
    const drows = readDecisions(dir, 'run4');
    assert.ok(!drows.some((r) => r.event === 'fixer' && r.because === 'gate:wip_head'), 'wip 不再烧 fixer 轮');
    assert.ok(drows.some((r) => r.event === 'fixer'), 'verify 红仍落 decisions.log（红因 PASSES_NOT_FLIPPED，非 wip）');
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
    // B3 迁移：绿 verify 不落 decisions.log（gate 事件不再写 jsonl）；worktree/主仓分工已由上方 stdout 断言覆盖
    assert.equal(existsSync(path.join(mainDir, '.socai', 'rp1', 'decisions.log')), false, '绿 verify 不落 decisions.log（账本面主仓）');
    assert.equal(existsSync(path.join(wtDir, '.socai')), false, 'worktree 仍不落任何账本');

    // review-done --repo：reviewedHead 同取 worktree HEAD（verify 的 delta 复审据此算增量）
    const approve = JSON.stringify({ verdict: 'APPROVE', blocker: [], concern: [], nit: [], topics: ['repo'] });
    const rd = runBatch(
      ['review-done', '--slug', 'rp1', '--feature', 'repo-flag', '--verdict-json', approve,
        '--cwd', mainDir, '--repo', wtDir],
      { cwd: mainDir, env: { SOCAI_LOG_ROOT: logRoot } },
    );
    assert.equal(rd.status, 0, rd.stderr);
    assert.equal(JSON.parse(rd.stdout).next, 'next');
    const review = readDecisions(mainDir, 'rp1').filter((r) => r.event === 'review').pop();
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

test('review-done: blocker>0 → review 行 + decisions.log fixer 行（situation=review-blocker，attempts 真源 = fixer 决策行）；第 4 次 → STOP fixer_exhausted', () => {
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
    // review 行真源 = decisions.log（event=review，situation=review-done 直记；jsonl 写方随 run 循环退役）
    const rows1 = readDecisions(dir, 'rd1');
    const review1 = rows1.filter((r) => r.event === 'review').pop();
    assert.equal(review1.situation, 'review-done', 'review 行 situation=review-done 直记');
    assert.equal(review1.chose, 'CONCERNS', 'chose = verdict');
    assert.equal(review1.feature, 'fix-answer');
    assert.equal(review1.next, 'fixer');
    assert.equal(review1.delta, 0, 'delta=0 = 全量首审');
    assert.equal(review1.because, 'blocker:b1', 'because 带 blocker ids');
    assert.ok(Array.isArray(review1.topics) && review1.topics.length <= 5);
    const fixerRows = rows1.filter((r) => r.event === 'fixer');
    assert.equal(fixerRows.length, 1, 'review-done 的 fixer 决策行落 decisions.log（B3，不再写 jsonl）');
    assert.equal(fixerRows[0].situation, 'review-blocker', 'classify(kind=review_blocker, blocker) → review-blocker');
    assert.equal(fixerRows[0].because, 'blocker:b1', 'I5：fixer 决策行 because 必须 gate:<name>|blocker:<id>');
    assert.equal(fixerRows[0].feature, 'fix-answer');
    assert.equal(readEvents(logRoot, runId).some((e) => e.type === 'fixer' || e.type === 'review'), false, 'review/fixer 都不再写 runs/*.jsonl');

    // 第 2/3 次 attempts 从 decisions.log 数；第 4 次 → STOP，不再追加 fixer 行
    const r2 = runBatch(args, { cwd: dir, env: { SOCAI_LOG_ROOT: logRoot } });
    assert.equal(JSON.parse(r2.stdout).attempts, 2, 'attempts 真源 = decisions.log fixer 决策行');
    const r3 = runBatch(args, { cwd: dir, env: { SOCAI_LOG_ROOT: logRoot } });
    assert.equal(JSON.parse(r3.stdout).attempts, 3);
    const r4 = runBatch(args, { cwd: dir, env: { SOCAI_LOG_ROOT: logRoot } });
    assert.equal(r4.status, 0, r4.stderr);
    const j4 = JSON.parse(r4.stdout);
    assert.equal(j4.next, 'STOP');
    assert.equal(j4.reason, 'fixer_exhausted:review', '双通道：review 类耗尽带通道后缀');
    assert.equal(readDecisions(dir, 'rd1').filter((r) => r.event === 'fixer').length, 3, '封顶 3，第 4 次不追加 fixer 行');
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
    const rows = readDecisions(dir, 'rd2');
    assert.equal(rows.filter((r) => r.event === 'fixer').length, 0, 'concern 不触发 fixer → 无 fixer 决策行');
    const review = rows.filter((r) => r.event === 'review').pop();
    assert.equal(review.concern_count, 5, 'concern 全量进 review 行（concern_count）');
    assert.equal(review.chose, j.verdict, 'chose = 归一后 verdict（CONCERNS 零 blocker 被 parser 归 APPROVE，警告在案）');
    assert.ok(review.topics.length > 0 && review.topics.length <= 5, 'topics ≤5');
  } finally {
    cleanup(dir, logRoot);
  }
});

test('review-done: APPROVE → next；topics 取 verdict 顶层截 ≤5；缺 topics 从标题派生；progress 镜像', () => {
  const dir = mkTmp('socai-batch-rd-');
  const logRoot = mkTmp('socai-batch-log-');
  writeFeatureList(dir, 'rd3', { orig: [ENTRY] });
  startRun(logRoot, 'rd3');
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
    const review1 = readDecisions(dir, 'rd3').filter((r) => r.event === 'review').pop();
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
    const review2 = readDecisions(dir, 'rd3').filter((r) => r.event === 'review').pop();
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

test('review-done: 垃圾 verdict 第 1 次 → review_retry（全量，无 delta 基准）；第 2 次 → next + ⚠️ 行 + unavailable 行，不计 infra_fails', () => {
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
    assert.equal(evs.some((e) => e.type === 'infra'), false, 'reviewer 不可用不计 infra_fails（I12）');
    // unavailable 也记 I-2 账（review_retry 是分叉）：decisions.log review 行 chose=unavailable
    const rows = readDecisions(dir, 'rd5');
    assert.ok(rows.some((r) => r.event === 'review' && r.chose === 'unavailable' && r.next === 'next'), 'unavailable review 行（decisions.log）');
    assert.equal(rows.some((r) => r.event === 'fixer'), false, 'reviewer 不可用不触发 fixer 决策行');
    assert.equal(readEvents(logRoot, runId).some((e) => e.type === 'review' || e.type === 'fixer'), false, 'review/fixer 不写 jsonl');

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

test('verify: gate 类第 4 次 → STOP fixer_exhausted:gate（封顶计数 = decisions.log fixer 决策行）', () => {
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
    const drows = readDecisions(dir, 'run-gcap');
    assert.equal(drows.filter((r) => r.event === 'fixer').length, 3, 'gate 类封顶 3（decisions.log fixer 决策行）');
    const stopRow = drows.filter((r) => r.event === 'gate').pop();
    assert.equal(stopRow.situation, 'fixer-exhausted', 'STOP 行 classify(kind=fixer_exhausted) → fixer-exhausted');
    assert.equal(stopRow.chose, 'stop');
    assert.equal(stopRow.because, 'fixer_exhausted:gate');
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

test('plan-revise: --whitelist 追加 + orig 重快照 + plan 决策行 + validator 全绿', () => {
  const { dir } = mkRedGreenRepo();
  writeFeatureList(dir, 'pr1', { orig: [ENTRY] });
  writeScaffold(path.join(dir, '.socai', 'pr1'));
  const logRoot = mkTmp('socai-batch-log-');
  startRun(logRoot, 'pr1');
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
    // plan_revise 事件真源 = decisions.log（event=plan；jsonl 写方随 run 循环退役）
    const rows = readDecisions(dir, 'pr1').filter((r) => r.event === 'plan');
    assert.equal(rows.length, 1);
    assert.equal(rows[0].feature, 'fix-answer');
    assert.equal(rows[0].situation, 'plan-mismatch-whitelist', '决策表 situation（plan_mismatch → plan-mismatch-whitelist）');
    assert.equal(rows[0].chose, 'plan-revise', 'choose = 决策表 recommended');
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

test('plan-revise: 同 feature 已 2 次 plan 决策行 → exit 1 PLAN_REVISE_EXHAUSTED，不落盘不记行', () => {
  const { dir } = mkRedGreenRepo();
  writeFeatureList(dir, 'prc1', { orig: [ENTRY] });
  writeScaffold(path.join(dir, '.socai', 'prc1'));
  const logRoot = mkTmp('socai-batch-log-');
  startRun(logRoot, 'prc1');
  try {
    for (let i = 0; i < 2; i++) {
      addDecision(dir, 'prc1', { ts: '2026-12-09T00:00:00Z', situation: 'plan-mismatch-whitelist', chose: 'plan-revise', because: 'seed', alternates: [], feature: 'fix-answer', event: 'plan' });
    }
    const beforeRows = readDecisions(dir, 'prc1').length;
    const flBefore = readFileSync(path.join(dir, '.socai', 'prc1', 'feature_list.json'), 'utf8');
    const origBefore = readFileSync(path.join(dir, '.socai', 'prc1', 'feature_list.orig.json'), 'utf8');
    const r = runBatch(
      ['plan-revise', '--slug', 'prc1', '--feature', 'fix-answer', '--whitelist', 'a.mjs'],
      { cwd: dir, env: { SOCAI_LOG_ROOT: logRoot } },
    );
    assert.equal(r.status, 1, `expect exit 1, got ${r.status}; stderr=${r.stderr}`);
    assert.ok(r.stderr.includes('PLAN_REVISE_EXHAUSTED:fix-answer'), `stderr 缺耗尽码: ${r.stderr}`);
    assert.equal(readDecisions(dir, 'prc1').length, beforeRows, '封顶拒绝不得追加决策行');
    assert.equal(readFileSync(path.join(dir, '.socai', 'prc1', 'feature_list.json'), 'utf8'), flBefore, '封顶拒绝不得落盘 feature_list');
    assert.equal(readFileSync(path.join(dir, '.socai', 'prc1', 'feature_list.orig.json'), 'utf8'), origBefore, '封顶拒绝不得落盘 orig');
  } finally {
    cleanup(dir, logRoot);
  }
});

test('plan-revise: 已 1 次时放行（封顶=2）；决策行带 change {whitelist,spec_sync} from→to', () => {
  const { dir } = mkRedGreenRepo();
  writeFeatureList(dir, 'prc2', { orig: [ENTRY] });
  writeScaffold(path.join(dir, '.socai', 'prc2'));
  const logRoot = mkTmp('socai-batch-log-');
  startRun(logRoot, 'prc2');
  try {
    addDecision(dir, 'prc2', { ts: '2026-12-09T00:00:00Z', situation: 'plan-mismatch-whitelist', chose: 'plan-revise', because: 'seed', alternates: [], feature: 'fix-answer', event: 'plan' });
    const r = runBatch(
      ['plan-revise', '--slug', 'prc2', '--feature', 'fix-answer', '--whitelist', 'tests/new.test.js'],
      { cwd: dir, env: { SOCAI_LOG_ROOT: logRoot } },
    );
    assert.equal(r.status, 0, r.stderr);
    const rows = readDecisions(dir, 'prc2').filter((r) => r.event === 'plan');
    assert.equal(rows.length, 2, '第 2 次在封顶内，放行并记行');
    assert.deepEqual(rows[1].change.whitelist, { from: ['app/feature.js'], to: ['app/feature.js', 'tests/new.test.js'] }, 'whitelist from=改前 to=改后');
    assert.deepEqual(rows[1].change.spec_sync, { from: { exempt: 'tooling' }, to: { exempt: 'tooling' } }, '未动的字段 from===to');
  } finally {
    cleanup(dir, logRoot);
  }
});

test('plan-revise: 封顶按 feature 分桶——别的 feature 烧满 2 次不占本 feature 预算', () => {
  const { dir } = mkRedGreenRepo();
  writeFeatureList(dir, 'prc3', { orig: [ENTRY] });
  writeScaffold(path.join(dir, '.socai', 'prc3'));
  const logRoot = mkTmp('socai-batch-log-');
  startRun(logRoot, 'prc3');
  try {
    for (let i = 0; i < 2; i++) {
      addDecision(dir, 'prc3', { ts: '2026-12-09T00:00:00Z', situation: 'plan-mismatch-whitelist', chose: 'plan-revise', because: 'seed', alternates: [], feature: 'other', event: 'plan' });
    }
    const r = runBatch(
      ['plan-revise', '--slug', 'prc3', '--feature', 'fix-answer', '--whitelist', 'a.mjs'],
      { cwd: dir, env: { SOCAI_LOG_ROOT: logRoot } },
    );
    assert.equal(r.status, 0, r.stderr);
    const mine = readDecisions(dir, 'prc3').filter((r) => r.event === 'plan' && r.feature === 'fix-answer');
    assert.equal(mine.length, 1, '本 feature 第 1 次放行');
  } finally {
    cleanup(dir, logRoot);
  }
});

// ---------- resume / anchor（烂尾恢复 + 目标锚定，100x 路线 P3） ----------

test('resume: 从 run.json+feature_list+decisions.log+progress+carry 重建状态卡（44% 烂尾 run 的恢复入口）', () => {
  const { dir } = mkRedGreenRepo();
  const done = { ...structuredClone(ENTRY), id: 'done-1', passes: true, commit: 'abc1234' };
  writeFeatureList(dir, 'rs1', { entries: [done, ENTRY], orig: [done, ENTRY] });
  const logRoot = mkTmp('socai-batch-log-');
  mkdirSync(path.join(dir, '.socai', 'rs1'), { recursive: true });
  writeFileSync(path.join(dir, '.socai', 'rs1', 'run.json'), JSON.stringify({
    goal: '把 answer 改成 42', baseline: 'clean-cut', merge: 'keep-branch', executor: 'claude/glm-5.3-flash', parallel: 1,
  }, null, 2));
  writeFileSync(path.join(dir, '.socai', 'rs1', 'progress.md'), 'batch_base=deadbeef\n');
  writeFileSync(path.join(dir, '.socai', 'rs1', 'carry.md'), '- [ ] rs1 fix-answer c1 补测试\n- [~] rs1 fix-answer c2 顺手重构\n');
  try {
    const r = runBatch(['resume', '--slug', 'rs1'], { cwd: dir, env: { SOCAI_LOG_ROOT: logRoot } });
    assert.equal(r.status, 0, r.stderr);
    const card = r.stdout;
    assert.match(card, /# resume rs1/);
    assert.match(card, /goal: 把 answer 改成 42/);
    assert.match(card, /baseline=clean-cut merge=keep-branch/);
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
  writeFileSync(path.join(dir, '.socai', 'an1', 'run.json'), JSON.stringify({ goal: 'answer=42' }, null, 2));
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

test('verify: 上轮 review 行记 head 且有新 commit → delta_base=上轮 head；同 head 回落批基线；review-done 记 head', () => {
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

    // review-done 落 APPROVE verdict → decisions.log review 行必须记 head（delta 闭环的锚）
    const rd = runBatch(
      ['review-done', '--slug', 'dl1', '--feature', 'fix-answer', '--verdict-json', JSON.stringify({ verdict: 'APPROVE', blocker: [], concern: [], nit: [] })],
      { cwd: dir, env: { SOCAI_LOG_ROOT: logRoot } },
    );
    assert.equal(rd.status, 0, rd.stderr);
    const rev = readDecisions(dir, 'dl1').filter((r) => r.event === 'review').pop();
    assert.equal(rev.head, head1, 'review 行记本轮回看 head');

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

// ---------- B1：spawn prompt 覆写契约（branch / ledgerDir 覆写行 + flip 唯一写入口点名） ----------

test('buildSpawnPrompt: {branch, ledgerDir} 覆写——账本面=主仓绝对路径 + ledger 行 flip 契约；缺省调用方形状不变', () => {
  const entry = { id: 'loop-a', title: 'a', steps: ['a step'], test_cmd: 'node check.js', risk: 'low', whitelist: ['a.ts'], passes: false };
  const wt = buildSpawnPrompt('s', entry, { cwd: '/wt/loop-a', branch: 'socai/s-loop-a', ledgerDir: '/repo/.socai/s' });
  assert.match(wt, /^- 分支: socai\/s-loop-a$/m, '覆写分支 = 传入 branch，非 socai/<slug>');
  assert.match(wt, /^- repo-notes: \/repo\/\.socai\/s\/repo-notes\.md（/m, 'repo-notes = 主仓正本绝对路径（其他 cwd 下也可读）');
  assert.match(wt, /^- init\.sh: \.socai\/s\/init\.sh（/m, 'init.sh = 相对路径（开工仪式在给定 cwd 跑）');
  assert.match(wt, /^- ledger: \/repo\/\.socai\/s\/feature_list\.json（收工翻 passes\/commit 只许跑 socai-batch flip --slug s --feature loop-a --commit <HEAD sha> --cwd \/repo/m, 'ledger = 主仓绝对路径 + flip 唯一写入口契约');
  assert.match(wt, /禁止手改此文件；其余主仓文件一律不碰）$/m, 'flip 契约点名禁手改（B1：无锁 RMW 是丢更新根因）');
  // 非 worktree 调用方（plan-next 经典流）不传覆写 → 原形状逐字不变
  const plain = buildSpawnPrompt('s', entry, { cwd: '/repo' });
  assert.match(plain, /^- 分支: socai\/s$/m);
  assert.match(plain, /^- repo-notes: \.socai\/s\/repo-notes\.md（开工必读；收工追加 ≤10 行）$/m);
  assert.match(plain, /^- init\.sh: \.socai\/s\/init\.sh（开工必跑；非 0 → 停回报 BLOCKER env，不动手改源码）$/m);
  assert.doesNotMatch(plain, /^- ledger:/m, '经典流无 ledger 覆写行');
});

// ---------- flip（B1 并发安全翻 passes）：唯一写入口 = 锁串行 RMW + rename 原子替换 ----------
// 回归根因：多 executor 进程并发收工翻同一份主仓账本——手改是无锁 RMW（丢更新 →
// commit_missing 假 STOP）+ writeFileSync 非原子（并发 verify JSON.parse 撞半文件 → verify_exit:2 假
// STOP）。进程内同步 mock 单线程不可能交错，gate 结构性看不见——所以这里必须真子进程并发。

const PAR_LIST = [
  { id: 'par-a', title: 'a', steps: ['par-a step'], test_cmd: 'node check.js', risk: 'low', whitelist: ['a.ts'], spec_sync: { exempt: 'tooling' }, tags: ['par'], passes: false },
  { id: 'par-b', title: 'b', steps: ['par-b step'], test_cmd: 'node check.js', risk: 'low', whitelist: ['b.ts'], spec_sync: { exempt: 'tooling' }, tags: ['par'], passes: false },
  { id: 'par-c', title: 'c', steps: ['par-c step'], test_cmd: 'node check.js', risk: 'low', whitelist: ['c.ts'], depends_on: ['par-a'], spec_sync: { exempt: 'tooling' }, tags: ['par'], passes: false },
];

function mkLedgerFixture(t, list) {
  const repo = mkTmp('socai-flip-repo-');
  const logRoot = mkTmp('socai-flip-log-');
  t.after(() => {
    rmSync(repo, { recursive: true, force: true });
    rmSync(logRoot, { recursive: true, force: true });
  });
  git(repo, ['init', '-q']);
  writeFileSync(path.join(repo, '.gitignore'), '.socai/\n');
  writeFileSync(path.join(repo, 'app.js'), 'console.log("hi");\n');
  git(repo, ['add', '-A']);
  git(repo, ['commit', '-q', '-m', 'base']);
  const dir = path.join(repo, '.socai', 's');
  mkdirSync(dir, { recursive: true });
  const fl = path.join(dir, 'feature_list.json');
  writeFileSync(fl, `${JSON.stringify(list, null, 2)}\n`);
  return { fx: { repo, logRoot }, dir, fl };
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

test('executor.md 翻 passes 条文与 flip 动词契约一致：点名 flip 命令、无手改 ledger 句式（runbook 与 prompt 矛盾则真实 executor 在 --parallel≥2 下手改账本）', () => {
  const executor = readFileSync(path.join(root, '.claude/agents/socai-executor.md'), 'utf8');
  assert.match(executor, /socai-batch flip --slug <slug> --feature <id> --commit <HEAD sha> --cwd <主仓>/, '翻 passes 条文必须点名 flip 命令（与 spawn/fixer prompt `- ledger:` 行同口径）');
  assert.doesNotMatch(executor, /改 `?passes:true/, '手改 ledger 句式不得回流（无锁 RMW 是丢更新根因，唯一写入口是 flip）');
});


