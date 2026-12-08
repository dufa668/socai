#!/usr/bin/env node
// text-budget.mjs — bud-text-budget-script：agent-facing 文本字节预算（预算键全 fail 模式）
// 零依赖（node 内建）。数据源：同目录 agent-text-inventory.mjs 的 collect(root)（path/tier/bytes/description_bytes）。
// CLI：node scripts/text-budget.mjs [--fail] [--json] [root]
//   默认（warn） 每条超限一行 `TEXT_BUDGET_WARN:<key> bytes=<n> budget=<n>` → stdout，exit 0
//   --fail       前缀 TEXT_BUDGET_FAIL，任一超限 exit 1
//   --json       stdout 单行 JSON {ok, over:[{key,bytes,budget}]}
//   无超限       无输出 exit 0；空仓 / root 读不到 → exit 2 + stderr 用法
//
// 预算口径（与 inventory 的 tier 语义一致）：
// - path:<rel>  → 该文件整文件 bytes（文件缺失按 0，不超）
// - desc:max    → description_bytes 最大值（null 不计）
// - tier:0      → 常驻 description 字节合计（= by_tier[0]，非 disable 的 skill/agent 的 description）
// - tier:2      → 休眠 skill 正文+references 字节合计（= by_tier[2]）
// - sum:specs   → specs/**/*.md 字节合计
// check(root, budgets) 不要求 root 是真仓（任意目录，缺失按空算）。
import { statSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { collect } from './agent-text-inventory.mjs';

// ---- 预算常量表（数字 SSOT 在这里，spec 不抄数字；mode 全 fail：真仓已达标零超限，任何回归超限即红）----
export const BUDGETS = [
  { key: 'path:.claude/skills/socai/SKILL.md', budget: 2560, mode: 'fail' },
  { key: 'path:docs/socai-guide.md', budget: 8192, mode: 'fail' },
  { key: 'path:.claude/agents/socai-executor.md', budget: 3072, mode: 'fail' },
  { key: 'path:.claude/agents/socai-reviewer.md', budget: 6144, mode: 'fail' },
  { key: 'path:AGENTS.md', budget: 2048, mode: 'fail' },
  { key: 'desc:max', budget: 400, mode: 'fail' },
  { key: 'tier:0', budget: 1536, mode: 'fail' },
  { key: 'tier:2', budget: 20480, mode: 'fail' },
  { key: 'sum:specs', budget: 49152, mode: 'fail' }, // 40960→49152（native-auto 契约批：native-orchestration.spec.md 入 specs；机械 docs 预算，agent 三项不动）
  { key: 'path:.claude/skills/socai-run/references/gates/README.md', budget: 2048, mode: 'fail' },
  { key: 'path:.claude/hooks/README.md', budget: 2048, mode: 'fail' }, // hook 速查表（no-ask-hook 批新增）；在 inventory 扫描域外 → metric 直读回落，防恒 0 假预算
];

/** 单条预算键 → 当前字节值。未知键形按 0（不超）。 */
function metric(key, inv, root) {
  if (key.startsWith('path:')) {
    const rel = key.slice(5);
    const hit = inv.files.find((f) => f.path === rel);
    if (hit) return hit.bytes;
    // inventory 扫描域外的预算键（如 .claude/hooks/）：statSync 直读文件字节兜底——
    // 键在表上而恒 0 是假预算。文件缺失按 0（不超），与 path 键「缺失按 0」口径一致。
    try {
      return statSync(path.join(root, rel)).size;
    } catch {
      return 0;
    }
  }
  if (key === 'desc:max') return inv.files.reduce((mx, f) => Math.max(mx, f.description_bytes ?? 0), 0);
  if (key === 'tier:0') return inv.by_tier[0];
  if (key === 'tier:2') return inv.by_tier[2];
  if (key === 'sum:specs') {
    return inv.files
      .filter((f) => /^specs\/.*\.md$/.test(f.path))
      .reduce((s, f) => s + f.bytes, 0);
  }
  return 0;
}

/** 对 inventory 结果逐条对预算；超限（严格大于）进 over，顺序 = budgets 表顺序。 */
function checkInventory(inv, budgets, root = process.cwd()) {
  const over = [];
  for (const { key, budget } of budgets) {
    const bytes = metric(key, inv, root);
    if (bytes > budget) over.push({ key, bytes, budget });
  }
  return { ok: over.length === 0, over };
}

/** 预算检查入口：任意 root（不必是真仓）。budgets 缺省用 BUDGETS。 */
export function check(root, budgets = BUDGETS) {
  return checkInventory(collect(root), budgets, root);
}

// ---- CLI ----

const USAGE = `text-budget — agent-facing 文本字节预算（warn 模式）
用法: node scripts/text-budget.mjs [--fail] [--json] [root]
  默认      warn：每条超限一行 TEXT_BUDGET_WARN:<key> bytes=<n> budget=<n>，exit 0
  --fail    前缀 TEXT_BUDGET_FAIL，任一超限 exit 1
  --json    stdout 单行 JSON {ok, over:[{key,bytes,budget}]}
  root      预算根目录，默认 process.cwd()；空仓 / 读不到 → exit 2
预算数字 SSOT：本文件顶部 BUDGETS 常量`;

export function runCli(argv) {
  let fail = false;
  let json = false;
  let rootArg = null;
  for (const a of argv) {
    if (a === '--fail') fail = true;
    else if (a === '--json') json = true;
    else if (a === '--help' || a === '-h') {
      process.stderr.write(USAGE + '\n');
      return 0;
    } else if (a.startsWith('-')) {
      process.stderr.write(`${USAGE}\n未知参数: ${a}\n`);
      return 2;
    } else if (rootArg === null) rootArg = a;
    else {
      process.stderr.write(`${USAGE}\n多余的定位参数: ${a}\n`);
      return 2;
    }
  }
  const root = path.resolve(rootArg ?? process.cwd());
  const rootOk = (() => {
    try {
      return statSync(root).isDirectory();
    } catch {
      return false;
    }
  })();
  if (!rootOk) {
    process.stderr.write(`${USAGE}\nroot 不存在或不是目录: ${root}\n`);
    return 2;
  }
  const inv = collect(root);
  if (inv.files.length === 0) {
    process.stderr.write(`${USAGE}\n空仓（无 agent-facing 文本）: ${root}\n`);
    return 2;
  }
  const result = checkInventory(inv, BUDGETS, root);
  if (json) {
    process.stdout.write(JSON.stringify(result) + '\n');
    return result.ok || !fail ? 0 : 1;
  }
  const prefix = fail ? 'TEXT_BUDGET_FAIL' : 'TEXT_BUDGET_WARN';
  for (const o of result.over) {
    process.stdout.write(`${prefix}:${o.key} bytes=${o.bytes} budget=${o.budget}\n`);
  }
  if (result.ok || !fail) return 0;
  return 1;
}

const isMain = Boolean(process.argv[1]) && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
if (isMain) process.exit(runCli(process.argv.slice(2)));
