// socai-worktree.test.mjs — socai-script-orchestrator worktree-isolate：
// 每 entry 一个 worktree + 独立分支，setup / teardown 幂等。
// 跑法：node --test test-fixtures/socai-worktree.test.mjs
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.join(here, '..');
const MODULE = path.join(root, 'socai-worktree.mjs');

const { setupWorktree, teardownWorktree, listWorktrees } = await import(MODULE);

const git = (repo, args) => spawnSync('git', args, { cwd: repo, encoding: 'utf8' });

/** 临时仓 fixture：mkdtempSync + git init -b main + 一个 commit → {repo, base, cleanup} */
function makeRepo() {
  // realpathSync：macOS /tmp 是 /private/tmp 的符号链接，git porcelain 输出真实路径——
  // fixture 路径须与之一致，否则 path 前缀比对全错。
  const repo = mkdtempSync(path.join(realpathSync(tmpdir()), 'socai-wt-'));
  const run = (args) => {
    const r = git(repo, args);
    assert.equal(r.status, 0, `git ${args.join(' ')} failed:\n${r.stderr}`);
  };
  run(['init', '-b', 'main']);
  run(['config', 'user.email', 'socai@test.local']);
  run(['config', 'user.name', 'socai-test']);
  writeFileSync(path.join(repo, 'seed.txt'), 'seed\n');
  run(['add', 'seed.txt']);
  run(['commit', '-m', 'seed', '--no-gpg-sign']);
  const base = git(repo, ['rev-parse', 'HEAD']).stdout.trim();
  return { repo, base, cleanup: () => rmSync(repo, { recursive: true, force: true }) };
}

test('setupWorktree：建 worktree + 独立分支，HEAD=base，主仓不动', () => {
  const fx = makeRepo();
  try {
    const { worktree, branch } = setupWorktree(fx.repo, 'demo', 'feat-a', fx.base);
    assert.equal(branch, 'socai/demo-feat-a');
    assert.equal(worktree, path.join(fx.repo, '.socai', 'demo', 'wt', 'feat-a'));
    assert.ok(existsSync(worktree), `worktree 未落盘: ${worktree}`);
    assert.equal(
      git(worktree, ['rev-parse', '--abbrev-ref', 'HEAD']).stdout.trim(),
      'socai/demo-feat-a',
      'worktree 应在自己的独立分支上',
    );
    assert.equal(
      git(worktree, ['rev-parse', 'HEAD']).stdout.trim(),
      fx.base,
      'worktree HEAD 应等于 base',
    );
    assert.equal(
      git(fx.repo, ['rev-parse', '--abbrev-ref', 'HEAD']).stdout.trim(),
      'main',
      '主仓分支不得被切走',
    );
  } finally {
    fx.cleanup();
  }
});

test('listWorktrees：porcelain → [{path, branch}]，含主仓与两个 entry worktree', () => {
  const fx = makeRepo();
  try {
    setupWorktree(fx.repo, 'demo', 'feat-a', fx.base);
    setupWorktree(fx.repo, 'demo', 'feat-b', fx.base);
    const list = listWorktrees(fx.repo);
    const mine = list.filter((w) => w.path.startsWith(path.join(fx.repo, '.socai')));
    assert.equal(mine.length, 2, `应恰好 2 条 entry worktree: ${JSON.stringify(list)}`);
    assert.deepEqual(
      mine.map((w) => w.branch).sort(),
      ['socai/demo-feat-a', 'socai/demo-feat-b'],
    );
    assert.ok(mine.every((w) => typeof w.path === 'string' && path.isAbsolute(w.path)));
  } finally {
    fx.cleanup();
  }
});

test('setupWorktree 重复同 feature：旧 worktree 移除重建（脏改动清零），list 只含一条该路径', () => {
  const fx = makeRepo();
  try {
    const first = setupWorktree(fx.repo, 'demo', 'feat-a', fx.base);
    writeFileSync(path.join(first.worktree, 'dirty.txt'), 'stale\n');
    const second = setupWorktree(fx.repo, 'demo', 'feat-a', fx.base);
    assert.equal(second.worktree, first.worktree);
    assert.equal(second.branch, first.branch);
    assert.ok(
      !existsSync(path.join(first.worktree, 'dirty.txt')),
      '旧 worktree 未被移除重建——脏改动还在',
    );
    const hits = listWorktrees(fx.repo).filter((w) => w.path === first.worktree);
    assert.equal(hits.length, 1, `该路径应恰好一条: ${JSON.stringify(hits)}`);
  } finally {
    fx.cleanup();
  }
});

test('setupWorktree：分支已存在（worktree 未注册）→ 先 teardown 再建，-b 不炸', () => {
  const fx = makeRepo();
  try {
    setupWorktree(fx.repo, 'demo', 'feat-a', fx.base);
    teardownWorktree(fx.repo, 'demo', 'feat-a');
    const mk = git(fx.repo, ['branch', 'socai/demo-feat-a', fx.base]);
    assert.equal(mk.status, 0, `造残留分支失败: ${mk.stderr}`);
    const { branch } = setupWorktree(fx.repo, 'demo', 'feat-a', fx.base);
    assert.equal(branch, 'socai/demo-feat-a');
  } finally {
    fx.cleanup();
  }
});

test('teardownWorktree：worktree 与分支都消失；重复 teardown 静默不 throw', () => {
  const fx = makeRepo();
  try {
    const { worktree } = setupWorktree(fx.repo, 'demo', 'feat-a', fx.base);
    teardownWorktree(fx.repo, 'demo', 'feat-a');
    assert.ok(!existsSync(worktree), 'worktree 目录未清');
    assert.equal(
      listWorktrees(fx.repo).some((w) => w.path === worktree),
      false,
      'git worktree list 仍含该路径',
    );
    assert.equal(git(fx.repo, ['branch', '--list', 'socai/demo-feat-a']).stdout.trim(), '');
    teardownWorktree(fx.repo, 'demo', 'feat-a'); // 不存在时静默
    teardownWorktree(fx.repo, 'demo', 'never-setup'); // 从未 setup 也静默
  } finally {
    fx.cleanup();
  }
});

test('setupWorktree：base 不存在 → throw code=INVALID_BASE，不留半态', () => {
  const fx = makeRepo();
  try {
    assert.throws(
      () => setupWorktree(fx.repo, 'demo', 'feat-a', 'does-not-exist'),
      (e) => e.code === 'INVALID_BASE',
      `应抛 INVALID_BASE: ${JSON.stringify((e) => e.message)}`,
    );
    assert.equal(
      listWorktrees(fx.repo).filter((w) => w.branch === 'socai/demo-feat-a').length,
      0,
      '失败路径不得留下 worktree',
    );
    assert.equal(git(fx.repo, ['branch', '--list', 'socai/demo-feat-a']).stdout.trim(), '');
  } finally {
    fx.cleanup();
  }
});
