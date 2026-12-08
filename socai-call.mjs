#!/usr/bin/env node
/**
 * socai-call — v3 多模型薄壳入口（v2 /ma skill 也用 plan-review）。
 *
 * 复用 socai-routing.mjs 的 runAgent / resolveRouting（I9：spawn 收敛单点，不重造）。
 * wave4 ①：import 源自 socai-backends.mjs 换成 socai-routing.mjs（B3 断链修复）——backends 退役
 * 不带走本文件；符号名与行为零变化。
 * 三条命令，对应 v3 里需要 shell-out 到外部模型的三个角色：
 *  - plan-review：强模型按两层 5 维审计划（第一关方向生死早停）（v2/v3 通用）。
 *  - diff-review：强模型对抗式审一批 git diff（v3 高风险批次 review）。
 *  - exec：spawn 外部 executor backend（claude-deepseek/cursor/codex/claude-glm）跑一个 batch
 *    prompt 文件——v3 external-executor 模式。与原生 socai-executor subagent 二选一（编排者按
 *    ~/.config/socai/config.json 的 roles.executor 决定走哪条）。
 *
 * 为什么 exec 也走这里：runAgent 已支持 opts.cwd + claude-deepseek/cursor 等 backend 自带
 * --dangerously-skip-permissions（工具权限），executor 复用同一 spawn 单点，不重造。
 *
 * 用法：
 *   node socai-call.mjs plan-review <master.md> [spec.md...] [--slug <slug>] [--timeout=600]
 *   node socai-call.mjs diff-review <base> <head> [--format=json] [--timeout=600]
 *   node socai-call.mjs exec <prompt-file> [--timeout=3600]
 * （--format=json 仅 diff-review：prompt 末尾追加「以 ```socai-verdict JSON 围栏结尾」，
 *   报告可用 parseReviewVerdict / reportVerdict 机械解析——B1 verdict 协议，I6。）
 * （--slug 仅 plan-review：审完后向活跃 run 机械写 plan_review 事件（Batch 4 报表的生产写入方）；
 *   也可用 env SOCAI_RUN_SLUG。无活跃 run 时静默跳过，CLI 独立可用。）
 * 退出码：0=结果在 stdout（编排者读）/ 1=模型挂了（降级建议在 stderr）/ 2=参数/配置错
 * stdout/stderr 分离：结果走 stdout，心跳/降级日志走 stderr；编排者只读 stdout，勿 2>&1。
 *
 * 默认超时：exec=3600；plan-review=600；diff-review 无显式 --timeout 时按 diff 行数自适应
 * （2.5s/行 + 60s，cap 1800——见 adaptiveReviewTimeoutSec；spike 2026-12-03 实测基线）。
 */
import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import {
  resolveRouting, runAgent,
  resolveGlobalConfigPath, resolveProjectConfigPath, filterProjectConfig, envGet,
  NATIVE_SESSION_FAMILY, backendFamily, extractRiskField,
  EXTERNAL_EXECUTOR_BACKENDS,
  verifyAll, renderVerifyTable,
} from './socai-routing.mjs';
import { parseReviewVerdict } from './.claude/skills/socai/_runtime/review-verdict.mjs';

/** B1 verdict 协议（I6）：re-export 供编排者/测试统一从 socai-call 取解析契约。 */
export { parseReviewVerdict };

/** 仓根（run-log.sh 等仓内资源按此解析；经软链 ~/.local/bin/socai-call 调用也不漂）。 */
const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));

/**
 * B1 verdict 协议：解析报告里的 socai-verdict 围栏/裸 JSON。
 * reportHasConcerns 的结构化继任（后者保留兼容，v2 /ma 仍用）；失败 {ok:false, reason} 不抛。
 */
export function reportVerdict(report) {
  return parseReviewVerdict(report);
}

/** 无 --timeout 时的默认秒数：exec 3600，审稿命令 600。 */
export function defaultTimeoutSec(cmd) {
  return cmd === 'exec' ? 3600 : 600;
}

/**
 * diff-review 自适应超时（秒）：无显式 --timeout 时按 diff 行数给预算。
 * 实测基线（spike 2026-12-03，同 250 行 diff）：GLM 经 dsh 723s（≈2.9s/行）、codex/gpt-5.5
 * 195s（≈0.78s/行）——按 2.5s/行 + 60s 底取保守值，cap 1800s；capDiff 500 行封顶 → 最大
 * 1310s，最慢档仍有余量。600s 固定值曾把 723s 的真干活饿死成「超时零输出」（0/72 全灭根因）。
 */
export function adaptiveReviewTimeoutSec(diffLineCount) {
  const n = Number.isFinite(diffLineCount) && diffLineCount > 0 ? diffLineCount : 0;
  return Math.min(1800, 60 + Math.round(2.5 * n));
}

/** 原生 executor 模式：未配外部 backend（deepseek/cursor/codex/claude-glm/dsh）→ glm 会话 subagent。 */
export function isNativeExecutorMode(env = process.env) {
  if (envGet('EXECUTOR_BACKEND', env)) return false;
  const globalConfig = loadJsonSafe(resolveGlobalConfigPath()) || {};
  const eb = globalConfig.roles?.executor?.backend;
  if (!eb) return true;
  return !EXTERNAL_EXECUTOR_BACKENDS.includes(eb);
}

/** 同族 theater 告警（非阻塞）：stderr 显眼提示 + 返回 true 供报告头 THEATER_RISK=1。 */
export function warnTheaterRisk(executorRt, reviewerRt, err, { nativeExecutor = false } = {}) {
  const eb = executorRt?.backend;
  const rb = reviewerRt?.backend;
  if (!rb) return false;
  const ef = nativeExecutor ? NATIVE_SESSION_FAMILY : backendFamily(eb);
  const rf = backendFamily(rb);
  if (!ef || !rf || ef !== rf) return false;
  // 同一 backend、两个不同 model 算跨模型分层，不是 theater（原 dsh 专属豁免泛化：
  // 单 backend 分层路由是常态——claude glm-5.3-flash 执行 / glm-5.4 审，spike 2026-12-03）
  if (eb === rb) {
    const em = executorRt?.model;
    const rm = reviewerRt?.model;
    if (em && rm && em !== rm) return false;
  }
  const execLabel = nativeExecutor ? 'native-glm' : eb;
  err.write(`⚠️ 同模型 theater 风险:executor=${execLabel} reviewer=${rb}\n`);
  return true;
}

/** plan/diff review 报告是否含 CONCERNS（verdict 行或 blocker 清单）。 */
export function reportHasConcerns(report) {
  const t = String(report || '');
  return /CONCERNS/i.test(t) || /verdict.*❌/i.test(t) || /blocker/i.test(t);
}

/** socai 日志根（镜像 socai-batch.mjs 的 logRoot：SOCAI_LOG_ROOT > SOCAI_HOME/logs > ~/.local/share/socai/logs）。 */
function logRoot(env) {
  const home = env.SOCAI_HOME || path.join(env.HOME || homedir(), '.local/share/socai');
  return env.SOCAI_LOG_ROOT || path.join(home, 'logs');
}

/**
 * plan_review 事件机械写入（direction-first-slim Batch 4 报表的生产写入方）。
 * 传了 slug 且 $SOCAI_LOG_ROOT/current/<slug> 有活跃 run 才写；否则静默跳过（CLI 独立可用）。
 * 写失败只 stderr warn，不把成功的 plan-review 变成 exit 1。
 */
function logPlanReviewEvent({ slug, report, rt, r, cwd, env, err }) {
  if (!slug) return;
  let runId = null;
  try { runId = readFileSync(path.join(logRoot(env), 'current', slug), 'utf8').trim(); } catch { return; }
  if (!runId) return;
  const runLog = path.join(SCRIPT_DIR, '.claude', 'skills', 'socai', '_runtime', 'run-log.sh');
  if (!existsSync(runLog)) {
    err.write('⚠️ run-log.sh 不可用，plan_review 事件未记\n');
    return;
  }
  const earlyStop = detectPlanReviewEarlyStop(report);
  const payload = JSON.stringify({
    schema: 2,
    origin: 'call',
    verdict: (earlyStop || reportHasConcerns(report)) ? 'CONCERNS' : 'APPROVE',
    early_stop: earlyStop,
    // fallback 接管时以实际执行的 backend 为准（rt.backend 只是主配置）
    reviewer: r.degraded ? String(r.backendId || rt.backend)
      : (rt.model ? `${rt.backend}/${rt.model}` : String(rt.backend || '')),
  });
  const w = spawnSync('bash', [runLog, 'event', '--slug', slug, '--type', 'plan_review', '--json', payload], { cwd, encoding: 'utf8', env });
  if (w.status !== 0) {
    err.write(`⚠️ plan_review 事件写入失败: ${(w.stderr || '').trim() || `exit ${w.status}`}\n`);
  }
}

/**
 * usage 事件机械写入（exec-observability：exec / diff-review 每次调用完成后落 token/cost）。
 * runAgent 已解析 usage/costUsd（socai-routing），此前在 exec/review 路径被丢弃 → 报表看不到花费。
 * 与 logPlanReviewEvent 同协议：有 slug 且 $SOCAI_LOG_ROOT/current/<slug> 有活跃 run 才写；否则静默跳过。
 * usage 为空（kimi 等不暴露）也落事件，标 usage_missing=true；写失败只 stderr warn，不改退出码。
 */
function logUsageEvent({ slug, cmd, context, rt, r, cwd, env, err }) {
  if (!slug) return;
  let runId = null;
  try { runId = readFileSync(path.join(logRoot(env), 'current', slug), 'utf8').trim(); } catch { return; }
  if (!runId) return;
  const runLog = path.join(SCRIPT_DIR, '.claude', 'skills', 'socai', '_runtime', 'run-log.sh');
  if (!existsSync(runLog)) {
    err.write('⚠️ run-log.sh 不可用，usage 事件未记\n');
    return;
  }
  const tokens = Number.isFinite(Number(r.usage)) && r.usage != null && r.usage !== '' ? Number(r.usage) : null;
  const cost = Number.isFinite(Number(r.costUsd)) && r.costUsd != null && r.costUsd !== '' ? Number(r.costUsd) : null;
  const payload = JSON.stringify({
    origin: 'call',
    cmd,
    backend: String(r.backendId || rt.backend || ''),
    model: rt.model || null,
    tokens,
    costUsd: cost,
    context: context || cmd,
    ...(tokens == null ? { usage_missing: true } : {}),
  });
  const w = spawnSync('bash', [runLog, 'event', '--slug', slug, '--type', 'usage', '--json', payload], { cwd, encoding: 'utf8', env });
  if (w.status !== 0) {
    err.write(`⚠️ usage 事件写入失败: ${(w.stderr || '').trim() || `exit ${w.status}`}\n`);
  }
}

/** 读 JSON 文件，失败返回 null（socai.mjs 的 loadJsonSafe 在 socai-routing 未 export，本地实现）。 */
function loadJsonSafe(p) {
  try { return JSON.parse(readFileSync(p, 'utf8')); } catch { return null; }
}

/** git 仓库根（非 git repo 返回 null，跳过项目 config）。用 node 内置 spawnSync，零依赖（I1）。 */
function findRepoRoot() {
  try {
    const r = spawnSync('git', ['rev-parse', '--show-toplevel'], { encoding: 'utf8' });
    if (r.status !== 0 || !r.stdout) return null;
    return r.stdout.trim();
  } catch { return null; }
}

/**
 * 加载某角色的 routing 三元组 { backend, model, fallback }。
 * 复用 socai-routing 的 resolveRouting（四层配置：默认 profile < 全局 < 项目(I10 剔主观) < env）。
 * executor 可传 risk（'high'|'low'|null）：high 且配了 roles.executor_high_risk 才升级写手。
 */
export function loadRouting(role, { env = process.env, cwd, risk = null } = {}) {
  const globalConfig = loadJsonSafe(resolveGlobalConfigPath()) || {};
  const repoRoot = cwd !== undefined ? cwd : findRepoRoot();
  let projectConfig = {};
  if (repoRoot) {
    const raw = loadJsonSafe(resolveProjectConfigPath(repoRoot)) || {};
    projectConfig = filterProjectConfig(raw).cleaned; // I10：剔 backend/model/roles/key
  }
  const profile = globalConfig.profile || 'default';
  const routing = resolveRouting({ flags: {}, globalModel: null, profile, globalConfig, projectConfig, env, risk });
  return routing[role];
}

/** 两层 5 维（direction-first-slim）：前 2 维=第一关（方向生死，任一 ❌ 早停），后 3 维=第二关（执行防翻车）。
 *  模板 SSOT = 本文件 PLAN_REVIEW_DIMS + buildPlanReviewPrompt；.claude/skills/socai-attack/SKILL.md 只镜像维度名与会话模型回落流程。 */
export const PLAN_REVIEW_DIMS = [
  '方向与更简解', '致命假设与试错',
  '依赖与隐藏影响面', '验证真值力', '不可逆/高危边界',
];

/** 第一关早停检测：只认结论行的显式裁决；模板选项枚举回显（「通过 / 需修订 / SPIKE_REQUIRED」）不算早停。 */
export function detectPlanReviewEarlyStop(report) {
  const text = String(report || '');
  const line = text.split('\n').find((l) => /结论[:：]/.test(l)) || text;
  return !/通过\s*\/\s*需修订/.test(line) && /第一关不通过|SPIKE_REQUIRED/.test(line);
}

/**
 * 拼 plan-review prompt：按本文件 PLAN_REVIEW_DIMS 的两层 5 维模板（SSOT），要求逐行对应。
 * 前两维是第一关（方向生死）：任一 ❌ 直接早停（输出「第一关不通过」/「SPIKE_REQUIRED」），
 * 不展开第二关——把强模型的注意力先压在「该不该做」而非「写得细不细」。
 * 不强求强模型吐结构化 JSON（易漂移），只要 markdown 维度覆盖即可。
 */
export function buildPlanReviewPrompt(masterPath, specPaths = []) {
  const master = readFileSync(masterPath, 'utf8');
  const specs = specPaths.length
    ? specPaths.map((p) => `--- ${p} ---\n${readFileSync(p, 'utf8')}`).join('\n\n')
    : '(无子 plan)';
  return [
    '你是计划审核者。审核以下总纲 + 子 plan，按两层 5 维输出 markdown 报告。',
    '立场：假设计划有问题，找证据推翻或坐实；禁止把「写得详细」当「通过」。',
    '',
    '## 总纲', master,
    '',
    '## 子 plan', specs,
    '',
    '## 第一关（方向生死，任一 ❌ 直接早停，不展开第二关）',
    '- 方向与更简解：✅ / ❌（是否伪需求/治症状；有无成本低一个量级的替代方案）',
    '- 致命假设与试错：✅ / ❌（哪 1~2 个前提为假则全盘作废；是否已实测，未实测应先跑 /socai-spike）',
    '第一关任一 ❌ → 输出「第一关不通过」与「SPIKE_REQUIRED」，跳过第二关直接给结论。',
    '## 第二关（执行防翻车，第一关全 ✅ 才审）',
    '- 依赖与隐藏影响面：✅ / ❌（依赖顺序 / 遗漏依赖 / 契约绑定）',
    '- 验证真值力：✅ / ❌（验收手段是否真打到真实链路，而非 mock/表面绿）',
    '- 不可逆/高危边界：✅ / ❌ / N/A（线上数据/安全信任边界/不可逆迁移；无则 N/A）',
    '## 输出要求（逐行对应，缺维度写 N/A(理由)，不新增维度，只输出报告无 preamble）',
    '计划审核：<总纲路径> + <子plan>',
    '- 方向与更简解：✅ / ❌（…）',
    '- 致命假设与试错：✅ / ❌（…）',
    '- 依赖与隐藏影响面：✅ / ❌（…）',
    '- 验证真值力：✅ / ❌（…）',
    '- 不可逆/高危边界：✅ / ❌ / N/A（…）',
    '- 结论：通过 / 需修订（具体建议）/ SPIKE_REQUIRED',
    '- 下一步：通过 → /socai；需修订 → 修订 plan（socai-batch plan-revise）；SPIKE_REQUIRED → /socai-spike',
    '',
    '只输出这份报告。',
  ].join('\n');
}

/** socai-attack diff 的审核维度关键词（用于覆盖自检）。 */
export const DIFF_REVIEW_DIMS = ['严重 bug', '边界', '安全', '测试覆盖', '半完成', 'verdict'];

/**
 * 截断超长 diff（防压垮强模型）；超 maxLines 只取前段并标注。
 * batch diff 理论上有界（每批小），这是安全网。
 */
export function capDiff(diffText, maxLines = 500) {
  const lines = String(diffText || '').split('\n');
  if (lines.length <= maxLines) return lines.join('\n');
  return lines.slice(0, maxLines).join('\n') +
    `\n\n…（diff 截断：${lines.length - maxLines} 行未显示，强模型只审前 ${maxLines} 行；完整 diff 走 git 自查）`;
}

/**
 * 拼 diff-review prompt：对抗式审一批 git diff，找 bug/边界/安全/逻辑错。
 * 与 plan-review 平行，但维度是 diff 维（不是计划维度）。
 * @param {{jsonFormat?: boolean}} opts jsonFormat=true（--format=json）：追加「以 socai-verdict JSON
 *   围栏结尾」的机器可读 verdict 要求（B1 契约 I6，parseReviewVerdict 消费）。默认不加（行为不变）。
 */
export function buildDiffReviewPrompt(diffText, baseRef, headRef, { jsonFormat = false } = {}) {
  const lines = [
    '你是 diff 审核者。对抗式审核以下 git diff，找 bug / 边界 / 安全 / 逻辑错。',
    '立场：假设有问题，找证据；禁止把「能跑」当「通过」。',
    '',
    `## diff（${baseRef}..${headRef}）`,
    diffText,
    '',
    '## 输出要求（markdown，逐行对应，缺项写 N/A(理由)，不新增维度，只输出报告）',
    `diff 审核：${baseRef}..${headRef}`,
    '- 严重 bug（逻辑错/崩溃/数据损坏）：✅ / ❌（file:line + 问题）',
    '- 边界 / 异常路径：✅ / ❌',
    '- 安全（注入/鉴权/泄漏）：✅ / ❌',
    '- 测试覆盖：✅ / ❌（改了行为却没测？）',
    '- 半完成 / 遗漏：✅ / ❌',
    '- verdict：APPROVE / CONCERNS（blocker 清单）',
  ];
  if (jsonFormat) {
    lines.push(
      '',
      '## 机器可读 verdict（B1 契约 I6）',
      '报告末尾以 ```socai-verdict JSON 围栏结尾，结构：',
      '{"verdict":"APPROVE"|"CONCERNS","blocker":[{"id","severity","file","line","title","unsure"?}],"concern":[…],"nit":[…]}',
      'severity 仅 security / data-loss / crash / acceptance 可入 blocker（其余会被 parser 降为 concern）；',
      'verdict 字段须与数组一致（blocker 非空 ⇒ CONCERNS）。',
    );
  }
  lines.push('', '只输出这份报告。');
  return lines.join('\n');
}

/** 维度覆盖自检：<threshold/总维度 则追加 ⚠️ 警告 + 原文回吐（不卡死、不强解）。 */
export function coverageWarn(report, { dims = PLAN_REVIEW_DIMS, threshold = 4 } = {}) {
  const text = String(report || '');
  const hit = dims.filter((d) => text.includes(d)).length;
  if (hit >= threshold) return '';
  // 第一关早停（方向一票否决）：显式早停标记 + 第一关 2 维齐全 → 第二关是有意跳过，不算维度不全。
  // 仅对 plan-review 五维生效（dims 传别的数组，如 diff-review，行为不变）。
  if (dims === PLAN_REVIEW_DIMS && detectPlanReviewEarlyStop(text)
    && PLAN_REVIEW_DIMS.slice(0, 2).every((d) => text.includes(d))) {
    return '';
  }
  return `\n\n⚠️ 强模型输出维度不全(${hit}/${dims.length})，报告原文见上；建议重跑或回退会话模型 /socai-attack 审。`;
}

/**
 * 去尾部 JSON 行（kimi 的 meta / claude 的 usage 残留）。
 * extractAgentContent 对「纯文本报告 + 尾随换行 + JSON 行」场景可能残留尾部 JSON（末尾空行使 pop 提前 break）；
 * socai-call 兜底清理，保证给编排者的报告无 JSON 噪音。对真实 kimi（parts 路径已干净）无副作用。
 */
export function stripTrailingJsonLines(text) {
  const lines = String(text || '').split('\n');
  while (lines.length && lines[lines.length - 1].trim() === '') lines.pop();
  while (lines.length) {
    const tail = lines[lines.length - 1].trim();
    if (!tail.startsWith('{')) break;
    try { JSON.parse(tail); lines.pop(); } catch { break; }
  }
  return lines.join('\n');
}

/**
 * 主入口。返回退出码（不直接 process.exit，便于单测）。
 * @param {string[]} argv 默认 process.argv.slice(2)
 * @param {object} hooks 测试注入：env / cwd / stdout / stderr
 */
export async function main(argv = process.argv.slice(2), hooks = {}) {
  const env = hooks.env || process.env;
  const out = hooks.stdout || process.stdout;
  const err = hooks.stderr || process.stderr;
  const cwd = hooks.cwd;

  const [cmd, ...rest] = argv;
  if (cmd !== 'plan-review' && cmd !== 'diff-review' && cmd !== 'exec' && cmd !== 'verify') {
    err.write('用法: node socai-call.mjs plan-review <master.md> [spec.md...] | diff-review <base> <head> | exec <prompt-file> [--timeout=3600] | verify\n');
    return 2;
  }
  // verify（探连通）：verifyAll 逐 backend probeBackend → renderVerifyTable 出表。只读、不写 run-log；
  // 全 ok → exit 0，任一 fail → exit 1（backend 缺 bin / 缺鉴权也算 fail，reason 列给原因）。
  if (cmd === 'verify') {
    try {
      const results = await verifyAll();
      out.write(`${renderVerifyTable(results)}\n`);
      return results.every((r) => r.ok) ? 0 : 1;
    } catch (e) {
      err.write(`[socai-call] verify 失败: ${e.message}\n`);
      return 1;
    }
  }
  // --slug <slug>（或 env SOCAI_RUN_SLUG）：plan-review 审完后机械写 plan_review 事件。
  // 值可能是位置参数须从文件参数剔除（每个 --slug 后的值都剔）；等号形式保留完整值（slug 可含 '='之外字符）
  const slugValueIdx = new Set();
  rest.forEach((f, i) => {
    if (f === '--slug' && rest[i + 1] && !rest[i + 1].startsWith('--')) slugValueIdx.add(i + 1);
  });
  const slugFlagIdx = rest.lastIndexOf('--slug'); // 多个 --slug 时最后一个的值才算 slug
  const slugEq = [...rest].reverse().find((f) => f.startsWith('--slug='));
  // 守卫 slugFlagIdx >= 0：`rest[-1 + 1]` = `rest[0]`，少了守卫就会把第一个位置参数（prompt / master 文件）
  // 误当 slug（exec 不带 --slug 时 slug 变成 prompt 文件名，usage 事件因此静默丢失）。
  let slug = (slugFlagIdx >= 0 ? rest[slugFlagIdx + 1] : null)
    || (slugEq ? slugEq.slice('--slug='.length) : null)
    || env.SOCAI_RUN_SLUG || null;
  const opts = rest.filter((f, i) => !f.startsWith('--') && !slugValueIdx.has(i));
  if (slug && !/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,80}$/.test(slug)) {
    // 提示按 cmd 说准：exec / diff-review 不带 --slug 时本就该走 env / 跳过，不是「格式非法」。
    const what = cmd === 'plan-review' ? 'plan_review' : 'usage';
    err.write(`⚠️ --slug 格式非法（${slug}），${what} 事件跳过\n`);
    slug = null;
  }
  const timeoutArg = rest.find((f) => f.startsWith('--timeout'));
  const explicitTimeoutSec = timeoutArg ? Number(timeoutArg.split('=')[1]) : null;
  if (timeoutArg && !Number.isFinite(explicitTimeoutSec)) {
    err.write('用法: node socai-call.mjs plan-review <master.md> [spec.md...] | diff-review <base> <head> | exec <prompt-file> [--timeout=3600] | verify\n');
    return 2;
  }
  // diff-review 无显式 --timeout 时在拿到 diff 后按行数自适应（见 adaptiveReviewTimeoutSec）
  let timeoutSec = explicitTimeoutSec ?? defaultTimeoutSec(cmd);
  const riskArg = rest.find((f) => f.startsWith('--risk='));
  const riskFlag = riskArg ? riskArg.split('=')[1] : null;
  const risk = riskFlag === 'high' || riskFlag === 'low' ? riskFlag : null;
  // --format=json：仅 diff-review 生效——prompt 末尾追加 socai-verdict 围栏要求（B1 契约 I6）。plan-review 不变。
  const formatArg = rest.find((f) => f.startsWith('--format='));
  const jsonFormat = formatArg ? formatArg.split('=')[1] === 'json' : false;

  // exec：spawn 外部 executor backend（claude-deepseek/dsh/cursor/codex/claude-glm）跑一个 batch prompt 文件。
  // 与原生 socai-executor subagent 二选一；编排者按 roles.executor 决定是否调本命令。无 coverageWarn（执行非审核）。
  if (cmd === 'exec') {
    if (opts.length < 1) {
      err.write('用法: node socai-call.mjs exec <prompt-file>\n');
      return 2;
    }
    const [promptFile] = opts;
    let execPrompt;
    try {
      execPrompt = readFileSync(promptFile, 'utf8');
    } catch (e) {
      err.write(`[socai-call] 读 prompt 文件失败: ${e.message}\n`);
      return 2;
    }
    // --risk= 优先；否则从 prompt 文件抽 ^risk:（编排者也可把子 plan 拼进 prompt）
    const riskResolved = risk || extractRiskField(execPrompt);
    const rt = loadRouting('executor', { env, cwd, risk: riskResolved });
    if (!rt || !rt.backend) {
      err.write('[socai-call] executor 未配置。原生路径用 socai-executor subagent；外部路径在 ~/.config/socai/config.json 配 roles.executor={backend:"claude-deepseek"|...}\n');
      return 2;
    }
    if (rt.backend === 'sparring') {
      err.write('[socai-call] executor 配成 sparring（仅 reviewer）；换成 claude-deepseek/dsh/cursor/codex/claude-glm/claude。\n');
      return 1;
    }
    try {
      const r = await runAgent(rt.backend, execPrompt, {
        model: rt.model, fallback: null, // exec 不 fallback：配置的 executor 失败应干净报错（让编排者 fixer/escalation 处理），
        // 不静默换模型（如 claude-deepseek 401 → fallback cursor → cursor 自主 git 挂起）。profile 的 fallback 在此忽略。
        timeoutMs: timeoutSec * 1000,
        cwd: cwd || process.cwd(),
      });
      const summary = (r.content || '').trim();
      if (!summary) {
        err.write(`[socai-call] ${rt.backend} 返回空内容（可能超时或无响应）。\n`);
        return 1;
      }
      out.write(summary + '\n');
      logUsageEvent({ slug, cmd: 'exec', context: promptFile, rt, r, cwd, env, err });
      if (r.degraded) err.write(`[socai-call] 降级 ${r.degraded}\n`);
      return 0;
    } catch (e) {
      err.write(`[socai-call] ${rt.backend} 失败: ${e.message}\n`);
      return 1;
    }
  }

  // 按命令拼 prompt + 选覆盖维度（plan-review / diff-review 共享）
  let prompt;
  let dims;
  let diffRange = null; // diff-review 的 usage 事件 context（base..head）
  if (cmd === 'plan-review') {
    if (opts.length < 1) {
      err.write('用法: node socai-call.mjs plan-review <master.md> [spec.md...]\n');
      return 2;
    }
    const [master, ...specs] = opts;
    try {
      prompt = buildPlanReviewPrompt(master, specs);
    } catch (e) {
      err.write(`[socai-call] 读计划文件失败: ${e.message}\n`);
      return 2;
    }
    dims = PLAN_REVIEW_DIMS;
  } else {
    // diff-review：跑 git diff <base> <head>，截断，拼 prompt
    if (opts.length < 2) {
      err.write('用法: node socai-call.mjs diff-review <base> <head>\n');
      return 2;
    }
    const [base, head] = opts;
    const g = spawnSync('git', ['diff', base, head], { encoding: 'utf8', cwd: cwd || process.cwd() });
    if (g.status !== 0) {
      err.write(`[socai-call] git diff ${base} ${head} 失败 (exit ${g.status}): ${(g.stderr || '').trim() || '(无 stderr)'}\n`);
      return 2;
    }
    const diffText = capDiff(g.stdout);
    if (!diffText.trim()) {
      err.write(`[socai-call] diff ${base}..${head} 为空（无改动或 ref 不存在）。\n`);
      return 2;
    }
    // 自适应预算（spike 2026-12-03）：600s 固定值曾把 723s 的真干活饿死成「超时零输出」。
    if (explicitTimeoutSec == null) {
      const diffLines = diffText.split('\n').length;
      timeoutSec = adaptiveReviewTimeoutSec(diffLines);
      err.write(`[socai-call] diff ${diffLines} 行 → 自适应超时 ${timeoutSec}s（--timeout=N 显式覆盖）\n`);
    }
    prompt = buildDiffReviewPrompt(diffText, base, head, { jsonFormat });
    dims = DIFF_REVIEW_DIMS;
    diffRange = `${base}..${head}`;
  }

  const rt = loadRouting('reviewer', { env, cwd });
  const execRt = loadRouting('executor', { env, cwd });
  const theaterRisk = warnTheaterRisk(execRt, rt, err, { nativeExecutor: isNativeExecutorMode(env) });

  // sparring 是审 diff 的 exit-code 协议（runSparringReview CONCERNS 会 .slice(-500) 截断），
  // 不吐长 markdown 报告；plan-review/diff-review 需长推理 backend。要 exit-code 式审 diff 直接调 sparring。
  if (rt.backend === 'sparring') {
    err.write('[socai-call] reviewer 配成 sparring（仅 exit-code 协议，长报告会被截断）；plan-review/diff-review 需长推理 backend。\n');
    err.write('把 ~/.config/socai/config.json 的 roles.reviewer.backend 改成 kimi/claude，或 SOCAI_REVIEWER_BACKEND=kimi（或 MA_REVIEWER_BACKEND）。\n');
    return 1;
  }

  try {
    const r = await runAgent(rt.backend, prompt, {
      model: rt.model, fallback: rt.fallback, timeoutMs: timeoutSec * 1000,
    });
    const report = stripTrailingJsonLines(r.content || '').trim();
    if (!report) {
      err.write(`[socai-call] ${rt.backend} 返回空内容（进程成功但无输出，可能超时截断或模型无响应）。\n`);
      err.write('降级建议：编排者改用会话模型按 /socai-attack 流程审（SKILL.md 现有路径）。\n');
      return 1;
    }
    // 两条命令阈值同为 4：plan-review 从 12 收敛到 4（两层 5 维后只卡 4/5；第一关早停由 coverageWarn 内部豁免）
    const threshold = 4;
    const theaterHeader = (theaterRisk && reportHasConcerns(report)) ? 'THEATER_RISK=1\n' : '';
    out.write(theaterHeader + report + coverageWarn(report, { dims, threshold }) + '\n');
    if (cmd === 'plan-review') logPlanReviewEvent({ slug, report, rt, r, cwd, env, err });
    else logUsageEvent({ slug, cmd, context: diffRange, rt, r, cwd, env, err });
    if (r.degraded) err.write(`[socai-call] 降级 ${r.degraded}\n`);
    return 0;
  } catch (e) {
    err.write(`[socai-call] ${rt.backend} 失败: ${e.message}\n`);
    err.write('降级建议：编排者改用会话模型按 /socai-attack 流程审（SKILL.md 现有路径）。\n');
    return 1;
  }
}

// realpathSync：经 symlink 调用（~/.local/bin/socai-call → 此文件）时 argv[1] 是软链路径、
// import.meta.url 是真实路径，不等会让 main 不跑（静默 exit 0 无输出）。解软链后再比。
const isMain = (() => { try { return process.argv[1] && fileURLToPath(import.meta.url) === realpathSync(process.argv[1]); } catch { return false; } })();
if (isMain) {
  main().then((code) => process.exit(code)).catch((e) => {
    console.error(`[socai-call] 未捕获: ${e.stack || e.message}`);
    process.exit(1);
  });
}
