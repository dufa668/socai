// feature-list.test.mjs — mechanical-loop B1: feature_list.json 契约（I7）
// 跑法：node --test test-fixtures/feature-list.test.mjs
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.join(here, '..');
const MODULE = path.join(root, '.claude/skills/socai/_runtime/feature-list.mjs');
const FIXTURE_DIR = path.join(here, 'feature-list');

const { validateFeatureList } = await import(MODULE);

const loadFixture = (name) => JSON.parse(readFileSync(path.join(FIXTURE_DIR, name), 'utf8'));

function runCli(name) {
  const args = name ? [MODULE, path.join(FIXTURE_DIR, name)] : [MODULE];
  return spawnSync(process.execPath, args, { encoding: 'utf8' });
}

/** valid.json 基线（risk:high entry 带齐 whitelist/spec_sync），供逐字段破坏。 */
function validBase() {
  return loadFixture('valid.json');
}

test('feature-list：valid.json → ok 零 errors 零 warnings（模块）+ CLI exit 0', () => {
  const r = validateFeatureList(validBase());
  assert.deepEqual(r.errors, [], `valid 夹具必须干净: ${JSON.stringify(r.errors)}`);
  assert.deepEqual(r.warnings, []);
  const cli = runCli('valid.json');
  assert.equal(cli.status, 0, `stdout:\n${cli.stdout}\nstderr:\n${cli.stderr}`);
});

test('feature-list：缺 test_cmd → error + CLI exit 1（verify 要机械跑它）', () => {
  const list = loadFixture('missing-test-cmd.json');
  const r = validateFeatureList(list);
  assert.equal(r.ok, false);
  assert.ok(r.errors.some((e) => e.includes('test_cmd')), `errors=${JSON.stringify(r.errors)}`);
  assert.equal(runCli('missing-test-cmd.json').status, 1);
});

test('feature-list：重复 id → error + CLI exit 1', () => {
  const r = validateFeatureList(loadFixture('duplicate-id.json'));
  assert.equal(r.ok, false);
  assert.ok(r.errors.some((e) => e.includes('重复 id')), `errors=${JSON.stringify(r.errors)}`);
  assert.equal(runCli('duplicate-id.json').status, 1);
});

test('feature-list：depends_on 环（a→c→b→a）→ error + CLI exit 1', () => {
  const r = validateFeatureList(loadFixture('cycle.json'));
  assert.equal(r.ok, false);
  assert.ok(r.errors.some((e) => e.includes('环') && e.includes('a')), `errors=${JSON.stringify(r.errors)}`);
  assert.equal(runCli('cycle.json').status, 1);
});

test('feature-list：depends_on 引用不存在的 id → error；自依赖也算环', () => {
  const unknown = validateFeatureList([{ id: 'f1', title: 'x', steps: ['s'], test_cmd: 'node a.test.mjs', risk: 'low', depends_on: ['ghost'], passes: false }]);
  assert.ok(unknown.errors.some((e) => e.includes('引用不存在') && e.includes('ghost')), `errors=${JSON.stringify(unknown.errors)}`);
  assert.equal(unknown.ok, false);

  const self = validateFeatureList([{ id: 'f1', title: 'x', steps: ['s'], test_cmd: 'node a.test.mjs', risk: 'low', depends_on: ['f1'], passes: false }]);
  assert.equal(self.ok, false, 'f1 依赖自己 = 长度 1 的环');
  assert.ok(self.errors.some((e) => e.includes('环')), `errors=${JSON.stringify(self.errors)}`);
});

test('feature-list：初始 passes:true → error + CLI exit 1；initial:false 时合法（B3 plan-next 用）', () => {
  const list = loadFixture('passes-true.json');
  assert.equal(validateFeatureList(list).ok, false, 'initializer 产出时 passes 必须全 false');
  assert.ok(validateFeatureList(list).errors.some((e) => e.includes('passes')));
  assert.equal(runCli('passes-true.json').status, 1);

  const midRun = validateFeatureList(list, { initial: false });
  assert.deepEqual(midRun.errors, [], 'executor 翻 passes 合法（I8 只许改 passes/commit）');
});

test('feature-list：裸 npm test → warning TEST_CMD_BROAD:<id> 且 exit 0（警告不 fail）', () => {
  const r = validateFeatureList(loadFixture('broad-test-cmd.json'));
  assert.equal(r.ok, true, 'TEST_CMD_BROAD 是警告不是 error');
  assert.deepEqual(r.warnings, ['TEST_CMD_BROAD:f1']);
  const cli = runCli('broad-test-cmd.json');
  assert.equal(cli.status, 0);
  assert.match(cli.stderr, /warning: TEST_CMD_BROAD:f1/, 'CLI 须把 warnings 列到 stderr');
});

test('feature-list：裸 pnpm/cargo/go test . 同样告警；带过滤器的不告警', () => {
  for (const cmd of ['pnpm test', 'cargo test', 'go test .']) {
    const r = validateFeatureList([{ id: 'f1', title: 'x', steps: ['s'], test_cmd: cmd, risk: 'low', passes: false }]);
    assert.deepEqual(r.warnings, [`TEST_CMD_BROAD:f1`], `裸 ${cmd} 应告警`);
    assert.equal(r.ok, true);
  }
  const filtered = validateFeatureList([{ id: 'f1', title: 'x', steps: ['s'], test_cmd: 'npm test -- pow', risk: 'low', passes: false }]);
  assert.deepEqual(filtered.warnings, [], 'npm test -- pow 有过滤器，不是裸命令');
});

test('feature-list：risk:high 缺 whitelist → error（非 trivial 必填，I7）+ CLI exit 1', () => {
  const r = validateFeatureList(loadFixture('high-risk-no-whitelist.json'));
  assert.equal(r.ok, false);
  assert.ok(r.errors.some((e) => e.includes('whitelist')), `errors=${JSON.stringify(r.errors)}`);
  assert.equal(runCli('high-risk-no-whitelist.json').status, 1);

  const noSpecSync = validateFeatureList([{ id: 'f1', title: 'x', steps: ['s'], test_cmd: 'node a.test.mjs', risk: 'high', whitelist: ['src/**'], passes: false }]);
  assert.ok(noSpecSync.errors.some((e) => e.includes('spec_sync')), 'risk:high 也必须填 spec_sync');
});

test('feature-list：spec_sync 必须 {specs:[…]} 或 {exempt:token} 二选一', () => {
  const base = { id: 'f1', title: 'x', steps: ['s'], test_cmd: 'node a.test.mjs', risk: 'low', passes: false };
  const both = validateFeatureList([{ ...base, spec_sync: { specs: ['specs/'], exempt: 'tok' } }]);
  const neither = validateFeatureList([{ ...base, spec_sync: {} }]);
  const emptySpecs = validateFeatureList([{ ...base, spec_sync: { specs: [] } }]);
  for (const r of [both, neither, emptySpecs]) {
    assert.equal(r.ok, false, '三种非法形态都要拒');
    assert.ok(r.errors.some((e) => e.includes('spec_sync')));
  }
  const okSpecs = validateFeatureList([{ ...base, spec_sync: { specs: ['specs/socai/'] } }]);
  const okExempt = validateFeatureList([{ ...base, spec_sync: { exempt: 'tok' } }]);
  assert.ok(okSpecs.ok && okExempt.ok);
});

test('feature-list：顶层非数组 → ok:false；entry 非对象 / 缺 id / id 格式错 / 缺 steps / risk 非法 / passes 缺失 → error', () => {
  const notArray = validateFeatureList({ features: [] });
  assert.equal(notArray.ok, false);
  assert.ok(notArray.errors.some((e) => e.includes('顶层必须是数组')));

  const entry = validateFeatureList([{ id: 'BAD_ID', title: '', risk: 'medium', passes: false }]);
  assert.equal(entry.ok, false);
  const errs = entry.errors.join('\n');
  assert.match(errs, /id 必须匹配/);
  assert.match(errs, /title/);
  assert.match(errs, /steps/);
  assert.match(errs, /risk/);

  const noPasses = validateFeatureList([{ id: 'f1', title: 'x', steps: ['s'], test_cmd: 'node a.test.mjs', risk: 'low' }]);
  assert.ok(noPasses.errors.some((e) => e.includes('passes')), '缺 passes 也是缺必填字段');

  const nonObject = validateFeatureList(['not-an-entry']);
  assert.equal(nonObject.ok, false);
  assert.ok(nonObject.errors.some((e) => e.includes('必须是对象')));

  const empty = validateFeatureList([]);
  assert.deepEqual(empty.errors, [], '空数组合法（plan-next 会返回 next:none）');
});

test('feature-list：可选字段类型错 → error（字符串字段 / 数组字段）', () => {
  const base = { id: 'f1', title: 'x', steps: ['s'], test_cmd: 'node a.test.mjs', risk: 'low', passes: false };
  const bad = validateFeatureList([{ ...base, e2e_cmd: '', contract: 42, artifact: '  ', tags: [1], paths: [], whitelist: 'src/**', spec_path: null }]);
  assert.equal(bad.ok, false);
  const errs = bad.errors.join('\n');
  for (const field of ['e2e_cmd', 'contract', 'artifact', 'tags', 'paths', 'whitelist']) {
    assert.match(errs, new RegExp(field), `字段 ${field} 的类型错要报`);
  }
});

test('CLI：非法 JSON 文件 → exit 1；缺参数 → exit 2；文件不存在 → exit 2', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'feature-list-cli-'));
  try {
    const bad = path.join(dir, 'bad.json');
    writeFileSync(bad, '{not json');
    const r = spawnSync(process.execPath, [MODULE, bad], { encoding: 'utf8' });
    assert.equal(r.status, 1, `非法 JSON → exit 1\nstderr:\n${r.stderr}`);
    assert.match(r.stderr, /不是合法 JSON/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
  assert.equal(runCli(null).status, 2, '缺参数 → exit 2');
  assert.equal(runCli('no-such.json').status, 2, '文件不存在 → exit 2');
});

test('spec_sync 口径（复盘 2026-12-02 §4）：specs 只认 specs/ 前缀，plans/ 等计划文档走 exempt', () => {
  const base = {
    id: 'a', title: 't', steps: ['s'], test_cmd: 'node --test a.test.mjs',
    risk: 'high', passes: false, whitelist: ['a.mjs'],
  };
  const bad = validateFeatureList([{ ...base, spec_sync: { specs: ['plans/x.md', 'specs/ok.spec.md'] } }]);
  assert.equal(bad.ok, false);
  assert.ok(bad.errors.some((e) => e.includes('specs/ 前缀') && e.includes('plans/x.md')), `实际 errors: ${JSON.stringify(bad.errors)}`);

  const good = validateFeatureList([{ ...base, spec_sync: { specs: ['specs/ok.spec.md'] } }]);
  assert.equal(good.ok, true, `specs/ 前缀应通过，实际 errors: ${JSON.stringify(good.errors)}`);

  const exempt = validateFeatureList([{ ...base, spec_sync: { exempt: 'plans-only-no-behavior-contract' } }]);
  assert.equal(exempt.ok, true, '计划文档用 exempt 是正路');
});

// ---- --table（inv-feature-list-table：feature_list.json 渲染成人读表，只读）----

function runTable(args) {
  return spawnSync(process.execPath, [MODULE, ...args], { encoding: 'utf8' });
}

const TABLE_HEADER = '# | id | risk | passes | deps | files | test_cmd | title';

test('--table：3 entry（1 个 passes:true）→ 表头 + 3 行，passes/deps/files/test_cmd 列正确，exit 0，文件不被改', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'feature-list-table-'));
  try {
    const file = path.join(dir, 'list.json');
    const list = [
      { id: 't-one', title: '第一条 feature', steps: ['s'], test_cmd: 'node --test test-fixtures/a.test.mjs', risk: 'low', passes: false },
      {
        id: 't-two', title: '第二条 feature', steps: ['s'], test_cmd: 'node --test test-fixtures/b.test.mjs',
        risk: 'high', passes: true, whitelist: ['src/a.mjs', 'src/b.mjs'], depends_on: ['t-one'],
        spec_sync: { exempt: 'tok' },
      },
      { id: 't-three', title: '第三条 feature', steps: ['s'], test_cmd: 'node --test test-fixtures/c.test.mjs', risk: 'low', passes: false, depends_on: ['t-one', 't-two'] },
    ];
    writeFileSync(file, JSON.stringify(list, null, 2));
    const before = readFileSync(file, 'utf8');

    const r = runTable(['--table', file]);
    assert.equal(r.status, 0, `exit 0\nstdout:\n${r.stdout}\nstderr:\n${r.stderr}`);
    const lines = r.stdout.split('\n').filter((l) => l.trim());
    assert.equal(lines.length, 4, `1 表头 + 3 数据行，实际:\n${r.stdout}`);
    assert.equal(lines[0], TABLE_HEADER);
    assert.equal(lines[1], '1 | t-one | low | [ ] | - | 0 | a.test.mjs | 第一条 feature');
    assert.equal(lines[2], '2 | t-two | high | [x] | t-one | 2 | b.test.mjs | 第二条 feature');
    assert.equal(lines[3], '3 | t-three | low | [ ] | t-one,t-two | 0 | c.test.mjs | 第三条 feature');

    assert.equal(readFileSync(file, 'utf8'), before, '--table 只读，不许改 feature_list.json');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('--table：重复 id → exit 1、stderr 含 error，表仍照打（方便看哪条坏）', () => {
  const before = readFileSync(path.join(FIXTURE_DIR, 'duplicate-id.json'), 'utf8');
  const r = runTable(['--table', path.join(FIXTURE_DIR, 'duplicate-id.json')]);
  assert.equal(r.status, 1, `exit 1\nstdout:\n${r.stdout}\nstderr:\n${r.stderr}`);
  assert.match(r.stderr, /error/, `stderr 要逐条列 error:\n${r.stderr}`);
  const lines = r.stdout.split('\n').filter((l) => l.trim());
  assert.equal(lines[0], TABLE_HEADER, 'errors 非空时表照打');
  assert.equal(lines.length, 3, '表头 + 2 entry 行');
  assert.match(r.stderr, /重复 id/);
  assert.equal(readFileSync(path.join(FIXTURE_DIR, 'duplicate-id.json'), 'utf8'), before, '--table 对坏文件同样只读');
});

// ---- wave 字段（wave-field-validator：计划期定波次，validator 校验一致性，--table 分组）----

const WAVE_TABLE_HEADER = '# | wave | id | risk | passes | deps | files | test_cmd | title';
const waveEntry = (id, extra = {}) => ({
  id, title: `标题-${id}`, steps: ['s'], test_cmd: 'node --test a.test.mjs', risk: 'low', passes: false, ...extra,
});

test('wave：可选字段——正整数合法；0 / -1 / 1.5 / "2" → error；未填不报（向后兼容）', () => {
  const noWave = validateFeatureList([waveEntry('w-a')]);
  assert.deepEqual(noWave.errors, [], '未填 wave 不许报错');

  for (const bad of [0, -1, 1.5, '2', null]) {
    const r = validateFeatureList([waveEntry('w-a', { wave: bad })]);
    assert.equal(r.ok, false, `wave=${JSON.stringify(bad)} 必须拒`);
    assert.ok(r.errors.some((e) => e.includes('wave')), `errors=${JSON.stringify(r.errors)}`);
  }
  const lone = validateFeatureList([waveEntry('w-a', { wave: 3 })]);
  assert.equal(lone.ok, false, '孤立 wave 3 违反「1..max 连续」');
  assert.ok(lone.errors.some((e) => e.includes('wave 不连续')));
  assert.equal(validateFeatureList([waveEntry('w-a', { wave: 1 })]).ok, true);
});

test('wave：wave 2 依赖 wave 3 → error 含「wave 与 depends_on 冲突」+ CLI exit 1', () => {
  const list = [
    waveEntry('w-late', { wave: 2, depends_on: ['w-early'], whitelist: ['src/late.mjs'] }),
    waveEntry('w-early', { wave: 3, whitelist: ['src/early.mjs'] }),
  ];
  const r = validateFeatureList(list);
  assert.equal(r.ok, false);
  assert.ok(r.errors.some((e) => e.includes('wave 与 depends_on 冲突') && e.includes('w-early')),
    `errors=${JSON.stringify(r.errors)}`);

  const dir = mkdtempSync(path.join(tmpdir(), 'feature-list-wave-'));
  try {
    const file = path.join(dir, 'list.json');
    writeFileSync(file, JSON.stringify(list));
    const cli = spawnSync(process.execPath, [MODULE, file], { encoding: 'utf8' });
    assert.equal(cli.status, 1, `CLI exit 1\nstderr:\n${cli.stderr}`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('wave：同 wave 白名单相交 → error 含「同 wave 白名单相交」；一方无 whitelist 视为相交', () => {
  const overlap = validateFeatureList([
    waveEntry('w-x', { wave: 1, whitelist: ['src/a.mjs', 'src/own-x.mjs'] }),
    waveEntry('w-y', { wave: 1, whitelist: ['src/a.mjs'] }),
  ]);
  assert.equal(overlap.ok, false);
  assert.ok(overlap.errors.some((e) => e.includes('同 wave 白名单相交') && e.includes('w-x') && e.includes('w-y')),
    `errors=${JSON.stringify(overlap.errors)}`);

  const emptySide = validateFeatureList([
    waveEntry('w-x', { wave: 1, whitelist: ['src/a.mjs'] }),
    waveEntry('w-y', { wave: 1 }),
  ]);
  assert.equal(emptySide.ok, false, '一方 whitelist 为空视为相交（无法证明不相交就不许并行）');
  assert.ok(emptySide.errors.some((e) => e.includes('同 wave 白名单相交')));

  const disjoint = validateFeatureList([
    waveEntry('w-x', { wave: 1, whitelist: ['src/x.mjs'] }),
    waveEntry('w-y', { wave: 1, whitelist: ['src/y.mjs'] }),
  ]);
  assert.equal(disjoint.ok, true, `不相交要放行: ${JSON.stringify(disjoint.errors)}`);
});

test('wave：waves 为 1,2,4 → error 含「wave 不连续」', () => {
  const r = validateFeatureList([
    waveEntry('w-1', { wave: 1, whitelist: ['src/1.mjs'] }),
    waveEntry('w-2', { wave: 2, whitelist: ['src/2.mjs'] }),
    waveEntry('w-4', { wave: 4, whitelist: ['src/4.mjs'] }),
  ]);
  assert.equal(r.ok, false);
  assert.ok(r.errors.some((e) => e.includes('wave 不连续')), `errors=${JSON.stringify(r.errors)}`);
});

test('wave：合法列表（依赖向更小 wave、同波白名单不相交、1..max 连续）→ ok 零 errors', () => {
  const r = validateFeatureList([
    waveEntry('w-a', { wave: 1, whitelist: ['src/a.mjs'] }),
    waveEntry('w-b', { wave: 1, whitelist: ['src/b.mjs'] }),
    waveEntry('w-c', { wave: 2, whitelist: ['src/c.mjs'], depends_on: ['w-a', 'w-b'] }),
  ]);
  assert.deepEqual(r.errors, [], `errors=${JSON.stringify(r.errors)}`);
  assert.equal(r.ok, true);
});

test('wave：部分 entry 无 wave → 跳过三条 wave 校验（向后兼容）', () => {
  // 若误校验：w-late(2) 依赖 w-early(3) 是冲突、两 whitelist 同交 src/a.mjs 是相交——但 w-partial 无 wave
  const r = validateFeatureList([
    waveEntry('w-late', { wave: 2, depends_on: ['w-early'], whitelist: ['src/a.mjs'] }),
    waveEntry('w-early', { wave: 3, whitelist: ['src/a.mjs'] }),
    waveEntry('w-partial'),
  ]);
  assert.deepEqual(r.errors, [], `有 entry 无 wave 就不校验 wave: ${JSON.stringify(r.errors)}`);
  assert.equal(r.ok, true);
});

test('--table：全 entry 有 wave → 按 wave 升序分组，组头「# wave N · M entries · 并行」，列加 wave；文件只读', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'feature-list-table-wave-'));
  try {
    const file = path.join(dir, 'list.json');
    // 文件序故意把 wave 2 放最前——行序必须按 wave 升序重排
    const list = [
      waveEntry('w-dep', { wave: 2, whitelist: ['src/c.mjs'], passes: true, depends_on: ['w-one', 'w-two'] }),
      waveEntry('w-one', { wave: 1, whitelist: ['src/a.mjs'] }),
      waveEntry('w-two', { wave: 1, whitelist: ['src/b.mjs'] }),
    ];
    writeFileSync(file, JSON.stringify(list, null, 2));
    const before = readFileSync(file, 'utf8');

    const r = spawnSync(process.execPath, [MODULE, '--table', file], { encoding: 'utf8' });
    assert.equal(r.status, 0, `exit 0\nstdout:\n${r.stdout}\nstderr:\n${r.stderr}`);
    const lines = r.stdout.split('\n').filter((l) => l.trim());
    assert.deepEqual(lines, [
      WAVE_TABLE_HEADER,
      '# wave 1 · 2 entries · 并行',
      '1 | 1 | w-one | low | [ ] | - | 1 | a.test.mjs | 标题-w-one',
      '2 | 1 | w-two | low | [ ] | - | 1 | a.test.mjs | 标题-w-two',
      '# wave 2 · 1 entries · 并行',
      '3 | 2 | w-dep | low | [x] | w-one,w-two | 1 | a.test.mjs | 标题-w-dep',
    ], `实际 stdout:\n${r.stdout}`);

    assert.equal(readFileSync(file, 'utf8'), before, '--table 只读，不许改 feature_list.json');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('--table：title >60 字符默认截断加省略号；--wide 不截', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'feature-list-table-wide-'));
  try {
    const file = path.join(dir, 'list.json');
    const longTitle = 'x'.repeat(80);
    const list = [{ id: 't-long', title: longTitle, steps: ['s'], test_cmd: 'node --test a.test.mjs', risk: 'low', passes: true }];
    writeFileSync(file, JSON.stringify(list));

    const narrow = runTable(['--table', file]);
    assert.equal(narrow.status, 0, narrow.stderr);
    const row = narrow.stdout.split('\n').filter((l) => l.includes('t-long'))[0];
    const shown = row.split(' | ').pop();
    assert.equal(shown, 'x'.repeat(60) + '…', '默认截 60 字符 + 省略号');

    const wide = runTable(['--table', file, '--wide']);
    assert.equal(wide.status, 0, wide.stderr);
    const wideRow = wide.stdout.split('\n').filter((l) => l.includes('t-long'))[0];
    assert.ok(wideRow.endsWith(longTitle), '--wide 不截 title');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
