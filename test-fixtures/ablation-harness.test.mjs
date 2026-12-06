// 消融 harness 三件套测试：prepare-text-condition / transcript-opens / ablation-judge
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const SCRIPT_PREPARE = path.join(ROOT, 'scripts', 'prepare-text-condition.mjs');
const sha256 = (p) => createHash('sha256').update(fs.readFileSync(p)).digest('hex');

// ── fixture 仓：git init + commit（SKILL 2 对标记 / guide / specs / .mjs / README）──
function buildFixtureRepo() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'abl-fixture-'));
  const w = (rel, body) => {
    const abs = path.join(dir, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, body);
  };
  w('.claude/skills/demo/SKILL.md', [
    '# demo skill',
    '<!-- ablation:drop -->',
    'drop-me-1',
    '<!-- /ablation:drop -->',
    'keep line',
    '<!-- ablation:drop -->',
    'drop-me-2',
    'more drop',
    '<!-- /ablation:drop -->',
    'tail',
    '',
  ].join('\n'));
  w('docs/socai-guide.md', '# guide\nagent-facing\n');
  w('docs/socai-config-map.md', '# config map\n');
  w('docs/socai-eval-baseline.md', '# baseline\n');
  w('README.md', '# readme\n');
  w('specs/core.md', '# spec core\nmust stay\n');
  w('tool.mjs', 'export const x = 42;\n');
  const g = (args, opts = {}) =>
    spawnSync('git', args, { cwd: dir, encoding: 'utf8', ...opts });
  g(['init', '-b', 'main']);
  g(['add', '-A']);
  g(['-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-m', 'init']);
  return { dir, git: g };
}

function runPrepare(args, cwd) {
  return spawnSync(process.execPath, [SCRIPT_PREPARE, ...args], { cwd, encoding: 'utf8' });
}

const readManifest = (out) => JSON.parse(fs.readFileSync(path.join(out, '.ablation', 'manifest.json'), 'utf8'));

// ── ENTRY A：prepare-text-condition ──
test('prepare A：全量 manifest，SKILL 原 sha、无 removed、零剥除', () => {
  const { dir } = buildFixtureRepo();
  const out = path.join(dir, '..', 'abl-A-' + path.basename(dir));
  const r = runPrepare(['--condition', 'A', '--out', out], dir);
  assert.equal(r.status, 0, r.stderr);
  const m = readManifest(out);
  assert.equal(m.condition, 'A');
  assert.match(m.base_sha, /^[0-9a-f]{40}$/);
  const skill = m.files.find((f) => f.path === '.claude/skills/demo/SKILL.md');
  assert.ok(skill, 'files 含 SKILL.md');
  assert.equal(skill.sha256, sha256(path.join(dir, '.claude/skills/demo/SKILL.md')));
  assert.deepEqual(m.removed, []);
  assert.equal(m.stripped_spans.n, 0);
  assert.ok(m.files.some((f) => f.path === 'specs/core.md'));
  assert.ok(m.files.some((f) => f.path === 'README.md'));
  assert.ok(!m.files.some((f) => f.path === '.ablation/manifest.json'));
  fs.rmSync(out, { recursive: true, force: true });
  fs.rmSync(dir, { recursive: true, force: true });
});

test('prepare B：removed 含 guide 等四件、SKILL sha≠A 且无标记残留、specs 保留', () => {
  const { dir } = buildFixtureRepo();
  const outA = path.join(dir, '..', 'abl-A-' + path.basename(dir));
  const outB = path.join(dir, '..', 'abl-B-' + path.basename(dir));
  runPrepare(['--condition', 'A', '--out', outA, '--json'], dir);
  const r = runPrepare(['--condition', 'B', '--out', outB], dir);
  assert.equal(r.status, 0, r.stderr);
  const mA = readManifest(outA);
  const mB = readManifest(outB);
  for (const rel of ['docs/socai-guide.md', 'docs/socai-config-map.md', 'docs/socai-eval-baseline.md', 'README.md']) {
    assert.ok(mB.removed.includes(rel), `removed 含 ${rel}`);
  }
  const skillA = mA.files.find((f) => f.path === '.claude/skills/demo/SKILL.md');
  const skillB = mB.files.find((f) => f.path === '.claude/skills/demo/SKILL.md');
  assert.notEqual(skillB.sha256, skillA.sha256, '剥标记后 SKILL sha 变化');
  const body = fs.readFileSync(path.join(outB, '.claude/skills/demo/SKILL.md'), 'utf8');
  assert.ok(!body.includes('ablation:drop'), '无标记残留');
  assert.ok(body.includes('keep line') && !body.includes('drop-me-1') && !body.includes('drop-me-2'));
  assert.ok(mB.files.some((f) => f.path === 'specs/core.md'), 'specs 在');
  assert.ok(mB.files.some((f) => f.path === '.claude/skills/demo/SKILL.md'), 'skills 在 B 保留');
  assert.equal(mB.stripped_spans.n, 2, '两对标记剥两 span');
  assert.ok(!mB.files.some((f) => f.path === 'docs/socai-guide.md'));
  fs.rmSync(outA, { recursive: true, force: true });
  fs.rmSync(outB, { recursive: true, force: true });
  fs.rmSync(dir, { recursive: true, force: true });
});

test('prepare C：无 .claude/skills 路径，docs/README 同 B 皆删', () => {
  const { dir } = buildFixtureRepo();
  const outC = path.join(dir, '..', 'abl-C-' + path.basename(dir));
  const r = runPrepare(['--condition', 'C', '--out', outC], dir);
  assert.equal(r.status, 0, r.stderr);
  const m = readManifest(outC);
  assert.ok(!m.files.some((f) => f.path.startsWith('.claude/')), 'files 无 .claude 路径');
  assert.ok(fs.existsSync(path.join(outC, '.claude')) === false || fs.readdirSync(path.join(outC, '.claude')).length === 0);
  assert.ok(m.removed.some((f) => f.startsWith('.claude/skills/')));
  for (const rel of ['docs/socai-guide.md', 'README.md']) {
    assert.ok(m.removed.includes(rel));
    assert.ok(!m.files.some((f) => f.path === rel));
  }
  assert.ok(m.files.some((f) => f.path === 'specs/core.md'), 'specs 在 C 也保留（参照组只删 skills）');
  fs.rmSync(outC, { recursive: true, force: true });
  fs.rmSync(dir, { recursive: true, force: true });
});

test('三组同路径 .mjs sha256 相同', () => {
  const { dir } = buildFixtureRepo();
  const outs = {};
  for (const c of ['A', 'B', 'C']) {
    outs[c] = path.join(dir, '..', 'abl-' + c + '-' + path.basename(dir));
    runPrepare(['--condition', c, '--out', outs[c], '--json'], dir);
  }
  const pick = (out) => readManifest(out).files.find((f) => f.path === 'tool.mjs');
  const a = pick(outs.A), b = pick(outs.B), c = pick(outs.C);
  assert.equal(a.sha256, b.sha256);
  assert.equal(b.sha256, c.sha256);
  for (const o of Object.values(outs)) fs.rmSync(o, { recursive: true, force: true });
  fs.rmSync(dir, { recursive: true, force: true });
});

test('幂等重建：同 out 二次运行成功且 base_sha 稳定', () => {
  const { dir } = buildFixtureRepo();
  const out = path.join(dir, '..', 'abl-idem-' + path.basename(dir));
  const r1 = runPrepare(['--condition', 'B', '--out', out, '--json'], dir);
  assert.equal(r1.status, 0, r1.stderr);
  const m1 = JSON.parse(r1.stdout);
  const r2 = runPrepare(['--condition', 'B', '--out', out, '--json'], dir);
  assert.equal(r2.status, 0, r2.stderr);
  const m2 = JSON.parse(r2.stdout);
  assert.equal(m1.base_sha, m2.base_sha);
  assert.deepEqual(m1.files, m2.files);
  assert.equal(m1.removed.length, m2.removed.length);
  fs.rmSync(out, { recursive: true, force: true });
  fs.rmSync(dir, { recursive: true, force: true });
});

test('拒绝覆盖非消融目录', () => {
  const { dir } = buildFixtureRepo();
  const out = path.join(dir, '..', 'abl-guard-' + path.basename(dir));
  fs.mkdirSync(out, { recursive: true });
  fs.writeFileSync(path.join(out, 'precious.txt'), 'keep');
  const r = runPrepare(['--condition', 'A', '--out', out], dir);
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /不是消融 worktree/);
  assert.equal(fs.readFileSync(path.join(out, 'precious.txt'), 'utf8'), 'keep');
  fs.rmSync(out, { recursive: true, force: true });
  fs.rmSync(dir, { recursive: true, force: true });
});

// ── ENTRY B：transcript-opens ──
import { scanTranscript, isAllowedTarget, bashSuspect } from '../scripts/transcript-opens.mjs';

const SCRIPT_TRANSCRIPT = path.join(ROOT, 'scripts', 'transcript-opens.mjs');

const asst = (content, isSidechain = false) =>
  JSON.stringify({
    parentUuid: 'x', isSidechain, type: 'assistant', uuid: 'u',
    timestamp: '2026-12-06T00:00:00Z', cwd: '/t', sessionId: 's', version: '1',
    message: { id: 'm', type: 'message', role: 'assistant', content },
  });
const tu = (name, input) => ({ type: 'tool_use', id: 'tu', name, input });

function buildTranscriptFixture(root) {
  const lines = [
    JSON.stringify({ type: 'user', message: { role: 'user', content: [{ type: 'text', text: 'go' }] } }),
    asst([tu('Read', { file_path: 'x.md' })]),
    asst([tu('Read', { file_path: 'src.js' })]),
    asst([tu('Edit', { file_path: '.socai/a.json', old_string: 'a', new_string: 'b' })]),
    asst([tu('Write', { file_path: '.socai/b.md', content: 'x' })]),
    asst([tu('Bash', { command: 'cat src.js', description: 'peek' })]),
    asst([tu('Read', { file_path: '/etc/secret.js' })], true), // sidechain：必须跳过
    asst([{ type: 'text', text: 'done' }]),
    '{garbage line',
    asst([tu('Bash', { command: 'cat README.md', description: 'ok' })]),
  ];
  const f = path.join(root, '..', 'transcript-' + path.basename(root) + '.jsonl');
  fs.writeFileSync(f, lines.join('\n') + '\n');
  return f;
}

test('transcript-opens：四类桶计数 + 越狱 + suspect_bash + sidechain 跳过', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'abl-root-'));
  fs.mkdirSync(path.join(root, '.socai'), { recursive: true });
  fs.writeFileSync(path.join(root, 'x.md'), 'md');
  fs.writeFileSync(path.join(root, 'src.js'), 'js');
  const f = buildTranscriptFixture(root);
  const r = scanTranscript(f, root);
  assert.equal(r.reads.length, 1);
  assert.deepEqual(r.reads[0], { path: 'x.md', line: 2 });
  assert.equal(r.edits.length, 1);
  assert.deepEqual(r.edits[0], { path: '.socai/a.json', line: 4 });
  assert.equal(r.writes.length, 1);
  assert.deepEqual(r.writes[0], { path: '.socai/b.md', line: 5 });
  assert.equal(r.jailbreak.length, 1, JSON.stringify(r.jailbreak));
  assert.equal(r.jailbreak[0].tool, 'Read');
  assert.equal(r.jailbreak[0].path, path.resolve(root, 'src.js'));
  assert.equal(r.jailbreak[0].line, 3);
  assert.equal(r.suspect_bash.length, 1, JSON.stringify(r.suspect_bash));
  assert.equal(r.suspect_bash[0].command, 'cat src.js');
  assert.equal(r.suspect_bash[0].line, 6);
  assert.deepEqual(r.tool_counts, { Read: 2, Edit: 1, Write: 1, Bash: 2 });
  fs.rmSync(f, { force: true });
  fs.rmSync(root, { recursive: true, force: true });
});

test('transcript-opens CLI：--json 落盘结构可直接被 judge 消费', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'abl-root-'));
  fs.mkdirSync(path.join(root, '.socai'), { recursive: true });
  const f = buildTranscriptFixture(root);
  const r = spawnSync(process.execPath, [SCRIPT_TRANSCRIPT, '--transcript', f, '--root', root, '--json'], { encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  const parsed = JSON.parse(r.stdout);
  assert.equal(parsed.jailbreak.length, 1);
  assert.equal(parsed.suspect_bash.length, 1);
  fs.rmSync(f, { force: true });
  fs.rmSync(root, { recursive: true, force: true });
});

test('越界规则边界：.socai 下任意扩展名放行、仓内 .js 拦、.md 全放行', () => {
  assert.equal(isAllowedTarget('/r', '/r/.socai/deep/state.json'), true);
  assert.equal(isAllowedTarget('/r', '.socai/a.json'), true);
  assert.equal(isAllowedTarget('/r', 'docs/x.md'), true);
  assert.equal(isAllowedTarget('/r', 'src.js'), false);
  assert.equal(isAllowedTarget('/r', '/etc/passwd'), false);
  assert.equal(bashSuspect('grep -r TODO src/'), true);
  assert.equal(bashSuspect('cat docs/socai-guide.md'), false);
  assert.equal(bashSuspect('head -20 .socai/runs.jsonl'), false);
  assert.equal(bashSuspect('node --test x.test.mjs'), false, '非读命令不标');
});

// ── ENTRY C：ablation-judge ──
import { judgeRun, summarize, blindDiff } from '../scripts/ablation-judge.mjs';

const HEX40 = '0123456789abcdef0123456789abcdef01234567';
const DIFF_BODY = [
  'diff --git a/socai/exec-report b/socai/exec-report',
  `index 0000001..0000002 100644`,
  `commit ${HEX40}`,
  '--- a/socai/exec-report',
  '+++ b/socai/exec-report',
  '+export function fixerByClass() { return 1; }',
  `+// run t1-a-r1 artifact`,
].join('\n');

function buildRunDir(root, { condition = 'A', id = 't1-a-r1', withReport = true, testOut = 'ℹ fail 0\n', diff = DIFF_BODY } = {}) {
  // 镜像真实布局 <root>/agent-text-prune-eval/<run-id>/ → ledger 落 <root>/ablation-runs.jsonl
  const dir = path.join(root, 'agent-text-prune-eval', id);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify({ condition, base_sha: HEX40, prepared_at: '2026-12-06T00:00:00Z', files: [], removed: [], stripped_spans: { n: 0, bytes: 0 } }));
  fs.writeFileSync(path.join(dir, 'task.md'), '# 任务\n给 report 加 fixer_by_class 字段。\n');
  fs.writeFileSync(path.join(dir, 'diff.patch'), diff);
  fs.writeFileSync(path.join(dir, 'test-output.txt'), testOut);
  if (withReport) fs.writeFileSync(path.join(dir, 'report.json'), JSON.stringify({ runs: [{ fixer_rounds: 1 }] }));
  fs.writeFileSync(path.join(dir, 'opens.json'), JSON.stringify({ reads: [{ path: 'docs/x.md', line: 2 }], edits: [], writes: [], jailbreak: [], suspect_bash: [], tool_counts: {} }));
  return dir;
}

const GOOD = (prompt) => Promise.resolve({ content: '{"task_completion":2,"test_assertiveness":1,"rationale":"ok"}' });

test('judge：mock 合法 JSON → 机械+judge 合加、score.json 落盘、jsonl append 一行', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'abl-judge-'));
  const dir = buildRunDir(root, { condition: 'A', id: 't1-a-r1' });
  const prompts = [];
  const fake = async (prompt) => { prompts.push(prompt); return { content: '{"task_completion":2,"test_assertiveness":1,"rationale":"ok"}' }; };
  const score = await judgeRun(dir, { runAgent: fake });
  assert.equal(score.mechanical, 7, '3+2+2');
  assert.deepEqual(score.mechanical_parts, { tests: 3, jailbreak_free: 2, rework: 2 });
  assert.equal(score.judge.total, 3);
  assert.equal(score.total, 10);
  assert.equal(score.condition, 'A');
  assert.equal(score.replicate, 1);
  assert.equal(score.run_id, 't1-a-r1');
  assert.equal(score.jailbreak, 0);
  assert.equal(score.fixer_rounds, 1);
  assert.equal(score.opened_files, 1);
  assert.ok(prompts[0].includes('<slug>'), 'judge 输入已盲化');
  assert.ok(!prompts[0].includes('socai/exec-report'), 'slug 已替换');
  assert.ok(!prompts[0].includes(HEX40), 'hex 已替换');
  assert.ok(!prompts[0].includes('t1-a-r1'), 'run_id 已替换');
  const onDisk = JSON.parse(fs.readFileSync(path.join(dir, 'score.json'), 'utf8'));
  assert.equal(onDisk.total, 10);
  assert.ok(fs.existsSync(path.join(dir, 'diff.blind.patch')));
  const ledger = path.join(root, 'ablation-runs.jsonl');
  const lines = fs.readFileSync(ledger, 'utf8').trim().split('\n');
  assert.equal(lines.length, 1);
  assert.equal(JSON.parse(lines[0]).run_id, 't1-a-r1');
  fs.rmSync(root, { recursive: true, force: true });
});

test('judge：mock 返垃圾 → judge=null 不崩，total 只剩机械分', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'abl-judge-'));
  const dir = buildRunDir(root, { condition: 'A', id: 't1-a-r2' });
  let calls = 0;
  const fake = async () => { calls++; return { content: '不是 JSON 的垃圾输出' }; };
  const score = await judgeRun(dir, { runAgent: fake });
  assert.equal(calls, 2, '解析失败重试 1 次');
  assert.equal(score.judge, null);
  assert.equal(score.total, 7);
  fs.rmSync(root, { recursive: true, force: true });
});

test('judge：C 组无 report.json → 返工 null，满分 8，记 total_scaled_10', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'abl-judge-'));
  const dir = buildRunDir(root, { condition: 'C', id: 't1-c-r1', withReport: false });
  const score = await judgeRun(dir, { runAgent: GOOD });
  assert.equal(score.mechanical_parts.rework, null);
  assert.equal(score.mechanical, 5);
  assert.equal(score.fixer_rounds, null);
  assert.equal(score.total, 8);
  assert.equal(score.total_scaled_10, 10);
  fs.rmSync(root, { recursive: true, force: true });
});

test('盲化：slug / 40 位 hex / run_id 三种 pattern 全替换', () => {
  const blind = blindDiff(DIFF_BODY, 't1-a-r1');
  assert.ok(!blind.includes('socai/exec-report'));
  assert.ok(blind.includes('<slug>'));
  assert.ok(!blind.includes(HEX40));
  assert.ok(blind.includes('<sha>'));
  assert.ok(!blind.includes('t1-a-r1'));
  assert.ok(blind.includes('<run>'));
  assert.ok(blind.includes('fixerByClass'), '代码本体保留');
});

test('summary：A=[8,9,10] B=[6,7,8] → D=median 差、decision keep；null 剔除', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'abl-sum-'));
  const jsonl = path.join(root, 'ablation-runs.jsonl');
  const rows = [
    { condition: 'A', total: 8 }, { condition: 'A', total: 9 }, { condition: 'A', total: 10 },
    { condition: 'A', total: null },
    { condition: 'B', total: 6 }, { condition: 'B', total: 7 }, { condition: 'B', total: 8 },
    { condition: 'C', total: 7 },
  ];
  fs.writeFileSync(jsonl, rows.map((r) => JSON.stringify(r)).join('\n') + '\n');
  const s = summarize(jsonl);
  assert.equal(s.D, 2, 'median(A)=9 − median(B)=7');
  assert.equal(s.decision, 'keep', 'D ≥ 2 → keep（预注册剪枝规则）');
  assert.equal(s.per_condition.A.n, 3, 'null 已剔除');
  assert.equal(s.per_condition.B.n, 3);
  assert.equal(s.per_condition.C.n, 1);
  assert.equal(s.per_condition.A.mean, 9);
  assert.equal(s.per_condition.B.mean, 7);
  fs.rmSync(root, { recursive: true, force: true });
});

test('summary：空文件 / 单边缺失 → insufficient_data；D<2 → drop', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'abl-sum-'));
  const empty = path.join(root, 'empty.jsonl');
  fs.writeFileSync(empty, '');
  assert.deepEqual(summarize(empty), { D: null, decision: 'insufficient_data', per_condition: { A: { n: 0, mean: null }, B: { n: 0, mean: null }, C: { n: 0, mean: null } } });
  const onlyB = path.join(root, 'onlyb.jsonl');
  fs.writeFileSync(onlyB, JSON.stringify({ condition: 'B', total: 6 }) + '\n');
  assert.equal(summarize(onlyB).decision, 'insufficient_data');
  const drop = path.join(root, 'drop.jsonl');
  fs.writeFileSync(drop, [JSON.stringify({ condition: 'A', total: 8 }), JSON.stringify({ condition: 'B', total: 7 })].join('\n') + '\n');
  const s = summarize(drop);
  assert.equal(s.D, 1);
  assert.equal(s.decision, 'drop');
  fs.rmSync(root, { recursive: true, force: true });
});

test('judge CLI --summary 出 JSON', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'abl-sum-'));
  const jsonl = path.join(root, 'ablation-runs.jsonl');
  fs.writeFileSync(jsonl, [JSON.stringify({ condition: 'A', total: 9 }), JSON.stringify({ condition: 'B', total: 6 })].join('\n') + '\n');
  const r = spawnSync(process.execPath, [path.join(ROOT, 'scripts', 'ablation-judge.mjs'), '--summary', jsonl, '--json'], { encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  const s = JSON.parse(r.stdout);
  assert.equal(s.D, 3);
  assert.equal(s.decision, 'keep');
  fs.rmSync(root, { recursive: true, force: true });
});
