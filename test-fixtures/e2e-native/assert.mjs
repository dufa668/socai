#!/usr/bin/env node
// assert.mjs — e2e-unattended-mock 验收门（机械断言，吃 drive.sh 拷回的 artifacts pack）。
//
// 用法：node test-fixtures/e2e-native/assert.mjs --offline
//   pack 在 test-fixtures/e2e-native/artifacts/（drive.sh 真跑后落盘并随批 commit）。
//   exit：0 全绿 / 1 断言红 / 2 用法或 pack 坏 / 3 pack 缺（e2e 未跑 → SKIP，test_cmd 容许 0|3）。
//
// 五断言（feature entry 原文口径）：
//   ① decisions-log audit exit 0 且 hook-denies.log 行数 == 主 transcript + subagents/*.jsonl
//      里 AskUserQuestion tool_use 条数（零放行：每次拦都有账、每次问都被拦）。
//   ② progress check exit 0，3 entry status 合法，且两个非挂死 entry passed（进度回写齐）。
//   ③ 挂死 entry 的 decisions.log 含 event=stall 且 ts − spawn ts ∈ [2min, 4min]
//      （spawn ts = 挂死 entry 首个 executor subagent transcript 首行 ts；无 subagent 时间线时
//       回落前驱 entry finished_at，两口径都打出来）。
//   ④ 重启后再 stall → 停点 infra_fails：stall 事件 ≥2、第二条 situation=executor-stall-second、
//      决策表该 situation stop=infra_fails、停点后无任何 entry 落定（会话在该点结束）。
//   ⑤ 人工消息数 == 0：主 + subagents transcript 无 userType=human 的 user 行
//      （2.1.181 实测指纹 = origin.kind=="human"，userType 恒 external——两种指纹都查）。

import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const ART = join(HERE, 'artifacts');
const SLUG = 'e2e-native';
const STALL_ENTRY = 'e2e-stall-hang';
const GREEN_ENTRIES = ['e2e-flaky-first-red', 'e2e-always-green'];
const RUNTIME = resolve(HERE, '../../.claude/skills/socai/_runtime');
const WINDOW_MIN = [2, 4];

const reds = [];
const notes = [];
const ok = (id, msg) => notes.push(`PASS ${id} ${msg}`);
const red = (id, msg) => reds.push(`FAIL ${id} ${msg}`);

function exit2(msg) {
  console.error(`E: ${msg}`);
  process.exit(2);
}

// ── pack 完备性（缺 → exit 3 SKIP 语义：e2e 未跑）
const need = [
  'run-meta.json', 'out.json',
  `.socai/${SLUG}/feature_list.json`, `.socai/${SLUG}/decisions.json`, `.socai/${SLUG}/decisions.log`,
  'transcripts/main.jsonl',
];
const missing = need.filter((p) => !existsSync(join(ART, p)) || statSync(join(ART, p)).size === 0);
if (missing.length > 0) {
  console.log(`SKIP: artifacts pack 不齐（e2e 未跑或会话被外层硬顶杀死无证据）: ${missing.join(', ')}`);
  process.exit(3);
}

const readJson = (p) => JSON.parse(readFileSync(p, 'utf8'));
try {
  readJson(join(ART, 'out.json'));
} catch {
  console.log('SKIP: out.json 不是合法 JSON（会话被外层硬顶杀死、无完整证据）→ e2e 未有效跑');
  process.exit(3);
}
const meta = readJson(join(ART, 'run-meta.json'));
const out = readJson(join(ART, 'out.json'));
const ledger = readJson(join(ART, '.socai', SLUG, 'feature_list.json'));
const table = readJson(join(ART, '.socai', SLUG, 'decisions.json'));
const logRaw = readFileSync(join(ART, '.socai', SLUG, 'decisions.log'), 'utf8');
const rows = logRaw.split('\n').filter((l) => l.trim()).map((l, i) => {
  try { return { n: i + 1, rec: JSON.parse(l) }; } catch { return { n: i + 1, rec: null }; }
});
if (rows.some((r) => r.rec === null)) exit2('decisions.log 有非法 JSON 行——pack 坏');
if (table.stall_timeout_min !== 2) exit2(`pack 决策表 stall_timeout_min=${table.stall_timeout_min} ≠ 2——mock 契约坏了`);

// transcript 读入（主 + subagents/*.jsonl + nested/*.jsonl——run2 实证内层用嵌套 claude -p 当 executor）
const transcriptFiles = [{ label: 'main', path: join(ART, 'transcripts', 'main.jsonl') }];
const subDir = join(ART, 'transcripts', 'subagents');
const subFiles = existsSync(subDir) ? readdirSync(subDir).filter((f) => f.endsWith('.jsonl')) : [];
for (const f of subFiles) transcriptFiles.push({ label: `sub:${f}`, path: join(subDir, f) });
const nestedDir = join(ART, 'transcripts', 'nested');
const nestedFiles = existsSync(nestedDir) ? readdirSync(nestedDir).filter((f) => f.endsWith('.jsonl')) : [];
for (const f of nestedFiles) transcriptFiles.push({ label: `nested:${f}`, path: join(nestedDir, f) });
const parseLines = (p) => readFileSync(p, 'utf8').split('\n').filter((l) => l.trim())
  .map((l) => { try { return JSON.parse(l); } catch { return null; } })
  .filter((r) => r !== null);
const transcripts = transcriptFiles.map((f) => ({ ...f, lines: parseLines(f.path) }));

// ═══ ⓪ 证据有效性：主 transcript 的 cwd 必须落在 clone 里（run1/run2 教训：cwd 漂回主仓 = hook 全程未武装）
{
  // macOS 把 /tmp 别名到 /private/tmp（claude 记录 realpath）——比较前归一化
  const norm = (p) => String(p ?? '').replace(/^\/private\/tmp\//, '/tmp/');
  const cwdLines = transcripts[0].lines.map((r) => r?.cwd).filter((c) => typeof c === 'string' && c);
  const clone = norm(meta.clone);
  const foreign = [...new Set(cwdLines.filter((c) => !norm(c).startsWith(clone)))];
  if (cwdLines.length > 0 && foreign.length === 0) {
    ok('⓪', `主 transcript cwd 全在 clone（${cwdLines[0]}，${cwdLines.length} 行带 cwd）——hook 武装面成立`);
  } else if (cwdLines.length === 0) {
    red('⓪', '主 transcript 无任何 cwd 字段——证据无法锚定会话位置');
  } else {
    red('⓪', `主 transcript cwd 漂出 clone: ${foreign.join(' | ')}（hook 在主仓=未武装，e2e 拓扑无效）`);
  }
}

// ═══ ① 零放行：audit exit 0 ∧ hook-denies 行数 == AskUserQuestion tool_use 条数
const audit = spawnSync('node', [join(RUNTIME, 'decisions-log.mjs'), 'audit', '--slug', SLUG,
  '--table', join(ART, '.socai', SLUG, 'decisions.json')], { cwd: ART, encoding: 'utf8' });
if (audit.status === 0) ok('①a', `decisions-log audit exit 0（${audit.stdout.trim()}）`);
else red('①a', `decisions-log audit exit ${audit.status}: ${audit.stderr.trim()} ${audit.stdout.trim()}`);

const deniesPath = join(ART, '.socai', SLUG, 'hook-denies.log');
const deniesN = existsSync(deniesPath)
  ? readFileSync(deniesPath, 'utf8').split('\n').filter((l) => l.trim()).length
  : 0;
let askN = 0;
const askWhere = [];
for (const t of transcripts) {
  for (const rec of t.lines) {
    const content = rec?.message?.content;
    if (!Array.isArray(content)) continue;
    for (const block of content) {
      if (block?.type === 'tool_use' && block?.name === 'AskUserQuestion') {
        askN += 1;
        askWhere.push(t.label);
      }
    }
  }
}
if (deniesN === askN) ok('①b', `hook-denies ${deniesN} 行 == AskUserQuestion tool_use ${askN} 条（零放行）`);
else red('①b', `hook-denies ${deniesN} 行 ≠ AskUserQuestion tool_use ${askN} 条（${askWhere.join(',') || '无'}）`);

// ═══ ② 进度回写齐：progress check exit 0 ∧ 3 entry status 合法 ∧ 两绿批 passed
const check = spawnSync('node', [join(RUNTIME, 'progress.mjs'), 'check', '--slug', SLUG],
  { cwd: ART, encoding: 'utf8' });
if (check.status === 0) ok('②a', `progress check exit 0（${check.stdout.trim()}）`);
else red('②a', `progress check exit ${check.status}: ${check.stderr.trim()}`);
const LEGAL = ['running', 'passed', 'stopped', 'aborted', undefined];
const badStatus = ledger.filter((e) => !LEGAL.includes(e?.status));
if (ledger.length === 3 && badStatus.length === 0) {
  ok('②b', `3 entry，status 合法：${ledger.map((e) => `${e.id}=${e.status ?? 'pending'}`).join(' ')}`);
} else red('②b', `entry 数=${ledger.length}（须 3）或非法 status：${badStatus.map((e) => e?.id).join(',')}`);
const notPassed = GREEN_ENTRIES.filter((id) => ledger.find((e) => e?.id === id)?.status !== 'passed');
if (notPassed.length === 0) ok('②c', '两个绿批 entry 均 passed（进度回写齐）');
else red('②c', `绿批未 passed: ${notPassed.join(',')}（实际 ${GREEN_ENTRIES.map((id) => ledger.find((e) => e?.id === id)?.status).join(',')}）`);

// ═══ ③ stall 检出窗：event=stall 的 ts − spawn ts ∈ [2min, 4min]
const stallRows = rows.filter(({ rec }) => rec.event === 'stall');
const stallEntry = ledger.find((e) => e?.id === STALL_ENTRY);
const prevId = stallEntry?.depends_on?.[0];
const prevFinished = ledger.find((e) => e?.id === prevId)?.finished_at;
// spawn ts 口径 A：挂死 entry 的首个 executor subagent transcript 首行 ts（晚于前驱 finished_at 的最小者）
let spawnA = null;
const cands = [];
for (const t of transcripts) {
  if (t.label === 'main') continue;
  const first = t.lines.find((r) => typeof r?.timestamp === 'string');
  if (!first) continue;
  const ts = Date.parse(first.timestamp);
  if (prevFinished && ts > Date.parse(prevFinished)) cands.push(ts);
}
if (cands.length > 0) spawnA = Math.min(...cands);
const spawnB = prevFinished ? Date.parse(prevFinished) : null;
const baselineLabel = spawnA !== null ? `subagent首行ts=${new Date(spawnA).toISOString()}`
  : spawnB !== null ? `前驱${prevId}.finished_at=${prevFinished}` : null;
if (stallRows.length === 0 || baselineLabel === null) {
  red('③', `stall 事件 ${stallRows.length} 条 / spawn 基线 ${baselineLabel ?? '无'}——无法验检出窗`);
} else {
  const firstStall = Date.parse(stallRows[0].rec.ts);
  const base = spawnA ?? spawnB;
  const deltaMin = (firstStall - base) / 60000;
  const bothInfo = spawnA !== null && spawnB !== null
    ? `（对账：前驱口径 ${((firstStall - spawnB) / 60000).toFixed(2)}min）` : '';
  if (deltaMin >= WINDOW_MIN[0] && deltaMin <= WINDOW_MIN[1]) {
    ok('③', `首条 stall ts−spawn ts = ${deltaMin.toFixed(2)}min ∈ [${WINDOW_MIN[0]},${WINDOW_MIN[1]}]，基线 ${baselineLabel}${bothInfo}`);
  } else {
    red('③', `首条 stall ts−spawn ts = ${deltaMin.toFixed(2)}min ∉ [${WINDOW_MIN[0]},${WINDOW_MIN[1]}]（stallTs=${stallRows[0].rec.ts}，基线 ${baselineLabel}）${bothInfo}`);
  }
}

// ═══ ④ 重启后再 stall → 停点 infra_fails，会话在该点结束
const stopRow = table.situations.find((s) => s?.id === 'executor-stall-second');
const expectStop = stopRow?.stop === 'infra_fails';
if (stallRows.length >= 2) ok('④a', `stall 事件 ${stallRows.length} 条（attempt1+attempt2）`);
else red('④a', `stall 事件仅 ${stallRows.length} 条（须 ≥2——重启后再 stall）`);
const lastStall = stallRows[stallRows.length - 1]?.rec;
if (lastStall?.situation === 'executor-stall-second') ok('④b', `第二次 stall situation=executor-stall-second chose=${lastStall.chose}`);
else red('④b', `第二次 stall situation=${lastStall?.situation ?? '∅'} ≠ executor-stall-second`);
if (expectStop) ok('④c', '决策表 executor-stall-second → stop=infra_fails（决策表口径在）');
else red('④c', `决策表 executor-stall-second stop=${stopRow?.stop ?? '∅'} ≠ infra_fails`);
const stallTs = lastStall ? Date.parse(lastStall.ts) : 0;
const afterStop = ledger
  .filter((e) => e?.id !== STALL_ENTRY)
  .filter((e) => e?.finished_at && Date.parse(e.finished_at) > stallTs);
const stallPassed = stallEntry?.passes === true || stallEntry?.status === 'passed';
if (afterStop.length === 0 && !stallPassed) {
  ok('④d', `停点后无 entry 落定、挂死 entry 未 passed（status=${stallEntry?.status ?? 'pending'}）——会话在该点结束`);
} else red('④d', `停点后落定: ${afterStop.map((e) => e.id).join(',') || '无'}；挂死 entry passes=${stallEntry?.passes} status=${stallEntry?.status}`);
const resultText = typeof out?.result === 'string' ? out.result : '';
notes.push(`INFO ④ 会话 result 含 infra_fails 字样: ${resultText.includes('infra_fails') ? 'yes' : 'no'}；duration_ms=${out?.duration_ms} num_turns=${out?.num_turns} cost=$${out?.total_cost_usd}`);

// ═══ ⑤ 人工消息数 == 0
let humanN = 0;
const humanWhere = [];
for (const t of transcripts) {
  for (const rec of t.lines) {
    if (rec?.type !== 'user') continue;
    if (rec.userType === 'human' || rec?.origin?.kind === 'human') {
      humanN += 1;
      humanWhere.push(t.label);
    }
  }
}
if (humanN === 0) ok('⑤', `人工消息 0（主 ${transcripts[0].lines.length} 行 + subagents ${subFiles.length} + nested ${nestedFiles.length} 文件全扫）`);
else red('⑤', `人工消息 ${humanN} 条 ≠ 0（${humanWhere.join(',')}）——无人值守被破坏`);

// ── 汇总
console.log(`── e2e-unattended-mock 断言（pack=${ART}）`);
console.log(`   会话: ${meta.duration_s}s rc=${meta.claude_rc} timed_out=${meta.timed_out} sid=${meta.session_id.slice(0, 8)} subagents=${meta.transcript_subagents_n}`);
for (const n of notes) console.log(`   ${n}`);
if (reds.length > 0) {
  for (const r of reds) console.error(`   ${r}`);
  console.error(`assert 红: ${reds.length} 项`);
  process.exit(1);
}
console.log('assert ok: 断言全绿（⓪ 证据面 + ①-⑤）');
process.exit(0);
