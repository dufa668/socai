// text-lint.test.mjs — L2 lint：批次 ID 断链禁令（\bB\d{2}\b / \bI\d{1,2}\b）。
// B05/I8 这类内部批次编号随批次推进即成死重（读者无从查证），文案一律改指 spec 节名或描述词。
// 词边界语义：\bB\d{2}\b 要求两位数——「B1 schema」这类一位数不违规；\bI\d{1,2}\b 一/两位都算。
// 豁免：命中行同时含 specs/ 或 ADR 字样 → 是合法引用，放行。
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.join(here, '..');

const TOKEN_RE = /\b(?:B\d{2}|I\d{1,2})\b/g;

/**
 * L2 lint：逐行扫批次 ID token，返回命中 [{ file, line, tokens }]。
 * 独立导出——本测试先用内联 fixture 验证行为，再扫真文件。
 */
export function lintBatchIdRefs(text, { file = '<inline>' } = {}) {
  const hits = [];
  text.split('\n').forEach((line, i) => {
    if (line.includes('specs/') || line.includes('ADR')) return; // 指向 spec/ADR 的引用合法
    const tokens = line.match(TOKEN_RE);
    if (tokens) hits.push({ file, line: i + 1, tokens });
  });
  return hits;
}

/** L2 扫描集：编排者文案 + 指南（.claude/agents/ 整目录动态收集） */
export function l2ScanTargets() {
  const agentsDir = path.join(root, '.claude/agents');
  const agents = readdirSync(agentsDir)
    .filter((f) => f.endsWith('.md'))
    .map((f) => path.join('.claude/agents', f));
  return ['AGENTS.md', '.claude/skills/socai/SKILL.md', 'docs/socai-guide.md', ...agents];
}

test('lint 函数：内联 fixture 抓「见 B05」', () => {
  const hits = lintBatchIdRefs('产物验收走 check-artifact.sh（协议见 B05；非 0 → 停）。\n');
  assert.equal(hits.length, 1, '应抓到 1 处');
  assert.deepEqual(hits[0].tokens, ['B05']);
  assert.equal(hits[0].line, 1);
});

test('lint 函数：词边界——B1 一位数不违规，B05/B10/I8/I12 违规', () => {
  assert.deepEqual(lintBatchIdRefs('按 B1 schema 处理，v3 与 schema:2 均不涉及。'), [], 'B1/杂token 不该命中');
  assert.deepEqual(lintBatchIdRefs('见 B05').map((h) => h.tokens), [['B05']]);
  assert.deepEqual(lintBatchIdRefs('B10 前').map((h) => h.tokens), [['B10']]);
  assert.deepEqual(lintBatchIdRefs('（I8 tamper 基线）').map((h) => h.tokens), [['I8']]);
  assert.deepEqual(lintBatchIdRefs('不计 infra_fails（I12）').map((h) => h.tokens), [['I12']]);
});

test('lint 函数：命中行含 specs/ 或 ADR → 豁免', () => {
  assert.deepEqual(lintBatchIdRefs('协议见 specs/socai/orchestration.spec.md（B05）'), [], 'specs/ 行豁免');
  assert.deepEqual(lintBatchIdRefs('守卫设计见 ADR 0007（I8）'), [], 'ADR 行豁免');
});

test('L2 真文件扫描：编排者文案无批次 ID 断链 token', () => {
  const violations = l2ScanTargets().flatMap((rel) => {
    const abs = path.join(root, rel);
    return lintBatchIdRefs(readFileSync(abs, 'utf8'), { file: rel });
  });
  const detail = violations.map((v) => `${v.file}:${v.line} ${v.tokens.join(',')}`).join('\n  ');
  assert.deepEqual(violations, [], `批次 ID 断链（改 spec 节名或描述词）：\n  ${detail}`);
});
