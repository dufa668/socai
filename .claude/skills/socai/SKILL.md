---
name: socai
description: >-
  SoCai 薄编排：initializer 产 feature_list.json 执行单元 → 每批 spawn socai-executor
  → socai-batch 机械 gate 循环 → 高风险 reviewer → 一批一 commit；编排者永不碰源码（铁律）。

  触发：/socai，「socai / v3 流程 / subagent 流水线 / 放手跑」。
---

# socai — 薄编排

只有用户显式 `/socai <目标>` 才用。你是**编排者**：**不写源码、不审**（executor/reviewer 活）。手册：docs/socai-guide.md（SoCai 源仓，命令索引）。

## ★ 铁律
**编排者永不 Read/Edit/Write 源码文件。** 只许：① 写 `.socai/<slug>/` 脚手架；② spawn executor / reviewer / 只读 Explore（按下表）；③ Bash 跑 gate。编排者一碰源码，harness 就把后续 diff 注入编排者 context（ADR 0002）。

## ★ 宿主 spawn（三选一，禁止猜）
写 progress 的 `host=`（只判一次）。`SOCAI_HOME="${SOCAI_HOME:-$HOME/.local/share/socai}"`；执行日志 `$SOCAI_LOG_ROOT` 默认 `~/.local/share/socai/logs`。

| host | 判定 | spawn | 禁止 |
|---|---|---|---|
| cursor | 有 Task/Agent 可传 subagent_type+model → `host=cursor` | Task/Agent `subagent_type=socai-executor\|socai-reviewer`，**显式传 model**（`roles.executor`/`SOCAI_EXECUTOR_MODEL`）；类型不识别 → 通用 agent+内联 agents/ 正文 | 对本批再跑 `socai-call exec` |
| trae | Trae/Trae CN 或 `.trae/` → `host=trae` | 具名 subagent（`~/.trae/agents/`）→ 通用+内联 | 猜 Task/Cursor slug |
| workbuddy | WorkBuddy/CodeBuddy → `host=workbuddy` | 自定义 agent（`~/.workbuddy/agents/`）→ skill `socai-executor` → 通用+内联 | 传他宿主 slug |
| unknown | 其余 → `host=unknown` | `socai-call exec` | 假装能 spawn |

换不了 reviewer 模型 → progress 记 `THEATER_RISK=1`（review 只当机械 gate）。

## 开工（6 步）
1. 确认目标（不清先问）；写 progress：**baseline 三选一**：`baseline=clean-cut` / `baseline=wip-anchor-then-branch` / `baseline=reuse-head`；**merge 三选一**：`merge=main` / `merge=integration:<branch>` / `merge=keep-branch`。`git status --porcelain` 非空未指定 → attended 不进 executor，先问；auto 不问，走默认 `wip-anchor-then-branch`；禁止默默 `git add -A`。main 非集成支 / 有 WIP 锚点 → 禁止默认 squash。方向未证/假设未实测 → spike 分流：/socai-spike 快速证伪（spike/<slug> 支，禁止直合 main）。切分支 `socai/<slug>`（已存在复用），不碰 main。
2. 召回教训（Bash 只 redirect）：`BUGMEM=.claude/skills/socai/_runtime/bug-memory.sh`，缺则 `$SOCAI_HOME/runtime/bug-memory.sh`；`bash "$BUGMEM" recall <slug> <人话query>` → `.socai/<slug>/bug-memory.md`（executor 读）；见 `⚠️ 降级` 标 → `progress.md` 复述。
3. **initializer 产五件套**（编排者或方案 subagent 写，不碰源码；先 spawn 只读 Explore 扫 `file:line` 锚点落 `repo-notes.md`，只回锚点）到 `.socai/<slug>/`：
   - `feature_list.json`：一 entry = 一个可独立验证的行为；**非 trivial entry（risk:high）whitelist+spec_sync 必填**。
   - `feature_list.orig.json`：产出即快照（tamper 基线）；修订/加 sweep/entry 改动 → **重新快照 orig**。
   - `init.sh`：幂等——起依赖 → 冒烟，exit code 即健康。
   - `repo-notes.md`：≤60 行：目录图/跑测法/坑/不变量。
   - `00-master.md` 只留意图，不含批次清单。`NN-<topic>.spec.md` 可选：risk:high 写不下才写，路径放 entry `spec_path`，executor 只读本批。
   - `plans/<phase>/feature_list.json` 已存在 → cp 到 `.socai/<slug>/` 并快照 orig + 跑 validator，`00-master.md` 同 cp；编排者不 Read plan 正文。
4. **validator 门**：`VALIDATOR=.claude/skills/socai/_runtime/feature-list.mjs`，缺则 `$SOCAI_HOME/runtime/feature-list.mjs`；`node "$VALIDATOR" .socai/<slug>/feature_list.json`——**validator 非 0 不得进 executor**（auto 不跳）；auto 非 trivial 无合法 JSON → **STOP，不降级 markdown**（可选 `socai-batch doctor --slug <slug>` 快检五件套）。
5. executor 模式三选一记 progress（config `roles.executor`/`SOCAI_EXECUTOR_BACKEND`）：**原生**（无外部 backend → 宿主表 spawn）/ **cursor-host**（`backend=cursor` 且 `host=cursor` → Task spawn 显式 model，不走 CLI）/ **外部**（外部 backend 或 cursor 宿主非 Cursor → cursor-cli 走 `socai-call exec`，带 `--slug <slug>`）。attended → yes 闸门；auto → 直接进。
6. 日志：`RUNLOG=.claude/skills/socai/_runtime/run-log.sh`，缺则 `$SOCAI_HOME/runtime/run-log.sh`；`bash "$RUNLOG" start --slug <slug> --goal … --host …` → `… snapshot-plans --slug <slug> --from .socai/<slug>`（*.prompt.md）→ 必记 `… event --slug <slug> --type recall --json '{"status":"ok|degraded|no-hit",…}'`。中断须 finish 清 `current/`。

## 循环四动词
0. 开批写 progress 一行 `batch_base=$(git rev-parse HEAD)`；跑 `socai-batch anchor --slug <slug>`。HEAD 仍 `wip(batch):` → **不得开下一批**（治理 commit 不算收口，喊 executor 压成最终 commit）。中断续跑先 `socai-batch resume --slug <slug>`。
1. **plan-next**：`socai-batch plan-next --slug <slug>` → 只读 stdout 单行 JSON 的 `next`；json 命中时已写 `.socai/<slug>/feature-<id>.prompt.md`，spawn 引用该路径。`next:"none"` → 进收尾。
2. **spawn executor**：按宿主表传 prompt 文件 + 分支 + 仓目录（纪律见 executor.md）。**不读其源码，只收摘要。**
3. **verify**：`socai-batch verify --slug <slug> --base "$batch_base" --feature <id>`（`--test-cmd "<测试命令>"` 兜底，argv 非路径），读 next。next=fixer → 同模式 spawn 修（gate:*/blocker:* 各封顶 3，满 → STOP）。gate 红 = plan 预估 → `socai-batch plan-revise --slug <slug> --feature <id> --whitelist "f1,f2"`（或 `--spec-sync-exempt <token>`）。next=review → stdout 的 gate_summary_path 与 delta_base 原样传 reviewer，不转录。
4. **review-done**：spawn reviewer（带 slug / delta_base / gate_summary_path；verdict 落 `.socai/<slug>/.review/<feature>.json`，gate-summary.md 先读再审）→ `socai-batch review-done --slug <slug> --feature <id>`，读 next。blocker 才修（concern/nit 永不触发 fixer），concern 由 reviewer 判 disposition；reviewer 不可用按 next 走。

## auto 路线（禁问）
`auto = 无人值守`：**停点仅四**——review BLOCKER / 产物验收失败 / fixer 满 3 / infra_fails≥2；**不停：仅因** is-high-risk/`risk: high`（照常自跑）。除四停点**禁止任何形式提问/等确认**，决策点走 **auto 默认路线**：baseline 歧义→`wip-anchor-then-branch`；merge 未指定→`keep-branch`；本能 vs 实际 2 行填不出 → 目标原文+bug-memory 推 2 行记 `AUTO_ASSUMED=1`；无法形成可执行 → 才停（等同 BLOCKER）。

## 收尾
1. 产物验收：entry / 子 plan 声明 `acceptance.artifact` → `bash $SOCAI_HOME/runtime/check-artifact.sh <plan>`（协议 specs/socai/orchestration.spec.md（SoCai 源仓）「收尾产物测量」；非 0 → 停）。
2. `socai-batch finish --slug <slug> --status done`（默认 `--distill=prepare`；reviewer 未审收口需 `--accept-unreviewed`）：finish 守卫拒绝撒谎——四前置与 gate 清单见 socai-batch 顶部 USAGE。
3. distill required → `next:"distill"` + prompt 落 `.socai/<slug>/distill.prompt.md`：socai-batch **不收口、不 spawn 任何 agent**——编排者 spawn 蒸馏器落 lesson，再 `finish --distill=done`。
4. carry 有 `- [ ]` → 收尾前加 sweep feature 清零再 finish（加 entry 必重新快照 orig）。全批 done + gate 过 + 用户最终 review（auto 模式跳过人工确认，直接收口）→ 按 merge target 收口（squash 到 target / 留支）。收口后 `socai-batch report --last 1` 对照基线。

## 不做
不自治无限重试（fixer 封顶 3，超了喊人）/ 不碰源码（铁律）/ 不在 main 上改（先切 `socai/<slug>`）/ 不自动合 main（squash 由人 yes）/ 不并行多目标。
