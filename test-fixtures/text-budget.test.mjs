// text-budget.test.mjs — bud-text-budget-script：字节预算 check() + warn/fail CLI 行为契约
// 跑法：node --test test-fixtures/text-budget.test.mjs
// fixture 仓 hermetic（tmpdir）；真仓已零超限（spe-budget-lock 收口）——任何新超限即红。
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.join(here, '..');
const MODULE = path.join(repoRoot, 'scripts/text-budget.mjs');

const { BUDGETS, check, runCli } = await import(MODULE);

const tmps = [];
function makeFixture(rels) {
  const dir = mkdtempSync(path.join(tmpdir(), 'socai-tb-'));
  tmps.push(dir);
  for (const [rel, content] of Object.entries(rels)) {
    const p = path.join(dir, rel);
    mkdirSync(path.dirname(p), { recursive: true });
    writeFileSync(p, content);
  }
  return dir;
}
test.after(() => {
  for (const d of tmps) rmSync(d, { recursive: true, force: true });
});

function runCliIn(args, cwd) {
  return spawnSync(process.execPath, [MODULE, ...args], { cwd, encoding: 'utf8' });
}

/** ASCII 前缀补 'a' 到恰好 n 字节（utf8 下 bytes===length，断言不糊）。 */
function padTo(prefix, n) {
  assert.ok(Buffer.byteLength(prefix, 'utf8') <= n, `prefix 超过目标字节 ${n}`);
  return prefix + 'a'.repeat(n - Buffer.byteLength(prefix, 'utf8'));
}
const SKILL_9000 = padTo('---\ndescription: socai orchestration skill\n---\n\n# socai\n\n', 9000);

test('BUDGETS 常量表：11 条预算键齐全，mode 全 fail（真仓达标零超限，回归即红）', () => {
  assert.equal(BUDGETS.length, 11);
  for (const b of BUDGETS) {
    assert.equal(typeof b.key, 'string');
    assert.equal(typeof b.budget, 'number');
    assert.equal(b.mode, 'fail');
  }
  assert.deepEqual(
    BUDGETS.map((b) => b.key),
    [
      'path:.claude/skills/socai/SKILL.md',
      'path:docs/socai-guide.md',
      'path:.claude/agents/socai-executor.md',
      'path:.claude/agents/socai-reviewer.md',
      'path:AGENTS.md',
      'desc:max',
      'tier:0',
      'tier:2',
      'sum:specs',
      'path:.claude/skills/socai-run/references/gates/README.md',
      'path:.claude/hooks/README.md',
    ],
  );
});

test('fixture SKILL.md 9000B → 恰一行 WARN（exit 0）；--fail → FAIL 前缀（exit 1）', () => {
  assert.equal(Buffer.byteLength(SKILL_9000, 'utf8'), 9000);
  const dir = makeFixture({ '.claude/skills/socai/SKILL.md': SKILL_9000 });

  const warn = runCliIn([], dir);
  assert.equal(warn.status, 0, `warn exit 0, stderr=${warn.stderr}`);
  assert.equal(
    warn.stdout,
    'TEXT_BUDGET_WARN:path:.claude/skills/socai/SKILL.md bytes=9000 budget=2560\n',
  );

  const fail = runCliIn(['--fail'], dir);
  assert.equal(fail.status, 1);
  assert.equal(
    fail.stdout,
    'TEXT_BUDGET_FAIL:path:.claude/skills/socai/SKILL.md bytes=9000 budget=2560\n',
  );
});

test('fixture 全达标 → 无输出 exit 0', () => {
  const dir = makeFixture({
    'AGENTS.md': padTo('', 100),
    'docs/socai-guide.md': padTo('', 100),
    '.claude/agents/socai-executor.md': '---\ndescription: exec\n---\n\nbody\n',
    '.claude/agents/socai-reviewer.md': '---\ndescription: rev\n---\n\nbody\n',
    '.claude/skills/socai/SKILL.md': '---\ndescription: socai\n---\n\nbody\n',
    '.claude/skills/socai-run/references/gates/README.md': padTo('', 100),
    'specs/x.spec.md': padTo('', 100),
  });
  const r = runCliIn([], dir);
  assert.equal(r.status, 0);
  assert.equal(r.stdout, '');
});

test('description 500B 的 agent md → desc:max warn（tier:0 仍达标）', () => {
  const desc = 'x'.repeat(500);
  const dir = makeFixture({ '.claude/agents/big-desc.md': `---\ndescription: ${desc}\n---\n\nbody\n` });
  const r = runCliIn([], dir);
  assert.equal(r.status, 0);
  assert.equal(r.stdout, 'TEXT_BUDGET_WARN:desc:max bytes=500 budget=400\n');

  const result = check(dir, BUDGETS);
  assert.equal(result.ok, false);
  assert.deepEqual(result.over, [{ key: 'desc:max', bytes: 500, budget: 400 }]);
});

test('check() 任意 root：休眠 skill（disable）正文+references 计入 tier:2，其 description 不计 tier:0', () => {
  const skill = '---\ndescription: dormant\ndisable-model-invocation: true\n---\n\nbody\n';
  const ref = padTo('', 200);
  const dir = makeFixture({
    '.claude/skills/old/SKILL.md': skill,
    '.claude/skills/old/references/a.md': ref,
  });
  const expectTier2 = Buffer.byteLength(skill, 'utf8') + Buffer.byteLength(ref, 'utf8');

  const over2 = check(dir, [{ key: 'tier:2', budget: 10, mode: 'warn' }]);
  assert.deepEqual(over2, { ok: false, over: [{ key: 'tier:2', bytes: expectTier2, budget: 10 }] });

  const zero0 = check(dir, [{ key: 'tier:0', budget: 0, mode: 'warn' }]);
  assert.deepEqual(zero0, { ok: true, over: [] });
});

test('--json：stdout 单行 {ok, over:[{key,bytes,budget}]}', () => {
  const dir = makeFixture({ '.claude/skills/socai/SKILL.md': SKILL_9000 });
  const r = runCliIn(['--json'], dir);
  assert.equal(r.status, 0);
  assert.equal(r.stdout.trimEnd().split('\n').length, 1);
  assert.deepEqual(JSON.parse(r.stdout), {
    ok: false,
    over: [{ key: 'path:.claude/skills/socai/SKILL.md', bytes: 9000, budget: 2560 }],
  });
});

test('空仓 / root 读不到 → exit 2 + stderr 用法，stdout 干净', () => {
  const empty = makeFixture({});
  const rEmpty = runCliIn([], empty);
  assert.equal(rEmpty.status, 2);
  assert.ok(rEmpty.stderr.includes('用法') || rEmpty.stderr.toLowerCase().includes('usage'));
  assert.equal(rEmpty.stdout, '');

  const rMissing = runCliIn([path.join(tmpdir(), 'socai-tb-does-not-exist')], tmpdir());
  assert.equal(rMissing.status, 2);
  assert.notEqual(rMissing.stderr, '');
  assert.equal(rMissing.stdout, '');
});

test('真仓 smoke：check(仓库根) over.length === 0（零 warn，新超限即红）；CLI exit 0 且无输出', () => {
  const result = check(repoRoot, BUDGETS);
  // 遗留 desc:max 已由 1f74ce9 清零——真仓应零超限；再冒任何超限（含曾豁免两键）都照红。
  assert.equal(
    result.over.length, 0,
    `真仓出现新超限: ${result.over.map((o) => `${o.key}=${o.bytes}>${o.budget}`).join(', ')}`,
  );
  const cli = runCliIn([], repoRoot);
  assert.equal(cli.status, 0);
  assert.equal(cli.stdout, '', '零超限 → CLI 无 WARN 行');
});

test('真仓 agent md 字节预算：executor ≤3072B / reviewer ≤6144B（pru-executor-reviewer 剪枝红线）', () => {
  for (const [rel, budget] of [
    ['.claude/agents/socai-executor.md', 3072],
    ['.claude/agents/socai-reviewer.md', 6144],
  ]) {
    const bytes = Buffer.byteLength(readFileSync(path.join(repoRoot, rel), 'utf8'));
    assert.ok(bytes <= budget, `${rel}=${bytes}B 超预算 ${budget}B`);
  }
});

test('真仓编排者 SKILL.md 字节预算：≤2560B + SSOT 数字未松绑（skill-shrink-to-run 四步收口）', () => {
  assert.equal(
    BUDGETS.find((b) => b.key === 'path:.claude/skills/socai/SKILL.md').budget, 2560,
    'BUDGETS 的 SKILL 预算被改松（四步脚本口径退役编排散文后的红线）',
  );
  const bytes = Buffer.byteLength(
    readFileSync(path.join(repoRoot, '.claude/skills/socai/SKILL.md'), 'utf8'),
  );
  assert.ok(bytes <= 2560, `.claude/skills/socai/SKILL.md=${bytes}B 超预算 2560B`);
});

// runCli 机制锚：超限 → 1 钉在合成 fixture 上（不依赖真仓瞬时状态）；
// 真仓 sum:specs 遗留超限已清零（ma-v3 spec 分流），--fail 应回 0——回 1 即新遗留混入，照红。

// 预算键全量翻 fail 后的子进程级真仓断言：mode=fail 的每一键在真仓都达标，
// `node scripts/text-budget.mjs --fail` 必须 exit 0 且无 FAIL 行——任何一条回归超限即 exit 1。
test('真仓 --fail 子进程：exit 0 无输出（全部 mode=fail 键真仓达标，bud-budget-flip 收口）', () => {
  const cli = runCliIn(['--fail'], repoRoot);
  assert.equal(
    cli.status, 0,
    `真仓 --fail 回 ${cli.status}，回归超限：${cli.stdout.trim() || cli.stderr.trim()}`,
  );
  assert.equal(cli.stdout, '', '零超限 → 无 FAIL 行');
});
test('runCli(argv) 可直接调用：返回 exit code（合成超限仓 --fail → 1；真仓已达标 → 0）', () => {
  const over = makeFixture({ 'specs/big.md': 'a'.repeat(50000) });
  assert.equal(runCli(['--fail', over]), 1, '合成超限仓 --fail → 1');
  assert.equal(runCli(['--fail', repoRoot]), 0, '真仓预算达标 --fail → 0');
});

test('真仓 gates/README.md 字节预算：≤2048B（ret-socai-run 退役后仅存 gate 速查表）', () => {
  const bytes = Buffer.byteLength(
    readFileSync(path.join(repoRoot, '.claude/skills/socai-run/references/gates/README.md'), 'utf8'),
  );
  assert.ok(bytes <= 2048, `gates/README.md=${bytes}B 超预算 2048B`);
});

test('真仓预算锁：.claude/hooks/README.md ≤2048B，且 path 键实测真字节非 0（inventory 扫描域外 → 直读回落，防恒 0 假预算）', () => {
  const KEY = 'path:.claude/hooks/README.md';
  const b = BUDGETS.find((x) => x.key === KEY);
  assert.ok(b, 'BUDGETS 缺 hooks README 键（no-ask-hook 批新增文件进预算）');
  assert.equal(b.budget, 2048, 'hooks README 预算被改松');
  const real = Buffer.byteLength(readFileSync(path.join(repoRoot, '.claude/hooks/README.md'), 'utf8'));
  assert.ok(real > 0, '真仓 .claude/hooks/README.md 缺失或空文件');
  assert.deepEqual(check(repoRoot, [b]), { ok: true, over: [] }, '真仓 hooks README 超预算');
  // 假预算探针：阈值压到 real-1 必须爆出 bytes=real——键恒 0（inventory 不扫 hooks 又无回落）时这里 over 为空即红
  const probe = check(repoRoot, [{ key: KEY, budget: real - 1, mode: 'fail' }]);
  assert.deepEqual(
    probe.over,
    [{ key: KEY, bytes: real, budget: real - 1 }],
    'path 键未实测到真字节（恒 0 假预算：metric 无直读回落）',
  );
});

test('path 键直读回落：inventory 扫描域外的文件按真字节计，文件缺失按 0（与 path 键口径一致）', () => {
  // .claude/hooks/ 不在 agent-text-inventory collect() 扫描域——预算键仍须量到真字节
  const body = padTo('', 300);
  const dir = makeFixture({ '.claude/hooks/README.md': body });
  const b = { key: 'path:.claude/hooks/README.md', budget: 100, mode: 'fail' };
  assert.deepEqual(
    check(dir, [b]).over,
    [{ key: b.key, bytes: 300, budget: 100 }],
    '扫描域外文件未实测（恒 0 假预算）',
  );
  const miss = check(makeFixture({}), [b]);
  assert.deepEqual(miss.over, [], '文件缺失应按 0（不超），不得抛错');
});

// --- pru-agents-md-descriptions：system prompt 常驻税红线（AGENTS ≤2K / 四 desc ≤400B / tier:0 ≤1.5K） ---

const PRU_DESC_FILES = [
  '.claude/skills/socai/SKILL.md',
  '.claude/skills/socai-spike/SKILL.md',
  '.claude/agents/socai-executor.md',
  '.claude/agents/socai-reviewer.md',
];

test('真仓常驻税：AGENTS.md ≤2048B（pru-agents-md-descriptions 剪枝红线）', () => {
  const bytes = Buffer.byteLength(readFileSync(path.join(repoRoot, 'AGENTS.md'), 'utf8'));
  assert.ok(bytes <= 2048, `AGENTS.md=${bytes}B 超预算 2048B（system prompt 常驻税）`);
});

test('真仓常驻税：四个 whitelist description 各 ≤400B（pru-agents-md-descriptions）', async () => {
  // 断言口径 = whitelist 四文件各自 ≤400，而非全局 desc:max 键——desc:max 含休眠 skill
  // （socai-attack 现 760B），它不在本 entry whitelist 内不可剪，全局键永远 warn（遗留 sum:specs 同理）。
  const { collect } = await import(path.join(repoRoot, 'scripts/agent-text-inventory.mjs'));
  const inv = collect(repoRoot);
  for (const rel of PRU_DESC_FILES) {
    const f = inv.files.find((x) => x.path === rel);
    assert.ok(f, `inventory 丢文件: ${rel}`);
    assert.ok(
      f.description_bytes !== null && f.description_bytes <= 400,
      `${rel} description=${f.description_bytes}B 超预算 400B`,
    );
  }
});

test('真仓常驻税：tier:0 ≤1536B（非 disable skill/agent description 合计，pru-agents-md-descriptions）', async () => {
  const { collect } = await import(path.join(repoRoot, 'scripts/agent-text-inventory.mjs'));
  const inv = collect(repoRoot);
  assert.ok(inv.by_tier[0] <= 1536, `tier:0=${inv.by_tier[0]}B 超预算 1536B`);
});

test('真仓 docs/socai-guide.md ≤8192B + attempts 口径迁 eval-baseline（pru-guide 剪枝红线）', () => {
  const guide = readFileSync(path.join(repoRoot, 'docs/socai-guide.md'), 'utf8');
  const guideBytes = Buffer.byteLength(guide, 'utf8');
  assert.ok(guideBytes <= 8192, `docs/socai-guide.md=${guideBytes}B 超预算 8192B`);

  // 迁移不丢内容：eval-baseline 必须有新节 + 原 guide「attempts / infra 口径」的关键内容探针
  const baseline = readFileSync(path.join(repoRoot, 'docs/socai-eval-baseline.md'), 'utf8');
  for (const probe of [
    '## 口径：attempts / infra_fails / review_unavailable（从 guide 迁入）',
    'attempts 真源 = run jsonl 的 fixer 事件数',
    '| 事件 | attempts（封顶 3） | 其它 |',
    'reason=blocker:<ids>',
    '--accept-unreviewed',
  ]) {
    assert.ok(baseline.includes(probe), `eval-baseline 缺迁移内容：${probe}`);
  }

  // 复述节必须真删（ADR 0001 / USAGE / distill.prompt.md / AGENTS.md 各有一句指向兜底）
  for (const gone of ['## 前身（已删除）', '## 各文件角色', '## 三条设计原理', '## 瘦身细则']) {
    assert.ok(!guide.includes(gone), `guide 复述节应已删：${gone}`);
  }
});

// --- spe-budget-lock：预算锁——已达标预算钉成真仓断言（SSOT 数字 + 实测字节双咬） ---
// test-first 特殊序：断言对已达标真仓应绿；「红」只来自先咬（临时错误阈值）验证有牙后放行。

test('真仓预算锁：tier:2（休眠 skill 正文+references 合计）≤20480B + SSOT 数字未松绑', async () => {
  assert.equal(BUDGETS.find((b) => b.key === 'tier:2').budget, 20480, 'BUDGETS 的 tier:2 预算被改松');
  const { collect } = await import(path.join(repoRoot, 'scripts/agent-text-inventory.mjs'));
  const bytes = collect(repoRoot).by_tier[2];
  assert.ok(bytes <= 20480, `tier:2=${bytes}B 超预算 20480B`);
});

test('真仓预算锁：sum:specs（specs/**/*.md 合计）≤49152B + SSOT 数字未松绑', async () => {
  // 40960→49152（native-auto wave1 契约批）：native-orchestration.spec.md 入 specs 后仅 1B 余量必爆；
  // 机械 docs 预算，agent 三项（executor 3072/reviewer 6144/SKILL 2560）不动。
  assert.equal(BUDGETS.find((b) => b.key === 'sum:specs').budget, 49152, 'BUDGETS 的 sum:specs 预算被改松');
  const { collect } = await import(path.join(repoRoot, 'scripts/agent-text-inventory.mjs'));
  const bytes = collect(repoRoot).files
    .filter((f) => /^specs\/.*\.md$/.test(f.path))
    .reduce((s, f) => s + f.bytes, 0);
  assert.ok(bytes <= 49152, `sum:specs=${bytes}B 超预算 49152B`);
});

test('真仓预算锁：gates/README.md ≤2048B（经 inventory 口径）+ SSOT 数字未松绑', async () => {
  const KEY = 'path:.claude/skills/socai-run/references/gates/README.md';
  assert.equal(BUDGETS.find((b) => b.key === KEY).budget, 2048, 'BUDGETS 的 gates/README.md 预算被改松');
  const { collect } = await import(path.join(repoRoot, 'scripts/agent-text-inventory.mjs'));
  const bytes = collect(repoRoot).files.find((f) => f.path === KEY.slice(5))?.bytes ?? 0;
  assert.ok(bytes <= 2048, `gates/README.md=${bytes}B 超预算 2048B`);
});

test('真仓预算锁：.claude/skills/ 目录集恰为 5 技能（新增/改名目录即红）', () => {
  const dirs = readdirSync(path.join(repoRoot, '.claude/skills'), { withFileTypes: true })
    .filter((d) => d.isDirectory())
    .map((d) => d.name)
    .sort();
  assert.deepEqual(dirs, ['socai', 'socai-attack', 'socai-plan', 'socai-run', 'socai-spike']);
});
