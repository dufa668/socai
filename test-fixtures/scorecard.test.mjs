// scorecard.test.mjs — sco-scorecard：docs/agent-text-scorecard.md 文档契约。
// (a) 存在且含表头；(b) decision 为 delete|shrink 的表格行 evidence 列非空（按行解析 | 分隔）；
// (c) 引用的脚本名在仓内存在（prepare-text-condition / transcript-opens / ablation-judge / text-budget / agent-text-inventory）。
// 跑法：node --test test-fixtures/scorecard.test.mjs
// 动机：scorecard 的决策列必须带证据才算收口（00-master「每个删除必须引用证据」），
// 引用的脚本必须真实存在（消融补跑入口不能是死链）——文档腐烂由这里抓。
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.join(here, '..');
const DOC_REL = 'docs/agent-text-scorecard.md';
const DOC = path.join(root, DOC_REL);

const HEADER_CELLS = ['path', 'tier', 'bytes_before', 'bytes_after', 'opened_in_A', 'opened_in_B', 'replacement·evidence', 'ablation_D', 'decision'];

/** 拆一行 markdown 表格 → cells（去首尾空串，不 trim 内容）。分隔行（---）返回 null。 */
export function splitRow(line) {
  if (!line.trimStart().startsWith('|')) return null;
  const cells = line.split('|').slice(1, -1);
  if (cells.length && cells.every((c) => /^-{2,}$/.test(c.trim()))) return null;
  return cells;
}

/**
 * 解析主表数据行 → [{ decision, evidence, line }]。evidence 取第 7 列（replacement·evidence），
 * decision 取第 9 列；列数不足 9 的行跳过（嵌套代码块/非主表行不误伤）；
 * 表头行（首列 path）跳过——它不是数据行。
 */
export function parseScorecardRows(text) {
  const rows = [];
  text.split('\n').forEach((line, i) => {
    const cells = splitRow(line);
    if (!cells || cells.length < 9) return;
    if (cells[0].trim() === 'path') return;
    rows.push({ decision: cells[8].trim(), evidence: cells[6].trim(), line: i + 1 });
  });
  return rows;
}

test('解析函数：内联 fixture——9 列行取出 decision/evidence，分隔行与短行跳过', () => {
  const table = [
    '| path | tier | bytes_before | bytes_after | opened_in_A | opened_in_B | replacement·evidence | ablation_D | decision |',
    '|---|---|---|---|---|---|---|---|---|',
    '| a.md | 1 | 100 | 50 | n/a | n/a | 有证据 file:line | n/a | shrink |',
    '| b.md | 2 | 100 | deleted | n/a | n/a | — | n/a | delete |',
    '| c.md | 3 | 100 | 100 | n/a | n/a | — | n/a | keep |',
  ].join('\n');
  const rows = parseScorecardRows(table);
  assert.equal(rows.length, 3, '表头/分隔行不进数据行');
  assert.deepEqual(
    rows.map((r) => r.decision),
    ['shrink', 'delete', 'keep'],
  );
  assert.equal(rows[0].evidence, '有证据 file:line');
  assert.equal(rows[1].evidence, '—', 'delete 行缺证据时 evidence 为空占位，真文件断言会红');
});

test('解析函数：内联 fixture——delete/shrink 行 evidence 空占位可被识别', () => {
  const rows = parseScorecardRows(
    '| x.md | 1 | 10 | 5 | n/a | n/a | — | n/a | shrink |',
  );
  assert.equal(rows.length, 1);
  assert.ok(['', '—', '-'].includes(rows[0].evidence), '空占位集合 = ""/—/-');
});

test('scorecard (a)：文档存在且主表表头 9 列齐全', () => {
  assert.ok(existsSync(DOC), `缺 ${DOC_REL}`);
  const text = readFileSync(DOC, 'utf8');
  const header = text.split('\n').map(splitRow).find((c) => c && c[0].trim() === 'path');
  assert.ok(header, '找不到主表表头行（首列 path）');
  assert.deepEqual(
    header.map((c) => c.trim()),
    HEADER_CELLS,
  );
});

test('scorecard (b)：decision 为 delete|shrink 的行 evidence 列非空（收口证据契约）', () => {
  const text = readFileSync(DOC, 'utf8');
  const rows = parseScorecardRows(text);
  const judged = rows.filter((r) => r.decision === 'delete' || r.decision === 'shrink');
  assert.ok(judged.length >= 10, `delete/shrink 行应 ≥10（当前 ${judged.length}）——表烂了会连坐红`);
  assert.ok(rows.some((r) => r.decision === 'delete'), '至少 1 行 delete');
  const empty = judged.filter((r) => ['', '—', '-'].includes(r.evidence));
  const detail = empty.map((r) => `${DOC_REL}:${r.line} decision=${r.decision}`).join('\n  ');
  assert.deepEqual(
    empty,
    [],
    `delete/shrink 行 evidence 列为空（每个处置必须带取代它的检查：文件:行或测试名）：\n  ${detail}`,
  );
});

test('scorecard (c)：引用的脚本名在仓内存在（消融补跑入口不能是死链）', () => {
  const text = readFileSync(DOC, 'utf8');
  const REQUIRED = [
    'scripts/prepare-text-condition.mjs',
    'scripts/transcript-opens.mjs',
    'scripts/ablation-judge.mjs',
    'scripts/text-budget.mjs',
    'scripts/agent-text-inventory.mjs',
  ];
  for (const rel of REQUIRED) {
    assert.ok(text.includes(rel), `${DOC_REL} 未引用 ${rel}`);
    assert.ok(existsSync(path.join(root, rel)), `${DOC_REL} 引用了不存在的脚本: ${rel}`);
  }
  // 泛化：文档里提到的任何 scripts/*.mjs 都必须在仓内（新增引用忘建文件由这里抓）
  const mentioned = [...new Set(text.match(/scripts\/[a-z0-9-]+\.mjs/g) ?? [])];
  for (const rel of mentioned) {
    assert.ok(existsSync(path.join(root, rel)), `${DOC_REL} 引用了不存在的脚本: ${rel}`);
  }
});
