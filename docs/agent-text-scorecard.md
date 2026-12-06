# agent-text-scorecard（agent-text-prune-eval 收口）

> 每文件 bytes before/after + 处置决策与证据。基线 = commit `36581f2`（2026-12-05 审计基线），
> after = HEAD 现状。数据源：`node scripts/agent-text-inventory.mjs --json` 文件集 ∪ 本计划删过的文件。
> 字节口径 = `wc -c`（UTF-8 字节），与 `scripts/agent-text-inventory.mjs` 的 bytes 一致。
> opened 两列与 ablation_D 列统一 n/a：**消融实验未跑（0/9 run）**，opens 数据缺——见「实验状态」。
> 取代关系证据来源：`plans/agent-text-prune-eval/00-master.md`「取代关系表」+ 各批 commit。

| path | tier | bytes_before | bytes_after | opened_in_A | opened_in_B | replacement·evidence | ablation_D | decision |
|---|---|---|---|---|---|---|---|---|
| .claude/skills/socai/SKILL.md | 1 | 14443 | 8134 | n/a | n/a | 五件套字段规则→`_runtime/feature-list.mjs` validateFeatureList + socai-batch doctor 六检查；verify gate 全列→socai-batch.mjs runVerify + socai-batch.test.mjs；review-done 细节→runReviewDone + socai-batch.test.mjs；finish 守卫→donePreconditions + run-log.sh finish；字节锁 text-budget path ≤8192（text-budget.test.mjs） | n/a | shrink |
| docs/socai-guide.md | 1 | 16094 | 7583 | n/a | n/a | 复述节删——ADR 0001 / USAGE / distill.prompt.md / AGENTS.md 各一句指向兜底（text-budget.test.mjs probe 断言 4 个 gone 节名已删）；attempts 口径迁 eval-baseline（同 probe 5 探针）；机器行为→`socai-batch verify --help` / `lint-smoke.mjs --help`；字节锁 ≤8192 | n/a | shrink |
| .claude/agents/socai-reviewer.md | 1 | 8137 | 5965 | n/a | n/a | 模式 2 十维删→本文件 UI 5 行 + 盲区 4 行 + verdict 协议（8ad2c75 取代关系表）；协议锚 protocol-baseline.test.mjs B1/B2；铁律 3a 的 ablation:drop 回声段删 = review 裁决，ablation 未跑（括注性 spike 历史，主干由标记外前半句承载，行为侧 review-verdict.test.mjs 兜底，text-lint L9 禁回潮）；字节锁 ≤6144 | n/a | shrink |
| .claude/agents/socai-executor.md | 1 | 3934 | 2959 | n/a | n/a | 机器行为散文（verify 四 gate / E2E trailer / 翻 passes）→socai-batch.mjs runVerify + socai-batch.test.mjs 行为测试；协议锚 protocol-baseline B7；字节锁 ≤3072（text-budget.test.mjs 直断字节） | n/a | shrink |
| AGENTS.md | 1 | 2350 | 1581 | n/a | n/a | system prompt 常驻税→text-budget path:AGENTS.md ≤2048 + tier:0 ≤1536 锁；/socai-spike 入口锚 protocol-baseline B3（README/AGENTS 双侧钉死） | n/a | shrink |
| .claude/skills/socai-run/references/gates/README.md | 1 | 6842 | 1995 | n/a | n/a | gate 速查表缩表（a601a0d）；gate stderr 死指引→text-lint L1（GATE_SCRIPTS 六脚本扫描集）；字节锁 ≤2048（text-budget.test.mjs 经 inventory 口径） | n/a | shrink |
| .claude/skills/socai-plan/SKILL.md | 2 | 12744 | 4608 | n/a | n/a | plan-review 模板 SSOT→socai-call.mjs PLAN_REVIEW_DIMS + buildPlanReviewPrompt（63da415；protocol-baseline 镜像断言防漂移）；markdown 计划退路→JSON-first feature_list.json（ret-drop-markdown-fallback：无 JSON 一律 exit 2）；拆分维度表+自审清单保留（判断性，无机械等价）；tier:2 ≤20480 锁 | n/a | shrink |
| .claude/skills/socai-spike/SKILL.md | 2 | 4330 | 4176 | n/a | n/a | description ≤400B（217e13d 常驻税四文件之一，text-budget desc:max 锁）；批次 ID 断链清洗→text-lint L2（2aa7499）；3 硬约束锚 protocol-baseline B3 | n/a | shrink |
| .claude/skills/socai-attack/SKILL.md | 2 | 20176 | 2154 | n/a | n/a | 只留模式 1；模式 2 十维删→socai-reviewer.md UI 5 行 + 盲区 4 行 + verdict 协议（8ad2c75 取代关系表）；模式 1 模板镜像→socai-call.mjs PLAN_REVIEW_DIMS（protocol-baseline attack 镜像断言）；adversarial-review.md 同批删 | n/a | shrink |
| .claude/skills/socai-attack/references/bug-signatures.md | 2 | 7215 | 1282 | n/a | n/a | 还仓裁剪（8ad2c75）——bug memory 跨任务失败记忆→`_runtime/bug-memory.sh` 集成 + bug-memory.test.mjs | n/a | shrink |
| specs/socai/orchestration.spec.md | 3 | 30892 | 14451 | n/a | n/a | 脚本行为 GWT 缩成一行指向行为测试（f94a9b3；对应 test-fixtures/*.test.mjs 节首指向行）；agent 行为 GWT 不动，check-spec-sync.sh 门保 GWT 完整 | n/a | shrink |
| specs/ma-v3-architecture.spec.md | 3 | 15821 | 8183 | n/a | n/a | reviewer 协议复本删→socai-reviewer.md SSOT + protocol-baseline B1；bug-memory 展开节→specs/socai/bug-memory.spec.md（3281ee8 两 spec 加头注） | n/a | shrink |
| docs/socai-config-map.md | 3 | 4340 | 3490 | n/a | n/a | 个人绝对路径清洗→portable-paths.test.mjs L3 usersPathHits（docs/ 全树禁个人 home 绝对路径，fcd3080 清死重批） | n/a | shrink |
| docs/socai-eval-baseline.md | 3 | 7479 | 9041 | n/a | n/a | 迁移接收方（+1562B）：guide attempts/infra 口径迁入——text-budget.test.mjs probe 断言迁移内容非空（attempts 真源 / 事件表 / reason=blocker / --accept-unreviewed） | n/a | keep |
| README.md | 3 | 2601 | 2666 | n/a | n/a | 清单性文件：install.sh SKILLS= == README 表由 text-lint L6 锁定；lexi/socai-run 行删（e29d400/a601a0d），净 +65B 为新增 harness 脚本与测试行 | n/a | keep |
| docs/text-ablation-protocol.md | 3 | new | 7496 | n/a | n/a | 本计划新增——消融操作协议 SSOT（预注册规则 / 三组定义 / 单 run 流程 / 成本上限） | n/a | keep |
| specs/socai/text-budget.spec.md | 3 | new | 3760 | n/a | n/a | 本计划新增——预算口径 spec；数字 SSOT 在 scripts/text-budget.mjs BUDGETS（spec 不抄数字） | n/a | keep |
| specs/socai/gates.spec.md | 3 | 5677 | 5790 | n/a | n/a | 头注加指向行为测试（3281ee8）；agent 行为 GWT 本体不动（计划 Assumptions：只动「描述脚本行为」节） | n/a | keep |
| specs/socai/bug-memory.spec.md | 3 | 6436 | 6549 | n/a | n/a | ma-v3 展开节收拢的接收方 + 头注（3281ee8）；本体不动 | n/a | keep |
| docs/orchestration-run-20261130-crew-v6.md | 3 | 11591 | 11591 | n/a | n/a | 历史 run 记录，非 agent 指令文本；无改动 | n/a | keep |
| docs/orchestration-run-20261202-site-publish.md | 3 | 10963 | 10963 | n/a | n/a | 同上；无改动 | n/a | keep |
| docs/decisions/0001-ma-from-roleplay-to-subagent-spine-gate.md | 3 | 6527 | 6527 | n/a | n/a | WHY 载体不动（计划 Assumptions 显式豁免瘦身） | n/a | keep |
| docs/decisions/0002-v3-subagent-prototype.md | 3 | 4449 | 4449 | n/a | n/a | 同上 | n/a | keep |
| .claude/skills/socai/_runtime/distill.prompt.md | 3 | 2239 | 2239 | n/a | n/a | distill prompt 模板 SSOT——guide distill 闸删除后的指向兜底（socai-batch --distill 消费，protocol-baseline B4b 锚） | n/a | keep |
| .claude/skills/socai-run/SKILL.md | 2 | 11095 | deleted | n/a | n/a | 退役（a601a0d）——执行者纪律→socai-executor.md + `socai-batch verify --base`（取代关系表「socai-run SKILL 执行者纪律」行）；gates README 缩表保留速查；目录在 text-lint L5 allowlist 内收窄防复活 | n/a | delete |
| .claude/skills/socai-attack/references/adversarial-review.md | 2 | 6179 | deleted | n/a | n/a | 退役（8ad2c75）——review 职责→socai-reviewer.md（UI 5 行 + 盲区 4 行 + verdict 协议，取代关系表「attack 模式 2 十维」行） | n/a | delete |
| .claude/skills/lexi-find-skills/SKILL.md | 0·1 | 10319 | deleted | n/a | n/a | 与编排零引用（e29d400，取代关系表「lexi-* 三 skill：无」）——用户级 reskill install，不入本仓；L5 allowlist + desc:max/tier:0 锁防回潮 | n/a | delete |
| .claude/skills/lexi-find-skills/.lexi-skill.json | — | 118 | deleted | n/a | n/a | 同上（lexi 三 skill 同批删） | n/a | delete |
| .claude/skills/lexi-reskill-usage/SKILL.md | 0·1 | 15765 | deleted | n/a | n/a | 同上（lexi 三 skill 同批删） | n/a | delete |
| .claude/skills/lexi-reskill-usage/.lexi-skill.json | — | 120 | deleted | n/a | n/a | 同上（lexi 三 skill 同批删） | n/a | delete |
| .claude/skills/lexi-skill-creator/SKILL.md | 0·1 | 2772 | deleted | n/a | n/a | 同上（lexi 三 skill 同批删） | n/a | delete |
| .claude/skills/lexi-skill-creator/.lexi-skill.json | — | 120 | deleted | n/a | n/a | 同上（lexi 三 skill 同批删） | n/a | delete |
| .claude/skills/lexi-skill-creator/scripts/quick_validate.py | — | 5303 | deleted | n/a | n/a | 同上（lexi 三 skill 同批删） | n/a | delete |
| .lt-current | — | —（未入库：gitignore 运行时指针） | —（不在仓） | n/a | n/a | v2 退役指针——docs/ md 引用清零（fcd3080 清死重批）；gates/pre-commit.sh 仅存 v2 兼容识别；无独立 lint 锚（如实记：L4 禁的是 lt-plan/lt-execute/lt-review skill 名，不含本指针） | n/a | delete |

## 实验状态

如实记录——**消融实验未跑，0/9 run**：

- harness 已建：`scripts/prepare-text-condition.mjs`（三组 worktree + manifest）、
  `scripts/transcript-opens.mjs`（泄漏审计）、`scripts/ablation-judge.mjs`（盲化 + 机械分 + judge 分 +
  `--summary`）、`docs/text-ablation-protocol.md`（协议 SSOT），由 test-fixtures/ablation-harness.test.mjs 盖住。
- **D 未算**：`--summary` 未产出任何 D，预注册剪枝规则（协议①）**未触发**。本表全部
  keep/shrink/delete 决策均按人工审查做出（取代关系 / 失真清洗 / 常驻税），与消融判定无关。
- 补跑路径：协议⑥（单 run 流程命令序列）+ 协议⑨（成本上限：先 smoke 3 run = T1 × {A,B,C} × 1，
  harness 无需修正则计 replicate 1 再补 6 run；9 run ≤13.5h 墙钟，单 run ≤90min）。
- 补跑前须知（协议未随本批改，按此注释执行并在 run 目录 NOTES.md 记偏差）：标记段已按
  review 裁决处置（上表 socai-reviewer.md 行 evidence 列），全仓已无 `<!-- ablation:drop -->` 段——
  协议② B 组「全仓剥标记」步骤现为 no-op，B 组差异只剩四个文档删除（guide/config-map/eval-baseline/README）。
- 协议①的「D ≥ 2 → 写明 A 多抓到了什么」分支同样待实验；scorecard 必引 run_id 的要求（协议⑩）届时回填。

## 从未被打开

待实验（opens 数据缺）——`opened_in_A` / `opened_in_B` 两列全部 n/a；`scripts/transcript-opens.mjs`
尚无任何 run 产物，「哪些文本从未被打开」无法回答，等补跑后由 opens.json 与 inventory tier 清单求交回填。

## 失败模式 → 测试/lint

本轮工作中坐实的重复失败模式，逐条挂到已有测试/lint（防回潮的机械锚）：

| 失败模式（本轮坐实） | 已有测试/lint |
|---|---|
| 手抄测试计数随提交即过期（读者无从核对） | text-lint L7 `lintHandCopiedCounts`（docs/socai-guide.md 扫描） |
| 退役声明被当协议锚（删散文即红，散文被锚锁死） | 锚点三分类（行为已覆盖→删 / 锚退役声明→删 / 判断性铁律→留 + `// keep:`）+ text-lint L8 `L8_GATE_ANCHORS`（gate 名禁作 SKILL 散文锚） |
| 个人绝对路径入库（换机即断链） | portable-paths.test.mjs L3 `usersPathHits`（docs/ 全树禁个人 home 绝对路径） |
| 行数指标 Goodhart（60 行 × 239 字符 = 14.4K，行数达标字节超标） | 字节预算锁——text-budget.test.mjs 5 断言直断字节（executor ≤3072 / reviewer ≤6144 / SKILL ≤8192 / AGENTS ≤2048 / gates-README ≤2048）+ text-budget path:* 键 |
| 死指引（gate stderr / plan-review 模板指退役流程） | text-lint L1（gate 脚本 stderr 扫描集）+ review C1 修复（1f74ce9：plan-review 模板死指引清零，模板 SSOT 进 socai-call.mjs） |
| 目标仓冷启动死链（`node socai-batch.mjs` 相对路径打不开 / validator 退路被剪） | 终局 B1 修复（PATH 形态 + `$SOCAI_HOME/runtime` 退路） |
| 幽灵命令（文档指 `socai verify` 但入口不存在，照文案敲必失败） | 终局 B2 修复（socai-call `verify` 动词落地） |
