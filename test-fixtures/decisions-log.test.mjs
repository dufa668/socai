// decisions-log.test.mjs — decisions-log.mjs（append/count/audit）的门
// 全部用临时目录 + 合成 decisions.log，绝不碰真仓 .socai/<slug>/decisions.log。
// 口径（entry decisions-log-progress）：JSONL；ts ISO 秒级；append 原子写 .tmp→rename；
// count 是 B3 countFixerEvents 的新数据源；audit 硬错 exit 1、unknown>20% 表覆盖不足 exit 2（警告不拦）。
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync, mkdirSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.join(here, '..');
const TOOL = path.join(root, '.claude/skills/socai/_runtime/decisions-log.mjs');
const TS_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(Z|[+-]\d{2}:\d{2})$/;

/** 每用例一个 tmp 仓：cwd=<dir>，日志落 <dir>/.socai/<slug>/decisions.log */
function mkRepo(t, slug = 'demo') {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'dlog-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const logPath = path.join(dir, '.socai', slug, 'decisions.log');
  return {
    dir,
    slug,
    logPath,
    run: (args) => {
      const r = spawnSync('node', [TOOL, ...args], { cwd: dir, encoding: 'utf8' });
      return { code: r.status, stdout: r.stdout ?? '', stderr: r.stderr ?? '' };
    },
  };
}

function readLines(logPath) {
  return readFileSync(logPath, 'utf8').split('\n').filter((l) => l.trim());
}

// ---------- append ----------

test('append：exit 0，一行合法 JSONL，ts 秒级 ISO，字段齐', (t) => {
  const R = mkRepo(t);
  const r = R.run(['append', '--slug', R.slug, '--situation', 'infra-fail-once', '--chose', 'retry-once',
    '--because', 'spawn 空转', '--alternates', 'stop-now,switch-backend', '--rollback', 'revert 单文件',
    '--feature', 'decisions-log-progress', '--event', 'infra']);
  assert.equal(r.code, 0, `stderr: ${r.stderr}`);
  assert.ok(existsSync(R.logPath), '日志应已创建（含 .socai/<slug>/ 目录）');
  const lines = readLines(R.logPath);
  assert.equal(lines.length, 1);
  const rec = JSON.parse(lines[0]);
  assert.match(rec.ts, TS_RE, `ts 须 ISO 秒级，实得 ${rec.ts}`);
  assert.equal(rec.situation, 'infra-fail-once');
  assert.equal(rec.chose, 'retry-once');
  assert.equal(rec.because, 'spawn 空转');
  assert.deepEqual(rec.alternates, ['stop-now', 'switch-backend']);
  assert.equal(rec.rollback, 'revert 单文件');
  assert.equal(rec.feature, 'decisions-log-progress');
  assert.equal(rec.event, 'infra');
});

test('append：缺省可选键 --alternates 为数组；未给 rollback/feature/event 不出现空串', (t) => {
  const R = mkRepo(t);
  assert.equal(R.run(['append', '--slug', R.slug, '--situation', 'unknown-fallback', '--chose', 'x', '--because', 'y']).code, 0);
  const rec = JSON.parse(readLines(R.logPath)[0]);
  assert.deepEqual(rec.alternates, []);
  assert.equal(rec.rollback, undefined);
  assert.equal(rec.feature, undefined);
  assert.equal(rec.event, undefined);
});

test('append：两次追加 = 2 行且无 .tmp 残留（原子写）', (t) => {
  const R = mkRepo(t);
  assert.equal(R.run(['append', '--slug', R.slug, '--situation', 'a', '--chose', 'x', '--because', 'y']).code, 0);
  assert.equal(R.run(['append', '--slug', R.slug, '--situation', 'b', '--chose', 'z', '--because', 'w']).code, 0);
  assert.equal(readLines(R.logPath).length, 2);
  const leftovers = readdirSync(path.dirname(R.logPath)).filter((f) => f.includes('.tmp'));
  assert.deepEqual(leftovers, [], `.tmp 残留: ${leftovers}`);
});

test('append 用法错：缺必填 / event 不在 6 种枚举 → exit 2 且不写文件', (t) => {
  const R = mkRepo(t);
  assert.equal(R.run(['append', '--slug', R.slug, '--situation', 'a', '--chose', 'x']).code, 2, '缺 --because');
  assert.equal(R.run(['append', '--slug', R.slug, '--situation', 'a', '--chose', 'x', '--because', 'y', '--event', 'chat']).code, 2);
  assert.equal(existsSync(R.logPath), false, '用法错不得落日志');
});

// ---------- 半文件 .tmp 不算行 ----------

test('半文件 .tmp 不算行：崩溃写者的 tmp 与真账并存 → 只按真账行计', (t) => {
  const R = mkRepo(t);
  mkdirSync(path.dirname(R.logPath), { recursive: true });
  writeFileSync(R.logPath, `${JSON.stringify({ ts: '2026-12-08T10:00:00Z', situation: 's', chose: 'x', because: 'y', feature: 'f1', event: 'gate' })}\n`);
  writeFileSync(`${R.logPath}.tmp.999.1`, '{"ts":"2026-12-08T10:00:00Z","situ'); // 半截（含 feature/event 形状的垃圾）
  writeFileSync(`${R.logPath}.tmp.999.2`, 'not json at all\n');
  const c = R.run(['count', '--slug', R.slug, '--feature', 'f1', '--event', 'gate']);
  assert.equal(c.code, 0);
  assert.equal(c.stdout.trim(), '1', '.tmp 半行不得计入');
  const a = R.run(['audit', '--slug', R.slug]);
  assert.equal(a.code, 0, `stderr: ${a.stderr}`);
  assert.match(a.stdout, /1 行/);
});

// ---------- count ----------

test('count：按 feature×event 精确计数，--situation 收窄', (t) => {
  const R = mkRepo(t);
  const mk = (feature, event, situation) => R.run(['append', '--slug', R.slug, '--situation', situation,
    '--chose', 'x', '--because', 'y', '--feature', feature, '--event', event]).code;
  assert.equal(mk('f1', 'gate', 'gate-red-real-regression'), 0);
  assert.equal(mk('f1', 'gate', 'gate-red-timeout-shape'), 0);
  assert.equal(mk('f1', 'review', 'review-blocker'), 0);
  assert.equal(mk('f2', 'gate', 'gate-red-real-regression'), 0);
  assert.equal(R.run(['count', '--slug', R.slug, '--feature', 'f1', '--event', 'gate']).stdout.trim(), '2');
  assert.equal(R.run(['count', '--slug', R.slug, '--feature', 'f1', '--event', 'review']).stdout.trim(), '1');
  assert.equal(R.run(['count', '--slug', R.slug, '--feature', 'f1', '--event', 'stall']).stdout.trim(), '0');
  assert.equal(
    R.run(['count', '--slug', R.slug, '--feature', 'f1', '--event', 'gate', '--situation', 'gate-red-timeout-shape']).stdout.trim(),
    '1',
  );
});

test('count：日志不存在 → 0（查询语义）；用法错 → exit 2', (t) => {
  const R = mkRepo(t);
  assert.equal(R.run(['count', '--slug', R.slug, '--feature', 'f1', '--event', 'gate']).stdout.trim(), '0');
  assert.equal(R.run(['count', '--slug', R.slug, '--feature', 'f1']).code, 2, '缺 --event');
});

// ---------- audit ----------

test('audit：全绿日志 exit 0 并报行数', (t) => {
  const R = mkRepo(t);
  R.run(['append', '--slug', R.slug, '--situation', 'a', '--chose', 'x', '--because', 'y']);
  R.run(['append', '--slug', R.slug, '--situation', 'b', '--chose', 'z', '--because', 'w']);
  const r = R.run(['audit', '--slug', R.slug]);
  assert.equal(r.code, 0, `stderr: ${r.stderr}`);
  assert.match(r.stdout, /2 行/);
  assert.match(r.stdout, /unknown=0/);
});

test('audit：非法 JSON 行 → exit 1（fail-loud）', (t) => {
  const R = mkRepo(t);
  mkdirSync(path.dirname(R.logPath), { recursive: true });
  writeFileSync(R.logPath, '{"ts":"2026-12-08T10:00:00Z"}\n{"broken\n');
  const r = R.run(['audit', '--slug', R.slug]);
  assert.equal(r.code, 1);
  assert.match(r.stderr, /E:/);
  assert.match(r.stderr, /2/); // 指到行号
});

test('audit：situation 空/缺 → exit 1', (t) => {
  const R = mkRepo(t);
  mkdirSync(path.dirname(R.logPath), { recursive: true });
  writeFileSync(R.logPath, `${JSON.stringify({ ts: '2026-12-08T10:00:00Z', chose: 'x' })}\n`);
  const r = R.run(['audit', '--slug', R.slug]);
  assert.equal(r.code, 1);
  assert.match(r.stderr, /situation/);
});

test('audit：unknown 占比 >20% → exit 2（表覆盖不足，警告不拦）', (t) => {
  const R = mkRepo(t);
  mkdirSync(path.dirname(R.logPath), { recursive: true });
  const row = (situation) => `${JSON.stringify({ ts: '2026-12-08T10:00:00Z', situation, chose: 'x', because: 'y' })}\n`;
  writeFileSync(R.logPath, row('unknown-fallback') + row('unknown-fallback') + row('unknown-fallback') + row('gate-red-real-regression'));
  const r = R.run(['audit', '--slug', R.slug]);
  assert.equal(r.code, 2, `stdout: ${r.stdout} stderr: ${r.stderr}`);
  assert.match(r.stderr + r.stdout, /unknown/);
});

test('audit：unknown 占比恰好 20%（1/5）→ exit 0（≤ 边界）', (t) => {
  const R = mkRepo(t);
  mkdirSync(path.dirname(R.logPath), { recursive: true });
  const row = (situation) => `${JSON.stringify({ ts: '2026-12-08T10:00:00Z', situation, chose: 'x', because: 'y' })}\n`;
  writeFileSync(R.logPath, row('unknown-fallback') + row('a') + row('b') + row('c') + row('d'));
  assert.equal(R.run(['audit', '--slug', R.slug]).code, 0);
});

test('audit：日志不存在 → exit 1（fail-loud，I-2 每分叉必有账）', (t) => {
  const R = mkRepo(t);
  const r = R.run(['audit', '--slug', R.slug]);
  assert.equal(r.code, 1);
  assert.match(r.stderr, /不存在|读不到/);
});

test('audit：unknown situation id 以决策表为准（default.json trigger.kind=unknown），非裸字串比对', (t) => {
  // 改表里 unknown situation 的 id（变异）→ audit 必须跟着新 id 走
  const dir = mkdtempSync(path.join(os.tmpdir(), 'dlog-tbl-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const table = JSON.parse(readFileSync(path.join(root, '.claude/skills/socai/_runtime/decisions.default.json'), 'utf8'));
  const u = table.situations.find((s) => s.trigger.kind === 'unknown');
  const oldId = u.id;
  u.id = 'mutated-fallback';
  const tablePath = path.join(dir, 'decisions.json');
  writeFileSync(tablePath, JSON.stringify(table, null, 2));
  const logDir = path.join(dir, '.socai', 'demo');
  mkdirSync(logDir, { recursive: true });
  const row = (situation) => `${JSON.stringify({ ts: '2026-12-08T10:00:00Z', situation, chose: 'x', because: 'y' })}\n`;
  writeFileSync(path.join(logDir, 'decisions.log'), row('mutated-fallback') + row('mutated-fallback') + row('a'));
  const r = spawnSync('node', [TOOL, 'audit', '--slug', 'demo', '--table', tablePath], { cwd: dir, encoding: 'utf8' });
  assert.equal(r.status, 2, `变异后 unknown id 仍按旧字串比对就抓不到（旧 id=${oldId}）`);
  assert.match(`${r.stdout}${r.stderr}`, /unknown/);
});

// ---------- 闭环 ----------

test('闭环：append→count→audit 与既有 orchestrator 手写行兼容（无 feature/event 键的行不计入 count）', (t) => {
  const R = mkRepo(t);
  mkdirSync(path.dirname(R.logPath), { recursive: true });
  // 真 .socai/native-auto/decisions.log 里 orchestrator 手写行的形状（choice/basis 键，无 feature/event）
  const legacy = `${JSON.stringify({ ts: '2026-12-08T20:40:00+08:00', situation: 'unknown-fallback', kind: 'orchestrator_takeover', choice: 'x', basis: 'y', rollback: '分支级' })}\n`;
  writeFileSync(R.logPath, legacy);
  assert.equal(R.run(['count', '--slug', R.slug, '--feature', 'f1', '--event', 'gate']).stdout.trim(), '0', '无 event 键 → 不命中任何查询');
  const a = R.run(['audit', '--slug', R.slug]);
  assert.equal(a.code, 2, `1/1 unknown → 表覆盖不足警告，stdout: ${a.stdout}`);
});
