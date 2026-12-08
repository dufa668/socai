// progress.test.mjs — progress.mjs（write/check/render）的门
// 口径（entry decisions-log-progress）：write 原子改 feature_list.json 该 entry 的
// status/commit/finished_at（其余 entry 字节不变）；check 三条红（commit 无 finished_at /
// status 不在枚举 / passes:true 但 status≠passed）；render `#<wave> <id> <status> <commit8>` + 末行汇总。
// 全部用临时目录 + 合成 feature_list.json，绝不碰真仓账本。
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.join(here, '..');
const TOOL = path.join(root, '.claude/skills/socai/_runtime/progress.mjs');
const VALIDATOR = path.join(root, '.claude/skills/socai/_runtime/feature-list.mjs');
const TS_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(Z|[+-]\d{2}:\d{2})$/;

const ENTRY = (id, extra = {}) => ({
  id,
  title: `t-${id}`,
  steps: ['step'],
  test_cmd: 'node --test test-fixtures/nope.test.mjs',
  risk: 'low',
  passes: false,
  wave: 1,
  whitelist: [`src/${id}.mjs`], // 缺省互异白名单：过 feature-list validator 的同 wave 白名单不相交门
  ...extra,
});

/** tmp 仓：cwd=<dir>，账本 <dir>/.socai/<slug>/feature_list.json */
function mkRepo(t, entries, slug = 'demo') {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'progress-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const flPath = path.join(dir, '.socai', slug, 'feature_list.json');
  if (entries !== null) {
    mkdirSync(path.dirname(flPath), { recursive: true });
    writeFileSync(flPath, `${JSON.stringify(entries, null, 2)}\n`);
  }
  return {
    dir,
    flPath,
    run: (args) => R0(dir, args),
    write: (o) => {
      const args = ['write', '--slug', slug, '--feature', o.feature, '--status', o.status];
      if (o.commit !== undefined) args.push('--commit', o.commit);
      return { res: R0(dir, args), flPath };
    },
    validate: () => {
      const r = spawnSync('node', [VALIDATOR, '--table', flPath], { cwd: dir, encoding: 'utf8' });
      return r.status;
    },
  };
}

function R0(dir, args) {
  const r = spawnSync('node', [TOOL, ...args], { cwd: dir, encoding: 'utf8' });
  return { code: r.status, stdout: r.stdout ?? '', stderr: r.stderr ?? '' };
}

// ---------- write ----------

test('write passed --commit：status/commit/finished_at 齐且 passes 不动', (t) => {
  const R = mkRepo(t, [ENTRY('a'), ENTRY('b')]);
  const { res } = R.write({ feature: 'a', status: 'passed', commit: 'b098a21b3218d364393420a6ed9160283c45962f' });
  assert.equal(res.code, 0, `stderr: ${res.stderr}`);
  const list = JSON.parse(readFileSync(R.flPath, 'utf8'));
  assert.equal(list[0].status, 'passed');
  assert.equal(list[0].commit, 'b098a21b3218d364393420a6ed9160283c45962f');
  assert.match(list[0].finished_at, TS_RE);
  assert.equal(list[0].passes, false, 'passes 是 flip 的事，progress 不碰（I8 单写者）');
  assert.equal(list[1].status, undefined);
});

test('write running：不写 finished_at；后续写 passed 才盖 finished_at', (t) => {
  const R = mkRepo(t, [ENTRY('a')]);
  assert.equal(R.write({ feature: 'a', status: 'running' }).res.code, 0);
  let e = JSON.parse(readFileSync(R.flPath, 'utf8'))[0];
  assert.equal(e.status, 'running');
  assert.equal(e.finished_at, undefined);
  assert.equal(R.write({ feature: 'a', status: 'passed', commit: 'abcdef1234567890' }).res.code, 0);
  e = JSON.parse(readFileSync(R.flPath, 'utf8'))[0];
  assert.match(e.finished_at, TS_RE);
  assert.equal(e.commit, 'abcdef1234567890');
});

test('write stopped/aborted：盖 finished_at（无 commit 也行）', (t) => {
  const R = mkRepo(t, [ENTRY('a')]);
  assert.equal(R.write({ feature: 'a', status: 'aborted' }).res.code, 0);
  const e = JSON.parse(readFileSync(R.flPath, 'utf8'))[0];
  assert.equal(e.status, 'aborted');
  assert.match(e.finished_at, TS_RE);
});

test('write：其余 entry 字节不变（逐 entry 序列化比对）', (t) => {
  const entries = [ENTRY('a'), ENTRY('b', { wave: 2, whitelist: ['x/y.mjs'], risk: 'high', spec_sync: { exempt: 'tooling' } }), ENTRY('c')];
  const R = mkRepo(t, entries);
  const before = JSON.parse(readFileSync(R.flPath, 'utf8')).map((e) => JSON.stringify(e));
  assert.equal(R.write({ feature: 'a', status: 'passed', commit: 'b098a21b3218d364393420a6ed9160283c45962f' }).res.code, 0);
  const after = JSON.parse(readFileSync(R.flPath, 'utf8')).map((e) => JSON.stringify(e));
  assert.equal(after.length, before.length);
  assert.equal(after[1], before[1], 'entry b 字节级不变');
  assert.equal(after[2], before[2], 'entry c 字节级不变');
});

test('write 后账本仍过 feature-list validator（--table 口径）', (t) => {
  const entries = [ENTRY('a'), ENTRY('b')];
  const R = mkRepo(t, entries);
  R.write({ feature: 'b', status: 'stopped' });
  assert.equal(R.validate(), 0, 'progress 写完的账本必须仍是合法 feature_list');
});

test('write 用法错：缺 --status / 非法枚举 / commit 非 sha / entry 不在 / 账本缺 → exit 2', (t) => {
  const R = mkRepo(t, [ENTRY('a')]);
  assert.equal(R.run(['write', '--slug', 'demo', '--feature', 'a']).code, 2);
  assert.equal(R.run(['write', '--slug', 'demo', '--feature', 'a', '--status', 'done']).code, 2);
  assert.equal(R.run(['write', '--slug', 'demo', '--feature', 'a', '--status', 'passed', '--commit', 'nope']).code, 2);
  assert.equal(R.run(['write', '--slug', 'demo', '--feature', 'ghost', '--status', 'passed']).code, 2);
  const R2 = mkRepo(t, null);
  assert.equal(R2.run(['write', '--slug', 'demo', '--feature', 'a', '--status', 'passed']).code, 2);
  assert.equal(existsSync(R2.flPath), false, '账本缺失不得被凭空创建');
});

// ---------- check ----------

test('check：干净账本（无 status/commit）exit 0', (t) => {
  const R = mkRepo(t, [ENTRY('a'), ENTRY('b')]);
  const r = R.run(['check', '--slug', 'demo']);
  assert.equal(r.code, 0, `stderr: ${r.stderr}`);
  assert.match(r.stdout, /2/);
});

test('check 三条红：commit 无 finished_at / status 不在枚举 / passes:true 但 status≠passed', (t) => {
  const R = mkRepo(t, [
    ENTRY('r1', { commit: 'b098a21b3218d364393420a6ed9160283c45962f' }), // flip 过但 progress 没写 → 红①
    ENTRY('r2', { status: 'doneness' }), // 红②
    ENTRY('r3', { passes: true, status: 'aborted' }), // 红③
    ENTRY('ok1', { status: 'passed', passes: true, commit: 'abcdef1234567890', finished_at: '2026-12-08T12:00:00Z' }),
    ENTRY('ok2', { status: 'running' }),
  ]);
  const r = R.run(['check', '--slug', 'demo']);
  assert.equal(r.code, 1);
  assert.match(r.stderr, /r1/);
  assert.match(r.stderr, /r2/);
  assert.match(r.stderr, /r3/);
  assert.doesNotMatch(r.stderr, /ok1|ok2/);
});

test('check：status=passed 但 passes 未翻 不在红清单（entry 只列三条，不越权加第四条）', (t) => {
  const R = mkRepo(t, [ENTRY('a', { status: 'passed', finished_at: '2026-12-08T12:00:00Z' })]);
  assert.equal(R.run(['check', '--slug', 'demo']).code, 0);
});

test('check：账本缺 / 坏 JSON → exit 2', (t) => {
  const R = mkRepo(t, null);
  assert.equal(R.run(['check', '--slug', 'demo']).code, 2);
  const dir = mkdtempSync(path.join(os.tmpdir(), 'progress-bad-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(path.join(dir, '.socai', 'demo'), { recursive: true });
  writeFileSync(path.join(dir, '.socai', 'demo', 'feature_list.json'), '{oops');
  const r = spawnSync('node', [TOOL, 'check', '--slug', 'demo'], { cwd: dir, encoding: 'utf8' });
  assert.equal(r.status, 2);
});

// ---------- render ----------

test('render：一行一条 #<wave> <id> <status> <commit8> + 末行汇总', (t) => {
  const R = mkRepo(t, [
    ENTRY('a', { status: 'passed', passes: true, commit: 'b098a21b3218d364393420a6ed9160283c45962f', finished_at: '2026-12-08T12:00:00Z' }),
    ENTRY('b', { status: 'running' }),
    ENTRY('c', { wave: 2 }),
  ]);
  const r = R.run(['render', '--slug', 'demo']);
  assert.equal(r.code, 0, `stderr: ${r.stderr}`);
  const lines = r.stdout.trim().split('\n');
  assert.equal(lines.length, 4, `实得:\n${r.stdout}`);
  assert.equal(lines[0], '#1 a passed b098a21b');
  assert.equal(lines[1], '#1 b running -');
  assert.equal(lines[2], '#2 c - -');
  assert.match(lines[3], /total=3/);
  assert.match(lines[3], /passed=1/);
  assert.match(lines[3], /running=1/);
  assert.match(lines[3], /pending=1/);
});

test('render：账本缺 → exit 2', (t) => {
  const R = mkRepo(t, null);
  assert.equal(R.run(['render', '--slug', 'demo']).code, 2);
});

test('用法错：无参/未知子命令 → exit 2', (t) => {
  const R = mkRepo(t, [ENTRY('a')]);
  assert.equal(R.run([]).code, 2);
  assert.equal(R.run(['frobnicate', '--slug', 'demo']).code, 2);
});
