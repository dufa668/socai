// text-lint.test.mjs — L2 lint：批次 ID 断链禁令（\b[Bb]\d{2,3}\b / \bI\d{1,2}\b）。
// B05/b12/B123 这类内部批次编号随批次推进即成死重（读者无从查证），文案一律改指 spec 节名或描述词。
// 词边界语义：\b[Bb]\d{2,3}\b 两到三位数、大小写都算（B05/b05/B123）——「B1 schema」一位数不违规；\bI\d{1,2}\b 一/两位都算。
// 豁免（token 级，不是行级）：命中 token 紧邻 specs/ 路径才放行——同子句内 token 前是 specs/ 路径收尾（specs/…spec.md（B05））
//   或 token 后 20 字符内出现 specs/（B05 详见 specs/…）。孤立的『重构见 B05；specs/ 目录另有说明』两个独立子句不豁免。
//   含 ADR 字样的行整行放行（ADR 编号体系另有治理）。
//
// L1 lint：gate 脚本 stderr/注释里的 v1/v2 slash-command 引用禁令（/socai-plan、/socai-run、/socai-attack）。
// 这些是退役流程的入口名，跟着文案走进用户终端就是断链（命令不存在）。v3 动词是 socai-batch plan-revise / reviewer 复核。
// 边界：只禁 slash 引用形态（以 /socai- 开头的 skill 命令引用，注释和 stderr 都算）。
//   裸词「socai-run commit 前写」、目录路径「.socai/**」、「socai commit」不带 slash，不算 skill 命令引用，放行。
//   路径形态「.claude/skills/socai-run/references/…」带 slash 但前面是路径字符（负向后行断言排除），放行。
// 扫描集 = 八个运行时 gate 脚本（gates/ 下全部 check-*.sh + pre-commit.sh）；
//   install-pre-commit.sh 是安装引导脚本非运行时 gate，不在扫描集。
//
// L4 lint：install.sh 的 v1/v2 残留禁令（ma-call 软链 / .config/ma 迁移 / lt-* 退役 skill 名）。
// v1/v2 入口已删，installer 再产出它们就是复活死链——装了打不开，用户照文案敲必失败。
// 豁免清理语境（C2 退役清理）：注释行 / RETIRED_SKILLS= 退役清单 / rm -f 删旧入口 / 「退役·残链·反向断言」词汇 /
//   `[ -e ] || [ -L ]` 存在性守卫——这些是拆死链与防复活断言，不是产死链；lint 防的是「再产出」，
//   place_file / ln -s / cp / mv / mkdir 等产出动词带退役 token 依旧抓。
//
// L5 lint：.claude/skills/ 一级目录名 allowlist（防手造孤儿 skill 目录——没进 installer 就是不存在的能力）。
// L6 lint：install.sh SKILLS= 列表 == README「仓库里有什么」表 skill 行（装的和宣传的必须同一份清单）。
// L7 lint：docs 手抄测试计数禁令（/\d+ (测试绿|pass|tests)/）——计数随提交即过期，读者无从核对。
// L8 lint：protocol-baseline 锚点三分类收口——保留的判断铁律锚必须带 // keep: 理由；
//   行为已覆盖的 gate 名不得再作 SKILL 散文锚（socai-batch.test.mjs 有机械行为测试兜底）。
// L9 lint：ablation 标记段禁回潮——`<!-- ablation:drop -->` 是消融实验的临时标记，标记段已按
//   人工审查裁决处置（ablation 未跑，0/9 run）；.claude/skills/** 与 .claude/agents/** 里出现
//   该字样就是未收口的实验残留（要么删干净要么去掉标记保留内容），一律抓。
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.join(here, '..');

const TOKEN_RE = /\b[Bb]\d{2,3}\b|\bI\d{1,2}\b/g;

/**
 * 命中 token 是否紧邻 specs/ 路径（在该子句内）：token 前是 specs/ 路径收尾（可带开括号），
 * 或 token 后 20 字符内出现 specs/。子句已按 [；;。] 切开，跨子句不算紧邻。
 */
function tokenAdjacentSpecs(clause, token) {
  let from = 0;
  for (;;) {
    const i = clause.indexOf(token, from);
    if (i === -1) return false;
    from = i + token.length;
    const before = clause.slice(0, i);
    const after = clause.slice(i + token.length, i + token.length + 20);
    if (/specs\/[^\s（）()]*\s*[（(]\s*$/.test(before)) return true;
    if (after.includes('specs/')) return true;
  }
}

// 负向后行断言 (?<![\w.])：排除路径形态（.claude/skills/socai-run/references/… 前一字符是路径字符），
// 只留真正的 slash 命令引用（行首或空格/标点后的 /socai-*）。
const GATE_CMD_RE = /(?<![\w.])\/socai-(?:plan|run|attack)\b/g;

/** L1 扫描集：八个运行时 gate 脚本（references/gates/ 下全部 check-*.sh + pre-commit.sh） */
export const GATE_SCRIPTS = [
  'check-contract-change.sh',
  'check-file-whitelist.sh',
  'check-hack-count.sh',
  'check-invariant.sh',
  'check-runtime.sh',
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
    if (line.includes('ADR')) return; // ADR 引用合法（整行豁免）
    const raw = line.match(TOKEN_RE);
    if (!raw) return;
    // token 级豁免：紧邻 specs/ 路径的 token 放行，孤立的照报（按 [；;。] 切子句防跨子句误豁免）
    const clauses = line.split(/[；;。]/);
    const tokens = raw.filter((t) => !clauses.some((c) => tokenAdjacentSpecs(c, t)));
    if (tokens.length) hits.push({ file, line: i + 1, tokens });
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

test('L1 lint 函数：边界——路径形态 .claude/skills/socai-run/… 不算命令引用，裸 slash 仍命中', () => {
  assert.deepEqual(
    lintSlashCommandRefs('see .claude/skills/socai-run/references/gates'),
    [],
    '路径形态（/socai-* 前是路径字符）不是 slash 命令引用',
  );
  assert.equal(lintSlashCommandRefs('回 /socai-plan 修订').length, 1, '裸 slash 引用仍命中');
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
 * 豁免清理语境（C2）：注释 / RETIRED_SKILLS 清单 / rm -f / 退役词汇 / 存在性守卫——拆死链与防复活断言不抓。
 */
export function lintLegacyResidue(text, { file = '<inline>' } = {}) {
  const hits = [];
  const cleanupContext = [
    /^\s*#/, // 注释行：文档/口径说明，不产出
    /^\s*RETIRED_SKILLS\+?=/, // 退役清单声明（含 SKILLS+= 追加形态）
    /\brm\s+-f\b/, // 删旧入口
    /退役|残链|反向断言/, // 清理词汇（echo 回显 / C2 断言注释）
    /\]\s*\|\|\s*\[\s*-[eLf]\b/, // 双侧存在守卫 `[ -e ] || [ -L ]`（防复活断言；`&&` 接产出动词的不豁免）
  ];
  text.split('\n').forEach((line, i) => {
    if (cleanupContext.some((re) => re.test(line))) return;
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
    lintLegacyResidue('SKILLS="lt-plan lt-execute lt-review"')[0].tokens,
    ['lt-plan', 'lt-execute', 'lt-review'],
    '一行三个退役名全抓（产出清单形态；RETIRED_SKILLS= 退役清单属清理语境另测）',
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

test('L4 lint 函数：边界——退役清理语境放行（清单/rm/注释/防复活断言），产出仍抓', () => {
  assert.deepEqual(
    lintLegacyResidue('RETIRED_SKILLS="lt-plan lt-execute lt-review socai-run lexi-find-skills"'),
    [],
    '退役清单行是拆死链不是产死链（C2）',
  );
  assert.deepEqual(
    lintLegacyResidue('rm -f "$BIN_DIR/socai" "$BIN_DIR/ma" "$BIN_DIR/ma-call"'),
    [],
    'rm 清理行放行',
  );
  assert.deepEqual(
    lintLegacyResidue('# C2：v1 入口 ma-call 退役，装新时顺手清掉'),
    [],
    '注释行放行',
  );
  assert.deepEqual(
    lintLegacyResidue('echo "  ✓ ma-call 已退役清理"'),
    [],
    '防复活断言回显（退役词汇）放行',
  );
  assert.deepEqual(
    lintLegacyResidue('if [ -e "$BIN_DIR/ma-call" ] || [ -L "$BIN_DIR/ma-call" ]; then'),
    [],
    '存在性守卫（防复活）放行',
  );
  assert.equal(
    lintLegacyResidue('place_file "$REPO/socai-call.mjs" "$BIN_DIR/ma-call"').length,
    1,
    '产出 ma-call 入口仍抓',
  );
  assert.equal(
    lintLegacyResidue('[ -e "$BIN_DIR/ma-call" ] && ln -s "$REPO/x" "$BIN_DIR/ma-call"').length,
    1,
    '守卫后接产出动词（ln -s）仍抓',
  );
});

test('L4 真文件扫描：install.sh 无 v1/v2 残留', () => {
  const violations = lintLegacyResidue(readFileSync(path.join(root, 'install.sh'), 'utf8'), { file: 'install.sh' });
  const detail = violations.map((v) => `install.sh:${v.line} ${v.tokens.join(',')}`).join('\n  ');
  assert.deepEqual(violations, [], `install.sh v1/v2 残留（ma-call/.config/ma/lt-*）：\n  ${detail}`);
});

/** L5 allowlist：.claude/skills/ 允许的一级目录名（后续收窄在此改） */
export const SKILLS_ALLOWLIST = [
  'socai',
  'socai-spike',
  'socai-plan',
  'socai-attack',
  'socai-run',
];

/**
 * L5 lint：扫 skillsDir 一级目录名，返回不在 allowlist 的 [{ dir }]。
 */
export function lintSkillsAllowlist(skillsDir) {
  // N7：目录判定用 statSync（follow symlink）——dirent.isDirectory 是 lstat 语义，
  // symlink→目录（install.sh 软链安装形态）会被当文件静默漏判，孤儿目录检测出现盲区。
  return readdirSync(skillsDir, { withFileTypes: true })
    .map((e) => path.join(skillsDir, e.name))
    .filter((p) => statSync(p).isDirectory())
    .map((p) => path.basename(p))
    .filter((name) => !SKILLS_ALLOWLIST.includes(name))
    .map((dir) => ({ dir }));
}

test('L5 lint 函数：fixture 临时多造 foo/ 目录 → 抓到', () => {
  const tmp = mkdtempSync(path.join(tmpdir(), 'text-lint-l5-'));
  try {
    mkdirSync(path.join(tmp, 'foo'));
    mkdirSync(path.join(tmp, 'socai'));
    assert.deepEqual(lintSkillsAllowlist(tmp), [{ dir: 'foo' }], 'allowlist 外目录应被抓');
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test('L5 真文件扫描：.claude/skills/ 一级目录全在 allowlist', () => {
  const violations = lintSkillsAllowlist(path.join(root, '.claude/skills'));
  assert.deepEqual(
    violations,
    [],
    `allowlist 外的 skill 目录（补 SKILLS=/README 或删目录）：${violations.map((v) => v.dir).join(', ')}`,
  );
});

/**
 * L6：install.sh 的 SKILLS="..." 列表 → [name]。
 * grep 确认 install.sh 目前只有一行式 `SKILLS="..."`（无 `SKILLS+=` 追加形态）；解析仍按多行合并——
 * `SKILLS+=` 追加行也计入，防 install.sh 日后改追加形态时 lint 漏读装了没宣传的 skill。
 */
export function parseSkillsList(installShText) {
  const names = [];
  for (const m of installShText.matchAll(/^SKILLS\+?="(.+)"$/gm)) {
    names.push(...m[1].trim().split(/\s+/));
  }
  return names;
}

/** L6：README「仓库里有什么」节表格里首列含 .claude/skills/<name>/ 的行 → [name]（容忍反引号；只认 | 开头的表格行，节内 prose 提及不算） */
export function parseReadmeSkillRows(readmeText) {
  const lines = readmeText.split('\n');
  const start = lines.findIndex((l) => l.includes('仓库里有什么'));
  if (start === -1) return [];
  const names = [];
  for (let i = start + 1; i < lines.length; i++) {
    if (lines[i].startsWith('## ')) break; // 节到下一个标题止
    if (!lines[i].startsWith('|')) continue; // 只认表格行——prose 提及 .claude/skills/<name>/ 不是 skill 清单行
    const m = lines[i].match(/\.claude\/skills\/([a-z0-9-]+)\//);
    if (m) names.push(m[1]);
  }
  return names;
}

test('L6 lint 函数：fixture README 少一行 → SKILLS 与 README 集合不等被抓', () => {
  const installSh = 'SKILLS="socai socai-plan socai-run socai-attack socai-spike"\n';
  const readmeFull = [
    '## 仓库里有什么',
    '',
    '| 路径 | 角色 |',
    '|------|------|',
    '| `.claude/skills/socai/` | 编排 |',
    '| `.claude/skills/socai-plan/` | 计划 |',
    '| `.claude/skills/socai-run/` | gates |',
    '| `.claude/skills/socai-attack/` | review |',
    '| `.claude/skills/socai-spike/` | 证伪 |',
  ].join('\n');
  const readmeMissingOne = readmeFull.replace('| `.claude/skills/socai-spike/` | 证伪 |', '');
  const full = new Set(parseReadmeSkillRows(readmeFull));
  const missing = new Set(parseReadmeSkillRows(readmeMissingOne));
  assert.deepEqual(parseSkillsList(installSh), ['socai', 'socai-plan', 'socai-run', 'socai-attack', 'socai-spike']);
  assert.ok(full.size === 5, '完整 README 应解析出 5 行');
  assert.ok(missing.size === 4, '少一行的 README 应解析出 4 行');
  assert.notDeepEqual(
    [...new Set(parseSkillsList(installSh))].sort(),
    [...missing].sort(),
    'README 少一行 → 两边集合不等（lint 应报）',
  );
  assert.deepEqual([...full].sort(), [...new Set(parseSkillsList(installSh))].sort(), '完整时相等');
});

test('L6 lint 函数：节内 prose 提及 .claude/skills/<name>/ 不算 skill 行', () => {
  const readme = [
    '## 仓库里有什么',
    '',
    '统一入口在 `.claude/skills/socai/`，下表是完整清单。',
    '| 路径 | 角色 |',
    '|------|------|',
    '| `.claude/skills/socai/` | 编排 |',
  ].join('\n');
  assert.deepEqual(parseReadmeSkillRows(readme), ['socai'], 'prose 行不计入 skill 清单，表格行计 1');
});

test('L6 真文件扫描：install.sh SKILLS == README「仓库里有什么」skill 行', () => {
  const installed = [...new Set(parseSkillsList(readFileSync(path.join(root, 'install.sh'), 'utf8')))].sort();
  const documented = [...new Set(parseReadmeSkillRows(readFileSync(path.join(root, 'README.md'), 'utf8')))].sort();
  assert.deepEqual(
    installed,
    documented,
    `SKILLS= 与 README 表不同步——install=${installed.join(',')} readme=${documented.join(',')}`,
  );
});

const HAND_COPIED_COUNT_RE = /\d+ (?:测试绿|pass|tests)/;

/**
 * L7 lint：扫手抄测试计数（/\d+ (测试绿|pass|tests)/），返回命中 [{ file, line, text }]。
 */
export function lintHandCopiedCounts(text, { file = '<inline>' } = {}) {
  const hits = [];
  text.split('\n').forEach((line, i) => {
    if (HAND_COPIED_COUNT_RE.test(line)) hits.push({ file, line: i + 1, text: line.trim() });
  });
  return hits;
}

test('L7 lint 函数：内联 fixture 抓「329 测试绿」', () => {
  const hits = lintHandCopiedCounts('全部完成，329 测试绿。\n');
  assert.equal(hits.length, 1, '手抄计数应被抓');
  assert.equal(hits[0].line, 1);
  assert.deepEqual(lintHandCopiedCounts('跑 node --test 看 pass/fail（计数以命令输出为准）'), [], '无数字前缀的提及放行');
});

test('L7 真文件扫描：docs/socai-guide.md 无手抄测试计数', () => {
  const violations = lintHandCopiedCounts(readFileSync(path.join(root, 'docs/socai-guide.md'), 'utf8'), {
    file: 'docs/socai-guide.md',
  });
  const detail = violations.map((v) => `${v.file}:${v.line} ${v.text}`).join('\n  ');
  assert.deepEqual(violations, [], `手抄测试计数必过期（改指测试命令）：\n  ${detail}`);
});

test('lint 函数：内联 fixture 抓「见 B05」', () => {
  const hits = lintBatchIdRefs('产物验收走 check-artifact.sh（协议见 B05；非 0 → 停）。\n');
  assert.equal(hits.length, 1, '应抓到 1 处');
  assert.deepEqual(hits[0].tokens, ['B05']);
  assert.equal(hits[0].line, 1);
});

test('lint 函数：词边界——B1 一位数不违规，B05/b05/B10/B123/I8/I12 违规', () => {
  assert.deepEqual(lintBatchIdRefs('按 B1 schema 处理，v3 与 schema:2 均不涉及。'), [], 'B1/杂token 不该命中');
  assert.deepEqual(lintBatchIdRefs('见 B05').map((h) => h.tokens), [['B05']]);
  assert.deepEqual(lintBatchIdRefs('见 b05').map((h) => h.tokens), [['b05']], '小写 b 前缀同样算批次 ID');
  assert.deepEqual(lintBatchIdRefs('B10 前').map((h) => h.tokens), [['B10']]);
  assert.deepEqual(lintBatchIdRefs('见 B123').map((h) => h.tokens), [['B123']], '三位批次号也抓');
  assert.deepEqual(lintBatchIdRefs('B1234 批'), [], '四位数字不是批次 ID（词边界挡住）');
  assert.deepEqual(lintBatchIdRefs('（I8 tamper 基线）').map((h) => h.tokens), [['I8']]);
  assert.deepEqual(lintBatchIdRefs('不计 infra_fails（I12）').map((h) => h.tokens), [['I12']]);
});

test('lint 函数：命中 token 紧邻 specs/ 路径 → 豁免；ADR 行豁免', () => {
  assert.deepEqual(lintBatchIdRefs('协议见 specs/socai/orchestration.spec.md（B05）'), [], 'token 前是 specs/ 路径收尾 → 豁免');
  assert.deepEqual(lintBatchIdRefs('B05 详见 specs/socai/orchestration.spec.md'), [], 'token 后 20 字符内出现 specs/ → 豁免');
  assert.deepEqual(lintBatchIdRefs('守卫设计见 ADR 0007（I8）'), [], 'ADR 行豁免');
});

test('lint 函数：孤立的 specs/ 独立子句不豁免——『重构见 B05；specs/ 目录另有说明』照抓', () => {
  const hits = lintBatchIdRefs('重构见 B05；specs/ 目录另有说明');
  assert.deepEqual(hits.map((h) => h.tokens), [['B05']], '两个独立子句（；分隔）不构成紧邻，B05 应被抓');
});

test('L2 真文件扫描：编排者文案无批次 ID 断链 token', () => {
  const violations = l2ScanTargets().flatMap((rel) => {
    const abs = path.join(root, rel);
    return lintBatchIdRefs(readFileSync(abs, 'utf8'), { file: rel });
  });
  const detail = violations.map((v) => `${v.file}:${v.line} ${v.tokens.join(',')}`).join('\n  ');
  assert.deepEqual(violations, [], `批次 ID 断链（改 spec 节名或描述词）：\n  ${detail}`);
});

/** L8 禁锚：行为已由 socai-batch.test.mjs 机械覆盖的 gate 名，不得再作 SKILL 散文锚 */
export const L8_GATE_ANCHORS = [
  'E2E_MISSING',
  'TRAILER_MISSING',
  'PASSES_NOT_FLIPPED',
  'fixer_exhausted',
  'NO_GATE_EVENT',
  'review_retry',
];

function escapeRe(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * L8 lint：扫源码里被禁 gate 名作 SKILL 散文锚（形状无关），返回违规 [{ gate, line, text }]。
 * 抓三种 SKILL 断言形态（正则字面量 / 引号字符串都算）：
 *   assert.match(SKILL, /<gate>/) · assert.doesNotMatch(SKILL, /…<gate>/…) · assert.ok(SKILL.includes('<gate>'))
 * spec 锚（assert.match(spec, …) 等非 SKILL 目标）不禁——spec 节名仍是合法锚点。
 * 边界：仅断言目标参数内命中才算（match 形态只看正则字面量段，includes 形态要求引号紧贴 gate 名），
 * 失败消息参数里的 gate 名不算。
 */
export function lintSkillGateAnchors(src) {
  const shapes = L8_GATE_ANCHORS.map((g) => {
    const e = escapeRe(g);
    return {
      gate: g,
      re: new RegExp(
        `assert\\.match\\(\\s*SKILL\\s*,\\s*/[^/\\n]*${e}` +
          `|assert\\.doesNotMatch\\(\\s*SKILL\\s*,\\s*/[^/\\n]*${e}` +
          `|assert\\.ok\\(\\s*SKILL\\.includes\\(\\s*['"\`]${e}['"\`]`,
      ),
    };
  });
  const hits = [];
  src.split('\n').forEach((line, i) => {
    for (const { gate, re } of shapes) {
      if (re.test(line)) hits.push({ gate, line: i + 1, text: line.trim() });
    }
  });
  return hits;
}

/** L9 禁词：消融实验临时标记（裁决处置后不允许再出现在 agent-facing 文本里） */
export const L9_ABLATION_MARK = 'ablation:drop';

/**
 * L9 lint：逐行扫 ablation:drop 标记，返回命中 [{ file, line, text }]。
 */
export function lintAblationMarkers(text, { file = '<inline>' } = {}) {
  const hits = [];
  text.split('\n').forEach((line, i) => {
    if (line.includes(L9_ABLATION_MARK)) hits.push({ file, line: i + 1, text: line.trim() });
  });
  return hits;
}

/** L9 扫描集：.claude/skills/** 与 .claude/agents/** 全部文件（递归） */
export function l9ScanTargets() {
  const targets = [];
  for (const dir of ['.claude/skills', '.claude/agents']) {
    const walk = (d) => {
      for (const e of readdirSync(d, { withFileTypes: true })) {
        const p = path.join(d, e.name);
        // N7：statSync（follow symlink）判目录——dirent.isDirectory 会把 symlink→目录当文件推进 targets，
        // 下游 readFileSync 即 EISDIR。stat 失败（悬空 symlink）也按文件推：由读文件侧 fail-closed 记违规。
        const isDir = (() => { try { return statSync(p).isDirectory(); } catch { return false; } })();
        if (isDir) walk(p);
        else targets.push(p);
      }
    };
    walk(path.join(root, dir));
  }
  return targets;
}

test('L9 lint 函数：内联 fixture 抓 ablation:drop 开/闭标记', () => {
  const hits = lintAblationMarkers('铁律正文。<!-- ablation:drop -->历史理由。<!-- /ablation:drop -->\n');
  assert.equal(hits.length, 1, '同一行成对标记按行记 1 处');
  assert.equal(hits[0].line, 1);
  assert.deepEqual(lintAblationMarkers('普通条文，无任何实验标记。\n'), [], '无标记放行');
});

test('L9 lint 函数：标记拆两行也各记一处', () => {
  const hits = lintAblationMarkers('正文。\n<!-- ablation:drop -->\n理由段。\n<!-- /ablation:drop -->\n尾声。\n');
  assert.deepEqual(hits.map((h) => h.line), [2, 4], '开/闭标记各占一行各记一处');
});

test('L9 真文件扫描：.claude/skills/** 与 .claude/agents/** 无 ablation:drop 残留', () => {
  const targets = l9ScanTargets();
  assert.ok(targets.length > 0, '扫描集不应为空');
  // N7：读文件对目录/悬空 symlink（EISDIR/ENOENT 等）→ 记一条违规并继续（fail-closed 语义不变：
  // 扫不了的路径必须可见可数，不许静默漏扫也不许整测崩溃）。
  const violations = targets.flatMap((abs) => {
    try {
      return lintAblationMarkers(readFileSync(abs, 'utf8'), { file: abs });
    } catch (e) {
      return [{ file: abs, line: 0, text: `不可读（${e.code || e.message}）——L9 扫描集含非常规路径` }];
    }
  });
  const detail = violations.map((v) => `${v.file}:${v.line} ${v.text}`).join('\n  ');
  assert.deepEqual(
    violations,
    [],
    `ablation 标记段未收口（按审查裁决：删段或去标记留内容，ablation 未跑不重开）：\n  ${detail}`,
  );
});

test('L8 lint 函数：形状无关——SKILL 断言三形态均抓，spec 锚与失败消息放行', () => {
  const bad = [
    `assert.match(SKILL, /E2E_MISSING/);`,
    `assert.doesNotMatch(SKILL, /review_retry/);`,
    `assert.ok(SKILL.includes('fixer_exhausted'));`,
    `assert.ok(SKILL.includes("TRAILER_MISSING"));`,
  ].join('\n');
  const hits = lintSkillGateAnchors(bad);
  assert.equal(hits.length, 4, '临时副本含禁用形态 → 检测函数应逐处返回违规');
  assert.deepEqual(hits.map((h) => h.gate), ['E2E_MISSING', 'review_retry', 'fixer_exhausted', 'TRAILER_MISSING']);
  assert.deepEqual(
    lintSkillGateAnchors([
      `assert.match(spec, /E2E_MISSING/);`, // spec 锚不禁
      `assert.match(SKILL, /baseline=clean-cut/, '缺 E2E_MISSING');`, // gate 名在失败消息参数 → 放行
      `assert.ok(SKILL.includes('not_a_gate'));`,
    ].join('\n')),
    [],
    'spec 锚 / 非禁词 / 消息参数里的 gate 名均放行',
  );
});

test('L8 真文件扫描：protocol-baseline keep 注释 ≥15 且 gate 名不再作 SKILL 散文锚（形状无关）', () => {
  const src = readFileSync(path.join(root, 'test-fixtures/protocol-baseline.test.mjs'), 'utf8');
  const keepCount = (src.match(/\/\/ keep:/g) ?? []).length;
  assert.ok(keepCount >= 15, `判断铁律锚必须带 // keep: 理由：实际 ${keepCount} < 15`);
  const violations = lintSkillGateAnchors(src);
  assert.deepEqual(
    violations,
    [],
    `gate 名不得再作 SKILL 散文锚（行为测试在 socai-batch.test.mjs；spec 锚 assert.match(spec,…) 不禁）：\n  ${violations
      .map((v) => `:${v.line} ${v.gate}`)
      .join('\n  ')}`,
  );
});

// L10 lint：退役 run 循环散文残留禁令（run-loop-retire 删 socai-batch run/finish 后的收口守卫）。
// dispatch 剩 9 个机械件动词——面向「现在怎么跑」的入口文档再教读者 `socai-batch run` /
// `--max-waves` / `socai-batch finish` / `finish --distill` 就是断链（命令不存在）。
// 扫描集 = 现行入口文档（README / AGENTS / guide / config-map / bug-memory.spec）。
// 不进扫描集：ma-v3 spec（v3 run 循环历史契约，头注已标退役指 ADR 0003）、socai-plan SKILL
//   （残留被 protocol-baseline run.json 字段锚钉死，PR followup）、ADR 与 docs/orchestration-run-*.md
//   （历史叙述）。run-log.sh 是活文件（socai-call plan-review/eval 仍用），不入禁词。
// 豁免（行级）：含「退役」「ADR」的行——写退役事实本身合法（AGENTS 机械件行 / guide 动词表口径）。
export const L10_RETIRED_RUN_TOKENS = ['socai-batch run', '--max-waves', 'socai-batch finish', 'finish --distill'];

export function lintRetiredRunRefs(text, { file = '<inline>' } = {}) {
  const hits = [];
  text.split('\n').forEach((line, i) => {
    if (/退役|ADR/.test(line)) return;
    const tokens = L10_RETIRED_RUN_TOKENS.filter((t) => line.includes(t));
    if (tokens.length) hits.push({ file, line: i + 1, tokens });
  });
  return hits;
}

export function l10ScanTargets() {
  return ['README.md', 'AGENTS.md', 'docs/socai-guide.md', 'docs/socai-config-map.md', 'specs/socai/bug-memory.spec.md'];
}

test('L10 lint 函数：内联 fixture 抓 run/finish 退役命令引用；退役事实行与裸词放行', () => {
  assert.deepEqual(
    lintRetiredRunRefs('跑：`socai-batch run --slug S`（attended 用 --max-waves 1）\n').map((h) => h.tokens),
    [['socai-batch run', '--max-waves']],
    '同行两 token 各记',
  );
  assert.equal(lintRetiredRunRefs('ingest 由 socai-batch `finish --distill=done` 触发').length, 1, 'finish --distill 抓');
  assert.deepEqual(
    lintRetiredRunRefs('| `socai-batch` | 机械件：verify / flip / …（run 循环退役，ADR 0003） |'),
    [],
    '退役事实行（含退役/ADR）放行',
  );
  assert.deepEqual(lintRetiredRunRefs('`socai-batch report` 出日报；run-log.sh 是活文件'), [], '活命令与活文件名放行');
});

test('L10 真文件扫描：现行入口文档无退役 run/finish 命令引用', () => {
  const violations = l10ScanTargets().flatMap((rel) => {
    const abs = path.join(root, rel);
    return lintRetiredRunRefs(readFileSync(abs, 'utf8'), { file: rel });
  });
  const detail = violations.map((v) => `${v.file}:${v.line} ${v.tokens.join(',')}`).join('\n  ');
  assert.deepEqual(
    violations,
    [],
    `退役 run 循环散文残留（现行口径：原生编排循环 + 机械件动词；见 specs/socai/native-orchestration.spec.md / ADR 0003）：\n  ${detail}`,
  );
});
