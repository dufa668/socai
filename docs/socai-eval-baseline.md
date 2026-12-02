# socai eval baseline — report 实算基线

> 数字来自 `node socai-batch.mjs report --all` 对本机真实日志（`~/.local/share/socai/logs/runs/`）的**实算**，
> 不是推算占位。08 spec 里的手工推算与实算冲突处，**以实算为准、改文档不改代码**（review #19）。
> 口径（公式细节）见 `~/.local/share/socai/logs/REPORT.md`「口径」节；改 prompt / gate / 流程前后必跑 report 对照。

## 基线（3 条真实 run，2026-11-30 实算）

| run | slug | 日期 | schema | total_min | gap_min | exec_min | review_min | review_rounds | fixer_min | fixer_rounds | human_stops | stop_reason | final_gate_green | distill | recall | review_trigger_rate |
|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|
| 1 | pg-service-migration | 11-19 | 1→2 | 299.6 | 0 | 132.0 | 122.4 | 9 | 40.4 | 5 | 1 | blocked：final diff-review reviewer 空输出 ×2 | ✓ | failed:no_life_kb | degraded,0 | 0/10 |
| 2 | site-fde-a2e_cy_1127 | 11-27 | 1→2 | 252.0 | 4243.4 | 5.0 | 29.2 | 5 | 164.3 | 3 | 1 | aborted：429 quota kill（11-30 续跑） | ✓ | missing | degraded,2 | 0/4 |
| 3 | site-fde-a2e_cy_1127（续跑） | 11-30 | 1→2 | 328.5 | 0 | 107.1 | 141.3 | 7 | 74.1 | 6 | 1 | aborted：user stop directive（PR #20 收口，14b-4/c/d/e defer） | ✓ | ingested:2 | degraded,0 | 0/7 |

与 08 spec 手工推算占位的差异（占位作废，保留在此便于溯源）：

- run 1 四个主数字全部落在手算容差内：total 300±2（299.6）/ exec 131±3（132.0）/ review 122±5（122.4）/ fixer 41±2（40.4）。
- run 2 `exec_min` 143 → **5.0**：run 2 是 schema:1 零 spawn 事件，report 回退 `batch_start→下一条 gate`，只覆盖 batch 1（`exec_fallback:true`），executor 时长被系统性低估——这是口径降级，不是「变快了」。
- run 2 `fixer_min` 74 → **164.3**：schema:1 没有 post-fixer gate 事件，`fixer→下一条 gate` 窗口吞掉了复审与下一批的 executor 时间（与 review_min 有重叠）。schema:2 每步有 gate 事件，口径更准。
- run 3 `review_min` 84 → **141.3**：占位只手算了 batch 7（review-only 补审）；实算含 batch 8/9 全部审轮，其中 71.2 min 是 04:36→05:48 的 fix2 三审离群。
- run 1 `review_min` 里 **47.7 min 是 infra `where=final_diff_review`**（reviewer 空输出重试）——review 类 infra 计入 review_min，纯 review 事件只有 74.6。
- `review_trigger_rate` 全部 `0/N`：三条 run 都早于 B2 的 `review_required` 事件字段，只能记 0 占位；基线的真实价值从第一条 schema:2 run 开始。

## 改后对照模板（下一个真实目标跑完填）

跑法：run 收尾（finish）后 `node socai-batch.mjs report --last 1 --json`，把 JSON 字段抄进下一行；同列对照上面基线。
**偏了就以实测为准更新基线，不回头改推算**（00-master 验收 3）。

| run | slug | 日期 | schema | total_min | gap_min | exec_min | review_min | review_rounds | fixer_min | fixer_rounds | human_stops | stop_reason | final_gate_green | distill | recall | review_trigger_rate |
|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|
| （待填：新流程第一条真实 run） | | | 2 | | | | | | | | | | | | | |

判读要点：

- 主指标：`review_min`/`review_rounds`（B2 收缩 review + B1 JSON verdict）、`fixer_rounds`（I5 blocker-only）、`human_stops`（auto 停点质量）。total_min 受任务体量影响，只作参考。
- 对照前提：任务体量可比（feature 数、diff 量级同一档）；`exec_fallback:true` 的 run 的 exec 列不可比。
- `unfinished:true` 的 run（aborted / 无 run_finish）不进时长对照，只进 stops / gate 列。

## A/B 流程（同任务三组，人工活动，不在脚本内）

同一任务三组各跑一条 run，report 同列对照，量化「新 socai」相对旧流程与无编排基线的收益：

1. **选任务**：可重复的目标（feature ≈3-5、有客观测试门、预计总时长 2-5h），三组用同一份目标描述。
2. **三组配置**：
   - A 组 · 旧 socai：编排者 LLM 手工记账（无 socai-batch），事件由编排者用 `run-log.sh event` 手写（至少 gate/review/fixer/run_finish，ts 用真实时刻）。
   - B 组 · 新 socai：`/socai` 全流程，gate/review/fixer 事件由 socai-batch 直写（`origin:"batch"`）。
   - C 组 · 单 agent + hooks：无编排，一个 agent 带 hooks 跑完；事后补 `run_start`/`run_finish`（时长可对照，review/fixer 列记 n/a）。
3. **各跑一条**：slug 用 `ab-<组>-<任务名>` 区分；每组 finish 收口，不留烂尾。
4. **出数**：每组 `socai-batch report --last 1 --json` 抄进对照模板一节，三行并排。
5. **判读**：A vs B 看 `review_rounds`/`fixer_rounds`/`review_min`（记账 LLM→脚本 + JSON verdict 的收益）；B vs C 看总时长与 `human_stops`（编排开销 vs 防回归收益）。单任务样本不下结论，≥3 个任务再谈 00-master 估的 −35~40%。
