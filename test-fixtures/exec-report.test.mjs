// exec-report.test.mjs — report 输入源（B3 迁移）：--slug × decisions.log 在 → 原生编排指标；
// 决策账本缺 → 回落 legacy runs/*.jsonl 路径（--run/--all/--last 不变）。
// 原生指标：attempts（fixer 行数）/ infra_fails（event=infra 行数）/ hook_denies / decisions_total /
// unknown_ratio / passed·stopped·aborted 计数 / finished_at 跨度；token/duration 标注由 transcript 度量。
// 跑法：node --test test-fixtures/exec-report.test.mjs
// 独立可跑（不 import 其他 fixture）；账本一律临时目录合成，不读写真仓 .socai。

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.join(here, '..');
const BATCH = path.join(ROOT, 'socai-batch.mjs');

function mkTmp(prefix) {
  return mkdtempSync(path.join(tmpdir(), prefix));
}

function runReport(args, cwd, logRoot = mkTmp('exec-report-legacy-root-')) {
  return spawnSync(process.execPath, [BATCH, 'report', ...args], {
    cwd,
    encoding: 'utf8',
    env: { ...process.env, SOCAI_LOG_ROOT: logRoot },
    timeout: 120_000,
    maxBuffer: 16 * 1024 * 1024,
  });
}

/** 合成 .socai/<slug>/decisions.log（JSONL；rows = decisions-log 行形状的真子集）。 */
function writeDecisions(cwd, slug, rows) {
  const dir = path.join(cwd, '.socai', slug);
  mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(dir, 'decisions.log'), rows.map((r) => JSON.stringify(r)).join('\n') + '\n');
}

function readDecisions(cwd, slug) {
  return readFileSync(path.join(cwd, '.socai', slug, 'decisions.log'), 'utf8')
    .split('\n').filter(Boolean).map((l) => JSON.parse(l));
}

function writeFeatureList(cwd, slug, entries) {
  const dir = path.join(cwd, '.socai', slug);
  mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(dir, 'feature_list.json'), `${JSON.stringify(entries, null, 2)}\n`);
}

function writeHookDenies(cwd, slug, lines) {
  const dir = path.join(cwd, '.socai', slug);
  mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(dir, 'hook-denies.log'), `${lines.join('\n')}\n`);
}

const AT0 = Date.parse('2026-06-01T00:00:00Z');
const at = (min) => new Date(AT0 + min * 60_000).toISOString();

/** 基准账本：f1 一轮 fixer 后绿（gate+fixer 行）、f2 纯绿（无行）、一条 infra 行、一条 orchestrator 手写行。 */
function baseRows() {
  return [
    { ts: at(1), situation: 'gate-red-real-regression', chose: 'fixer', because: 'gate:test_gate', alternates: [], feature: 'f1', event: 'gate' },
    { ts: at(1), situation: 'gate-red-real-regression', chose: 'fixer-round', because: 'gate:test_gate', alternates: [], feature: 'f1', event: 'fixer' },
    { ts: at(2), situation: 'unknown-fallback', chose: 'fixer', because: 'gate:weird', alternates: [], feature: 'f1', event: 'fixer' },
    { ts: at(3), situation: 'infra-fail-once', chose: 'retry-once', because: 'spawn:ENOMEM', alternates: [], feature: 'f1', event: 'infra' },
    { ts: at(4), situation: 'review-blocker', chose: 'fixer-round', because: 'blocker:b1', alternates: [], feature: 'f2', event: 'fixer' },
    { ts: at(5), choice: '先跑 f2', basis: '编排者手写行（无 feature/event 键）', situation: 'plan-mismatch-whitelist' },
  ];
}

function baseFeatureList() {
  return [
    { id: 'f1', title: 'f1', steps: ['s'], test_cmd: 'true', risk: 'low', whitelist: ['a'], status: 'passed', commit: 'a'.repeat(40), finished_at: at(30) },
    { id: 'f2', title: 'f2', steps: ['s'], test_cmd: 'true', risk: 'low', whitelist: ['b'], status: 'passed', commit: 'b'.repeat(40), finished_at: at(100) },
    { id: 'f3', title: 'f3', steps: ['s'], test_cmd: 'true', risk: 'low', whitelist: ['c'], status: 'stopped', finished_at: at(120) },
    { id: 'f4', title: 'f4', steps: ['s'], test_cmd: 'true', risk: 'low', whitelist: ['d'], status: 'aborted' },
    { id: 'f5', title: 'f5', steps: ['s'], test_cmd: 'true', risk: 'low', whitelist: ['e'] },
  ];
}

test('report --slug × decisions.log 在 → 原生指标：attempts/infra_fails/hook_denies/decisions_total/unknown_ratio/状态计数/finished 跨度 + note', () => {
  const cwd = mkTmp('exec-report-native-');
  writeDecisions(cwd, 'nat', baseRows());
  writeFeatureList(cwd, 'nat', baseFeatureList());
  writeHookDenies(cwd, 'nat', ['{"tool":"AskUserQuestion"}', '{"tool":"ExitPlanMode"}']);
  try {
    const r = runReport(['--slug', 'nat', '--json'], cwd);
    assert.equal(r.status, 0, r.stderr);
    assert.equal(r.stdout.trimEnd().split('\n').length, 1, 'stdout 必须单行可 JSON.parse');
    const j = JSON.parse(r.stdout);
    assert.equal(j.mode, 'native', 'decisions.log 在 → 原生模式');
    assert.equal(j.slug, 'nat');
    const m = j.metrics;
    assert.equal(m.decisions_total, 6, '6 行（含 orchestrator 手写行，无 feature/event 键也计 total）');
    assert.equal(m.attempts, 3, 'attempts = fixer 行数（f1×2 + f2×1）');
    assert.equal(m.infra_fails, 1, 'infra_fails = event=infra 行数');
    assert.equal(m.hook_denies, 2, 'hook_denies = hook-denies.log 非空行数');
    assert.equal(m.unknown, 1, 'unknown = situation == 决策表 unknown 兜底 id');
    assert.equal(m.unknown_ratio, 0.17, 'unknown_ratio = 1/6 保留 2 位');
    assert.equal(m.passed, 2);
    assert.equal(m.stopped, 1);
    assert.equal(m.aborted, 1);
    assert.equal(m.features_total, 5, 'running/pending（f5 无 status）只进 total');
    assert.equal(m.finished_span_min, 90, 'finished_at 跨度 = max(120)−min(30) = 90min');
    assert.match(j.note, /transcript/, 'note 标注 token/duration 改由 Claude Code transcript 度量');
    assert.doesNotMatch(JSON.stringify(m), /"tokens"|"exec_min"|"wall_min"/, '原生指标不含 spawn usage 依赖的 token/duration');
    assert.match(r.stderr, /attempts/, 'stderr 人读表含 attempts');
    assert.match(r.stderr, /不再提供/, 'stderr 标注 token/duration 不再提供');
    assert.ok(existsSync(path.join(cwd, '.socai', 'nat', 'REPORT.md')), '原生 REPORT.md 落 .socai/<slug>/REPORT.md');
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});

test('report 原生：decisions.log 坏行剔除不崩（bad_lines 计数）+ feature_list 缺失降级全 0 + finished <2 条 → null', () => {
  const cwd = mkTmp('exec-report-native-bad-');
  const dir = path.join(cwd, '.socai', 'nat2');
  mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(dir, 'decisions.log'), [
    JSON.stringify({ ts: at(1), situation: 'review-blocker', chose: 'fixer-round', because: 'blocker:x', feature: 'f1', event: 'fixer' }),
    'not-json',
    '',
  ].join('\n'));
  try {
    const r = runReport(['--slug', 'nat2', '--json'], cwd);
    assert.equal(r.status, 0, r.stderr);
    const m = JSON.parse(r.stdout).metrics;
    assert.equal(m.decisions_total, 1, '坏行剔除，只算可解析行');
    assert.equal(m.bad_lines, 1, '坏行计数暴露');
    assert.equal(m.attempts, 1);
    assert.equal(m.features_total, 0, 'feature_list 缺 → 状态计数全 0（降级不 fail）');
    assert.equal(m.finished_span_min, null, '<2 条 finished_at → 跨度 null');
    assert.equal(m.unknown_ratio, 0, '无 unknown → ratio 0（不 NaN）');
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});

test('report --slug 无 decisions.log → 回落 legacy jsonl 路径（指针优先 / 事件扫描 / 互斥 exit 2 不变）', () => {
  const logRoot = mkTmp('exec-report-legacy-');
  const cwd = mkTmp('exec-report-legacy-cwd-');
  const mkRun = (runId, slug) => {
    mkdirSync(path.join(logRoot, 'runs'), { recursive: true });
    writeFileSync(path.join(logRoot, 'runs', `${runId}.jsonl`), [
      JSON.stringify({ ts: at(0), run_id: runId, slug, type: 'run_start', schema: 2 }),
      JSON.stringify({ ts: at(10), run_id: runId, slug, type: 'gate', origin: 'batch', feature: 'f1', exit: 0 }),
      JSON.stringify({ ts: at(11), run_id: runId, slug, type: 'run_finish', status: 'done', reason: 'ok' }),
    ].join('\n') + '\n');
  };
  mkRun('20260602T000000Z-leg-a', 'leg-a');
  mkRun('20260602T010000Z-leg-b', 'leg-b');
  try {
    const rb = runReport(['--slug', 'leg-b', '--json'], cwd, logRoot);
    assert.equal(rb.status, 0, rb.stderr);
    const jb = JSON.parse(rb.stdout);
    assert.equal(jb.mode, undefined, '无 decisions.log → 非 native 形状');
    assert.equal(jb.count, 1, 'legacy --slug 精确选 1 条 run');
    assert.equal(jb.runs[0].slug, 'leg-b');

    assert.equal(runReport(['--slug', 'nope'], cwd, logRoot).status, 2, '无命中 → 用法错');
    assert.equal(runReport(['--slug', 'leg-a', '--all'], cwd, logRoot).status, 2, '--slug 与 --all 互斥');

    // current/<slug> 指针路径：指针优先
    const p = mkTmp('exec-report-ptr-');
    mkdirSync(path.join(p, 'runs'), { recursive: true });
    mkdirSync(path.join(p, 'current'), { recursive: true });
    writeFileSync(path.join(p, 'current', 'leg-p'), '20260602T020000Z-leg-p\n');
    writeFileSync(path.join(p, 'runs', '20260602T020000Z-leg-p.jsonl'), [
      JSON.stringify({ ts: at(0), run_id: '20260602T020000Z-leg-p', slug: 'leg-p', type: 'run_start', schema: 2 }),
      JSON.stringify({ ts: at(1), run_id: '20260602T020000Z-leg-p', slug: 'leg-p', type: 'run_finish', status: 'done', reason: 'ok' }),
    ].join('\n') + '\n');
    try {
      const rp = runReport(['--slug', 'leg-p', '--json'], cwd, p);
      assert.equal(rp.status, 0, rp.stderr);
      assert.equal(JSON.parse(rp.stdout).runs[0].run_id, '20260602T020000Z-leg-p', 'current/<slug> 指针命中');
    } finally {
      rmSync(p, { recursive: true, force: true });
    }
  } finally {
    rmSync(logRoot, { recursive: true, force: true });
    rmSync(cwd, { recursive: true, force: true });
  }
});

test('report 原生与 legacy 同 slug 并存时 decisions.log 优先（B3 断链修复：report 不再看 runs/*.jsonl）', () => {
  const logRoot = mkTmp('exec-report-both-root-');
  const cwd = mkTmp('exec-report-both-cwd-');
  mkdirSync(path.join(logRoot, 'runs'), { recursive: true });
  writeFileSync(path.join(logRoot, 'runs', '20260603T000000Z-both.jsonl'), [
    JSON.stringify({ ts: at(0), run_id: '20260603T000000Z-both', slug: 'both', type: 'run_start', schema: 2 }),
    JSON.stringify({ ts: at(1), run_id: '20260603T000000Z-both', slug: 'both', type: 'run_finish', status: 'done', reason: 'ok' }),
  ].join('\n') + '\n');
  writeDecisions(cwd, 'both', baseRows().slice(0, 2));
  try {
    const r = runReport(['--slug', 'both', '--json'], cwd, logRoot);
    assert.equal(r.status, 0, r.stderr);
    const j = JSON.parse(r.stdout);
    assert.equal(j.mode, 'native', 'decisions.log 在 → 原生路径优先');
    assert.equal(j.metrics.decisions_total, 2);
    assert.equal(j.count, undefined, 'legacy runs[] 形状不再输出');
  } finally {
    rmSync(logRoot, { recursive: true, force: true });
    rmSync(cwd, { recursive: true, force: true });
  }
});

test('防变异：attempts 真源 = decisions.log 的 fixer 行——jsonl fixer 事件不计数（B3 断链）', () => {
  const logRoot = mkTmp('exec-report-mut-root-');
  const cwd = mkTmp('exec-report-mut-cwd-');
  mkdirSync(path.join(logRoot, 'runs'), { recursive: true });
  // jsonl 里塞 3 条 fixer 事件（旧真源形状）——若 countFixerEvents/report 指回 jsonl，attempts 会虚高
  writeFileSync(path.join(logRoot, 'runs', '20260604T000000Z-mut.jsonl'), [
    JSON.stringify({ ts: at(0), run_id: '20260604T000000Z-mut', slug: 'mut', type: 'run_start', schema: 2 }),
    JSON.stringify({ ts: at(1), run_id: '20260604T000000Z-mut', slug: 'mut', type: 'fixer', origin: 'batch', feature: 'f1', reason: 'gate:x', attempts: 1 }),
    JSON.stringify({ ts: at(2), run_id: '20260604T000000Z-mut', slug: 'mut', type: 'fixer', origin: 'batch', feature: 'f1', reason: 'gate:x', attempts: 2 }),
    JSON.stringify({ ts: at(3), run_id: '20260604T000000Z-mut', slug: 'mut', type: 'fixer', origin: 'batch', feature: 'f1', reason: 'gate:x', attempts: 3 }),
  ].join('\n') + '\n');
  writeDecisions(cwd, 'mut', baseRows().slice(0, 2)); // 账本只 1 条 fixer 行
  try {
    const r = runReport(['--slug', 'mut', '--json'], cwd, logRoot);
    assert.equal(r.status, 0, r.stderr);
    const m = JSON.parse(r.stdout).metrics;
    assert.equal(m.attempts, 1, 'attempts 只数 decisions.log fixer 行（jsonl 的 3 条不进）');
    assert.notEqual(m.decisions_total, 4, 'decisions_total 不吃 jsonl');
    assert.equal(readDecisions(cwd, 'mut').filter((r) => r.event === 'fixer').length, 1, '防 fixture 失真：账本确实只 1 条 fixer 行');
  } finally {
    rmSync(logRoot, { recursive: true, force: true });
    rmSync(cwd, { recursive: true, force: true });
  }
});
