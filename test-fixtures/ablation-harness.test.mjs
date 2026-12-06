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
