// socai-batch-doctor.test.mjs — `doctor` 子命令：五件套六检查（只读、stdout 单行 JSON、不 spawn）
// 跑法：node --test test-fixtures/socai-batch-doctor.test.mjs
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.join(here, '..');
const BATCH = path.join(root, 'socai-batch.mjs');
const VALID_LIST = JSON.parse(readFileSync(path.join(here, 'feature-list', 'valid.json'), 'utf8'));

function mkTmp(prefix) {
  return mkdtempSync(path.join(tmpdir(), prefix));
}

/** 目录快照（相对路径 + 大小），验「不写任何文件」。 */
function snapDir(d) {
  if (!existsSync(d)) return null;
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

/**
 * 造 .socai/demo/ 五件套 fixture（默认全绿：合法 list + 同内容 orig + 0755 init.sh
 * + 5 行 repo-notes + 无批次表的 master）。出参 cwd / dir / fakeHome。
 */
function mkFixture(t, { list, orig, initMode = 0o755, notesLines = 5, master, extra = {} } = {}) {
  const cwd = mkTmp('socai-doctor-cwd-');
  const fakeHome = mkTmp('socai-doctor-home-');
  t.after(() => {
    rmSync(cwd, { recursive: true, force: true });
    rmSync(fakeHome, { recursive: true, force: true });
  });
  const dir = path.join(cwd, '.socai', 'demo');
  mkdirSync(dir, { recursive: true });
  const effList = list ?? VALID_LIST;
  writeFileSync(path.join(dir, 'feature_list.json'), JSON.stringify(effList, null, 2));
  writeFileSync(path.join(dir, 'feature_list.orig.json'), JSON.stringify(orig ?? effList, null, 2));
  writeFileSync(path.join(dir, 'init.sh'), '#!/bin/sh\necho ok\n');
  chmodSync(path.join(dir, 'init.sh'), initMode);
  writeFileSync(path.join(dir, 'repo-notes.md'), `${Array.from({ length: notesLines }, (_, i) => `- note ${i + 1}`).join('\n')}\n`);
  writeFileSync(path.join(dir, '00-master.md'), master ?? '# demo — master\n\n## scaffold\n\n目标：冒烟。\n');
  for (const [name, content] of Object.entries(extra)) writeFileSync(path.join(dir, name), content);
  return { cwd, dir, fakeHome };
}

function runDoctor(args, { cwd, env = {} } = {}) {
  return spawnSync(process.execPath, [BATCH, 'doctor', ...args], {
    cwd,
    encoding: 'utf8',
    env: { ...process.env, SOCAI_HOME: env.SOCAI_HOME, ...env },
    timeout: 60_000,
    maxBuffer: 4 * 1024 * 1024,
  });
}

/** 单行 JSON 断言：stdout 恰一行且可 parse（writeJson 契约）。 */
function parseSingleLineJson(r) {
  const lines = r.stdout.split('\n');
  assert.equal(lines[lines.length - 1], '', 'stdout 以换行收尾');
  assert.equal(lines.length, 2, `stdout 恰一行 JSON，实际 ${lines.length - 1} 行`);
  return JSON.parse(lines[0]);
}

test('doctor: 五件套齐全且合法 → ok:true、零 issue、exit 0，且不写任何文件', (t) => {
  const fx = mkFixture(t);
  const before = snapDir(fx.cwd);
  const r = runDoctor(['--slug', 'demo', '--cwd', fx.cwd], { cwd: fx.cwd, env: { SOCAI_HOME: fx.fakeHome } });
  assert.equal(r.status, 0, `stderr: ${r.stderr}`);
  const j = parseSingleLineJson(r);
  assert.deepEqual(j, { ok: true, issues: [] });
  assert.equal(snapDir(fx.cwd), before, 'cwd 目录快照不变（不写文件）');
  assert.equal(existsSync(path.join(fx.fakeHome, 'logs')), false, '不记 run-log（SOCAI_HOME/logs 不出现）');
});

test('doctor: executor 翻 passes / 填 commit 不算 tamper（tamperDiff 本就忽略这两字段）', (t) => {
  const flipped = VALID_LIST.map((e, i) => (i === 0 ? { ...e, passes: true, commit: 'abc1234' } : e));
  const fx = mkFixture(t, { list: flipped });
  const r = runDoctor(['--slug', 'demo', '--cwd', fx.cwd], { cwd: fx.cwd });
  assert.equal(r.status, 0, `stderr: ${r.stderr}`);
  assert.deepEqual(parseSingleLineJson(r), { ok: true, issues: [] });
});

test('doctor: 缺 init.sh → DOCTOR_MISSING:init.sh、exit 1', (t) => {
  const fx = mkFixture(t);
  rmSync(path.join(fx.dir, 'init.sh'));
  const r = runDoctor(['--slug', 'demo', '--cwd', fx.cwd], { cwd: fx.cwd });
  assert.equal(r.status, 1);
  const j = parseSingleLineJson(r);
  assert.equal(j.ok, false);
  assert.ok(j.issues.some((i) => i.code === 'DOCTOR_MISSING:init.sh' && i.file === 'init.sh'), JSON.stringify(j.issues));
});

test('doctor: feature_list.json 重复 id → DOCTOR_INVALID_LIST（detail 列 errors）', (t) => {
  const dup = JSON.parse(readFileSync(path.join(here, 'feature-list', 'duplicate-id.json'), 'utf8'));
  const fx = mkFixture(t, { list: dup });
  const r = runDoctor(['--slug', 'demo', '--cwd', fx.cwd], { cwd: fx.cwd });
  assert.equal(r.status, 1);
  const j = parseSingleLineJson(r);
  const hit = j.issues.find((i) => i.code === 'DOCTOR_INVALID_LIST');
  assert.ok(hit, JSON.stringify(j.issues));
  assert.equal(hit.file, 'feature_list.json');
  assert.match(hit.detail, /重复 id/);
});

test('doctor: orig 与当前 list 的 steps 不同 → DOCTOR_TAMPERED', (t) => {
  const tampered = JSON.parse(JSON.stringify(VALID_LIST));
  tampered[0].steps = ['被偷换的步骤'];
  const fx = mkFixture(t, { list: tampered, orig: VALID_LIST });
  const r = runDoctor(['--slug', 'demo', '--cwd', fx.cwd], { cwd: fx.cwd });
  assert.equal(r.status, 1);
  const j = parseSingleLineJson(r);
  const hit = j.issues.find((i) => i.code === 'DOCTOR_TAMPERED');
  assert.ok(hit, JSON.stringify(j.issues));
  assert.match(hit.detail, /scaffold\.steps/);
});

test('doctor: repo-notes.md 151 行 → DOCTOR_REPO_NOTES_TOO_LONG:151（60→150 对齐 executor.md 契约，C4）', (t) => {
  const fx = mkFixture(t, { notesLines: 151 });
  const r = runDoctor(['--slug', 'demo', '--cwd', fx.cwd], { cwd: fx.cwd });
  assert.equal(r.status, 1);
  const j = parseSingleLineJson(r);
  const hit = j.issues.find((i) => i.code === 'DOCTOR_REPO_NOTES_TOO_LONG:151' && i.file === 'repo-notes.md');
  assert.ok(hit, JSON.stringify(j.issues));
  assert.match(hit.detail, /软性建议/, 'detail 注明 ≤60 行为软性建议');
});

test('doctor: repo-notes.md 61/150 行不再超限（C4 上限 150，≤60 降为软性建议）', (t) => {
  for (const n of [61, 150]) {
    const fx = mkFixture(t, { notesLines: n });
    const r = runDoctor(['--slug', 'demo', '--cwd', fx.cwd], { cwd: fx.cwd });
    assert.equal(r.status, 0, `${n} 行不应超限: ${r.stderr}`);
    assert.deepEqual(parseSingleLineJson(r), { ok: true, issues: [] });
  }
});

test('doctor: 00-master.md 混入批次表 → DOCTOR_MASTER_HAS_BATCH_TABLE', (t) => {
  const fx = mkFixture(t, { master: '# demo\n\n| 批次 | 主题 | 状态 |\n|---|---|---|\n| 1 | x | done |\n' });
  const r = runDoctor(['--slug', 'demo', '--cwd', fx.cwd], { cwd: fx.cwd });
  assert.equal(r.status, 1);
  const j = parseSingleLineJson(r);
  assert.ok(j.issues.some((i) => i.code === 'DOCTOR_MASTER_HAS_BATCH_TABLE' && i.file === '00-master.md'), JSON.stringify(j.issues));
});

test('doctor: 00-master.md 小写/大写 batch 精确单元格表头都抓 → DOCTOR_MASTER_HAS_BATCH_TABLE', (t) => {
  const fx = mkFixture(t, { master: '# demo\n\n| batch | x |\n| Batch | 主题 |\n' });
  const r = runDoctor(['--slug', 'demo', '--cwd', fx.cwd], { cwd: fx.cwd });
  assert.equal(r.status, 1);
  const j = parseSingleLineJson(r);
  assert.ok(j.issues.some((i) => i.code === 'DOCTOR_MASTER_HAS_BATCH_TABLE' && i.file === '00-master.md'), JSON.stringify(j.issues));
});

test('doctor: 00-master.md 参数表（首列 Batch size）不误伤 → ok（C4 正则收紧为精确单元格）', (t) => {
  const fx = mkFixture(t, { master: '# demo\n\n| Batch size | 32 |\n| Max files | 8 |\n' });
  const r = runDoctor(['--slug', 'demo', '--cwd', fx.cwd], { cwd: fx.cwd });
  assert.equal(r.status, 0, `stderr: ${r.stderr}`);
  assert.deepEqual(parseSingleLineJson(r), { ok: true, issues: [] });
});

test('doctor: init.sh 0644 无 x 位 → DOCTOR_INIT_NOT_EXEC', (t) => {
  const fx = mkFixture(t, { initMode: 0o644 });
  const r = runDoctor(['--slug', 'demo', '--cwd', fx.cwd], { cwd: fx.cwd });
  assert.equal(r.status, 1);
  const j = parseSingleLineJson(r);
  assert.ok(j.issues.some((i) => i.code === 'DOCTOR_INIT_NOT_EXEC' && i.file === 'init.sh'), JSON.stringify(j.issues));
});

test('doctor: 多问题并存 → issue 全收且顺序确定（缺件/超行/批次表）', (t) => {
  const fx = mkFixture(t, { notesLines: 151, master: '| 批次 | 主题 |\n' });
  rmSync(path.join(fx.dir, 'init.sh'));
  const r = runDoctor(['--slug', 'demo', '--cwd', fx.cwd], { cwd: fx.cwd });
  assert.equal(r.status, 1);
  const j = parseSingleLineJson(r);
  assert.deepEqual(j.issues.map((i) => i.code), [
    'DOCTOR_MISSING:init.sh',
    'DOCTOR_REPO_NOTES_TOO_LONG:151',
    'DOCTOR_MASTER_HAS_BATCH_TABLE',
  ]);
});

test('doctor: 缺 --slug → exit 2 + stderr 用法（stdout 空）', (t) => {
  const fx = mkFixture(t);
  const r = runDoctor([], { cwd: fx.cwd });
  assert.equal(r.status, 2);
  assert.match(r.stderr, /用法/);
  assert.equal(r.stdout, '');
});

test('doctor: .socai/<slug>/ 目录不存在 → exit 2', (t) => {
  const fx = mkFixture(t);
  const r = runDoctor(['--slug', 'nope', '--cwd', fx.cwd], { cwd: fx.cwd });
  assert.equal(r.status, 2);
  assert.match(r.stderr, /用法/);
  assert.equal(r.stdout, '');
});
