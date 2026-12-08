// decisions.test.mjs — decisions.mjs（validate + classify）+ default.json 原样拷贝的门
// 互为 oracle 约定：真 spec（specs/socai/native-orchestration.spec.md）未落地时，
// 停点枚举相关断言 skip（repo-notes「exit 3 SKIP」语义）；停点抽取逻辑用合成 spec-fixture.md 全程覆盖。
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.join(here, '..');
const DECISIONS = path.join(root, '.claude/skills/socai/_runtime/decisions.mjs');
const DEFAULT_TABLE = path.join(root, '.claude/skills/socai/_runtime/decisions.default.json');
const FX = (name) => path.join(here, 'decisions', name, 'decisions.json');
const SPEC_FX = path.join(here, 'decisions', 'spec-fixture.md');
const TEXT = (name) => path.join(here, 'decisions', 'text', `${name}.txt`);
const REAL_SPEC = path.join(root, 'specs/socai/native-orchestration.spec.md');

function run(args) {
  const r = spawnSync('node', [DECISIONS, ...args], { cwd: root, encoding: 'utf8' });
  return { code: r.status, stdout: r.stdout ?? '', stderr: r.stderr ?? '' };
}

function mutatedTable(fn) {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'decisions-mut-'));
  const file = path.join(dir, 'decisions.json');
  const table = JSON.parse(readFileSync(DEFAULT_TABLE, 'utf8'));
  fn(table);
  writeFileSync(file, JSON.stringify(table, null, 2));
  return { file, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

// ---------- validate：结构 ----------

test('valid fixture：有/无 --spec 都 exit 0', () => {
  assert.equal(run([FX('valid')]).code, 0);
  const r = run(['validate', FX('valid'), '--spec', SPEC_FX]);
  assert.equal(r.code, 0, `stderr: ${r.stderr}`);
});

test('bad-stop-points：无 --spec 结构合法 exit 0；带 spec → exit 1（停点集合少 1 类）', () => {
  assert.equal(run([FX('bad-stop-points')]).code, 0, 'spec 未给时只查结构');
  const r = run([FX('bad-stop-points'), '--spec', SPEC_FX]);
  assert.equal(r.code, 1);
  assert.match(r.stderr, /停点/);
});

test('stop-out-of-spec → exit 1（stop 不在枚举）', () => {
  const r = run([FX('stop-out-of-spec'), '--spec', SPEC_FX]);
  assert.equal(r.code, 1);
  assert.match(r.stderr, /banana_z/);
});

test('no-recommended → exit 1（缺 recommended）', () => {
  assert.equal(run([FX('no-recommended')]).code, 1);
});

test('rec-not-first → exit 1（recommended ≠ options[0].id，I-3）', () => {
  const r = run([FX('rec-not-first')]);
  assert.equal(r.code, 1);
  assert.match(r.stderr, /recommended/);
});

test('missing-unknown → exit 1（缺 unknown 兜底）', () => {
  const r = run([FX('missing-unknown')]);
  assert.equal(r.code, 1);
  assert.match(r.stderr, /unknown/);
});

test('dup-unknown → exit 1（unknown >1）', () => {
  const r = run([FX('dup-unknown')]);
  assert.equal(r.code, 1);
  assert.match(r.stderr, /unknown/);
});

test('stall-over-cap → exit 1（61 ∉ 1..60）', () => {
  const r = run([FX('stall-over-cap')]);
  assert.equal(r.code, 1);
  assert.match(r.stderr, /stall_timeout_min/);
});

test('few-options → exit 1（options <2）', () => {
  const r = run([FX('few-options')]);
  assert.equal(r.code, 1);
  assert.match(r.stderr, /options/);
});

test('bad-kind → exit 1（kind 不在 9 种枚举）', () => {
  const r = run([FX('bad-kind')]);
  assert.equal(r.code, 1);
  assert.match(r.stderr, /gate_black/);
});

// ---------- validate：CLI 行为 ----------

test('用法错：无参 → exit 2；classify 缺 --kind → exit 2', () => {
  assert.equal(run([]).code, 2);
  assert.equal(run(['classify']).code, 2);
});

test('表文件不存在 → exit 1（fail-loud，非 crash）', () => {
  const r = run([path.join(here, 'decisions', 'nope.json')]);
  assert.equal(r.code, 1);
});

test('--spec 文件不存在 → exit 0 + stderr 提示跳过（同波 spec 批未落地的 SKIP 语义）', () => {
  const r = run([FX('valid'), '--spec', path.join(here, 'decisions', 'nope-spec.md')]);
  assert.equal(r.code, 0, `stderr: ${r.stderr}`);
  assert.match(r.stderr, /停点/);
});

test('init.sh 直调形态（无 validate 子命令 + --spec）→ exit 0', () => {
  const r = run([DEFAULT_TABLE, '--spec', SPEC_FX]);
  assert.equal(r.code, 0, `stderr: ${r.stderr}`);
});

// ---------- default.json：真表 + 变异 ----------

test('default.json（规划者真表原样拷贝）→ validate exit 0', () => {
  assert.ok(existsSync(DEFAULT_TABLE), 'decisions.default.json 未落地');
  const r = run([DEFAULT_TABLE, '--spec', SPEC_FX]);
  assert.equal(r.code, 0, `stderr: ${r.stderr}`);
  const table = JSON.parse(readFileSync(DEFAULT_TABLE, 'utf8'));
  assert.equal(table.situations.length, 14);
});

test('变异验证：default.json 任一 recommended 改成 options[1] → validator 必红', () => {
  const { file, cleanup } = mutatedTable((t) => {
    const s = t.situations.find((x) => x.id === 'gate-red-real-regression');
    s.recommended = s.options[1].id;
  });
  try {
    const r = run([file]);
    assert.equal(r.code, 1, 'recommended ≠ options[0].id 必须红');
    assert.match(r.stderr, /recommended/);
  } finally {
    cleanup();
  }
});

test('真 spec 同步（互为 oracle）：spec 落地后 validate default.json --spec 真 spec 必绿', { skip: !existsSync(REAL_SPEC) && 'native-orchestration-spec 批未落地' }, () => {
  const r = run([DEFAULT_TABLE, '--spec', REAL_SPEC]);
  assert.equal(r.code, 0, `stderr: ${r.stderr}`);
});

// ---------- classify：机械分类（用 default.json 真表） ----------

function classify(args) {
  return run(['classify', ...args]);
}

test('classify gate_red：text 含 timed out → gate-red-timeout-shape（text 关键字优先，数组序）', () => {
  const r = classify(['--kind', 'gate_red', '--attempt', '1', '--text-file', TEXT('timeout')]);
  assert.equal(r.code, 0, `stderr: ${r.stderr}`);
  assert.equal(r.stdout.trim(), 'gate-red-timeout-shape');
});

test('classify gate_red：CJK 关键字「超时」也命中 timeout-shape（大小写不敏感）', () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'decisions-txt-'));
  const f = path.join(dir, 't.txt');
  writeFileSync(f, 'hook Hook TIMED OUT 挂起 hung\n');
  try {
    const r = classify(['--kind', 'gate_red', '--attempt', '1', '--text-file', f]);
    assert.equal(r.stdout.trim(), 'gate-red-timeout-shape');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('classify gate_red：AssertionError 无超时关键字 → 落到同 kind 后位 gate-red-real-regression', () => {
  const r = classify(['--kind', 'gate_red', '--attempt', '1', '--text-file', TEXT('regression')]);
  assert.equal(r.stdout.trim(), 'gate-red-real-regression');
});

test('classify executor_stall：同 kind 靠 attempt 区分（1 → first，2 → second 停点）', () => {
  assert.equal(classify(['--kind', 'executor_stall', '--attempt', '1']).stdout.trim(), 'executor-stall-first');
  assert.equal(classify(['--kind', 'executor_stall', '--attempt', '2']).stdout.trim(), 'executor-stall-second');
});

test('classify review_blocker：靠 --has-blocker 区分（true → blocker 修，false → concern 记账）', () => {
  assert.equal(classify(['--kind', 'review_blocker', '--attempt', '1', '--has-blocker']).stdout.trim(), 'review-blocker');
  assert.equal(classify(['--kind', 'review_blocker', '--attempt', '1']).stdout.trim(), 'review-concern');
});

test('classify plan_mismatch：text 关键字区分 whitelist / PLAN_REVISE_EXHAUSTED', () => {
  assert.equal(classify(['--kind', 'plan_mismatch', '--attempt', '1', '--text-file', TEXT('whitelist')]).stdout.trim(), 'plan-mismatch-whitelist');
  assert.equal(classify(['--kind', 'plan_mismatch', '--attempt', '1', '--text-file', TEXT('plan-exhausted')]).stdout.trim(), 'plan-revise-exhausted');
});

test('classify infra_fail attempt=3：表内无此规则 → 全不命中 → unknown-fallback', () => {
  const r = classify(['--kind', 'infra_fail', '--attempt', '3']);
  assert.equal(r.code, 0, `stderr: ${r.stderr}`);
  assert.equal(r.stdout.trim(), 'unknown-fallback');
});

test('classify kind=unknown 与 stop 类 situation（merge_conflict）各归其位', () => {
  assert.equal(classify(['--kind', 'unknown']).stdout.trim(), 'unknown-fallback');
  assert.equal(classify(['--kind', 'merge_conflict']).stdout.trim(), 'merge-conflict');
});

test('classify --table 覆盖缺省表（用 valid fixture）', () => {
  const r = run(['classify', '--table', FX('valid'), '--kind', 'executor_stall', '--attempt', '2']);
  assert.equal(r.stdout.trim(), 'stall-second-stop');
});

test('classify --text-file 不存在 → exit 2（用法错）', () => {
  assert.equal(classify(['--kind', 'gate_red', '--text-file', path.join(here, 'decisions', 'nope.txt')]).code, 2);
});
