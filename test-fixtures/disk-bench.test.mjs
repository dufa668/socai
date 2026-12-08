// disk-bench.test.mjs — parallel-by-disk 批门：scripts/disk-bench.sh 基准脚本 + docs/socai-guide.md「跑」节 disk_profile 文档
// 口径（repo-notes 文档批不能只查含子串）：文档取值以脚本实际产出为 oracle（文档写的值 ⊆ 脚本 emit 的值）；
// 行为用例真跑脚本：内置盘 exit 0 出 slow|fast 之一；PATH 注入假 find sleep 60 → 判 slow 且 ≤35s 返回（上限逻辑非空转）。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, mkdtempSync, writeFileSync, chmodSync, rmSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SCRIPT = path.join(root, 'scripts/disk-bench.sh');
const GUIDE = path.join(root, 'docs/socai-guide.md');

/** 守卫：静态违规清单（空数组 = 绿）。变异用例对同一函数断言必红。 */
export function violations(script, guide) {
  const out = [];
  const lines = script.replace(/\n$/, '').split('\n');
  if (lines.length > 40) out.push(`lines: ${lines.length} > 40`);
  if (!/\bexit 0\b/.test(lines.slice(-3).join('\n'))) out.push('exit0: 末尾非恒 exit 0');
  const emitted = [...new Set([...script.matchAll(/disk_profile: ([a-z]+)/g)].map((m) => m[1]))].sort();
  if (!emitted.includes('slow') || !emitted.includes('fast')) {
    out.push(`emit: 脚本须能产出 slow 与 fast（现 ${JSON.stringify(emitted)}）`);
  }
  if (script.includes('parallel')) out.push('scope: 脚本不接调度（不得出现 parallel）');
  if (!/\bsleep\s+30\b/.test(script)) out.push('cap: 缺 30s 上限（基准可能挂死）');
  for (const span of [...guide.matchAll(/disk_profile[^\n]{0,40}/g)].map((m) => m[0])) {
    for (const tok of [...span.matchAll(/[:|]\s*([a-z][a-z_-]*)/g)].map((m) => m[1])) {
      if (!emitted.includes(tok)) out.push(`doc-oracle: 「${span.trim()}」的值 ${tok} 脚本不产出（emit=${emitted}）`);
    }
  }
  if (!guide.includes('scripts/disk-bench.sh')) out.push('doc: 缺基准命令 scripts/disk-bench.sh');
  if (!/parallel 恒 1/.test(guide)) out.push('doc: 缺「parallel 恒 1」边界');
  if (!guide.includes('disk_profile')) out.push('doc: 缺 disk_profile');
  return out;
}

test('静态：脚本 ≤40 行 / 恒 exit 0 / 产出 slow+fast / 文档与脚本互为 oracle', () => {
  assert.deepEqual(violations(readFileSync(SCRIPT, 'utf8'), readFileSync(GUIDE, 'utf8')), []);
});

test('变异：文档值越界（slow|fast|auto）→ doc-oracle 红；脚本砍 fast 分支 → emit 红；末行 exit 0 → exit 1 红', () => {
  const script = readFileSync(SCRIPT, 'utf8');
  const guide = readFileSync(GUIDE, 'utf8');
  assert.ok(
    violations(script, guide.replace('disk_profile: slow|fast', 'disk_profile: slow|fast|auto')).some(
      (v) => v.startsWith('doc-oracle'),
    ),
    '变异未红：doc-oracle 守卫空转',
  );
  assert.ok(
    violations(script.replace("else\n  echo 'disk_profile: fast'", "else\n  echo 'disk_profile: slow'"), guide).some(
      (v) => v.startsWith('emit'),
    ),
    '变异未红：emit 守卫空转',
  );
  assert.ok(
    violations(script.replace(/\nexit 0\n?$/, '\nexit 1\n'), guide).some((v) => v.startsWith('exit0')),
    '变异未红：exit0 守卫空转',
  );
});

test('内置盘临时目录：exit 0 且输出 slow|fast 之一', () => {
  const out = execFileSync('bash', [SCRIPT], { encoding: 'utf8', timeout: 40000 });
  assert.match(out, /disk_profile: (slow|fast)\n?$/);
});

test('PATH 注入假 find sleep 60：判 slow 且 ≤35s 返回', () => {
  const fake = mkdtempSync(path.join(os.tmpdir(), 'socai-disk-bench-fake-'));
  const fakeFind = path.join(fake, 'find');
  writeFileSync(fakeFind, '#!/bin/sh\nexec sleep 60\n');
  chmodSync(fakeFind, 0o755);
  try {
    const t0 = Date.now();
    const out = execFileSync('bash', [SCRIPT], {
      encoding: 'utf8',
      timeout: 35000,
      env: { ...process.env, PATH: `${fake}:${process.env.PATH}` },
    });
    const secs = (Date.now() - t0) / 1000;
    assert.match(out, /disk_profile: slow/);
    assert.ok(secs <= 35, `返回耗时 ${secs.toFixed(1)}s > 35s`);
  } finally {
    rmSync(fake, { recursive: true, force: true });
  }
});
