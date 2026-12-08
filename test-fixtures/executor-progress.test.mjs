// executor-progress.test.mjs — executor-progress-handshake 批门：executor 收工加 progress write + 去 wt/
// 口径（repo-notes:27 文档批不能只查含子串）：命令形状以 progress.mjs 真跑为 oracle；
// 变异验证对同一守卫函数打，证明守卫非空转（删第 4 件 / 回加 wt/ / 超预算 → 必红）。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const EXECUTOR = readFileSync(path.join(root, '.claude/agents/socai-executor.md'), 'utf8');
const PROGRESS = path.join(root, '.claude/skills/socai/_runtime/progress.mjs');
const BUDGET = 3072; // SSOT scripts/text-budget.mjs BUDGETS（agent 三项永不动）
const WRITE_CMD =
  'node $SOCAI_HOME/runtime/progress.mjs write --slug <slug> --feature <id> --status passed --commit <HEAD>';

/** 守卫：违规清单（空数组 = 绿）。变异用例对同一函数断言必红。 */
export function violations(text) {
  const out = [];
  const bytes = Buffer.byteLength(text);
  if (bytes > BUDGET) out.push(`budget: ${bytes}B > ${BUDGET}B`);
  if (!text.includes('## 翻 passes 四件套')) out.push('header: 缺「翻 passes 四件套」');
  if (!text.includes(WRITE_CMD)) out.push(`write: 缺收工回写命令 ${WRITE_CMD}`);
  const line = text.split('\n').find((l) => l.includes('progress.mjs write'));
  if (!line) out.push('write-line: 无 progress write 行');
  else {
    if (Buffer.byteLength(line) > 120) out.push(`write-line: 第 4 件 ${Buffer.byteLength(line)}B > 120B`);
    if (!/^4\. /.test(line)) out.push('write-pos: progress write 不在第 4 件（handshake 序 = flip 后回写）');
  }
  if (text.includes('wt/')) out.push('retired: 含 wt/ worktree 引用（parallel=1 无 worktree）');
  if (!text.includes('socai-batch flip --slug <slug> --feature <id> --commit <HEAD sha> --cwd <主仓>')) {
    out.push('flip: 缺 flip 动词（passes 真值归 flip，I8）');
  }
  return out;
}

test('executor 全守卫绿：预算 3072/四件套/收工 write 命令/单行 ≤120B/flip 后回写/零 wt/ 残留', () => {
  assert.deepEqual(violations(EXECUTOR), []);
});

test('oracle：write 命令形状与 progress.mjs 真跑一致（同 flag 同枚举，tmp 账本落 status/commit/finished_at）', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'socai-exec-progress-'));
  try {
    mkdirSync(path.join(dir, '.socai', 't'), { recursive: true });
    const ledger = path.join(dir, '.socai', 't', 'feature_list.json');
    writeFileSync(ledger, `${JSON.stringify([{ id: 'f1', title: 'x', wave: 1 }], null, 2)}\n`);
    const cmd = WRITE_CMD.replace(/<slug>/, 't').replace(/<id>/, 'f1').replace(/<HEAD>/, 'abc1234');
    const [bin, ...args] = cmd.split(' ').map((tok) => tok.replace('$SOCAI_HOME/runtime', path.join(root, '.claude/skills/socai/_runtime')));
    const r = spawnSync(bin, args, { cwd: dir, encoding: 'utf8' });
    assert.equal(r.status, 0, `exit ${r.status}: ${r.stderr}`);
    const entry = JSON.parse(readFileSync(ledger, 'utf8'))[0];
    assert.equal(entry.status, 'passed');
    assert.equal(entry.commit, 'abc1234');
    assert.ok(entry.finished_at, 'passed 须落 finished_at');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('变异：删第 4 件 progress write → 守卫红', () => {
  const m = EXECUTOR.split('\n').filter((l) => !l.includes('progress.mjs write')).join('\n');
  assert.notEqual(m, EXECUTOR, '变异未命中：executor 缺 progress write 行原文');
  assert.ok(violations(m).some((v) => v.startsWith('write')), `应红 write 族，实际 ${violations(m)}`);
});

test('变异：回加 wt/ worktree 引用 → 守卫红', () => {
  const m = `${EXECUTOR}\n- 不碰其他 \`.socai/<slug>/wt/\` worktree。\n`;
  assert.ok(violations(m).some((v) => v.startsWith('retired')), `应红 retired 族，实际 ${violations(m)}`);
});

test('变异：超预算（pad 到超 3072B）→ 守卫红', () => {
  const m = `${EXECUTOR}${'x'.repeat(Math.max(1, BUDGET - Buffer.byteLength(EXECUTOR) + 1))}`;
  assert.ok(violations(m).some((v) => v.startsWith('budget')), `应红 budget 族，实际 ${violations(m)}`);
});
