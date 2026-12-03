# socai 编排协议 — 开工 baseline / merge target / auto 停点 / batch_base 收口（行为契约）

> 协议层 SSOT：`.claude/skills/socai/SKILL.md` 条文的行为锚点。
> 机械校验：`node --test test-fixtures/protocol-baseline.test.mjs`（字符串锚点，验条文不验模型遵守）。

## 开工 baseline（三选一，必须写入 progress）

```GWT
Given 用户 /socai 且工作区可能脏（git status --porcelain 非空）
When 编排者切 socai/<slug> 之前
Then 必须钉死 baseline 三选一并写入 progress.md：baseline=clean-cut / baseline=wip-anchor-then-branch / baseline=reuse-head
And 脏工作区且用户未指定 → 不进 executor，先问；禁止默默 git add -A
And 用户已在对话里选定的 → 直接记录，不重问
```

## merge target（三选一，必须写入 progress）

```GWT
Given 开工钉 baseline 的同时
When 编排者写 progress.md
Then 必须钉死 merge target 三选一：merge=main / merge=integration:<branch> / merge=keep-branch
And git merge-base --is-ancestor main HEAD 为假，或 progress 有 WIP 锚点 / 用户声明 main 非集成支 → 禁止默认 squash 回 main
And 收尾只按已选 target 收口（squash 到 target，或 keep-branch 留支交人）
```

## auto 停点

```GWT
Given 闸门模式 auto（非 attended）
When 批循环自跑
Then 跳过每批 y/n；gate+fixer 自跑；spawn fixer 的唯一触发 = verdict.blocker 非空 ∨ 任一 gate exit≠0（I5，含内置 gate tree_clean/wip_head；concern/nit 永不触发 fixer——reviewer 判 disposition fix-now|accept|defer，只 fix-now 进 carry `- [ ]`，defer 进 `- [~]`，accept 只进事件）
And review CONCERNS 不再自动修一轮再审（blocker 才修）：blocker → fixer（reason=blocker:<ids>，双通道封顶——gate:*/blocker:* 各数各的各 3，任一类满 → STOP fixer_exhausted:<类>）→ delta 重审；concern 按 disposition 落 carry 或只进事件
And reviewer 不可用不计 infra_fails 也不 STOP（I12）：review-done 第 1 次 → review_retry 全量重试；第 2 次 → carry 记 ⚠️ review_unavailable 后继续剩余 feature，finish 拒绝 done（--accept-unreviewed 显式接受）
And 停点仅四：review BLOCKER 连续未清（并入 fixer 类满 3：STOP fixer_exhausted:review）/ 本批或收尾产物验收失败 / 任一 fixer 通道满 3（gate 类 STOP fixer_exhausted:gate）/ infra_fails≥2
And 不停：仅因 is-high-risk 命中或 risk: high
And attended 仍每批问 y/n
```

## auto 无人值守（默认推荐路线，禁问）

```GWT
Given 闸门模式 auto（长时间挂起，人不在）
When 遇到任何非四停点的决策点
Then 禁止任何形式提问/等确认（不问 commit / 进下一批 / baseline 选择 / 合支 / 审计划还是审结果）
And 一律走默认推荐路线，假设记 progress.md：
  | 决策点 | auto 默认 |
  |---|---|
  | baseline 歧义（脏树未指定） | wip-anchor-then-branch |
  | merge target 未指定 | keep-branch |
  | 「用户本能 vs 实际」表填不出 2 行 | 目标原文+bug-memory 推 2 行，记 AUTO_ASSUMED=1 继续 |
  | 批间过渡 / review 通过 / 收尾最终确认 | 不停不问，直接进下一批 / 按 merge target 收口 |
  | 目标不清楚 | 按最合理解释前进并记假设；仅完全无法形成可执行目标时停（等同 BLOCKER） |
```

## batch_base 收口（治理 commit 不污染本批 diff）

```GWT
Given 本批功能 commit 已落且标题不是 wip(batch):
When 编排者之后自己提交 plans/ .socai/ 治理 commit
Then 先清 progress 里 batch_base=；治理 commit 不得再用旧 batch_base 跑 whitelist / spec-sync（会把治理文档算进本批 diff）
And 用新 base，或依赖 whitelist / spec-sync 对 plans/ .socai/ 的豁免
```

## 高风险写手（打包 / SEA / 权限 / sidecar 类）

```GWT
Given 子 plan risk: high 且属打包 / SEA / 权限 / sidecar 类
When 编排者派写手
Then 须满足其一：配了 roles.executor_high_risk，或子 plan 声明了产物验收字段（完整语义见 B05）
And 只记账 HIGH_RISK_WEAK_EXECUTOR=1 不算完成
```

## 收尾产物测量（acceptance.artifact，B05）

```GWT
Given 任一子 plan 含独占行 acceptance.artifact: kind=app-size max=<N>M measure=du-app [path=<dir>]
When 全批 done 收尾（或该批 gate 后）
Then 编排者必须对每份声明了字段的子 plan 跑 bash .claude/skills/socai/_runtime/check-artifact.sh <子plan>
And 量的是 mount 后安装 .app 的 du -sm，≤ max 才过；--check / staging / du resources 数字不得顶替
And 脚本非 0（超标或找不到 .app/.dmg）→ 停，回 fixer 或喊人（auto 停点「产物验收失败」即此命令非 0）
```

```GWT
Given 子 plan 无 acceptance.artifact 字段
When 收尾跑 check-artifact.sh
Then exit 0（跳过），不阻塞收口
```

## 执行日志（$SOCAI_LOG_ROOT，默认 ~/.local/share/socai/logs）

```GWT
Given /socai 开工且 run-log.sh 可用
When 编排者钉死 slug / baseline / merge / executor / reviewer
Then 必须 `run-log.sh start`，JSONL 落到 `$SOCAI_LOG_ROOT/runs/<run_id>.jsonl`（默认 `$SOCAI_HOME/logs`，SOCAI_HOME 默认 `$HOME/.local/share/socai`）
And 计划落盘后 `snapshot-plans --from .socai/<slug>` 拷贝 goal/00-master/NN-*.spec.md/progress/*.prompt.md + initializer 五件套（feature_list*.json / init.sh / repo-notes.md）
And 每批各事件 append 一条 event：schema:2 字段集固定（type、feature、exit|verdict、next?、attempts?、rule?；gate/review/fixer 由 socai-batch 直写 `origin:"batch"`，编排者/LLM 手写必须 `origin:"llm"`），兼容旧 batch 编号字段
And 开工 recall 后 append 一条 recall event（status: ok|degraded|no-hit + hits 数）
And review 事件必带 topics（≤5 个弱点主题词，review-done 直写），否则蒸馏只能看到 verdict 看不到哪里弱
And 收尾 `finish --status done|blocked|aborted`；任何中断路径（blocked/放弃/被取代/会话将断）都必须 finish 清 current/ 指针
And 开工 start 前 current/<slug> 已存在 → 报有烂尾 run，先 finish 或续跑
And 日志不得 commit 进目标仓
```

```GWT
Given runs/ 下已有 jsonl（schema:1 旧事件与 schema:2 并存）
When `socai-batch report [--run <id> | --all | --last N] [--json]`
Then 从 jsonl 实算 9 指标出表（total/gap、exec、review/轮、fixer/轮、human_stops、final_gate_green、distill、recall、review_trigger_rate），schema:1 旧字段映射后参与计算（scripts_check→result、attempt/round→attempts、缺 feature 用 batch、concerns_topics→topics、run-3 多键 gate、spawn role:reviewer|executor），输出标 `schema:"1→2"`
And 人读表恒到 stderr；`--json` 到 stdout 单行 `{runs:[…], count}`；同时覆盖写 `$SOCAI_LOG_ROOT/REPORT.md`
And jsonl 只读（report 不 append / 不改写任何事件）
And >2h 的事件 gap 拆 `gap_min` 不计工时；`unfinished` = 无 run_finish 或 status:aborted；无 spawn 事件的 run exec 回退 batch_start→首条 gate 并标 `exec_fallback`
```

```GWT
Given jsonl 里只有本机无法解析的坏行
When report 逐条读
Then 坏行跳过不崩，剩余可解析事件照常出指标；runs/ 为空 → exit 0 提示无事可报
```

```GWT
Given jsonl 已机械落盘 gate/review/fixer/plan_review 事件（schema:1 旧 run 缺 blocker[]/risk.lines/gates[] 也要安全归零）
When report 计算单 run 价值指标（direction-first-slim B4）
Then 每条 run 额外产出：features_total/features_passed（gate 事件按 feature 分组，组内最后一条 gate pass 且红 gate 其后同组有 pass → 过；schema:1 归一为 batch:N；**全 neutral 组（只读/研究 run，无真跑 gate）不计 features**——features_total=0 → features_passed=0、first_pass_rate="n/a"）
And diff_lines/diff_files 每 feature 每键只取最后一条带值的 gate 事件求和——同 feature 3 次 verify（2 挂 1 绿）只计 1 次，不得翻 3 倍；risk.lines/risk.files 缺失时读 gate 顶层 diff_lines/files（schema:1 顶层为 legacy fallback）
And gate_catches/gate_checks_by_name/gate_catches_by_name：失败检查项计数（schema:2 取 gates[] 里 exit!==0 的项按 name 计；schema:1/无 gates 数组 → gateState 红记 1 名 unknown；skipped/N/A（gate_skipped:* 名、result:'skipped'/'n/a'）不算 check 也不算 catch，不进 gate_effectiveness 分母）
And blockers_caught/blockers_by_severity（security/data-loss/crash/acceptance 四键固定数字）+ concerns_fix_now/concerns_defer（按 concern[].disposition 计）
And first_pass_rate="X/Y"（全程无 fixer 且终绿的 feature/总 feature，无 feature → "n/a"）；fixer_recovery_rate="X/Y"（触发过 fixer 且其后终绿/触发过 fixer 的 feature，无 fixer → "n/a"）
And rework_ratio=(review_min+fixer_min)/total_min 保留 2 位；total_min<=0 → null（不产 NaN/Infinity）；plan_review_early_stops=plan_review 事件 early_stop:true 次数
```

```GWT
Given 多条 run 的指标 + $SOCAI_LOG_ROOT/spikes.jsonl（可选，run-log.sh spike 写入）
When `report --json`
Then 输出 `{runs, count, summary}`（原 runs/count 字段口径不变，只新增 summary），summary 含四对象：
And `gate_effectiveness`：{ [gate]: { runs, checks, catches, catch_rate } }——catch_rate = catches/checks，一眼分「真拦截」vs「0 拦截纯摩擦」
And `review_roi`：{ rounds, unavailable, blockers_caught, blocker_per_round（rounds>0 才算，否则 null）, by_severity, total_review_min }
And `spike_funnel`：{ total, go, pivot, kill, avg_min }——log-root 级读全量 spikes.jsonl，**不随 --run/--last 过滤**；坏行跳过不崩、文件缺失/两者皆空 → 全 0 + avg_min null 仍 exit 0；type==='spike'（无 type 字段但 outcome 合法也计）
And `delivery`：{ completed_runs, unfinished_runs, features_passed, diff_lines, avg_rework_ratio }——avg_rework_ratio 只对 unfinished:false 且 rework_ratio 为数字的 run 求均值，烂尾 run 不拉偏
And 除零一律走 null，summary 与 REPORT.md 不出现 NaN/Infinity；stderr 人读表追加 feat/diff/g拦/blk/首通/返工比 列 + 尾部跨 run 摘要行；REPORT.md 新增「价值与效能汇总（跨 run）」节
And report 对 runs/*.jsonl 与 spikes.jsonl 100% 只读（REPORT.md 覆盖写是输出不是输入），生产写入链路（socai-call plan-review --slug / run-log.sh spike）到 report 消费有端到端集成测试
```

## 证伪前后取舍（/socai-spike vs /socai）

```GWT
Given 方向未证 / 需求有歧义 / 技术前提未实测 / plan-review 第一关打 ❌（SPIKE_REQUIRED）
When 走 /socai-spike 快速证伪
Then 切临时分支 spike/<slug>，动工前在 .socai/spike-<slug>.md 写 ≤10 行（单假设 + 最小实验动作 + 客观 Pass / Fail 判据）
And 明文禁止直接 merge / squash 回 main（原型代码不得借任何豁免混入主干）
And 关闭五件套（feature_list.json / orig / init.sh）、关闭 spec-sync（不跑 check-spec-sync.sh）、关闭 whitelist 门禁、不要求生产级结构
And 目标明确、无未知数的确定性任务不强制走 spike，直接 /socai（守 ADR 0001，不对清晰任务叠仪式）
```

```GWT
Given 探针结束（单次时间盒，只做 1 轮最小探针）
When `run-log.sh spike --slug S --hypothesis "…" --outcome go|pivot|kill [--duration-min N] [--note "…"]`
Then $SOCAI_LOG_ROOT/spikes.jsonl 追加 1 行规范 JSON（UTC ts；type=spike；duration_min 缺省 null）
And 非法 outcome（∉ {go, pivot, kill}）或缺 --slug → exit 2 且不写文件
And 不碰 runs/ 与 current/（spike 不写 current 指针、不 resolve_run_id、不污染目标仓 git）
And 裁决三选一：GO（带走 file:line 锚点/接口实测/坑点进正式 /socai 重写或收口）｜PIVOT（改假设再开新探针）｜KILL（立即止损删支）；落完裁决提醒清理 spike/<slug> 分支
```

```GWT
Given 正式 /socai 开工（产五件套前）
When 编排者 spawn 只读 Scout（只读 Explore）扫目标相关 file:line 锚点
Then 锚点落 repo-notes.md（编排者仍不碰源码——零渗漏铁律不变，降弱模型猜路径跑偏）
```

## 评估基线（改前改后必跑 report 对照，mechanical-loop B8）

```GWT
Given 改 prompt / gate / 流程（含 SKILL、executor/reviewer 协议、socai-batch 口径）前后
When 想知道「改完了没有 / 改好没有」
Then 各跑一条真实 run 并 `socai-batch report --last 1 --json`，对照 `docs/socai-eval-baseline.md`（总时长、review/轮、fixer/轮、人工介入）
And 基线数字只能来自 report 对真实 jsonl 的实算，禁止手抄推算占位
And 实测与基线冲突 → 以实测为准更新基线文档，不回头改代码或推算
And `unfinished:true`（aborted / 无 run_finish）的 run 不进时长对照；`exec_fallback:true` 的 run 的 exec 列不可比
```

## 收尾蒸馏（distill，自进化闭环）

```GWT
Given 本 run jsonl 含 gate 红（fail>0 / result=fail）/ fixer 事件 / review CONCERNS / infra 事件 / 假绿标 任一
When 收尾（run_finish 前评估）
Then 编排者必须蒸馏 ≥1 条四元组 lesson（症状/根因/修复/防回归断言 + frontmatter paradigm_class/trigger_keywords），落 logs/lessons/ 并 bug-memory.sh ingest
And ingest 目标可为本地 sqlite（life-kb 存在则优先 life-kb）
And 四段非空、防回归断言含可执行命令或明确禁止句式、trigger_keywords ≥3 且含 run 中实际出现过的词，否则不得 ingest
And 根因未核实 → 根因段标「待核 + 可能方向」，禁止把猜测写成事实
And run jsonl >200 行时可 spawn subagent 按 _runtime/distill.prompt.md 蒸馏
And finish --json 必带 distill=ingested:<N>|skipped_clean
```

```GWT
Given 本 run 全绿无波折（无上述任一触发）
When 收尾
Then 豁免蒸馏，finish --json 记 distill=skipped_clean
```

```GWT
Given 目标仓没有 vendored bug-memory.sh
When 开工 recall
Then 改用 $HOME/.claude/skills/socai/_runtime/bug-memory.sh，不得因仓内路径缺失直接标降级
```

```GWT
Given socai 已 commit 本批
When 跑 check-file-whitelist / check-spec-sync / check-hack-count
Then 必须用实现了 LT_DIFF_BASE..HEAD 的 gate（SoCai 全局副本，或已对齐的仓内副本）
And 目标仓旧脚本只看工作区时，clean tree 会假绿——不得当通过
And check-test-gate.sh 的参数是测试命令字符串，不是 spec.md 路径
```

## socai-batch 协议（mechanical-loop B3：plan-next / verify，脚本记账不靠 LLM）

```GWT
Given feature_list.json 已过 B1 validator 门、落在 .socai/<slug>/
When 编排者要选下一批
Then 跑 `node socai-batch.mjs plan-next --slug <slug>`，只读 stdout 单行 JSON 的 `next`，不自己翻 JSON / 读 progress 记账
And 选批机械：第一条 `passes:false` 且 `depends_on` 全 `passes:true` 的 entry（validator 以 initial:false 校验，executor 翻 passes 合法）；无 → `{"next":"none","remaining":N}`
And 无 JSON 而 progress.md 有批次表 → `source:"markdown"` 退路（债 #1）+ stderr warn；validator 非 ok / 坏 JSON / 缺参 → exit 2
And plan-next 只读，不写任何文件（prompt 文件是 B7 的事）
```

```GWT
Given executor 已 commit 本批（progress 里 batch_base=<sha>）
When 编排者跑 `node socai-batch.mjs verify --slug S --base <batch_base> --feature <id>`
Then stdout 单行 JSON 的 `next` 就是决策：`fixer`（reason=gate:<name>）/ `review`（delta_base=batch_base）/ `next`；exit 2 仅用法错
And 前置即 gate：`tree_clean`（porcelain 除 .socai/ 脚手架空）与 `wip_head`（base..HEAD 非 plans/.socai/ 治理 commit 的 subject 命中 `^wip\(batch\):`）不满足 → 记 gate 事件 + `next:"fixer"`，不是 exit 2 死路
And tamper 先于一切 eval：对比 `feature_list.orig.json` 除 passes|commit 外字段，diff → fail `FEATURE_LIST_TAMPERED`（被篡改的 test_cmd 不许先 eval）；orig 缺 → 事件记 `tamper:"skipped_no_orig"` + stderr warn，JSON 在而 orig 缺 → fail
And verify 从 entry 合成临时 spec `.socai/<slug>/.verify/<id>.spec.md`（白名单 ← entry.whitelist、Spec 同步 ← entry.spec_sync、risk:/tags:/acceptance.artifact:/contract: 行 ← entry）喂 gate——I2 只调用不改 gate；gate 目录 `$SOCAI_HOME/gates/` 优先，仓内副本须 grep 到 LT_DIFF_BASE 否则记 `gate_skipped:<name>` 跳过（旧 vendored gate 对已 commit diff 假绿）
And diff cap：`>400` 行或 `>8` 文件 → warning `DIFF_TOO_LARGE`（只观测）；gate 跑完复查 porcelain 空，否则 fail `TREE_NOT_RESTORED`
And is-high-risk `<batch_base> HEAD --explain`：exit 0 = 高风险（解析 `rule=`）、exit 1 = 低风险、exit 2 = gate 错误（fail）；`>300` 行为补充信号 → `risk:{high, rule?, lines, files}`
And gate/fixer 事件由 socai-batch 自己 append（`feature` 走 `--json` payload）：gate 事件 `{schema:2, origin:"batch", feature, head:<sha>, exit, gates:[{name,exit,ms,tail≤20行}], risk, tamper, next, reason?, attempts?}`；fixer 事件 `{reason:"gate:<name>", attempts}`——attempts 真源 = jsonl 已有 fixer 事件数 + 1（吃封顶 3）
And 用法错（缺 --slug/--base/--feature、NO_TEST_CMD、feature 不在 JSON）→ exit 2 且不记事件
```

## initializer 产物（五件套，mechanical-loop B6）

```GWT
Given 编排者（或 spawn 的方案 subagent，均不碰源码；可读 plans/ 当输入）开工且目标非 trivial
When initializer 产五件套到 .socai/<slug>/
Then ① feature_list.json（B1 schema）：一 entry = 一个可独立验证的行为，预期 diff ≤300 行 / ≤8 文件（超了拆）；test_cmd 定向（消除 TEST_CMD_BROAD 警告）；能建真环境验证的加 e2e_cmd；UI 选择类产物填 artifact；数组序即 depends_on（无依赖可并行，拓扑要对）；risk:"high" + paths 标险；非 trivial entry（risk:high）whitelist 与 spec_sync 必填
And ② feature_list.orig.json：产出即快照（I8 tamper 基线）；修订 plan（/socai-plan 后）→ 编排者重新快照，progress 记 plan_revised=N；编排者加 sweep / 任何 entry → 同样必须重新快照
And ③ init.sh：幂等——起依赖（若有）→ 跑冒烟（启动 + 一个基础 e2e），exit code 反映健康；executor 每次开工跑（B7 消费）
And ④ repo-notes.md：≤60 行种子——目录地图（路由/契约/测试在哪）/ 怎么跑测 / 已知坑（bug-memory 命中提炼）/ 不变量；executor 开工必读、收工追加
And ⑤ 00-master.md 只留意图（目标 / 拓扑 / Invariants / 非目标 / 根因），不在 00-master 含批次清单（清单在 feature_list.json）
```

```GWT
Given 五件套写完
When 进 executor 之前
Then 必须跑 `node feature-list.mjs .socai/<slug>/feature_list.json`，validator 非 0 不得进 executor（BLOCKER 级，auto 也不得跳）
And auto 模式下非 trivial 目标无合法 JSON → STOP，不降级 markdown（Markdown 退路只服务 B6 前旧 run 续跑与 socai-plan 产物）
And NN-<topic>.spec.md 降为可选：仅 risk:high 且 steps 写不下时写，路径放 entry 的 spec_path
And run-log.sh snapshot-plans 的 find 含 feature_list*.json / init.sh / repo-notes.md
```

## 每批核心循环（四动词：plan-next → spawn executor → verify → review-done，mechanical-loop B7）

```GWT
Given feature_list.json 已过 validator 门
When 编排者跑每批循环
Then 四动词机械推进：plan-next（选下一条 + 写 spawn prompt）→ spawn executor（开工仪式）→ verify（gate）→ review-done（verdict 消费）；决策只读 stdout 单行 JSON 的 next
And plan-next 写 .socai/<slug>/feature-<id>.prompt.md（spawn_prompt_path）：首行 `risk: high|low`、次行 `tags: …`（外部模式 socai-backends extractRiskField 只认 ^risk: 行，JSON entry 的 risk 选不到 executor_high_risk，review #16①），含 entry 全文 + repo-notes/init.sh 路径 + 验收命令 + paradigm_review（bug-memory.md 范式保底检索命中 → true），不再有 `<gate-summary>` 占位（真值由 verify 落盘）；只写这一个 prompt 文件、不碰其他；仍不 spawn 任何 agent
```

```GWT
Given executor 收到 spawn prompt（feature entry + 分支 + 仓目录 + repo-notes.md/init.sh 路径 + 可选 spec_path）
When executor 开工仪式（替代旧 <restate>）
Then 按序：pwd → git log --oneline -10 → 读 repo-notes.md → bash init.sh → 复述 ≤5 行（feature id + test_cmd + e2e_cmd + 白名单）→ 动手
And init.sh 非 0 → 立即停，回报 `BLOCKER env: init.sh exit N <输出尾部>`，不动手改任何源码（基础环境没确认好就在新 feature 上叠 bug 是最贵的浪费）
```

```GWT
Given executor 收工
When commit 前后
Then commit 前真跑 test_cmd（全绿）与 e2e_cmd（若有），commit message 末尾 trailer `Test-Cmd: <test_cmd>` + `E2E: pass <e2e_cmd>`（无 e2e_cmd 记 `E2E: n/a`）
And 然后把 feature_list.json 该 entry 改 `passes:true, commit:<sha>`——只改 passes 与 commit 两个字段（I12 补：verify 对比 feature_list.orig.json，passes/commit 外任何键改动 = FEATURE_LIST_TAMPERED，禁止改 steps/test_cmd/e2e_cmd/risk/paths/whitelist）
And 收工向 repo-notes.md 追加 ≤10 行（下一个 executor 需要的：文件地图新发现 / 坑 / 能跑的测试命令）；>150 行时压缩最旧条目再追加
And 返回 ≤6 行摘要 + 一行 `E2E: pass <cmd>` | `E2E: n/a`
```

```GWT
Given executor 已 commit 并翻 passes
When 编排者跑 verify --slug S --base <batch_base> --feature <id>
Then 在 gate 序列 / is-high-risk 之后机械查（fail-fast 不遮真因）：扫 `git log <batch_base>..HEAD --format=%B` 非 plans/.socai/ 治理 commit 的 body——查 range 不查 -1（编排者治理 commit 在后即假红，review #16②）：缺 `Test-Cmd:` → fail TRAILER_MISSING；entry.e2e_cmd 存在而缺 `E2E: pass` → fail E2E_MISSING；entry.passes 仍 false → fail PASSES_NOT_FLIPPED
And entry.artifact 存在 → 产物 html 跑 isChoiceApp（lint-smoke.mjs；plan-next 时产物还不存在，故挪 verify，review #16③）：选择类 UI → risk.paradigm="choice"，非选择类 → "n/a"；只记信号不 fail
And next:"review" 时 verify 自动写 .socai/<slug>/.review/<feature>.gate-summary.md（<gate-summary> 围栏：已绿 gate 及耗时 / diff 行数文件数 / 命中 risk.rule / warnings）且 stdout 带 gate_summary_path（相对路径，与 .review/<feature>.json 同目录）；next 为 fixer/next 时不写不带（编排者 spawn reviewer 时原样透传该路径，不转录内容）
```

## review verdict 协议（I6，mechanical-loop B1；消费决策 blocker-only 挪 B4a）

```GWT
Given reviewer 或 socai-call diff-review --format=json 产出 review 结论
When 编排者要机械消费 verdict（不再靠 LLM 解读 prose）
Then 报告末尾必有 `socai-verdict` JSON 围栏：{verdict, blocker, concern, nit}，finding 含 id/severity/file/line/title（+unsure?）
And parseReviewVerdict 容错顺序：`socai-verdict` 围栏 → `json` 围栏 → 裸 JSON 对象（须含 blocker 键）→ 失败 {ok:false, reason}
And severity 白名单 {security, data-loss, crash, acceptance}：blocker 项不在白名单 → parser 降为 concern + warning `downgraded:<id>`；concern/nit 项 severity=security → 无条件升 blocker + warning `upgraded:<id>`
And verdict 字段与数组不一致（verdict:APPROVE 但 blocker 非空）→ 以数组为准（blocker.length>0 ⇒ CONCERNS）+ warning
And spawn prompt 给 verdict_path 时 reviewer 先用 Bash heredoc 原样落盘围栏 JSON，再输出围栏（编排者只传路径、不转录 JSON）
And spawn prompt 给 delta_base 时只审 delta_base..HEAD，不重复上轮 concern
And 编排者透传 gate_summary_path（verify 落盘的 .socai/<slug>/.review/<feature>.gate-summary.md），reviewer 先读 gate 真值再审，已绿 gate 不重复报
And finding 可选 `evidence`/`fix`（字符串则 trim 透传，非字符串/空串忽略，缺省不注入键 = 旧格式字节级兼容）；blocker 级尽量给可执行 fix，降 fixer 转译成本
And reviewer 集成盲区 4 维（crew-v6 实证 BLOCKER，单测/typecheck 全绿拦不住）：mock 遮蔽真实边界（唯一真实交互路径全被 mock）/ 生产未接线（新参数生产调用点未传 → 死代码）/ 环境密钥全量透传（{...process.env} 进不可信上下文）/ 同构签名位置耦合（元组解构/位置参数换序 typecheck 仍绿）
And 时限 10 分钟内交卷；拿不准的降 concern 标 unsure:true，不许凑数升 blocker
And CLI：node review-verdict.mjs <file> → stdout 解析结果 JSON，ok exit 0 / ok:false exit 2
```

## review-done 协议（I5 blocker-only + carry disposition + I12，mechanical-loop B4a）

```GWT
Given reviewer 已按 B1 协议落盘 verdict（默认 `.socai/<slug>/.review/<feature>.json`，attended 兜底 `--verdict-json '<json>'`）
When 编排者跑 `node socai-batch.mjs review-done --slug S --feature <id> [--verdict-file <path>] [--reviewer <id>]`
Then stdout 单行 JSON 的 `next` 即决策（编排者不自己读 JSON 判）：blocker>0 → `fixer`（append fixer 事件 reason=blocker:<ids>，review 类 attempts 真源 = jsonl 里 blocker:* 事件数，>3 → `next:"STOP"` reason=fixer_exhausted:review 且不再记 fixer 事件）；blocker==0 → `next`
And concern disposition（parser 校验枚举 fix-now|accept|defer，缺省/非法 → defer + warning no-disposition|invalid-disposition）：fix-now → carry.md 记 `- [ ]`；defer → `- [~]`；accept → 只进事件不进 carry
And carry 行格式 `- [ ]|[~] [<feature>] <id> <severity> <file:line> <title>`；`[x]` 由 sweep feature 收工划；同 feature+id 去重不重复追加
And review 事件由 review-done 直写：`{schema:2, origin:"batch", feature, verdict, blocker/concern/nit, topics≤5（verdict 顶层 topics 优先，缺省从 finding 标题机械派生）, delta（本 run 该 feature 之前的 review 事件数，0=全量首审）, reviewer, next, attempts?}`；progress.md 镜像一行
And reviewer 不可用（解析失败/空）不计 infra_fails 也不 STOP（I12）：第 1 次 → review 事件 verdict=unavailable + `next:"review_retry"`（全量 base..HEAD 重试，stdout 无 delta 基准）；第 2 次 → carry 追加 `⚠️ review_unavailable <feature>` + `next:"next"`（不 STOP、不触发 fixer）
And 用法错（缺 --slug/--feature、feature 不在 feature_list、feature_list 校验失败）→ exit 2 且不记事件
```

## finish 守卫（I4：done 即真 done，mechanical-loop B4b）

```GWT
Given 编排者要收尾
When `node socai-batch.mjs finish --slug S --status done|blocked|aborted [--reason T] [--distill=prepare|skip|done] [--accept-unreviewed]`
Then --status done 四前置任一不满足 → exit 1 列出哪条，不收口不记 run_finish：① 所有 feature passes:true（Markdown 退路：progress 全批 done）② 每 feature ≥1 条 gate 事件且最后一条 exit=0 且 head==entry.commit（无 gate 事件 → NO_GATE_EVENT:<id>；head 不匹配 → HEAD_MISMATCH:<id>；gate 红 → GATE_RED:<id>）③ carry.md 无 `- [ ]`（`[~]` defer 合法），`⚠️ review_unavailable` 行需显式 --accept-unreviewed（accept 后 `- [ ]` 仍拒）④ 最后一条 fixer 事件之后有 gate pass（否则 FIXER_UNRESOLVED）
And blocked|aborted 无前置但 --reason 必填（缺 → exit 2）；收口后清 current/ 指针
And run-log.sh finish 守卫兜底（不依赖 socai-batch）：--status done 且 jsonl 有红 gate 其后同批无 pass → exit 1 `refuse: unresolved red gate`（--force 放行）；finish --json 缺 distill 键 → exit 1
And finish stdout 单行 JSON：`next:"distill"`（required 待蒸馏）或 `next:"finish"`（已收口），必带 {distill, carry_open, unreviewed, attempts_total, features_total, features_passed}
And run_finish 事件必带 {reason?, distill, carry_open, attempts_total, features_total, features_passed, unreviewed, lesson_assertions}
```

## distill 机械触发（三段式，mechanical-loop B4b；socai-batch 不 spawn 任何 agent）

```GWT
Given finish --status done（--distill 默认 prepare）
When 机械判定本 run jsonl 含 gate 红 / fixer / review CONCERNS / infra 任一
Then required → 拼 distill prompt（模板 _runtime/distill.prompt.md + run jsonl 路径 + lessons 目录）落 `.socai/<slug>/distill.prompt.md`，stdout `{"next":"distill","distill":"required","prompt":<path>}`——不收口、不记 run_finish、不 spawn：**spawn 归编排者**（原生 spawn subagent 读 prompt；外部交 socai-call exec；禁止 socai-batch 自调 exec——原生 routing 兜底会落到未配置的外部 claude 带全权限），蒸馏完编排者再 finish 收口
And 全绿无波折 → skipped_clean 直接收口；`--distill=skip` 显式跳过记 distill=skipped；blocked|aborted 也判 distill（required 时同样落 prompt 供事后蒸馏）
And 蒸馏完 `finish --distill=done --json '{"distill_files":[…]}'`：扫 $SOCAI_LOG_ROOT/lessons/ 新文件（清单优先，否则 mtime ≥ run_start）→ bug-memory.sh ingest 逐条（脚本缺失/失败降级记 ingest_failed，不阻塞收口）→ 计数 distill=ingested:<N> → 调 run-log.sh finish 收口
And lesson 防回归断言机械检查（结果进 run_finish 的 lesson_assertions，违规必须出现、不阻塞）：socai-run-finish-completeness（current/ 无 >48h 无 finish 的烂尾指针，排除本次收口的 run）/ socai-dsh-rate-limit-fallback（jsonl 无同后端 60s 内连续两条 RATE_LIMIT）/ socai-plan-review-default（非 trivial run（features_total>1）有 plan-review 事件）
```

## feature_list 契约（I7，mechanical-loop B1）

```GWT
Given initializer / 规划产出 .socai/<slug>/feature_list.json
When validateFeatureList（或 node feature-list.mjs <file>）跑
Then 顶层必须为数组；每个 entry：id 匹配 ^[a-z0-9-]+$ 且唯一、title 非空、steps ≥1 条、test_cmd 非空字符串、risk ∈ {low, high}、passes:false
And 可选字段：e2e_cmd / paths / depends_on / whitelist / spec_sync（{specs:[…]} 或 {exempt:token} 二选一）/ contract / artifact / tags / spec_path / commit
And errors（exit 1）：缺必填字段或类型错 / 重复 id / depends_on 引用不存在或有环 / 初始文件含 passes:true / risk:high（非 trivial）缺 whitelist 或 spec_sync
And warnings（不 fail）：test_cmd 为裸 npm test / pnpm test / cargo test / go test .（无路径/过滤器）→ TEST_CMD_BROAD:<id>
And validator 非 ok 不得进 executor（initializer 门；B3 plan-next 对中途列表以 initial:false 校验，executor 翻 passes 合法，I8 只许改 passes/commit）
```
