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

// --- direction-first-slim B3: spike 子命令（结案 1 行 → spikes.jsonl，不碰 runs/ 与 current/） ---

test('run-log spike 合法: 写 spikes.jsonl 1 行（type/outcome/duration/slug/ts）且不污染 runs/ 与 current/', () => {
  const root = mkdtempSync(path.join(tmpdir(), 'socai-run-log-spike-'));
  const env = { SOCAI_LOG_ROOT: root };
  run(['spike', '--slug', 's1', '--hypothesis', 'h', '--outcome', 'kill', '--duration-min', '15'], env);
  const lines = readFileSync(path.join(root, 'spikes.jsonl'), 'utf8').trim().split('\n');
  assert.equal(lines.length, 1, 'spike 只追加 1 行');
  const e = JSON.parse(lines[0]);
  assert.equal(e.type, 'spike');
  assert.equal(e.outcome, 'kill');
  assert.equal(e.duration_min, 15);
  assert.equal(e.slug, 's1');
  assert.equal(e.hypothesis, 'h');
  assert.match(e.ts, /Z$/, 'ts 必须是 UTC ISO');
  assert.equal(existsSync(path.join(root, 'current', 's1')), false, 'spike 不写 current 指针');
  assert.equal(existsSync(path.join(root, 'runs')), false, 'spike 不写 runs/');
});

test('run-log spike 非法 outcome: exit 2 且 spikes.jsonl 不新增行', () => {
  const root = mkdtempSync(path.join(tmpdir(), 'socai-run-log-spike-outcome-'));
  const env = { SOCAI_LOG_ROOT: root };
  run(['spike', '--slug', 's0', '--hypothesis', 'h', '--outcome', 'go'], env);
  const before = readFileSync(path.join(root, 'spikes.jsonl'), 'utf8').trim().split('\n').length;
  assert.throws(
    () => run(['spike', '--slug', 's2', '--hypothesis', 'h', '--outcome', 'bogus'], env),
    (e) => {
      assert.equal(e.status, 2, '非法 outcome 须 exit 2（用法错）');
      assert.match(e.stderr, /bad outcome/);
      return true;
    },
    '非法 outcome 须拒',
  );
  const after = readFileSync(path.join(root, 'spikes.jsonl'), 'utf8').trim().split('\n').length;
  assert.equal(after, before, '非法 outcome 不得追加行');
});

test('run-log spike 缺 --slug: exit 2 不写文件', () => {
  const root = mkdtempSync(path.join(tmpdir(), 'socai-run-log-spike-noslug-'));
  const env = { SOCAI_LOG_ROOT: root };
  assert.throws(
    () => run(['spike', '--hypothesis', 'h', '--outcome', 'go'], env),
    (e) => {
      assert.equal(e.status, 2);
      assert.match(e.stderr, /needs --slug/);
      return true;
    },
    '缺 --slug 须 exit 2',
  );
  assert.equal(existsSync(path.join(root, 'spikes.jsonl')), false, '拒后不得写文件');
});

test('run-log spike --json 校验旁路: 覆盖已校验字段 → exit 2 且不新增行（防 bogus 污染漏斗）', () => {
  const root = mkdtempSync(path.join(tmpdir(), 'socai-run-log-spike-json-'));
  const env = { SOCAI_LOG_ROOT: root };
  run(['spike', '--slug', 's8', '--hypothesis', 'h', '--outcome', 'go'], env);
  const before = readFileSync(path.join(root, 'spikes.jsonl'), 'utf8').trim().split('\n').length;
  assert.throws(
    () =>
      run(
        [
          'spike',
          '--slug',
          's9',
          '--hypothesis',
          'h',
          '--outcome',
          'go',
          '--json',
          '{"outcome":"bogus","ts":"1970-01-01T00:00:00Z","type":"run_finish"}',
        ],
        env,
      ),
    (e) => {
      assert.equal(e.status, 2, '--json 覆盖已校验字段须 exit 2（写之前拒）');
      assert.match(e.stderr, /不能覆盖已校验字段/);
      return true;
    },
    '--json 校验旁路须拒',
  );
  const after = readFileSync(path.join(root, 'spikes.jsonl'), 'utf8').trim().split('\n').length;
  assert.equal(after, before, '旁路尝试不得新增行（exit 2 在写之前）');
  const last = JSON.parse(readFileSync(path.join(root, 'spikes.jsonl'), 'utf8').trim().split('\n').at(-1));
  assert.notEqual(last.outcome, 'bogus', '落盘行 outcome 不得是旁路注入值');
  assert.notEqual(last.type, 'run_finish', '落盘行 type 不得被旁路改写');

  // 非法 JSON 同样 exit 2 不写
  assert.throws(
    () => run(['spike', '--slug', 's9', '--hypothesis', 'h', '--outcome', 'go', '--json', 'not-json'], env),
    (e) => {
      assert.equal(e.status, 2);
      assert.match(e.stderr, /不是合法 JSON/);
      return true;
    },
    '非法 --json 须 exit 2',
  );
  assert.equal(readFileSync(path.join(root, 'spikes.jsonl'), 'utf8').trim().split('\n').length, before, '非法 JSON 不得新增行');
});

test('run-log spike --json 非冲突键透传: src=test 落盘且 canonical 不被覆盖', () => {
  const root = mkdtempSync(path.join(tmpdir(), 'socai-run-log-spike-json-ok-'));
  const env = { SOCAI_LOG_ROOT: root };
  run(
    ['spike', '--slug', 'sm1', '--hypothesis', 'h', '--outcome', 'kill', '--duration-min', '5', '--json', '{"src":"test"}'],
    env,
  );
  const e = JSON.parse(readFileSync(path.join(root, 'spikes.jsonl'), 'utf8').trim());
  assert.equal(e.type, 'spike');
  assert.equal(e.outcome, 'kill');
  assert.equal(e.duration_min, 5);
  assert.equal(e.src, 'test', '--json 附加键透传落盘');
  assert.match(e.ts, /Z$/, 'canonical ts 不被 --json 覆盖');
});

test('run-log spike 非法 --duration-min: abc / -5 → exit 2 不写', () => {
  const root = mkdtempSync(path.join(tmpdir(), 'socai-run-log-spike-dur-'));
  const env = { SOCAI_LOG_ROOT: root };
  for (const bad of ['abc', '-5']) {
    assert.throws(
      () => run(['spike', '--slug', 's3', '--hypothesis', 'h', '--outcome', 'kill', '--duration-min', bad], env),
      (e) => {
        assert.equal(e.status, 2, `--duration-min ${bad} 须 exit 2（用法错）`);
        assert.match(e.stderr, /duration-min/);
        return true;
      },
      `--duration-min ${bad} 须拒`,
    );
  }
  assert.equal(existsSync(path.join(root, 'spikes.jsonl')), false, '拒后不得写文件');
});

test('run-log spike 缺 --hypothesis: exit 2 不写文件', () => {
  const root = mkdtempSync(path.join(tmpdir(), 'socai-run-log-spike-nohyp-'));
  const env = { SOCAI_LOG_ROOT: root };
  assert.throws(
    () => run(['spike', '--slug', 's4', '--outcome', 'go'], env),
    (e) => {
      assert.equal(e.status, 2);
      assert.match(e.stderr, /needs --hypothesis/);
      return true;
    },
    '缺 --hypothesis 须 exit 2',
  );
  assert.equal(existsSync(path.join(root, 'spikes.jsonl')), false, '拒后不得写文件');
});
