# socai-mechanical-loop 总纲

> 临时脚手架（lt-plan 约定）。全批完成且末批 review 通过后**人工删除** `plans/socai-mechanical-loop/`。
> 长期治理落 `specs/` + `docs/decisions/`，不落这里。

## 目标

socai 的编排循环从「LLM 读 220 行协议做记账」变成「脚本做记账，LLM 只做 plan / execute / review 三件判断」；review 从「对抗式必出 findings」变成「blocker-only + delta + 有界」；规划产物从 Markdown 批次变成 JSON feature list；记忆不依赖 life-kb。
**质量不降**（全部 gate 保留、高风险 review 保留、e2e 加硬），时长 −35~40%（run 1 推算，见 `docs/socai-eval-baseline.md`）。

**无人值守 = 又快又好**：砍的全是「既不产生速度也不产生质量」的开销（非 blocker fixer 轮、全量重审、reviewer 故障阻塞、LLM 记账），加的全是验证（真环境 e2e、tamper/finish 守卫）。机器靠 finish 拒绝撒谎让人敢睡：`done` 即真 done，`blocked` 即真需要人。

## 现状架构拓扑

```
/socai SKILL.md (220 行) ──驱动──▶ 编排者 LLM (glm-flash, Cursor)
   ├─ 写 goal / 00-master / NN-spec / progress        (Markdown, LLM 随时可改)
   ├─ spawn executor (native subagent | socai-call exec)
   ├─ 跑 gate 脚本 (bash) ── 每个 gate 一个 LLM turn
   ├─ is-high-risk (关键词 grep, 8/8 批命中) ──▶ 100% 批必 spawn reviewer
   ├─ reviewer (对抗式 prose verdict) ── CONCERNS ──▶ fixer ──▶ 全量重审
   ├─ run-log event (LLM 拼 JSON 字段, 三条 run schema 各不相同)
   └─ finish ──▶ distill (LLM 自觉, 2/3 没跑) ──▶ ingest (life-kb 不存在, 必失败)
```

实测（`~/.local/share/socai/logs/runs/`，3 条 run）：review+fixer ≈ 50% 时长；首轮 CONCERNS 7/8 批；recall 3/3 degraded；2/3 次人工介入全是基础设施（reviewer 空输出、429），零次是代码质量。

## 目标架构拓扑

```
/socai SKILL.md (≤100 行) ── 编排者 LLM 只剩三个动词：plan / spawn / 跑 socai-batch

  initializer (1 次, LLM):  feature_list.json + feature_list.orig.json
                            + init.sh + repo-notes.md + 00-master.md(只剩意图)
  loop:
    socai-batch plan-next   → 下一 feature + spawn prompt 文件              [脚本]
    spawn executor          → 开工仪式(init.sh 冒烟) → 实现 → e2e → 翻 passes → commit [LLM]
    socai-batch verify      → gate(test_cmd 定向) + risk(--explain) + tamper → review? [脚本]
    (仅高风险) spawn reviewer → JSON {blocker, concern, nit}               [LLM]
    socai-batch review-done → blocker→fixer(≤3) | concern→carry | pass→next [脚本]
  socai-batch finish        → sweep 检查 + 红 gate 守卫 + distill 触发 + run-log finish [脚本]
  socai-batch report        → 6 指标出表, 对照基线                             [脚本]
  memory: bug-memory.sh ◀──▶ $SOCAI_HOME/memory.db (SQLite FTS5, 零依赖)     [脚本]
```

差异点：① 记账 LLM→脚本（B3/B4）② review prose→JSON、全量→delta、必审→高风险才审（B1/B2）③ 执行单元 Markdown→JSON + tamper 校验（B1/B6/B7）④ 验证单测→单测+真环境 e2e（B7）⑤ 记忆外部→本地（B5）。

## Invariants（红线，全部可机器验证）

- **I1** 编排者零触碰源码（现有铁律，review 查 transcript；不新增脚本）
- **I2** 所有 gate 脚本 CLI 与退出码语义不变——socai-batch 是**调用方**不是替代；`node --test socai.test.mjs test-fixtures/*.test.mjs` 全绿
- **I3** run jsonl 由 socai-batch 写的事件字段集固定（`schema:2`）：每条含 `type, feature, exit|verdict, next?, attempts?, rule?`；LLM 直写事件必须带 `origin:llm`（可过滤）；report 两者都能读
- **I4** `finish --status done` 当且仅当：所有 feature `passes:true` ∧ 每 feature 最后一条 gate 事件 pass ∧ **有 `passes:true` 的 feature 必有 ≥1 条 gate 事件且最后一条 `head==entry.commit`（否则 `NO_GATE_EVENT:<id>`）** ∧ `carry.md` 无 `- [ ]`（fix-now 未清；`[~]` defer 合法；`⚠️ review_unavailable` 行需显式 `--accept-unreviewed`）；否则 exit 1
- **I5** auto 模式 spawn fixer 的唯一触发 = `verdict.blocker` 非空 ∨ 任一 gate exit≠0（**含内置 gate `tree_clean`/`wip_head`——WIP/脏树不是死路，是 `gate:tree_clean` → fixer 吃封顶 3**）；`concern`/`nit` 永不触发 fixer（concern 由 reviewer 判 `disposition: fix-now|accept|defer`，只 fix-now 进 carry `[ ]`）。jsonl 中每条 `fixer` 事件必带 `reason=gate:<name>|blocker:<id>`
- **I6** `severity ∈ {security, data-loss, crash, acceptance}`；blocker 项 severity 不在白名单 → parser 降为 concern；concern 里出现 `security` → 无条件升 blocker
- **I7** feature_list.json 每个 entry：`passes:false` 初始、`test_cmd` 非空、`steps`≥1、`id` 唯一、`depends_on` 无环、`whitelist?:[glob]`、`spec_sync?:{specs:[…]}|{exempt:token}`、`contract?:string`、`artifact?:string`、`tags?:[string]`——非 trivial entry（risk:high 或预期 diff>100 行）whitelist 与 spec_sync 必填（B3 verify 从 entry 合成 gate 参数）；validator 非 0 则不得进 executor
- **I8** executor 对 feature_list 只能改 `passes` 与 `commit`（verify 对比 `feature_list.orig.json`，其他字段 diff → gate fail `FEATURE_LIST_TAMPERED`）；**tamper 检查先于一切 test eval**；orig 缺失 → 事件记 `tamper:skipped_no_orig` + stderr warn，JSON 已存在而 orig 缺 → fail；orig 的 sha256 记进 `plan_snapshot` 事件
- **I9** bug-memory.sh 在 life-kb 不存在时 `doctor` exit 0 且 `STORE=sqlite`（当前 exit 非 0）
- **I10** is-high-risk：`test-fixtures/low-risk-diff` 全 exit 1、`high-risk-diff` 全 exit 0；命中必打 `rule=path:<glob>|kw:<word>`
- **I11** 高风险 feature（paths 命中或 `risk:high`）仍必过 reviewer——砍的是低风险的 review，不是高风险的
- **I12** reviewer 不可用**不再**计入 `infra_fails` 停点；改为 finish 时拒绝 `done`（见 I4）。gate/executor 的 `infra_fails≥2 → 停` 不变

## 根因分析

| 用户的问题 | 根因 | 修在哪 |
|---|---|---|
| 慢（review+fixer 50%） | 对抗 prompt × auto「CONCERNS 自动修一轮」= 结构性必跑 ≥2 轮；重审全量 | B1（JSON verdict + blocker 定义）B4（blocker-only + delta） |
| 慢（编排开销） | LLM 做记账：~10 turn/批，每 turn 带 220 行 SKILL，长 exec 后必 cache miss | B3/B4（socai-batch）B7（SKILL ≤100 行） |
| 日志不可信 | 事件由 LLM 拼，字段漂移（`scripts_check`/`result`/`round`/`attempt` 混用），batch_start 缺 | B3/B4（schema:2 由脚本写） |
| 自进化闭环死 | ① life-kb 不存在 ② distill 靠 LLM 自觉 ③ lessons 的「防回归断言」无人执行 | B5（sqlite）B4（finish 机械触发）B3/B4（断言进 verify/finish） |
| 质量（没测就过） | 验证以单测为主，无真环境 e2e；批次 900–2300 行；规划 Markdown 可漂 | B7（e2e + 开工仪式）B1/B6（JSON + tamper） |

四个根因互相独立（review 协议 / 记账 / 记忆 / 验证），合在一批会横跨 contract+logic+infra+data 四层 → 分批。

## 否决方案（ADR-lite）

- **否决：纯 CLI 驱动器（v1 `socai.mjs` 复活）**。丢 cursor-host 原生 subagent 与 IDE 配额。ADR 0001 否决的是「代码复刻判断」，记账脚本不在此列，但全 CLI 仍代价过大 → 混合：脚本记账，LLM spawn。
- **否决：删 reviewer 全靠 e2e**。run 2 symlink 逃逸、run 3 `tag.gpgsign`，都是 opus 审 glm 抓到的真 BLOCKER；非 UI 目标常建不出 e2e → 降 tier-2（I11）。
- **否决：单 agent（Claude Code 原生 + hooks）**。用户 regime = flash 模型 + 4–5h + 无人值守 + 会话被 429 杀过；单 agent 是拿质量换 ~25%。留作 B8 之后的 A/B 对照项，不在本 phase。
- **否决：并行 worktree**。唯一倍数级杠杆，但需 worktree 管理 + 依赖图，run 1 类顺序任务无收益 → 记债，下个 phase。
- **否决：信任 executor 翻 passes（Anthropic 原版）**。socai 有 `test-fixtures/fake-green` 实证；翻了也要脚本跑 `test_cmd`（I7/I8）。
- **否决：LLM 判高风险**。ADR 0001 已定（弱模型 oracle 不可靠）；重校而不是替换。

## 架构债预算

本 phase 最多 2 处 `TODO(socai-debt)`：

1. **plan-next 对 Markdown 批次（NN-spec.md）的兼容读取**。理由：B6 前 initializer 还没写 JSON；lt-plan/lt-execute 独立 skill 仍产 Markdown。何时还：B7 后首个真实 run 跑通，下个 phase 删。谁还：socai 维护者。
2. **`.codex/` `.agents/` 未跟踪宿主镜像不在白名单**。理由：origin 不明、`.agents` 与 `.claude` 已不一致、install.sh 不管理 `.codex`。何时还：决定是否纳入 install.sh（建议 ADR 0003 一并写）。谁还：用户。

## 批次清单

| 批次 | 主题 | 类型 | 架构层 | 依赖 | 半完成态可发布 | 复杂度 | risk |
|------|------|------|--------|------|----------------|--------|------|
| B1 | 契约：review verdict JSON + feature_list schema + reviewer 新协议 | root-cause | contract | 无 | ✅ | 中 | low |
| B2 | is-high-risk 重校：路径规则 + 去泛词 + `--explain` | root-cause | gate | 无 | ✅ | 小 | low |
| B3 | socai-batch：`plan-next` + `verify`（机械 gate / risk / tamper / 决策 / schema:2 事件） | root-cause | logic+infra | B1, B2 | ✅ | 中 | low |
| B4a | socai-batch `review-done`：verdict 文件协议 / blocker-only / carry disposition / review_unavailable 全量重试 / I5 落地（SKILL 2.3+2.4） | root-cause | logic | B1, B3 | ✅ | 中 | **high** |
| B4b | socai-batch `finish` + run-log 守卫：I4 前置 / NO_GATE_EVENT / distill 拼装（spawn 归编排者）/ lesson 断言 | root-cause | logic+infra | B4a, B5 | ✅ | 中 | **high** |
| B5 | bug-memory 独立化：SQLite FTS5 本地库 | root-cause | data | 无（B4 的 ingest 在 B5 前降级） | ✅ | 中 | low |
| B6 | initializer：feature_list.json + orig 快照 + init.sh + repo-notes.md | root-cause | contract→prompt | B1 | ✅ | 小 | low |
| B7 | executor 开工仪式 + e2e trailer + 翻 passes 纪律 + SKILL 瘦身 ≤100 行 | root-cause | prompt | B3, B6 | ✅ | 中 | low |
| B8 | `report`：6 指标从 jsonl 出表 + 基线文档 | root-cause（「无法度量」） | obs | B4 | ✅ | 小 | low |

symptom + scaffold = 0%。
**建议执行顺序**：B1 → B2 → B5 → B3 → B4a → B4b → B6 → B7 → B8。

## 批次依赖图

```
B1 ──┬──▶ B3 ──▶ B4a ──▶ B4b ──▶ B8
     │     │      ▲
     │     │     B5
     │     └──▶ B7
     └──▶ B6 ──▶ B7
B2 ──▶ B3
```

关键路径 B1→B3→B4a→B4b（链长 4；B4 拆分是跨模型 review 实测原 B4 ≈800 行超阈值的产物）。B8 是叶子。

## 验收方式（phase 级）

1. 全批 `node --test socai.test.mjs test-fixtures/*.test.mjs` 绿；`./install.sh --verify` ok。
2. B7 后在**本仓**做一次端到端 dry run（真 LLM executor，人工观察）：事件 jsonl 字段全程一致（I3）。
3. 下一个真实目标用新流程跑一条 run，`socai-batch report --last 1` 对照 `docs/socai-eval-baseline.md`：总时长、review 轮数、fixer 轮数、人工介入。偏了就以实测为准更新基线，不回头改推算。（时长假设注：B2 的 review 率收益在 B6 粒度落地后才显现——run 1/2 实测批批 >300 行；−35~40% 主要来自 I5 省掉 fixer 轮 + review 收缩。）

## 自审

战术：✅ 验收点全部可观测（命令 + 退出码）✅ 顺序符合依赖 ✅ B4 拆为 B4a/B4b 后无「大」批（review 实测原 B4 ≈800 行超阈）✅ 依赖无遗漏（B5 对 B4b 是软依赖，已注明）✅ 每批有「不做什么」。
架构：✅ 每批 ≤2 层 ✅ 无 scaffold 批（B8 有真实用户：判断改完没有）✅ 关键路径 4（B4→B4a/B4b）✅ 契约与产出方绑定（B1 含 reviewer.md verdict 落盘协议）✅ symptom+scaffold 0% ✅ 半完成态全可发布 ✅ 回滚无连锁（B4a 回滚 → LLM 读 JSON 判，B1 产出仍在）✅ 每批有 Spec 同步 ✅ I1–I12 可验证（I1 沿用现有 review 查）✅ 否决方案 6 条 ✅ 拓扑已画。

**需用户确认的一条安全规则变更**：I12——reviewer 不可用从「中途 STOP」改为「继续做剩余 feature，finish 时拒绝 done，需人工 `--accept-unreviewed`」。依据 run 1：代码 gate 全绿，被 reviewer 空输出 block 48 min + 人工。跨模型 review（opus，2026-11-30，6 blocker / 12 concern / 2 nit）已评判 I12 合理，仅要求首审重试改全量（B4a 已改）。同时采纳 review 的 blocker 修订：concern 加 `disposition`（解决「sweep 自身再产 concern」循环）、`tree_clean` 内置 gate（解决 WIP/脏树死路）、distill spawn 归编排者（解决原生模式落到未配置外部 claude）、verdict 由 reviewer Bash 落盘（解决编排者转录漂移）。修订明细见各子 plan 头注。
