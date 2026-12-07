// exec-report.test.mjs — feature exec-report：report 动词增「执行段」。
// 每 feature 耗时（time_source: approx/events）/ attempts / gate 轮次 / fixer / review verdict / usage 合计，
// `--slug` 选 run；价值段（B4/B8 既有输出）语义不变，执行段是纯追加。
// 跑法：node --test test-fixtures/exec-report.test.mjs
// 独立可跑（不 import 其他 fixture）；jsonl 事件全部手造，git commit 时间用 GIT_*_DATE 钉死。

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.join(here, '..');
const BATCH = path.join(ROOT, 'socai-batch.mjs');
const GIT_CFG = ['-c', 'user.email=t@t', '-c', 'user.name=t', '-c', 'commit.gpgsign=false'];

function git(dir, args, env = {}) {
  return spawnSync('git', [...GIT_CFG, ...args], { cwd: dir, encoding: 'utf8', env: { ...process.env, ...env } });
}

function mkTmp(prefix) {
  return mkdtempSync(path.join(tmpdir(), prefix));
}

function runBatch(args, logRoot) {
  return spawnSync(process.execPath, [BATCH, 'report', ...args], {
    cwd: mkTmp('exec-report-cwd-'), // report 不依赖 cwd；给独立目录防误读仓内状态
    encoding: 'utf8',
    env: { ...process.env, SOCAI_LOG_ROOT: logRoot },
    timeout: 120_000,
    maxBuffer: 16 * 1024 * 1024,
  });
}

const T0 = Date.parse('2026-06-01T00:00:00Z');
const at = (min) => new Date(T0 + min * 60_000).toISOString().replace(/\.\d{3}Z$/, 'Z');

/** 手造 run jsonl：rows = [min, event]；返回 run_id。 */
function writeRun(logRoot, runId, rows) {
  mkdirSync(path.join(logRoot, 'runs'), { recursive: true });
  const body = rows.map(([min, e]) => JSON.stringify({ ts: at(min), run_id: runId, ...e })).join('\n');
  writeFileSync(path.join(logRoot, 'runs', `${runId}.jsonl`), `${body}\n`);
  return runId;
}

/** 数值字段 NaN/Infinity 扫描（递归；执行段混在 metrics 里，不允许 NaN 漏网）。 */
function assertNoBadNumbers(o, hint = 'root') {
  if (typeof o === 'number') {
    assert.ok(Number.isFinite(o), `${hint} 出现 NaN/Infinity: ${o}`);
  } else if (Array.isArray(o)) {
    o.forEach((v, i) => assertNoBadNumbers(v, `${hint}[${i}]`));
  } else if (o && typeof o === 'object') {
    for (const [k, v] of Object.entries(o)) assertNoBadNumbers(v, `${hint}.${k}`);
  }
}

/** 双 commit 模板 run：f1 一次过（含 review/usage）、f2 被拦一次 fixer 复绿。 */
function twoFeatureRows() {
  return [
    [0, { slug: 'exe1', type: 'run_start', schema: 2 }],
    [1, { type: 'spawn', role: 'executor' }],
    [10, { type: 'gate', origin: 'batch', feature: 'f1', exit: 0, gates: [{ name: 'test_gate', exit: 0 }] }],
    [11, { type: 'review', origin: 'batch', feature: 'f1', verdict: 'APPROVE' }],
    [12, { type: 'usage', origin: 'call', cmd: 'exec', feature: 'f1', backend: 'dsh', model: 'GLM-5.2', tokens: 100, costUsd: 0.01 }],
    [13, { type: 'spawn', role: 'executor' }],
    [20, { type: 'gate', origin: 'batch', feature: 'f2', exit: 1, gates: [{ name: 'test_gate', exit: 1 }] }],
    [21, { type: 'fixer', origin: 'batch', feature: 'f2', reason: 'gate:test_gate', attempts: 1 }],
    [25, { type: 'gate', origin: 'batch', feature: 'f2', exit: 0, gates: [{ name: 'test_gate', exit: 0 }] }],
    [26, { type: 'review', origin: 'batch', feature: 'f2', verdict: 'CONCERNS' }],
    [27, { type: 'usage', origin: 'call', cmd: 'exec', feature: 'f2', backend: 'dsh', model: 'GLM-5.2', tokens: 200, costUsd: 0.02 }],
    [30, { type: 'run_finish', status: 'done', reason: 'all features passed' }],
  ];
}

test('exec-report: report --json 增 runs[].exec 执行段 — 每feature 耗时(approx)/attempts/gate轮/fixer/verdict/usage 合计；价值段数字不变', () => {
  const logRoot = mkTmp('exec-report-root-');
  const runId = writeRun(logRoot, '20260601T000000Z-exe1', twoFeatureRows());
  try {
    const r = runBatch(['--slug', 'exe1', '--json'], logRoot);
    assert.equal(r.status, 0, r.stderr);
    assert.equal(r.stdout.trimEnd().split('\n').length, 1, 'stdout 必须仍单行可 JSON.parse');
    const j = JSON.parse(r.stdout);
    assert.equal(j.count, 1);
    assertNoBadNumbers(j, 'json');

    // 价值段向后兼容：既有键仍在且语义不变
    const m = j.runs[0];
    assert.equal(m.run_id, runId);
    assert.equal(m.features_total, 2, '价值段 features_total 不受执行段影响');
    assert.equal(m.first_pass_rate, '1/2', 'first_pass 口径 = 未触发 fixer 且最终绿（f2 触发过 fixer 不算）');
    assert.equal(m.fixer_recovery_rate, '1/1');
    assert.equal(m.fixer_rounds, 1);
    assert.ok(j.summary && j.summary.review_roi, '价值汇总 summary 仍在');

    // 执行段
    const ex = m.exec;
    assert.ok(ex, 'runs[].exec 执行段存在');
    assert.equal(ex.run_id, runId);
    assert.equal(ex.time_source, 'approx', 'run 无 feature_start/feature_done → 耗时降级近似');
    assert.equal(ex.features.length, 2);
    const f1 = ex.features.find((f) => f.feature === 'f1');
    const f2 = ex.features.find((f) => f.feature === 'f2');
    assert.equal(f1.time_source, 'approx');
    assert.ok(Math.abs(f1.exec_min - 11) <= 0.01, `f1 窗口 spawn 00:01→末事件 00:12 = 11min，实际 ${f1.exec_min}`);
    assert.equal(f1.attempts, 0, '无 fixer 事件 → attempts 0');
    assert.equal(f1.gate_rounds, 1);
    assert.equal(f1.fixer_rounds, 0);
    assert.equal(f1.gate_green, true);
    assert.deepEqual(f1.review_verdicts, ['APPROVE'], 'review verdict 按 feature 归组');
    assert.equal(f1.usage.calls, 1);
    assert.equal(f1.usage.tokens, 100);
    assert.ok(Math.abs(f1.usage.cost_usd - 0.01) < 1e-9);
    assert.equal(f1.usage.usage_missing, undefined, '有 usage 事件且带 tokens → 不标 usage_missing');

    assert.ok(Math.abs(f2.exec_min - 14) <= 0.01, `f2 窗口 spawn 00:13→末事件 00:27 = 14min，实际 ${f2.exec_min}`);
    assert.equal(f2.attempts, 1, 'fixer attempts（schema:2 累计值取最大）');
    assert.equal(f2.gate_rounds, 2, 'gate 轮次 = 该 feature 的 gate 事件数');
    assert.equal(f2.fixer_rounds, 1);
    assert.equal(f2.gate_green, true, '红 gate 其后同 feature 有 pass → 绿');
    assert.deepEqual(f2.review_verdicts, ['CONCERNS']);

    assert.equal(ex.totals.features, 2);
    assert.ok(Math.abs(ex.totals.exec_min - 25) <= 0.01, `合计 exec = 11+14 = 25min，实际 ${ex.totals.exec_min}`);
    assert.equal(ex.totals.gate_rounds, 3);
    assert.equal(ex.totals.fixer_rounds, 1);
    assert.equal(ex.totals.usage.calls, 2, 'usage 合计跨 feature');
    assert.equal(ex.totals.usage.tokens, 300);
    assert.ok(Math.abs(ex.totals.usage.cost_usd - 0.03) < 1e-9);
  } finally {
    rmSync(logRoot, { recursive: true, force: true });
  }
});

test('exec-report: usage 缺失 → usage_missing:true 不报错（无 usage 事件 / usage 事件无 feature 归属两种）', () => {
  const a = mkTmp('exec-report-nousage-');
  const b = mkTmp('exec-report-nofeatusage-');
  writeRun(a, '20260602T000000Z-exe2', twoFeatureRows().filter(([, e]) => e.type !== 'usage'));
  // 真实 socai-call usage 事件不带 feature（run 级）→ per-feature 不可归属，标 usage_missing；run 级合计照收
  writeRun(b, '20260602T010000Z-exe3', twoFeatureRows().map(([min, e]) => (
    e.type === 'usage' ? [min, { type: 'usage', origin: 'call', cmd: 'exec', backend: 'dsh', tokens: 50, costUsd: 0.005 }] : [min, e]
  )));
  try {
    const ra = runBatch(['--slug', 'exe2', '--json'], a);
    assert.equal(ra.status, 0, ra.stderr);
    assert.doesNotMatch(ra.stderr, /⚠️/, 'usage 缺失是降级标注，不是报错');
    const exA = JSON.parse(ra.stdout).runs[0].exec;
    for (const f of exA.features) {
      assert.equal(f.usage.usage_missing, true, `feature ${f.feature} 无 usage 事件 → usage_missing`);
    }
    assert.equal(exA.totals.usage.usage_missing, true, 'run 级零 usage 事件 → totals.usage.usage_missing');

    const rb = runBatch(['--slug', 'exe3', '--json'], b);
    assert.equal(rb.status, 0, rb.stderr);
    const jB = JSON.parse(rb.stdout);
    assertNoBadNumbers(jB, 'jsonB');
    const exB = jB.runs[0].exec;
    assert.equal(exB.features[0].usage.usage_missing, true, 'usage 事件无 feature 字段 → 不可归属 per-feature，标 usage_missing');
    assert.equal(exB.totals.usage.calls, 2, 'run 级 usage 合计仍收无归属事件');
    assert.equal(exB.totals.usage.tokens, 100);
    assert.equal(exB.totals.usage.usage_missing, undefined, 'run 级有 usage → 不标 usage_missing');
  } finally {
    rmSync(a, { recursive: true, force: true });
    rmSync(b, { recursive: true, force: true });
  }
});

test('exec-report: jsonl 带 feature_start/feature_done → time_source events，耗时取事件对（不再近似）', () => {
  const logRoot = mkTmp('exec-report-events-');
  writeRun(logRoot, '20260603T000000Z-exe4', [
    [0, { slug: 'exe4', type: 'run_start', schema: 2 }],
    [5, { type: 'feature_start', origin: 'batch', feature: 'f1' }],
    [10, { type: 'gate', origin: 'batch', feature: 'f1', exit: 0, gates: [{ name: 'test_gate', exit: 0 }] }],
    [15, { type: 'feature_done', origin: 'batch', feature: 'f1' }],
    [20, { type: 'feature_start', origin: 'batch', feature: 'f2' }],
    [25, { type: 'gate', origin: 'batch', feature: 'f2', exit: 1, gates: [{ name: 'test_gate', exit: 1 }] }],
    [26, { type: 'fixer', origin: 'batch', feature: 'f2', reason: 'gate:test_gate', attempts: 1 }],
    [30, { type: 'gate', origin: 'batch', feature: 'f2', exit: 0, gates: [{ name: 'test_gate', exit: 0 }] }],
    [35, { type: 'feature_done', origin: 'batch', feature: 'f2' }],
    [40, { type: 'run_finish', status: 'done', reason: 'ok' }],
  ]);
  try {
    const r = runBatch(['--slug', 'exe4', '--json'], logRoot);
    assert.equal(r.status, 0, r.stderr);
    const ex = JSON.parse(r.stdout).runs[0].exec;
    assert.equal(ex.time_source, 'events', '有 feature_done 事件 → 用事件对精算');
    const f1 = ex.features.find((f) => f.feature === 'f1');
    const f2 = ex.features.find((f) => f.feature === 'f2');
    assert.equal(f1.exec_min, 10, 'start 00:05 → done 00:15');
    assert.equal(f1.time_source, 'events');
    assert.equal(f2.exec_min, 15, 'start 00:20 → done 00:35');
    assert.equal(f2.attempts, 1);
    assert.equal(ex.totals.exec_min, 25);
  } finally {
    rmSync(logRoot, { recursive: true, force: true });
  }
});

test('exec-report: target_repo git commit 时间参与近似 — 窗内 commit 计 commits、窗后 ≤2h 延长末 feature exec_min、>2h 不桥接', () => {
  const repo = mkTmp('exec-report-gitrepo-');
  const logRoot = mkTmp('exec-report-gitlog-');
  const D = (iso) => ({ GIT_AUTHOR_DATE: iso, GIT_COMMITTER_DATE: iso });
  git(repo, ['init', '-q']);
  writeFileSync(path.join(repo, 'a.txt'), 'one\n');
  git(repo, ['add', '-A'], D('2026-06-01T00:05:00Z'));
  git(repo, ['commit', '-q', '-m', 'feat: f1'], D('2026-06-01T00:05:00Z'));
  writeFileSync(path.join(repo, 'b.txt'), 'two\n');
  git(repo, ['add', '-A'], D('2026-06-01T00:40:00Z'));
  git(repo, ['commit', '-q', '-m', 'feat: f1 done'], D('2026-06-01T00:40:00Z'));
  writeFileSync(path.join(repo, 'c.txt'), 'three\n');
  git(repo, ['add', '-A'], D('2026-06-01T03:00:00Z'));
  git(repo, ['commit', '-q', '-m', 'unrelated later'], D('2026-06-01T03:00:00Z'));
  writeRun(logRoot, '20260604T000000Z-exe5', [
    [0, { slug: 'exe5', type: 'run_start', schema: 2, target_repo: repo }],
    [1, { type: 'spawn', role: 'executor' }],
    [10, { type: 'gate', origin: 'batch', feature: 'f1', exit: 0, gates: [{ name: 'test_gate', exit: 0 }] }],
    [30, { type: 'run_finish', status: 'done', reason: 'ok' }],
  ]);
  try {
    const r = runBatch(['--slug', 'exe5', '--json'], logRoot);
    assert.equal(r.status, 0, r.stderr);
    const ex = JSON.parse(r.stdout).runs[0].exec;
    const f1 = ex.features[0];
    assert.equal(f1.time_source, 'approx');
    assert.equal(f1.commits, 2, '窗内两条 commit（00:05 / 00:40）都归到 f1');
    assert.ok(Math.abs(f1.exec_min - 39) <= 0.01, `末 commit 00:40 晚于末事件 00:30 且 ≤2h → 窗口延到 00:40（spawn 00:01 起算 39min），实际 ${f1.exec_min}`);
    const stale = git(repo, ['log', '--format=%ct']);
    assert.ok(stale.stdout.includes(String(Date.parse('2026-06-01T03:00:00Z') / 1000)), '03:00 的 commit 在 repo 里存在（防 fixture 失真）');
    assert.ok(f1.exec_min < 100, '>2h 的 commit（03:00）不桥接进窗口');
  } finally {
    rmSync(repo, { recursive: true, force: true });
    rmSync(logRoot, { recursive: true, force: true });
  }
});

test('exec-report: --slug 选 run（文件扫描 / current 指针 / 无命中 exit 2 / 与 --run 互斥 exit 2）', () => {
  const logRoot = mkTmp('exec-report-slug-');
  writeRun(logRoot, '20260605T000000Z-exe-a', [[0, { slug: 'exe-a', type: 'run_start', schema: 2 }], [1, { type: 'run_finish', status: 'done', reason: 'ok' }]]);
  writeRun(logRoot, '20260605T010000Z-exe-b', [[0, { slug: 'exe-b', type: 'run_start', schema: 2 }], [1, { type: 'run_finish', status: 'done', reason: 'ok' }]]);
  try {
    const rb = runBatch(['--slug', 'exe-b', '--json'], logRoot);
    assert.equal(rb.status, 0, rb.stderr);
    const jb = JSON.parse(rb.stdout);
    assert.equal(jb.count, 1, '--slug 精确选 1 条 run');
    assert.equal(jb.runs[0].slug, 'exe-b');
    assert.ok(jb.runs[0].exec, 'slug 路径同样带执行段');

    const ra = runBatch(['--slug', 'exe-a', '--json'], logRoot);
    assert.equal(JSON.parse(ra.stdout).runs[0].slug, 'exe-a');

    assert.equal(runBatch(['--slug', 'nope'], logRoot).status, 2, '无命中 → 用法错');
    assert.equal(runBatch(['--slug', 'exe-a', '--run', '20260605T000000Z-exe-a'], logRoot).status, 2, '--slug 与 --run 互斥');
    assert.equal(runBatch(['--slug', 'exe-a', '--all'], logRoot).status, 2, '--slug 与 --all 互斥');
    assert.equal(runBatch(['--slug', 'exe-a', '--last', '1'], logRoot).status, 2, '--slug 与 --last 互斥');

    // current/<slug> 指针路径：指针优先
    const p = mkTmp('exec-report-ptr-');
    writeRun(p, '20260605T020000Z-exe-p', [[0, { slug: 'exe-p', type: 'run_start', schema: 2 }], [1, { type: 'run_finish', status: 'done', reason: 'ok' }]]);
    mkdirSync(path.join(p, 'current'), { recursive: true });
    writeFileSync(path.join(p, 'current', 'exe-p'), '20260605T020000Z-exe-p\n');
    try {
      const rp = runBatch(['--slug', 'exe-p', '--json'], p);
      assert.equal(rp.status, 0, rp.stderr);
      assert.equal(JSON.parse(rp.stdout).runs[0].run_id, '20260605T020000Z-exe-p', 'current/<slug> 指针命中');
      assert.match(readFileSync(path.join(p, 'REPORT.md'), 'utf8'), /report --slug exe-p/,
        'REPORT.md 生成行回写实际用的 --slug（不是误写 --all）');
    } finally {
      rmSync(p, { recursive: true, force: true });
    }
  } finally {
    rmSync(logRoot, { recursive: true, force: true });
  }
});

test('exec-report: usage 事件 tokens:null（socai-call 缺 usage 的真实落盘形状）→ 计 usage_missing_events，不把未知花费报成 0', () => {
  const logRoot = mkTmp('exec-report-nulltokens-');
  // 生产端 socai-call.mjs logUsageEvent 缺 usage 时写 tokens:null + usage_missing:true（带键）；
  // 另造一条无 usage_missing 旗标的非数字 tokens（防御未知生产端只漏 null 的形状）。
  const rows = twoFeatureRows().map(([min, e]) => {
    if (e.type !== 'usage') return [[min, e]];
    if (e.feature === 'f1') return [[min, e]]; // 保留一条正常 usage 作对照
    return [
      [min, { type: 'usage', origin: 'call', cmd: 'exec', feature: 'f2', backend: 'kimi', model: null, tokens: null, costUsd: null, usage_missing: true }],
      [min + 0.5, { type: 'usage', origin: 'call', cmd: 'exec', feature: 'f2', backend: 'x', tokens: 'not-a-number', costUsd: 0.5 }],
    ];
  }).flat();
  writeRun(logRoot, '20260606T000000Z-exe6', rows);
  try {
    const r = runBatch(['--slug', 'exe6', '--json'], logRoot);
    assert.equal(r.status, 0, r.stderr);
    const j = JSON.parse(r.stdout);
    assertNoBadNumbers(j, 'json');
    const ex = j.runs[0].exec;
    const f1 = ex.features.find((f) => f.feature === 'f1');
    const f2 = ex.features.find((f) => f.feature === 'f2');
    assert.equal(f1.usage.usage_missing_events, undefined, '正常 usage 不标 missing');
    assert.equal(f2.usage.calls, 2);
    assert.equal(f2.usage.tokens, 0, 'tokens:null / 非数字不计入 tokens 合计');
    assert.equal(f2.usage.usage_missing_events, 2, 'tokens:null（带/不带 usage_missing 旗标）各计一条 missing');
    const t = ex.totals.usage;
    assert.equal(t.calls, 3);
    assert.equal(t.tokens, 100);
    assert.equal(t.usage_missing_events, 2, 'run 级合计同样标注 missing 条数');
  } finally {
    rmSync(logRoot, { recursive: true, force: true });
  }
});

test('exec-report: tokens 合法而 costUsd:null（非 claude 后端 socai-backends 恒落 null）→ 计 cost_missing_events，渲染不把未知花费标成 $0', () => {
  const logRoot = mkTmp('exec-report-nullcost-');
  // 生产真实形状：runAgent 只对 /claude/ 后端解析 costUsd（socai-backends.mjs），kimi/codex 等恒 null，
  // 而 parseBackendUsage 对全部后端跑 → {tokens:1234, costUsd:null}。tokens 轴合法，cost 轴未知。
  const rows = twoFeatureRows().map(([min, e]) => {
    if (e.type !== 'usage') return [[min, e]];
    if (e.feature === 'f1') return [[min, e]]; // f1 留一条有 cost 的对照（dsh→claude 系真实可解析）
    return [
      [min, { type: 'usage', origin: 'call', cmd: 'exec', feature: 'f2', backend: 'kimi', model: null, tokens: 1234, costUsd: null }],
      [min + 0.5, { type: 'usage', origin: 'call', cmd: 'exec', feature: 'f2', backend: 'codex', model: 'x', tokens: 2000, costUsd: null }],
    ];
  }).flat();
  writeRun(logRoot, '20260607T000000Z-exe7', rows);
  try {
    const r = runBatch(['--slug', 'exe7', '--json'], logRoot);
    assert.equal(r.status, 0, r.stderr);
    const j = JSON.parse(r.stdout);
    assertNoBadNumbers(j, 'json');
    const ex = j.runs[0].exec;
    const f2 = ex.features.find((f) => f.feature === 'f2');
    assert.equal(f2.usage.calls, 2);
    assert.equal(f2.usage.tokens, 3234, 'tokens 合法照常计入（b1 的 tokens 判定不被波及）');
    assert.equal(f2.usage.usage_missing_events, undefined, 'tokens 轴合法 → 不标 usage_missing（对称面：cost 轴自己标）');
    assert.equal(f2.usage.cost_usd, 0, '已知 cost 合计为 0（没有可解析的 cost）');
    assert.equal(f2.usage.cost_missing_events, 2, 'costUsd:null 各计一条 cost missing');
    const t = ex.totals.usage;
    assert.equal(t.calls, 3);
    assert.equal(t.tokens, 3334);
    assert.ok(Math.abs(t.cost_usd - 0.01) < 1e-9, '部分已知 cost 照常累加，不因别的事件缺 cost 丢弃');
    assert.equal(t.cost_missing_events, 2, 'run 级合计同样标注 cost missing 条数');
    assert.equal(t.usage_missing_events, undefined, 'tokens 全合法 → run 级无 usage_missing');

    const md = readFileSync(path.join(logRoot, 'REPORT.md'), 'utf8');
    assert.doesNotMatch(md, /3234t \$0|3234t \/\ \$0/, '不得出现无标注的 1234t/$0 形状（未知花费被伪装成 0）');
    assert.match(md, /3234t/, 'tokens 合计照常渲染');
    assert.match(md, /2 事件无 cost/, 'cost 缺失事件数显式标注');
    assert.match(md, /\$\?/, '未知 cost 渲染为 $? 而非 $0');
    assert.match(md, /0\.01/, '已知部分 cost 仍在渲染里可见');
  } finally {
    rmSync(logRoot, { recursive: true, force: true });
  }
});

test('exec-report: commit 顺延上界锚定顺延前原窗末 — 链式 ≤2h commit 不无限外推（距原窗末 >2h 即断）', () => {
  const repo = mkTmp('exec-report-chainrepo-');
  const logRoot = mkTmp('exec-report-chainlog-');
  const D = (iso) => ({ GIT_AUTHOR_DATE: iso, GIT_COMMITTER_DATE: iso });
  git(repo, ['init', '-q']);
  writeFileSync(path.join(repo, 'a.txt'), 'base\n');
  git(repo, ['add', '-A'], D('2026-06-01T00:00:00Z'));
  git(repo, ['commit', '-q', '-m', 'chore: before run'], D('2026-06-01T00:00:00Z'));
  // 三条两两间隔 ≤2h 的 commit：滚动 endTs 会 00:40→02:00→03:30 全链吸收；锚定后只该吸到 02:00（原窗末 00:30+2h）
  for (const [name, iso] of [['b.txt', '2026-06-01T00:40:00Z'], ['c.txt', '2026-06-01T02:00:00Z'], ['d.txt', '2026-06-01T03:30:00Z']]) {
    writeFileSync(path.join(repo, name), `${name}\n`);
    git(repo, ['add', '-A'], D(iso));
    git(repo, ['commit', '-q', '-m', `commit at ${iso}`], D(iso));
  }
  writeRun(logRoot, '20260607T000000Z-exe7', [
    [0, { slug: 'exe7', type: 'run_start', schema: 2, target_repo: repo }],
    [1, { type: 'spawn', role: 'executor' }],
    [30, { type: 'gate', origin: 'batch', feature: 'f1', exit: 0, gates: [{ name: 'test_gate', exit: 0 }] }],
    [31, { type: 'run_finish', status: 'done', reason: 'ok' }],
  ]);
  try {
    const r = runBatch(['--slug', 'exe7', '--json'], logRoot);
    assert.equal(r.status, 0, r.stderr);
    const f1 = JSON.parse(r.stdout).runs[0].exec.features[0];
    assert.equal(f1.time_source, 'approx');
    assert.equal(f1.commits, 2, '只吸收 00:40 / 02:00；03:30 距原窗末 >2h 不桥接（滚动 endTs 会链式吸进来）');
    assert.ok(Math.abs(f1.exec_min - 119) <= 0.01,
      `窗末顺延到 02:00 为止（spawn 00:01 → 119min），不是链式外推到 03:30 的 209min，实际 ${f1.exec_min}`);
    const stale = git(repo, ['log', '--format=%ct']);
    assert.ok(stale.stdout.includes(String(Date.parse('2026-06-01T03:30:00Z') / 1000)), '03:30 的 commit 在 repo 里存在（防 fixture 失真）');
  } finally {
    rmSync(repo, { recursive: true, force: true });
    rmSync(logRoot, { recursive: true, force: true });
  }
});

test('exec-report: current/<slug> 指针指向已不存在的 run → 回落事件扫描（不 exit 2 不空手）', () => {
  const logRoot = mkTmp('exec-report-danglingptr-');
  const runId = writeRun(logRoot, '20260608T000000Z-exe-q', [
    [0, { slug: 'exe-q', type: 'run_start', schema: 2 }],
    [1, { type: 'run_finish', status: 'done', reason: 'ok' }],
  ]);
  mkdirSync(path.join(logRoot, 'current'), { recursive: true });
  writeFileSync(path.join(logRoot, 'current', 'exe-q'), '20990101T000000Z-gone\n');
  try {
    const r = runBatch(['--slug', 'exe-q', '--json'], logRoot);
    assert.equal(r.status, 0, r.stderr);
    const j = JSON.parse(r.stdout);
    assert.equal(j.count, 1, '指针失效 → 回落事件扫描仍命中');
    assert.equal(j.runs[0].run_id, runId, '回落按事件 slug 命中真实 run，不指向幽灵 run_id');
  } finally {
    rmSync(logRoot, { recursive: true, force: true });
  }
});

test('exec-report: schema:1 legacy（batch:N 归一）出执行段不崩 + REPORT.md 价值段原文保留 + 执行段是追加节', () => {
  const logRoot = mkTmp('exec-report-legacy-');
  writeRun(logRoot, '20260101T000000Z-legacy', [
    [0, { run_id: '20260101T000000Z-legacy', slug: 'legacy', type: 'run_start', schema: 1, target_repo: '/some/repo-x' }],
    [1, { type: 'batch_start', batch: '1' }],
    [30, { type: 'gate', scripts_check: 'fail', batch: '1' }],
    [31, { type: 'fixer', round: 2, reason: 'gate:scripts_check', batch: '1' }],
    [60, { type: 'gate', scripts_check: 'pass', batch: '1' }],
    [61, { type: 'review', verdict: 'CONCERNS', concerns_topics: ['a', 'b'], batch: '1' }],
    [70, { type: 'run_finish', status: 'done', reason: 'ok', distill: 'skipped_clean' }],
  ]);
  try {
    const r = runBatch(['--slug', 'legacy', '--json'], logRoot);
    assert.equal(r.status, 0, r.stderr);
    const j = JSON.parse(r.stdout);
    assertNoBadNumbers(j, 'json');
    const m = j.runs[0];
    assert.equal(m.schema, '1→2');
    assert.equal(m.features_total, 1, '价值段 legacy 数字不变');
    const ex = m.exec;
    const b1 = ex.features[0];
    assert.equal(b1.feature, 'batch:1', 'schema:1 缺 feature → batch:N 归一（与价值段同口径）');
    assert.equal(b1.time_source, 'approx');
    assert.equal(b1.attempts, 2, 'fixer round:2 → 归一 attempts 2（与 normalizeReportEvents 同映射）');
    assert.equal(b1.gate_rounds, 2);
    assert.equal(b1.fixer_rounds, 1);
    assert.equal(b1.gate_green, true);
    assert.deepEqual(b1.review_verdicts, ['CONCERNS']);
    assert.equal(b1.usage.usage_missing, true, 'legacy run 无 usage 事件 → usage_missing');

    const md = readFileSync(path.join(logRoot, 'REPORT.md'), 'utf8');
    assert.match(md, /## 价值与效能汇总（跨 run）/, '价值段标题原文保留（向后兼容）');
    assert.match(md, /Gate 效能/, '价值段内容保留');
    assert.match(md, /Review ROI/, 'Review ROI 行保留');
    assert.match(md, /## 口径/, '口径节保留');
    assert.match(md, /## 执行段/, '执行段是新追加节');
    assert.match(md, /batch:1/, '执行段含 legacy feature 行');
    assert.match(md, /usage_missing/, '执行段标 usage 缺失');
    assert.match(md, /time_source: approx/, '执行段标注耗时来源');
  } finally {
    rmSync(logRoot, { recursive: true, force: true });
  }
});

test('report 并行面: 双 executor 重叠 spawn → wall_min 16 / exec_min 25 / parallel_speedup 1.56 / max_concurrency 2；串行单 spawn = 1；无 spawn 三者 null；summary.avg_parallel_speedup 只对并发≥2 求均值', () => {
  const logRoot = mkTmp('exec-report-par-');
  // 并行 run（合成事件）：文件序即 exec 窗归属序——gate@10 归 spawnA 窗、review@20 归 spawnB 窗（合成流 ts 允许非单调）。
  // duration_ms 是生产 spawnFeature 落盘形状：A=[t0,t0+10]、B=[t0+5,t0+15] → 重叠 [5,10]。
  writeRun(logRoot, '20260609T000000Z-par', [
    [0, { slug: 'par', type: 'run_start', schema: 2 }],
    [0, { type: 'spawn', role: 'executor', duration_ms: 10 * 60_000 }],
    [10, { type: 'gate', origin: 'batch', feature: 'f1', exit: 0, gates: [{ name: 'test_gate', exit: 0 }] }],
    [5, { type: 'spawn', role: 'executor', duration_ms: 10 * 60_000 }],
    [16, { type: 'run_finish', status: 'done', reason: 'ok' }],
    [20, { type: 'review', origin: 'batch', feature: 'f1', verdict: 'APPROVE' }],
  ]);
  // 串行单 spawn：执行段就是 spawn→gate 一段 → 加速比恰 1
  writeRun(logRoot, '20260609T010000Z-ser', [
    [0, { slug: 'ser', type: 'run_start', schema: 2 }],
    [0, { type: 'spawn', role: 'executor', duration_ms: 10 * 60_000 }],
    [10, { type: 'gate', origin: 'batch', feature: 'f1', exit: 0, gates: [{ name: 'test_gate', exit: 0 }] }],
    [10, { type: 'run_finish', status: 'done', reason: 'ok' }],
  ]);
  // 无 spawn（exec 走 batch_start fallback 口径）→ 三元组全 null
  writeRun(logRoot, '20260609T020000Z-nos', [
    [0, { slug: 'nos', type: 'run_start', schema: 2 }],
    [1, { type: 'batch_start', batch: '1' }],
    [10, { type: 'gate', origin: 'batch', feature: 'f1', exit: 0, gates: [{ name: 'test_gate', exit: 0 }] }],
    [12, { type: 'run_finish', status: 'done', reason: 'ok' }],
  ]);
  try {
    const rp = runBatch(['--slug', 'par', '--json'], logRoot);
    assert.equal(rp.status, 0, rp.stderr);
    const mp = JSON.parse(rp.stdout).runs[0];
    assert.equal(mp.wall_min, 16, `wall = run_finish(t0+16) − run_start(t0) = 16min，实际 ${mp.wall_min}`);
    assert.equal(mp.exec_min, 25, `exec_min 沿用既有口径（A: t0→gate@10 = 10；B: t0+5→review@20 = 15）= 25，实际 ${mp.exec_min}`);
    assert.equal(mp.parallel_speedup, 1.56, `加速比 = 25/16 保留 2 位 = 1.56，实际 ${mp.parallel_speedup}`);
    assert.equal(mp.max_concurrency, 2, 'A[0,10] 与 B[5,15]（duration_ms 区间）最大重叠 = 2');
    assertNoBadNumbers(mp, 'par');

    const rs = runBatch(['--slug', 'ser', '--json'], logRoot);
    assert.equal(rs.status, 0, rs.stderr);
    const ms = JSON.parse(rs.stdout).runs[0];
    assert.equal(ms.wall_min, 10);
    assert.equal(ms.parallel_speedup, 1, '串行单 spawn（exec 窗 = wall）→ 加速比恰 1');
    assert.equal(ms.max_concurrency, 1);
    assertNoBadNumbers(ms, 'ser');

    const rn = runBatch(['--slug', 'nos', '--json'], logRoot);
    assert.equal(rn.status, 0, rn.stderr);
    const mn = JSON.parse(rn.stdout).runs[0];
    assert.equal(mn.exec_fallback, true, '无 spawn → exec 走 fallback（exec_fallback:true 既有语义不变）');
    assert.ok(mn.exec_min > 0, 'fallback exec_min 非零（batch_start→gate = 9min），证明 null 不是 exec=0 的副产品');
    assert.equal(mn.wall_min, null, '无 executor spawn → wall_min null');
    assert.equal(mn.parallel_speedup, null, '无 executor spawn → 加速比 null');
    assert.equal(mn.max_concurrency, null, '无 executor spawn → 最大并发 null');
    assertNoBadNumbers(mn, 'nos');

    // stderr 人读表加 wall / 加速比 两列
    assert.match(rp.stderr, / wall /, 'stderr 人读表含 wall 列');
    assert.match(rp.stderr, /加速比/, 'stderr 人读表含加速比列');
    assert.match(rp.stderr, /16\.0\s+1\.56/, '并行 run 行渲染 wall 16.0 + 加速比 1.56');

    // summary.delivery.avg_parallel_speedup：只对 max_concurrency≥2 的 run 求均值（ser=1、nos=null 都不进分母）
    const ra = runBatch(['--all', '--json'], logRoot);
    assert.equal(ra.status, 0, ra.stderr);
    const ja = JSON.parse(ra.stdout);
    assert.equal(ja.count, 3);
    assert.equal(ja.summary.delivery.avg_parallel_speedup, 1.56,
      `avg_parallel_speedup=${ja.summary.delivery.avg_parallel_speedup} 只对并发≥2 的 par(1.56) 求均值`);
    assert.match(readFileSync(path.join(logRoot, 'REPORT.md'), 'utf8'), /avg_parallel_speedup 1\.56/,
      'REPORT.md 价值节 Delivery 行同步 avg_parallel_speedup');
    assertNoBadNumbers(ja, 'all');
  } finally {
    rmSync(logRoot, { recursive: true, force: true });
  }
});

test('exec-report: spawn 事件带 started_ts（生产形状 ts=完成时刻）→ 窗口 [started_ts, started_ts+duration]；run 级 spawn_window 标窗基（started_ts|fallback）', () => {
  const logRoot = mkTmp('exec-report-startedts-');
  // 生产形状（spawnFeature/reviewFeature 落盘）：ts = runner 完成时刻（run-log 截秒），started_ts = 起跑 ISO，
  // duration_ms = 真耗时。旧口径 [ts, ts+duration] 是「完成时刻起算」假窗——按完成时刻平移了整个时长。
  writeRun(logRoot, '20260610T000000Z-sts', [
    [0, { slug: 'sts', type: 'run_start', schema: 2 }],
    [10, { type: 'spawn', role: 'executor', started_ts: at(0), duration_ms: 10 * 60_000 }],
    [10, { type: 'gate', origin: 'batch', feature: 'f1', exit: 0, gates: [{ name: 'test_gate', exit: 0 }] }],
    [15, { type: 'spawn', role: 'executor', started_ts: at(5), duration_ms: 10 * 60_000 }],
    [16, { type: 'run_finish', status: 'done', reason: 'ok' }],
    [20, { type: 'review', origin: 'batch', feature: 'f1', verdict: 'APPROVE' }],
  ]);
  // 旧事件（无 started_ts）：回退 [ts, ts+duration]——既有口径与数字必须原样保留
  writeRun(logRoot, '20260610T010000Z-legacy', [
    [0, { slug: 'legacy', type: 'run_start', schema: 2 }],
    [0, { type: 'spawn', role: 'executor', duration_ms: 10 * 60_000 }],
    [10, { type: 'gate', origin: 'batch', feature: 'f1', exit: 0, gates: [{ name: 'test_gate', exit: 0 }] }],
    [5, { type: 'spawn', role: 'executor', duration_ms: 10 * 60_000 }],
    [16, { type: 'run_finish', status: 'done', reason: 'ok' }],
    [20, { type: 'review', origin: 'batch', feature: 'f1', verdict: 'APPROVE' }],
  ]);
  try {
    const rs = runBatch(['--slug', 'sts', '--json'], logRoot);
    assert.equal(rs.status, 0, rs.stderr);
    const ms = JSON.parse(rs.stdout).runs[0];
    assert.equal(ms.spawn_window, 'started_ts', 'spawn 事件带 started_ts → run 级窗基标 started_ts');
    assert.equal(ms.exec_min, 25, `exec 窗起点取 started_ts：A 0→gate@10 = 10；B 5→review@20 = 15，实际 ${ms.exec_min}`);
    assert.equal(ms.max_concurrency, 2, 'A[0,10] 与 B[5,15]（started_ts 区间）最大重叠 = 2');
    assert.equal(ms.wall_min, 16, 'wall = run_finish−run_start = 16min（started_ts 不影响 wall）');
    assert.equal(ms.parallel_speedup, 1.56, '加速比 = 25/16 保留 2 位');
    assertNoBadNumbers(ms, 'sts');

    const rl = runBatch(['--slug', 'legacy', '--json'], logRoot);
    assert.equal(rl.status, 0, rl.stderr);
    const ml = JSON.parse(rl.stdout).runs[0];
    assert.equal(ml.spawn_window, 'fallback', '无 started_ts → 回退 [ts, ts+duration]，窗基标 fallback');
    assert.equal(ml.exec_min, 25, '回退窗 exec 口径数字不变（A: gate@10−ts@0；B: review@20−ts@5）');
    assert.equal(ml.max_concurrency, 2, '回退窗重叠判定不变（duration_ms 区间）');
    assertNoBadNumbers(ml, 'legacy');
  } finally {
    rmSync(logRoot, { recursive: true, force: true });
  }
});
