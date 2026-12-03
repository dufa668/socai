// review-verdict.test.mjs — mechanical-loop B1: parseReviewVerdict 契约（I6）
// 跑法：node --test test-fixtures/review-verdict.test.mjs
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.join(here, '..');
const MODULE = path.join(root, '.claude/skills/socai/_runtime/review-verdict.mjs');
const SOCAI_CALL = path.join(root, 'socai-call.mjs');

const { parseReviewVerdict, SEVERITY_WHITELIST } = await import(MODULE);
const maCall = await import(SOCAI_CALL);

/** 标准 CONCERNS verdict JSON（blocker severity=crash 在白名单内）。 */
const verdictJson = (over = {}) => JSON.stringify({
  verdict: 'CONCERNS',
  blocker: [{ id: 'b1', severity: 'crash', file: 'src/a.ts', line: 12, title: '空指针' }],
  concern: [],
  nit: [],
  ...over,
});

// --- 三类输入：socai-verdict 围栏 / json 围栏 / 裸 JSON / 无 JSON ---

test('parseReviewVerdict：socai-verdict 围栏（prose + 围栏）→ ok + CONCERNS + finding 归一化', () => {
  const report = [
    'diff 审核：HEAD~1..HEAD',
    '- 严重 bug：❌ src/a.ts:12 空指针',
    '',
    '```socai-verdict',
    verdictJson(),
    '```',
  ].join('\n');
  const r = parseReviewVerdict(report);
  assert.equal(r.ok, true, `应解析成功: ${JSON.stringify(r)}`);
  assert.equal(r.verdict, 'CONCERNS');
  assert.equal(r.blocker.length, 1);
  assert.deepEqual(
    r.blocker[0],
    { id: 'b1', severity: 'crash', file: 'src/a.ts', line: 12, title: '空指针' },
    'finding 只含契约字段 {id,severity,file,line,title}',
  );
  assert.deepEqual(r.concern, []);
  assert.deepEqual(r.nit, []);
  assert.deepEqual(r.warnings, ['no-evidence:b1'], '取证式约束（spike 2026-12-03）：缺 evidence+fix 的 blocker 记警示');
});

test('parseReviewVerdict：json 围栏兜底（无 socai-verdict 围栏时）', () => {
  const report = `报告\n\n\`\`\`json\n${verdictJson()}\n\`\`\`\n`;
  const r = parseReviewVerdict(report);
  assert.equal(r.ok, true);
  assert.equal(r.verdict, 'CONCERNS');
  assert.equal(r.blocker[0].id, 'b1');
});

test('parseReviewVerdict：裸 JSON（须含 blocker 键）→ ok；缺 blocker 键的裸 JSON 不是 verdict', () => {
  const r = parseReviewVerdict(`结论如下：\n${verdictJson()}\n`);
  assert.equal(r.ok, true);
  assert.equal(r.verdict, 'CONCERNS');
  const notVerdict = parseReviewVerdict('{"verdict":"APPROVE"}');
  assert.equal(notVerdict.ok, false, '无 blocker 键的裸 JSON 必须拒');
});

test('parseReviewVerdict：无任何 JSON → ok:false + reason', () => {
  const r = parseReviewVerdict('纯 prose 报告。\n- verdict：APPROVE\n（模型忘了吐围栏）\n');
  assert.equal(r.ok, false);
  assert.match(r.reason, /no .*verdict JSON found/);
});

test('parseReviewVerdict：malformed JSON（围栏内截断 / 未闭合）→ ok:false', () => {
  const fenced = parseReviewVerdict('```socai-verdict\n{"verdict":"CONCERNS","blocker":[}\n```');
  assert.equal(fenced.ok, false, '坏 JSON 不得半猜');
  const unclosed = parseReviewVerdict('{"blocker": [1, 2');
  assert.equal(unclosed.ok, false);
  assert.ok(fenced.reason && unclosed.reason, 'ok:false 须带 reason');
});

test('parseReviewVerdict：空文本 / null → ok:false 不抛错', () => {
  assert.equal(parseReviewVerdict('').ok, false);
  assert.equal(parseReviewVerdict(null).ok, false);
});

// --- severity 白名单（I6）：升降级 ---

test('parseReviewVerdict：blocker severity 不在白名单 → 降 concern + warning downgraded:<id>', () => {
  const r = parseReviewVerdict(verdictJson({
    blocker: [
      { id: 'b1', severity: 'security', file: 'a.ts', line: 1, title: '白名单内' },
      { id: 'b2', severity: 'style', file: 'b.ts', line: 2, title: '命名风格' },
      { id: 'b3', file: 'c.ts', line: 3, title: '没写 severity' },
    ],
    concern: [{ id: 'c1', severity: 'acceptance', file: 'd.ts', line: 4, title: '验收缺口' }],
  }));
  assert.equal(r.ok, true);
  assert.deepEqual(r.blocker.map((f) => f.id), ['b1'], '只有白名单 severity 留在 blocker');
  assert.deepEqual(r.concern.map((f) => f.id), ['b2', 'b3', 'c1'], '降级项排前，原 concern 顺序不变');
  assert.ok(r.warnings.includes('downgraded:b2'), `warnings=${JSON.stringify(r.warnings)}`);
  assert.ok(r.warnings.includes('downgraded:b3'));
  assert.equal(r.warnings.filter((w) => w.startsWith('downgraded:')).length, 2);
});

test('parseReviewVerdict：concern/nit 含 security → 无条件升 blocker + warning upgraded:<id>', () => {
  const r = parseReviewVerdict(verdictJson({
    verdict: 'APPROVE',
    blocker: [],
    concern: [{ id: 'c1', severity: 'security', file: 'x.ts', line: 9, title: '注入' }],
    nit: [{ id: 'n1', severity: 'security', file: 'y.ts', line: 3, title: '泄漏' }],
  }));
  assert.equal(r.ok, true);
  assert.equal(r.verdict, 'CONCERNS', '升入 blocker 后以数组为准 → CONCERNS');
  assert.deepEqual(r.blocker.map((f) => f.id), ['c1', 'n1']);
  assert.deepEqual(r.concern, []);
  assert.deepEqual(r.nit, []);
  assert.ok(r.warnings.includes('upgraded:c1'));
  assert.ok(r.warnings.includes('upgraded:n1'));
});

test('parseReviewVerdict：severity 大小写/空白归一化后再判定白名单', () => {
  const r = parseReviewVerdict(verdictJson({
    blocker: [{ id: 'b1', severity: ' Security ', file: 'a.ts', line: 1, title: 'x' }],
  }));
  assert.deepEqual(r.blocker.map((f) => f.id), ['b1'], '空白+大小写归一后命中白名单，不降级');
  assert.ok(!r.warnings.some((w) => w.startsWith('downgraded:')));
});

test('parseReviewVerdict：四 severity 全集常量导出（I6 白名单 SSOT）', () => {
  assert.deepEqual(SEVERITY_WHITELIST, ['security', 'data-loss', 'crash', 'acceptance']);
});

// --- verdict 字段 vs 数组：以数组为准 ---

test('parseReviewVerdict：verdict:APPROVE 但 blocker 非空 → 以数组为准 CONCERNS + warning', () => {
  const r = parseReviewVerdict(verdictJson({ verdict: 'APPROVE' }));
  assert.equal(r.ok, true);
  assert.equal(r.verdict, 'CONCERNS', 'blocker.length>0 ⇒ CONCERNS');
  assert.ok(r.warnings.some((w) => w.includes('verdict-mismatch')), `warnings=${JSON.stringify(r.warnings)}`);
});

test('parseReviewVerdict：verdict:CONCERNS 但 blocker 为空 → 以数组为准 APPROVE + warning', () => {
  const r = parseReviewVerdict(verdictJson({ verdict: 'CONCERNS', blocker: [] }));
  assert.equal(r.ok, true);
  assert.equal(r.verdict, 'APPROVE', '数组为准（B4a 消费只看 blocker.length）');
  assert.ok(r.warnings.some((w) => w.includes('verdict-mismatch')));
});

test('parseReviewVerdict：verdict 字段缺失 → 由数组推导，无 warning', () => {
  const r = parseReviewVerdict(JSON.stringify({ blocker: [], concern: [], nit: [] }));
  assert.equal(r.ok, true);
  assert.equal(r.verdict, 'APPROVE');
  assert.deepEqual(r.warnings, []);
});

test('parseReviewVerdict：verdict 字段非 APPROVE/CONCERNS → warning verdict-unknown，仍按数组', () => {
  const r = parseReviewVerdict(verdictJson({ verdict: 'NEEDS_WORK', blocker: [] }));
  assert.equal(r.verdict, 'APPROVE');
  assert.ok(r.warnings.some((w) => w.startsWith('verdict-unknown:')));
});

// --- finding 容错 ---

test('parseReviewVerdict：unsure:true 保留；非契约字段剔除', () => {
  const r = parseReviewVerdict(JSON.stringify({
    blocker: [{ id: 'b1', severity: 'crash', file: 'a.ts', line: 1, title: 'x', unsure: true, note: '多余字段' }],
    concern: [],
    nit: [],
  }));
  assert.deepEqual(
    r.blocker[0],
    { id: 'b1', severity: 'crash', file: 'a.ts', line: 1, title: 'x', unsure: true },
  );
});

// --- direction-first-slim B2: finding 可选 fix/evidence 透传（缺省不注入键 = 旧格式字节级兼容） ---

test('parseReviewVerdict：finding 带 fix/evidence → trim 后原样保留（blocker 带修法降 fixer 转译成本）', () => {
  const r = parseReviewVerdict(verdictJson({
    blocker: [{
      id: 'b1', severity: 'security', file: 'src/a.ts', line: 12, title: '密钥透传',
      evidence: '  生产调用点 src/a.ts:12 未传  ',
      fix: '  把 X 改成 Y  ',
    }],
  }));
  assert.equal(r.ok, true);
  assert.equal(r.blocker[0].fix, '把 X 改成 Y', 'fix 保留且 trim');
  assert.equal(r.blocker[0].evidence, '生产调用点 src/a.ts:12 未传', 'evidence 保留且 trim');
  assert.deepEqual(r.warnings, [], '透传不产生 warning');
});

test('parseReviewVerdict：fix/evidence 非字符串或空白 → 静默忽略，不注入键', () => {
  const r = parseReviewVerdict(verdictJson({
    blocker: [{ id: 'b1', severity: 'crash', file: 'a.ts', line: 1, title: 'x', fix: 123, evidence: '' }],
    concern: [{ id: 'c1', severity: 'style', file: 'b.ts', line: 2, title: 'y', fix: '   ', disposition: 'defer' }],
    nit: [],
  }));
  assert.equal(r.ok, true, `非字符串/空串不得解析失败: ${JSON.stringify(r)}`);
  assert.ok(!('fix' in r.blocker[0]) && !('evidence' in r.blocker[0]), `blocker 无 fix/evidence 键: ${JSON.stringify(r.blocker[0])}`);
  assert.ok(!('fix' in r.concern[0]), `concern 无 fix 键: ${JSON.stringify(r.concern[0])}`);
  assert.deepEqual(r.warnings, ['no-evidence:b1'], '忽略本身不产生 warning（no-evidence 是取证契约警示，非解析错误）');
});

test('parseReviewVerdict：旧格式（无 fix/evidence）字节级兼容——finding 不含空键', () => {
  const r = parseReviewVerdict(verdictJson());
  assert.deepEqual(
    r.blocker[0],
    { id: 'b1', severity: 'crash', file: 'src/a.ts', line: 12, title: '空指针' },
    '旧 verdict 输出与历史完全一致（无 fix/evidence 键）',
  );
});

test('parseReviewVerdict：缺 id 的 finding 合成 id + warning（容错不丢弃）；非对象项跳过', () => {
  const r = parseReviewVerdict(JSON.stringify({
    blocker: [{ severity: 'crash', file: 'a.ts', line: 1, title: 'x' }, 'not-an-object', 42],
    concern: [],
    nit: [],
  }));
  assert.equal(r.blocker.length, 1);
  assert.equal(r.blocker[0].id, 'b1');
  assert.equal(r.verdict, 'CONCERNS');
  assert.ok(r.warnings.some((w) => w.startsWith('no-id:')), `warnings=${JSON.stringify(r.warnings)}`);
  assert.ok(r.warnings.filter((w) => w.startsWith('invalid-finding:blocker')).length === 2);
});

// --- CLI 契约：exit 0 / exit 2 ---

function runCli(fixture) {
  const args = fixture ? [MODULE, path.join(here, 'review-verdict', fixture)] : [MODULE];
  return spawnSync(process.execPath, args, { encoding: 'utf8' });
}

test('CLI：node review-verdict.mjs concerns.md → exit 0 + stdout 合法 JSON verdict CONCERNS', () => {
  const r = runCli('concerns.md');
  assert.equal(r.status, 0, `stdout:\n${r.stdout}\nstderr:\n${r.stderr}`);
  const parsed = JSON.parse(r.stdout);
  assert.equal(parsed.ok, true);
  assert.equal(parsed.verdict, 'CONCERNS');
  assert.equal(parsed.blocker.length, 1);
  assert.equal(parsed.blocker[0].severity, 'crash');
});

test('CLI：bare-approve.md（裸 JSON）→ exit 0 + APPROVE；no-json.md → exit 2 + ok:false', () => {
  const ok = runCli('bare-approve.md');
  assert.equal(ok.status, 0, `stdout:\n${ok.stdout}\nstderr:\n${ok.stderr}`);
  assert.equal(JSON.parse(ok.stdout).verdict, 'APPROVE');

  const bad = runCli('no-json.md');
  assert.equal(bad.status, 2, `stdout:\n${bad.stdout}\nstderr:\n${bad.stderr}`);
  const parsed = JSON.parse(bad.stdout);
  assert.equal(parsed.ok, false);
  assert.ok(parsed.reason);
});

test('CLI：malformed.md → exit 2；缺参数 / 文件不存在 → exit 2', () => {
  assert.equal(runCli('malformed.md').status, 2);
  assert.equal(runCli(null).status, 2, '缺参数 → exit 2');
  assert.equal(runCli('no-such-file.md').status, 2, '文件不存在 → exit 2');
});

// --- socai-call 集成（re-export + diff-review --format=json prompt）---

test('socai-call re-export：parseReviewVerdict 可用，reportVerdict 走 parser', () => {
  assert.equal(typeof maCall.parseReviewVerdict, 'function', 'socai-call 须 re-export parseReviewVerdict');
  const r = maCall.reportVerdict(`prose\n\n\`\`\`socai-verdict\n${verdictJson()}\n\`\`\``);
  assert.equal(r.ok, true);
  assert.equal(r.verdict, 'CONCERNS');
  assert.equal(maCall.reportVerdict('no json here').ok, false);
  assert.equal(maCall.reportVerdict('').ok, false);
});

test('buildDiffReviewPrompt：--format=json 追加 socai-verdict 围栏要求；默认 / plan-review 不加', () => {
  const withFlag = maCall.buildDiffReviewPrompt('+FAKE_DIFF', 'b', 'h', { jsonFormat: true });
  assert.match(withFlag, /```socai-verdict/, 'diff-review --format=json 的 prompt 末尾须要求 socai-verdict 围栏');
  assert.match(withFlag, /severity/, '围栏要求须含 finding 结构提示');
  const plain = maCall.buildDiffReviewPrompt('+FAKE_DIFF', 'b', 'h');
  assert.doesNotMatch(plain, /socai-verdict/, '不带 --format=json 不追加（行为不变）');
  assert.doesNotMatch(plain, /verdict-mismatch/, 'sanity: 默认 prompt 无新协议词');
});

test('取证式约束（spike 2026-12-03）：blocker 缺 evidence+fix → no-evidence 警示；有任一不警；不降级', () => {
  const bare = parseReviewVerdict('```socai-verdict\n' + JSON.stringify({
    verdict: 'CONCERNS',
    blocker: [{ id: 'b1', severity: 'acceptance', file: 'a.mjs', line: 1, title: '生产未接线' }],
  }) + '\n```');
  assert.equal(bare.ok, true);
  assert.equal(bare.blocker.length, 1, '裸标题真捕获不降级（GPT-5.5 逮 B1 的形态）');
  assert.ok(bare.warnings.includes('no-evidence:b1'), `缺 evidence+fix 须警示，实际 ${JSON.stringify(bare.warnings)}`);

  const withFix = parseReviewVerdict('```socai-verdict\n' + JSON.stringify({
    verdict: 'CONCERNS',
    blocker: [{ id: 'b1', severity: 'acceptance', file: 'a.mjs', line: 1, title: 't', fix: '补传参' }],
  }) + '\n```');
  assert.ok(!withFix.warnings.includes('no-evidence:b1'), '有 fix 不警示');

  const withEvidence = parseReviewVerdict('```socai-verdict\n' + JSON.stringify({
    verdict: 'CONCERNS',
    blocker: [{ id: 'b1', severity: 'crash', file: 'a.mjs', line: 1, title: 't', evidence: 'node a.mjs → TypeError' }],
  }) + '\n```');
  assert.ok(!withEvidence.warnings.includes('no-evidence:b1'), '有 evidence 不警示');

  const clean = parseReviewVerdict('```socai-verdict\n' + JSON.stringify({ verdict: 'APPROVE', blocker: [], concern: [], nit: [] }) + '\n```');
  assert.equal(clean.verdict, 'APPROVE');
  assert.equal(clean.warnings.filter((w) => w.startsWith('no-evidence')).length, 0, '无 blocker 无警示');
});
