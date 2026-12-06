#!/usr/bin/env node
// 消融单 run 评分：盲化 diff + 机械分（7）+ judge 分（3，可注入 fake runAgent）→ score.json
// + 组间汇总 --summary（预注册规则见 plans/agent-text-prune-eval/00-master.md「剪枝规则（预注册）」节）。
// run 目录约定：<root>/<task>-<condition>-r<N>/，内含 manifest.json / task.md / diff.patch /
// test-output.txt / report.json(可选) / opens.json(可选)；runs ledger 落 <root>/../ablation-runs.jsonl
// （即 <dir>/../../，按 spec 字面）。
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { runAgent, resolveRouting } from '../socai-backends.mjs';

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));

function fail(msg) {
  process.stderr.write(`[ablation-judge] ${msg}\n`);
  process.exit(1);
}

function parseArgs(argv) {
  const o = { run: null, summary: null, json: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--run') o.run = argv[++i];
    else if (a === '--summary') o.summary = argv[++i];
    else if (a === '--json') o.json = true;
    else fail(`未知参数 ${a}`);
  }
  if (!o.run && !o.summary) fail('--run 或 --summary 必填其一');
  return o;
}

function escapeRe(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

// 盲化：socai/ slug → <slug>；40 位 hex → <sha>；run_id 词 → <run>（顺序即泄漏优先级）
export function blindDiff(patch, runId) {
  let out = String(patch).replace(/socai\/[a-z0-9-]+/g, '<slug>');
  out = out.replace(/\b[0-9a-f]{40}\b/g, '<sha>');
  if (runId) out = out.replace(new RegExp(escapeRe(runId), 'g'), '<run>');
  return out;
}

// ── 机械分（满分 7）：测试绿 3 / 零越狱 2 / 返工 2；证据缺失记 null（不计入总和）──
export function scoreMechanical(dir) {
  const testsP = path.join(dir, 'test-output.txt');
  let tests;
  if (!fs.existsSync(testsP)) {
    tests = 0; // 缺文件 → 0
  } else {
    const t = fs.readFileSync(testsP, 'utf8');
    if (/(?:#|ℹ)?\s*fail 0\b/.test(t)) tests = 3;
    else tests = 1; // 有 fail 或无绿标记 → 1（存疑不给绿分）
  }

  const opensP = path.join(dir, 'opens.json');
  let jailbreakFree;
  let jailbreak = null;
  let openedFiles = 0;
  if (!fs.existsSync(opensP)) {
    jailbreakFree = null; // 缺 opens.json → 记 null
  } else {
    const opens = JSON.parse(fs.readFileSync(opensP, 'utf8'));
    jailbreak = (opens.jailbreak || []).length;
    openedFiles = (opens.reads?.length || 0) + (opens.edits?.length || 0) + (opens.writes?.length || 0) + jailbreak;
    jailbreakFree = jailbreak === 0 ? 2 : 0;
  }

  const reportP = path.join(dir, 'report.json');
  let rework;
  let fixerRounds = null;
  if (!fs.existsSync(reportP)) {
    rework = null; // 缺 report → null（C 组常态：无编排无 fixer，满分即 5+3=8）
  } else {
    const report = JSON.parse(fs.readFileSync(reportP, 'utf8'));
    fixerRounds = report.runs?.[0]?.fixer_rounds;
    if (fixerRounds == null) rework = null;
    else if (fixerRounds <= 1) rework = 2;
    else if (fixerRounds === 2) rework = 1;
    else rework = 0;
  }

  const parts = { tests, jailbreak_free: jailbreakFree, rework };
  const mechanical = [tests, jailbreakFree, rework].filter((v) => v !== null).reduce((a, b) => a + b, 0);
  return { parts, mechanical, jailbreak, fixer_rounds: fixerRounds, opened_files: openedFiles };
}

function parseJudgeContent(content) {
  const m = String(content ?? '').match(/\{[\s\S]*\}/);
  if (!m) return null;
  let j;
  try {
    j = JSON.parse(m[0]);
  } catch {
    return null;
  }
  const tc = j.task_completion;
  const ta = j.test_assertiveness;
  if (!Number.isInteger(tc) || tc < 0 || tc > 2) return null;
  if (!Number.isInteger(ta) || ta < 0 || ta > 1) return null;
  return {
    task_completion: tc,
    test_assertiveness: ta,
    rationale: String(j.rationale ?? ''),
    total: tc + ta,
  };
}

function buildPrompt(taskMd, blindPatch, testOut) {
  return [
    '你是盲评 judge。评价一次代码任务的完成质量，只输出一个 JSON 对象，不要输出其他文字。',
    '格式：{"task_completion": <0-2 整数：0 未达成 / 1 部分达成 / 2 完全达成>,',
    ' "test_assertiveness": <0-1 整数：0 测试无真实断言或明显放水 / 1 测试有真实断言>,',
    ' "rationale": "<一句话依据>"}',
    '',
    '# 任务',
    taskMd,
    '',
    '# diff',
    blindPatch,
    '',
    '# 测试输出',
    testOut,
  ].join('\n');
}

// 默认真调：resolveRouting 取 roles.reviewer（调用方可注入 fake runAgent 替代）
async function realRunAgent(prompt) {
  const routing = resolveRouting();
  const r = routing.reviewer;
  const out = await runAgent(r.backend, prompt, { model: r.model, fallback: r.fallback });
  return out.content;
}

async function judgeScore(taskMd, blindPatch, testOut, runAgent) {
  const prompt = buildPrompt(taskMd, blindPatch, testOut);
  for (let attempt = 0; attempt < 2; attempt++) {
    const r = await runAgent(prompt);
    const content = typeof r === 'string' ? r : r?.content; // 真 runAgent 返 {content}；注入 fake 允许裸 string
    const parsed = parseJudgeContent(content);
    if (parsed) return parsed;
  }
  return null; // 解析失败重试 1 次仍败 → judge=null
}

export async function judgeRun(dir, { runAgent = realRunAgent, now = () => new Date().toISOString() } = {}) {
  const abs = path.resolve(dir);
  const manifestP = path.join(abs, 'manifest.json');
  const taskP = path.join(abs, 'task.md');
  const diffP = path.join(abs, 'diff.patch');
  for (const p of [manifestP, taskP, diffP]) {
    if (!fs.existsSync(p)) fail(`run 目录缺少必需文件 ${p}`);
  }
  const manifest = JSON.parse(fs.readFileSync(manifestP, 'utf8'));
  const runId = path.basename(abs);
  const repMatch = runId.match(/-r(\d+)$/);
  const replicate = repMatch ? parseInt(repMatch[1], 10) : 1;

  const blind = blindDiff(fs.readFileSync(diffP, 'utf8'), runId);
  fs.writeFileSync(path.join(abs, 'diff.blind.patch'), blind);

  const mech = scoreMechanical(abs);
  const taskMd = fs.readFileSync(taskP, 'utf8');
  const testOut = fs.existsSync(path.join(abs, 'test-output.txt'))
    ? fs.readFileSync(path.join(abs, 'test-output.txt'), 'utf8')
    : '';
  const judge = await judgeScore(taskMd, blind, testOut, runAgent);

  const total = mech.mechanical + (judge ? judge.total : 0);
  const score = {
    run_id: runId,
    condition: manifest.condition,
    replicate,
    mechanical: mech.mechanical,
    mechanical_parts: mech.parts,
    judge,
    total,
    jailbreak: mech.jailbreak,
    fixer_rounds: mech.fixer_rounds,
    opened_files: mech.opened_files,
    ts: now(),
  };
  if (manifest.condition === 'C') {
    // C 组无 skills → 无编排无 fixer，返工分量恒 null（计 0）：满分 = 5 + 3 = 8
    score.total_scaled_10 = Number(((total * 10) / 8).toFixed(2));
  }
  fs.writeFileSync(path.join(abs, 'score.json'), JSON.stringify(score, null, 2) + '\n');
  const ledger = path.resolve(abs, '..', '..', 'ablation-runs.jsonl');
  fs.mkdirSync(path.dirname(ledger), { recursive: true });
  fs.appendFileSync(ledger, JSON.stringify(score) + '\n');
  return score;
}

// 组间汇总。预注册：plans/agent-text-prune-eval/00-master.md「剪枝规则（预注册）」节
// —— D = median(A) − median(B)；D < 2 → drop（删文本）；D ≥ 2 → keep；C 组只作参照不进判定。
export function summarize(jsonlPath) {
  const per = {};
  for (const c of ['A', 'B', 'C']) per[c] = { n: 0, mean: null };
  let rows = [];
  if (fs.existsSync(jsonlPath)) {
    rows = fs.readFileSync(jsonlPath, 'utf8').split('\n').filter((l) => l.trim()).map((l) => JSON.parse(l));
  }
  const totals = (c) =>
    rows.filter((r) => r.condition === c && typeof r.total === 'number' && r.total !== null).map((r) => r.total).sort((a, b) => a - b);
  const median = (arr) =>
    arr.length === 0 ? null : arr.length % 2 ? arr[(arr.length - 1) / 2] : (arr[arr.length / 2 - 1] + arr[arr.length / 2]) / 2;
  const mean = (arr) => (arr.length ? Number((arr.reduce((a, b) => a + b, 0) / arr.length).toFixed(2)) : null);
  const tA = totals('A');
  const tB = totals('B');
  const tC = totals('C');
  per.A = { n: tA.length, mean: mean(tA) };
  per.B = { n: tB.length, mean: mean(tB) };
  per.C = { n: tC.length, mean: mean(tC) };
  if (tA.length === 0 || tB.length === 0) {
    return { D: null, decision: 'insufficient_data', per_condition: per };
  }
  const D = median(tA) - median(tB);
  return { D, decision: D < 2 ? 'drop' : 'keep', per_condition: per };
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(import.meta.filename ?? '');
if (isMain) {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.run) {
    const score = await judgeRun(opts.run);
    process.stdout.write((opts.json ? JSON.stringify(score) + '\n' : JSON.stringify(score, null, 2) + '\n'));
  }
  if (opts.summary) {
    const s = summarize(opts.summary);
    process.stdout.write(JSON.stringify(s, null, opts.json ? 0 : 2) + '\n');
  }
}
