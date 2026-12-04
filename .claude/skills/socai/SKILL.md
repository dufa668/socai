---
name: socai
description: >-
  SoCai 薄编排：目标 → initializer 产五件套（feature_list.json 为执行单元）→ 每批 spawn socai-executor
  实现 → socai-batch 机械 gate（plan-next / verify / review-done / finish 循环四动词）→ fixer 循环 →
  高风险 spawn socai-reviewer → 每批一 commit → 末尾按开工选定的 merge target 收口。编排者永不碰源码（铁律）。
  当用户敲 /socai 给目标，或说「socai / v3 流程 / subagent 流水线 / 放手跑这个」时用。
  触发词：/socai, socai, v3 流程, subagent 流水线, 放手跑。
---

# socai — 薄编排（initializer + 循环四动词 + 机械 gate）

只有用户显式 `/socai <目标>` 才用本 skill。你是**编排者**：串场 + 管分支 + 跑 gate + 记进度。**你不写源码**（socai-executor 的活）、**不审**（socai-reviewer 的活）。瘦身细则（gate 清单 / attempts 表 / batch_base 治理收口 / distill 质量闸 / isChoiceApp node 命令）→ `docs/socai-guide.md`。

## ★ 铁律（最重要，违反则失效）
**编排者永不 Read/Edit/Write 源码文件。** 你只：① 写 `.socai/<slug>/` 脚手架（相对 cwd，在 `app/` 下跑就建 `app/.socai/`）；② spawn socai-executor / socai-reviewer / 只读 Explore（仅步 3 Scout 用）（按下表/角色，禁止猜）；③ Bash 跑 gate（`git log` / `node --test` / gate 脚本——命令输出是文本，不触发 harness 文件渗漏）。为什么：`docs/decisions/0002`——编排者一用 Read/Edit/Write 碰源码，CC harness 就把后续 diff 注入编排者 context（每批 ~20-42 行），恒定 context 破；零触碰 = 零渗漏 = 可跨窗口续。

## ★ 宿主 spawn（三选一，禁止猜）
先判定宿主、写 progress 的 `host=`（只判一次）：有 Task/Agent 工具且能传 `subagent_type`+`model` → `host=cursor`；产品名 Trae/Trae CN 或会话约定 `.trae/` → `host=trae`；WorkBuddy/CodeBuddy → `host=workbuddy`；否则 `host=unknown`（只走外部 `socai-call exec`，不假装能 spawn）。路径：`SOCAI_HOME="${SOCAI_HOME:-$HOME/.local/share/socai}"`（runtime/ gates/ agents/；执行日志 `$SOCAI_LOG_ROOT` 默认 `~/.local/share/socai/logs`，不进目标仓 git）。

| host | 怎么 spawn executor / reviewer | 禁止 |
|---|---|---|
| cursor | Task/Agent `subagent_type=socai-executor\|socai-reviewer`，**显式传 model**（config `roles.executor` / `SOCAI_EXECUTOR_MODEL`，未配用会话默认）；类型不识别 → 通用 agent + 内联 `$SOCAI_HOME/agents/…`（或项目 `.claude/agents/`）正文 | 禁止对本批再跑 `socai-call exec`（cursor-cli 冷启动 ~20-30s） |
| trae | 具名 subagent（`~/.trae/agents/`）；类型不识别 → 通用 + 内联。只用 Trae built-in 模型名 | 禁止假设有 Task / Cursor 模型 slug |
| workbuddy | 自定义 agent（`~/.workbuddy/agents/`）→ 都不行调 skill `socai-executor`（context: fork）→ 通用 + 内联。只用 WorkBuddy 模型名 | 禁止传 Cursor / Trae 专属 slug |
| unknown | `socai-call exec` | 禁止假装能 spawn 原生 subagent |

host 换不了 reviewer 模型 → progress 记 `THEATER_RISK=1`（review 仍跑，只当机械 gate 补充，不当跨模型保证）。

## 开工（6 步）
1. 确认目标（不清楚 attended 先问）；钉死并写 progress：**baseline 三选一**（`baseline=clean-cut` 干净树直切 / `baseline=wip-anchor-then-branch` 先落 WIP 锚点再切 / `baseline=reuse-head` 沿 HEAD 切）+ **merge target 三选一**（`merge=main` / `merge=integration:<branch>` / `merge=keep-branch`）。`git status --porcelain` 非空且未指定 → attended 不进 executor，先问；auto 不问，走默认 `wip-anchor-then-branch`；禁止默默 `git add -A`。main 非集成支 / 有 WIP 锚点 → 禁止默认 squash。方向未证/核心假设未实测 → 先走 /socai-spike 快速证伪（spike/<slug> 临时支，禁止直合 main），不直接进五件套。切分支 `socai/<slug>`（slug=目标 kebab，已存在复用），不碰 main。
2. 召回历史教训（Bash 只 redirect 不读内容——守零渗漏）：`BUGMEM=.claude/skills/socai/_runtime/bug-memory.sh`，缺则回退 `$SOCAI_HOME/runtime/bug-memory.sh`；`bash "$BUGMEM" recall <slug> <目标人话query>` → `.socai/<slug>/bug-memory.md` 供 executor 读；见 `⚠️ 降级` 标 → `progress.md` 复述。
3. **initializer 产五件套**（编排者或 spawn 的方案 subagent 写，均不碰源码；可读 `plans/` 当输入；产五件套前可先 spawn 只读 Explore 扫目标相关 `file:line` 锚点落 `repo-notes.md`——编排者仍不碰源码，降弱模型猜路径跑偏；Explore 只回 file:line 锚点不回代码片段，由编排者转写进 repo-notes.md）到 `.socai/<slug>/`：
   - `feature_list.json`（B1 schema）：一 entry = 一个可独立验证的行为，预期 diff **≤300 行 / ≤8 文件**，超了拆；`test_cmd` 定向（消除 TEST_CMD_BROAD）；能建真环境验证的加 `e2e_cmd`；UI 选择类产物填 `artifact`；数组序即 `depends_on`；`risk:"high"` + `paths` 标险；**非 trivial entry（risk:high）whitelist+spec_sync 必填**。
   - `feature_list.orig.json`：产出即快照（I8 tamper 基线）；修订 plan / 加 sweep / 任何 entry 改动 → **必须重新快照 orig**。
   - `init.sh`：幂等——起依赖（若有）→ 跑冒烟（启动 + 一个基础 e2e），exit code 反映健康（executor 每次开工跑）。
   - `repo-notes.md`：≤60 行种子——目录地图 / 怎么跑测 / 已知坑（bug-memory 命中提炼）/ 不变量（executor 开工必读、收工追加）。
   - `00-master.md` 只留意图（目标 / 拓扑 / Invariants / 非目标 / 根因）；**不在 00-master 含批次清单**（清单在 JSON）。`NN-<topic>.spec.md` 降为可选：仅 `risk:high` 且 steps 写不下时写，路径放 entry 的 `spec_path`，executor 只读本批。
4. **validator 门（BLOCKER 级）**：`node .claude/skills/socai/_runtime/feature-list.mjs .socai/<slug>/feature_list.json`（装到别的仓 → `$SOCAI_HOME/runtime/feature-list.mjs`）—— **validator 非 0 不得进 executor**（auto 也不得跳）；auto 下非 trivial 目标无合法 JSON → **STOP，不降级 markdown**（Markdown 退路只服务 B6 前旧 run 续跑与 socai-plan 产物）。
5. 判 executor 模式三选一记 progress（查 config `roles.executor` / `SOCAI_EXECUTOR_BACKEND`）：**原生**（未配外部 backend → 宿主表 spawn，继承会话模型）/ **cursor-host**（`backend=cursor` 且 `host=cursor` → Task spawn socai-executor 显式 model，不走 CLI）/ **外部**（claude-deepseek / dsh / codex / claude-glm，或 cursor 宿主非 Cursor → 记 cursor-cli，走 `socai-call exec`，**调用带 `--slug <slug>`**——usage 事件落 run-log，不带则 exec 的 token/cost 观测断流）。跨模型铁律：executor 与 reviewer 异模型族，换不了记 `THEATER_RISK=1`。attended → yes 闸门；auto → 直接进。
6. 执行日志：`RUNLOG=.claude/skills/socai/_runtime/run-log.sh`，缺则 `$SOCAI_HOME/runtime/run-log.sh`；`bash "$RUNLOG" start --slug <slug> --target-repo "$PWD" --goal … --mode … --baseline … --merge … --executor … --host …`（stdout 一行 run_id）→ `bash "$RUNLOG" snapshot-plans --slug <slug> --from .socai/<slug>`（含 feature_list*.json / init.sh / repo-notes.md / *.prompt.md）→ recall 后必记 `bash "$RUNLOG" event --slug <slug> --type recall --json '{"status":"ok|degraded|no-hit","hits":N}'`（recall 覆盖率是进化核心指标，B8 report 要读；gate/review/fixer 事件由 socai-batch 直写，编排者不手拼）。任何中断路径都必须 finish 清 `current/` 指针。

## 循环四动词（每批 N）
0. 开批钉 `batch_base=$(git rev-parse HEAD)` 写 progress 一行 `batch_base=<sha>`；**跑 `node socai-batch.mjs anchor --slug <slug>`（≤20 行 goal/非目标/invariants 锚定卡）钉进当批上下文**——context 压缩后 goal 不在场 = 漂移温床，~200 token/批。本批看-diff 的 gate / diff-review / is-high-risk 一律 `LT_DIFF_BASE=$batch_base`。HEAD 仍是 `wip(batch):` → 不得开下一批（verify 记 wip_head warn 非阻塞——**编排者直接喊 executor 收口压成最终 commit**，不烧 fixer；0/105 实测降级）。**跨窗口/中断续跑**：先 `node socai-batch.mjs resume --slug <slug>`（≤40 行状态卡：passes/next/fixer/carry/batch_base）再续。
1. **plan-next**：`node socai-batch.mjs plan-next --slug <slug>` → 只读 stdout 单行 JSON 的 `next`；json 命中时它已写 `.socai/<slug>/feature-<id>.prompt.md`（首行 `risk:`、次行 `tags:`，含 entry 全文 + repo-notes/init.sh 路径 + 验收命令；旧名 `batch-N.prompt.md` 不再手拼）——spawn 直接引用该路径。`next:"none"` → 进收尾。
2. **spawn executor**：按宿主表传 feature-<id>.prompt.md + 分支 + 仓目录；executor 按 `.claude/agents/socai-executor.md` 开工仪式（pwd → git log → 读 repo-notes → `bash init.sh` 非 0 停回报 BLOCKER env → 复述 ≤5 行，即旧 `<restate>`）test-first 实现 + 一 feature 一 commit（trailer `Test-Cmd:` / `E2E:`）+ 翻 passes + 回 ≤6 行摘要。三模式都**不读它改的源码，只收摘要**。
3. **verify**：`node socai-batch.mjs verify --slug <slug> --base "$batch_base" --feature <id>`（`--test-cmd "<测试命令>"` 兜底；test-gate 的 argv 是命令不是 spec 路径）→ 只读 stdout 的 `next`。内置全部 gate：tree_clean / test_gate（FAIL_TO_PASS）/ tamper 对 orig（I8）/ whitelist / spec-sync / **E2E_MISSING / TRAILER_MISSING / PASSES_NOT_FLIPPED**（扫 `base..HEAD` commit body，排除 `plans/` `.socai/` 治理 commit）+ is-high-risk（exit 0 → `next:"review"`）；`next:"fixer"` → 同模式 spawn executor 修（**双通道封顶**：gate 类 `gate:*` 与 blocker 类 `blocker:*` 各数各的、各封顶 3，任一类满 → `next:"STOP"` reason=`fixer_exhausted:<类>` 停+喊人——混计曾让 b6-3 假耗尽）。**gate 红 = `file_whitelist`/`spec_sync` 的 plan 预估问题 → `node socai-batch.mjs plan-revise --slug <slug> --feature <id> --whitelist "f1,f2"`（或 `--spec-sync-exempt <token>`）**：校验+orig 重快照+事件一条命令完成，禁止再 jq 手拼两份 JSON（site-publish 实证 9 次返工全因手拼）。`next:"review"` → 进 4；`next:"next"` → 回 1。next:"review" 时 stdout 带 gate_summary_path（已绿 gate/diff 统计/risk rule 已落盘 .socai/<slug>/.review/<feature>.gate-summary.md），spawn reviewer 时原样传该路径（编排者不转录内容）。
4. **review-done**（blocker 才修——concern/nit 永不触发 fixer）：spawn socai-reviewer（spawn prompt **必须带 slug**——reviewer 用它给 `socai-call diff-review` 传 `--slug`，不带则 usage 事件不落 run-log；**复审的 `delta_base` 原样抄 verify stdout 的 `delta_base` 字段**——verify 已机械算好「上轮 review head」，带 `delta_review:true` 时 reviewer 只审增量、禁止重开全面审，编排者不自算不记忆；verdict Bash 落盘 `.socai/<slug>/.review/<feature>.json`；把 verify 的 gate_summary_path 一并传入，reviewer 先读 gate 真值再审——已绿 gate 不重复演）→ `node socai-batch.mjs review-done --slug <slug> --feature <id>`：blocker>0 → `fixer`（reason=blocker:<ids>，封顶 3）；concern 按 `disposition`：fix-now → carry `- [ ]` / defer → `- [~]` / accept → 只进事件；review_unavailable 第 1 次 → `review_retry` 全量重试，第 2 次 → carry `⚠️` 行继续（不计 infra_fails）；timeout / 空 stderr 的 CLI 死不计 attempt，同批 `infra_fails≥2` → 停+喊人。本批收口后清 progress 的 `batch_base=`。

## auto 默认路线（无人值守，禁问）
`auto = 无人值守`（长时间挂起，人不在）：**停点仅四**——review **BLOCKER** / **产物验收失败** / **fixer 满 3** / **infra_fails≥2**；**不停：仅因** is-high-risk 命中或 `risk: high`（高风险照常自跑，只多 spawn reviewer）。除四停点**禁止任何形式提问/等确认**（不问 commit / 进下一批 / baseline / 合支 / 审计划还是审结果），决策点直接走 **auto 默认推荐路线**：baseline 歧义 → `wip-anchor-then-branch`；merge target 未指定 → `keep-branch`；「用户本能 vs 实际」表填不出 2 行 → 用目标原文 + bug-memory 推 2 行记 `AUTO_ASSUMED=1` 继续；批间过渡 / review 通过 / 收尾确认 → 不停不问；目标完全无法形成可执行 → 才停（等同 BLOCKER）。attended 每批 yes 闸门：当前状态 + 产物路径 + 下一步，问 y/n，n → 问改什么。

## 收尾（finish + distill）
1. 产物验收：entry / 子 plan 声明 `acceptance.artifact` → `bash $SOCAI_HOME/runtime/check-artifact.sh <plan>`（协议见 B05；非 0 → 停——auto 停点「产物验收失败」即此）。
2. `node socai-batch.mjs finish --slug <slug> --status done`（默认 `--distill=prepare`）：I4 守卫拒绝撒谎——passes 不全 / `NO_GATE_EVENT` / head≠entry.commit / carry 有 `- [ ]`（`[~]` defer 合法）/ `⚠️ review_unavailable` 行需 `--accept-unreviewed` / fixer 未收敛 → exit 1 列出哪条。
3. distill required → 返回 `next:"distill"` + prompt 落 `.socai/<slug>/distill.prompt.md`：socai-batch **不收口、不 spawn 任何 agent**——编排者 spawn 蒸馏器落 lesson（四元组；质量闸见 docs/socai-guide.md），再 `finish --distill=done --json '{"distill_files":[…]}'` 收口；全绿无波折 → skipped_clean 直接收口；显式跳 → `--distill=skip`。
4. carry 有 `- [ ]` → 收尾前加 sweep feature 清零再 finish（加 entry 必重新快照 orig，I8）。全批 done + gate 过 + 用户最终 review（auto 模式跳过人工确认，直接收口）→ 按 progress 的 merge target 收口（squash 到 target / keep-branch 留支交人）；删分支（keep-branch 保留）。`.socai/<slug>/` 临时脚手架，确认无 SSOT 残留后人工删。

## 不做
不自治无限重试（fixer 封顶 3，超了喊人）/ 不碰源码（铁律——Read/Edit/Write 源码一律走 socai-executor）/ 不在 main 上改（先切 `socai/<slug>`）/ 不自动合 main（squash 由人 yes）/ 不并行多目标（day-1 顺序）。
