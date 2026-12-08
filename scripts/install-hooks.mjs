#!/usr/bin/env node
// install-hooks.mjs — no-ask hook 的注册器（entry no-ask-hook 接线）。
// hook 必须注册进 settings 才对目标仓生效：默认用户级 ~/.claude/settings.json，
// --project 写 <cwd>/.claude/settings.json。幂等：同 matcher+同 command 已在 → 跳过；
// 只动 hooks.PreToolUse，其他键原样保留；settings 坏 JSON → exit 1 不覆盖（fail-loud）。
// 原子写（.tmp → rename）。
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const HOOK = path.resolve(here, '..', '.claude', 'hooks', 'pre-tool-use.no-ask.sh');
const MATCHER = 'AskUserQuestion|ExitPlanMode';

const project = process.argv.includes('--project');
const settingsPath = project
  ? path.join(process.cwd(), '.claude', 'settings.json')
  : path.join(os.homedir(), '.claude', 'settings.json');

if (!existsSync(HOOK)) {
  console.error(`hook 脚本不存在: ${HOOK}（先落 .claude/hooks/pre-tool-use.no-ask.sh）`);
  process.exit(1);
}

let settings = {};
mkdirSync(path.dirname(settingsPath), { recursive: true });
if (existsSync(settingsPath)) {
  try {
    settings = JSON.parse(readFileSync(settingsPath, 'utf8'));
  } catch (e) {
    console.error(`settings.json 解析失败，不覆盖（请手修后重跑）: ${settingsPath}\n${e.message}`);
    process.exit(1);
  }
}
if (settings.hooks !== undefined && (typeof settings.hooks !== 'object' || settings.hooks === null)) {
  console.error(`settings.json 的 hooks 键不是对象，不覆盖: ${settingsPath}`);
  process.exit(1);
}

(settings.hooks ??= {}).PreToolUse ??= [];
const list = settings.hooks.PreToolUse;
const already = list.some(
  (e) =>
    e?.matcher === MATCHER &&
    Array.isArray(e.hooks) &&
    e.hooks.some((h) => h?.type === 'command' && h.command === HOOK),
);

if (already) {
  console.log(`已注册（跳过）: ${settingsPath}`);
} else {
  const same = list.findIndex((e) => e?.matcher === MATCHER);
  if (same >= 0) list[same].hooks = [...(Array.isArray(list[same].hooks) ? list[same].hooks : []), { type: 'command', command: HOOK }];
  else list.push({ matcher: MATCHER, hooks: [{ type: 'command', command: HOOK }] });
  const tmp = `${settingsPath}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(settings, null, 2)}\n`);
  renameSync(tmp, settingsPath);
  console.log(`已注册: ${settingsPath}`);
}
console.log(`hook: ${HOOK}\n开关: <project>/.socai/<slug>/auto 标记文件（任一存在即拦 AskUserQuestion/ExitPlanMode；删除即放行）`);
