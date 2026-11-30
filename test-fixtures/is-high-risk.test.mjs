// is-high-risk.test.mjs — Batch 02: path rules + 泛词删除（stream/token/contract）+ --explain + exit 2
import assert from 'node:assert/strict';
import { cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.join(here, '..');
const IS_HIGH_RISK = path.join(root, '.claude/skills/socai/_runtime/is-high-risk.sh');

function git(dir, args) {
  return spawnSync('git', args, { cwd: dir, encoding: 'utf8' });
}

function runIsHighRisk(cwd, ...args) {
  return spawnSync('bash', [IS_HIGH_RISK, ...args], {
    cwd,
    encoding: 'utf8',
    timeout: 30_000,
  });
}

/** Copy staged fixture tree into temp git repo: 01-base commit, then 02-head copied over it. */
function makeFixtureRepo(fixtureName) {
  const fixtureRoot = path.join(here, fixtureName);
  const dir = mkdtempSync(path.join(tmpdir(), `is-high-risk-${fixtureName.replaceAll('/', '-')}-`));
  const cfg = ['-c', 'user.email=t@t', '-c', 'user.name=t'];

  git(dir, ['init', '-q']);
  cpSync(path.join(fixtureRoot, '01-base'), dir, { recursive: true });
  git(dir, [...cfg, 'add', '-A']);
  git(dir, [...cfg, 'commit', '-q', '-m', 'base']);

  // 02-head 覆盖/新增到 01-base 之上；02-head 缺的文件保持 base 版不动。
  cpSync(path.join(fixtureRoot, '02-head'), dir, { recursive: true });
  git(dir, [...cfg, 'add', '-A']);
  git(dir, [...cfg, 'commit', '-q', '-m', 'change']);
  return dir;
}

/** Temp git repo with one README base commit + a caller-supplied head mutation. */
function makeInlineRepo(mutate) {
  const dir = mkdtempSync(path.join(tmpdir(), 'is-high-risk-inline-'));
  const cfg = ['-c', 'user.email=t@t', '-c', 'user.name=t'];
  git(dir, ['init', '-q']);
  writeFileSync(path.join(dir, 'README.md'), '# Demo\n\nbase\n');
  git(dir, [...cfg, 'add', '-A']);
  git(dir, [...cfg, 'commit', '-q', '-m', 'base']);
  mutate(dir);
  git(dir, [...cfg, 'add', '-A']);
  git(dir, [...cfg, 'commit', '-q', '-m', 'change']);
  return dir;
}

test('is-high-risk.sh: high-risk fixture (EventSource) → exit 0 + rule=kw:eventsource', () => {
  const dir = makeFixtureRepo('high-risk-diff');
  try {
    const r = runIsHighRisk(dir, 'HEAD~1', 'HEAD');
    assert.equal(r.status, 0, `expected exit 0\nstdout:\n${r.stdout}\nstderr:\n${r.stderr}`);
    // 泛词 stream/token 已删，命中的是最具体的关键词（最长者）
    assert.equal(r.stdout.split('\n')[0], 'rule=kw:eventsource', `first stdout line must be the rule line\nstdout:\n${r.stdout}`);
    assert.match(r.stdout, /EventSource/, 'should still print matching diff lines after the rule line');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('is-high-risk.sh: --explain accepted, no behavior change → exit 0 + rule=kw:eventsource', () => {
  const dir = makeFixtureRepo('high-risk-diff');
  try {
    const r = runIsHighRisk(dir, 'HEAD~1', 'HEAD', '--explain');
    assert.equal(r.status, 0, `expected exit 0\nstdout:\n${r.stdout}\nstderr:\n${r.stderr}`);
    assert.match(r.stdout, /rule=kw:eventsource/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('is-high-risk.sh: low-risk fixture (README only) → exit 1, stdout empty', () => {
  const dir = makeFixtureRepo('low-risk-diff');
  try {
    const r = runIsHighRisk(dir, 'HEAD~1', 'HEAD');
    assert.equal(r.status, 1, `expected exit 1\nstdout:\n${r.stdout}\nstderr:\n${r.stderr}`);
    assert.equal(r.stdout, '', 'no rule= line may leak on a not-high-risk diff');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('is-high-risk.sh: path rule fixture (src/auth/login.ts, no keywords) → exit 0 + rule=path:**/auth/**', () => {
  const dir = makeFixtureRepo('path-risk-diff');
  try {
    const r = runIsHighRisk(dir, 'HEAD~1', 'HEAD');
    assert.equal(r.status, 0, `expected exit 0\nstdout:\n${r.stdout}\nstderr:\n${r.stderr}`);
    assert.match(r.stdout, /rule=path:\*\*\/auth\/\*\* file=src\/auth\/login\.ts/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('is-high-risk.sh: deleted generic keyword (token in content only) → exit 1', () => {
  const dir = makeFixtureRepo('token-only-diff');
  try {
    const r = runIsHighRisk(dir, 'HEAD~1', 'HEAD');
    assert.equal(r.status, 1, `token 泛词已删；src/lib/util.ts 不在路径规则 → exit 1\nstdout:\n${r.stdout}\nstderr:\n${r.stderr}`);
    assert.equal(r.stdout, '');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('is-high-risk.sh: filename glob fixture (src/contracts/api.ts, no keywords) → exit 0 + rule=path:**/contracts/**', () => {
  const dir = makeFixtureRepo('filename-risk-diff');
  try {
    const r = runIsHighRisk(dir, 'HEAD~1', 'HEAD');
    assert.equal(r.status, 0, `expected exit 0\nstdout:\n${r.stdout}\nstderr:\n${r.stderr}`);
    assert.match(r.stdout, /rule=path:\*\*\/contracts\/\*\* file=src\/contracts\/api\.ts/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('is-high-risk.sh: .env.example added → exit 0 + rule=path:**/.env*', () => {
  const dir = makeInlineRepo((d) => {
    writeFileSync(path.join(d, '.env.example'), '# env template — copied to the real file at deploy time\nAPI_URL=https://api.example.internal\nLOG_LEVEL=info\n');
  });
  try {
    const r = runIsHighRisk(dir, 'HEAD~1', 'HEAD');
    assert.equal(r.status, 0, `expected exit 0\nstdout:\n${r.stdout}\nstderr:\n${r.stderr}`);
    assert.match(r.stdout, /rule=path:\*\*\/\.env\* file=\.env\.example/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('is-high-risk.sh: PASSED false-positive fixture (substring sse) → exit 1', () => {
  const dir = makeFixtureRepo('is-high-risk/passed-false-positive');
  try {
    const r = runIsHighRisk(dir, 'HEAD~1', 'HEAD');
    assert.equal(r.status, 1, `PASSED/assertPassed/passed: must not hit keyword sse\nstdout:\n${r.stdout}`);
    assert.equal(r.stdout, '');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('is-high-risk.sh: standalone word sse still high-risk → exit 0 + rule=kw:sse', () => {
  const dir = makeFixtureRepo('is-high-risk/sse-standalone');
  try {
    const r = runIsHighRisk(dir, 'HEAD~1', 'HEAD');
    assert.equal(r.status, 0, `standalone sse word must stay high-risk\nstdout:\n${r.stdout}\nstderr:\n${r.stderr}`);
    assert.match(r.stdout, /rule=kw:sse/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('is-high-risk.sh: empty diff (same ref) → exit 1 + stderr message', () => {
  const dir = makeFixtureRepo('low-risk-diff');
  try {
    const r = runIsHighRisk(dir, 'HEAD', 'HEAD');
    assert.equal(r.status, 1, `expected exit 1\nstdout:\n${r.stdout}\nstderr:\n${r.stderr}`);
    assert.equal(r.stdout, '');
    assert.match(r.stderr, /empty diff/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('is-high-risk.sh: missing args → exit 2 (not 1)', () => {
  const dir = makeFixtureRepo('low-risk-diff');
  try {
    const none = runIsHighRisk(dir);
    assert.equal(none.status, 2, `expected exit 2 for no args\nstdout:\n${none.stdout}\nstderr:\n${none.stderr}`);
    assert.match(none.stderr, /usage:/);

    const one = runIsHighRisk(dir, 'HEAD');
    assert.equal(one.status, 2, `expected exit 2 for a single arg\nstdout:\n${one.stdout}\nstderr:\n${one.stderr}`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('is-high-risk.sh: non-git cwd → exit 2 (not 1)', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'is-high-risk-nongit-'));
  try {
    const r = runIsHighRisk(dir, 'HEAD~1', 'HEAD');
    assert.equal(r.status, 2, `expected exit 2 outside a git repo\nstdout:\n${r.stdout}\nstderr:\n${r.stderr}`);
    assert.match(r.stderr, /not a git repository/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('is-high-risk.sh: regex metachar in keyword → literal match only', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'is-hr-regex-'));
  const cfg = ['-c', 'user.email=t@t', '-c', 'user.name=t'];
  const keywordsPath = path.join(dir, '.claude/skills/socai/_runtime/high-risk-keywords.txt');
  try {
    git(dir, ['init', '-q']);
    mkdirSync(path.dirname(keywordsPath), { recursive: true });
    // '+' as keyword must not match arbitrary lines via ERE '+'
    writeFileSync(keywordsPath, 'foo+bar\n');
    writeFileSync(path.join(dir, 'README.md'), 'base\n');
    git(dir, [...cfg, 'add', '-A']);
    git(dir, [...cfg, 'commit', '-q', '-m', 'base']);
    writeFileSync(path.join(dir, 'README.md'), 'prefix fooXbar suffix\n');
    git(dir, [...cfg, 'add', '-A']);
    git(dir, [...cfg, 'commit', '-q', '-m', 'change without literal foo+bar']);

    const r = runIsHighRisk(dir, 'HEAD~1', 'HEAD');
    assert.notEqual(r.status, 0, 'foo+bar keyword must not false-positive on fooXbar');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
