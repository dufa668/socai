# Batch 4b — socai-batch：`finish` + run-log 守卫 + distill 拼装

risk: high
tags: orchestration,finish,distill

> 修订（跨模型 review）：① distill spawn 归编排者——`socai-call exec` 在原生模式下兜底路由到未配置的外部 `claude --dangerously-skip-permissions`（`socai-backends.mjs:837` DEFAULT_ROUTING 实证）；② NO_GATE_EVENT 前置；③ 3 条 lesson 防回归断言进 finish 机械检查；④ run-log 现有测试补 `--json`（改+扩）。

## Spec（行为契约）

**`socai-batch finish --slug S --status done|blocked|aborted [--reason T] [--distill=prepare|skip|done] [--accept-unreviewed] [--json '{…}']`**
- done 前置（I4，任一不满足 → exit 1 列出哪条）：
  1. 所有 feature `passes:true`（Markdown 退路：progress 全批 done）
  2. 每 feature 最后一条 gate 事件 pass；**有 `passes:true` 的 feature 必有 ≥1 条 gate 事件且最后一条 `head==entry.commit`**（否则 `NO_GATE_EVENT:<id>`）
  3. carry 无 `- [ ]`（fix-now 未清；`[~]` defer 合法）；`⚠️ review_unavailable` 行 → 拒，除 `--accept-unreviewed`
  4. 无未收敛 fixer（最后一条 fixer 后无 gate pass）
- `blocked|aborted`：无前置，`--reason` 必填
- auto 推荐路线：carry 有 `- [ ]` → 编排者加 sweep feature（**加 entry 必重新快照 orig**，I8）→ sweep 的 reviewer prompt 注明「仅 blocker，concern 一律 disposition」→ 清零再 finish；`⚠️` 行存在且 reviewer 仍不可用 → `blocked --reason "unreviewed:<N>"`，**不**自动 `--accept-unreviewed`
- **distill 三段式（socai-batch 不 spawn 任何 agent）**：
  - `--distill=prepare`（默认）：机械判定 required / skipped_clean（jsonl 含 gate fail / fixer / review CONCERNS / infra 任一）→ required 时拼 `distill.prompt.md` + jsonl 路径落 `.socai/S/distill.prompt.md`，stdout `{"distill":"required","prompt":<path>}`——**spawn 归编排者**（原生 → spawn subagent 读 prompt；外部 → `socai-call exec`。禁止 socai-batch 自调 exec：原生模式 loadRouting 兜底 claude/haiku，会 spawn 未配置的外部 claude 带全权限）
  - 编排者蒸馏完 → `--distill=done --json '{"distill_files":[…]}'`：扫 `$SOCAI_LOG_ROOT/lessons/` 新文件 → `bug-memory.sh ingest`（B5 前降级 `ingest_failed`）→ 计数
  - 最终 `run-log.sh finish --json` 必带 `{reason, distill, carry_open, attempts_total, features_total, features_passed, unreviewed}`
- **lesson 防回归断言机械检查**（结果进 finish jsonl 的 `lesson_assertions`，违规必须出现、不阻塞）：
  - `socai-run-finish-completeness`：`logs/current/` 无 >48h 无 finish 的指针
  - `socai-dsh-rate-limit-fallback`：jsonl 无同后端 60s 内连续两条 RATE_LIMIT
  - `socai-plan-review-default`：非 trivial run 有 plan-review 事件

**`run-log.sh` finish 守卫（兜底，不依赖 socai-batch）**
- `--status done`：jsonl 存在红 gate 且其后同批无 pass → exit 1 `refuse: unresolved red gate`（`--force` 放行）；`--json` 缺 `distill` 键 → exit 1

## Test（先行）
- 全 passes + gate 全 pass + carry 空 → exit 0 + run_finish 含 `distill`
- `NO_GATE_EVENT`：passes:true 无 gate 事件 / head 不匹配 → exit 1
- carry `- [ ]` → 拒；`- [~]` → 过；`⚠️` + `--accept-unreviewed` → 过但 `- [ ]` 仍拒
- distill=prepare 只落 prompt 文件、**无子进程**；required 判定四触发各一例
- 3 条 lesson 断言各一红一绿用例
- run-log：直调 finish 有红 gate → exit 1；`--force` 放行；缺 distill → exit 1；**现有 finish 用例补 `--json '{"distill":"skipped_clean"}'`**（改+扩）
- 协议锚点：SKILL 含 `--accept-unreviewed`、`--distill=prepare`

## 验收点
- 有红 gate 的 fixture run → `socai-batch finish --status done` 与 `run-log.sh finish --status done` 都 exit 1
- prepare → prompt 文件存在且 jsonl 无新 spawn
- 全测绿

## Spec 同步
- `specs/socai/orchestration.spec.md`：finish 守卫（I4）+ distill 三段式 + lesson 断言节
- `specs/socai/bug-memory.spec.md`：ingest 可由 finish 流触发（cross-ref B5）
- `docs/socai-guide.md`：「跑一次发生了什么」收尾段

## 涉及文件白名单
- `socai-batch.mjs`
- `.claude/skills/socai/_runtime/run-log.sh`（仅 finish 守卫）
- `.claude/skills/socai/SKILL.md`（步骤 3 distill 段）
- `specs/socai/orchestration.spec.md`
- `specs/socai/bug-memory.spec.md`
- `test-fixtures/socai-batch.test.mjs`（扩）
- `test-fixtures/run-log.test.mjs`（改+扩）
- `docs/socai-guide.md`

## 回滚影响
- ✅ 独立回滚（B4a 的 verdict JSON 仍在；run-log 守卫一起回）

## 不做什么
- 不自动执行 sweep（编排者加 entry）；不自动 `--accept-unreviewed`；不做自动 merge
- socai-batch 不 spawn 任何 agent（铁律级）

## 否决方案
- distill 由 socai-call exec 自动跑（review blocker：原生模式落到未配置外部 claude 带全权限）
- review_unavailable 自动接受（宁干净 blocked）
- carry `- [ ]` 无 disposition 出口（sweep 循环）
