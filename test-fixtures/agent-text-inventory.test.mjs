// agent-text-inventory.test.mjs — inv-inventory-collect：agent-facing 文本盘点（文件/tier/字节/JSON）
// 跑法：node --test test-fixtures/agent-text-inventory.test.mjs
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.join(here, '..');
const MODULE = path.join(repoRoot, 'scripts/agent-text-inventory.mjs');

const { collect, runCli } = await import(MODULE);

// ---- fixture 常量（期望字节由同一常量推导，锁死 description 解析语义）----
const AGENT_DESC = 'socai executor helper agent';
const LIVE_DESC_LINES = ['live skill line one', 'live skill line two'];
const DEAD_DESC_LINES = ['disabled skill desc one', 'disabled skill desc two'];
const LIVE_DESC_VALUE = LIVE_DESC_LINES.join(' '); // folded `>-` 折行 → 单空格
const DEAD_DESC_VALUE = DEAD_DESC_LINES.join(' ');
const TIER0_EXPECT = Buffer.byteLength(AGENT_DESC, 'utf8') + Buffer.byteLength(LIVE_DESC_VALUE, 'utf8');

const EXPECTED_PATHS = [
  'AGENTS.md',
  'README.md',
  'docs/g.md',
  'docs/socai-guide.md',
  'docs/decisions/1.md',
  'specs/x.spec.md',
  '.claude/agents/a.md',
  '.claude/agents/unclosed.md',
  '.claude/skills/live-skill/SKILL.md',
  '.claude/skills/live-skill/references/ref.md',
  '.claude/skills/live-skill/_runtime/do.prompt.md',
  '.claude/skills/dead-skill/SKILL.md',
  '.claude/skills/dead-skill/references/dead-ref.md',
];

/** 一次性造一个封闭 fixture 仓（含排除目录噪声 + 双通道 ref 源）。 */
function makeFixture() {
  const dir = mkdtempSync(path.join(tmpdir(), 'socai-ati-'));
  const w = (rel, content) => {
    const p = path.join(dir, rel);
    mkdirSync(path.dirname(p), { recursive: true });
    writeFileSync(p, content);
  };
  w('AGENTS.md', '# AGENTS\nroot instructions\n');
  w('README.md', '# README\nread me more\n');
  w('docs/g.md', '# g\nplain guide\n');
  w('docs/socai-guide.md', '# socai guide\nlonger guide body\n');
  w('docs/decisions/1.md', '# decision one\nchoose beta\n');
  w('specs/x.spec.md', '# spec x\nspec body here\n');
  w('.claude/agents/a.md', `---\nname: a\ndescription: ${AGENT_DESC}\ntools: Read\n---\nagent body here\n`);
  w('.claude/agents/unclosed.md', '---\nname: u\ndescription: never closed\nno closing fence anywhere\n');
  w(
    '.claude/skills/live-skill/SKILL.md',
    `---\nname: live-skill\ndescription: >-\n  ${LIVE_DESC_LINES.join('\n  ')}\n---\nlive body\n`
  );
  w('.claude/skills/live-skill/references/ref.md', '# live ref\nbody\n');
  w('.claude/skills/live-skill/_runtime/do.prompt.md', 'PROMPT do it\n');
  w(
    '.claude/skills/dead-skill/SKILL.md',
    `---\nname: dead-skill\ndisable-model-invocation: true\ndescription: >-\n  ${DEAD_DESC_LINES.join('\n  ')}\n---\ndead body\n`
  );
  w('.claude/skills/dead-skill/references/dead-ref.md', '# dead ref\nmore body\n');
  // 排除目录噪声：一个都不能进结果
  w('.socai/x.md', 'noise socai\n');
  w('node_modules/y/z.md', 'noise nm\n');
  w('logs/snapshots/s.md', 'noise snap\n');
  w('logs/runs/r.md', 'noise runs\n');
  w('test-fixtures/f.md', 'noise tf\n');
  w('plans/p.md', 'noise plans\n');
  // ref 双通道源：*.mjs / *.sh 里 grep basename
  w('tool.mjs', '// mentions .claude/agents/a.md in a comment\n');
  w('test-fixtures/probe.test.mjs', '// test mentions SKILL.md basename\n');
  return dir;
}

test('collect：候选集精确命中，排除目录全数挡下（.socai/node_modules/logs/snapshots/runs/test-fixtures/plans）', () => {
  const dir = makeFixture();
  try {
    const inv = collect(dir);
    const got = inv.files.map((f) => f.path).sort();
    assert.deepEqual(got, EXPECTED_PATHS.slice().sort());
    assert.equal(inv.files.length, EXPECTED_PATHS.length);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('tier 0：只算非 disable 的 skill/agent description 值字节；disable 的 SKILL.md description 不进 by_tier["0"]', () => {
  const dir = makeFixture();
  try {
    const inv = collect(dir);
    assert.equal(inv.by_tier['0'], TIER0_EXPECT);
    const dead = inv.files.find((f) => f.path === '.claude/skills/dead-skill/SKILL.md');
    assert.equal(dead.tier, 2);
    assert.equal(dead.disable_model_invocation, true);
    assert.equal(dead.description_bytes, Buffer.byteLength(DEAD_DESC_VALUE, 'utf8'));
    const deadRef = inv.files.find((f) => f.path === '.claude/skills/dead-skill/references/dead-ref.md');
    assert.equal(deadRef.kind, 'skill-reference');
    assert.equal(deadRef.tier, 2);
    const liveRef = inv.files.find((f) => f.path === '.claude/skills/live-skill/references/ref.md');
    assert.equal(liveRef.tier, 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('agent：tier 1 + description_bytes 等于实际 description 值字节；frontmatter 无闭合 → null 不崩', () => {
  const dir = makeFixture();
  try {
    const inv = collect(dir);
    const agent = inv.files.find((f) => f.path === '.claude/agents/a.md');
    assert.equal(agent.kind, 'agent');
    assert.equal(agent.tier, 1);
    assert.equal(agent.description_bytes, Buffer.byteLength(AGENT_DESC, 'utf8'));
    assert.equal(agent.disable_model_invocation, false);
    const unclosed = inv.files.find((f) => f.path === '.claude/agents/unclosed.md');
    assert.equal(unclosed.description_bytes, null);
    assert.equal(unclosed.tier, 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('kind/tier：specs→spec、docs/decisions→decision、docs→guide 均 tier 3；docs/socai-guide.md→tier 1；_runtime/*.prompt.md→prompt tier 3', () => {
  const dir = makeFixture();
  try {
    const inv = collect(dir);
    const byPath = new Map(inv.files.map((f) => [f.path, f]));
    assert.equal(byPath.get('specs/x.spec.md').kind, 'spec');
    assert.equal(byPath.get('specs/x.spec.md').tier, 3);
    assert.equal(byPath.get('docs/decisions/1.md').kind, 'decision');
    assert.equal(byPath.get('docs/decisions/1.md').tier, 3);
    assert.equal(byPath.get('docs/g.md').kind, 'guide');
    assert.equal(byPath.get('docs/g.md').tier, 3);
    assert.equal(byPath.get('docs/socai-guide.md').kind, 'guide');
    assert.equal(byPath.get('docs/socai-guide.md').tier, 1);
    assert.equal(byPath.get('README.md').tier, 3);
    const prompt = byPath.get('.claude/skills/live-skill/_runtime/do.prompt.md');
    assert.equal(prompt.kind, 'prompt');
    assert.equal(prompt.tier, 3);
    // 逐文件形状：anchors 恒 []；docs/g.md 行数/max_line_len 可精确锁
    for (const f of inv.files) {
      assert.deepEqual(f.anchors, []);
      assert.equal(typeof f.bytes, 'number');
      assert.ok(f.lines >= 1);
      assert.ok(f.max_line_len >= 1);
    }
    const g = byPath.get('docs/g.md');
    assert.equal(g.lines, 2);
    assert.equal(g.max_line_len, Buffer.byteLength('plain guide', 'utf8'));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('script_refs/test_refs：仓内 *.mjs/*.sh grep basename 命中即列（test 通道认 test-fixtures/ 或 *.test.mjs）', () => {
  const dir = makeFixture();
  try {
    const inv = collect(dir);
    const agent = inv.files.find((f) => f.path === '.claude/agents/a.md');
    assert.deepEqual(agent.script_refs, ['tool.mjs']);
    const deadRef = inv.files.find((f) => f.path === '.claude/skills/dead-skill/references/dead-ref.md');
    assert.deepEqual(deadRef.script_refs, []);
    const liveSkill = inv.files.find((f) => f.path === '.claude/skills/live-skill/SKILL.md');
    assert.ok(liveSkill.test_refs.includes('test-fixtures/probe.test.mjs'));
    assert.equal(liveSkill.script_refs.includes('tool.mjs'), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('汇总不变量：files 按 bytes 降序、total_bytes = Σ bytes、by_tier 覆盖 0..3 四键', () => {
  const dir = makeFixture();
  try {
    const inv = collect(dir);
    for (let i = 1; i < inv.files.length; i++) {
      const prev = inv.files[i - 1];
      const cur = inv.files[i];
      assert.ok(prev.bytes > cur.bytes || (prev.bytes === cur.bytes && prev.path < cur.path));
    }
    assert.equal(inv.total_bytes, inv.files.reduce((s, f) => s + f.bytes, 0));
    assert.deepEqual(Object.keys(inv.by_tier).sort(), ['0', '1', '2', '3']);
    const tier3 = inv.files.filter((f) => f.tier === 3).reduce((s, f) => s + f.bytes, 0);
    assert.equal(inv.by_tier['3'], tier3);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('--json：stdout 单行可 JSON.parse，stderr 不混入；无参表格式 exit 0', () => {
  const dir = makeFixture();
  try {
    const j = spawnSync(process.execPath, [MODULE, '--json', dir], { encoding: 'utf8' });
    assert.equal(j.status, 0, `stderr=${j.stderr}`);
    assert.equal(j.stderr, '');
    const lines = j.stdout.trim().split('\n');
    assert.equal(lines.length, 1);
    const parsed = JSON.parse(lines[0]);
    assert.equal(parsed.files.length, EXPECTED_PATHS.length);
    assert.equal(parsed.by_tier['0'], TIER0_EXPECT);
    // 无参（默认人读表）也 exit 0，且 stdout 不吐 JSON 大括号开头
    const t = spawnSync(process.execPath, [MODULE, dir], { encoding: 'utf8' });
    assert.equal(t.status, 0, `stderr=${t.stderr}`);
    assert.ok(!t.stdout.trimStart().startsWith('{'));
    assert.ok(t.stdout.includes('path'));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('空仓：collect → files:[] total_bytes 0；CLI 无参 exit 0', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'socai-ati-empty-'));
  try {
    const inv = collect(dir);
    assert.deepEqual(inv.files, []);
    assert.equal(inv.total_bytes, 0);
    assert.equal(inv.by_tier['0'], 0);
    const r = spawnSync(process.execPath, [MODULE], { encoding: 'utf8', cwd: dir });
    assert.equal(r.status, 0, `stderr=${r.stderr}`);
    // 进程内 runCli 也返回 0
    assert.equal(runCli([dir]), 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ---- --anchors：文本锚点盘点 ----

const ANCHOR_TEST_REL = 'test-fixtures/anchors.test.mjs';
// 行号锁定：1-3 import、4 const root、5 const SKILL、6-8 三条 assert.match
const ANCHOR_TEST_SRC = [
  "import assert from 'node:assert/strict';",
  "import { readFileSync } from 'node:fs';",
  "import path from 'node:path';",
  'const root = process.cwd();',
  "const SKILL = readFileSync(path.join(root, '.claude/skills/s/SKILL.md'), 'utf8');",
  'assert.match(SKILL, /one/);',
  'assert.match(SKILL, /two/);',
  'assert.match(SKILL, /three/);',
].join('\n');
// pattern b（路径常量 + readFileSync(VAR) 解引用）：断言行 4、5
const PIN_TEST_SRC = [
  'const ROOT = process.cwd();',
  "const SKILL_PATH = path.join(ROOT, '.claude/skills/s/SKILL.md');",
  "const TEXT = readFileSync(SKILL_PATH, 'utf8');",
  "assert.ok(TEXT.includes('needle'));",
  "assert.ok(!TEXT.includes('poison'));",
].join('\n');

/** anchors 专用 fixture：一个 SKILL.md + 两个钉它的 test 文件（pattern a / pattern b 各一）。 */
function makeAnchorsFixture() {
  const dir = mkdtempSync(path.join(tmpdir(), 'socai-ati-anchor-'));
  const w = (rel, content) => {
    const p = path.join(dir, rel);
    mkdirSync(path.dirname(p), { recursive: true });
    writeFileSync(p, content);
  };
  w('.claude/skills/s/SKILL.md', '# s\none two three needle\n');
  w(ANCHOR_TEST_REL, ANCHOR_TEST_SRC + '\n');
  w('test-fixtures/pin.test.mjs', PIN_TEST_SRC + '\n');
  return dir;
}

test('anchors：--anchors 开启时 pattern a 直接映射（count=3、lines 精确、test 路径正确）', () => {
  const dir = makeAnchorsFixture();
  try {
    const inv = collect(dir, { anchors: true });
    const skill = inv.files.find((f) => f.path === '.claude/skills/s/SKILL.md');
    const entry = skill.anchors.find((a) => a.test === ANCHOR_TEST_REL);
    assert.ok(entry, `应含 ${ANCHOR_TEST_REL}，实际 ${JSON.stringify(skill.anchors)}`);
    assert.equal(entry.count, 3);
    assert.deepEqual(entry.lines, [6, 7, 8]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('anchors：pattern b 路径常量经 readFileSync(VAR) 解引用后计数；同一 md 多 test 文件多条', () => {
  const dir = makeAnchorsFixture();
  try {
    const inv = collect(dir, { anchors: true });
    const skill = inv.files.find((f) => f.path === '.claude/skills/s/SKILL.md');
    const pin = skill.anchors.find((a) => a.test === 'test-fixtures/pin.test.mjs');
    assert.ok(pin, `应含 pin.test.mjs，实际 ${JSON.stringify(skill.anchors)}`);
    assert.equal(pin.count, 2);
    assert.deepEqual(pin.lines, [4, 5]);
    assert.equal(skill.anchors.length, 2);
    const total = skill.anchors.reduce((s, a) => s + a.count, 0);
    assert.equal(total, 5);
    // 条目形状：只含 test/count/lines 三键，lines 升序且与 count 等长
    for (const a of skill.anchors) {
      assert.deepEqual(Object.keys(a).sort(), ['count', 'lines', 'test']);
      assert.equal(a.lines.length, a.count);
      assert.deepEqual(a.lines, a.lines.slice().sort((x, y) => x - y));
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('anchors：默认（无 opts / 空对象）anchors 恒 []，与现行为完全一致', () => {
  const dir = makeAnchorsFixture();
  try {
    for (const inv of [collect(dir), collect(dir, {}), collect(dir, { anchors: false })]) {
      const skill = inv.files.find((f) => f.path === '.claude/skills/s/SKILL.md');
      assert.deepEqual(skill.anchors, []);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('anchors：真仓 smoke——SKILL.md 锚点来源 test 文件含 5 个已知钉 SKILL 的测试中至少 3 个；默认模式全 []', () => {
  const inv = collect(repoRoot, { anchors: true });
  const KNOWN = ['protocol-baseline', 'socai-batch', 'check-artifact', 'bug-memory', 'dir-migration'];
  const sources = new Set();
  for (const f of inv.files) for (const a of f.anchors) sources.add(a.test);
  const hit = KNOWN.filter((n) => [...sources].some((t) => t.includes(`/${n}.test.mjs`)));
  assert.ok(
    hit.length >= 3,
    `5 个已知来源至少命中 3 个，实际命中 ${JSON.stringify(hit)}，全部来源 ${JSON.stringify([...sources].sort())}`
  );
  const socaiSkill = inv.files.find((f) => f.path === '.claude/skills/socai/SKILL.md');
  assert.ok(socaiSkill.anchors.length >= 3, `socai/SKILL.md 应被多个 test 文件钉，实际 ${JSON.stringify(socaiSkill.anchors.map((a) => a.test))}`);
  // 默认模式不变
  for (const f of collect(repoRoot).files) assert.deepEqual(f.anchors, []);
});

test('真仓 smoke：collect(repoRoot) files 非空、total_bytes>0、四个 skill 文件 kind/tier 合理', () => {
  const inv = collect(repoRoot);
  assert.ok(inv.files.length > 0);
  assert.ok(inv.total_bytes > 0);
  assert.ok(inv.files.some((f) => f.path === 'AGENTS.md' && f.tier === 1));
  const dead = inv.files.find((f) => f.path === '.claude/skills/socai-spike/SKILL.md');
  if (dead) {
    assert.equal(dead.disable_model_invocation, true);
    assert.equal(dead.tier, 2);
  }
});

// ---- 真仓扫描域缺口（已知项，钉死防假预算）----
// .claude/hooks/ 在 collect() 扫描域外——hooks README 预算键（path:.claude/hooks/README.md ≤2048B）
// 由 text-budget 的 path 直读回落兜住（scripts/text-budget.mjs metric：inventory 无此 path → statSync 实测）。
// 若日后扩 collect() 扫描域到 hooks：同步收敛本断言 + text-budget 回落注释（metric 先查 inventory，
// 不双计，但两口径漂移须有人盯）。
test('真仓扫描域缺口：.claude/hooks/README.md 不在 collect() 域内，text-budget path 键仍实测真字节（≤2048B）', async () => {
  const REL = '.claude/hooks/README.md';
  const inv = collect(repoRoot);
  assert.equal(
    inv.files.some((f) => f.path === REL),
    false,
    'collect() 扫描域已扩到 .claude/hooks/——同步收敛本断言与 scripts/text-budget.mjs 直读回落注释',
  );
  const real = Buffer.byteLength(readFileSync(path.join(repoRoot, REL), 'utf8'));
  assert.ok(real > 0, '真仓 .claude/hooks/README.md 缺失或空');
  const { BUDGETS, check } = await import(path.join(repoRoot, 'scripts/text-budget.mjs'));
  const b = BUDGETS.find((x) => x.key === `path:${REL}`);
  assert.ok(b, 'text-budget BUDGETS 缺 hooks README 键（≤2048B）');
  assert.equal(b.budget, 2048, 'hooks README 预算数字漂移');
  // 假预算探针：阈值压到 real-1 必须爆出 bytes=real——键恒 0 即 inventory/回落双失效
  const probe = check(repoRoot, [{ key: b.key, budget: real - 1, mode: 'fail' }]);
  assert.deepEqual(
    probe.over,
    [{ key: b.key, bytes: real, budget: real - 1 }],
    'path 键恒 0 = 假预算（inventory 不扫 hooks 且 text-budget 回落失效）',
  );
});
