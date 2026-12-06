// socai-worktree.mjs — socai-script-orchestrator worktree-isolate：每 entry 一个
// worktree + 独立分支。为什么 worktree：并行 executor 共享一个工作树会把别人的
// 未提交改动卷进 commit（2026-12-06 lexi entry 实证），且 tree_clean gate 假红；
// 隔离是唯一干净解。零依赖，git 全走 spawnSync；错误信息带 stderr 尾部。
import { spawnSync } from 'node:child_process';
import { existsSync, rmSync } from 'node:fs';
import path from 'node:path';

const STDERR_TAIL = 400;

/** entry worktree 的落盘路径：<repo>/.socai/<slug>/wt/<feature> */
export function worktreeDir(repo, slug, feature) {
  return path.join(repo, '.socai', slug, 'wt', feature);
}

/** entry worktree 的独立分支名：socai/<slug>-<feature> */
export function worktreeBranch(slug, feature) {
  return `socai/${slug}-${feature}`;
}

function gitOrThrow(repo, args) {
  const r = spawnSync('git', args, { cwd: repo, encoding: 'utf8' });
  if (r.error) throw r.error;
  if (r.status !== 0) {
    const stderr = `${r.stderr || ''}${r.stdout || ''}`.trim();
    const err = new Error(
      `git ${args.join(' ')} failed (exit ${r.status}${r.signal ? `, signal ${r.signal}` : ''}): ${stderr.slice(-STDERR_TAIL)}`,
    );
    err.code = 'GIT_FAILED';
    err.stderr = stderr;
    throw err;
  }
  return r;
}

const branchExists = (repo, branch) =>
  spawnSync('git', ['rev-parse', '--verify', '--quiet', `refs/heads/${branch}`], {
    cwd: repo,
    encoding: 'utf8',
  }).status === 0;

/**
 * 建（或重建）entry worktree：
 *   git worktree add <repo>/.socai/<slug>/wt/<feature> -b socai/<slug>-<feature> <base>
 * 幂等：路径或分支已存在 → 先 teardown 再建；每次先 git worktree prune。
 * base 不存在 → throw code=INVALID_BASE（在动盘之前校验，不留半态）。
 */
export function setupWorktree(repo, slug, feature, base) {
  const dir = worktreeDir(repo, slug, feature);
  const branch = worktreeBranch(slug, feature);
  spawnSync('git', ['worktree', 'prune'], { cwd: repo, encoding: 'utf8' });
  const vr = spawnSync('git', ['rev-parse', '--verify', `${base}^{commit}`], {
    cwd: repo,
    encoding: 'utf8',
  });
  if (vr.status !== 0) {
    const stderr = (vr.stderr || '').trim();
    const err = new Error(
      `INVALID_BASE: ${base} 在 ${repo} 不存在（git rev-parse --verify: ${stderr.slice(-STDERR_TAIL)}）`,
    );
    err.code = 'INVALID_BASE';
    err.stderr = stderr;
    throw err;
  }
  if (existsSync(dir) || branchExists(repo, branch)) {
    teardownWorktree(repo, slug, feature);
  }
  gitOrThrow(repo, ['worktree', 'add', dir, '-b', branch, base]);
  return { worktree: dir, branch };
}

/**
 * 移除 entry worktree：git worktree remove --force + git branch -D + prune；
 * 未注册/不存在时静默（幂等）。盘上残骸（曾注册但目录还在）也一并清掉。
 */
export function teardownWorktree(repo, slug, feature) {
  const dir = worktreeDir(repo, slug, feature);
  const branch = worktreeBranch(slug, feature);
  spawnSync('git', ['worktree', 'remove', '--force', dir], { cwd: repo, encoding: 'utf8' });
  if (existsSync(dir)) rmSync(dir, { recursive: true, force: true });
  spawnSync('git', ['worktree', 'prune'], { cwd: repo, encoding: 'utf8' });
  spawnSync('git', ['branch', '-D', branch], { cwd: repo, encoding: 'utf8' });
}

/** git worktree list --porcelain → [{path, branch}]（detached / bare → branch:null） */
export function listWorktrees(repo) {
  const r = gitOrThrow(repo, ['worktree', 'list', '--porcelain']);
  const out = [];
  let cur = null;
  for (const line of r.stdout.split('\n')) {
    if (line.startsWith('worktree ')) {
      cur = { path: line.slice('worktree '.length), branch: null };
      out.push(cur);
    } else if (line.startsWith('branch ') && cur) {
      cur.branch = line.slice('branch '.length).replace(/^refs\/heads\//, '');
    }
  }
  return out;
}
