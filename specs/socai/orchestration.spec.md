# socai 编排协议 — 开工 baseline / merge target / auto 停点（行为契约）

> 行为契约的人读镜像：agent 行为 GWT 是 SSOT；脚本行为机械口径以 test-fixtures/*.test.mjs 为准，冲突改文档不改代码。
> 协议层 SSOT：.claude/skills/socai/SKILL.md；机械校验：node --test test-fixtures/protocol-baseline.test.mjs。

## 开工 baseline（三选一，计划会话写进 run.json）

```GWT
Given run 开跑且工作区可能脏（git status --porcelain 非空）
When 计划会话写 run.json（run 切 socai/<slug> 之前）
Then 必须钉死 baseline 三选一：baseline=clean-cut / baseline=wip-anchor-then-branch / baseline=reuse-head（仅 json，无 flag）
And 脏工作区且 run.json 未指定 → run exit 1 不进 executor（缺省 clean-cut 拒脏树）；禁止默默 git add -A
```

## merge target（三选一，计划会话写进 run.json）

```GWT
Given 计划会话钉 baseline 的同时
When 计划会话写 run.json
Then 必须钉死 merge target 三选一：merge=main / merge=integration:<branch> / merge=keep-branch
And git merge-base --is-ancestor main HEAD 为假，或 run.json 有 WIP 锚点 / 用户声明 main 非集成支 → 禁止默认 squash 回 main
And 收尾只按已选 target 收口（squash 到 target，或 keep-branch 留支交人）
```

## auto 停点

```GWT
Given 闸门模式 auto（非 attended）
When run 波循环自跑
Then 跳过每批 y/n；gate+fixer 自跑；spawn fixer 的唯一触发 = verdict.blocker 非空 ∨ 任一 gate exit≠0（I5，含内置 gate tree_clean/wip_head；concern/nit 永不触发 fixer——disposition fix-now|accept|defer 只 fix-now 进 carry `- [ ]`，defer 进 `- [~]`，accept 只进事件）
And review CONCERNS 不再自动修一轮再审（blocker 才修）：blocker → fixer（reason=blocker:<ids>，双通道封顶——gate:*/blocker:* 各 cap 3，attempt 真源 = decisions.log，任一类满 → STOP fixer_exhausted:<类>）→ delta 重审；concern 按 disposition 落 carry 或只进事件
And reviewer 不可用不计 infra_fails 也不 STOP（I12）：review-done 第 1 次 → review_retry 全量重试；第 2 次 → carry 记 ⚠️ review_unavailable 后继续，finish 拒 done（--accept-unreviewed 接受）
And 停点以 run-loop 节停点清单为准
And 不停：仅因 is-high-risk 命中或 risk: high
And attended = --max-waves 1：波末出状态卡 exit 0 等人看过再跑，不在波内问 y/n
```

## auto 无人值守（默认推荐路线，禁问）

```GWT
Given 闸门模式 auto（长时间挂起，人不在）
When 遇到任何非停点的决策点
Then 禁止任何形式提问/等确认（不问 commit / 进下一批 / baseline / 合支 / 审计划还是审结果）
And 一律走默认推荐路线，假设记 progress.md：
  | 决策点 | auto 默认 |
  |---|---|
  | 脏树未指定 baseline | run exit 1 停（缺省 clean-cut 拒脏树；要带脏进须 run.json baseline=reuse-head） |
  | merge target 未指定 | keep-branch |
  | 「用户本能 vs 实际」表填不出 2 行 | 目标原文+bug-memory 推 2 行，记 AUTO_ASSUMED=1 继续 |
  | 批间过渡 / review 通过 / 收尾最终确认 | 不停不问，直接进下一批 / 按 merge target 收口 |
  | 目标不清楚 | 按最合理解释前进并记假设；仅完全无法形成可执行目标时停（等同 BLOCKER） |
```

## 高风险写手（打包 / SEA / 权限 / sidecar 类）

```GWT
Given 子 plan risk: high 且属打包 / SEA / 权限 / sidecar 类
When run 派写手
Then 须满足其一：配了 roles.executor_high_risk，或子 plan 声明了产物验收字段（完整语义见 B05）
And 只记账 HIGH_RISK_WEAK_EXECUTOR=1 不算完成
```

## 收尾产物测量（acceptance.artifact，B05）

```GWT
Given 任一子 plan 含独占行 acceptance.artifact: kind=app-size max=<N>M measure=du-app [path=<dir>]
When 全批 done 收尾（或该批 gate 后）
Then run 必须对每份声明了字段的子 plan 跑 bash .claude/skills/socai/_runtime/check-artifact.sh <子plan>
And 量的是 mount 后安装 .app 的 du -sm，≤ max 才过（--check / staging 数字不得顶替）
And 脚本非 0（超标或找不到 .app/.dmg）→ 停，回 fixer 或喊人（auto 停点「产物验收失败」即此命令非 0）
And 子 plan 无 acceptance.artifact 字段 → exit 0（跳过），不阻塞收口
```

## 执行日志（$SOCAI_LOG_ROOT，默认 ~/.local/share/socai/logs）

```GWT
Given /socai 开工且 run-log.sh 可用
When run 落定 slug / baseline / merge / executor / reviewer（后三者取 run.json）
Then run 必须 `run-log.sh start` → 计划落盘后 `snapshot-plans --from .socai/<slug>` → recall event → 收尾 `finish --status done|blocked|aborted`；任何中断路径（blocked/放弃/会话将断）都必须 finish 清 current/ 指针
And 开工 start 前 current/<slug> 已存在 → 报有烂尾 run，先 finish 或续跑；日志不得 commit 进目标仓
And 事件 schema（字段集 / origin / topics / schema:1 映射）以 test-fixtures/run-log.test.mjs 与 usage-event.test.mjs 为准
```

```GWT
Given runs/ 下已有 jsonl
When `socai-batch report [--run <id> | --all | --last N] [--json]`
Then report 从 jsonl 实算 9 指标 + 价值字段与跨 run summary；公式与除零口径以 socai-batch.test.mjs / exec-report.test.mjs 为准；jsonl 100% 只读，人读表到 stderr、`--json` 到 stdout
And `--slug` 且 decisions.log 在 → 输入改决策账本+feature_list+hook-denies（token/duration 归 transcript）
```

## 证伪前后取舍（/socai-spike vs /socai）

```GWT
Given 方向未证 / 需求有歧义 / 技术前提未实测 / plan-review 第一关打 ❌（SPIKE_REQUIRED）
When 走 /socai-spike 快速证伪
Then 切临时分支 spike/<slug>，动工前在 .socai/spike-<slug>.md 写 ≤10 行（单假设 + 最小实验动作 + 客观 Pass / Fail 判据）
And 明文禁止直接 merge / squash 回 main（原型不得混入主干）
And 关闭五件套/spec-sync/whitelist 门禁，不要求生产级结构
And 确定性任务不强制走 spike，直接 /socai（守 ADR 0001）
```

```GWT
Given 探针结束（单次时间盒，只做 1 轮最小探针）
When `run-log.sh spike --slug S --hypothesis "…" --outcome go|pivot|kill`
Then $SOCAI_LOG_ROOT/spikes.jsonl 追加 1 行规范 JSON，不碰 runs/ 与 current/、不污染目标仓 git
And 裁决三选一：GO（带走锚点/坑点进正式 /socai）｜PIVOT（改假设再开）｜KILL（立即止损删支）；落完裁决清理 spike/<slug> 分支
```

```GWT
Given 正式 /socai 开工（产五件套前）
When 计划会话 spawn 只读 Scout（只读 Explore）扫目标相关 file:line 锚点
Then 锚点落 repo-notes.md（计划会话不碰源码——零渗漏铁律不变）
```

## 评估基线（改前改后必跑 report 对照，mechanical-loop B8）

```GWT
Given 改 prompt / gate / 流程（含 SKILL、executor/reviewer 协议、socai-batch 口径）前后
When 想知道「改完了没有 / 改好没有」
Then 各跑一条真实 run 并 `socai-batch report --last 1 --json`，对照 `docs/socai-eval-baseline.md`（总时长、review/轮、fixer/轮、人工介入）
And 基线数字只能来自 report 对真实 jsonl 的实算，禁止手抄推算占位
And 实测与基线冲突 → 以实测为准更新基线文档，不回头改代码或推算
And `unfinished:true` 的 run 不进时长对照；`exec_fallback:true` 的 exec 列不可比
```

## 收尾蒸馏（distill，自进化闭环）

```GWT
Given 本 run jsonl 含 gate 红 / fixer / CONCERNS / infra / 假绿标 任一（触发判定见 socai-batch.test.mjs）
When 收尾（run_finish 前评估）
Then 收尾会话 spawn 蒸馏器（模板 _runtime/distill.prompt.md）→ `finish --distill=done` 收口；质量闸（四元组 lesson / 防回归断言 / trigger_keywords / 根因未核实标「待核」）见 distill.prompt.md
And 全绿无波折 → 豁免蒸馏，finish --json 记 distill=skipped_clean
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
Given feature_list.json 已过 validator 门、executor 已 commit 本批
When `socai-batch.mjs plan-next` 选下一批，或 `verify --base <batch_base>` 验批
Then 消费方只读 stdout 单行 JSON 的 `next` 决策，不自己翻 JSON / 读 progress 记账；validator 非 0 不得进 executor
And 无 .socai/<slug>/feature_list.json → plan-next exit 2（stderr 指向 initializer 五件套）；Markdown 批次表退路已删，不再 source:markdown
And 选批 / 前置 gate / tamper / 事件字段等机械口径以 socai-batch.test.mjs 为准
And plan-next --ready-set 按依赖 + 白名单互斥选并行候选（全 entry 有 wave 时取最小 wave 集），互斥规则以 socai-batch.test.mjs 为准；next 为数组，与单条模式形状不同
```

## initializer 产物（五件套，mechanical-loop B6）

```GWT
Given 计划会话（spawn 的方案 subagent 同样不碰源码）开工且目标非 trivial
When initializer 产五件套到 .socai/<slug>/
Then ① feature_list.json（一 entry = 一个可独立验证的行为，≤300 行 / ≤8 文件，test_cmd 定向，数组序即 depends_on，risk:high 的 whitelist 与 spec_sync 必填）② feature_list.orig.json（产出即快照；plan 修订/加 sweep/改 entry → 重新快照）③ init.sh（幂等：起依赖 + 跑冒烟，exit code 反映健康）④ repo-notes.md（≤60 行种子：目录地图/怎么跑测/已知坑/不变量）⑤ 00-master.md 只留意图，不含批次清单
And plan 修订走 `socai-batch.mjs plan-revise` 一条命令（落盘 + orig 重快照 + 事件一体），每 feature ≤2 次，超限 exit 1 拒改
```

```GWT
Given 五件套写完
When 进 executor 之前
Then 必须跑 `node feature-list.mjs .socai/<slug>/feature_list.json`，validator 非 0 不得进 executor（BLOCKER 级，auto 也不得跳）
And auto 模式下非 trivial 目标无合法 JSON → STOP，不降级 markdown；NN-<topic>.spec.md 降为可选（risk:high 且 steps 写不下时才写，路径放 entry.spec_path）
```

## 每批核心循环（四动词：plan-next → spawn executor → verify → review-done，mechanical-loop B7）

```GWT
Given feature_list.json 已过 validator 门
When run 跑每批循环
Then 四动词机械推进：plan-next（选下一条 + 落 .socai/<slug>/feature-<id>.prompt.md）→ spawn executor（开工仪式）→ verify（gate）→ review-done（verdict 消费）；机械口径以 socai-batch.test.mjs 为准
```

## run 脚本循环（socai-script-orchestrator：run-init 初始化 + run-loop-serial 串行闭环）

```GWT
Given 五件套齐且 goal 可得（--goal 或 run.json），要脚本跑循环
When `socai-batch.mjs run --slug <slug> --parallel 1`（非 dry-run）
Then 初始化（--from 拷五件套 / doctor / run-log start / 分支）后进波循环：启动清「已无分支」残留 worktree；每波重读 feature_list.json 取 ready-set，波头记 batch_base 追 progress wave 行；逐 entry worktree → spawn → verify（账本面主仓 cwd，git/gate 面 worktree）→ fixer ≤3 轮换 prompt 重验（attempt 真源 = jsonl fixer 事件）→ cherry-pick 三查（纯 sha / 恰一 commit / `--` 分隔）+ pick 后 whitelist 树校验（不等 = 半合拒）+ merge + teardown → artifact 走 check-artifact
And 停点一律 stdout 单行 {next:"STOP",reason,feature} + exit 1：波内停点 worktree 留证（spawn INFRA ≥2 / fixer_exhausted / INVALID_COMMIT_SHA / NOT_SINGLE_COMMIT / MERGE_VERIFY_FAILED / MERGE_CONFLICT（--abort 回滚）/ 非冲突失败（翻回 + flip 事件）/ artifact_failed）；波末 WAVE_GATE_FAILED:<n>（wave_cmd 全量门非 0，cherry-pick 不回滚）/ REVIEW_CHECKPOINT:<n>（review_waves 阶段审 blocker，cherry-pick 同不回滚，检查点非门 infra/warn 继续）；--max-waves 到 → 状态卡 exit 0 不收口
And readySet 空 → runFinish done 收口（distill required 则打印 prompt 路径等人）；循环里不放判断——run 只读 verify 的 next 与停点
```

```GWT
Given executor 收到 spawn prompt（entry + 分支 + 仓目录 + repo-notes/init.sh 路径）
When executor 开工仪式
Then 按序：pwd → git log --oneline -10 → 读 repo-notes.md → bash init.sh → 复述 ≤5 行（id + test_cmd + e2e_cmd + 白名单）→ 动手
And init.sh 非 0 → 立即停，回报 `BLOCKER env: init.sh exit N <输出尾部>`，不动手改任何源码
```

```GWT
Given executor 收工
When commit 前后
Then commit 前真跑 test_cmd（全绿）与 e2e_cmd（若有），commit message 末尾 trailer `Test-Cmd: <test_cmd>` + `E2E: pass <e2e_cmd>`（无 e2e_cmd 记 n/a）
And 然后用 `socai-batch flip --slug <slug> --feature <id> --commit <sha>` 翻 `passes:true, commit:<sha>`——只改 passes 与 commit 两个字段（其余键改动 = FEATURE_LIST_TAMPERED；禁手改账本，手改绕过 flip 锁）
And 收工向 repo-notes.md 追加 ≤10 行（新发现 / 坑 / 测试命令）；>150 行时压缩最旧条目再追加
And 返回 ≤6 行摘要 + 一行 `E2E: pass <cmd>` | `E2E: n/a`
```

## 脚本编排者 run

```GWT
Given 五件套 + run.json
When socai-batch run
Then doctor 非 0 exit 2；每波 ready-set ≤ parallel；每 entry worktree + cherry-pick 三查+树校验，冲突 STOP；停点 exit 1；next:none 调 finish；不调 plan-revise、不解读摘要
And risk:high/risk.high → review→review-done：blocker→fixer→delta 复审；低风险直接 merge
And review 判过 blocker → fixer 后必须 delta 复审（verify 判 next 也审，delta_base=上轮 review head），不许未复审即 merge
And reviewFeature infra（模型挂/diff 失败）重写 .review/<id>.json 为 unavailable 占位，review-done 不吃上轮 verdict（旧 CONCERNS 烧 fixer / 旧 APPROVE 未审即 merge 是数据假）
```

## review verdict 协议（I6，mechanical-loop B1）

```GWT
Given reviewer 或 socai-call diff-review 产出 review 结论
When run 机械消费 verdict
Then 报告末尾必有 `socai-verdict` JSON 围栏；spawn prompt 给 verdict_path 时 reviewer 先落盘围栏 JSON 再输出（run 只传路径、不转录）
And spawn prompt 给 delta_base 时只审 delta_base..HEAD，不重复上轮 concern
And run 透传 gate_summary_path（.review/<feature>.gate-summary.md），reviewer 先读 gate 真值再审，已绿 gate 不重复报
And parser 容错 / severity 升降级 / 字段兼容以 test-fixtures/review-verdict.test.mjs 为准；reviewer 对抗清单与 unsure 纪律见 .claude/agents/socai-reviewer.md
```

## review-done 协议（I5 blocker-only + carry disposition + I12，mechanical-loop B4a）

```GWT
Given reviewer 已按 B1 协议落盘 verdict
When run 跑 `node socai-batch.mjs review-done --slug S --feature <id>`
Then stdout 单行 JSON 的 `next` 即决策：blocker>0 → fixer；concern 按 disposition 落 carry 或只进事件；reviewer 不可用按 review_retry → 第 2 次 carry 记 ⚠️ 后继续
And carry 行格式与事件字段以 test-fixtures/socai-batch.test.mjs 为准
```

## finish 守卫（I4：done 即真 done，mechanical-loop B4b）

```GWT
Given 要收尾
When `node socai-batch.mjs finish --slug S --status done|blocked|aborted`
Then done 即真 done：四前置（全 passes / 每 feature gate 终绿且 head 匹配 / carry 无开口 / 最后一条 fixer 之后有 gate pass）任一不满足 → exit 1 列出哪条，不收口不记 run_finish
And 无 feature_list.json → done 前置必拒（NO_FEATURE_LIST；Markdown 退路已删）；blocked|aborted 无前置但 --reason 必填，仍须能 finish 清 current/ 指针
And passes:true 的 entry.commit 必核：`git cherry HEAD <commit>` 非 0 或出 `+` 行 → NOT_MERGED 拒（无从验证 ≠ 验证通过）
And 四前置逐条判定与拒绝码以 test-fixtures/socai-batch.test.mjs 为准
```

## feature_list 契约（I7，mechanical-loop B1）

feature_list.json 字段契约（必填/可选/errors/warnings）以 .claude/skills/socai/_runtime/feature-list.mjs 顶部注释 + test-fixtures/feature-list.test.mjs 为 SSOT。
