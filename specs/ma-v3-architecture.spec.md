# socai v3 架构 — 行为契约（SSOT）

> 行为契约的人读镜像；机械口径以 test-fixtures/*.test.mjs 为准，冲突改文档不改代码。

> 目标架构 = **原生编排循环 + spine 持久 + 机械 gate 自治**。run 波循环执行已退役（ADR 0003）：
> 本文件保留为 v3 run 循环的历史行为契约，现行口径见 `specs/socai/native-orchestration.spec.md`。
> WHY 见 `docs/decisions/0001`；状态见 `AGENTS.md`。

## 设计目标与范围

- 设计目标：v2 单 session 多顶 hat 的 context 复利由 subagent 隔离+spine+机械 gate 打破，价值锚点 = reliability；为什么见 `docs/decisions/0001`。
- 范围：in = 计划会话+run（脚本编排者）+executor/reviewer backend+spine+机械 gate+risk escalation；out = v1 已否决项（见 `docs/decisions/0001`），不复活。

### 执行层：run 波循环 + 外部 backend context 隔离（已退役——历史契约，现行 spawn 口径见 specs/socai/native-orchestration.spec.md）

```GWT
Given 一个多批任务（≥3 批）
When socai-batch run 每波 spawn executor backend（外部，隔离 context + 独立 worktree），commit 后只回摘要
Then LLM 侧不吸收任何源码——run 是脚本无 context（token 账见 docs/decisions/0002）
And 任一批的代码细节不在任何 LLM 上下文
```

```GWT
Given executor 完成一个 feature，返回前
Then 必须先 commit 到 socai/<slug> 分支（trailer `Test-Cmd:` + `E2E: pass <cmd>`|`E2E: n/a`）+ 用 `socai-batch flip` 翻 passes:true, commit:<sha>（只改 passes 与 commit，禁手改账本）+ repo-notes.md ≤10 行
Otherwise 状态丢失 — spine 强制项，非建议
```

```GWT
Given roles.executor.backend 是外部 backend（EXTERNAL_EXECUTOR_BACKENDS：claude-deepseek / cursor / codex / claude-glm / dsh）
Then run 经 resolveRouting → runAgent spawn（cursor 走 cursor-agent CLI，dsh 用 `--` 防 `---` 被当 option）；原生宿主 Task spawn socai-executor 路径退役
```

### 持久层：spine（durable + resumable）

中间产物在 `.socai/<slug>/`（不进 git）：总纲 `00-master.md` 只留意图（不含批次清单）；执行单元 `feature_list.json`（+ `.orig.json` 快照）每条 entry 一个可独立验证行为（≤300 行/≤8 文件）；可选 NN-spec 仅 risk:high 时写（entry.spec_path）。executor 只读本批。run 每波记 wave / batch_base；每 entry 一个 worktree，cherry-pick 合入任务分支。

```GWT
Given 第 N 批中断（context 满 / 进程死 / 关窗）
When 新窗口 resume（读 .socai/<slug>/ + git log）
Then 从第 N 批断点继续，不重跑 1..N-1 批，不依赖会话内记忆（全在文件 + git）
Or 弱模型（effective context < 200K）
Then 每批 commit + test 把幻觉钉在 git + 测试上，爆炸半径限在一批内
```

### 自治层：机械 gate + escalation

```GWT
Given 放手模式（auto），run 波内每 entry commit 后
Then run 跑机械 gate：test / lint / spec-sync / commit-msg（确定性命令）；全过 → cherry-pick 进下一 entry/波
And test gate FAIL_TO_PASS：revert 后 fail / 恢复后 pass；实现前已绿（假先行）→ WEAK_VERIFY 拒 commit（暂存 diff + 前后双跑判定）
And auto 停点 / baseline / merge target 见 specs/socai/orchestration.spec.md（不因 is-high-risk 停；收尾不默认 squash）
```

```GWT
Given executor 已 commit、工作区 clean，progress.md 有 batch_base=<sha>
When 跑看-diff 的 gate 或 diff-review / is-high-risk
Then 须设 LT_DIFF_BASE=$batch_base（本批有 wip(batch): 时禁 HEAD~1），diff 用 $LT_DIFF_BASE..HEAD（含多笔 wip 整窗）
And 未设 LT_DIFF_BASE → 仍看暂存/工作区 diff（commit 前跑，向后兼容）；commit-msg gate 不受影响（看 log）
And 本批 HEAD 仍 ^wip\(batch\): → 不得开下一批（喊写手收口或喊人）
```

```GWT
Given socai-call 无 --timeout flag
Then exec 默认超时 3600 秒；plan-review 默认 600 秒；diff-review 自适应（adaptiveReviewTimeoutSec，min(1800, 60+2.5×diff 行数)）
```

```GWT
Given 一批 fixer/review 循环
Then gate/review 红或写手认输 → batch.attempts +1（封顶 3）；gate 挂 → spawn fixer（带失败信息）重跑，封顶 N 轮（默认 3），仍败 → 停+喊人
And timeout / 空 stderr 的 CLI 死 → 不计 attempt，同批 infra_fails +1，累计 2 → 停+喊人
```

```GWT
Given 子 plan 声明 contract: kind tauri-command
When 跑 check-source-contract.sh <子plan> <目标仓根>
Then JS invoke('X') 集合须等于 Rust #[tauri::command] 后 fn 名集合；不等或缺文件 → 非 0 打两侧 token（门在 SoCai 仓）
And 无 contract: 块 → 退出 0；risk: high 且 tags 含 tauri 且无 contract: none（附理由）→ 非 0
```

```GWT
Given run 开波、spawn 写手之前
When 抽子 plan 第一处 ^risk: high$ 或 ^risk: low$
Then 写手模型按 risk 选定（resolveRouting / roles.executor_high_risk）；high 未配 executor_high_risk → 静默回落默认写手（当前无记账事件；progress 记账是 TODO(socai-debt)）；low/缺字段 → 静默回落默认写手（同上无记账）
And 不得用 is-high-risk.sh / diff 行数 / 宽关键词派写手（那是审稿信号）
```

```GWT
Given 一批 diff 经 is-high-risk.sh 机械判定（关键词 → exit 0 打 rule=kw:<word>；路径命中 high-risk-paths.txt → exit 0 打 rule=path:<glob>）
Or git diff --stat >300 行
Then spawn 异模型 reviewer（socai-reviewer + socai-call diff-review）；trivial diff（exit 1 且非大 diff）自动过；exit 2 = infra 错不判险
And 关键词基线只含项目无关项（目标仓可放 high-risk-keywords.txt 追加）；run 不解读 diff --stat 判险
```

### bug-memory：life-kb 召回 + frontmatter 范式

计划会话第 0 步调 `bug-memory.sh recall` → `.socai/<slug>/bug-memory.md` 供 executor 读（只 redirect）；见 `⚠️ 降级` 标须在 progress.md 复述（exit 0 不阻塞）。content 头部可选 frontmatter（英文 trigger_keywords 绕 CJK 分词）：

```yaml
---
paradigm_class: sse-lifecycle   # 或 control-paradigm / ...
trigger_keywords: [eventsource, sse, reconnect, stream]
---
<原有 content>
```

recall/降级/FTS/ingest 行为契约见 specs/socai/bug-memory.spec.md（机械口径以 test-fixtures/bug-memory.test.mjs 为准）。

### plan-review：两层 5 维（方向一票否决）

`PLAN_REVIEW_DIMS` 从 15 维收敛为两层 2+3 五维：第一关（方向生死，任一 ❌ 直接早停）= 方向与更简解 / 致命假设与试错；第二关（执行防翻车，第一关全 ✅ 才审）= 依赖与隐藏影响面 / 验证真值力 / 不可逆（高危）边界。维度表与输出模板的 SSOT 是 `socai-call.mjs` 的 `PLAN_REVIEW_DIMS` 常量与 `buildPlanReviewPrompt`；`.claude/skills/socai-attack/SKILL.md` 模式 1 只镜像维度名与回落流程。

```GWT
Given socai-call plan-review <master.md> [spec.md...]
When 强模型按两层 5 维审计划
Then 报告逐行对应 5 维（缺维度写 N/A(理由)）
And 第一关任一 ❌ → 显式含「第一关不通过」与 SPIKE_REQUIRED，跳过第二关；detectPlanReviewEarlyStop 对显式早停标记返回 true
```

```GWT
Given coverageWarn 默认 dims=PLAN_REVIEW_DIMS（长度 5）、threshold=4
When 报告命中 < 4/5 维且无早停标记
Then stdout 追加 ⚠️ 强模型输出维度不全(X/5)，仍 exit 0
And 显式早停且第一关 2 维齐 → 不误报（第二关有意跳过）；dims 传非 plan-review 数组 → 无豁免，行为不变
```

记事件与模板镜像断言的机械口径以 test-fixtures 锚点为准。

被删维度归位表（零能力丢失）：

| 被删维度 | 归位到 |
|----------|--------|
| 批次大小 | `DIFF_TOO_LARGE` warning（socai-batch verify）+ socai-plan skill 自审『单批复杂度大应再拆』 |
| Spec 同步 | `check-spec-sync.sh` + `feature-list.mjs`（risk:high 缺 spec_sync/whitelist 必拒） |
| 范围清晰度 | `check-file-whitelist.sh`（越权源码必拒） |
| 对抗式退出条件 | socai-attack 模式 2 + 决策表停点（fixer_exhausted；finish 守卫随 run 循环退役，ADR 0003） |
| 半完成态可发布 / 回滚边界 | 维度 5（不可逆/高危边界） |
| Invariant/否决方案/现状拓扑/架构教条/40% 假定量 | 废止形式审查，实质内核并入维度 1 |

## 已知边界

- 机械 gate 抓机械不抓语义 → 异模型 reviewer 兜语义层（不保证全抓）；auto-fix 会螺旋 → N 封顶 + 兜底到人；跨模型 review 仍要 shell out。
