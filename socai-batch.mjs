#!/usr/bin/env node
/**
 * socai-batch — mechanical-loop B3/B4：批循环机械记账（plan-next / verify / review-done / finish）。
 * 零依赖 node 内建。**不 spawn 任何 agent**（铁律：finish 的 distill 只 prepare，spawn 归编排者）。
 *
 * 把「编排者 LLM 读协议做记账」换成脚本：选下一个 feature、跑 gate、判风险、消费 review verdict、
 * 收尾守卫、写 schema:2 事件。决策永远在 stdout 单行 JSON 的 `next` 字段里，编排者只读它。
 *
 * 用法：
 *   node socai-batch.mjs plan-next --slug S [--cwd P]
 *     读 `.socai/S/feature_list.json`（B1 validator，initial:false）选第一条 passes:false 且
 *     depends_on 全 passes:true 的 entry；无 feature_list.json → exit 2（先由 initializer 产五件套）。
 *     B7 起有唯一写行为：json 命中时写 `.socai/S/feature-<id>.prompt.md`（首行 `risk:` / 次行 `tags:`，
 *     外部模式 extractRiskField 只认 ^risk: 行），含 entry 全文 + repo-notes/init.sh 路径 + 验收命令 +
 *     paradigm_review（bug-memory 范式命中时）——spawn 直接引用，编排者不再拼 prompt。
 *     gate-summary 由 verify 落盘 `.socai/<slug>/.review/<feature>.gate-summary.md`（next:review 时），
 *     给 reviewer 消费；executor prompt 不再带占位。
 *     **仍不 spawn 任何 agent**。stdout 单行 JSON：
 *       {next:"<id>", source:"json", feature:{…}, remaining:N, spawn_prompt_path, paradigm_review?}
 *       / {next:"none", remaining:N}
 *       / --ready-set: {next:["<id>",…], source:"json", remaining:N, spawn_prompt_paths:[…]}
 *         （并行候选集：依赖满足 + 白名单互斥，全 entry 有 wave 时取最小 wave 集；next 为数组）
 *
 *   node socai-batch.mjs verify --slug S --base <sha> --feature <id> [--batch N]
 *                               [--test-cmd "<cmd>"] [--gate-timeout 1200] [--cwd P]
 *     前置即 gate：tree_clean（脏树 → fixer）；wip_head 已降非阻塞 warn（0/105 实测零拦截，2026-12-03）。
 *     tamper 先于一切 eval（I8：对比 feature_list.orig.json，除 passes|commit 外字段）。
 *     B7 追加（gate 序列之后，fail-fast 不遮真因）：entry 存在时扫 `git log $base..HEAD --format=%B`
 *     非 plans/.socai/ 治理 commit 的 body——缺 `Test-Cmd:` trailer → fail `TRAILER_MISSING`；
 *     entry.e2e_cmd 存在而缺 `E2E: pass` → fail `E2E_MISSING`（查 range 不查 -1，编排者治理 commit
 *     在后即假红，review #16②）；entry.passes 仍 false → fail `PASSES_NOT_FLIPPED`。
 *     entry.artifact 存在 → 产物 html 跑 isChoiceApp（lint-smoke.mjs，只记信号不 fail）：
 *     选择类 UI → `risk.paradigm="choice"`，非选择类 → `"n/a"`（review #16③：plan-next 时产物还不存在）。
 *     从 entry 合成临时 spec `.socai/S/.verify/<id>.spec.md` 喂 socai-run gate（I2：只调用不改 gate）。
 *     gate 目录解析：`$SOCAI_HOME/gates/` 优先；用仓内副本前 grep LT_DIFF_BASE（旧 vendored gate 对
 *     已 commit diff 假绿，lesson socai-whitelist-committed-diff），否则记 gate_skipped:<name> 跳过。
 *     is-high-risk exit 2 = gate 错误（fail）；>300 行为补充信号。
 *     决策 → 自己 append gate / fixer 事件（run-log.sh，schema:2，origin:"batch"，feature 走 --json payload）。
 *     B2 真值闭环：next:"review" 时自动落盘 `.socai/<slug>/.review/<feature>.gate-summary.md`（已绿 gate
 *     及耗时 / diff 行数文件数 / risk.rule / warnings）且 stdout 带 `gate_summary_path`；fixer/next 不写不带。
 *
 *   node socai-batch.mjs review-done --slug S --feature <id> [--verdict-file <path>]
 *                                     [--verdict-json '<json>'] [--reviewer <id>] [--batch N] [--cwd P]
 *     reviewer 交卷后的机械消费（B4a，I5 blocker-only）。verdict 来源：
 *     `--verdict-file`（默认 `.socai/S/.review/<feature>.json`，reviewer 按 B1 协议 Bash 落盘）
 *     > `--verdict-json`（attended 兜底；文件缺失或解析失败时回落）> 解析失败 → review_unavailable。
 *     决策表：blocker>0 → fixer 事件 reason=blocker:<ids>（review 类 attempts 真源 = jsonl blocker:* 计数，
 *     >3 → STOP fixer_exhausted:review）；concern disposition（fix-now → carry `- [ ]` / defer → `- [~]` / accept → 只进事件）
 *     → next；APPROVE → next。review_unavailable（I12）不计 infra_fails：第 1 次 → review_retry（全量），
 *     第 2 次 → carry 追加 `⚠️ review_unavailable <feature>` + next（不 STOP）。
 *     自己 append review 事件（schema:2：verdict/blocker/concern/nit/topics≤5/delta/reviewer）+
 *     progress.md 镜像一行 + `.socai/S/carry.md`。stdout：{next, attempts, carry_count, reason?}。
 *
 *   node socai-batch.mjs finish --slug S [--status done|blocked|aborted] [--reason T]
 *                               [--distill=prepare|skip|done] [--accept-unreviewed] [--json '{…}'] [--cwd P]
 *     收尾守卫（B4b，I4）。done 四前置（任一不满足 → exit 1 列出哪条）：全 feature passes:true；
 *     每 feature ≥1 条 gate 事件且最后一条 pass 且 head==entry.commit（否则 NO_GATE_EVENT/HEAD_MISMATCH）；
 *     carry 无 `- [ ]`（`[~]` 合法；`⚠️ review_unavailable` 行需 --accept-unreviewed）；无未收敛 fixer。
 *     blocked|aborted 无前置但 --reason 必填。distill 三段式：prepare（默认）机械判定 required/skipped_clean，
 *     required 时拼 distill prompt 落 `.socai/S/distill.prompt.md` 并返回 next:"distill"（**不收口不 spawn**）；
 *     done 扫 lessons 新文件 → bug-memory.sh ingest → 计数；skip 显式跳过。3 条 lesson 防回归断言机械检查
 *     进 run_finish 的 lesson_assertions（违规必须出现、不阻塞）。最终调 run-log.sh finish --json
 *     必带 {reason, distill, carry_open, attempts_total, features_total, features_passed, unreviewed}。
 *
 *   node socai-batch.mjs report [--run <id> | --slug <slug> | --all | --last N] [--json]
 *     eval 度量（B8）：读 $SOCAI_LOG_ROOT/runs/*.jsonl 算 9 指标出表，对照 docs/socai-eval-baseline.md。
 *     --slug 经 current/<slug> 指针或事件 slug/run_id 后缀匹配唯一 run（与 --run/--all/--last 互斥）。
 *     **jsonl 只读**；schema:1 旧事件内存归一后参与计算（scripts_check→result、fixer attempt/round→attempts、
 *     缺 feature 用 batch:N、concerns_topics→topics、run-3 多键 gate test_gate/hack_count/commit_msg 各自 pass、
 *     spawn 用 role:reviewer|executor）——输出 `schema:"1→2"`。指标：total_min（run_start→run_finish，
 *     >2h 事件 gap 拆 gap_min 不计工时；无 run_finish 或 aborted → unfinished:true）、exec_min（executor spawn
 *     → 下一条 gate/review；run 无 spawn 事件回退 batch_start→下一条 gate/review，标 exec_fallback）、
 *     review_min/rounds（gate/fixer/reviewer-spawn → 连续 review 类事件含 review 类 infra，止于最后一条；
 *     verdict unavailable 单列不计轮）、fixer_min/rounds（fixer → 下一条 gate）、human_stops（run_finish
 *     blocked|aborted=1、done=0、无 run_finish=1，附 stop_reason）、final_gate_green（组=feature 缺省 batch，
 *     组内红 gate 其后同组无 pass → false，I4 口径泛化）、distill（run_finish.distill 归一）、recall（status,hits）、
 *     review_trigger_rate（review_required:true 的 gate / 全部 gate）。输出：人读表 → stderr（恒）；
 *     --json → stdout 单行 {runs:[…], count}（runs[].exec 执行段）；同时覆盖写 $SOCAI_LOG_ROOT/REPORT.md。默认 --all；
 *     --run 匹配 run_id 全等或唯一前缀。
 *
 *     执行段（exec-report，纯追加，价值段语义不变）：runs[].exec = { run_id, slug, time_source, features[], totals }。
 *     每 feature：exec_min 耗时、time_source（jsonl 有 feature_start/feature_done → 'events' 精算；
 *     否则 'approx'——jsonl 事件窗（前一 feature 末事件/最近 executor spawn → 本 feature 末事件）+ target_repo
 *     git commit 时间（窗内计 commits、距顺延前原窗末 ≤2h 的 commit 顺延窗口末且不链式外推，>2h 不桥接））、attempts（fixer attempts
 *     累计值取最大，schema:1 用 round 归一）、gate_rounds/gate_green（与价值段同口径）、fixer_rounds、
 *     review_verdicts（按 feature 归组的 verdict 列表）、usage（feature 归属的 usage 事件合计；缺失/不可归属 →
 *     {usage_missing:true}，不报错）。totals = features/exec_min/gate_rounds/fixer_rounds/usage 跨 feature 合计；
 *     run 级零 usage 事件 → totals.usage.usage_missing。REPORT.md 增「## 执行段（per feature）」节。
 *
 * 退出码：0 = 跑完（决策在 stdout JSON），2 = 用法错（不记事件），1 = 内部错误 / 前置拒绝。
 */
import { spawnSync } from 'node:child_process';
import {
  appendFileSync, chmodSync, closeSync, copyFileSync, existsSync, mkdirSync, openSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, statSync, writeFileSync, writeSync,
} from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { validateFeatureList } from './.claude/skills/socai/_runtime/feature-list.mjs';
import { parseReviewVerdict } from './.claude/skills/socai/_runtime/review-verdict.mjs';
import { appendRecord, readLog, unknownSituationId } from './.claude/skills/socai/_runtime/decisions-log.mjs';
import { runAgent, backendFamily } from './socai-backends.mjs';
import { setupWorktree, teardownWorktree, listWorktrees, worktreeBranch } from './socai-worktree.mjs';
import { adaptiveReviewTimeoutSec, buildDiffReviewPrompt, capDiff, loadRouting } from './socai-call.mjs';

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));

const USAGE = [
  '用法: node socai-batch.mjs plan-next --slug S [--cwd P]',
  '      node socai-batch.mjs plan-next --slug S --ready-set [--max N] [--cwd P]',
  '        （并行候选集：next 为数组 + spawn_prompt_paths，形状与单条模式不同；互斥规则以 socai-batch.test.mjs 为准）',
  '      node socai-batch.mjs plan-revise --slug S --feature <id> [--whitelist "f1,f2"]',
  '                                      [--spec-sync-exempt <token>] [--cwd P]',
  '      node socai-batch.mjs verify --slug S --base <sha> --feature <id> [--batch N]',
  '                                 [--test-cmd "<cmd>"] [--gate-timeout 1200] [--cwd P]',
  '                                 [--repo P]（git/gate 子进程在 P=worktree 跑；.socai/<slug>/ 仍从主仓解析）',
  '      node socai-batch.mjs review-done --slug S --feature <id> [--verdict-file <path>]',
  '                                       [--verdict-json \'<json>\'] [--reviewer <id>] [--batch N] [--cwd P]',
  '                                       [--repo P]（git rev-parse 在 P=worktree 跑；.socai/<slug>/ 仍从主仓解析）',
  '      node socai-batch.mjs finish --slug S [--status done|blocked|aborted] [--reason T]',
  '                                  [--distill=prepare|skip|done] [--accept-unreviewed] [--json \'{…}\'] [--cwd P]',
  '  verify 内置 gate（任一红 → next:"fixer"，gate 类封顶 3）：tree_clean / test_gate(FAIL_TO_PASS) /',
  '    tamper(FEATURE_LIST_TAMPERED，对比 feature_list.orig.json) / file_whitelist / spec_sync /',
  '    source_contract / contract_change / wip_head(warn 非阻塞) / E2E_MISSING / TRAILER_MISSING /',
  '    PASSES_NOT_FLIPPED（扫 base..HEAD commit body，排除 plans/ .socai/ 治理 commit）/ is-high-risk（exit 0 → next:"review"）',
  '  finish done 守卫（任一不满足 → exit 1 列明细，拒绝撒谎）：passes 未全翻 / NO_GATE_EVENT /',
  '    HEAD_MISMATCH / carry "- [ ]"（"- [~]" defer 合法；⚠️ review_unavailable 行需 --accept-unreviewed）/ FIXER_UNRESOLVED',
  '      node socai-batch.mjs resume --slug S [--cwd P]   （烂尾恢复状态卡，≤40 行，只读）',
  '      node socai-batch.mjs anchor --slug S [--cwd P]   （每批 goal/非目标/invariants 锚定卡，≤20 行，只读）',
  '      node socai-batch.mjs doctor --slug S [--cwd P]   （五件套六检查，只读，stdout 单行 JSON）',
  '      node socai-batch.mjs flip --slug S --feature <id> --commit <sha> [--cwd P]',
  '        （B1：executor 收工翻 passes/commit 的唯一写入口——进程间锁串行 RMW + rename 原子替换，',
  '      node socai-batch.mjs report [--run <id> | --slug <slug> | --all | --last N] [--json]',
  '      node socai-batch.mjs run --slug S [--from <dir>] [--goal T] [--mode auto|attended]',
  '                               [--parallel N] [--max-waves N] [--dry-run] [--init-only] [--json] [--cwd P]',
  '    脚本化编排初始化段（run-init）：--from 拷五件套（00-master/feature_list/init.sh/repo-notes/run.json',
  '    + orig 字节副本 + init.sh 可执行；目标 list 已存在则跳过）→ doctor 六检查（红 → exit 2）→ run-log start',
  '    （goal 必填；current/<slug> 已有指针不重复 start）→ 分支 socai/<slug>（脏树按 run.json.baseline：',
  '    clean-cut 拒 exit 1 / reuse-head 照切 / wip-anchor-then-branch 先 anchor commit；merge 收口由人）。',
  '    run.json 另读 wave_cmd / review_waves（波末 checkpoint 消费）。--dry-run 只出 ready-set 预览',
  '    {next:[ids],remaining,waves:"preview"}：不 start / 不切分支 / 零模型调用。--init-only 跑完初始化段',
  '    （from/doctor/start/分支）后 stdout 单行 init JSON 即 exit 0，不进波循环。本段不 spawn 不 verify。',
  '    --parallel≥2 时收工翻账本禁手改（无锁 RMW 丢更新/半文件读）——只许走 flip。',
].join('\n');

const TAIL_MAX = 20;
const FIXER_CAP = 3;

// ---------- 小工具 ----------

function defaultSocaiHome(env) {
  return env.SOCAI_HOME || path.join(env.HOME || '/root', '.local/share/socai');
}

function logRoot(env) {
  return env.SOCAI_LOG_ROOT || path.join(defaultSocaiHome(env), 'logs');
}

function git(args, cwd, env = process.env) {
  return spawnSync('git', args, { cwd, encoding: 'utf8', env });
}

/** tail 截断（≤TAIL_MAX 行，去尾空行）。 */
function tailLines(text, max = TAIL_MAX) {
  const lines = String(text || '').split('\n').map((l) => l.replace(/\s+$/, ''));
  while (lines.length && lines[lines.length - 1] === '') lines.pop();
  return lines.slice(-max);
}

/** 单行 JSON 写出（JSON.stringify 转义换行，stdout 恒单行可 parse）。 */
function writeJson(out, obj) {
  out.write(`${JSON.stringify(obj)}\n`);
}

// ---------- 参数解析 ----------

const FLAG_KEYS = new Set([
  'slug', 'base', 'feature', 'batch', 'test-cmd', 'gate-timeout', 'cwd',
  'repo', // verify/review-done：git 跑在 worktree，.socai/<slug>/ 仍从 --cwd 主仓解析
  'ready-set', 'max', // plan-next --ready-set [--max N]（并行候选集）
  'whitelist', 'spec-sync-exempt', // plan-revise（whitelist 逗号分隔多文件）
  'verdict-file', 'verdict-json', 'reviewer', // review-done (B4a)
  'status', 'reason', 'distill', 'json', 'accept-unreviewed', // finish (B4b)
  'run', 'all', 'last', // report (B8)
  'parallel', 'max-waves', 'from', 'goal', 'mode', 'dry-run', 'init-only', // run (run-init：脚本化编排初始化段)
  'commit', // flip（B1：并发安全翻 passes，executor 收工唯一写入口）
]);
const BOOL_FLAGS = new Set(['accept-unreviewed']); // finish: 显式接受未审收口

/**
 * `--key value` 成对解析；布尔 flag（--accept-unreviewed；report 的 --json/--all 经 extraBool 注入，
 * 不与 finish 取值的 --json 冲突）不带值；`--key=value` 等号形式（如 --distill=prepare）也认。
 * 未知 flag / 缺值 → 抛用法错。
 */
export function parseFlags(rest, extraBool = []) {
  const boolFlags = extraBool.length > 0 ? new Set([...BOOL_FLAGS, ...extraBool]) : BOOL_FLAGS;
  const opts = {};
  for (let i = 0; i < rest.length; i += 1) {
    const raw = rest[i];
    if (!raw.startsWith('--')) throw new Error(`未知或缺值参数: ${raw}`);
    let key = raw.slice(2);
    let val;
    const eq = key.indexOf('=');
    if (eq >= 0) {
      val = key.slice(eq + 1);
      key = key.slice(0, eq);
    }
    if (!FLAG_KEYS.has(key)) throw new Error(`未知或缺值参数: ${raw}`);
    if (boolFlags.has(key)) {
      opts[key] = true;
      continue;
    }
    if (val === undefined) {
      val = rest[i + 1];
      if (val === undefined) throw new Error(`参数 --${key} 缺值`);
      i += 1;
    }
    opts[key] = val;
  }
  return opts;
}

// ---------- plan-next ----------

/** 选第一条 passes:false 且 depends_on 全 passes:true 的 entry（数组序，无则 null）。 */
export function selectNextEntry(entries) {
  const byId = new Map(entries.map((e) => [e.id, e]));
  for (const e of entries) {
    if (e.passes) continue;
    const deps = Array.isArray(e.depends_on) ? e.depends_on : [];
    if (deps.every((d) => byId.get(d)?.passes === true)) return e;
  }
  return null;
}

const hasValidWave = (e) => typeof e.wave === 'number' && Number.isInteger(e.wave) && e.wave >= 1;

/**
 * 并行候选集（ready-set-selector）：passes:false 且 depends_on 全 passes:true 的 entry，
 * 白名单两两无交集（字符串相等），按数组序贪心，结果长度 ≤ max（默认 1）。
 * wave 优先：全部 entry 都有合法 wave → 取依赖满足的最小 wave 集（同波互斥由 feature-list
 * validator 的 wave 契约保证，cap max 超出留下一轮）；部分/全部无 wave → 贪心互斥回退。
 * 互斥口径：任一方 whitelist 为空或缺失视为与全部相交（无法证明不相交就不许并行）。
 */
export function selectReadySet(entries, { max = 1 } = {}) {
  const byId = new Map(entries.map((e) => [e.id, e]));
  const candidates = entries.filter((e) => {
    if (e.passes) return false;
    const deps = Array.isArray(e.depends_on) ? e.depends_on : [];
    return deps.every((d) => byId.get(d)?.passes === true);
  });
  if (candidates.length === 0) return [];
  if (entries.length > 0 && entries.every(hasValidWave)) {
    const minWave = Math.min(...candidates.map((e) => e.wave));
    return candidates.filter((e) => e.wave === minWave).slice(0, max);
  }
  const whitelistOf = (e) => (Array.isArray(e.whitelist) ? e.whitelist : []);
  const selected = [];
  for (const c of candidates) {
    if (selected.length >= max) break;
    const wl = whitelistOf(c);
    const conflict = selected.some((s) => {
      const other = whitelistOf(s);
      return wl.length === 0 || other.length === 0 || wl.some((p) => other.includes(p));
    });
    if (!conflict) selected.push(c);
  }
  return selected;
}

// ---------- flip（B1）：并发安全翻 passes/commit 的唯一写入口 ----------
// --parallel≥2 时多个 executor 进程并发收工翻同一份主仓 feature_list.json：手改（read-modify-write
// + writeFileSync）无锁非原子——① 丢更新（整文件覆盖，后写者抹掉先写者的 passes/commit → merge 找
// 不到 commit → commit_missing 假 STOP）；② 半文件读（writeFileSync 先截断后写，并发 verify/
// readList 的 JSON.parse 撞写中文件 → verify_exit:2 假 STOP）。进程内同步 mock 单线程不可能交错，
// gate 结构性看不见——机制面在此收口：进程间互斥锁串行化 RMW + 临时文件 rename 原子替换（读方要么
// 见旧完整要么新完整，永不见半文件）。

const LIST_LOCK_TIMEOUT_MS = 15_000; // 等锁上限（锁窗口是毫秒级 JSON RMW，超时 = 有写者僵死）
const LIST_LOCK_STEAL_MS = 30_000; // 锁文件 mtime 超此龄视为僵锁（持锁进程已死）→ 抢锁
const LIST_LOCK_RETRY_MS = 25; // EEXIST 退避间隔

/** 睡 ms 毫秒且不空转烧 CPU（Atomics.wait 在主线程可用；超时返回即睡完）。 */
function sleepMs(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/**
 * 进程间互斥锁：openSync 'wx' 独占建 `.socai/<slug>/feature_list.json.lock`（原子，天然 CAS）。
 * EEXIST → 僵锁（mtime 超 LIST_LOCK_STEAL_MS）抢锁，否则退避重试到 LIST_LOCK_TIMEOUT_MS 抛错。
 * 返回 release 函数（rmSync 锁文件；已被偷走时静默）。调用方必须 try/finally release。
 */
function acquireListLock(lockPath) {
  const t0 = Date.now();
  for (;;) {
    let stolen = false;
    try {
      const fd = openSync(lockPath, 'wx');
      writeSync(fd, `${JSON.stringify({ pid: process.pid, ts: new Date().toISOString() })}\n`);
      closeSync(fd);
      return () => {
        if (stolen) return;
        stolen = true;
        try {
          rmSync(lockPath);
        } catch {
          /* 锁已被他人偷走（僵锁回收）→ 不必再删 */
        }
      };
    } catch (e) {
      if (e.code !== 'EEXIST') throw e;
      try {
        if (Date.now() - statSync(lockPath).mtimeMs > LIST_LOCK_STEAL_MS) {
          rmSync(lockPath); // 僵锁回收：持锁进程死了才可能到龄
          continue;
        }
      } catch {
        continue; // 锁刚被释放 → 下一轮直接拿到
      }
      if (Date.now() - t0 > LIST_LOCK_TIMEOUT_MS) throw new Error(`list lock 等锁超时（>${LIST_LOCK_TIMEOUT_MS}ms）: ${lockPath}`);
      sleepMs(LIST_LOCK_RETRY_MS);
    }
  }
}

/** 账本原子写：同目录临时文件 + renameSync（POSIX 原子替换）——并发读者永不见半文件。 */
function writeListAtomic(flPath, data) {
  const tmp = `${flPath}.tmp.${process.pid}.${Date.now()}`;
  writeFileSync(tmp, `${JSON.stringify(data, null, 2)}\n`);
  renameSync(tmp, flPath);
}

/**
 * flipEntry（executor 收工翻 passes/commit 的机械入口，--parallel 并发安全）。executor 按 prompt
 * 的 `- ledger:` 行契约跑 `socai-batch flip --slug S --feature <id> --commit <HEAD sha> --cwd <主仓>`；
 * run 侧 rewindEntry 同锁同写路径。只动 passes/commit 两字段（I8）；同 commit 重翻幂等不重写。
 * 返回 exit code：0 成功 / 2 用法错（commit 非 sha、entry 不在、账本缺/坏）/ 1 等锁超时。
 */
export function flipEntry(opts, { out = process.stdout, err = process.stderr } = {}) {
  const cwd = path.resolve(opts.cwd || process.cwd());
  const feature = opts.feature;
  const commit = typeof opts.commit === 'string' ? opts.commit.trim() : '';
  if (!feature) {
    err.write('flip: --feature 必填\n');
    return 2;
  }
  if (!/^[0-9a-fA-F]{7,40}$/.test(commit)) {
    err.write(`flip: --commit 必须是 git sha（7-40 位 hex），得到: ${commit || '∅'}\n`);
    return 2;
  }
  const flPath = path.join(cwd, '.socai', opts.slug, 'feature_list.json');
  if (!existsSync(flPath)) {
    err.write(`flip: 账本不在: ${flPath}\n`);
    return 2;
  }
  let release;
  try {
    release = acquireListLock(`${flPath}.lock`);
  } catch (e) {
    err.write(`flip: ${e.message}\n`);
    return 1;
  }
  try {
    let list;
    try {
      list = JSON.parse(readFileSync(flPath, 'utf8'));
    } catch (e) {
      err.write(`flip: feature_list.json 不是合法 JSON: ${e.message}\n`);
      return 2;
    }
    if (!Array.isArray(list)) {
      err.write('flip: feature_list.json 顶层必须是数组\n');
      return 2;
    }
    const me = list.find((e) => e && e.id === feature);
    if (!me) {
      err.write(`flip: feature "${feature}" 不在 ${flPath}\n`);
      return 2;
    }
    if (me.passes === true && me.commit === commit) {
      writeJson(out, { ok: true, feature, commit, idempotent: true });
      return 0;
    }
    me.passes = true;
    me.commit = commit;
    writeListAtomic(flPath, list);
  } finally {
    release();
  }
  writeJson(out, { ok: true, feature, commit });
  return 0;
}

/**
 * bug-memory.md 范式强检（机械信号，B7）：`## 范式保底检索` 段存在且含实质命中行
 * （非标题、非「（…无命中）」「（…跳过）」占位）→ true。文件缺失 / 无该段 → false。
 */
export function paradigmHit(bugMemPath) {
  let text;
  try {
    text = readFileSync(bugMemPath, 'utf8');
  } catch {
    return false;
  }
  const idx = text.lastIndexOf('## 范式保底检索');
  if (idx < 0) return false;
  return text.slice(idx).split('\n').slice(1).some((line) => {
    const t = line.trim();
    if (!t || t.startsWith('##')) return false;
    return !/（[^）]*无命中[^）]*）/.test(t) && !/（[^）]*跳过[^）]*）/.test(t);
  });
}

/**
 * spawn prompt（B7）：编排者 spawn executor 时直接引用的文件内容。
 * **首行 `risk: high|low`、次行 `tags: …`**——外部模式 socai-backends.mjs 的 extractRiskField
 * 只认 `^risk:` 行，JSON entry 里的 risk 选不到 executor_high_risk（review #16①）。
 * 之后 entry 全文 + repo-notes/init.sh 路径 + 验收命令。gate-summary 不在此（B2：verify 落盘
 * `.socai/<slug>/.review/<feature>.gate-summary.md`，next:review 时给 reviewer 消费），prompt 无占位。
 * worktree 流覆写（B1 worktree 契约）：branch=per-entry worktree 分支（socai/<slug>-<id>，与
 * socai-worktree.worktreeBranch 同源）；ledgerDir=主仓 .socai/<slug> 绝对路径——repo-notes 指主仓
 * 正本（worktree 拷贝只读，追加才持久），并新增 `- ledger:` 行点名 feature_list.json：账本面在主仓
 * 是 executor「只在给定仓库工作目录里动」铁律的唯一 sanctioned 例外，prompt 不点名 executor 就只能
 * 猜（猜 = 违铁律停，或干脆翻不了）。init.sh 行保持 worktree 相对路径——开工仪式在 worktree 里跑
 * orchestration 拷入的副本。不传覆写（plan-next 经典流）→ 原形状逐字不变。
 */
export function buildSpawnPrompt(slug, entry, { cwd, paradigmReview = false, branch, ledgerDir } = {}) {
  const e = entry || {};
  const tags = Array.isArray(e.tags) ? e.tags.join(', ') : '';
  const testCmd = typeof e.test_cmd === 'string' ? e.test_cmd : '';
  const e2eCmd = typeof e.e2e_cmd === 'string' ? e.e2e_cmd : '';
  const notesPath = ledgerDir ? path.join(ledgerDir, 'repo-notes.md') : `.socai/${slug}/repo-notes.md`;
  const lines = [
    `risk: ${e.risk || 'low'}`,
    `tags: ${tags}`,
    '',
    `# feature ${e.id} — ${e.title || ''}`,
    '',
    '## 目标与验收（源自 feature_list.json，I8：executor 收工只许改 passes/commit）',
    ...(Array.isArray(e.steps) && e.steps.length
      ? ['- steps:'].concat(e.steps.map((s) => `  - ${s}`))
      : ['- steps:（无）']),
    `- test_cmd: \`${testCmd}\`（commit trailer: \`Test-Cmd: ${testCmd}\`）`,
    ...(e2eCmd ? [`- e2e_cmd: \`${e2eCmd}\`（commit trailer: \`E2E: pass ${e2eCmd}\`）`] : ['- e2e_cmd: （无；commit trailer: `E2E: n/a`）']),
    ...(Array.isArray(e.paths) && e.paths.length ? [`- paths: ${e.paths.join(', ')}`] : []),
    ...(Array.isArray(e.whitelist) && e.whitelist.length ? [`- whitelist: ${e.whitelist.join(', ')}`] : []),
    ...(e.spec_sync ? [`- spec_sync: ${JSON.stringify(e.spec_sync)}`] : []),
    ...(e.contract ? [`- contract: ${e.contract}`] : []),
    ...(e.artifact ? [`- artifact: ${e.artifact}`] : []),
    ...(e.spec_path ? [`- spec_path: ${e.spec_path}`] : []),
    ...(paradigmReview ? ['- paradigm_review: true（bug-memory.md 范式保底检索命中 → 开工必读其教训段，防控件范式类复发）'] : []),
    '',
    '## 环境（开工仪式见 .claude/agents/socai-executor.md）',
    `- 仓目录: ${cwd}`,
    `- 分支: ${branch || `socai/${slug}`}`,
    `- repo-notes: ${notesPath}（开工必读；收工追加 ≤10 行${ledgerDir ? '——主仓正本，worktree 内拷贝只读' : ''}）`,
    `- init.sh: .socai/${slug}/init.sh（开工必跑；非 0 → 停回报 BLOCKER env，不动手改源码${ledgerDir ? '；跑 worktree 内拷贝' : ''}）`,
    ...(ledgerDir ? [`- ledger: ${path.join(ledgerDir, 'feature_list.json')}（收工翻 passes/commit 只许跑 socai-batch flip --slug ${slug} --feature ${e.id} --commit <HEAD sha> --cwd ${path.dirname(path.dirname(ledgerDir))}；并发安全唯一写入口，禁止手改此文件；其余主仓文件一律不碰）`] : []),
    '',
  ];
  return lines.join('\n');
}

/**
 * fixer spawn prompt（fixer-prompt-builder）：verify next:fixer / review-done next:fixer 时编排者
 * spawn fixer 用。头两行 risk/tags 同 buildSpawnPrompt（外部模式 extractRiskField 只认 ^risk: 行），
 * entry 全文节同款；环境节分支 = `socai/<slug>-<id>`（per-entry worktree 分支，socai-worktree）。
 * ledgerDir 覆写同 buildSpawnPrompt（B1）：repo-notes 指主仓正本绝对路径 + `- ledger:` 行点名
 * feature_list.json（worktree 流 fixer 与 executor 同一 worktree、同一账本契约）。
 * 增量两节：「本轮 gate 红」——exit≠0 的 gate name/exit/tail（tail 截 ≤TAIL_MAX 行，同 writeGateSummary
 * 口径）+ reason 原样 + review 存在时 blocker/concern 的 id/severity/file:line/title/fix（nit 不进，
 * nit 不触发 fixer）；「纪律」三行 + attempt <n>/<cap>（封顶计数真源 = jsonl fixer 事件，P2-10 双通道）。
 * gates 空数组 / review 缺失 / opts 缺省都要不崩——fixer 拿到的 verifyResult 形状随失败路径变化。
 */
export function buildFixerPrompt(slug, entry, verifyResult, { attempt = 1, cap = 3, cwd, ledgerDir } = {}) {
  const e = entry || {};
  const v = verifyResult || {};
  const tags = Array.isArray(e.tags) ? e.tags.join(', ') : '';
  const testCmd = typeof e.test_cmd === 'string' ? e.test_cmd : '';
  const e2eCmd = typeof e.e2e_cmd === 'string' ? e.e2e_cmd : '';
  const redGates = (Array.isArray(v.gates) ? v.gates : []).filter((g) => g && g.exit !== 0);
  const reviewFindings = v.review && typeof v.review === 'object'
    ? [].concat(Array.isArray(v.review.blocker) ? v.review.blocker : [], Array.isArray(v.review.concern) ? v.review.concern : [])
    : [];
  const lines = [
    `risk: ${e.risk || 'low'}`,
    `tags: ${tags}`,
    '',
    `# fixer ${e.id} — ${e.title || ''}`,
    '',
    '## 目标与验收（源自 feature_list.json，I8：executor 收工只许改 passes/commit）',
    ...(Array.isArray(e.steps) && e.steps.length
      ? ['- steps:'].concat(e.steps.map((s) => `  - ${s}`))
      : ['- steps:（无）']),
    `- test_cmd: \`${testCmd}\`（commit trailer: \`Test-Cmd: ${testCmd}\`）`,
    ...(e2eCmd ? [`- e2e_cmd: \`${e2eCmd}\`（commit trailer: \`E2E: pass ${e2eCmd}\`）`] : ['- e2e_cmd: （无；commit trailer: `E2E: n/a`）']),
    ...(Array.isArray(e.whitelist) && e.whitelist.length ? [`- whitelist: ${e.whitelist.join(', ')}`] : []),
    ...(e.spec_sync ? [`- spec_sync: ${JSON.stringify(e.spec_sync)}`] : []),
    ...(e.contract ? [`- contract: ${e.contract}`] : []),
    ...(e.artifact ? [`- artifact: ${e.artifact}`] : []),
    ...(e.spec_path ? [`- spec_path: ${e.spec_path}`] : []),
    '',
    '## 环境（开工仪式见 .claude/agents/socai-executor.md）',
    `- 仓目录: ${cwd || '（未给；用当前仓）'}`,
    `- 分支: socai/${slug}-${e.id}`,
    `- repo-notes: ${ledgerDir ? path.join(ledgerDir, 'repo-notes.md') : `.socai/${slug}/repo-notes.md`}（开工必读；收工追加 ≤10 行${ledgerDir ? '——主仓正本，worktree 内拷贝只读' : ''}）`,
    `- init.sh: .socai/${slug}/init.sh（开工必跑；非 0 → 停回报 BLOCKER env，不动手改源码${ledgerDir ? '；跑 worktree 内拷贝' : ''}）`,
    ...(ledgerDir ? [`- ledger: ${path.join(ledgerDir, 'feature_list.json')}（收工翻 passes/commit 只许跑 socai-batch flip --slug ${slug} --feature ${e.id} --commit <HEAD sha> --cwd ${path.dirname(path.dirname(ledgerDir))}；并发安全唯一写入口，禁止手改此文件；其余主仓文件一律不碰）`] : []),
    '## 本轮 gate 红',
    ...(v.reason !== undefined && v.reason !== null ? [`- reason: ${v.reason}`] : []),
    ...(redGates.length
      ? redGates.flatMap((g) => [
          `- ${g.name} exit=${g.exit}`,
          ...String(Array.isArray(g.tail) ? g.tail.join('\n') : (g.tail ?? '')).split('\n').filter((l) => l.trim()).slice(0, TAIL_MAX).map((l) => `  | ${l}`),
        ])
      : ['-（本轮无 exit≠0 的 gate 记录；按下述 reason / review 定位）']),
    ...(reviewFindings.length ? ['- review blocker/concern：'].concat(reviewFindings.map((f) => `- ${f.id} [${f.severity}] ${f.file}:${f.line} ${f.title}${f.fix ? ` → 修法: ${f.fix}` : ''}`)) : []),
    '',
    '## 纪律',
    '- 只修红 gate / reason / review 指向的问题，不扩范围；不顺手重构；只动白名单内文件。',
    '- 不改 whitelist（whitelist 红 = 计划预估错 → 停回报，等人的 plan-revise）。',
    '- 收口压成一个最终 commit，commit message 末尾保留 Test-Cmd 与 E2E trailer。',
    `attempt ${attempt}/${cap}`,
    '',
  ];
  return lines.join('\n');
}

/**
 * run 侧路由解析（B2）：复用 socai-call loadRouting（四层：内置 profile < 全局 config < 项目 config < env），
 * runJson 的角色字段（run.json executor/reviewer）映射成 SOCAI_<ROLE>_BACKEND/MODEL 合进 env 副本——
 * run.json 是 run 级显式选择，盖过环境里散落的同键。spawnFeature / reviewFeature / run_start 三处
 * 消费同一解析，保证「配置真路由」一致（终局 review B2：直调 resolveRouting 不喂 config 层 →
 * 配置了 roles 也被静默无视）。
 * @returns {{backend, model, fallback}} 该角色路由三元组
 */
export function loadRunRouting(role, { env = process.env, cwd, risk = null, runJson } = {}) {
  const rj = runJson && typeof runJson === 'object' && !Array.isArray(runJson) ? runJson : {};
  const roleCfg = rj[role];
  let e = env;
  if (roleCfg && typeof roleCfg === 'object') {
    e = { ...env };
    const up = role.toUpperCase();
    if (roleCfg.backend) e[`SOCAI_${up}_BACKEND`] = roleCfg.backend;
    if (roleCfg.model) e[`SOCAI_${up}_MODEL`] = roleCfg.model;
  }
  return loadRouting(role, { env: e, cwd, risk });
}

/**
 * spawnFeature（spawn-adapter，run-loop I8 前置）：编排者 spawn executor 的机械一段——
 * loadRunRouting 取 executor 路由 → runAgent(executor) → spawn / infra 事件。**只 spawn 不判读**：
 * 不解析 executor 摘要、不判成败（那是 verify 的事，循环里不放判断）。
 * - 路由：`loadRunRouting('executor', { env, cwd, risk: entry.risk, runJson })` 返回
 *   `{ backend, model, fallback }`（四层配置解析，cwd 传主仓供项目层配置查找）。
 * - runner：`hooks.runAgent || socai-backends runAgent`（hooks 供测试/编排注入，真调路径= runAgent）；
 *   调用形状 `runner(backend, prompt, { model, cwd: worktree, timeoutMs: 3_600_000, fallback: null })`
 *   （键必须是 timeoutMs——runAgent 只读 opts.timeoutMs，`timeout` 是死键；1h 防 600s 缺省杀长 executor）。
 * - 成功 → run-log spawn 事件（schema:2，origin:"batch"，role:"executor"，feature/backend/model/usage/duration_ms
 *   + started_ts=起跑 ISO——事件 ts 是完成时刻（run-log 截秒），窗口计算须用 started_ts）；
 *   形状对齐 report 的 spawnRole（role:executor 归执行段窗口）。
 * - throw → 一律判 infra（ETIMEDOUT / 空 stderr / HARNESS_AUTH / 任何 spawn 失败）→ infra 事件
 *   （where:"spawn"，error=message）后 rethrow，`err.code = 'INFRA'`（原 code 保留在 message 之外不丢）。
 */
export async function spawnFeature({ slug, entry, promptPath, worktree, cwd, runJson, env = {}, hooks = {} } = {}) {
  const e = entry || {};
  const { backend, model } = loadRunRouting('executor', { env, cwd, risk: e.risk, runJson });
  const runner = hooks.runAgent || runAgent;
  const prompt = readFileSync(promptPath, 'utf8');
  const started = Date.now();
  let r;
  try {
    r = await runner(backend, prompt, { model, cwd: worktree, timeoutMs: 3_600_000, fallback: null });
  } catch (err) {
    const fail = err instanceof Error ? err : new Error(String(err));
    fail.code = 'INFRA';
    logEvent('infra', { schema: 2, origin: 'batch', feature: e.id, where: 'spawn', error: fail.message },
      { slug, cwd: worktree, env, err: process.stderr });
    throw fail;
  }
  logEvent('spawn', {
    schema: 2, origin: 'batch', role: 'executor', feature: e.id, backend, model,
    usage: r && r.usage, duration_ms: Date.now() - started,
    started_ts: new Date(started).toISOString(),
  }, { slug, cwd: worktree, env, err: process.stderr });
  return r && r.content;
}

/**
 * infra 路径的 verdict 占位落盘（fixer 轮 B1 stale-verdict）：本轮没产出真 verdict 也必须**重写**
 * .socai/<slug>/.review/<feature>.json——review-done 无条件读该文件，上轮遗留的 APPROVE/CONCERNS
 * 不替换就会被本轮消费（旧 CONCERNS 白烧 fixer cap；旧 APPROVE 让新 diff 未审即 merge）。
 * 写 {ok:false, reason:'review_unavailable'} 使 parseReviewVerdict 失败 → review-done 走既有
 * I12 review_unavailable/review_retry 通道（不计 infra_fails 不 STOP）。
 */
function writeUnavailableVerdict(ledger, slug, feature) {
  const dir = path.join(ledger, '.socai', slug, '.review');
  mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(dir, `${feature}.json`), JSON.stringify({ ok: false, reason: 'review_unavailable' }));
}

/**
 * reviewFeature（review-adapter）：executor 收工后对本 feature 的 diff 做跨模型 diff-review。
 * 构建逻辑复用 socai-call 的 diff-review（模板 / capDiff 截断 / adaptiveReviewTimeoutSec 自适应预算），
 * runner 约定同 spawnFeature（hooks.runAgent 优先，注入测不真调 backend）。
 *  - diff = git -C repo diff <deltaBase || base>..head；deltaBase 给则 prompt 追加「只审增量」约束；
 *  - 超时 = adaptiveReviewTimeoutSec(截断后 diff 行数) 秒 → timeoutMs 毫秒（runAgent 只读 timeoutMs）；
 *  - verdict（parseReviewVerdict 归一对象）落盘 <ledgerCwd>/.socai/<slug>/.review/<feature>.json——本函数只落盘
 *    不消费（消费决策在 review-done）；模型没按契约给围栏 → 文件写 {ok:false, reason}；
 *  - ledgerCwd：账本锚（缺省 = repo）。git 面可跑 worktree（repo=worktree），verdict 账本面仍走主仓
 *    cwd——与 review-done --cwd 口径一致（verify/review-done --repo 同款），否则机械闭环静默断；
 *  - 模型挂（runner throw）/ git diff 失败 → {ok:false, infra:true} 不 throw，且 verdict 文件重写
 *    unavailable 占位（B1 stale：上轮 APPROVE/CONCERNS 不许留给本轮 review-done 消费）；
 *  - executor 与 reviewer 同模型族 → stderr 一行 THEATER_RISK=1（非阻塞告警，结果照常返回）。
 * @returns {{ok:true, verdict, theaterRisk}|{ok:false, reason, theaterRisk}|{ok:false, infra:true, reason?}}
 */
export async function reviewFeature({ slug, entry, base, head, deltaBase, repo, ledgerCwd, runJson, env = {}, hooks = {}, err = process.stderr } = {}) {
  const ledger = ledgerCwd || repo;
  const e = entry || {};
  const routingCwd = ledgerCwd || repo; // 主仓：loadRouting 用它找项目层配置（git 面仍跑 repo）
  const executorBackend = loadRunRouting('executor', { env, cwd: routingCwd, risk: e.risk, runJson }).backend;
  const { backend, model } = loadRunRouting('reviewer', { env, cwd: routingCwd, risk: null, runJson });
  const runner = hooks.runAgent || runAgent;
  const effBase = deltaBase || base;
  const range = `${effBase}..${head}`;
  const g = spawnSync('git', ['-C', repo, 'diff', range], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  if (g.status !== 0) {
    const tail = (g.stderr || '').trim().split('\n').slice(-3).join(' ');
    writeUnavailableVerdict(ledger, slug, e.id); // B1：diff 失败也重写——防坏 ref 时上轮 verdict 被消费
    return { ok: false, infra: true, reason: `git diff ${range} 失败 (exit ${g.status}): ${tail}` };
  }
  const diffText = capDiff(g.stdout);
  const timeoutMs = adaptiveReviewTimeoutSec(diffText.split('\n').length) * 1000;
  const sections = [buildDiffReviewPrompt(diffText, effBase, head, { jsonFormat: true })];
  if (deltaBase) {
    sections.push(
      '',
      '## 增量审查约束',
      `只审增量：本审是接续审（${base}..${deltaBase} 段已审过），只审 ${range} 的改动；`,
      '不要重审全量，不要对增量外的代码出 finding。',
    );
  }
  const prompt = sections.join('\n');
  const theaterRisk = Boolean(
    executorBackend && backend && backendFamily(executorBackend) === backendFamily(backend),
  );
  if (theaterRisk) {
    err.write(`THEATER_RISK=1 executor=${executorBackend} reviewer=${backend} 同模型族（跨模型 review 铁律被破，非阻塞告警）\n`);
  }
  const started = Date.now();
  let r;
  try {
    r = await runner(backend, prompt, { model, cwd: repo, timeoutMs, fallback: null });
  } catch (e2) {
    const fail = e2 instanceof Error ? e2 : new Error(String(e2));
    logEvent('infra', { schema: 2, origin: 'batch', feature: e.id, where: 'review', error: fail.message },
      { slug, cwd: repo, env, err });
    writeUnavailableVerdict(ledger, slug, e.id); // B1：模型挂也重写——同 run round2 挂不许吃 round1 旧 verdict
    return { ok: false, infra: true };
  }
  logEvent('spawn', {
    schema: 2, origin: 'batch', role: 'reviewer', feature: e.id, backend, model,
    usage: r && r.usage, duration_ms: Date.now() - started,
    started_ts: new Date(started).toISOString(),
  }, { slug, cwd: repo, env, err });
  const verdict = parseReviewVerdict(r && r.content);
  const dir = path.join(ledger, '.socai', slug, '.review');
  mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(dir, `${e.id}.json`), JSON.stringify(verdict));
  return verdict.ok
    ? { ok: true, verdict, theaterRisk }
    : { ok: false, reason: verdict.reason, theaterRisk };
}

function runPlanNext(opts, { env, out, err }) {
  if (!opts.slug) {
    err.write(`${USAGE}\nplan-next: 缺 --slug\n`);
    return 2;
  }
  if (opts.max !== undefined && !opts['ready-set']) {
    err.write(`${USAGE}\nplan-next: --max 须与 --ready-set 同用\n`);
    return 2;
  }
  const cwd = path.resolve(opts.cwd || process.cwd());
  const dir = path.join(cwd, '.socai', opts.slug);
  const flPath = path.join(dir, 'feature_list.json');

  if (existsSync(flPath)) {
    let data;
    try {
      data = JSON.parse(readFileSync(flPath, 'utf8'));
    } catch (e) {
      err.write(`plan-next: feature_list.json 不是合法 JSON: ${e.message}\n`);
      return 2;
    }
    const v = validateFeatureList(data, { initial: false });
    for (const msg of v.errors) err.write(`error: ${msg}\n`);
    for (const msg of v.warnings) err.write(`warning: ${msg}\n`);
    if (!v.ok) {
      err.write(`plan-next: feature_list.json 校验失败（errors=${v.errors.length}）\n`);
      return 2;
    }
    // C3 doctor↔plan-next 一致性：JSON 命中后先过 doctor 同款两查，防「plan-next 放行、doctor 一身 issue」口径分裂。
    // 查一：五件套存在性（feature_list.json 是本命令入口，查其余三件）。
    const FIVE = ['init.sh', 'repo-notes.md', '00-master.md'];
    const missing = FIVE.filter((f) => !existsSync(path.join(dir, f)));
    if (missing.length) {
      err.write(`plan-next: 五件套缺 ${missing.join(', ')}（先跑 socai-batch doctor --slug ${opts.slug} 看全量 issues）\n`);
      return 2;
    }
    // 查二：tamper（I8 同款：orig 存在才查——orig 缺失保持旧行为，不在此拦）。
    const origPath = path.join(dir, 'feature_list.orig.json');
    if (existsSync(origPath)) {
      let orig;
      try {
        orig = JSON.parse(readFileSync(origPath, 'utf8'));
      } catch (e) {
        err.write(`plan-next: feature_list.orig.json 不是合法 JSON: ${e.message}\n`);
        return 2;
      }
      const tampered = tamperDiff(data, orig);
      if (tampered.length) {
        err.write(`plan-next: FEATURE_LIST_TAMPERED（${tampered.slice(0, 3).join('; ')}；先跑 socai-batch doctor --slug ${opts.slug} 看 issues）\n`);
        return 2;
      }
    }
    const remaining = data.filter((e) => e.passes === false).length;
    // --ready-set：并行候选集（依赖满足 + 白名单互斥）。仍只读 feature_list、不 spawn；
    // 唯一写行为同单条模式（每个 id 一个 feature-<id>.prompt.md）。next 为数组——与单条模式形状不同。
    if (opts['ready-set']) {
      const max = Number(opts.max === undefined ? 1 : opts.max);
      if (!Number.isInteger(max) || max < 1) {
        err.write(`${USAGE}\nplan-next: --max 须为正整数\n`);
        return 2;
      }
      const set = selectReadySet(data, { max });
      const paradigmReview = paradigmHit(path.join(dir, 'bug-memory.md'));
      const paths = [];
      for (const entry of set) {
        const promptPath = path.join(dir, `feature-${entry.id}.prompt.md`);
        try {
          mkdirSync(dir, { recursive: true });
          writeFileSync(promptPath, buildSpawnPrompt(opts.slug, entry, { cwd, paradigmReview }));
        } catch (e) {
          err.write(`plan-next: spawn prompt 写入失败 ${promptPath}: ${e.message}\n`);
          return 1;
        }
        paths.push(promptPath);
      }
      writeJson(out, { next: set.map((e) => e.id), source: 'json', remaining, spawn_prompt_paths: paths });
      return 0;
    }
    const next = selectNextEntry(data);
    if (!next) {
      writeJson(out, { next: 'none', source: 'json', remaining });
      return 0;
    }
    // B7 唯一写行为：spawn prompt 落盘
    const paradigmReview = paradigmHit(path.join(dir, 'bug-memory.md'));
    const promptPath = path.join(dir, `feature-${next.id}.prompt.md`);
    try {
      mkdirSync(dir, { recursive: true });
      writeFileSync(promptPath, buildSpawnPrompt(opts.slug, next, { cwd, paradigmReview }));
    } catch (e) {
      err.write(`plan-next: spawn prompt 写入失败 ${promptPath}: ${e.message}\n`);
      return 1;
    }
    writeJson(out, {
      next: next.id,
      source: 'json',
      feature: next,
      remaining,
      spawn_prompt_path: promptPath,
      ...(paradigmReview ? { paradigm_review: true } : {}),
    });
    return 0;
  }

  err.write(`plan-next: 无 ${flPath}（先由 initializer 产五件套；计划可直接按 B1 schema 写 JSON）\n`);
  return 2;
}

// ---------- verify：路径解析 ----------

/**
 * socai-run gate 脚本解析（03 spec 修订③）：`$SOCAI_HOME/gates/` 优先；仓内 vendored 副本用前
 * 必须含 LT_DIFF_BASE（旧 gate 只看工作区，clean tree 假绿），否则 gate_skipped。
 * @returns {{path:string} | {skipped:string}} skipped 时带原因（'missing' | 'stale-no-LT_DIFF_BASE'）
 */
export function resolveGate(scriptName, cwd, env) {
  const home = path.join(defaultSocaiHome(env), 'gates', scriptName);
  if (existsSync(home)) return { path: home };
  const vendored = path.join(cwd, '.claude', 'skills', 'socai-run', 'references', 'gates', scriptName);
  if (existsSync(vendored)) {
    if (readFileSync(vendored, 'utf8').includes('LT_DIFF_BASE')) return { path: vendored };
    return { skipped: `仓内副本 ${scriptName} 未实现 LT_DIFF_BASE（对已 commit diff 假绿）` };
  }
  return { skipped: `gate 脚本不存在（$SOCAI_HOME/gates 与仓内副本都缺）` };
}

/**
 * socai runtime 脚本解析（run-log.sh / is-high-risk.sh / check-source-contract.sh）：
 * 目标仓 vendored → 本仓（socai-batch.mjs 所在 repo，经 symlink 安装也成立）→ $SOCAI_HOME/runtime。
 */
export function resolveRuntime(scriptName, cwd, env) {
  const candidates = [
    path.join(cwd, '.claude', 'skills', 'socai', '_runtime', scriptName),
    path.join(SCRIPT_DIR, '.claude', 'skills', 'socai', '_runtime', scriptName),
    path.join(defaultSocaiHome(env), 'runtime', scriptName),
  ];
  return candidates.find((p) => existsSync(p)) || null;
}

// ---------- verify：tamper（I8） ----------

/** 对比 current 与 orig（按 id 对齐），除 passes|commit 外任何字段 diff → 问题清单。 */
export function tamperDiff(current, orig) {
  const issues = [];
  if (!Array.isArray(current) || !Array.isArray(orig)) return ['feature_list 顶层必须是数组'];
  const cur = new Map(current.map((e) => [e && e.id, e]));
  const base = new Map(orig.map((e) => [e && e.id, e]));
  for (const [id] of base) if (!cur.has(id)) issues.push(`entry 缺失: ${id}`);
  for (const [id] of cur) if (!base.has(id)) issues.push(`entry 新增: ${id}`);
  for (const [id, e] of cur) {
    const o = base.get(id);
    if (!o) continue;
    const keys = new Set([...Object.keys(e), ...Object.keys(o)]);
    for (const k of keys) {
      if (k === 'passes' || k === 'commit') continue; // I8：executor 只许翻 passes / 填 commit
      if (JSON.stringify(e[k]) !== JSON.stringify(o[k])) {
        issues.push(`${id}.${k}: 被改动（仅 passes|commit 许改）`);
      }
    }
  }
  return issues;
}

// ---------- verify：合成临时 spec（I2：喂参不是替代） ----------

export function synthesizeSpec(feature, entry, testCmd) {
  const e = entry || {};
  const head = [
    `# ${feature} — ${e.title || '（无 entry）'}`,
    '',
    `risk: ${e.risk || 'low'}`,
    `tags: ${(Array.isArray(e.tags) ? e.tags : []).join(', ')}`,
  ];
  if (e.artifact) head.push(`acceptance.artifact: ${e.artifact}`);
  if (e.contract === 'none') head.push('contract: none');
  else if (e.contract) head.push('contract:', e.contract);

  let specSync = '（未声明）';
  if (e.spec_sync && Array.isArray(e.spec_sync.specs)) {
    specSync = e.spec_sync.specs.map((s) => `- \`${s}\``).join('\n');
  } else if (e.spec_sync && e.spec_sync.exempt) {
    specSync = `N/A\nspec-sync: exempt=${e.spec_sync.exempt}`;
  }
  let whitelist = '（未声明）';
  if (Array.isArray(e.whitelist) && e.whitelist.length > 0) {
    whitelist = e.whitelist.map((w) => `- \`${w}\``).join('\n');
  }
  return [
    ...head,
    '',
    '## Spec（行为契约）',
    ...(Array.isArray(e.steps) && e.steps.length ? e.steps.map((s) => `- ${s}`) : ['- （无 entry）']),
    '',
    '## Test（先行）',
    `- \`${testCmd}\``,
    '',
    '## Spec 同步',
    specSync,
    '',
    '## 涉及文件白名单',
    whitelist,
    '',
  ].join('\n');
}

// ---------- verify：事件 ----------

function readRunId(env, slug) {
  try {
    return readFileSync(path.join(logRoot(env), 'current', slug), 'utf8').trim() || null;
  } catch {
    return null;
  }
}

/**
 * attempts 真源 = decisions.log（B3 迁移，原 runs/*.jsonl 经 run-log.sh——删循环后指针失效恒 0）：
 * 当前 slug 已有 fixer 决策行数（账本读不到 → 0）。
 * 传 feature 时只数该 feature 的（cap 语义 = skill「每批 N」per-batch 封顶，2026-12-02 修正：
 * run 级总量对多批计划不可行——一个复杂批就能烧光全局预算，后续批一律 STOP 假阳性）。
 * 双通道（复盘 P2-10，b6-3 假耗尽形态）：gate 类行（situation gate-red-*，verify 红触发）与
 * review 类行（situation review-blocker）独立计数——混计让「gate 折腾 4 轮 + review 2 轮」提前假耗尽。
 */
export function countFixerEvents(env, slug, feature = null, klass = null, cwd = process.cwd()) {
  void env; // 决策账本在 <cwd>/.socai/<slug>/decisions.log，不再经 $SOCAI_LOG_ROOT / current 指针
  let rows;
  try {
    rows = withLedgerCwd(cwd, () => readLog(slug)).rows;
  } catch {
    return 0;
  }
  return rows.filter(({ rec }) => {
    if (rec.event !== 'fixer') return false;
    if (feature && rec.feature !== feature) return false;
    if (klass === 'gate') return String(rec.situation || '').startsWith('gate-red-');
    if (klass === 'review') return String(rec.situation || '').startsWith('review-blocker');
    return true;
  }).length;
}

/**
 * plan-revise 封顶计数（读法照 countFixerEvents）：当前 run 同 feature 的 plan_revise 事件数。
 * 读不到指针 / jsonl → 0（开环环境不拦，封顶只在有 run 账本时生效）。
 */
export function countPlanReviseEvents(env, slug, feature) {
  const runId = readRunId(env, slug);
  if (!runId) return 0;
  try {
    const lines = readFileSync(path.join(logRoot(env), 'runs', `${runId}.jsonl`), 'utf8').split('\n');
    return lines.filter((l) => {
      if (!l.trim()) return false;
      try {
        const e = JSON.parse(l);
        return e.type === 'plan_revise' && e.feature === feature;
      } catch { return false; }
    }).length;
  } catch {
    return 0;
  }
}

function logEvent(type, payload, { slug, batch, cwd, env, err }) {
  const runLog = resolveRuntime('run-log.sh', cwd, env);
  if (!runLog) {
    err.write(`⚠️ run-log.sh 不可用（$SOCAI_HOME/runtime 与仓内副本都缺），${type} 事件未记\n`);
    return;
  }
  const args = ['event', '--slug', slug, '--type', type];
  if (batch !== undefined) args.push('--batch', batch);
  args.push('--json', JSON.stringify(payload));
  const r = spawnSync('bash', [runLog, ...args], { cwd, encoding: 'utf8', env });
  if (r.status !== 0) {
    err.write(`⚠️ run-log ${type} 事件失败: ${(r.stderr || '').trim() || `exit ${r.status}`}\n`);
  }
}

// ---------- decisions.log 决策账本（B3 迁移：verify/review-done 的 gate/fixer 决策落账） ----------

/** 临时切 cwd 执行 fn（decisions-log.mjs 账本路径是 cwd 相对；verify/review-done 的 --cwd 主仓语义靠它对齐），finally 还原。 */
function withLedgerCwd(cwd, fn) {
  const prev = process.cwd();
  process.chdir(cwd);
  try {
    return fn();
  } finally {
    process.chdir(prev);
  }
}

/** 追加一条决策行（锁 + 原子替换复用 decisions-log.mjs）；cwd 不可进 / 写失败都降级 stderr 警告不拦。 */
function appendDecision({ cwd, slug, feature, event, situation, chose, because, err }) {
  let e;
  try {
    e = withLedgerCwd(cwd, () => appendRecord(slug, { situation, chose, because, alternates: [], feature, event }));
  } catch (ce) {
    e = ce.message;
  }
  if (e) err.write(`⚠️ decisions.log append 失败: ${e}\n`);
}

/**
 * classify 机械分类（decisions.mjs CLI，SSOT = 决策表；不让 socai-batch 自读正则）。
 * 返回 situation id；runtime 缺 / 非 0 → null（调用方自决兜底 id 或跳过落账）。
 */
function classifySituation(cwd, env, { kind, textFile, hasBlocker }, err) {
  const cli = resolveRuntime('decisions.mjs', cwd, env);
  if (!cli) {
    err.write(`⚠️ decisions.mjs 不可用（$SOCAI_HOME/runtime 与仓内副本都缺），classify ${kind} 降级\n`);
    return null;
  }
  const args = ['classify', '--kind', kind];
  if (textFile !== undefined) args.push('--text-file', textFile);
  if (hasBlocker) args.push('--has-blocker');
  const r = spawnSync(process.execPath, [cli, ...args], { cwd, encoding: 'utf8', timeout: 30_000, env });
  if (r.status !== 0) {
    err.write(`⚠️ classify ${kind} 失败: ${(r.stderr || '').trim() || `exit ${r.status}`}\n`);
    return null;
  }
  return (r.stdout || '').trim() || null;
}

// ---------- review-done / finish：jsonl 与 carry 读取 ----------

/** 当前 run 的全部事件（坏行跳过；无指针/读不到 → null）。 */
/**
 * 事件形状审计（2026-12-04）：抓「绕过机械写方的手拼事件」。只取零误报两条规则——
 * ① review 事件带 blockers/concerns/nits 复数键（两种 schema 的机械写方都用单数；
 *   conversation-kernel 复刻版实证手拼形态，导致 report blockers_caught=0 系统性低估）；
 * ② gate/review/fixer 事件 origin 存在且 ∉ {batch, call}（recall/plan_snapshot/spike/run_*
 *   等其它类型与缺 origin 的 schema:1 legacy 均不查，零误报）。
 * 返回 {count, items}；消费方：finish 收口警告 + report 暴露。
 */
export function detectEventDrift(events) {
  const items = [];
  for (const e of Array.isArray(events) ? events : []) {
    if (!e || typeof e !== 'object') continue;
    const at = e.ts || '?';
    if (e.type === 'review') {
      if ('blockers' in e || 'concerns' in e || 'nits' in e) {
        items.push(`review@${at} 复数键 blockers/concerns/nits（机械写方用单数 blocker/concern/nit）`);
      } else if (e.origin !== undefined && e.origin !== 'batch' && e.origin !== 'call') {
        items.push(`review@${at} origin=${e.origin}（非 batch/call 机械写方）`);
      }
    } else if ((e.type === 'gate' || e.type === 'fixer')
      && e.origin !== undefined && e.origin !== 'batch' && e.origin !== 'call') {
      items.push(`${e.type}@${at} origin=${e.origin}（非 batch/call 机械写方）`);
    }
  }
  return { count: items.length, items };
}

function readEvents(env, slug) {
  const runId = readRunId(env, slug);
  if (!runId) return null;
  try {
    return readFileSync(path.join(logRoot(env), 'runs', `${runId}.jsonl`), 'utf8')
      .split('\n')
      .filter((l) => l.trim())
      .map((l) => {
        try { return JSON.parse(l); } catch { return null; }
      })
      .filter(Boolean);
  } catch {
    return null;
  }
}

const CARRY_HEADER = '# carry — review 遗留（socai-batch review-done 维护；`[x]` 由 sweep feature 收工划）';

function readCarryLines(carryPath) {
  try {
    return readFileSync(carryPath, 'utf8').split('\n');
  } catch {
    return null;
  }
}

/** carry 条目数（`- [.]` 任意状态 + `⚠️` 行）。 */
export function countCarryEntries(carryPath) {
  const lines = readCarryLines(carryPath);
  if (!lines) return 0;
  return lines.filter((l) => /^\s*(- \[.\]|⚠️)/.test(l)).length;
}

/**
 * carry 行（04a 格式）：`- [ ]|[~] [<feature>] <id> <severity> <file:line> <title>`。
 * state ' ' = fix-now（`- [ ]`），'~' = defer（`- [~]`）。
 */
export function carryLine(state, feature, f) {
  const loc = f.file + (Number.isFinite(f.line) ? `:${f.line}` : '');
  return `- [${state}] [${feature}] ${f.id} ${f.severity || 'n/a'} ${loc} ${f.title}`.replace(/\s+$/, '');
}

/** carry 追加（新文件先落表头）。去重：同 feature+id 已在（任意状态）/ ⚠️ 行全等 → 跳过。 */
function appendCarry(carryPath, adds) {
  const existing = (readCarryLines(carryPath) || [CARRY_HEADER, '']).filter((l) => l.trim() !== '');
  const body = [...existing];
  let skipped = 0;
  for (const add of adds) {
    const m = /^- \[.\] \[(.+?)\] (\S+) /.exec(add);
    const dup = m
      ? body.some((l) => l.includes(`[${m[1]}] ${m[2]} `))
      : body.some((l) => l.trim() === add.trim());
    if (dup) {
      skipped += 1;
      continue;
    }
    body.push(add);
  }
  mkdirSync(path.dirname(carryPath), { recursive: true });
  writeFileSync(carryPath, `${body.join('\n')}\n`);
  return {
    count: body.filter((l) => /^\s*(- \[.\]|⚠️)/.test(l)).length,
    added: adds.length - skipped,
    skipped,
  };
}

/** carry 状态（finish I4 前置③用）：open=`- [ ]`（fix-now 未清）、unreviewed=`⚠️ review_unavailable`。 */
function carryStats(carryPath) {
  const lines = readCarryLines(carryPath);
  if (!lines) return { exists: false, open: [], deferred: 0, unreviewed: [] };
  return {
    exists: true,
    open: lines.filter((l) => /^\s*- \[ \]/.test(l)),
    deferred: lines.filter((l) => /^\s*- \[~\]/.test(l)).length,
    unreviewed: lines.filter((l) => /^\s*⚠️\s*review_unavailable\b/.test(l)),
  };
}

/** progress.md 镜像一行（review-done 决策落 spine；文件缺则建）。 */
function mirrorProgress(slugDir, line, err) {
  try {
    mkdirSync(slugDir, { recursive: true });
    appendFileSync(path.join(slugDir, 'progress.md'), `${line}\n`);
  } catch (e) {
    err.write(`⚠️ progress.md 镜像失败: ${e.message}\n`);
  }
}

/**
 * reviewer 未给 topics 时从 blocker/concern 标题机械派生弱点主题词（去停用词，保序去重）。
 * 事件层由调用方截 ≤5。
 */
const TOPIC_STOPWORDS = new Set([
  'the', 'a', 'an', 'and', 'or', 'of', 'to', 'in', 'on', 'for', 'with', 'is', 'are', 'be', 'not',
  'no', 'yes', 'when', 'then', 'but', 'if', 'it', 'its', 'this', 'that', 'at', 'as', 'by', 'from',
  'use', 'using', 'can', 'may', 'should', 'must', 'do', 'does', 'did', 'will', 'was', 'were',
  '在', '的', '了', '是', '不', '有', '和', '与', '或', '对', '为', '被', '把', '等', '中', '上', '下',
]);

export function deriveTopics(verdict) {
  const words = [];
  const seen = new Set();
  for (const f of [...(verdict.blocker || []), ...(verdict.concern || [])]) {
    const t = String(f.title || '').toLowerCase();
    for (const w of t.split(/[^a-z0-9一-鿿]+/)) {
      if (w.length < 2 || /^\d+$/.test(w) || TOPIC_STOPWORDS.has(w) || seen.has(w)) continue;
      seen.add(w);
      words.push(w);
      if (words.length >= 5) return words;
    }
  }
  return words;
}

// ---------- review-done 主流程（B4a，I5 blocker-only + I12） ----------

/**
 * review-done：verdict 机械消费 → 决策 + review/fixer 事件 + carry + progress 镜像。
 * 返回退出码（0=跑完，2=用法错）。
 */
export function runReviewDone(opts, { env, out, err }) {
  for (const k of ['slug', 'feature']) {
    if (!opts[k]) {
      err.write(`${USAGE}\nreview-done: 缺 --${k}\n`);
      return 2;
    }
  }
  const cwd = path.resolve(opts.cwd || process.cwd());
  // --repo：git rev-parse 在 worktree 跑（reviewedHead 锚进事件，verify delta 复审据此算增量）；
  // 账本面（feature_list / verdict / carry / progress / run-log）仍走主仓 cwd。
  const repo = opts.repo ? path.resolve(opts.repo) : cwd;
  const slugDir = path.join(cwd, '.socai', opts.slug);
  const flPath = path.join(slugDir, 'feature_list.json');

  // feature 在列表里才消费（JSON 在而 feature 不在 → 用法错；无 JSON = Markdown 降级，放行）
  if (existsSync(flPath)) {
    let data;
    try {
      data = JSON.parse(readFileSync(flPath, 'utf8'));
    } catch (e) {
      err.write(`review-done: feature_list.json 不是合法 JSON: ${e.message}\n`);
      return 2;
    }
    const v = validateFeatureList(data, { initial: false });
    if (!v.ok) {
      for (const msg of v.errors) err.write(`error: ${msg}\n`);
      err.write(`review-done: feature_list.json 校验失败（errors=${v.errors.length}）\n`);
      return 2;
    }
    if (!data.some((e) => e && e.id === opts.feature)) {
      err.write(`review-done: feature "${opts.feature}" 不在 ${flPath}\n`);
      return 2;
    }
  }

  // verdict 来源：--verdict-file / 默认 .review/<feature>.json > --verdict-json（文件缺失或解析失败时回落）> 解析失败
  const verdictPath = opts['verdict-file'] || path.join(slugDir, '.review', `${opts.feature}.json`);
  let text = null;
  let fromFile = false;
  if (existsSync(verdictPath)) {
    try {
      text = readFileSync(verdictPath, 'utf8');
      fromFile = true;
    } catch (e) {
      err.write(`⚠️ review-done: verdict 文件读取失败 ${verdictPath}: ${e.message}\n`);
    }
  } else if (opts['verdict-file']) {
    err.write(`⚠️ review-done: --verdict-file 不存在: ${verdictPath}\n`);
  }
  let parsed = parseReviewVerdict(text ?? '');
  if (!parsed.ok && (fromFile || text === null) && opts['verdict-json'] !== undefined) {
    err.write('⚠️ review-done: verdict 文件缺失或解析失败，回落 --verdict-json（attended 兜底）\n');
    parsed = parseReviewVerdict(opts['verdict-json']);
  }

  const events = readEvents(env, opts.slug) || [];
  const priorReviews = events.filter((e) => e.type === 'review' && e.feature === opts.feature);
  const delta = priorReviews.length; // 0 = 全量首审；≥1 = delta 重审
  const attemptsNow = countFixerEvents(env, opts.slug, opts.feature, null, cwd); // attempts 真源 = decisions.log（per-feature cap，见函数注）
  const reviewer = opts.reviewer || null;
  // 本轮 review 的 head 锚（verify 的 delta 复审据此算「上轮审到哪」——机械闭环，见 runVerify）
  const reviewedHead = (() => {
    try { return git(['rev-parse', 'HEAD'], repo, env).stdout.trim() || null; } catch { return null; }
  })();
  const carryPath = path.join(slugDir, 'carry.md');
  const evCtx = { slug: opts.slug, batch: opts.batch, cwd, env, err };
  const warnings = [...(parsed.ok ? parsed.warnings : [])];

  // --- review_unavailable（I12：不计 infra_fails，不 STOP） ---
  if (!parsed.ok) {
    const retry = priorReviews.filter((e) => e.verdict === 'unavailable').length + 1;
    const first = retry === 1;
    const next = first ? 'review_retry' : 'next';
    let carryCount = countCarryEntries(carryPath);
    if (!first) {
      const r = appendCarry(carryPath, [`⚠️ review_unavailable ${opts.feature}`]);
      carryCount = r.count;
      err.write(`⚠️ review_unavailable ${opts.feature}（第 ${retry} 次）→ carry 记 ⚠️ 行，finish 拒 done 除 --accept-unreviewed\n`);
    } else {
      err.write(`⚠️ review_unavailable ${opts.feature}（第 1 次）→ review_retry，全量 base..HEAD 重试（首审无 delta 基准）\n`);
    }
    logEvent('review', {
      schema: 2, origin: 'batch', feature: opts.feature, verdict: 'unavailable',
      blocker: [], concern: [], nit: [], topics: [], delta, reviewer, next, retry,
      reason: 'review_unavailable',
      ...(reviewedHead ? { head: reviewedHead } : {}),
    }, evCtx);
    mirrorProgress(slugDir, `review ${opts.feature} verdict=unavailable retry=${retry} next=${next} (review-done)`, err);
    writeJson(out, {
      next, attempts: attemptsNow, carry_count: carryCount, feature: opts.feature,
      verdict: 'unavailable', retry, reason: 'review_unavailable', delta, reviewer,
    });
    return 0;
  }

  // --- 决策表（I5） ---
  const blockers = parsed.blocker;
  const concerns = parsed.concern;
  const topics = (parsed.topics.length > 0 ? parsed.topics : deriveTopics(parsed)).slice(0, 5);
  let next;
  let reason;
  let attempts;
  const carryAdds = [];
  if (blockers.length > 0) {
    attempts = attemptsNow + 1;
    // 双通道封顶（复盘 P2-10）：review 类修复只数 review-blocker situation 行，与 gate 类各自 cap 3
    const reviewAttempts = countFixerEvents(env, opts.slug, opts.feature, 'review', cwd) + 1;
    if (reviewAttempts > FIXER_CAP) {
      next = 'STOP';
      reason = 'fixer_exhausted:review';
    } else {
      next = 'fixer';
      reason = `blocker:${blockers.map((b) => b.id).join(',')}`;
    }
  } else {
    attempts = attemptsNow;
    next = 'next';
    for (const c of concerns) {
      if (c.disposition === 'fix-now') carryAdds.push(carryLine(' ', opts.feature, c));
      else if (c.disposition === 'defer') carryAdds.push(carryLine('~', opts.feature, c));
      // accept → 只进事件不进 carry
    }
  }

  let carryCount = countCarryEntries(carryPath);
  if (carryAdds.length > 0) {
    const r = appendCarry(carryPath, carryAdds);
    carryCount = r.count;
    if (r.skipped > 0) warnings.push(`carry-dedupe:${r.skipped}`);
  }

  logEvent('review', {
    schema: 2, origin: 'batch', feature: opts.feature, verdict: parsed.verdict,
    blocker: blockers, concern: concerns, nit: parsed.nit, topics, delta, reviewer, next,
    ...(reason ? { reason } : {}),
    ...(next === 'fixer' ? { attempts } : {}),
    ...(reviewedHead ? { head: reviewedHead } : {}),
  }, evCtx);
  if (next === 'fixer') {
    // B3 迁移：review 类 fixer 决策行落 decisions.log（封顶计数源，不再写 runs/*.jsonl）；
    // situation 用 classify(kind=review_blocker, blocker) 语义（SSOT=决策表）。
    const situation = classifySituation(cwd, env, { kind: 'review_blocker', hasBlocker: true }, err) || 'review-blocker';
    appendDecision({ cwd, slug: opts.slug, feature: opts.feature, event: 'fixer', situation, chose: 'fixer-round', because: reason, err });
  }
  mirrorProgress(
    slugDir,
    `review ${opts.feature} verdict=${parsed.verdict} blocker=${blockers.length} concern=${concerns.length} nit=${parsed.nit.length} next=${next}${reason ? ` (${reason})` : ''} (review-done)`,
    err,
  );
  err.write(`review-done ${opts.feature}: verdict=${parsed.verdict} blocker=${blockers.length} concern=${concerns.length} → next:${next}${reason ? ` (${reason})` : ''} carry:${carryCount}\n`);
  for (const w of warnings) err.write(`  ⚠️ ${w}\n`);

  writeJson(out, {
    next,
    attempts,
    carry_count: carryCount,
    feature: opts.feature,
    verdict: parsed.verdict,
    ...(reason ? { reason } : {}),
    reviewer,
    delta,
    blocker_count: blockers.length,
    concern_count: concerns.length,
    topics,
    ...(warnings.length ? { warnings } : {}),
  });
  return 0;
}

// ---------- verify：内置 gate ----------

/** porcelain 行 → 路径（剥状态列与引号；rename 取新路径）。 */
function porcelainPath(line) {
  let p = line.slice(3);
  const arrow = p.indexOf(' -> ');
  if (arrow >= 0) p = p.slice(arrow + 4);
  if (p.startsWith('"') && p.endsWith('"')) p = p.slice(1, -1);
  return p;
}

/** 工作区脏行（编排者自己的 .socai/ 脚手架不算——untracked 脚手架不是 executor 越权）。 */
function dirtyLines(cwd) {
  const r = git(['status', '--porcelain'], cwd);
  if (r.status !== 0) return null;
  return r.stdout.split('\n').filter((l) => l.trim() && !porcelainPath(l).startsWith('.socai/'));
}

/** base..HEAD 的 commit 列表（sha + subject + 是否治理 commit：只动 plans/ .socai/）。 */
function commitsSince(cwd, base) {
  const r = git(['log', '--format=%H%x09%s', `${base}..HEAD`], cwd);
  if (r.status !== 0) return null;
  return r.stdout.split('\n').filter((l) => l.trim()).map((line) => {
    const tab = line.indexOf('\t');
    const sha = line.slice(0, tab);
    const subject = line.slice(tab + 1);
    const files = (git(['diff-tree', '--no-commit-id', '--name-only', '-r', sha], cwd).stdout || '')
      .split('\n').filter(Boolean);
    const governance = files.length > 0 && files.every((f) => f.startsWith('plans/') || f.startsWith('.socai/'));
    return { sha, subject, governance };
  });
}

/**
 * verify 判 next:"review" 时把机械 gate 真值落盘给 reviewer（B2 真值闭环 producer）。
 * reviewer 读该文件，已绿 gate 不重复演；编排者只透传路径，不转录内容。
 */
function writeGateSummary({ slugDir, feature, gates, risk, lines, files, warnings, head, base }) {
  const dir = path.join(slugDir, '.review');
  mkdirSync(dir, { recursive: true });
  const p = path.join(dir, `${feature}.gate-summary.md`);
  const body = [
    '<gate-summary>',
    `feature: ${feature}`,
    // head/base 锚定行：reviewer 核对与当前 HEAD 不一致 → 真值过期，回落 git diff 自查（防复用旧路径读到过期真值）
    `head: ${head}`,
    `base: ${base}`,
    `diff: ${lines}行/${files}文件`,
    `risk: ${risk.high ? 'high' : 'low'}${risk.rule ? ` (rule=${risk.rule})` : ''}`,
    'gates:',
    // ○ = skipped/n-a（没真跑，不算已绿，reviewer 照常自查）；✓ = 真跑真绿；✗ = 红
    ...gates.map((g) => `  ${g.exit !== 0 ? '✗' : (g.result === 'skipped' || g.result === 'n/a') ? '○' : '✓'} ${g.name} exit=${g.exit}${g.result ? ` (${g.result})` : ''}${g.ms !== undefined ? ` ${g.ms}ms` : ''}`),
    ...(warnings.length ? ['warnings:', ...warnings.map((w) => `  ⚠️ ${w}`)] : []),
    '</gate-summary>',
    '',
  ].join('\n');
  writeFileSync(p, body);
  return p;
}

// ---------- verify 主流程 ----------

/**
 * verify：前置 gate → tamper → gate 序列 → diff cap → tree 复查 → is-high-risk → 决策 → 事件。
 * 返回退出码（0=跑完，2=用法错）。
 */
export async function runVerify(opts, { env, out, err }) {
  for (const k of ['slug', 'base', 'feature']) {
    if (!opts[k]) {
      err.write(`${USAGE}\nverify: 缺 --${k}\n`);
      return 2;
    }
  }
  const gateTimeout = Number(opts['gate-timeout'] !== undefined ? opts['gate-timeout'] : 1200);
  if (!Number.isFinite(gateTimeout) || gateTimeout <= 0) {
    err.write(`${USAGE}\nverify: --gate-timeout 须为正整数秒\n`);
    return 2;
  }
  const cwd = path.resolve(opts.cwd || process.cwd());
  // --repo（worktree-isolate 配套）：git（rev-parse/status/log/diff）与 gate 子进程在 worktree 跑，
  // 否则 diff 为空 → gate 假绿；账本面（.socai/<slug>/、synthesizeSpec、run-log、vendored 回退）留主仓。
  const repo = opts.repo ? path.resolve(opts.repo) : cwd;
  const slugDir = path.join(cwd, '.socai', opts.slug);
  const flPath = path.join(slugDir, 'feature_list.json');
  const origPath = path.join(slugDir, 'feature_list.orig.json');

  // feature_list（可缺：B6 前 Markdown 降级；JSON 在而 feature 不在 → 用法错）
  let data = null;
  let entry = null;
  if (existsSync(flPath)) {
    try {
      data = JSON.parse(readFileSync(flPath, 'utf8'));
    } catch (e) {
      err.write(`verify: feature_list.json 不是合法 JSON: ${e.message}\n`);
      return 2;
    }
    if (Array.isArray(data)) entry = data.find((e) => e && e.id === opts.feature) || null;
    if (!entry) {
      err.write(`verify: feature "${opts.feature}" 不在 ${flPath}\n`);
      return 2;
    }
  }

  const headR = git(['rev-parse', 'HEAD'], repo);
  if (headR.status !== 0 || !headR.stdout.trim()) {
    err.write(`verify: 非 git 仓或取 HEAD 失败: ${(headR.stderr || '').trim()}\n`);
    return 2;
  }
  const head = headR.stdout.trim();

  const gates = [];
  const warnings = [];
  let fail = null; // 首个失败 gate 的 name（fail-fast）
  let tamper = 'skipped_no_orig';
  let commits = null; // base..HEAD（sha/subject/governance；B7 trailer 扫描复用）

  const record = (g) => gates.push(g);
  const failGate = (name, exit, tail) => {
    record({ name, exit, ms: 0, tail: tailLines(tail) });
    fail = fail || name;
  };

  // --- 前置即 gate：tree_clean / wip_head（修订②：WIP/脏树不是 exit 2 死路） ---
  const dirty = dirtyLines(repo);
  if (dirty === null) {
    err.write(`verify: git status 失败（非 git 仓？）\n`);
    return 2;
  }
  record({ name: 'tree_clean', exit: dirty.length === 0 ? 0 : 2, ms: 0, tail: dirty.slice(0, TAIL_MAX) });
  if (dirty.length > 0) fail = 'tree_clean';

  if (!fail) {
    commits = commitsSince(repo, opts.base);
    if (commits === null) {
      err.write(`verify: git log ${opts.base}..HEAD 失败（base 无效？）\n`);
      return 2;
    }
    record({ name: 'wip_head', exit: 0, result: 'warn', ms: 0, tail: [] });
    for (const c of commits) {
      if (c.governance) continue; // 治理 commit（只动 plans/ .socai/）不卡 wip
      if (/^wip\(batch\):/.test(c.subject)) {
        // 0/105 实测零拦截（report gate_effectiveness，2026-12-03）→ 降非阻塞 warn：
        // 编排者直接喊 executor 压缩 wip commit（一条消息的事），不再烧整轮 fixer（7min+ 重验证）。
        gates[gates.length - 1] = {
          name: 'wip_head', exit: 0, result: 'warn', ms: 0,
          tail: [`${c.sha.slice(0, 8)} ${c.subject}`, 'wip 残留 → 编排者喊 executor 压缩（0/105 实测降级非阻塞）'],
        };
        break;
      }
    }
  }

  // --- test_cmd 来源：--test-cmd > entry.test_cmd（用法错不记事件） ---
  let testCmd = null;
  if (!fail) {
    testCmd = opts['test-cmd'] || (entry && typeof entry.test_cmd === 'string' ? entry.test_cmd : null);
    if (!testCmd) {
      err.write(`verify: NO_TEST_CMD（--test-cmd 与 entry.test_cmd 都缺）\n`);
      return 2;
    }
  }

  // --- tamper 先于一切 eval（I8） ---
  if (!fail) {
    if (!data) {
      tamper = 'skipped_no_orig';
      err.write(`⚠️ tamper: skipped_no_orig（feature_list.json 缺失，无基线可对比）\n`);
    } else if (!existsSync(origPath)) {
      tamper = 'skipped_no_orig';
      err.write(`⚠️ tamper: skipped_no_orig（feature_list.json 在而 feature_list.orig.json 缺，基线丢失）\n`);
      failGate('missing_orig', 1, 'JSON 已存在而 orig 缺 → 无法排除篡改（I8 基线必须留档）');
    } else {
      let orig = null;
      let parseErr = null;
      try {
        orig = JSON.parse(readFileSync(origPath, 'utf8'));
      } catch (e) {
        parseErr = e.message;
      }
      const issues = parseErr ? [`feature_list.orig.json 不是合法 JSON: ${parseErr}`] : tamperDiff(data, orig);
      if (issues.length > 0) {
        tamper = 'tampered';
        failGate('FEATURE_LIST_TAMPERED', 1, issues);
      } else {
        tamper = 'ok';
      }
    }
  }

  // --- gate 序列（合成临时 spec 喂参，I2） ---
  let synthSpecPath = null;
  if (!fail) {
    const verifyDir = path.join(slugDir, '.verify');
    mkdirSync(verifyDir, { recursive: true });
    synthSpecPath = path.join(verifyDir, `${opts.feature}.spec.md`);
    writeFileSync(synthSpecPath, synthesizeSpec(opts.feature, entry, testCmd));

    const runScriptGate = (name, scriptName, gateArgs) => {
      const res = resolveGate(scriptName, cwd, env); // vendored 回退仍查主仓（worktree 指向同一 checkout 代）
      if (res.skipped) {
        err.write(`⚠️ gate_skipped:${name} — ${res.skipped}\n`);
        record({ name: `gate_skipped:${name}`, exit: 0, result: 'skipped', tail: [res.skipped] });
        return;
      }
      const t0 = Date.now();
      const r = spawnSync('bash', [res.path, ...gateArgs], {
        cwd: repo, encoding: 'utf8', timeout: gateTimeout * 1000, // gate 的 git diff 要看 worktree
        env: { ...env, LT_DIFF_BASE: opts.base },
      });
      const g = {
        name,
        exit: r.status === null ? 1 : r.status,
        ms: Date.now() - t0,
        tail: tailLines(`${r.stdout || ''}\n${r.stderr || ''}${r.error ? `\n${r.error.message}` : ''}`),
      };
      if (r.status === null && r.error && (r.error.code === 'ETIMEDOUT' || /ETIMEDOUT/.test(String(r.error)))) {
        g.tail.push(`gate 超时（>${gateTimeout}s）`);
      }
      record(g);
      if (g.exit !== 0) fail = fail || name;
    };

    // 1. test-gate（永远跑：先行 test + FAIL_TO_PASS）
    runScriptGate('test_gate', 'check-test-gate.sh', [testCmd]);

    // 2. 合同门（entry.contract 声明了才跑）
    if (!fail && entry && entry.contract) {
      const sc = resolveRuntime('check-source-contract.sh', cwd, env);
      if (sc) {
        const t0 = Date.now();
        const r = spawnSync('bash', [sc, synthSpecPath, repo], { cwd: repo, encoding: 'utf8', timeout: gateTimeout * 1000 });
        record({
          name: 'source_contract',
          exit: r.status === null ? 1 : r.status,
          ms: Date.now() - t0,
          tail: tailLines(`${r.stdout || ''}\n${r.stderr || ''}`),
        });
        if ((r.status ?? 1) !== 0) fail = fail || 'source_contract';
      } else {
        err.write('⚠️ gate_skipped:source_contract — check-source-contract.sh 不可用\n');
        record({ name: 'gate_skipped:source_contract', exit: 0, result: 'skipped', tail: ['runtime 脚本缺失'] });
      }
    }

    // 3. hack-count 已砍（2026-12-03）：0/72 零拦截纯摩擦（report gate_effectiveness 实算）。
    //    脚本留在 socai-run/references/gates/ 供目标仓 /socai 按需用，verify 不再跑。

    // 4. spec-sync（specs/ 存在才跑；exempt 记 exempt）
    if (!fail) {
      if (!existsSync(path.join(repo, 'specs'))) {
        record({ name: 'spec_sync', exit: 0, result: 'n/a', tail: ['目标仓无 specs/ 目录'] });
      } else {
        runScriptGate('spec_sync', 'check-spec-sync.sh', [synthSpecPath]);
        const g = gates[gates.length - 1];
        if (entry && entry.spec_sync && entry.spec_sync.exempt) g.result = 'exempt';
      }
    }

    // 5. file-whitelist（entry 声明了白名单才跑，否则 n/a + warn——低风险 entry 白名单可缺）
    if (!fail) {
      if (!entry || !Array.isArray(entry.whitelist) || entry.whitelist.length === 0) {
        err.write('⚠️ file_whitelist: n/a（entry 未声明 whitelist，无法机械圈范围）\n');
        record({ name: 'file_whitelist', exit: 0, result: 'n/a', tail: ['entry.whitelist 未声明'] });
      } else {
        runScriptGate('file_whitelist', 'check-file-whitelist.sh', [synthSpecPath]);
      }
    }

    // 6. contract-change（CONTRACT_DIR 存在才跑——B2 删 contract 泛词的前提）
    if (!fail) {
      const contractDir = env.CONTRACT_DIR || 'packages/shared/contracts';
      if (existsSync(path.join(repo, contractDir))) {
        runScriptGate('contract_change', 'check-contract-change.sh', [synthSpecPath]);
      } else {
        record({ name: 'contract_change', exit: 0, result: 'n/a', tail: [`无 ${contractDir}`] });
      }
    }
  }

  // --- diff cap（只观测） ---
  const numstat = git(['diff', '--numstat', `${opts.base}..HEAD`], repo);
  const rows = (numstat.stdout || '').split('\n').filter((l) => l.trim());
  const lines = rows.reduce((sum, row) => {
    const [a, d] = row.split('\t');
    return sum + (/^\d+$/.test(a) ? Number(a) : 0) + (/^\d+$/.test(d) ? Number(d) : 0);
  }, 0);
  const files = rows.length;
  if (lines > 400 || files > 8) {
    warnings.push(`DIFF_TOO_LARGE（${lines} 行 / ${files} 文件，cap 400 行 / 8 文件）`);
    err.write(`⚠️ ${warnings[warnings.length - 1]}\n`);
  }

  // --- tree 复查（test-gate 的 cp 恢复无校验） ---
  if (!fail) {
    const dirty2 = dirtyLines(repo) || [];
    if (dirty2.length > 0) {
      failGate('TREE_NOT_RESTORED', 1, dirty2);
    }
  }

  // --- is-high-risk（exit 2 = gate 错误；>300 行补充信号） ---
  const risk = { high: false, lines, files };
  if (!fail) {
    const ihr = resolveRuntime('is-high-risk.sh', cwd, env);
    if (!ihr) {
      err.write('⚠️ is-high-risk.sh 不可用，风险判定降级为低风险\n');
    } else {
      const r = spawnSync('bash', [ihr, opts.base, 'HEAD', '--explain'], { cwd: repo, encoding: 'utf8', timeout: 60_000 });
      if (r.status === 0) {
        risk.high = true;
        const m = /(^|\n)rule=(\S+)/.exec(r.stdout || '');
        if (m) risk.rule = m[2];
      } else if (r.status === 2) {
        failGate('is_high_risk', 2, `is-high-risk exit 2（gate 错误）:\n${r.stdout || ''}\n${r.stderr || ''}`);
      } // exit 1 = 低风险
    }
    if (!fail && lines > 300) risk.high = true;
  }

  // --- e2e trailer / passes 翻转（B7，executor 收工三件套的机械面）---
  // 扫 `git log $base..HEAD --format=%B` 非 plans/.socai/ 治理 commit 的 body——查 range 不查 -1
  // （编排者治理 commit 在后即假红，review #16②）。排在 gate 序列 / is-high-risk 之后：fail-fast
  // 不遮真因（test_gate 红时 executor 还没到翻 passes 那步）。
  if (!fail && entry) {
    const featureShas = (commits || []).filter((c) => !c.governance).map((c) => c.sha);
    const blob = featureShas
      .map((sha) => (git(['log', '-1', '--format=%B', sha], repo).stdout || ''))
      .join('\n');
    const scope = `${opts.base.slice(0, 8)}..HEAD 非 governance commit ×${featureShas.length}`;
    if (!/^Test-Cmd:/m.test(blob)) {
      failGate('TRAILER_MISSING', 1, [
        `范围 ${scope} 的 commit body 无 \`Test-Cmd:\` trailer（executor 翻 passes 必带，I8/I12）`,
      ]);
    }
    if (entry.e2e_cmd && !/^E2E: pass\b/m.test(blob)) {
      failGate('E2E_MISSING', 1, [
        `范围 ${scope} 无 \`E2E: pass\` trailer（entry.e2e_cmd=${entry.e2e_cmd}；无 e2e 时应记 \`E2E: n/a\`）`,
      ]);
    }
    if (entry.passes !== true) {
      failGate('PASSES_NOT_FLIPPED', 1, [
        'entry.passes 仍 false（executor 收工须改 passes:true + commit:<sha>，只许这两个字段，I8）',
      ]);
    }
  }

  // --- 范式观测（B7，review #16③）：entry.artifact 产物 html 跑 isChoiceApp——只记信号不 fail ---
  if (!fail && entry && entry.artifact) {
    const artifactPath = path.isAbsolute(entry.artifact) ? entry.artifact : path.join(repo, entry.artifact);
    let html = null;
    try {
      html = readFileSync(artifactPath, 'utf8');
    } catch {
      warnings.push(`paradigm: artifact 不可读 ${entry.artifact}`);
      err.write(`⚠️ paradigm: artifact 文件不可读 ${artifactPath}（不 fail）\n`);
    }
    if (html !== null) {
      const lintMjs = resolveRuntime('lint-smoke.mjs', cwd, env);
      if (!lintMjs) {
        warnings.push('paradigm: lint-smoke.mjs 不可用');
        err.write('⚠️ paradigm: lint-smoke.mjs 不可用，范式观测跳过（不 fail）\n');
      } else {
        try {
          // 同 SKILL 0.1 用法：import isChoiceApp，只输出布尔，不把 HTML 内容带进任何对话
          const { isChoiceApp } = await import(pathToFileURL(lintMjs).href);
          risk.paradigm = isChoiceApp(html) ? 'choice' : 'n/a';
        } catch (e) {
          warnings.push(`paradigm: isChoiceApp 失败 ${e.message}`);
          err.write(`⚠️ paradigm: isChoiceApp 失败（不 fail）: ${e.message}\n`);
        }
      }
    }
  }

  // --- 决策 + 事件 ---
  let next;
  let reason;
  let attempts;
  if (fail) {
    attempts = countFixerEvents(env, opts.slug, opts.feature, null, cwd) + 1; // 真源 = decisions.log fixer 决策行（per-feature，总量进 stdout）
    // 双通道封顶（复盘 P2-10）：gate 类修复独立 cap——此前 verify 路径无 STOP，b6-3 烧 6 轮的形态
    const gateAttempts = countFixerEvents(env, opts.slug, opts.feature, 'gate', cwd) + 1;
    if (gateAttempts > FIXER_CAP) {
      next = 'STOP';
      reason = 'fixer_exhausted:gate';
    } else {
      next = 'fixer';
      reason = `gate:${fail}`;
    }
  } else if (risk.high) {
    next = 'review';
  } else {
    next = 'next';
  }

  // --- gate-summary 落盘（producer，B2 真值闭环）：只有 next:"review" 时写并回路径 ---
  let gateSummaryPath = null;
  if (next === 'review') {
    try {
      const p = writeGateSummary({ slugDir, feature: opts.feature, gates, risk, lines, files, warnings, head, base: opts.base });
      gateSummaryPath = path.relative(cwd, p); // stdout 给相对路径（.socai/<slug>/…），编排者原样透传给 reviewer
    } catch (e) {
      warnings.push(`gate_summary: 写入失败 ${e.message}`);
      err.write(`⚠️ gate-summary 写入失败（review 照常，reviewer 回落 git diff 自查）: ${e.message}\n`);
    }
  }

  // --- 决策落账（B3 迁移）：verify 红才落 decisions.log（绿 verify 无分叉不落行；gate/fixer 事件不再写 runs/*.jsonl）。
  // situation 用 decisions.mjs classify 语义（SSOT=决策表）：gate 红 → kind=gate_red + 尾部文本命中超时类
  //（超时/timed out/ETIMEDOUT/hung…）→ gate-red-timeout-shape，否则 gate-red-real-regression；
  // 封顶停点 → kind=fixer_exhausted → fixer-exhausted。fixer 行紧随（封顶计数源，situation 同 gate 行）。
  if (fail) {
    let situation;
    if (next === 'STOP') {
      situation = classifySituation(cwd, env, { kind: 'fixer_exhausted' }, err) || 'fixer-exhausted';
    } else {
      const tailFile = path.join(slugDir, '.verify', `${opts.feature}.gate-tail.txt`);
      try {
        mkdirSync(path.dirname(tailFile), { recursive: true });
        writeFileSync(tailFile, gates.flatMap((g) => g.tail || []).join('\n'));
        situation = classifySituation(cwd, env, { kind: 'gate_red', textFile: tailFile }, err) || 'gate-red-real-regression';
      } catch (e) {
        err.write(`⚠️ gate tail 落盘失败，classify 降级 real-regression: ${e.message}\n`);
        situation = 'gate-red-real-regression';
      }
    }
    appendDecision({ cwd, slug: opts.slug, feature: opts.feature, event: 'gate', situation, chose: next === 'STOP' ? 'stop' : 'fixer', because: reason, err });
    if (next === 'fixer') {
      appendDecision({ cwd, slug: opts.slug, feature: opts.feature, event: 'fixer', situation, chose: 'fixer-round', because: reason, err });
    }
  }

  // --- 输出：stderr 摘要 ≤15 行 + stdout 单行 JSON ---
  const summary = [
    `verify ${opts.feature} base=${opts.base.slice(0, 8)} head=${head.slice(0, 8)} → next:${next}${reason ? ` (${reason})` : ''}`,
    `tamper:${tamper} risk:${risk.high ? 'high' : 'low'}${risk.rule ? ` rule=${risk.rule}` : ''} diff:${lines}行/${files}文件`,
    ...gates.map((g) => `  ${g.exit === 0 ? '✓' : '✗'} ${g.name} exit=${g.exit}${g.result ? ` (${g.result})` : ''} ${g.ms !== undefined ? `${g.ms}ms` : ''}`),
    ...warnings.map((w) => `  ⚠️ ${w}`),
  ].slice(0, 15);
  for (const line of summary) err.write(`${line}\n`);

  // delta 复审机械咽喉（2026-12-04）：上轮 review 事件记有 head 且其后有新 commit → delta_base=上轮 head。
  // 编排者只透传 stdout 的 delta_base——「复审只审增量」从 prompt 约束（复刻版实证会被即兴）降为机械输出；
  // 上轮 head == 当前 head（无新 commit，delta diff 会为空）→ 回落批基线全量审。
  let deltaBase = opts.base;
  if (next === 'review') {
    const prior = (readEvents(env, opts.slug) || [])
      .filter((e) => e.type === 'review' && e.feature === opts.feature
        && typeof e.head === 'string' && e.head && e.head !== head)
      .pop();
    if (prior) deltaBase = prior.head;
  }

  writeJson(out, {
    next,
    ...(reason ? { reason } : {}),
    ...(attempts !== undefined ? { attempts } : {}),
    risk,
    tamper,
    head,
    feature: opts.feature,
    ...(opts.batch !== undefined ? { batch: Number(opts.batch) || opts.batch } : {}),
    gates,
    ...(warnings.length ? { warnings } : {}),
    ...(next === 'review' ? { delta_base: deltaBase, ...(deltaBase !== opts.base ? { delta_review: true } : {}) } : {}),
    ...(gateSummaryPath ? { gate_summary_path: gateSummaryPath } : {}),
  });
  return 0;
}

// ---------- finish：I4 前置 / distill 三段式 / lesson 断言（B4b） ----------

/** distill 机械触发（04b）：jsonl 含 gate 红 / fixer / review CONCERNS / infra 任一 → required。 */
export function distillRequired(events) {
  return events.some((e) =>
    (e.type === 'gate' && e.exit !== 0)
    || e.type === 'fixer'
    || (e.type === 'review' && e.verdict === 'CONCERNS')
    || e.type === 'infra');
}

/** I4 done 四前置（04b）。返回违规清单（空 = 可收口）。 */
export function donePreconditions({ features, events, carry, acceptUnreviewed }) {
  const v = [];
  // ① 全 passes + ② 每 feature gate 终绿且 head==entry.commit（只按 feature_list.json 判）
  if (features) {
    const notPassed = features.filter((e) => e.passes !== true).map((e) => e.id);
    if (notPassed.length > 0) v.push(`PASSES_FALSE: ${notPassed.join(', ')}`);
    for (const e of features) {
      const gates = events.filter((ev) => ev.type === 'gate' && ev.feature === e.id);
      if (gates.length === 0) {
        // B3 迁移：verify 的 gate 事件不再写 jsonl（决策账本只记红分叉，终绿真值归 flip + 前置①）——
        // jsonl 无 gate 证据不再拒（NO_GATE_EVENT 退役）；jsonl 仍留有 gate 事件（legacy run）时按下严核。
        continue;
      }
      const last = gates[gates.length - 1];
      if (last.exit !== 0) v.push(`GATE_RED:${e.id}（最后一条 gate 事件 exit=${last.exit}）`);
      if (e.commit !== last.head) {
        v.push(`HEAD_MISMATCH:${e.id}（最后 gate head=${String(last.head || '').slice(0, 8) || '∅'} ≠ entry.commit=${String(e.commit || '').slice(0, 8) || '∅'}）`);
      }
    }
  } else {
    v.push('NO_FEATURE_LIST: 无 feature_list.json（先由 initializer 产五件套；Markdown 批次表退路已删）');
  }
  // ③ carry：`- [ ]` 未清拒（`[~]` defer 合法）；`⚠️ review_unavailable` 需显式 --accept-unreviewed
  if (carry.open.length > 0) {
    v.push(`CARRY_OPEN: ${carry.open.length} 条 \`- [ ]\`（fix-now 未清）首条: ${carry.open[0].trim()}`);
  }
  if (carry.unreviewed.length > 0 && !acceptUnreviewed) {
    v.push(`UNREVIEWED: ${carry.unreviewed.length} 条 ⚠️ review_unavailable（显式接受需 --accept-unreviewed）`);
  }
  // ④ 无未收敛 fixer：最后一条 fixer 之后必须有 gate pass
  let lastFixer = -1;
  events.forEach((e, i) => {
    if (e.type === 'fixer') lastFixer = i;
  });
  if (lastFixer >= 0 && !events.slice(lastFixer + 1).some((e) => e.type === 'gate' && e.exit === 0)) {
    v.push('FIXER_UNRESOLVED: 最后一条 fixer 事件之后无 gate pass');
  }
  return v;
}

/** 拼 distill prompt（模板 _runtime/distill.prompt.md + 本次 run 上下文）落 `.socai/S/distill.prompt.md`。 */
function writeDistillPrompt(slugDir, slug, runId, env, err) {
  const jsonlPath = path.join(logRoot(env), 'runs', `${runId}.jsonl`);
  const lessonsDir = path.join(logRoot(env), 'lessons');
  const template = resolveRuntime('distill.prompt.md', process.cwd(), env);
  let body = '';
  if (template) {
    try {
      body = readFileSync(template, 'utf8');
    } catch { body = ''; }
  }
  if (!body) {
    err.write('⚠️ distill.prompt.md 模板不可用，用内置最小指引\n');
    body = [
      '# distill — 从一次 socai run 蒸馏流程教训（四元组）',
      '',
      '你是蒸馏器。读 run jsonl，输出 0..N 条四元组 lesson（症状/根因/修复/防回归断言',
      '+ frontmatter paradigm_class/trigger_keywords），每条一个 .md 落 lessons 目录；',
      '全绿无波折 → 输出 0 条。不改任何源码。',
      '',
    ].join('\n');
  }
  const header = [
    `# distill — run ${runId}（slug ${slug}）`,
    '',
    `- run jsonl：\`${jsonlPath}\``,
    `- lessons 目录：\`${lessonsDir}\`（每条 lesson 一个 .md）`,
    '- **本任务不 ingest**：只落 lesson 文件；ingest 由 `socai-batch finish --distill=done --json \'{"distill_files":[…]}\'` 统一执行并计数',
    '',
    '---',
    '',
  ].join('\n');
  mkdirSync(slugDir, { recursive: true });
  const p = path.join(slugDir, 'distill.prompt.md');
  writeFileSync(p, `${header}${body}${body.endsWith('\n') ? '' : '\n'}`);
  return p;
}

/** 蒸馏文件清单：--json 的 distill_files > 扫 lessons/ 新文件（mtime ≥ run_start ts，退 24h 窗口）。 */
function resolveDistillFiles(list, rootDir, events) {
  const lessonsDir = path.join(rootDir, 'lessons');
  if (Array.isArray(list) && list.length > 0) {
    return list.map((n) => (path.isAbsolute(String(n)) ? String(n) : path.join(lessonsDir, String(n))));
  }
  let since = Date.now() - 24 * 3600 * 1000;
  const start = events.find((e) => e.type === 'run_start');
  const parsedTs = start && start.ts ? Date.parse(start.ts) : Number.NaN;
  if (Number.isFinite(parsedTs)) since = parsedTs;
  let out = [];
  try {
    out = readdirSync(lessonsDir)
      .filter((f) => f.endsWith('.md'))
      .map((f) => path.join(lessonsDir, f))
      .filter((p) => {
        try { return statSync(p).mtimeMs >= since; } catch { return false; }
      });
  } catch { /* 无 lessons 目录 */ }
  return out.sort();
}

/** bug-memory.sh ingest（只调用不改内部；脚本缺失/失败 → 记入 results，由调用方降级 ingest_failed）。 */
function ingestLessons(files, cwd, env) {
  const bugmem = resolveRuntime('bug-memory.sh', cwd, env);
  const results = [];
  for (const f of files) {
    if (!bugmem) {
      results.push({ file: path.basename(f), ok: false, error: 'bug-memory.sh 不可用' });
      continue;
    }
    let r;
    try {
      r = spawnSync('bash', [bugmem, 'ingest', f], { cwd, encoding: 'utf8', timeout: 120_000, env });
    } catch (e) {
      results.push({ file: path.basename(f), ok: false, error: e.message });
      continue;
    }
    const ok = r.status === 0;
    results.push({
      file: path.basename(f),
      ok,
      inserted: ok && /inserted=true/.test(r.stdout || ''),
      ...(ok ? {} : { error: `${(r.stderr || '').trim()} ${(r.stdout || '').trim()}`.trim().slice(-200) || `exit ${r.status}` }),
    });
  }
  return results;
}

/** 3 条 lesson 防回归断言机械检查（违规必须出现、不阻塞收口）。 */
export function lessonAssertions(env, currentRunId, events, featuresTotal) {
  const rootDir = logRoot(env);
  const res = [];

  // 1. socai-run-finish-completeness：current/ 无 >48h 无 finish 的指针（排除本次正在收口的 run）
  const stale = [];
  try {
    for (const f of readdirSync(path.join(rootDir, 'current'))) {
      const pointer = path.join(rootDir, 'current', f);
      let rid = '';
      try {
        rid = readFileSync(pointer, 'utf8').trim();
      } catch { continue; }
      if (!rid || rid === currentRunId) continue;
      let lastTs = null;
      let finished = false;
      try {
        for (const line of readFileSync(path.join(rootDir, 'runs', `${rid}.jsonl`), 'utf8').split('\n')) {
          if (!line.trim()) continue;
          try {
            const e = JSON.parse(line);
            if (e.ts) lastTs = e.ts;
            if (e.type === 'run_finish') finished = true;
          } catch { /* 坏行跳过 */ }
        }
      } catch {
        try { lastTs = statSync(pointer).mtime.toISOString(); } catch { lastTs = null; }
      }
      if (finished) continue;
      const age = lastTs ? Date.now() - Date.parse(lastTs) : Number.NaN;
      if (Number.isFinite(age) && age > 48 * 3600 * 1000) stale.push(rid);
    }
  } catch { /* 无 current 目录 */ }
  const a1 = { id: 'socai-run-finish-completeness', ok: stale.length === 0 };
  if (stale.length > 0) a1.violations = stale;
  res.push(a1);

  // 2. socai-dsh-rate-limit-fallback：jsonl 无同后端 60s 内连续两条 RATE_LIMIT（infra 事件）
  const rl = [];
  let prev = null;
  for (const e of events) {
    if (e.type !== 'infra') continue;
    const blob = `${e.backend || ''} ${e.reason || ''} ${e.error || ''} ${e.model || ''} ${e.message || ''}`;
    if (!/rate.?limit|\b429\b/i.test(blob)) continue;
    const ts = Date.parse(e.ts || '');
    const backend = String(e.backend || e.executor || 'unknown');
    if (prev && prev.backend === backend && Number.isFinite(ts) && Number.isFinite(prev.ts)
      && ts >= prev.ts && ts - prev.ts <= 60_000) {
      rl.push(`${backend}@${e.ts || '?'}`);
    }
    prev = { ts, backend };
  }
  const a2 = { id: 'socai-dsh-rate-limit-fallback', ok: rl.length === 0 };
  if (rl.length > 0) a2.violations = rl;
  res.push(a2);

  // 3. socai-plan-review-default：非 trivial run（features_total>1）有 plan-review 事件
  const nonTrivial = featuresTotal > 1;
  const hasPlanReview = events.some((e) => e.type === 'plan_review'
    || (e.type === 'review' && /plan/i.test(`${e.mode || ''} ${e.kind || ''} ${e.phase || ''} ${e.scope || ''}`)));
  const a3 = { id: 'socai-plan-review-default', ok: !nonTrivial || hasPlanReview };
  if (nonTrivial && !hasPlanReview) {
    a3.violations = [`features_total=${featuresTotal}>1 但 jsonl 无 plan-review 事件`];
  }
  if (!nonTrivial) a3.note = 'trivial（features_total<=1）豁免';
  res.push(a3);

  return res;
}

/**
 * finish：I4 前置 → distill 三段式（prepare 只落 prompt 不收口不 spawn）→ lesson 断言 → run-log finish。
 * 返回退出码（0=跑完，1=前置拒绝/内部错误，2=用法错）。
 */
export function runFinish(opts, { env, out, err }) {
  if (!opts.slug) {
    err.write(`${USAGE}\nfinish: 缺 --slug\n`);
    return 2;
  }
  const status = opts.status || 'done';
  if (!['done', 'blocked', 'aborted'].includes(status)) {
    err.write(`${USAGE}\nfinish: --status 须为 done|blocked|aborted\n`);
    return 2;
  }
  if (status !== 'done' && !opts.reason) {
    err.write(`${USAGE}\nfinish: --status ${status} 必须给 --reason\n`);
    return 2;
  }
  let userJson = {};
  if (opts.json !== undefined) {
    try {
      userJson = JSON.parse(opts.json);
    } catch (e) {
      err.write(`${USAGE}\nfinish: --json 不是合法 JSON: ${e.message}\n`);
      return 2;
    }
    if (!userJson || typeof userJson !== 'object' || Array.isArray(userJson)) {
      err.write(`${USAGE}\nfinish: --json 必须是 JSON 对象\n`);
      return 2;
    }
  }
  const distillMode = opts.distill || 'prepare';
  if (!['prepare', 'skip', 'done'].includes(distillMode)) {
    err.write(`${USAGE}\nfinish: --distill 须为 prepare|skip|done\n`);
    return 2;
  }

  const cwd = path.resolve(opts.cwd || process.cwd());
  const slugDir = path.join(cwd, '.socai', opts.slug);
  const runId = readRunId(env, opts.slug);
  if (!runId) {
    err.write(`finish: 无 current/${opts.slug} 指针（run 未 start 或已 finish）\n`);
    return 1;
  }
  const events = readEvents(env, opts.slug) || [];

  // feature 源：feature_list.json（initializer 五件套）。无 JSON 不退 progress.md（Markdown 批次表退路已删）：
  // done 前置必拒（NO_FEATURE_LIST）；blocked/aborted 照常收口（中断路径必须 finish 清 current/ 指针）
  const flPath = path.join(slugDir, 'feature_list.json');
  let features = null;
  if (existsSync(flPath)) {
    let data;
    try {
      data = JSON.parse(readFileSync(flPath, 'utf8'));
    } catch (e) {
      err.write(`finish: feature_list.json 不是合法 JSON: ${e.message}\n`);
      return 2;
    }
    const v = validateFeatureList(data, { initial: false });
    if (!v.ok) {
      for (const msg of v.errors) err.write(`error: ${msg}\n`);
      err.write(`finish: feature_list.json 校验失败（errors=${v.errors.length}）\n`);
      return 2;
    }
    features = data;
  }

  const carry = carryStats(path.join(slugDir, 'carry.md'));
  // 事件形状审计（2026-12-04，conversation-kernel 实证）：复刻版编排者手拼 review 事件用
  // blockers/concerns/nits 复数键，绕过 review-done 机械写方 → report blockers_caught=0 系统性
  // 低估。账本是所有决策的输入，污染必须显式暴露（警告不拒绝——拒绝会被加 flag 绕过，
  // 暴露已足够让报表读者知道该 run 数字不可信）。规则只取零误报两条。
  const drift = detectEventDrift(events);
  if (drift.count > 0) {
    err.write(`⚠️ events_drift:${drift.count} —— ${drift.count} 条事件形状偏离机械写方（手拼嫌疑），该 run 的报表数字不可全信:\n`);
    for (const d of drift.items.slice(0, 5)) err.write(`  ⚠️ ${d}\n`);
    if (drift.count > drift.items.length) err.write(`  …共 ${drift.count} 条\n`);
  }
  const attemptsTotal = events.filter((e) => e.type === 'fixer').length;
  const featuresTotal = features ? features.length : 0;
  const featuresPassed = features ? features.filter((e) => e.passes === true).length : 0;

  // I4 四前置（只有 done 检查；blocked/aborted 无前置）
  if (status === 'done') {
    const violations = donePreconditions({
      features, events, carry, acceptUnreviewed: opts['accept-unreviewed'] === true,
    });
    // ⑤ NOT_MERGED（B2 兜底，worktree 流专用）：②的 head==entry.commit 在 worktree 流两端同为
    // worktree sha 永真——拦不住「未合入却 done」。机械真值按 patch-id：cherry-pick 重写 sha
    // （worktree commit ≠ 主仓 commit），merge-base --is-ancestor entry.commit 对已合入 entry 也
    // 恒假；`git cherry HEAD <commit>` 出 `+` 行才是 patch 未进 HEAD。空 commit（重试重写同内容）
    // 无 patch 可等价 → 单独豁免。非 git 仓不挡（没有 HEAD 可比）；cherry 非 0（commit 不可解析：
    // 40f 假 sha / gc 后悬空）fail-closed 记 violation——无从验证 ≠ 验证通过（merge 三查拦 pick，
    // 这里兜账本被手改/绕过）。
    if (features && git(['rev-parse', 'HEAD'], cwd, env).status === 0) {
      for (const e of features) {
        if (e.passes !== true || typeof e.commit !== 'string' || e.commit === '') continue;
        const ch = git(['cherry', 'HEAD', e.commit], cwd, env);
        if (ch.status !== 0) {
          const tail = String(ch.stderr || ch.stdout || '').trim().split('\n').filter(Boolean).pop();
          violations.push(`NOT_MERGED:${e.id}（git cherry 失败: ${tail || `exit ${ch.status}`}——commit 不可解析，未合入无法证伪，done 拒）`);
          continue;
        }
        const plus = String(ch.stdout || '').split('\n').filter((l) => l.startsWith('+')).map((l) => l.slice(2).trim());
        const unapplied = plus.some((sha) => git(['diff', '--quiet', `${sha}~`, sha], cwd, env).status !== 0);
        if (unapplied) {
          violations.push(`NOT_MERGED:${e.id}（entry.commit patch 不在主仓 HEAD——未合入却 passes，done 即假 done）`);
        }
      }
    }
    if (violations.length > 0) {
      err.write(`finish: refuse --status done（I4 前置未满足，done 即真 done）:\n`);
      for (const x of violations) err.write(`  ✗ ${x}\n`);
      return 1;
    }
  }

  // distill 三段式（socai-batch 不 spawn 任何 agent）
  let distillValue;
  let promptPath = null;
  let distillDetail;
  if (distillMode === 'done') {
    const files = resolveDistillFiles(userJson.distill_files, logRoot(env), events);
    const results = ingestLessons(files, cwd, env);
    const okCount = results.filter((r) => r.ok).length;
    const failCount = results.length - okCount;
    distillValue = okCount > 0 ? `ingested:${okCount}` : (failCount > 0 ? 'ingest_failed' : 'ingested:0');
    distillDetail = { files: results.length, inserted: results.filter((r) => r.ok && r.inserted).length, failed: failCount };
    if (failCount > 0) err.write(`⚠️ distill: ${failCount}/${results.length} 条 ingest 失败（降级 ingest_failed 不阻塞收口）\n`);
  } else if (distillMode === 'skip') {
    distillValue = 'skipped';
  } else {
    const required = distillRequired(events);
    distillValue = required ? 'required' : 'skipped_clean';
    if (required) promptPath = writeDistillPrompt(slugDir, opts.slug, runId, env, err);
  }

  // prepare + required + done → 不收口：编排者 spawn 蒸馏后带 --distill=done 回来（中断由 finish-completeness 断言兜）
  if (status === 'done' && distillMode === 'prepare' && distillValue === 'required') {
    err.write(`finish: distill required → prompt 落 ${promptPath}（socai-batch 不 spawn，编排者蒸馏后 --distill=done 收口）\n`);
    writeJson(out, {
      next: 'distill',
      distill: 'required',
      prompt: promptPath,
      jsonl: path.join(logRoot(env), 'runs', `${runId}.jsonl`),
      run_id: runId,
      carry_open: carry.open.length,
      unreviewed: carry.unreviewed.length,
      attempts_total: attemptsTotal,
      features_total: featuresTotal,
      features_passed: featuresPassed,
    });
    return 0;
  }

  const assertions = lessonAssertions(env, runId, events, featuresTotal);
  const finalPayload = {
    ...userJson,
    ...(opts.reason ? { reason: opts.reason } : {}),
    distill: distillValue,
    carry_open: carry.open.length,
    attempts_total: attemptsTotal,
    features_total: featuresTotal,
    features_passed: featuresPassed,
    unreviewed: carry.unreviewed.length,
    lesson_assertions: assertions,
    ...(distillDetail ? { distill_detail: distillDetail } : {}),
  };

  // 最终收口：run-log.sh finish（其守卫兜底：done 红 gate 未清 / --json 缺 distill → exit 1）
  const runLog = resolveRuntime('run-log.sh', cwd, env);
  if (!runLog) {
    err.write('finish: run-log.sh 不可用，run_finish 事件未记\n');
    return 1;
  }
  const r = spawnSync('bash', [runLog, 'finish', '--slug', opts.slug, '--status', status, '--json', JSON.stringify(finalPayload)], {
    cwd, encoding: 'utf8', env,
  });
  if (r.status !== 0) {
    err.write(`finish: run-log finish 被拒（exit ${r.status}）: ${(r.stderr || '').trim()}\n`);
    return 1;
  }

  err.write(`finish ${opts.slug}: status=${status} distill=${distillValue} carry_open=${carry.open.length} features=${featuresPassed}/${featuresTotal} run=${runId}\n`);
  for (const a of assertions) {
    if (!a.ok) err.write(`  ⚠️ lesson 断言违规 ${a.id}: ${(a.violations || []).join('; ')}\n`);
  }
  writeJson(out, {
    next: 'finish',
    status,
    distill: distillValue,
    run_id: runId,
    ...(drift.count > 0 ? { events_drift: drift.count } : {}),
    carry_open: carry.open.length,
    unreviewed: carry.unreviewed.length,
    attempts_total: attemptsTotal,
    features_total: featuresTotal,
    features_passed: featuresPassed,
    lesson_assertions: assertions,
    ...(promptPath ? { prompt: promptPath } : {}),
    ...(opts.reason ? { reason: opts.reason } : {}),
  });
  return 0;
}

// ---------- plan-revise / resume / anchor：修订封装 + 烂尾恢复 + 目标锚定 ----------

/** plan-revise 每 feature 封顶（whitelist 红的合法出路不能是无限循环入口——超限 exit 1 拒改）。 */
const PLAN_REVISE_CAP = 2;

/**
 * plan-revise（复盘 P1-9）：一条命令完成 plan 修订——此前 14 次「jq 改两份 JSON + 重派生 orig +
 * validator + 事件」全手拼，whitelist/spec_sync 预估不足返工占 gate 失败 9/24。
 * 安全序：读 → 封顶校验 → 改 → validateFeatureList(initial:false) → 全绿才落盘
 * （list + orig 同步重快照，I8）→ plan_revise 事件。校验失败 exit 1 不写（不留半改状态）。
 * stdout：单行 JSON {ok, feature, whitelist, spec_sync, orig_resnapshotted, revised}。
 */
export function runPlanRevise(opts, { env, out, err }) {
  if (!opts.slug || !opts.feature) {
    err.write(`${USAGE}\nplan-revise: 缺 --slug / --feature\n`);
    return 2;
  }
  const whitelistAdds = typeof opts.whitelist === 'string'
    ? opts.whitelist.split(',').map((x) => x.trim()).filter(Boolean)
    : [];
  const exemptToken = typeof opts['spec-sync-exempt'] === 'string' ? opts['spec-sync-exempt'].trim() : '';
  if (whitelistAdds.length === 0 && !exemptToken) {
    err.write(`${USAGE}\nplan-revise: 至少给 --whitelist "f1,f2" 或 --spec-sync-exempt <token> 之一\n`);
    return 2;
  }
  const cwd = path.resolve(opts.cwd || process.cwd());
  const dir = path.join(cwd, '.socai', opts.slug);
  const flPath = path.join(dir, 'feature_list.json');
  const origPath = path.join(dir, 'feature_list.orig.json');
  if (!existsSync(flPath)) {
    err.write(`plan-revise: 无 ${flPath}（先跑 initializer 产 feature_list）\n`);
    return 2;
  }
  let data;
  try {
    data = JSON.parse(readFileSync(flPath, 'utf-8'));
  } catch (e) {
    err.write(`plan-revise: feature_list.json 不是合法 JSON: ${e.message}\n`);
    return 2;
  }
  const entry = Array.isArray(data) ? data.find((e) => e && e.id === opts.feature) : null;
  if (!entry) {
    err.write(`plan-revise: feature ${opts.feature} 不在 feature_list.json\n`);
    return 2;
  }

  // 封顶（读真源 = jsonl，照 countFixerEvents）：超限先于一切落盘/事件，不给无限修订循环留合法入口
  const prior = countPlanReviseEvents(env, opts.slug, opts.feature);
  if (prior >= PLAN_REVISE_CAP) {
    err.write(`plan-revise: PLAN_REVISE_EXHAUSTED:${opts.feature}（本 run 已 ${prior} 次，每 feature ≤${PLAN_REVISE_CAP} 次）\n`);
    return 1;
  }

  // change from→to：改前快照（脱引用），落事件用
  const whitelistFrom = Array.isArray(entry.whitelist) ? [...entry.whitelist] : null;
  const specSyncFrom = entry.spec_sync ? structuredClone(entry.spec_sync) : null;

  const revised = {};
  if (whitelistAdds.length > 0) {
    const cur = Array.isArray(entry.whitelist) ? entry.whitelist : [];
    const merged = [...cur];
    for (const f of whitelistAdds) if (!merged.includes(f)) merged.push(f);
    entry.whitelist = merged;
    revised.whitelist_added = whitelistAdds.filter((f) => !cur.includes(f));
  }
  if (exemptToken) {
    entry.spec_sync = { exempt: exemptToken };
    revised.spec_sync = { exempt: exemptToken };
  }

  // 校验全绿才落盘（改完的整表必须仍合法——中途坏表会让 plan-next/verify 拒跑）
  const v = validateFeatureList(data, { initial: false });
  for (const msg of v.errors) err.write(`error: ${msg}\n`);
  for (const msg of v.warnings) err.write(`warning: ${msg}\n`);
  if (!v.ok) {
    err.write(`plan-revise: 修订后校验失败（errors=${v.errors.length}），未落盘\n`);
    return 1;
  }
  try {
    mkdirSync(dir, { recursive: true });
    writeFileSync(flPath, `${JSON.stringify(data, null, 2)}\n`);
    // I8：任何 entry 改动必须重新快照 orig——current/orig 同步改，tamper 对照保持绿
    writeFileSync(origPath, `${JSON.stringify(data, null, 2)}\n`);
  } catch (e) {
    err.write(`plan-revise: 落盘失败: ${e.message}\n`);
    return 1;
  }
  logEvent('plan_revise', {
    schema: 2, origin: 'batch', feature: opts.feature, revised,
    change: {
      whitelist: { from: whitelistFrom, to: Array.isArray(entry.whitelist) ? [...entry.whitelist] : null },
      spec_sync: { from: specSyncFrom, to: entry.spec_sync ? structuredClone(entry.spec_sync) : null },
    },
  }, { slug: opts.slug, batch: opts.batch, cwd, env, err });
  mirrorProgress(dir, `plan-revise ${opts.feature} ${JSON.stringify(revised)}`, err);
  writeJson(out, {
    ok: true, feature: opts.feature,
    whitelist: entry.whitelist || null,
    spec_sync: entry.spec_sync || null,
    orig_resnapshotted: true,
    revised,
  });
  return 0;
}

/** slug 目录（resume/anchor/plan-revise 共用；plan-revise 提前用了，抽出来防三处漂移）。 */
function slugDirOf(cwd, slug) {
  return path.join(cwd, '.socai', slug);
}

/** slug 合法格式——与 run-log.sh slug_ok 同款正则（runRun 写盘前校验用它，防两处漂移）。 */
const SLUG_OK = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,80}$/;

/** 从 00-master.md 抽指定小节（目标/非目标/Invariants）正文，cap maxLines；缺文件/缺节 → null。 */
function masterSection(dir, headingRe, maxLines = 4) {
  try {
    const text = readFileSync(path.join(dir, '00-master.md'), 'utf-8');
    const lines = text.split('\n');
    const start = lines.findIndex((l) => /^#{1,3}\s/.test(l) && headingRe.test(l));
    if (start < 0) return null;
    const body = [];
    for (let i = start + 1; i < lines.length && body.length < maxLines; i += 1) {
      if (/^#{1,3}\s/.test(lines[i])) break;
      if (lines[i].trim()) body.push(lines[i].trim());
    }
    return body.length ? body : null;
  } catch {
    return null;
  }
}

/**
 * resume（复盘 P3 / 100x 路线 P3）：烂尾恢复状态卡，≤40 行，只读（44% run 无 finish——
 * 每个都是已烧 token 的 100% 浪费；此前靠 progress.md 自由文本 + 人肉对账）。
 * 源：run jsonl（run_start / 最后 gate / fixer 计数）+ feature_list.json（passes/next）
 * + progress.md（batch_base）+ carry.md（open/defer）。stdout 人读卡（文本，非 JSON）。
 */
export function runResume(opts, { env, out, err }) {
  if (!opts.slug) {
    err.write(`${USAGE}\nresume: 缺 --slug\n`);
    return 2;
  }
  const cwd = path.resolve(opts.cwd || process.cwd());
  const dir = slugDirOf(cwd, opts.slug);
  if (!existsSync(dir)) {
    err.write(`${USAGE}\nresume: .socai/${opts.slug}/ 不存在（无此 run 可恢复）\n`);
    return 2;
  }
  const lines = [];
  const runId = readRunId(env, opts.slug);
  const events = runId ? (readEvents(env, opts.slug) || []) : [];
  lines.push(`# resume ${opts.slug}${runId ? ` — ${runId}` : '（无活跃 run 指针，读 .socai 脚手架）'}`);
  const start = events.find((e) => e.type === 'run_start');
  if (start) {
    lines.push(`goal: ${start.goal || '(未记)'}`);
    lines.push(`mode=${start.mode || '?'} baseline=${start.baseline || '?'} merge=${start.merge || '?'} executor=${start.executor || '?'} host=${start.host || '?'}`);
  }
  const lastGate = [...events].reverse().find((e) => e.type === 'gate');
  if (lastGate) {
    lines.push(`last gate: feature=${lastGate.feature ?? '?'} next=${lastGate.next ?? '?'}${lastGate.reason ? ` reason=${lastGate.reason}` : ''}`);
  }
  const gateFix = countFixerEvents(env, opts.slug, null, 'gate', cwd);
  const reviewFix = countFixerEvents(env, opts.slug, null, 'review', cwd);
  if (gateFix || reviewFix) lines.push(`fixer: gate 类 ${gateFix} 轮 / review 类 ${reviewFix} 轮（各自 cap ${FIXER_CAP}）`);
  const reviews = events.filter((e) => e.type === 'review' && e.verdict);
  if (reviews.length) lines.push(`review: ${reviews.length} 条 verdict，最后 ${reviews[reviews.length - 1].verdict}`);

  const flPath = path.join(dir, 'feature_list.json');
  if (existsSync(flPath)) {
    try {
      const data = JSON.parse(readFileSync(flPath, 'utf-8'));
      const passed = data.filter((e) => e.passes === true);
      const next = selectNextEntry(data);
      lines.push(`features: ${passed.length}/${data.length} passed · next=${next ? next.id : 'none'}`);
      const pending = data.filter((e) => !e.passes).slice(0, 8).map((e) => e.id);
      if (pending.length) lines.push(`pending: ${pending.join(', ')}${data.filter((e) => !e.passes).length > 8 ? ' …' : ''}`);
    } catch (e) {
      lines.push(`features: feature_list.json 解析失败（${e.message}）`);
    }
    lines.push('恢复动作：编排者读 progress.md 对齐叙事 → plan-next 续跑；carry open ≠ 0 → 收尾前 sweep 清零');
  } else {
    // C5：Markdown 批次表退路已删（债 #1 已还）——旧格式 run 给迁移四步，不再假称能续跑。
    lines.push('features: 无 feature_list.json');
    lines.push('⚠️ Markdown 批次表退路已删（债 #1 已还）：本 run 是旧格式。转 JSON：按 B1 schema（_runtime/feature-list.mjs 顶部注释）把 progress.md 批次表翻成 .socai/<slug>/feature_list.json → node $SOCAI_HOME/runtime/feature-list.mjs 校验 → socai-batch doctor --slug <slug> 确认 → 再 resume。');
    lines.push('恢复动作：编排者读 progress.md 对齐叙事；carry open ≠ 0 → 收尾前 sweep 清零');
  }
  const carry = carryStats(path.join(dir, 'carry.md'));
  if (carry.exists && (carry.open.length || carry.deferred || carry.unreviewed.length)) {
    lines.push(`carry: open ${carry.open.length} / defer ${carry.deferred} / ⚠️ ${carry.unreviewed.length}`);
  }
  try {
    const prog = readFileSync(path.join(dir, 'progress.md'), 'utf-8').split('\n').filter((l) => l.includes('batch_base='));
    if (prog.length) lines.push(`batch_base: ${prog[prog.length - 1].trim().replace(/^.*?batch_base=/, '').split(/\s/)[0]}（progress.md 最后一条）`);
  } catch { /* 无 progress.md 静默 */ }
  for (const l of lines.slice(0, 40)) out.write(`${l}\n`);
  return 0;
}

/**
 * anchor（100x 路线 P3）：每批边界机械输出 ≤20 行 goal/非目标/invariants 锚定卡——
 * 编排者 context 压缩后只剩 progress.md，goal 锚不在场 = 长任务漂移的温床。~200 token/批。
 * 源：run_start.goal + 00-master.md 小节 + feature_list 进度。只读。
 */
export function runAnchor(opts, { env, out, err }) {
  if (!opts.slug) {
    err.write(`${USAGE}\nanchor: 缺 --slug\n`);
    return 2;
  }
  const cwd = path.resolve(opts.cwd || process.cwd());
  const dir = slugDirOf(cwd, opts.slug);
  if (!existsSync(dir)) {
    err.write(`${USAGE}\nanchor: .socai/${opts.slug}/ 不存在（无此 run 可锚定）\n`);
    return 2;
  }
  const lines = [`# anchor ${opts.slug}`];
  const events = (() => { try { return readEvents(env, opts.slug) || []; } catch { return []; } })();
  const start = events.find((e) => e.type === 'run_start');
  lines.push(`goal: ${start && start.goal ? start.goal : '(run_start 无 goal——以 00-master 为准)'}`);
  const nonGoals = masterSection(dir, /非目标|non-?goals?/i);
  if (nonGoals) lines.push('非目标:', ...nonGoals.map((l) => `  ${l}`));
  const inv = masterSection(dir, /invariants?|不变量/i);
  if (inv) lines.push('Invariants:', ...inv.map((l) => `  ${l}`));
  const flPath = path.join(dir, 'feature_list.json');
  if (existsSync(flPath)) {
    try {
      const data = JSON.parse(readFileSync(flPath, 'utf-8'));
      const next = selectNextEntry(data);
      lines.push(`progress: ${data.filter((e) => e.passes === true).length}/${data.length} · next=${next ? next.id : 'none'}`);
    } catch { /* 坏表静默——resume 会报 */ }
  }
  for (const l of lines.slice(0, 20)) out.write(`${l}\n`);
  return 0;
}

/**
 * doctor（五件套六检查）：对 `.socai/<slug>/` 做只读体检，编排者开工/收口前跑一遍。
 *   1 五件套存在（逐个查）→ DOCTOR_MISSING:<文件名>
 *   2 feature_list.json 过 validateFeatureList({initial:false}) → DOCTOR_INVALID_LIST（detail 列 errors 前 3 条）
 *   3 orig vs 当前 list 过 tamperDiff（本就忽略 passes|commit）非空 → DOCTOR_TAMPERED
 *   4 init.sh 可执行（任一 x 位）→ DOCTOR_INIT_NOT_EXEC
 *   5 repo-notes.md ≤150 行（对齐 executor.md 契约；≤60 行为软性建议）→ DOCTOR_REPO_NOTES_TOO_LONG:<实际行数>
 *   6 00-master.md 禁批次表（(/^\|\s*(批次|[Bb]atch)\s*\|/ 命中——首列恰是「批次/Batch」才算表头，
 *     '| Batch size | 32 |' 这类参数表首列是「Batch size」不命中）→ DOCTOR_MASTER_HAS_BATCH_TABLE
 * stdout 恒单行 JSON { ok, issues:[{code,file,detail}] }；ok=false → exit 1。
 * 只读：不写文件 / 不记 run-log / 不 spawn；缺 --slug 或目录不存在 → exit 2（stderr 用法）。
 */
export function runDoctor(opts, { env, out, err }) {
  if (!opts.slug) {
    err.write(`${USAGE}\ndoctor: 缺 --slug\n`);
    return 2;
  }
  const cwd = path.resolve(opts.cwd || process.cwd());
  const dir = slugDirOf(cwd, opts.slug);
  if (!existsSync(dir)) {
    err.write(`${USAGE}\ndoctor: .socai/${opts.slug}/ 不存在\n`);
    return 2;
  }
  const issues = doctorIssues(opts.slug, cwd, env);
  writeJson(out, { ok: issues.length === 0, issues });
  return issues.length === 0 ? 0 : 1;
}

/**
 * doctor 六检查纯函数化（run-init：脚本化编排初始化段复用；runDoctor 的行为不变）。
 * 只读不写盘 / 不记 run-log / 不 spawn；返回 issues 数组（空数组 = 全绿）。
 * 缺 --slug / 目录不存在是用法错，归调用方处置（runDoctor exit 2；run 步骤 A 已保证目录存在）。
 */
function doctorIssues(slug, cwd, env) {
  void env; // 六检查全是盘上只读，不读 run-log / SOCAI_HOME
  const dir = slugDirOf(cwd, slug);
  const issues = [];
  const FIVE = ['feature_list.json', 'feature_list.orig.json', 'init.sh', 'repo-notes.md', '00-master.md'];
  const present = new Map(FIVE.map((f) => [f, existsSync(path.join(dir, f))]));
  for (const f of FIVE) {
    if (!present.get(f)) issues.push({ code: `DOCTOR_MISSING:${f}`, file: f, detail: '五件套缺文件' });
  }

  // 检查 2：当前 list 过契约门；orig 损坏同归此类（tamper 没基准，检查 3 跳过）
  const readList = (name) => {
    if (!present.get(name)) return undefined;
    try {
      return JSON.parse(readFileSync(path.join(dir, name), 'utf-8'));
    } catch (e) {
      issues.push({ code: 'DOCTOR_INVALID_LIST', file: name, detail: `不是合法 JSON: ${e.message}` });
      return undefined;
    }
  };
  const cur = readList('feature_list.json');
  if (cur !== undefined) {
    const v = validateFeatureList(cur, { initial: false });
    if (v.errors.length) {
      issues.push({ code: 'DOCTOR_INVALID_LIST', file: 'feature_list.json', detail: v.errors.slice(0, 3).join('; ') });
    }
  }
  // 检查 3：tamper（orig 缺失已被检查 1 抓，此处跳过）
  const orig = readList('feature_list.orig.json');
  if (cur !== undefined && orig !== undefined) {
    const diff = tamperDiff(cur, orig);
    if (diff.length) {
      issues.push({ code: 'DOCTOR_TAMPERED', file: 'feature_list.json', detail: diff.slice(0, 3).join('; ') });
    }
  }

  // 检查 4：init.sh 任一 x 位
  if (present.get('init.sh')) {
    const mode = statSync(path.join(dir, 'init.sh')).mode;
    if (!(mode & 0o111)) {
      issues.push({ code: 'DOCTOR_INIT_NOT_EXEC', file: 'init.sh', detail: `mode ${(mode & 0o777).toString(8)} 无 x 位` });
    }
  }
  // 检查 5：repo-notes.md ≤150 行（对齐 executor.md「>150 行先压缩最旧」契约；≤60 行为软性建议）
  if (present.get('repo-notes.md')) {
    const lines = readFileSync(path.join(dir, 'repo-notes.md'), 'utf-8').split('\n');
    if (lines[lines.length - 1] === '') lines.pop();
    if (lines.length > 150) {
      issues.push({ code: `DOCTOR_REPO_NOTES_TOO_LONG:${lines.length}`, file: 'repo-notes.md', detail: `超 150 行上限（实际 ${lines.length}；≤60 行为软性建议）` });
    }
  }
  // 检查 6：00-master.md 是目标锚不是进度账——批次表只许进 progress.md。
  // 首列须恰是「批次/Batch」单元格（尾随 \s*\|）：'| Batch size | 32 |' 的首列是「Batch size」（参数表），不命中。
  if (present.get('00-master.md')) {
    const hit = readFileSync(path.join(dir, '00-master.md'), 'utf-8')
      .split('\n')
      .find((l) => /^\|\s*(批次|[Bb]atch)\s*\|/.test(l));
    if (hit) {
      issues.push({ code: 'DOCTOR_MASTER_HAS_BATCH_TABLE', file: '00-master.md', detail: `批次表混入 master（进度账归 progress.md）: ${hit.trim().slice(0, 40)}` });
    }
  }

  return issues;
}

// ---------- run：脚本化编排初始化段（run-init；不 spawn / 不 verify——归后续 run-loop entry） ----------

/** --from 拷贝清单（script-run 五件套；orig 由 feature_list.json 字节副本另出）。 */
const RUN_COPY_FILES = ['00-master.md', 'feature_list.json', 'init.sh', 'repo-notes.md', 'run.json'];

/**
 * run 配置合成：`.socai/<slug>/run.json`（schema：goal / mode / baseline / merge / executor{backend,model} /
 * reviewer{backend,model} / parallel / wave_cmd / review_waves，全部可选）+ flag 覆盖（goal/mode/parallel）。
 * baseline 无 flag，json-only；缺省口径 clean-cut（脏树拒绝，最保守）。
 */
function mergeRunConfig(runJson, opts) {
  const j = runJson && typeof runJson === 'object' && !Array.isArray(runJson) ? runJson : {};
  const num = (v) => {
    if (v === undefined || v === null || v === '') return undefined;
    const n = Number(v);
    return Number.isFinite(n) && n >= 0 ? n : undefined;
  };
  return {
    goal: opts.goal || j.goal,
    mode: opts.mode || j.mode,
    baseline: j.baseline,
    merge: j.merge,
    parallel: num(opts.parallel) ?? num(j.parallel) ?? 1,
    maxWaves: num(opts['max-waves']) ?? num(j.max_waves) ?? 0,
    waveCmd: j.wave_cmd,
    reviewWaves: Array.isArray(j.review_waves) ? j.review_waves : undefined,
  };
}

/** 工作树脏路径（git status --porcelain，排除 .socai/——编排账本不算脏）。 */
function dirtyPaths(cwd, env) {
  const st = git(['status', '--porcelain'], cwd, env);
  if (st.status !== 0) return [];
  return (st.stdout || '')
    .split('\n')
    .filter(Boolean)
    .map((l) => l.slice(3).trim())
    .filter((p) => p && !p.startsWith('.socai/'));
}

/** 上次 run STOP/中断留下的 worktree 清理：只清「已无分支」的——STOP 留证的不动（分支还在）。
 * 先 git worktree prune 清 admin 残档（目录已删的注册项）；盘上还在但分支被删的目录 rm 掉再 prune。 */
function pruneOrphanWorktrees(repo, slug, env) {
  const wtRoot = path.join(repo, '.socai', slug, 'wt');
  if (!existsSync(wtRoot)) return;
  spawnSync('git', ['worktree', 'prune'], { cwd: repo, encoding: 'utf8' });
  let items = [];
  try {
    items = listWorktrees(repo);
  } catch {
    return;
  }
  let dirty = false;
  const realWtRoot = realpathSync(wtRoot); // git 输出真实路径（macOS /var → /private/var），前缀比对须同一 realpath
  for (const w of items) {
    let rel = null;
    try {
      rel = path.relative(realWtRoot, realpathSync(w.path));
    } catch {
      rel = null; // 目录已被删 → admin 残档，prune 兜底
    }
    if (rel === null || !rel || rel.startsWith('..') || path.isAbsolute(rel)) continue; // 只看 .socai/<slug>/wt/ 下
    if (w.branch
      && spawnSync('git', ['rev-parse', '--verify', '--quiet', `refs/heads/${w.branch}`], { cwd: repo, encoding: 'utf8' }).status === 0) {
      continue; // 分支还在 = STOP 留证，不动
    }
    rmSync(w.path, { recursive: true, force: true });
    dirty = true;
  }
  if (dirty) spawnSync('git', ['worktree', 'prune'], { cwd: repo, encoding: 'utf8' });
}

/**
 * run（run-init + run-loop-parallel）：把「编排者跑命令读 next」的初始化段与波循环（波内并行 spawn）
 * 脚本化——
 *   A --from：目标 feature_list.json 不存在且给了 --from → 拷五件套到 .socai/<slug>/（任一缺失 exit 2 点名）
 *     + feature_list.orig.json 字节副本 + init.sh chmod +x；目标 list 已存在 → 整段跳过（重跑不覆盖）。
 *   B doctor：复用 doctorIssues 六检查，issues 非空 → stderr 列 issues、exit 2。
 *   C run-log start：读 run.json（flag 覆盖），缺 goal → exit 2；current/<slug> 无指针 → run-log.sh start
 *     --slug --goal --mode --baseline --merge --executor <backend/model> --host script --target-repo <cwd>，
 *     随后 snapshot-plans --slug --from .socai/<slug>（快照失败 warn 不阻塞）；已有指针 → 不重复 start。
 *   D 分支 socai/<slug>：不在其上才动；切前脏树按 baseline——reuse-head 照切 / wip-anchor-then-branch 先
 *     `git commit -am 'wip(anchor): <slug>'` 再切 / 其余（含缺省 clean-cut）→ exit 1 列脏路径；merge 收口由人。
 *   E --dry-run：selectReadySet(entries, {max: parallel}) → stdout 单行 {next:[ids],remaining,waves:"preview"}，
 *     不 start / 不切分支 / 零模型调用（hooks.runAgent 恒不被调），exit 0。
 *   --init-only：A–D 跑完 stdout 单行 init JSON（--json 的 phase:"init" 形状）exit 0，不进波循环。
 *   F 波循环（run-loop-parallel：波内 ready-set 并行 spawn，波末按数组序串行 merge；--parallel 1 走同一
 *     条路径单元素退化为串行）：启动先清「已无分支」的残留 worktree；每波重读 feature_list.json
 *     （passes/commit 真源在盘上）→ selectReadySet → 波头 batch_base=HEAD + progress.md 追加 wave 行；
 *     f1–f6 波内全部 entry 同时发起（Promise.all，各自 worktree/prompt/spawn）：f1 setupWorktree
 *     (batch_base) → f1.5 init.sh/repo-notes 拷进 worktree（B1：worktree 无 .socai，executor 开工仪式
 *     不落空）→ f2 buildSpawnPrompt 落盘（branch=per-entry worktree 分支 + ledger 行指主仓，B1）→
 *     f3 spawnFeature（INFRA 波内累计，≥2 STOP）→ f4 runVerify（账本 cwd=主仓，git/gate repo=worktree）
 *     读 stdout next → f5 next=fixer 双通道计数 ≤3 轮换 fixer prompt 重验 → f6 next=review 占位照走；
 *     任一 entry STOP 不中途杀——等本波其余全部跑完再整体 STOP。f7–f8 串行、按 ready-set 数组序：
 *     f7 cherry-pick（patch 已在 HEAD → skip pick 走验收；冲突 → rewindEntry 翻回 passes:false +
 *     MERGE_CONFLICT STOP，worktree 留证）+ merge 事件 + teardown → f8 entry.artifact → check-artifact
 *     （红 → rewindEntry + artifact_failed STOP）。B2：STOP 翻回保重试，finish NOT_MERGED 兜底假 done。
 *     波末 checkpoint 两道（cherry-pick 全部完成后、下一波 / 状态卡前）：wave_cmd 全量门（bash -c 于主仓，
 *     非 0 → STOP WAVE_GATE_FAILED:<n> + stderr 尾部 ≤20 行，cherry-pick 不回滚）→ review_waves 含 n →
 *     reviewFeature（占位 entry wave-<n>，verdict 落 .review/wave-<n>.json；blocker → STOP
 *     REVIEW_CHECKPOINT:<n>，无 blocker → review 事件继续，ok:false/infra → warn+infra 事件继续——不是门）。
 *   L 停点：波末 --max-waves 到 → stdout 状态卡 exit 0；readySet 空 → runFinish done（distill 要求则
 *     打印 distill required 后 exit 0；finish 拒绝透传 exit 1）；其余 STOP 一律 stdout 单行
 *     {next:"STOP",reason,feature} + exit 1，worktree 不清。
 * 退出码：0 完成 / 1 前置拒绝、git·run-log 失败与循环 STOP / 2 用法错与 doctor 红。--json → stdout
 * 首行 {ok,phase:"init",branch,run_id,next,remaining,parallel,max_waves,wave_cmd?,review_waves?}；
 * 缺省人读行走 stderr。
 */
export async function runRun(opts, { env, out, err, hooks = {} }) {
  if (!opts.slug) {
    err.write(`${USAGE}\nrun: 缺 --slug\n`);
    return 2;
  }
  // slug 在进 path.join/mkdir/copy/分支名 之前校验（run-log.sh slug_ok 同款）——
  // `..`/`a/b` 这类不合规 slug 会把 --from 内容写散到目录树外或留半成品，写盘在前、校验在后等于没校验。
  if (!SLUG_OK.test(opts.slug)) {
    err.write(`${USAGE}\nrun: 非法 --slug '${opts.slug}'——须匹配 ${SLUG_OK.source}（字母/数字开头，仅字母数字._-，≤81 字符）\n`);
    return 2;
  }
  const cwd = path.resolve(opts.cwd || process.cwd());
  const dir = slugDirOf(cwd, opts.slug);
  const dryRun = opts['dry-run'] === true || opts.dryRun === true;

  // 步骤 A：--from 拷五件套（幂等——目标 list 已存在即整段跳过）
  if (!existsSync(path.join(dir, 'feature_list.json'))) {
    if (!opts.from) {
      err.write(`${USAGE}\nrun: .socai/${opts.slug}/feature_list.json 不存在且未给 --from\n`);
      return 2;
    }
    const from = path.resolve(opts.from);
    const missing = RUN_COPY_FILES.filter((f) => !existsSync(path.join(from, f)));
    if (missing.length > 0) {
      err.write(`run: --from 缺文件: ${missing.join(', ')}\n`);
      return 2;
    }
    mkdirSync(dir, { recursive: true });
    for (const f of RUN_COPY_FILES) copyFileSync(path.join(from, f), path.join(dir, f));
    copyFileSync(path.join(from, 'feature_list.json'), path.join(dir, 'feature_list.orig.json'));
    chmodSync(path.join(dir, 'init.sh'), 0o755);
  }

  // 步骤 B：doctor 六检查（复用 runDoctor 同款逻辑；红 → exit 2）
  const issues = doctorIssues(opts.slug, cwd, env);
  if (issues.length > 0) {
    for (const i of issues) err.write(`run: doctor 红 ${i.code}${i.detail ? ` — ${i.detail}` : ''}\n`);
    return 2;
  }

  // run.json + flag → 配置（doctor 已验 list 合法，此处解析不设防）
  const entries = JSON.parse(readFileSync(path.join(dir, 'feature_list.json'), 'utf-8'));
  let runJson;
  try {
    runJson = JSON.parse(readFileSync(path.join(dir, 'run.json'), 'utf-8'));
  } catch {
    runJson = undefined; // 缺/坏 run.json → 全部走缺省（goal 由 --flag 补）
  }
  const cfg = mergeRunConfig(runJson, opts);
  if (cfg.mode && cfg.mode !== 'auto' && cfg.mode !== 'attended') {
    err.write(`${USAGE}\nrun: --mode 只认 auto|attended，得到 ${cfg.mode}\n`);
    return 2;
  }
  const remaining = entries.filter((e) => e.passes === false).length;

  // 步骤 E：--dry-run 只读预览（在 start/分支 之前短路——零副作用是 dry-run 的本体承诺）
  if (dryRun) {
    const set = selectReadySet(entries, { max: cfg.parallel });
    writeJson(out, { next: set.map((e) => e.id), remaining, waves: 'preview' });
    return 0;
  }

  // 步骤 C：run-log start（goal 缺一不可：flag 覆盖 run.json）
  if (!cfg.goal) {
    err.write(`${USAGE}\nrun: 缺 --goal（flag 或 run.json.goal）\n`);
    return 2;
  }
  const currentPtr = path.join(logRoot(env), 'current', opts.slug);
  let runId = '';
  if (existsSync(currentPtr)) {
    try {
      runId = readFileSync(currentPtr, 'utf-8').trim();
    } catch (e) {
      err.write(`run: 读 current/${opts.slug} 指针失败（${e.code || e.message}）——手动清理后重试\n`);
      return 1;
    }
  }
  if (!runId) {
    const runLog = resolveRuntime('run-log.sh', cwd, env);
    if (!runLog) {
      err.write('run: run-log.sh 不可用（$SOCAI_HOME/runtime 与仓内副本都缺），run_start 未记\n');
      return 1;
    }
    const role = (r) => (r && r.backend ? `${r.backend}${r.model ? `/${r.model}` : ''}` : undefined);
    // run_start 记解析后真路由（config/env/run.json 四层解析结果），run.json 原文由 snapshot-plans 留档
    const execRoute = loadRunRouting('executor', { env, cwd, runJson });
    const revRoute = loadRunRouting('reviewer', { env, cwd, runJson });
    const args = ['start', '--slug', opts.slug, '--goal', cfg.goal, '--host', 'script', '--target-repo', cwd];
    if (cfg.mode) args.push('--mode', cfg.mode);
    if (cfg.baseline) args.push('--baseline', cfg.baseline);
    if (cfg.merge) args.push('--merge', cfg.merge);
    if (role(execRoute)) args.push('--executor', role(execRoute));
    if (role(revRoute)) args.push('--reviewer', role(revRoute));
    const r = spawnSync('bash', [runLog, ...args], { cwd, encoding: 'utf8', env });
    if (r.status !== 0) {
      err.write(`run: run-log start 失败（exit ${r.status}）: ${(r.stderr || '').trim()}\n`);
      return 1;
    }
    runId = (r.stdout || '').trim();
    const snap = spawnSync('bash', [runLog, 'snapshot-plans', '--slug', opts.slug, '--from', dir], { cwd, encoding: 'utf8', env });
    if (snap.status !== 0) err.write(`⚠️ run: snapshot-plans 失败（exit ${snap.status}）——不阻塞初始化\n`);
  }

  // 步骤 D：分支 socai/<slug>（已在其上 → 整段跳过；merge 不在本步处理——收口由人）
  const branch = `socai/${opts.slug}`;
  const cur = git(['rev-parse', '--abbrev-ref', 'HEAD'], cwd, env);
  if (cur.status !== 0) {
    err.write(`run: git rev-parse 失败: ${(cur.stderr || '').trim()}\n`);
    return 1;
  }
  if ((cur.stdout || '').trim() !== branch) {
    const dirty = dirtyPaths(cwd, env);
    if (dirty.length > 0) {
      if (cfg.baseline === 'reuse-head') {
        err.write(`run: baseline=reuse-head——脏树 ${dirty.length} 个路径照旧带进 ${branch}\n`);
      } else if (cfg.baseline === 'wip-anchor-then-branch') {
        const c = git(['commit', '-am', `wip(anchor): ${opts.slug}`], cwd, env);
        if (c.status !== 0) {
          err.write(`run: wip anchor commit 失败（exit ${c.status}）: ${(c.stderr || '').trim()}\n`);
          return 1;
        }
      } else {
        err.write(`run: 工作树脏（${dirty.length} 个路径），先处理或改 baseline（baseline=${cfg.baseline || 'clean-cut'}）:\n`);
        for (const p of dirty.slice(0, TAIL_MAX)) err.write(`  ${p}\n`);
        return 1;
      }
    }
    const has = git(['rev-parse', '--verify', `refs/heads/${branch}`], cwd, env);
    const sw = has.status === 0
      ? git(['switch', branch], cwd, env)
      : git(['switch', '-c', branch], cwd, env);
    if (sw.status !== 0) {
      err.write(`run: git switch ${branch} 失败: ${(sw.stderr || '').trim()}\n`);
      return 1;
    }
  }

  const set = selectReadySet(entries, { max: cfg.parallel });
  const result = {
    ok: true,
    phase: 'init',
    slug: opts.slug,
    branch,
    run_id: runId,
    next: set.map((e) => e.id),
    remaining,
    parallel: cfg.parallel,
    max_waves: cfg.maxWaves,
  };
  if (cfg.waveCmd !== undefined) result.wave_cmd = cfg.waveCmd;
  if (cfg.reviewWaves !== undefined) result.review_waves = cfg.reviewWaves;
  // --init-only：A–D 跑完即出 init JSON exit 0，不进波循环（stdout 恒单行 JSON，同 --dry-run 口径）
  if (opts['init-only'] === true) {
    writeJson(out, result);
    return 0;
  }
  if (opts.json === true || opts.json === 'true') writeJson(out, result);
  else err.write(`run ${opts.slug}: init ok branch=${branch} run=${runId} ready=${result.next.length} remaining=${remaining}\n`);

  // ---------- 步骤 F：波循环（run-loop-parallel）。循环里不放判断：每波重读 feature_list.json
  // （executor 收工翻的是盘上文件），run 只消费 verify stdout 的 next 与四停点。
  const slugDir = path.join(cwd, '.socai', opts.slug);
  const flPath = path.join(slugDir, 'feature_list.json');
  const readList = () => JSON.parse(readFileSync(flPath, 'utf-8'));
  pruneOrphanWorktrees(cwd, opts.slug, env); // 上次 STOP/中断残留：分支已删的才清

  const stopExit = (reason, feature) => {
    writeJson(out, { next: 'STOP', reason, feature });
    err.write(`run STOP ${feature}: ${reason}\n  worktree 不清（.socai/${opts.slug}/wt/ 留证）；处置后重跑 run 续\n`);
    return 1;
  };

  // B2 翻回（保重试）：STOP 时 entry 若已被 executor 翻 passes:true，机械翻回 false + 清 commit——
  // 否则重跑被 selectReadySet 排除 → readySet 空 → finish done「未合入却 done」。只动 passes/commit
  // （I8 同款两字段）；与 flipEntry 同锁同原子写（并发读者不见半文件）；翻回失败不遮蔽原 STOP
  // reason（done 假 done 还有 finish NOT_MERGED 兜底）。
  const rewindEntry = (id) => {
    try {
      const release = acquireListLock(`${flPath}.lock`);
      try {
        const cur = readList();
        const me = Array.isArray(cur) ? cur.find((x) => x && x.id === id) : null;
        if (me && me.passes === true) {
          me.passes = false;
          delete me.commit;
          writeListAtomic(flPath, cur);
        }
      } finally {
        release();
      }
    } catch { /* 盘上 list 读不了/写不了/等锁超时 → 原样 STOP，兜底在 finish */ }
  };

  // f1–f6 单 entry 可并行段（run-loop-parallel）：worktree→prompt→spawn→verify→fixer 循环。
  // --parallel N 时波内全部 entry 的本段同时发起（Promise.all，各自 worktree/prompt/spawn）；
  // --parallel 1 单元素，与串行同一条代码路径。不改 runVerify/spawn 语义——并行只是编排面扇出。
  // 返回 {ok:true}（验证过、待 merge）| {infra:true}（spawn 失败一次，波内累计）| {stop:{reason,feature}}。
  // verify delta_base 同口径（fixer 轮 B2）：jsonl 里本 feature 上轮 review 事件 head——verify 只在
  // next:'review' 时算它（1671-1677），fixer 缩 diff 后 next:'next' 无输出，复审入口就在 run 侧自取。
  // head 与当前相同则不用（delta diff 会为空，与 verify 回落批基线全量审同口径）。
  const priorReviewHead = (id, head) => ((readEvents(env, opts.slug) || [])
    .filter((e) => e.type === 'review' && e.feature === id
      && typeof e.head === 'string' && e.head && e.head !== head)
    .pop() || {}).head;
  const stopOf = (entry) => (reason) => ({ stop: { reason, feature: entry.id } });
  const runEntrySpawn = async (entry, batchBase) => {
    const stop = stopOf(entry);
    // f1 worktree（base=波头 batch_base；INVALID_BASE 等 → STOP）
    let wt;
    try {
      wt = setupWorktree(cwd, opts.slug, entry.id, batchBase).worktree;
    } catch {
      return stop(`worktree_failed:${entry.id}`);
    }
    // f1.5 账本拷贝进 worktree（B1）：worktree 不带 .socai（gitignore 不 checkout）→ executor 开工
    // 仪式（跑 init.sh / 读 repo-notes）在 worktree cwd 会落空 → 开工即停 BLOCKER env。拷副本进去；
    // 正本仍在主仓 ledger（prompt 的 repo-notes 行指主仓绝对路径，追加才持久）。
    try {
      const wtLedger = path.join(wt, '.socai', opts.slug);
      mkdirSync(wtLedger, { recursive: true });
      for (const f of ['init.sh', 'repo-notes.md']) {
        const srcP = path.join(slugDir, f);
        if (existsSync(srcP)) {
          copyFileSync(srcP, path.join(wtLedger, f));
          if (f === 'init.sh') chmodSync(path.join(wtLedger, f), 0o755);
        }
      }
    } catch {
      return stop(`worktree_ledger_copy_failed:${entry.id}`);
    }
    // f2 spawn prompt（仓目录 = worktree——executor 在隔离分支干活；分支/账本契约按 worktree 流覆写）
    let promptPath = path.join(slugDir, `feature-${entry.id}.prompt.md`);
    writeFileSync(promptPath, buildSpawnPrompt(opts.slug, entry, {
      cwd: wt,
      branch: worktreeBranch(opts.slug, entry.id),
      ledgerDir: slugDir,
    }));
    // B2 复审记忆：上轮 review 判 blocker（next:fixer）→ 置位——fixer 缩 diff 后 verify next:'next'
    // 也不许逃复审（spec：blocker→fixer→delta 复审）。review 过（next）即复位。
    let reviewFixPending = false;
    for (;;) {
      // f3 spawn executor / fixer（throw 一律 INFRA——真假由计数与封顶兜，循环里不判读）
      try {
        await spawnFeature({ slug: opts.slug, entry, promptPath, worktree: wt, cwd, runJson, env, hooks });
      } catch {
        return { infra: true };
      }
      // f4 verify：账本面（.socai/<slug>/、事件、tamper）=主仓 cwd；git/gate 面=worktree repo
      const vout = [];
      const vcode = await runVerify(
        { slug: opts.slug, base: batchBase, feature: entry.id, cwd, repo: wt },
        { env, out: { write: (s) => vout.push(s) }, err },
      );
      if (vcode !== 0) return stop(`verify_exit:${vcode}`);
      const v = JSON.parse(vout.join(''));
      if (v.next === 'STOP') return stop(v.reason || 'verify_stop');
      if (v.next === 'fixer') {
        // f5 klass 双通道（P2-10）：attempt 真源 = decisions.log fixer 决策行，封顶 FIXER_CAP
        const klass = String(v.reason || '').startsWith('gate:') ? 'gate' : 'blocker';
        const attempt = countFixerEvents(env, opts.slug, entry.id, klass, cwd) + 1;
        if (attempt > FIXER_CAP) return stop(`fixer_exhausted:${klass}`);
        promptPath = path.join(slugDir, `fixer-${entry.id}.prompt.md`);
        writeFileSync(promptPath, buildFixerPrompt(opts.slug, entry, v, { attempt, cap: FIXER_CAP, cwd: wt, ledgerDir: slugDir }));
        continue; // 回 f4：fixer 产物再过一轮 verify（prompt 已换）
      }
      // f6 review 轮（run-loop-review-fixer）：verify 判 review（is-high-risk / diff>300 行）或
      // entry.risk==='high' 或上轮 review 判 blocker（reviewFixPending，B2：fixer 缩 diff 后 verify
      // next:'next' 也不许逃复审）→ reviewFeature（跨模型 diff-review，git 面=worktree、verdict 账本=主仓
      // cwd）→ runReviewDone 消费（blocker→fixer / unavailable→review_retry / 无 blocker→next）。run 不加
      // 判断：决策全部读 review-done stdout 的 next；reviewFeature ok:false（模型挂 / 围栏坏 / diff 失败）
      // 也照交 review-done——其已把 verdict 文件重写 unavailable 占位（B1 stale），unavailable 由 review-done
      // 判（I12：不计 infra_fails 不 STOP）。THEATER_RISK 只在 reviewFeature 内打 stderr，不阻塞。
      if (v.next === 'review' || entry.risk === 'high' || reviewFixPending) {
        // verify 只在 next:'review' 时算 delta_base（上轮 review head）；无上轮回落 base——
        // base 原样当 deltaBase 会让首审吃「接续审」假约束（reviewFeature 对 deltaBase 真值即加增量节），
        // 故 ===batchBase 归一为全量（与 verify「无 delta 回落批基线全量审」同口径）。
        // B2：fixer 缩 diff 后 verify next:'next' 无 delta_base 输出 → run 侧按 verify 同口径自取
        // 上轮 review 事件 head（无上轮 / head 同当前 → undefined = 全量审）。
        let deltaBase = v.delta_base && v.delta_base !== batchBase ? v.delta_base : undefined;
        if (!deltaBase) deltaBase = priorReviewHead(entry.id, git(['rev-parse', 'HEAD'], wt, env).stdout.trim());
        let rv = null;
        let rd = null;
        for (;;) {
          const head = git(['rev-parse', 'HEAD'], wt, env).stdout.trim();
          rv = await reviewFeature({ slug: opts.slug, entry, base: batchBase, head, deltaBase, repo: wt, ledgerCwd: cwd, runJson, env, hooks });
          const rdOut = [];
          const rdCode = runReviewDone({ slug: opts.slug, feature: entry.id, cwd, repo: wt }, { env, out: { write: (s) => rdOut.push(s) }, err });
          if (rdCode !== 0) return stop(`review_done_exit:${rdCode}`); // 兜底（validate/用法红）——防 review-done 裸崩出循环
          rd = JSON.parse(rdOut.join(''));
          if (rd.next !== 'review_retry') break;
          deltaBase = undefined; // reviewer 挂：不重 spawn executor，按 review-done 口径全量 base..HEAD 重审
        }
        if (rd.next === 'STOP') return stop(rd.reason || 'fixer_exhausted:review');
        if (rd.next === 'fixer') {
          // blocker → fixer prompt（attempt 真源 = blocker 类 fixer 事件，post-log 无 +1——review-done
          // 已先落本轮事件，其 reviewAttempts = 事件数恰为本轮轮号；封顶判在 review-done，run 不重复计数）
          // → 回 f3：spawn fixer → f4 verify →（gate 红走 f5 双通道 / 过了再进本段 delta 复审）。
          reviewFixPending = true; // B2：fixer 后无论 verify 口径如何（diff 缩回阈值内→next:next 也算）必须 delta 复审
          const attempt = countFixerEvents(env, opts.slug, entry.id, 'review', cwd);
          promptPath = path.join(slugDir, `fixer-${entry.id}.prompt.md`);
          writeFileSync(promptPath, buildFixerPrompt(opts.slug, entry, { reason: rd.reason, gates: [], review: rv.verdict }, { attempt, cap: FIXER_CAP, cwd: wt, ledgerDir: slugDir }));
          continue;
        }
        reviewFixPending = false; // review 过（next）→ 可合并
      }
      break; // 低风险不审（直接 merge）/ review 过（next）→ 可合并
    }
    return { ok: true };
  };

  // f7–f8 merge 段：串行、按 ready-set 数组序（cherry-pick 顺序确定，结果不随完成顺序漂移）。
  // 同波各 entry 的 worktree 同基于波头 batch_base、白名单互不交集——并行段不写主仓树，
  // merge 是唯一的主仓写者，串行化后与逐 entry 跑完全同语义。
  const mergeEntry = async (entry, batchBase) => {
    const stop = stopOf(entry);
    // f7 merge：entry.commit 以盘上 list 为准（executor 收工翻的是文件，内存 entry 没有它）
    let fresh = null;
    try {
      fresh = readList().find((e) => e && e.id === entry.id) || null;
    } catch { /* 落盘被外部动过 → commit_missing */ }
    const commit = fresh && typeof fresh.commit === 'string' && fresh.commit ? fresh.commit : null;
    if (!commit) return stop(`commit_missing:${entry.id}`);
    // merge 三查（fail-closed，pick 前拦；worktree 不 teardown 留证）。查 1：commit 必须是纯 sha——
    // '-n' 之类会被 cherry-pick 当 flag 吞（重写历史/半暂存）；查 2：batch_base..commit 恰一 commit
    // ——多 commit entry pick 进主仓会把未压的 wip 一起拖进来；rev-list 解析失败同 sha → 同拦。
    if (!/^[0-9a-f]{7,40}$/.test(commit)) return stop(`INVALID_COMMIT_SHA:${entry.id}`);
    const rl = spawnSync('git', ['-C', cwd, 'rev-list', '--count', `${batchBase}..${commit}`], { encoding: 'utf8', env });
    if (rl.status !== 0 || rl.stdout.trim() !== '1') return stop(`NOT_SINGLE_COMMIT:${entry.id}`);
    // 已合入短路（B2 翻回重试配套）：重试 entry 的 patch 已在主仓 HEAD（或重试 commit 是空树差）
    // → 再 pick 必「now empty」exit 1 假死（git 实证）→ 跳过 pick 直接走验收；dst=当前 HEAD。
    // 两端树全等（--quiet 空 diff）→ 其白名单面必等，树校验不必重跑。
    const noOp = git(['diff', '--quiet', 'HEAD', commit], cwd, env).status === 0;
    if (!noOp) {
      const cp = spawnSync('git', ['-C', cwd, 'cherry-pick', commit, '--'], { encoding: 'utf8', env }); // '--' 分隔：commit 不当 flag 解析
      if (cp.status !== 0) {
        const msg = `${cp.stdout || ''}\n${cp.stderr || ''}`;
        const unmerged = spawnSync('git', ['-C', cwd, 'ls-files', '-u'], { encoding: 'utf8', env }); // 未合并 index 探测必须在 --abort 之前——abort 清 index，之后查恒空（分类死码）
        spawnSync('git', ['-C', cwd, 'cherry-pick', '--abort'], { encoding: 'utf8', env }); // 主仓回滚；worktree 留证
        if (/conflict/i.test(msg) || (unmerged.status === 0 && unmerged.stdout.trim() !== '')) {
          rewindEntry(entry.id); // 翻回 passes:false——否则重跑被 readySet 排除 → 假 done（B2）
          return stop(`MERGE_CONFLICT:${entry.id}`);
        }
        // 非冲突失败（index.lock / 对象悬空等）：同翻回保重试；reason 取首条 fatal/error 行
        // （git 锁失败 stderr 尾行是 epilogue，根因在中段——取尾行无诊断价值）
        rewindEntry(entry.id);
        logEvent('flip', { schema: 2, origin: 'batch', feature: entry.id, from: true, to: false, why: 'merge_failed' }, { slug: opts.slug, cwd, env, err });
        const lines = msg.split('\n').map((l) => l.trim()).filter(Boolean);
        const fatal = lines.find((l) => /^(fatal|error):/i.test(l)) || lines[0] || 'cherry-pick failed';
        return stop(`merge_failed:${fatal}`);
      }
      // 查 3（pick 后树校验）：entry 的 whitelist 面 pick 后必须与 HEAD 相等——不等 = pick 前主仓
      // 同文件被并发写者/hook 动过（3-way 合了别人的改动），半合不算合：fail-closed STOP（worktree
      // 留证人看）。entry 同 B2 翻回保重试——此处 pick 已成、patch-id 已在 HEAD，留 passes:true 时下轮
      // finish 的 git cherry 查不出 NOT_MERGED → 树校验红被静默跳过直达假 done。按 whitelist 收窄：多 entry
      // 波 HEAD 已带别人改动，全树 diff 必误杀；无 whitelist 的 entry 自称全仓面 → 全树比。
      const wl = Array.isArray(fresh.whitelist) ? fresh.whitelist.filter((p) => typeof p === 'string' && p) : [];
      const treeDiff = wl.length > 0
        ? spawnSync('git', ['-C', cwd, 'diff', '--quiet', commit, 'HEAD', '--', ...wl], { encoding: 'utf8', env })
        : spawnSync('git', ['-C', cwd, 'diff', '--quiet', commit, 'HEAD'], { encoding: 'utf8', env });
      if (treeDiff.status !== 0) {
        rewindEntry(entry.id); // 翻回（B2）：重跑重驱动 entry（重 spawn / 重 pick / 树校验重过），不凭旧 pick 直通 done
        return stop(`MERGE_VERIFY_FAILED:${entry.id}`);
      }
    }
    logEvent('merge', {
      schema: 2,
      origin: 'batch',
      feature: entry.id,
      src: commit,
      dst: git(['rev-parse', 'HEAD'], cwd, env).stdout.trim(),
    }, { slug: opts.slug, cwd, env, err });
    teardownWorktree(cwd, opts.slug, entry.id);
    // f8 artifact 验收（entry.artifact 声明了才跑）
    if (fresh.artifact) {
      const specPath = path.join(slugDir, '.verify', `${entry.id}.spec.md`);
      writeFileSync(specPath, synthesizeSpec(entry.id, fresh, fresh.test_cmd));
      const checker = resolveRuntime('check-artifact.sh', cwd, env);
      if (!checker || (spawnSync('bash', [checker, specPath], { cwd, encoding: 'utf8', env }).status ?? 1) !== 0) {
        rewindEntry(entry.id); // 同 B2：验收红但已翻 passes → 翻回让重跑能重试（改动已合入，重试走 noOp 短路）
        return stop(`artifact_failed:${entry.id}`);
      }
    }
    return { ok: true };
  };

  let waves = 0;
  let infraFails = 0;
  for (;;) {
    let cur;
    try {
      cur = readList();
    } catch (e) {
      err.write(`run: 重读 feature_list.json 失败: ${e.message}\n`);
      return 1;
    }
    const ready = selectReadySet(cur, { max: cfg.parallel });
    if (ready.length === 0) break; // 空 → 跳收尾
    waves += 1;
    const batchBase = git(['rev-parse', 'HEAD'], cwd, env).stdout.trim();
    if (!batchBase) {
      err.write('run: git rev-parse HEAD 失败，波循环停\n');
      return 1;
    }
    appendFileSync(path.join(slugDir, 'progress.md'), `wave=${waves} batch_base=${batchBase} entries=${ready.map((e) => e.id).join(',')}\n`);
    // 并行扇出（run-loop-parallel）：波内全部 entry 的 f1–f6 同时发起；--parallel 1 → 单元素同路径。
    const outcomes = await Promise.all(ready.map((e) => runEntrySpawn(e, batchBase)));
    // 收口：merge 串行、ready-set 数组序；任一 STOP 不中途杀——本波其余 entry 照常跑完并收口，波末整体 STOP。
    let stopInfo = null;
    let lastInfra = null;
    for (let i = 0; i < ready.length; i++) {
      const outcome = outcomes[i];
      if (outcome.stop) {
        if (!stopInfo) stopInfo = outcome.stop; // 数组序首个 STOP 为上报口径
        continue;
      }
      if (outcome.infra) {
        infraFails += 1; // 波内累计（infraFails 跨波持续）
        lastInfra = ready[i].id;
        continue; // 单次 infra：entry 留在盘上（passes 仍 false），下一波重试——不解读不重判
      }
      const merged = await mergeEntry(ready[i], batchBase);
      if (merged.stop && !stopInfo) stopInfo = merged.stop;
    }
    if (!stopInfo && infraFails >= 2) stopInfo = { reason: `infra_fails:${infraFails}`, feature: lastInfra };
    if (stopInfo) return stopExit(stopInfo.reason, stopInfo.feature);
    // ---------- 波末 checkpoint 两道（run-wave-gate-checkpoint）：cherry-pick 全部完成后、下一波（及
    // --max-waves 状态卡）前。逐 entry 的 verify 看不到跨 entry 的洞（真仓实证：attack description 超预算
    // 不在任何 entry 白名单里）——全量门与阶段 review 都过了才许进下一波 / 出状态卡（attended 同门）。
    // 道 1 wave_cmd 全量门：bash -c 于主仓 cwd，非 0 → STOP WAVE_GATE_FAILED:<n>，stderr 附输出尾部
    // ≤TAIL_MAX 行；worktree 已被 f7 teardown、cherry-pick 不回滚（人看），处置后重跑 run 续。
    if (cfg.waveCmd) {
      const g = spawnSync('bash', ['-c', cfg.waveCmd], { cwd, encoding: 'utf8', env, maxBuffer: 64 * 1024 * 1024 });
      if (g.status !== 0) {
        err.write(`wave_cmd exit ${g.status}（主仓 cwd）输出尾部:\n`);
        const lines = `${g.stdout || ''}${g.stderr || ''}`.split('\n').filter((l) => l.trim() !== '');
        for (const l of lines.slice(-TAIL_MAX)) err.write(`  ${l}\n`);
        return stopExit(`WAVE_GATE_FAILED:${waves}`, `wave-${waves}`);
      }
    }
    // 道 2 review_waves 阶段检查点：reviewFeature（占位 entry id=wave-<n>，risk:high，verdict 落主仓
    // ledger 的 .socai/<slug>/.review/wave-<n>.json），diff 区间 = 本波 batch_base..HEAD。blocker 非空 →
    // STOP REVIEW_CHECKPOINT:<n>（stderr 列 id / severity / file:line / title），无 blocker → 记 review
    // 事件继续；ok:false / infra → stderr warn + infra 事件继续——检查点不是门（reviewer 挂不阻塞流程），
    // 与 entry 级 I12 口径一致。封顶/fixer 不在这里：blocker 停给人处置（修 / plan-revise / 接受）。
    if (Array.isArray(cfg.reviewWaves) && cfg.reviewWaves.includes(waves)) {
      const cpEntry = { id: `wave-${waves}`, title: `wave ${waves} 阶段审查`, risk: 'high' };
      const cpHead = git(['rev-parse', 'HEAD'], cwd, env).stdout.trim();
      const rv = await reviewFeature({ slug: opts.slug, entry: cpEntry, base: batchBase, head: cpHead, repo: cwd, runJson, env, hooks, err });
      if (rv && rv.ok) {
        const blockers = Array.isArray(rv.verdict && rv.verdict.blocker) ? rv.verdict.blocker : [];
        if (blockers.length > 0) {
          err.write(`REVIEW_CHECKPOINT:${waves} — ${blockers.length} 个 blocker:\n`);
          for (const b of blockers) err.write(`  ${b && b.id} [${b && b.severity}] ${b && b.file}:${b && b.line} ${b && b.title}\n`);
          return stopExit(`REVIEW_CHECKPOINT:${waves}`, cpEntry.id);
        }
        logEvent('review', {
          schema: 2, origin: 'batch', feature: cpEntry.id, verdict: rv.verdict.verdict,
          blocker: [], concern: [], nit: [], topics: [], delta: 0, next: 'next', head: cpHead,
        }, { slug: opts.slug, cwd, env, err });
      } else {
        err.write(`⚠️ run: wave-${waves} 阶段 review 不可用（${(rv && rv.reason) || 'reviewer 失败'}）——检查点不是门，继续\n`);
        logEvent('infra', { schema: 2, origin: 'batch', feature: cpEntry.id, where: 'review', error: (rv && rv.reason) || 'review_unavailable' },
          { slug: opts.slug, cwd, env, err });
      }
    }
    if (cfg.maxWaves > 0 && waves >= cfg.maxWaves) {
      const after = readList();
      const nxt = selectReadySet(after, { max: cfg.parallel }).map((e) => e.id);
      const passed = after.filter((e) => e.passes === true).length;
      writeJson(out, { next: nxt, passes: `${passed}/${after.length}`, waves, infra_fails: infraFails });
      err.write(`run ${opts.slug}: --max-waves ${cfg.maxWaves} 到——passes ${passed}/${after.length} next=[${nxt.join(',') || '∅'}] infra_fails=${infraFails}\n`);
      return 0;
    }
  }

  // ---------- 收尾：readySet 空 → runFinish done（I4 前置由 runFinish 把关，拒绝即透传 exit 1）
  const fout = [];
  const fcode = runFinish({ slug: opts.slug, status: 'done', cwd }, { env, out: { write: (s) => fout.push(s) }, err });
  if (fcode !== 0) return fcode; // finish 的 stderr 已直连透传
  const fj = JSON.parse(fout.join('') || '{}');
  if (fj.next === 'distill') {
    out.write(`distill required: ${fj.prompt}（蒸馏由人会话 spawn）\n`);
    return 0;
  }
  writeJson(out, { ...fj, slug: opts.slug, waves, infra_fails: infraFails });
  return 0;
}

// ---------- report：9 指标从 jsonl 出表（B8，eval 基线对照；jsonl 只读） ----------

const GAP_SPLIT_MIN = 120; // 事件 gap > 2h → 拆 gap_min 不计工时（run 2 的三天中断不算工作时长）
const REVIEW_INFRA_RE = /review/i; // infra where 命中 → review 类 infra（diff-review / final_diff_review）
const RUN3_GATE_KEYS = ['test_gate', 'hack_count', 'commit_msg']; // run-3 形状 gate 的布尔键；spec_sync 是自由文本

/** legacy 顶层 diff_lines/files 取数：有限数字，或数字字符串（schema:1 事件 LLM 手写，'344' 常见）；其余 → undefined。 */
function legacyNum(v) {
  if (typeof v === 'number') return Number.isFinite(v) ? v : undefined;
  if (typeof v === 'string' && v.trim() !== '') {
    const n = Number(v);
    return Number.isFinite(n) ? n : undefined;
  }
  return undefined;
}

/**
 * schema:1→2 内存归一（**不改写 jsonl**，只归一参与计算的副本）：
 * scripts_check→result、fixer attempt/round→attempts（review 的 round 是审轮不是 attempts，不动）、
 * 缺 feature 用 `batch:N`、concerns_topics→topics。schema:2 事件原样透传。
 */
export function normalizeReportEvents(events) {
  return events.map((e) => {
    const n = { ...e };
    if (n.result === undefined && n.scripts_check !== undefined) n.result = n.scripts_check;
    if (n.type === 'fixer' && n.attempts === undefined) {
      const a = n.attempt !== undefined ? n.attempt : n.round;
      if (a !== undefined) n.attempts = a;
    }
    if (n.feature === undefined && n.batch !== undefined) n.feature = `batch:${n.batch}`;
    if (n.topics === undefined && n.concerns_topics !== undefined) n.topics = n.concerns_topics;
    return n;
  });
}

/** gate 三态（report）：'pass'|'red'|'neutral'。优先级 exit → result(scripts_check 已归一) → run-3 多键；判不了 → neutral（skipped/N/A 不红也不绿）。 */
export function gateState(e) {
  if (Number.isFinite(e.exit)) return e.exit === 0 ? 'pass' : 'red';
  if (typeof e.result === 'string') {
    if (e.result === 'pass') return 'pass';
    if (/^fail/i.test(e.result.trim())) return 'red';
    return 'neutral';
  }
  const keys = RUN3_GATE_KEYS.filter((k) => e[k] !== undefined);
  if (keys.length === 0) return 'neutral';
  const redish = (v) => typeof v === 'string' && /^fail/i.test(v.trim());
  if (keys.some((k) => redish(e[k])) || redish(e.spec_sync)) return 'red';
  return keys.every((k) => e[k] === 'pass') ? 'pass' : 'neutral';
}

/**
 * final_gate_green（I4 口径泛化到 schema:1）：组 = feature（归一后 schema:1 为 batch:N），组内红 gate
 * 其后同组无 pass → false（I4 同款口径）；无 gate 事件 → null（n/a）。
 */
export function finalGateGreen(events) {
  const gates = events.filter((e) => e.type === 'gate');
  if (gates.length === 0) return null;
  const groups = new Map();
  for (const g of gates) {
    const k = g.feature !== undefined ? g.feature : '_';
    if (!groups.has(k)) groups.set(k, []);
    groups.get(k).push(g);
  }
  for (const gs of groups.values()) {
    const unresolved = gs.some((g, i) => gateState(g) === 'red'
      && !gs.slice(i + 1).some((x) => gateState(x) === 'pass'));
    if (unresolved) return false;
  }
  return true;
}

/** spawn 角色：role:reviewer|executor（run-3 形状）；无 role 的 schema:1 spawn（executor:socai-call）→ 执行者。 */
function spawnRole(e) {
  if (e.role === 'reviewer' || e.role === 'executor') return e.role;
  if (typeof e.role === 'string' && REVIEW_INFRA_RE.test(e.role)) return 'reviewer';
  return 'executor';
}

/** spawn 窗起点：started_ts（真起跑 ISO）优先；旧事件缺 → 事件 ts（完成时刻，run-log 截秒）。 */
function spawnStartTs(e) {
  const v = Date.parse(e.started_ts);
  return Number.isFinite(v) ? v : Date.parse(e.ts);
}

function distillLabel(finish) {
  const d = finish ? finish.distill : undefined;
  if (typeof d !== 'string' || d === '') return 'missing';
  if (/^ingested:\d+/.test(d)) return d;
  if (d === 'skipped_clean' || d === 'skipped' || d === 'required') return d;
  const m = /^ingest_failed[:\s]*(.*)$/.exec(d);
  return `failed:${m ? (m[1] || 'unknown') : d}`;
}

/**
 * 单条 gate 事件的检查项展开（价值面 B4）：
 * - schema:2 有 gates[] → 逐项展开（exit 可判 → pass/red；result 字符串可判 → 同理；skipped/N/A 判不了 → 不算一次 check）；
 * - schema:1 / 无 gates 数组 → 整条按 gateState 展开成 1 项（neutral 不算 check），无 per-gate 名 → null（汇总侧缺省 'unknown'）。
 * skipped/n-a/warn 项（verify 生产写法 `{name:'gate_skipped:<n>'|'hack_count', exit:0, result:'skipped'|'n/a'|'warn'}`）
 * 没真跑/不阻塞 → 不算 check 也不算 catch（gate_effectiveness 分母不掺水，不产虚假 catch_rate:0「纯摩擦」行；
 * warn 是降级非阻塞 gate 的记录形态，如 wip_head 0/105 实测降级）；
 * skipped 的 exit 恒 0，`exit!==0` 的 catch 计数不受影响。
 */
function isSkippedGate(o) {
  if (String(o && o.name).startsWith('gate_skipped:')) return true;
  const r = typeof o.result === 'string' ? o.result.trim() : '';
  return r === 'skipped' || r === 'warn' || /^n\/a$/i.test(r);
}

function gateCheckItems(g) {
  if (Array.isArray(g.gates)) {
    const items = [];
    for (const it of g.gates) {
      if (!it || typeof it !== 'object' || isSkippedGate(it)) continue;
      let failed = null;
      if (Number.isFinite(it.exit)) failed = it.exit !== 0;
      else if (typeof it.result === 'string') {
        const r = it.result.trim();
        if (r === 'pass' || /^pass/i.test(r)) failed = false;
        else if (/^fail/i.test(r)) failed = true;
      }
      if (failed === null) continue; // skipped / n/a / 判不了 → 不计 check（catch_rate 分母不掺水）
      items.push({
        name: typeof it.name === 'string' && it.name.trim() !== '' ? it.name : null,
        failed,
      });
    }
    return items;
  }
  const st = gateState(g);
  if (st === 'neutral') return [];
  if (st === 'pass' && isSkippedGate(g)) return []; // 整条 skipped/n-a（run-2 fixture 形状）不算 check
  return [{ name: null, failed: st === 'red' }];
}

/** 单组 gate 的「最终绿」：组内最后一条 gate pass 且红 gate 其后同组有 pass（finalGateGreen 同款单组逻辑）。 */
function groupGateGreen(group) {
  const last = group[group.length - 1];
  if (gateState(last) !== 'pass') return false;
  return !group.some((g, i) => gateState(g) === 'red'
    && !group.slice(i + 1).some((x) => gateState(x) === 'pass'));
}

/** 单条 run 的 9 指标（rawEvents 为该 run jsonl 的原始事件数组，坏行已在读入时剔除）。 */
export function computeRunMetrics(rawEvents, { env } = {}) {
  const events = normalizeReportEvents(rawEvents);
  events.forEach((e, i) => { e.__i = i; });
  const ts = (e) => Date.parse(e.ts);
  const start = events.find((e) => e.type === 'run_start');
  const finishes = events.filter((e) => e.type === 'run_finish');
  const finish = finishes.length > 0 ? finishes[finishes.length - 1] : null; // 重复 run_finish 取最后一条

  // total / gap：相邻事件间隔 >2h 拆出（中断不计工时）
  let totalMs = 0;
  let gapMs = 0;
  for (let i = 1; i < events.length; i += 1) {
    const d = ts(events[i]) - ts(events[i - 1]);
    if (!Number.isFinite(d) || d <= 0) continue;
    if (d > GAP_SPLIT_MIN * 60000) gapMs += d;
    else totalMs += d;
  }

  // exec：executor spawn → 下一条 gate/review；run 无 spawn 事件 → batch_start → 下一条 gate/review（口径降级，标 exec_fallback）
  // spawn 窗起点 = started_ts（真起跑；事件 ts 是完成时刻，run-log 截秒），旧事件缺 started_ts 回退 ts
  const spawns = events.filter((e) => e.type === 'spawn');
  let execMs = 0;
  const nextGateOrReview = (from) => events.find((x) => x.__i > from.__i && (x.type === 'gate' || x.type === 'review'));
  if (spawns.length > 0) {
    for (const s of spawns) {
      if (spawnRole(s) !== 'executor') continue; // reviewer spawn 的窗口归 review
      const nx = nextGateOrReview(s);
      if (nx) execMs += ts(nx) - spawnStartTs(s);
    }
  } else {
    for (const b of events) {
      if (b.type !== 'batch_start') continue;
      const nx = nextGateOrReview(b);
      if (nx) execMs += ts(nx) - ts(b);
    }
  }

  // review 轮数 / unavailable 单列
  let reviewRounds = 0;
  let reviewUnavailable = 0;
  const topicSet = new Set();
  for (const r of events) {
    if (r.type !== 'review') continue;
    for (const t of Array.isArray(r.topics) ? r.topics : []) topicSet.add(String(t));
    if (r.verdict === undefined || r.verdict === 'started') continue;
    if (r.verdict === 'unavailable') { reviewUnavailable += 1; continue; }
    reviewRounds += 1;
  }

  // review 时长：gate/fixer/reviewer-spawn → 连续 review 类事件（review + review 类 infra），止于最后一条
  // review 类事件——infra-only 的 review 阶段（reviewer 空输出无 verdict，run 1 的 47.7min）也必须计入
  const isReviewish = (e) => e.type === 'review' || (e.type === 'infra' && REVIEW_INFRA_RE.test(String(e.where || '')));
  let reviewMs = 0;
  for (let i = 0; i < events.length; i += 1) {
    const e = events[i];
    const trigger = e.type === 'gate' || e.type === 'fixer' || (e.type === 'spawn' && spawnRole(e) === 'reviewer');
    if (!trigger) continue;
    let last = null;
    for (let j = i + 1; j < events.length && isReviewish(events[j]); j += 1) last = events[j];
    if (last) reviewMs += ts(last) - ts(e);
  }

  // fixer：fixer → 下一条 gate（无后续 gate = 未收敛，不计时长）
  let fixerMs = 0;
  let fixerRounds = 0;
  const fixerFeatures = new Set(); // 触发过 fixer 的 feature 集合（价值面 first_pass/fixer_recovery 用）
  for (const e of events) {
    if (e.type !== 'fixer') continue;
    fixerRounds += 1;
    fixerFeatures.add(e.feature !== undefined ? String(e.feature) : '_');
    const nextGate = events.find((x) => x.__i > e.__i && x.type === 'gate');
    if (nextGate) fixerMs += ts(nextGate) - ts(e);
  }

  const gates = events.filter((e) => e.type === 'gate');
  const status = finish ? finish.status : null;
  const r1 = (ms) => Math.round((ms / 60000) * 10) / 10;
  const totalMin = r1(totalMs);
  const reviewMin = r1(reviewMs);
  const fixerMin = r1(fixerMs);
  const declared = start ? start.schema : undefined;
  const hasSchema2 = rawEvents.some((e) => e.origin !== undefined || (e.type !== 'run_start' && e.feature !== undefined));

  // ---- 并行面（wall / 加速比 / 最大并发）：只在 run 真 spawn 过 executor 时才计 ----
  // （无 spawn → 三者全 null：schema:1 fallback 口径的 exec 是降级近似，掺进加速比/均值会系统性虚高；
  //   三元组保持原子，一条 run 要么三个都有要么三个都 null）
  const execSpawns = spawns.filter((s) => spawnRole(s) === 'executor'); // reviewer spawn 的窗口归 review，不进并行面
  const wallEndTs = finish ? ts(finish) : (events.length > 0 ? ts(events[events.length - 1]) : NaN); // 缺 run_finish 沿用 unfinished 口径取最后事件 ts
  const wallMin = execSpawns.length > 0 && start && Number.isFinite(ts(start)) && Number.isFinite(wallEndTs)
    ? r1(wallEndTs - ts(start)) // r1 入参是毫秒（与 total_min 同口径），别预除 60000；同 ts → 0 是合法值（null 留给无 spawn）
    : null;
  const speedup = wallMin !== null && wallMin > 0 && Number.isFinite(execMs) && execMs > 0
    ? round2(r1(execMs) / wallMin) // 加速比 = exec_min / wall_min（都用展示口径的舍入值，除零在上方拦死）
    : null;
  // 最大并发 = executor spawn 区间的最大重叠数：窗起点 = started_ts 优先（事件 ts 是完成时刻，
  // 旧口径 [ts, ts+duration] 会把整窗平移到完成之后——假重叠/假错开源）；无 duration 回退 exec 窗近似口径
  // （spawn → 下一条 gate/review）；两头都定不了端点的 spawn 不进重叠计算。
  // spawn_window：run 级窗基标注——任一 executor spawn 带可解析 started_ts → 'started_ts'，否则 'fallback'
  const spawnWindow = execSpawns.some((s) => Number.isFinite(Date.parse(s.started_ts))) ? 'started_ts' : 'fallback';
  const concPoints = [];
  for (const s of execSpawns) {
    const st = spawnStartTs(s);
    let en = Number.isFinite(s.duration_ms) && s.duration_ms > 0 ? st + s.duration_ms : NaN;
    if (!Number.isFinite(en)) {
      const nx = nextGateOrReview(s);
      if (nx) en = ts(nx);
    }
    if (!Number.isFinite(st) || !Number.isFinite(en) || en <= st) continue;
    concPoints.push([st, 1], [en, -1]);
  }
  let maxConc = null;
  if (concPoints.length > 0) {
    concPoints.sort((a, b) => a[0] - b[0] || a[1] - b[1]); // 同刻 -1 先于 +1：区间相接不算重叠
    let cur = 0;
    maxConc = 0;
    for (const [, d] of concPoints) {
      cur += d;
      if (cur > maxConc) maxConc = cur;
    }
  }

  // ---- 价值面（direction-first-slim B4）----
  // features：gate 事件按 feature 分组（归一后 schema:1 为 batch:N）
  // features_total = 含至少一条 pass/red gate 的分组数；**全 neutral 组（只读/研究 run，无真跑 gate）不计**
  //   （没有任何真跑的 gate，无从谈首通）；features_passed = 组内最终绿（组内红 gate 其后同组无 pass → 不绿）
  // diff_lines/diff_files：每 feature 每键只取最后一条带值的 gate 事件求和（防同批重跑重复累加）；
  //   risk.lines/risk.files 缺失时读 gate 顶层 diff_lines/files（schema:1 legacy fallback，数字或数字字符串；
  //   全 neutral 组也参与 diff——legacy run 的产出记在 gate 顶层，不因组内无真跑 gate 而丢产出）
  // gate_catches / gate_catches_by_name：全部 gate 事件里失败检查项计数（schema:2 按 gates[] 项 name 计；
  //   schema:1/无 gates 数组 = gateState==='red' 记 1，名缺省 'unknown'；skipped/n-a 不算 check 也不算 catch）
  // blockers：review 事件 blocker[]（数组才数，schema:1 无 → 0），severity ∈ {security,data-loss,crash,acceptance} 分桶
  // concerns_fix_now/concerns_defer：review 事件 concern[].disposition === 'fix-now' / 'defer' 计数
  // first_pass_rate / fixer_recovery_rate：见口径；rework_ratio：(review_min+fixer_min)/total_min，total_min<=0 → null
  // plan_review_early_stops：type==='plan_review' 且 early_stop === true 的事件数
  const featureGroups = new Map();
  for (const g of gates) {
    const k = g.feature !== undefined ? String(g.feature) : '_';
    if (!featureGroups.has(k)) featureGroups.set(k, []);
    featureGroups.get(k).push(g);
  }
  // 全 neutral 组不进 features（首通/产出分母只对真跑过 gate 的组有意义）
  const realGroups = [...featureGroups.entries()]
    .filter(([, group]) => group.some((g) => gateState(g) !== 'neutral'));
  let featuresPassed = 0;
  let firstPassCount = 0;
  let fixerRecoveredCount = 0;
  for (const [k, group] of realGroups) {
    const green = groupGateGreen(group);
    if (green) featuresPassed += 1;
    if (green && !fixerFeatures.has(k)) firstPassCount += 1;
    if (green && fixerFeatures.has(k)) fixerRecoveredCount += 1;
  }
  let diffLines = 0;
  let diffFiles = 0;
  for (const group of featureGroups.values()) {
    for (const key of ['lines', 'files']) {
      const legacyKey = key === 'lines' ? 'diff_lines' : 'files'; // schema:1 夹构把行数/文件数放 gate 顶层
      for (let i = group.length - 1; i >= 0; i -= 1) {
        const g = group[i];
        const v = g && g.risk && Number.isFinite(g.risk[key]) ? g.risk[key]
          : (g ? legacyNum(g[legacyKey]) : undefined);
        if (!Number.isFinite(v)) continue;
        if (key === 'lines') diffLines += v; else diffFiles += v;
        break;
      }
    }
  }
  let gateCatches = 0;
  const gateCatchesByName = {};
  const gateChecksByName = {};
  for (const g of gates) {
    for (const it of gateCheckItems(g)) {
      const nm = it.name ?? 'unknown';
      gateChecksByName[nm] = (gateChecksByName[nm] || 0) + 1;
      if (it.failed) {
        gateCatches += 1;
        gateCatchesByName[nm] = (gateCatchesByName[nm] || 0) + 1;
      }
    }
  }
  const BLOCKER_SEVERITIES = ['security', 'data-loss', 'crash', 'acceptance'];
  let blockersCaught = 0;
  const blockersBySeverity = Object.fromEntries(BLOCKER_SEVERITIES.map((s) => [s, 0]));
  let concernsFixNow = 0;
  let concernsDefer = 0;
  for (const r of events) {
    if (r.type !== 'review') continue;
    if (Array.isArray(r.blocker)) {
      for (const b of r.blocker) {
        blockersCaught += 1;
        const sev = b && typeof b === 'object' && typeof b.severity === 'string'
          ? b.severity.trim().toLowerCase()
          : '';
        if (blockersBySeverity[sev] !== undefined) blockersBySeverity[sev] += 1;
      }
    }
    if (Array.isArray(r.concern)) {
      for (const c of r.concern) {
        const d = c && typeof c === 'object' ? c.disposition : undefined;
        if (d === 'fix-now') concernsFixNow += 1;
        else if (d === 'defer') concernsDefer += 1;
      }
    }
  }
  const reworkRatio = totalMin > 0 && Number.isFinite(reviewMin + fixerMin)
    ? Math.round(((reviewMin + fixerMin) / totalMin) * 100) / 100
    : null;
  const planReviewEarlyStops = events.filter((e) => e.type === 'plan_review' && e.early_stop === true).length;

  return {
    run_id: start ? start.run_id : (events[0] ? events[0].run_id : null),
    slug: start ? start.slug : null,
    repo: start && start.target_repo ? path.basename(String(start.target_repo)) : null,
    schema: declared === 2 || (declared === undefined && hasSchema2) ? '2' : (hasSchema2 ? '1+2' : '1→2'),
    events: events.length,
    events_drift: detectEventDrift(events).count, // >0 = 有手拼事件混入，该 run 报表数字不可全信
    unfinished: !finish || status === 'aborted',
    total_min: totalMin,
    gap_min: r1(gapMs),
    exec_min: r1(execMs),
    exec_fallback: spawns.length === 0,
    wall_min: wallMin,
    parallel_speedup: speedup,
    max_concurrency: maxConc,
    spawn_window: spawnWindow,
    review_min: reviewMin,
    review_rounds: reviewRounds,
    review_unavailable: reviewUnavailable,
    fixer_min: fixerMin,
    fixer_rounds: fixerRounds,
    human_stops: finish ? (status === 'blocked' || status === 'aborted' ? 1 : 0) : 1,
    stop_status: status,
    stop_reason: finish ? (finish.reason ?? null) : 'missing run_finish',
    final_gate_green: finalGateGreen(events),
    distill: distillLabel(finish),
    recall: (() => {
      const rc = events.find((e) => e.type === 'recall');
      return rc ? `${rc.status ?? 'unknown'},${rc.hits ?? 0}` : 'missing';
    })(),
    review_trigger_rate: gates.length > 0
      ? `${gates.filter((g) => g.review_required === true).length}/${gates.length}`
      : 'n/a',
    weak_topics: [...topicSet].slice(0, 8),
    // 价值面（B4）
    features_total: realGroups.length,
    features_passed: featuresPassed,
    diff_lines: diffLines,
    diff_files: diffFiles,
    gate_checks_by_name: gateChecksByName,
    gate_catches: gateCatches,
    gate_catches_by_name: gateCatchesByName,
    blockers_caught: blockersCaught,
    blockers_by_severity: blockersBySeverity,
    concerns_fix_now: concernsFixNow,
    concerns_defer: concernsDefer,
    first_pass_rate: realGroups.length > 0 ? `${firstPassCount}/${realGroups.length}` : 'n/a',
    fixer_recovery_rate: fixerFeatures.size > 0 ? `${fixerRecoveredCount}/${fixerFeatures.size}` : 'n/a',
    rework_ratio: reworkRatio,
    plan_review_early_stops: planReviewEarlyStops,
    exec: computeExecSection(events, { repo: start ? start.target_repo : undefined, env }),
  };
}

/** git commit 时间戳（秒）升序（执行段近似窗用；只读 `log --format=%ct`；非 git repo / 失败 / 空 → null）。 */
function gitCommitTimes(repo, env) {
  if (typeof repo !== 'string' || repo.trim() === '') return null;
  let r;
  try {
    r = git(['log', '--format=%ct', '--max-count=400'], repo, env);
  } catch {
    return null;
  }
  if (r.status !== 0 || !r.stdout) return null;
  const list = r.stdout.split('\n')
    .map((l) => Number(l.trim()))
    .filter((n) => Number.isFinite(n) && n > 0)
    .sort((a, b) => a - b);
  return list.length > 0 ? list : null;
}

const USAGE_MISSING = { usage_missing: true }; // usage 段缺失占位（不报错，report 只读）

/** usage 事件合计（tokens / cost 各自轴：缺失/不可解析/显式 usage_missing 计 *_missing_events，不报错）。 */
function usageTotals(usages) {
  let calls = 0;
  let tokens = 0;
  let costUsd = 0;
  let missingEvents = 0;
  let costMissingEvents = 0;
  for (const u of usages) {
    calls += 1;
    // tokens == null 先判（Number(null)=0 是有限数，否则生产端 socai-call 缺 usage 落的 tokens:null 会被当 0t/$0 计）
    const t = Number(u.tokens);
    if (u.tokens == null || !Number.isFinite(t) || u.usage_missing === true) missingEvents += 1;
    else tokens += t;
    // cost 对称面：runAgent 只对 /claude/ 后端解析 costUsd（socai-backends.mjs），其余后端恒 null 而 tokens 合法
    // → Number(null)=0 是有限数，曾把未知花费当 $0 并入合计（totals.cost_usd 系统性虚低）。两轴各自标注，互不吞并。
    const c = Number(u.costUsd);
    if (u.costUsd == null || !Number.isFinite(c)) costMissingEvents += 1;
    else costUsd += c;
  }
  return {
    calls,
    tokens,
    cost_usd: round2(costUsd),
    ...(missingEvents > 0 ? { usage_missing_events: missingEvents } : {}),
    ...(costMissingEvents > 0 ? { cost_missing_events: costMissingEvents } : {}),
  };
}

/**
 * 执行段（exec-report）：每 feature 耗时 / attempts / gate 轮次 / fixer / review verdict / usage 合计。
 * `events` 为 normalizeReportEvents 后的副本（schema:1 已归一 batch:N）；`repo` = run_start.target_repo。
 * time_source：run 有 feature_start/feature_done → 'events'（事件对精算）；否则 'approx'——jsonl 事件窗
 * （前一 feature 末事件或 run_start → 本 feature 末事件，中间最近的 executor spawn 顶到窗口起点）+
 * target_repo git commit 时间（窗内计 commits、距顺延前原窗末 ≤2h 的 commit 顺延窗口末且不链式外推、>2h 不桥接）；
 * run 无带 feature 的事件 → 'none'。usage 缺失 / 无 feature 归属 → {usage_missing:true}，不报错。
 */
export function computeExecSection(events, { repo, env } = {}) {
  const list = Array.isArray(events) ? events : [];
  list.forEach((e, i) => { e.__xi = i; });
  const ts = (e) => Date.parse(e.ts);
  const anchor = list.find((e) => e.type === 'run_start') || list[0];
  const runStartTs = anchor ? ts(anchor) : NaN;

  const groups = new Map(); // feature → 事件数组（首现序）
  for (const e of list) {
    if (e.feature === undefined) continue;
    const k = String(e.feature);
    if (!groups.has(k)) groups.set(k, []);
    groups.get(k).push(e);
  }

  const hasDoneEvents = list.some((e) => e.type === 'feature_done');
  const commits = gitCommitTimes(repo, env);
  let prevEndTs = NaN;
  let prevEndIdx = -1;
  const features = [];
  for (const [k, evs] of groups) {
    const gates = evs.filter((e) => e.type === 'gate');
    const fixers = evs.filter((e) => e.type === 'fixer');
    const reviews = evs.filter((e) => e.type === 'review');
    const usages = evs.filter((e) => e.type === 'usage');
    const first = evs[0];
    const last = evs[evs.length - 1];

    let timeSource = 'approx';
    let execMs = NaN;
    let commitCount = null;
    if (hasDoneEvents) {
      const starts = evs.filter((e) => e.type === 'feature_start');
      const dones = evs.filter((e) => e.type === 'feature_done');
      const n = Math.min(starts.length, dones.length);
      execMs = 0;
      for (let i = 0; i < n; i += 1) {
        const d = ts(dones[i]) - ts(starts[i]);
        if (Number.isFinite(d) && d > 0) execMs += d;
      }
      timeSource = 'events';
    } else {
      let startTs = Number.isFinite(prevEndTs) ? prevEndTs : runStartTs;
      for (let i = prevEndIdx + 1; i < first.__xi; i += 1) {
        const e = list[i];
        if (e.type === 'spawn' && spawnRole(e) === 'executor') startTs = spawnStartTs(e); // started_ts 优先（ts 是完成时刻）
      }
      let endTs = ts(last);
      if (commits) {
        commitCount = 0;
        // 上界锚定一次（顺延前原窗末）：滚动 endTs 会让连续 ≤2h 的 commit 链式外推无上界（无关 commit 被桥入）
        const cutoff = endTs + GAP_SPLIT_MIN * 60000;
        for (const c of commits) {
          const cMs = c * 1000;
          if (!(cMs > startTs)) continue;
          if (cMs > cutoff) break; // 升序 → 其后更晚；距原窗末 >2h 中断不桥接
          if (cMs > endTs) endTs = cMs;
          commitCount += 1;
        }
      }
      execMs = endTs - startTs;
      prevEndTs = endTs;
      prevEndIdx = last.__xi;
    }

    const attemptNums = fixers.filter((f) => Number.isFinite(f.attempts)).map((f) => f.attempts);
    features.push({
      feature: k,
      exec_min: Number.isFinite(execMs) ? round1(Math.max(execMs, 0) / 60000) : null,
      time_source: timeSource,
      commits: commitCount,
      attempts: fixers.length === 0 ? 0 : (attemptNums.length > 0 ? Math.max(...attemptNums) : fixers.length),
      gate_rounds: gates.length,
      gate_green: gates.length > 0 ? groupGateGreen(gates) : null,
      fixer_rounds: fixers.length,
      review_verdicts: reviews
        .filter((e) => e.verdict !== undefined && e.verdict !== 'started')
        .map((e) => e.verdict),
      usage: usages.length > 0 ? usageTotals(usages) : USAGE_MISSING,
    });
  }

  const allUsages = list.filter((e) => e.type === 'usage');
  return {
    run_id: anchor ? (anchor.run_id ?? null) : null,
    slug: anchor ? (anchor.slug ?? null) : null,
    time_source: groups.size === 0 ? 'none' : (hasDoneEvents ? 'events' : 'approx'),
    features,
    totals: {
      features: features.length,
      exec_min: round1(features.reduce((s, f) => s + (Number.isFinite(f.exec_min) ? f.exec_min : 0), 0)),
      gate_rounds: features.reduce((s, f) => s + f.gate_rounds, 0),
      fixer_rounds: features.reduce((s, f) => s + f.fixer_rounds, 0),
      attempts: features.reduce((s, f) => s + f.attempts, 0),
      usage: allUsages.length > 0 ? usageTotals(allUsages) : USAGE_MISSING,
    },
  };
}

const round2 = (v) => Math.round(v * 100) / 100;
const round1 = (v) => Math.round(v * 10) / 10;

/** spikes.jsonl 只读解析：坏行跳过、读失败 = 空；type==='spike'（容错：无 type 字段但 outcome 合法也计）。 */
function readSpikeRows(root) {
  let text;
  try {
    text = readFileSync(path.join(root, 'spikes.jsonl'), 'utf8');
  } catch {
    return []; // 文件缺失 → 全 0（spike 漏斗是可选数据源）
  }
  const VALID = new Set(['go', 'pivot', 'kill']);
  const rows = [];
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    let o;
    try {
      o = JSON.parse(line);
    } catch {
      continue; // 坏行跳过不崩
    }
    if (!o || typeof o !== 'object' || Array.isArray(o)) continue;
    const outcome = typeof o.outcome === 'string' ? o.outcome.trim().toLowerCase() : null;
    if (o.type === 'spike' || (o.type === undefined && VALID.has(outcome))) rows.push({ ...o, outcome });
  }
  return rows;
}

/**
 * 跨 run 价值汇总（direction-first-slim B4）。`runs` 为各 run 的 computeRunMetrics 结果；
 * spike_funnel 是 log-root 级指标：**无论 --run/--last 都聚合全量 $SOCAI_LOG_ROOT/spikes.jsonl，不随 run 选择过滤**
 * （fullSpikes 可显式传入已解析行，便于单测；不给则从 root 读）。
 */
export function computeSummary(runs, { root, fullSpikes } = {}) {
  // Gate 效能：跨所选 run 按 gate 名聚合 checks/catches（checks 来自各 run 的 gate_checks_by_name）
  const gateEffectiveness = {};
  for (const r of Array.isArray(runs) ? runs : []) {
    const checks = r && typeof r.gate_checks_by_name === 'object' && r.gate_checks_by_name ? r.gate_checks_by_name : {};
    const catches = r && typeof r.gate_catches_by_name === 'object' && r.gate_catches_by_name ? r.gate_catches_by_name : {};
    for (const [name, c] of Object.entries(checks)) {
      if (!Number.isFinite(c) || c <= 0) continue;
      const b = gateEffectiveness[name] || (gateEffectiveness[name] = { runs: 0, checks: 0, catches: 0 });
      b.runs += 1;
      b.checks += c;
      const cat = catches[name];
      b.catches += Number.isFinite(cat) ? cat : 0;
    }
  }
  for (const b of Object.values(gateEffectiveness)) {
    if (b.checks > 0) b.catch_rate = round2(b.catches / b.checks);
  }

  // Review ROI
  const sum = (fn) => (Array.isArray(runs) ? runs.reduce((s, r) => s + (r && Number.isFinite(fn(r)) ? fn(r) : 0), 0) : 0);
  const rounds = sum((r) => r.review_rounds);
  const blockers = sum((r) => r.blockers_caught);
  const bySeverity = { security: 0, 'data-loss': 0, crash: 0, acceptance: 0 };
  for (const r of Array.isArray(runs) ? runs : []) {
    const b = r && r.blockers_by_severity;
    for (const k of Object.keys(bySeverity)) {
      if (b && Number.isFinite(b[k])) bySeverity[k] += b[k];
    }
  }

  // Spike 证伪漏斗（log-root 级；fullSpikes 只收对象行，防注入 null/原始值崩）
  const spikes = Array.isArray(fullSpikes)
    ? fullSpikes.filter((r) => r && typeof r === 'object')
    : readSpikeRows(root);
  const funnel = { total: spikes.length, go: 0, pivot: 0, kill: 0 };
  let spikeMinSum = 0;
  let spikeMinCount = 0;
  for (const s of spikes) {
    if (s.outcome === 'go') funnel.go += 1;
    else if (s.outcome === 'pivot') funnel.pivot += 1;
    else if (s.outcome === 'kill') funnel.kill += 1;
    if (Number.isFinite(s.duration_min)) {
      spikeMinSum += s.duration_min;
      spikeMinCount += 1;
    }
  }

  // Delivery（avg_rework_ratio 只对 finished run 求均值，不拿烂尾 run 污染）
  const list = Array.isArray(runs) ? runs : [];
  const finished = list.filter((r) => r && r.unfinished === false);
  const reworkNums = finished.map((r) => r.rework_ratio).filter((v) => Number.isFinite(v));
  // avg_parallel_speedup：只对 max_concurrency≥2 且加速比为数字的 run 求均值（串行/无 spawn run 不稀释并行收益）
  const parallelNums = list
    .map((r) => (r && Number.isFinite(r.max_concurrency) && r.max_concurrency >= 2 && Number.isFinite(r.parallel_speedup)
      ? r.parallel_speedup
      : null))
    .filter((v) => v !== null);

  return {
    gate_effectiveness: gateEffectiveness,
    review_roi: {
      rounds,
      unavailable: sum((r) => r.review_unavailable),
      blockers_caught: blockers,
      blocker_per_round: rounds > 0 ? round2(blockers / rounds) : null,
      by_severity: bySeverity,
      total_review_min: round1(sum((r) => r.review_min)),
    },
    spike_funnel: {
      ...funnel,
      avg_min: spikeMinCount > 0 ? round1(spikeMinSum / spikeMinCount) : null,
    },
    delivery: {
      completed_runs: finished.length,
      unfinished_runs: list.length - finished.length,
      features_passed: sum((r) => r.features_passed),
      diff_lines: sum((r) => r.diff_lines),
      avg_rework_ratio: reworkNums.length > 0 ? round2(reworkNums.reduce((s, v) => s + v, 0) / reworkNums.length) : null,
      avg_parallel_speedup: parallelNums.length > 0 ? round2(parallelNums.reduce((s, v) => s + v, 0) / parallelNums.length) : null,
    },
  };
}

const COLS = [
  ['run_id', 44], ['schema', 5], ['total', 7], ['gap', 7], ['exec', 7], ['wall', 6], ['加速比', 6],
  ['review', 7], ['轮/un', 6], ['fixer', 7], ['轮', 3], ['stop', 4], ['gate', 4], ['trig', 5],
  ['feat', 5], ['diff', 8], ['g拦', 3], ['blk', 3], ['首通', 5], ['返工比', 6],
];

function fmtMin(v) { return Number.isFinite(v) ? v.toFixed(1) : String(v); }

function gateMark(v) { return v === true ? '✓' : v === false ? '✗' : 'n/a'; }

/** --slug 匹配单条 run：任一事件 slug 字段相等，或文件名 run_id 以 `-<slug>` 结尾（坏行/读失败 → 只靠后者）。 */
function runMatchesSlug(file, slug) {
  let text;
  try {
    text = readFileSync(file, 'utf8');
  } catch {
    text = '';
  }
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    let e;
    try {
      e = JSON.parse(line);
    } catch {
      continue;
    }
    if (e && e.slug === slug) return true;
  }
  return file.replace(/\.jsonl$/, '').endsWith(`-${slug}`);
}

/** 「执行段（per feature）」节内容：每 run 一张小表 + 合计行（valueSummaryLines 同款只读渲染）。 */
function execReportLines(runs) {
  if (!Array.isArray(runs) || runs.length === 0) return ['（无 run → 执行段无内容）'];
  const usageCell = (u) => {
    if (!u || u.usage_missing === true) return 'usage_missing';
    const extra = u.usage_missing_events > 0 ? `（${u.usage_missing_events} 事件无 tokens）` : '';
    // cost 缺失事件存在时不能裸报 $0（未知花费 ≠ 花费为 0）：$? 占位，已知部分照常显示
    const costPart = u.cost_missing_events > 0
      ? `${(u.cost_usd ?? 0) > 0 ? `$${u.cost_usd}+?` : '$?'}（${u.cost_missing_events} 事件无 cost）`
      : `$${u.cost_usd ?? 0}`;
    return `${u.tokens ?? 0}t / ${costPart}${extra}`;
  };
  const lines = [];
  for (const r of runs) {
    const ex = r && r.exec;
    if (!ex) continue;
    lines.push(`- \`${r.run_id ?? '(unknown)'}\`（time_source: ${ex.time_source}）`, '');
    if (!Array.isArray(ex.features) || ex.features.length === 0) {
      lines.push('  （无带 feature 标记的事件 → 执行段无 feature 行）', '');
      continue;
    }
    lines.push(
      '  | feature | exec_min | time_source | attempts | gate 轮 | fixer 轮 | gate | review verdicts | commits | usage |',
      '  |---|---|---|---|---|---|---|---|---|---|',
    );
    for (const f of ex.features) {
      lines.push(`  | ${f.feature} | ${f.exec_min ?? 'n/a'} | ${f.time_source} | ${f.attempts} | ${f.gate_rounds} | ${f.fixer_rounds}`
        + ` | ${gateMark(f.gate_green)} | ${(f.review_verdicts || []).join(',') || '-'} | ${f.commits ?? 'n/a'} | ${usageCell(f.usage)} |`);
    }
    const t = ex.totals || {};
    lines.push(`  合计 — features ${t.features ?? 0} · exec_min ${t.exec_min ?? 'n/a'} · gate 轮 ${t.gate_rounds ?? 0}`
      + ` · fixer 轮 ${t.fixer_rounds ?? 0} · attempts ${t.attempts ?? 0} · usage ${usageCell(t.usage)}`, '');
  }
  return lines;
}

/** stderr 执行段一行摘要（跨所选 run 求和）。 */
function execStderrLine(runs) {
  const list = Array.isArray(runs) ? runs : [];
  const feats = list.reduce((s, r) => s + (r && r.exec && r.exec.totals ? r.exec.totals.features : 0), 0);
  const fixer = list.reduce((s, r) => s + (r && r.exec && r.exec.totals ? r.exec.totals.fixer_rounds : 0), 0);
  const tokens = list.reduce((s, r) => s + (r && r.exec && r.exec.totals && Number.isFinite(r.exec.totals.usage.tokens) ? r.exec.totals.usage.tokens : 0), 0);
  const missing = list.reduce((s, r) => s + (r && Array.isArray(r.exec && r.exec.features)
    ? r.exec.features.filter((f) => f.usage && f.usage.usage_missing === true).length : 0), 0);
  return `执行段 — feature ${feats} · fixer 轮 ${fixer} · usage tokens ${tokens}`
    + `${missing > 0 ? `（usage_missing ${missing} feature）` : ''}`;
}

function reportRows(runs) {
  return runs.map((r) => [
    String(r.run_id ?? '(unknown)').slice(0, 44),
    r.schema,
    fmtMin(r.total_min),
    fmtMin(r.gap_min),
    fmtMin(r.exec_min),
    r.wall_min == null ? 'n/a' : fmtMin(r.wall_min),
    Number.isFinite(r.parallel_speedup) ? String(r.parallel_speedup) : 'n/a',
    fmtMin(r.review_min),
    `${r.review_rounds}/${r.review_unavailable}`,
    fmtMin(r.fixer_min),
    String(r.fixer_rounds),
    String(r.human_stops),
    gateMark(r.final_gate_green),
    r.review_trigger_rate,
    `${r.features_total}/${r.features_passed}`,
    `${r.diff_lines}行`,
    String(r.gate_catches),
    String(r.blockers_caught),
    r.first_pass_rate,
    Number.isFinite(r.rework_ratio) ? String(r.rework_ratio) : 'n/a',
  ]);
}

function reportTableLines(runs) {
  const header = COLS.map(([h, w]) => h.padEnd(w)).join('  ');
  const lines = reportRows(runs).map((row) => row.map((c, i) => String(c).padEnd(COLS[i][1])).join('  ').replace(/\s+$/, ''));
  return [`    ${header}`, ...lines.map((l) => `    ${l}`)];
}

function reportMarkdown(runs, meta) {
  const cols = ['run_id', 'schema', 'repo', 'unfinished', 'total_min', 'gap_min', 'exec_min', 'exec_fallback',
    'review_min', 'review_rounds', 'review_unavailable', 'fixer_min', 'fixer_rounds', 'human_stops',
    'stop_status', 'final_gate_green', 'distill', 'recall', 'review_trigger_rate',
    'features_total', 'features_passed', 'diff_lines', 'diff_files', 'gate_catches', 'blockers_caught',
    'first_pass_rate', 'fixer_recovery_rate', 'rework_ratio', 'plan_review_early_stops'];
  const md = [
    '# socai eval report',
    '',
    `- 生成: ${new Date().toISOString().replace(/\.\d+Z$/, 'Z')}（\`node socai-batch.mjs report${meta.howArg}\`）`,
    `- 日志根: \`${meta.root}\`（jsonl 只读；本文件覆盖写）`,
    `- run 数: ${runs.length}（候选 ${meta.files} 个 jsonl）`,
    '',
    `| ${cols.join(' | ')} | weak_topics(≤8) |`,
    `|${cols.map(() => '---').join('|')}|---|`,
    ...runs.map((r) => `| ${cols.map((c) => (c === 'final_gate_green' ? gateMark(r[c]) : String(r[c] ?? ''))).join(' | ')} | ${(r.weak_topics || []).join(',')} |`),
    '',
    '## 价值与效能汇总（跨 run）',
    '',
    ...valueSummaryLines(runs.length > 0 || meta.summary.spike_funnel.total > 0 ? meta.summary : null),
    '',
    '## 执行段（per feature，exec-report）',
    '',
    ...execReportLines(runs),
    '',
    '## 口径（08 spec 修订版公式，schema:1→2 归一后计算）',
    '',
    '- total_min：run_start→run_finish 相邻事件间隔和；**>2h 的间隔拆 `gap_min` 不计工时**；无 run_finish → 到最后事件；`unfinished` = 无 run_finish 或 `status:aborted`（blocked 是机械循环自身停点，不算 unfinished）',
    '- exec_min：Σ（executor spawn 起点（`started_ts` 真起跑，缺则事件 ts——ts 是完成时刻）→ 下一条 gate/review）；**run 无 spawn 事件 → 回退 batch_start → 下一条 gate/review**（`exec_fallback:true`，schema:1 旧 run 因此低估）；reviewer spawn 的窗口归 review',
    '- wall_min/parallel_speedup/max_concurrency（并行面，三字段原子：**run 无 executor spawn → 三者全 null**；run 级 `spawn_window` 标窗基 `started_ts`|`fallback`）：wall = run_finish−run_start（缺 finish 取最后事件 ts）；加速比 = exec_min/wall_min 保留 2 位（wall≤0 或无 exec 窗 → null）；最大并发 = executor spawn 区间（起点 `started_ts` 优先、`duration_ms` 收口；无 started_ts 回退事件 ts，无 duration 回退 spawn→下一条 gate/review 近似窗；端点定不了的 spawn 不计）的最大重叠数，同刻相接不算重叠',
    '- review_min：Σ（gate/fixer/reviewer-spawn → 连续 review 类事件，**含 review 类 infra**（infra where 命中 review），止于最后一条 review 类事件）；review_rounds = 有 verdict 的 review 事件（`started`/`unavailable` 不计）；`review_unavailable` 单列',
    '- fixer_min：Σ（fixer → 下一条 gate；无后续 gate = 未收敛不计）；fixer_rounds = fixer 事件数',
    '- human_stops：run_finish `blocked|aborted`=1、`done`=0、无 run_finish=1；stop_reason 见下',
    '- final_gate_green：组 = feature（schema:1 归一为 batch:N），组内红 gate 其后同组无 pass → false（I4 口径泛化）；gate 三态：exit → result(scripts_check) → run-3 多键（test_gate/hack_count/commit_msg 全 pass 才绿；spec_sync 仅 fail 记红；skipped/N/A 中性）',
    '- distill：run_finish.distill 归一（ingested:N | skipped_clean | failed:<r> | missing）；recall：开工 recall 事件 `status,hits`',
    '- review_trigger_rate：`review_required:true` 的 gate 事件 / 全部 gate 事件',
    '- features_total/features_passed：gate 事件按 feature 分组（schema:1 归一为 batch:N）；组内最后一条 gate pass 且红 gate 其后同组有 pass → 该组过；**全 neutral 组（只读/研究 run，无真跑 gate）不计 features**（features_total=0 → first_pass_rate=`n/a`）',
    '- diff_lines/diff_files：**每 feature 只取最后一条带值的 gate 事件求和**（lines/files 每键独立，同批反复重跑不重复累加）；`risk.lines`/`risk.files` 缺失时读 gate 顶层 `diff_lines`/`files`（schema:1 顶层为 legacy fallback，数字或数字字符串都收）',
    '- gate_catches/gate_catches_by_name：gate 事件里失败检查项计数——schema:2 取 `gates[]` 里 `exit!==0` 的项按 name 计；schema:1/无 `gates[]` → gateState 红记 1（名缺省 `unknown`）；skipped/N/A（`gate_skipped:*` 名、`result:skipped`/`n/a`）不算 check 也不算 catch，不进 gate_effectiveness 分母（不产虚假 catch_rate:0「纯摩擦」行）',
    '- blockers_caught/blockers_by_severity：review 事件 `blocker[]` 条目数与 severity 分桶（security/data-loss/crash/acceptance，schema:1 无数组 → 0）；concerns_fix_now/concerns_defer 按 `concern[].disposition` 计（其它 disposition 不进桶）',
    '- first_pass_rate：全程未触发 fixer 且最终 gate 绿的 feature / 总 feature；fixer_recovery_rate：触发过 fixer 且其后组最终绿 / 触发过 fixer 的 feature；无 feature/无 fixer → `n/a`',
    '- rework_ratio：(review_min+fixer_min)/total_min 保留 2 位小数；`total_min<=0 → null`（不产 NaN/Infinity）；schema:1 的 review/fixer 计时窗口有重叠，**rework_ratio 可 >1（不是百分比上限）**，schema:2 口径更准',
    '- plan_review_early_stops：`plan_review` 事件 `early_stop:true` 次数（生产写入方 `socai-call plan-review --slug`）',
    '- gate_effectiveness.catch_rate：跨所选 run 按 gate 名聚合 catches/checks——0 拦截的 gate 是「纯摩擦」候选，真拦截的才留',
    '- spike_funnel：**log-root 级**读 `$SOCAI_LOG_ROOT/spikes.jsonl`（不随 --run/--last 过滤）；坏行跳过、文件缺失全 0；avg_min 只对带数字 `duration_min` 的行求均值',
    '- delivery.avg_rework_ratio：只对 `unfinished:false` 且 rework_ratio 为数字的 run 求均值（烂尾 run 不拉偏）',
    '- 执行段（exec）：每 feature 行 = exec_min（`time_source: events`=feature_start/done 事件对精算；`approx`=jsonl 事件窗（前一 feature 末事件或 run_start → 本 feature 末事件，中间最近 executor spawn 顶到窗起）+ target_repo git commit 时间（窗内计 commits、距顺延前原窗末 ≤2h 的 commit 顺延窗口末且不链式外推、>2h 不桥接）；run 无 feature_done 事件恒 approx）、attempts（fixer attempts 累计值取最大，schema:1 用 round 归一）、gate_rounds/gate_green（与价值段同口径）、review_verdicts（按 feature 归组的 verdict）、usage（feature 归属 usage 事件合计；缺失或事件无 feature 字段 → usage_missing）',
    '',
    '## 停止原因',
    '',
    ...(runs.filter((r) => r.stop_reason).map((r) => `- \`${r.run_id}\`（${r.stop_status ?? 'no-finish'}）：${r.stop_reason}`)),
    '',
  ];
  return md.join('\n');
}

/** 「价值与效能汇总（跨 run）」节内容（summary 为 null → 一行占位）。 */
function valueSummaryLines(summary) {
  if (!summary) return ['（无 run 也无 spike 数据）'];
  const lines = [];
  const geNames = Object.keys(summary.gate_effectiveness);
  if (geNames.length === 0) {
    lines.push('Gate 效能：（所选 run 无可判定的 gate 检查项）');
  } else {
    lines.push('Gate 效能（checks=可判定检查项次数；catch_rate=拦截率，0 拦截的 gate 是纯摩擦候选）：', '');
    lines.push('| gate | runs | checks | catches | catch_rate |');
    lines.push('|---|---|---|---|---|');
    for (const [name, b] of Object.entries(summary.gate_effectiveness)) {
      lines.push(`| ${name} | ${b.runs} | ${b.checks} | ${b.catches} | ${b.catch_rate ?? 'n/a'} |`);
    }
  }
  const rr = summary.review_roi;
  const sev = rr.by_severity;
  lines.push('');
  lines.push(`Review ROI：rounds ${rr.rounds} · unavailable ${rr.unavailable} · blockers_caught ${rr.blockers_caught}`
    + `（security ${sev.security} / data-loss ${sev['data-loss']} / crash ${sev.crash} / acceptance ${sev.acceptance}）`
    + ` · blocker/round ${rr.blocker_per_round ?? 'n/a'} · total_review_min ${rr.total_review_min}`);
  const sf = summary.spike_funnel;
  lines.push(`Spike 证伪漏斗（log-root 级，不随 --run 过滤）：total ${sf.total} = GO ${sf.go} · PIVOT ${sf.pivot} · KILL ${sf.kill}`
    + ` · avg_min ${sf.avg_min ?? 'n/a'}`);
  const d = summary.delivery;
  lines.push(`Delivery：completed_runs ${d.completed_runs} · unfinished_runs ${d.unfinished_runs} · features_passed ${d.features_passed}`
    + ` · diff_lines ${d.diff_lines} · avg_rework_ratio ${d.avg_rework_ratio ?? 'n/a'}`
    + ` · avg_parallel_speedup ${d.avg_parallel_speedup ?? 'n/a'}`);
  return lines;
}

/** report 主流程：选 run → 逐条算 → 人读表 stderr + REPORT.md 覆盖写 +（--json）stdout 单行。 */
/**
 * 原生编排 report（B3 断链修复）：输入 = .socai/<slug>/decisions.log + feature_list.json
 *（status/commit/finished_at）+ hook-denies.log 行数。指标：attempts（fixer 行数）/ infra_fails
 *（event=infra 行数）/ hook_denies / decisions_total / unknown_ratio / passed·stopped·aborted 计数 /
 * finished_at 跨度；token/duration 依赖 spawn usage（run 循环独占），原生编排下由 Claude Code
 * transcript 度量，report 不再提供——输出 note 标注。
 * decisions.log 不存在 → 返回 null（调用方回落 legacy jsonl 路径）；否则 exit 0。
 */
function runNativeReport(opts, { out, err }) {
  const cwd = path.resolve(opts.cwd || process.cwd());
  const slugDir = path.join(cwd, '.socai', opts.slug);
  if (!existsSync(path.join(slugDir, 'decisions.log'))) return null;
  let rows = [];
  let bad = [];
  try {
    ({ rows, bad } = withLedgerCwd(cwd, () => readLog(opts.slug)));
  } catch (e) {
    err.write(`⚠️ report: decisions.log 读失败（按空账本计）: ${e.message}\n`);
  }
  const unknownId = unknownSituationId(); // 决策表 unknown 兜底 id（表路径模块相对，不随 cwd）
  const byEvent = (event) => rows.filter(({ rec }) => rec.event === event).length;
  const unknown = rows.filter(({ rec }) => rec.situation === unknownId).length;
  const decisionsTotal = rows.length;
  const hookDenies = (() => {
    try {
      return readFileSync(path.join(slugDir, 'hook-denies.log'), 'utf8').split('\n').filter((l) => l.trim()).length;
    } catch {
      return 0; // hook 未装 / 未拦过 → 0（降级不 fail）
    }
  })();
  let features = [];
  try {
    const fl = JSON.parse(readFileSync(path.join(slugDir, 'feature_list.json'), 'utf8'));
    if (Array.isArray(fl)) features = fl;
  } catch { /* feature_list 缺/坏 → 状态计数全 0（只报账本面，不 fail） */ }
  const statusCount = (name) => features.filter((e) => e && e.status === name).length;
  const finished = features
    .map((e) => (e && typeof e.finished_at === 'string' ? Date.parse(e.finished_at) : NaN))
    .filter((t) => Number.isFinite(t));
  const metrics = {
    decisions_total: decisionsTotal,
    bad_lines: bad.length,
    attempts: byEvent('fixer'),
    infra_fails: byEvent('infra'),
    hook_denies: hookDenies,
    unknown,
    unknown_ratio: decisionsTotal === 0 ? 0 : Math.round((unknown / decisionsTotal) * 100) / 100,
    passed: statusCount('passed'),
    stopped: statusCount('stopped'),
    aborted: statusCount('aborted'),
    features_total: features.length,
    finished_span_min: finished.length >= 2
      ? Math.round(((Math.max(...finished) - Math.min(...finished)) / 60_000) * 10) / 10
      : null,
  };
  const note = 'token/duration 由 Claude Code transcript 度量，report 不再提供（原生编排无 spawn usage 事件）';
  const span = metrics.finished_span_min === null ? 'n/a' : `${metrics.finished_span_min}min`;
  err.write(`socai report（native）— slug=${opts.slug}：决策账本 ${decisionsTotal} 行（bad ${metrics.bad_lines}）\n`);
  err.write(`  attempts(fixer)=${metrics.attempts} · infra_fails=${metrics.infra_fails} · hook_denies=${metrics.hook_denies}`
    + ` · unknown=${metrics.unknown}/${decisionsTotal}（${metrics.unknown_ratio}）\n`);
  err.write(`  features total=${metrics.features_total} passed=${metrics.passed} stopped=${metrics.stopped}`
    + ` aborted=${metrics.aborted} · finished 跨度 ${span}\n`);
  err.write(`  ⚠️ ${note}\n`);
  try {
    writeFileSync(path.join(slugDir, 'REPORT.md'), [
      `# report（native）— ${opts.slug}`,
      '',
      `- decisions_total: ${metrics.decisions_total}（bad_lines ${metrics.bad_lines}）`,
      `- attempts(fixer): ${metrics.attempts}`,
      `- infra_fails: ${metrics.infra_fails}`,
      `- hook_denies: ${metrics.hook_denies}`,
      `- unknown: ${metrics.unknown}/${decisionsTotal}（ratio ${metrics.unknown_ratio}）`,
      `- features: total=${metrics.features_total} passed=${metrics.passed} stopped=${metrics.stopped} aborted=${metrics.aborted}`,
      `- finished_at 跨度: ${span}`,
      '',
      `> ${note}`,
      '',
    ].join('\n'));
    err.write(`report: REPORT.md → ${path.join('.socai', opts.slug, 'REPORT.md')}\n`);
  } catch (e) {
    err.write(`⚠️ report: REPORT.md 写失败: ${e.message}\n`);
  }
  if (opts.json === true) writeJson(out, { mode: 'native', slug: opts.slug, metrics, note });
  return 0;
}

export function runReport(opts, { env, out, err }) {
  // B3 迁移：--slug 且 <cwd>/.socai/<slug>/decisions.log 在 → 原生编排指标（决策账本 + feature_list +
  // hook-denies.log）；账本缺 → 回落下方 legacy runs/*.jsonl 路径（--run/--all/--last 语义不变）。
  if (opts.slug !== undefined) {
    const native = runNativeReport(opts, { out, err });
    if (native !== null) return native;
  }
  const root = logRoot(env);
  const runsDir = path.join(root, 'runs');
  const files = existsSync(runsDir)
    ? readdirSync(runsDir).filter((f) => f.endsWith('.jsonl')).sort()
    : [];
  const how = [
    opts.run !== undefined ? 'run' : null,
    opts.slug !== undefined ? 'slug' : null,
    opts.all === true ? 'all' : null,
    opts.last !== undefined ? 'last' : null,
  ].filter(Boolean);
  if (how.length > 1) {
    err.write(`${USAGE}\nreport: --run / --slug / --all / --last 只能给一个\n`);
    return 2;
  }
  let selected = files; // 默认 --all
  if (opts.run !== undefined) {
    selected = files.filter((f) => f.replace(/\.jsonl$/, '') === opts.run || f.startsWith(opts.run));
    if (selected.length === 0) {
      err.write(`report: 无匹配 --run ${opts.run}（${runsDir} 共 ${files.length} 个 jsonl）\n`);
      return 2;
    }
    if (selected.length > 1) {
      err.write(`report: --run ${opts.run} 前缀歧义，命中 ${selected.length} 条，请给全 run_id\n`);
      return 2;
    }
  } else if (opts.slug !== undefined) {
    // current/<slug> 指针优先；无指针/指针失效 → 事件 slug 或 run_id 后缀 `-<slug>` 扫描（jsonl 只读）
    const pointerId = readRunId(env, opts.slug);
    if (pointerId && files.includes(`${pointerId}.jsonl`)) {
      selected = [`${pointerId}.jsonl`];
    } else {
      const hits = files.filter((f) => runMatchesSlug(path.join(runsDir, f), opts.slug));
      if (hits.length === 0) {
        err.write(`report: 无匹配 --slug ${opts.slug}（${runsDir} 共 ${files.length} 个 jsonl）\n`);
        return 2;
      }
      if (hits.length > 1) {
        err.write(`report: --slug ${opts.slug} 命中 ${hits.length} 条，请给 --run 全 run_id\n`);
        return 2;
      }
      selected = hits;
    }
  } else if (opts.last !== undefined) {
    const n = Number(opts.last);
    if (!Number.isInteger(n) || n <= 0) {
      err.write(`${USAGE}\nreport: --last 须为正整数\n`);
      return 2;
    }
    selected = files.slice(-n);
  }

  const runs = [];
  for (const f of selected) {
    let evs;
    try {
      evs = readFileSync(path.join(runsDir, f), 'utf8')
        .split('\n')
        .filter((l) => l.trim())
        .map((l) => { try { return JSON.parse(l); } catch { return null; } })
        .filter(Boolean);
    } catch (e) {
      err.write(`⚠️ report: 读 ${f} 失败，跳过: ${e.message}\n`);
      continue;
    }
    if (evs.length === 0) {
      err.write(`⚠️ report: ${f} 无可解析事件，跳过\n`);
      continue;
    }
    runs.push(computeRunMetrics(evs, { env }));
  }

  const howArg = opts.run !== undefined ? ` --run ${opts.run}`
    : (opts.slug !== undefined ? ` --slug ${opts.slug}` : (opts.last !== undefined ? ` --last ${opts.last}` : ' --all'));
  // spike_funnel 是 log-root 级指标（聚合全量 spikes.jsonl，不随 --run/--last 过滤）
  const summary = computeSummary(runs, { root });
  err.write(`socai report — ${runs.length}/${files.length} run（jsonl 只读；*未完见 unfinished；口径详见 REPORT.md）\n`);
  for (const line of reportTableLines(runs)) err.write(`${line}\n`);
  err.write(`    gap_min = >2h 中断拆出不计工时；轮/un = review_rounds/review_unavailable；trig = review_trigger_rate；`
    + `feat=f/p diff=总行 g拦=gate拦截 blk=blocker 首通=first_pass 返工比=(review+fixer)/total；`
    + `wall=挂钟加速比=exec/wall（无 spawn 三者 n/a）\n`);
  const sf = summary.spike_funnel;
  if (runs.length > 0 || sf.total > 0) {
    const gateTotal = runs.reduce((s, r) => s + (Number.isFinite(r.gate_catches) ? r.gate_catches : 0), 0);
    const blockerTotal = runs.reduce((s, r) => s + (Number.isFinite(r.blockers_caught) ? r.blockers_caught : 0), 0);
    err.write(`价值汇总 — gate拦截 ${gateTotal} / review BLOCKER ${blockerTotal} / spike GO ${sf.go}·PIVOT ${sf.pivot}·KILL ${sf.kill}\n`);
    const driftRuns = runs.filter((r) => (r.events_drift || 0) > 0);
    if (driftRuns.length > 0) {
      err.write(`⚠️ events_drift — ${driftRuns.length} 条 run 混入手拼事件（blockers_caught 等数字被低估，见 jsonl）: `
        + `${driftRuns.map((r) => `${r.run_id.slice(-24)}:${r.events_drift}`).join(' ')}\n`);
    }
    err.write(`${execStderrLine(runs)}\n`);
  }

  const reportPath = path.join(root, 'REPORT.md');
  try {
    mkdirSync(root, { recursive: true });
    writeFileSync(reportPath, reportMarkdown(runs, { root, files: files.length, howArg, summary }));
    err.write(`report: REPORT.md → ${reportPath}\n`);
  } catch (e) {
    err.write(`⚠️ report: REPORT.md 写失败: ${e.message}\n`);
  }
  if (opts.json === true) writeJson(out, { runs, count: runs.length, summary });
  return 0;
}

// ---------- main ----------

/**
 * 主入口。返回退出码（不直接 process.exit，便于单测）。
 * @param {string[]} argv 默认 process.argv.slice(2)
 * @param {{env?:object, stdout?:object, stderr?:object}} hooks 测试注入
 */
export async function main(argv = process.argv.slice(2), hooks = {}) {
  const env = hooks.env || process.env;
  const out = hooks.stdout || process.stdout;
  const err = hooks.stderr || process.stderr;

  const [cmd, ...rest] = argv;
  // N1：--help/-h 无论有无子命令都打 USAGE 到 stdout、exit 0（进 dispatch 前拦，免被 parseFlags 当未知 flag）。
  if (cmd === '--help' || cmd === '-h' || rest.includes('--help') || rest.includes('-h')) {
    out.write(`${USAGE}\n`);
    return 0;
  }
  if (cmd !== 'plan-next' && cmd !== 'plan-revise' && cmd !== 'verify' && cmd !== 'review-done' && cmd !== 'finish' && cmd !== 'report' && cmd !== 'resume' && cmd !== 'anchor' && cmd !== 'doctor' && cmd !== 'run' && cmd !== 'flip') {
    err.write(`${USAGE}\n`);
    return 2;
  }
  let opts;
  try {
    // report 的 --json/--all 是布尔 flag；finish 的 --json 取 '{…}' 值——按命令注入，不共用 BOOL_FLAGS
    opts = parseFlags(rest, cmd === 'report' ? ['json', 'all'] : cmd === 'plan-next' ? ['ready-set'] : cmd === 'run' ? ['dry-run', 'json', 'init-only'] : []);
  } catch (e) {
    err.write(`${USAGE}\n${e.message}\n`);
    return 2;
  }
  if (cmd === 'plan-next') return runPlanNext(opts, { env, out, err });
  if (cmd === 'plan-revise') return runPlanRevise(opts, { env, out, err });
  if (cmd === 'verify') return runVerify(opts, { env, out, err });
  if (cmd === 'review-done') return runReviewDone(opts, { env, out, err });
  if (cmd === 'report') return runReport(opts, { env, out, err });
  if (cmd === 'resume') return runResume(opts, { env, out, err });
  if (cmd === 'anchor') return runAnchor(opts, { env, out, err });
  if (cmd === 'doctor') return runDoctor(opts, { env, out, err });
  if (cmd === 'run') return runRun(opts, { env, out, err, hooks });
  if (cmd === 'flip') return flipEntry(opts, { out, err });
  return runFinish(opts, { env, out, err });
}

// realpathSync 沿 socai-call.mjs:392 模式：经 symlink 调用（~/.local/bin/socai-batch）时
// argv[1] 是软链路径、import.meta.url 已被 node 解到真实路径，不等会让 main 静默不跑。
const isMain = (() => {
  try {
    return process.argv[1] && fileURLToPath(import.meta.url) === realpathSync(process.argv[1]);
  } catch {
    return false;
  }
})();
if (isMain) {
  main().then((code) => process.exit(code)).catch((e) => {
    console.error(`[socai-batch] 未捕获: ${e.stack || e.message}`);
    process.exit(1);
  });
}
