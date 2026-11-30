import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync, mkdirSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

const here = path.dirname(fileURLToPath(import.meta.url));
const SCRIPT = path.join(here, '../.claude/skills/socai/_runtime/run-log.sh');

function run(args, env) {
  return execFileSync('bash', [SCRIPT, ...args], {
    encoding: 'utf8',
    env: { ...process.env, ...env },
  });
}

test('run-log: start writes jsonl + current pointer; event/snapshot/finish append', () => {
  const root = mkdtempSync(path.join(tmpdir(), 'socai-run-log-'));
  const env = { SOCAI_LOG_ROOT: root };
  const id = run(
    [
      'start',
      '--slug',
      'demo-slug',
      '--mode',
      'auto',
      '--executor',
      'cursor-host',
      '--goal',
      'delete opencode',
    ],
    env
  ).trim();
  assert.match(id, /T\d{6}Z-demo-slug$/);
  assert.equal(readFileSync(path.join(root, 'current', 'demo-slug'), 'utf8').trim(), id);

  const lines1 = readFileSync(path.join(root, 'runs', `${id}.jsonl`), 'utf8')
    .trim()
    .split('\n');
  assert.equal(lines1.length, 1);
  const start = JSON.parse(lines1[0]);
  assert.equal(start.type, 'run_start');
  assert.equal(start.slug, 'demo-slug');
  assert.equal(start.mode, 'auto');
  assert.equal(start.executor, 'cursor-host');

  run(
    ['event', '--slug', 'demo-slug', '--type', 'gate', '--batch', '1', '--json', '{"exit":0,"gate":"hack-count"}'],
    env
  );

  const from = path.join(root, 'fake-socai');
  mkdirSync(from);
  writeFileSync(path.join(from, '00-master.md'), '# master\n');
  writeFileSync(path.join(from, '01-foo.spec.md'), '# spec\n');
  writeFileSync(path.join(from, 'batch-1.prompt.md'), '# prompt\n');
  run(['snapshot-plans', '--slug', 'demo-slug', '--from', from], env);
  assert.ok(existsSync(path.join(root, 'snapshots', id, 'plans', '00-master.md')));
  assert.ok(existsSync(path.join(root, 'snapshots', id, 'plans', 'batch-1.prompt.md')));

  run(['event', '--run-id', id, '--type', 'note', '--key', 'gate=hack-count'], env);

  run(['finish', '--run-id', id, '--status', 'done', '--json', '{"distill":"skipped_clean"}'], env);
  assert.equal(existsSync(path.join(root, 'current', 'demo-slug')), false);
  const lines = readFileSync(path.join(root, 'runs', `${id}.jsonl`), 'utf8')
    .trim()
    .split('\n')
    .map((l) => JSON.parse(l));
  assert.equal(lines.at(-1).type, 'run_finish');
  assert.equal(lines.at(-1).status, 'done');
  assert.equal(lines.at(-1).distill, 'skipped_clean', 'finish --json 必带 distill 键，落进 run_finish 事件');
  assert.equal(lines.some((e) => e.type === 'gate' && e.batch === '1'), true);
  assert.equal(lines.some((e) => e.type === 'plan_snapshot' && e.files === 3), true);
  assert.equal(lines.some((e) => e.type === 'note' && e.gate === 'hack-count'), true);
});

test('run-log: snapshot-plans 含 B6 initializer 三类新文件（feature_list*.json / init.sh / repo-notes.md）→ 计数 +3', () => {
  const root = mkdtempSync(path.join(tmpdir(), 'socai-run-log-b6-'));
  const env = { SOCAI_LOG_ROOT: root };
  const id = run(['start', '--slug', 'b6-snap'], env).trim();
  const from = path.join(root, 'fake-socai-b6');
  mkdirSync(from);
  const files = ['goal.md', 'feature_list.json', 'feature_list.orig.json', 'init.sh', 'repo-notes.md'];
  for (const f of files) writeFileSync(path.join(from, f), '# x\n');
  writeFileSync(path.join(from, 'NOT-SNAPPED.txt'), 'skip\n');
  run(['snapshot-plans', '--slug', 'b6-snap', '--from', from], env);
  const dest = path.join(root, 'snapshots', id, 'plans');
  for (const f of files) {
    assert.ok(existsSync(path.join(dest, f)), `snapshot 应含 ${f}`);
  }
  assert.equal(existsSync(path.join(dest, 'NOT-SNAPPED.txt')), false, '白名单外文件不拷');
  const snap = readFileSync(path.join(root, 'runs', `${id}.jsonl`), 'utf8')
    .trim()
    .split('\n')
    .map((l) => JSON.parse(l))
    .find((e) => e.type === 'plan_snapshot');
  assert.equal(snap.files, 5, 'goal + feature_list 两份 + init.sh + repo-notes = 5');
});

test('run-log finish 守卫: 红 gate 其后同批无 pass → exit 1 refuse；同批补 pass 放行；--force 放行；缺 distill 键 → exit 1', () => {
  const root = mkdtempSync(path.join(tmpdir(), 'socai-run-log-guard-'));
  const env = { SOCAI_LOG_ROOT: root };

  // A: done 且有红 gate（其后同批无 pass）→ exit 1，指针不清、run_finish 不落
  const id1 = run(['start', '--slug', 'guard1'], env).trim();
  run(['event', '--slug', 'guard1', '--type', 'gate', '--json', '{"exit":1,"feature":"f1","head":"deadbee"}'], env);
  assert.throws(
    () => run(['finish', '--slug', 'guard1', '--status', 'done', '--json', '{"distill":"skipped_clean"}'], env),
    (e) => {
      assert.equal(e.status, 1, '红 gate 未清 → exit 1（不是用法错 exit 2）');
      assert.match(e.stderr, /refuse: unresolved red gate/);
      assert.match(e.stderr, /f1/);
      return true;
    },
    '红 gate 须拒',
  );
  assert.equal(existsSync(path.join(root, 'current', 'guard1')), true, 'refuse 后指针保留（run 未 finish）');
  assert.equal(
    readFileSync(path.join(root, 'runs', `${id1}.jsonl`), 'utf8').trim().split('\n').at(-1).includes('run_finish'),
    false,
    'refuse 不写 run_finish 事件',
  );

  // --force 放行
  run(['finish', '--slug', 'guard1', '--status', 'done', '--json', '{"distill":"forced"}', '--force'], env);
  assert.equal(existsSync(path.join(root, 'current', 'guard1')), false, '--force 收口清指针');
  assert.equal(
    JSON.parse(readFileSync(path.join(root, 'runs', `${id1}.jsonl`), 'utf8').trim().split('\n').at(-1)).distill,
    'forced',
  );

  // B: 红 gate 之后同批有 pass → 放行
  run(['start', '--slug', 'guard2'], env);
  run(['event', '--slug', 'guard2', '--type', 'gate', '--json', '{"exit":1,"feature":"f1"}'], env);
  run(['event', '--slug', 'guard2', '--type', 'gate', '--json', '{"exit":0,"feature":"f1"}'], env);
  run(['finish', '--slug', 'guard2', '--status', 'done', '--json', '{"distill":"skipped_clean"}'], env);
  assert.equal(existsSync(path.join(root, 'current', 'guard2')), false);

  // C: 缺 distill 键 → exit 1（不传 --json 与 '{}' 都算缺；blocked 也查）
  run(['start', '--slug', 'guard3'], env);
  assert.throws(
    () => run(['finish', '--slug', 'guard3', '--status', 'done'], env),
    (e) => {
      assert.equal(e.status, 1);
      assert.match(e.stderr, /缺 distill/);
      return true;
    },
    '无 --json 须拒',
  );
  assert.throws(
    () => run(['finish', '--slug', 'guard3', '--status', 'blocked', '--reason', 'x', '--json', '{}'], env),
    (e) => {
      assert.equal(e.status, 1);
      assert.match(e.stderr, /缺 distill/);
      return true;
    },
    "blocked 且 --json '{}' 缺 distill 键须拒",
  );

  // D: 合法 blocked（带 distill）→ 收口
  run(['finish', '--slug', 'guard3', '--status', 'blocked', '--reason', 'x', '--json', '{"distill":"skipped"}'], env);
  assert.equal(existsSync(path.join(root, 'current', 'guard3')), false);
});
