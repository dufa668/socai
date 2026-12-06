// text-lint.test.mjs — L2 lint：批次 ID 断链禁令（\bB\d{2}\b / \bI\d{1,2}\b）。
// B05/I8 这类内部批次编号随批次推进即成死重（读者无从查证），文案一律改指 spec 节名或描述词。
// 词边界语义：\bB\d{2}\b 要求两位数——「B1 schema」这类一位数不违规；\bI\d{1,2}\b 一/两位都算。
// 豁免：命中行同时含 specs/ 或 ADR 字样 → 是合法引用，放行。
//
// L1 lint：gate 脚本 stderr/注释里的 v1/v2 slash-command 引用禁令（/socai-plan、/socai-run、/socai-attack）。
// 这些是退役流程的入口名，跟着文案走进用户终端就是断链（命令不存在）。v3 动词是 socai-batch plan-revise / reviewer 复核。
// 边界：只禁 slash 引用形态（以 /socai- 开头的 skill 命令引用，注释和 stderr 都算）。
//   裸词「socai-run commit 前写」、目录路径「.socai/**」、「socai commit」不带 slash，不算 skill 命令引用，放行。
// 扫描集 = 六个运行时 gate 脚本；install-pre-commit.sh 是安装引导脚本非运行时 gate，不在扫描集。
//
// L4 lint：install.sh 的 v1/v2 残留禁令（ma-call 软链 / .config/ma 迁移 / lt-* 退役 skill 名）。
// v1/v2 入口已删，installer 再产出它们就是复活死链——装了打不开，用户照文案敲必失败。
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.join(here, '..');

const TOKEN_RE = /\b(?:B\d{2}|I\d{1,2})\b/g;

const GATE_CMD_RE = /\/socai-(?:plan|run|attack)\b/g;

/** L1 扫描集：六个运行时 gate 脚本（references/gates/ 下） */
export const GATE_SCRIPTS = [
  'check-contract-change.sh',
  'check-file-whitelist.sh',
  'check-invariant.sh',
  'check-spec-sync.sh',
  'check-test-gate.sh',
  'pre-commit.sh',
].map((f) => path.join('.claude/skills/socai-run/references/gates', f));

/**
 * L1 lint：逐行扫退役 slash-command 引用，返回命中 [{ file, line, tokens }]。
 * 独立导出——内联 fixture 先验证行为，再扫真文件。
 */
export function lintSlashCommandRefs(text, { file = '<inline>' } = {}) {
  const hits = [];
  text.split('\n').forEach((line, i) => {
    const tokens = line.match(GATE_CMD_RE);
    if (tokens) hits.push({ file, line: i + 1, tokens });
  });
  return hits;
}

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

test('L1 lint 函数：内联 fixture 抓「回 /socai-plan」', () => {
  const hits = lintSlashCommandRefs('要改范围请回 /socai-plan 修订白名单。\n');
  assert.equal(hits.length, 1, '应抓到 1 处');
  assert.deepEqual(hits[0].tokens, ['/socai-plan']);
  assert.equal(hits[0].line, 1);
});

test('L1 lint 函数：边界——裸词 socai-run / .socai/ 路径 / socai commit 放行', () => {
  assert.deepEqual(
    lintSlashCommandRefs('# 有 .lt-current 指针时（socai-run commit 前写）：额外跑 gate\n'),
    [],
    '裸词 socai-run 不带 slash，不是 skill 命令引用',
  );
  assert.deepEqual(lintSlashCommandRefs('plans/*|.socai/*) return 0 ;;'), [], '.socai/ 是目录路径');
  assert.deepEqual(
    lintSlashCommandRefs('# socai commit 后跑 gate'),
    [],
    'socai 是顶层命令，不带 -plan/-run/-attack 后缀',
  );
});

test('L1 真文件扫描：gate 脚本 stderr/注释无退役 slash-command 引用', () => {
  const violations = GATE_SCRIPTS.flatMap((rel) => {
    const abs = path.join(root, rel);
    return lintSlashCommandRefs(readFileSync(abs, 'utf8'), { file: rel });
  });
  const detail = violations.map((v) => `${v.file}:${v.line} ${v.tokens.join(',')}`).join('\n  ');
  assert.deepEqual(violations, [], `退役流程 slash 引用（改 v3 动词：socai-batch plan-revise / reviewer）：\n  ${detail}`);
});

/** L4 禁词：v1/v2 残留入口/路径/退役 skill 名（install.sh 不许再产出） */
export const L4_FORBIDDEN = ['ma-call', '.config/ma', 'lt-plan', 'lt-execute', 'lt-review'];

/**
 * L4 lint：逐行扫 v1/v2 残留 token，返回命中 [{ file, line, tokens }]。
 */
export function lintLegacyResidue(text, { file = '<inline>' } = {}) {
  const hits = [];
  text.split('\n').forEach((line, i) => {
    const tokens = L4_FORBIDDEN.filter((t) => line.includes(t));
    if (tokens.length) hits.push({ file, line: i + 1, tokens });
  });
  return hits;
}

test('L4 lint 函数：内联 fixture 抓 ma-call 软链 / lt-* 退役名 / .config/ma 迁移', () => {
  assert.equal(
    lintLegacyResidue('place_file "$REPO/socai-call.mjs" "$BIN_DIR/ma-call"').length, 1, '应抓到 ma-call',
  );
  assert.deepEqual(
    lintLegacyResidue('RETIRED_SKILLS="lt-plan lt-execute lt-review"')[0].tokens,
    ['lt-plan', 'lt-execute', 'lt-review'],
    '一行三个退役名全抓',
  );
  assert.equal(lintLegacyResidue('cp "$HOME/.config/ma/config.json" "$CFG_DIR/"').length, 1, '应抓到 .config/ma');
});

test('L4 lint 函数：边界——MA_DEEPSEEK_KEY / MA_LIFE_DIR 等大写 env 放行', () => {
  assert.deepEqual(
    lintLegacyResidue('echo "  ⚠ deepseek key 未在 env" # MA_DEEPSEEK_KEY 仍兼容'),
    [],
    '大写 MA_ env 是向后兼容别名，不是 v1 入口',
  );
});

test('L4 真文件扫描：install.sh 无 v1/v2 残留', () => {
  const violations = lintLegacyResidue(readFileSync(path.join(root, 'install.sh'), 'utf8'), { file: 'install.sh' });
  const detail = violations.map((v) => `install.sh:${v.line} ${v.tokens.join(',')}`).join('\n  ');
  assert.deepEqual(violations, [], `install.sh v1/v2 残留（ma-call/.config/ma/lt-*）：\n  ${detail}`);
});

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
