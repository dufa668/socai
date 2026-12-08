// native-skill.test.mjs — native-orchestration-skill 批门：SKILL.md 迁移原生编排策略
// 口径（repo-notes:27 文档批不能只查含子串）：停点集合以 decisions.default.json 为实现 oracle；
// 变异验证对同一守卫函数打，证明守卫非空转（删禁用句 / 删 stall 协议 / 引入退役命令 → 必红）。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const skill = readFileSync(path.join(root, '.claude/skills/socai/SKILL.md'), 'utf8');
const table = JSON.parse(
  readFileSync(path.join(root, '.claude/skills/socai/_runtime/decisions.default.json'), 'utf8'),
);

/** 守卫：违规清单（空数组 = 绿）。变异用例对同一函数断言必红。 */
export function violations(text) {
  const out = [];
  if (Buffer.byteLength(text) > 2560) out.push(`budget: ${Buffer.byteLength(text)}B > 2560B`);
  // 停点节 backtick id 集合须恰为决策表 stop 集合（I-4 互等）
  const sec = text.split(/^## 停点.*$/m)[1]?.split(/^## /m)[0] ?? '';
  const ids = [...new Set([...sec.matchAll(/`([a-z][a-z0-9_]*)`/g)].map((m) => m[1]))].sort();
  const tableStops = [...new Set(table.situations.filter((s) => s.stop).map((s) => s.stop))].sort();
  if (JSON.stringify(ids) !== JSON.stringify(tableStops)) {
    out.push(`stops: SKILL 停点节=${JSON.stringify(ids)} 决策表 stop=${JSON.stringify(tableStops)}`);
  }
  if (!/不得调用 AskUserQuestion/.test(text)) out.push('ask-ban: 缺「不得调用 AskUserQuestion」禁用句');
  if (!text.includes('stall_timeout') || !text.includes('TaskOutput') || !text.includes('stat -f %m')) {
    out.push('stall: 心跳协议不齐（stall_timeout / TaskOutput 后 mtime / stat -f %m）');
  }
  if (!text.includes('.socai/<slug>/auto')) out.push('marker: 缺标记文件 .socai/<slug>/auto 开关');
  if (text.includes('socai-batch run')) out.push('retired: 含退役命令 socai-batch run');
  if (text.includes('wave_cmd')) out.push('retired: 含退役键 wave_cmd');
  if (/\.(mjs|sh|json|md):\d/.test(text)) out.push('lineno: 引用脚本行号');
  if (!/源码只经 executor/.test(text) || !text.includes('不自动合 main') || !text.includes('unknown 兜底')) {
    out.push('ironlaw: 铁律三句（源码只经 executor / 不自动合 main / unknown 兜底）缺失');
  }
  if (!text.includes('options[0]') || !text.includes('classify') || !text.includes('progress write')) {
    out.push('loop: 表决断（classify→options[0]）/ 进度回写（progress write）动词缺失');
  }
  if (!text.includes('run_in_background')) out.push('spawn: 缺 Agent 工具 run_in_background');
  if (!text.includes('socai-batch verify') || !text.includes('decisions-log')) {
    out.push('loop: verify 门或 decisions-log 落账缺失');
  }
  return out;
}

test('SKILL 全守卫绿：预算/停点互等/禁用句/心跳/标记文件/退役零残留/铁律/循环动词', () => {
  assert.deepEqual(violations(skill), []);
});

test('四步骨架与报告三件在文', () => {
  for (const anchor of ['1. **计划**', '2. **校验**', '3. **跑**', '4. **报告**']) {
    assert.ok(skill.includes(anchor), `缺四步锚 ${anchor}`);
  }
  for (const anchor of ['progress render', 'decisions-log audit', 'socai-batch report']) {
    assert.ok(skill.includes(anchor), `缺报告件 ${anchor}`);
  }
});

test('oracle：决策表 stop 集合恰为停点 5 类', () => {
  const stops = [...new Set(table.situations.filter((s) => s.stop).map((s) => s.stop))];
  assert.equal(stops.length, 5);
  assert.deepEqual(
    [...stops].sort(),
    ['artifact_failed', 'fixer_exhausted', 'infra_fails', 'merge_conflict', 'plan_revise_exhausted'],
  );
});

test('变异：删「不得调用 AskUserQuestion」→ 守卫红', () => {
  const m = skill.replace('不得调用 AskUserQuestion', '可以调用 AskUserQuestion');
  assert.notEqual(m, skill, '变异未命中：SKILL 缺禁用句原文');
  assert.ok(violations(m).some((v) => v.startsWith('ask-ban')));
});

test('变异：删 stall 协议（stall_timeout）→ 守卫红', () => {
  const m = skill.replace('stall_timeout', 'idle_timeout');
  assert.notEqual(m, skill, '变异未命中：SKILL 缺 stall_timeout 原文');
  assert.ok(violations(m).some((v) => v.startsWith('stall')));
});

test('变异：引入退役命令 socai-batch run → 守卫红', () => {
  assert.ok(violations(`${skill} socai-batch run`).some((v) => v.startsWith('retired')));
});
