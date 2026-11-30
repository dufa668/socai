# Batch 8 — `report`：6 指标从 jsonl 出表 + 基线文档

risk: low
tags: eval,observability

## Spec（行为契约）

没有 report 就没有「改完了没有」的证据。本批让 3 条已有 run 和之后每条 run 都能出同一组指标，对照基线。

**`socai-batch report [--run <id> | --all | --last N] [--json]`**
- 读 `$SOCAI_LOG_ROOT/runs/*.jsonl`，每条 run 算：
  1. `total_min`：run_start → run_finish；未 finish → 到最后事件 + `unfinished:true`；**>2h 的事件 gap 拆出 `gap_min`**（run 2 的 3 天中断不计工作时长，review #19）
  2. `exec_min`：Σ（spawn → 下一条 gate/review 事件）；**无 spawn 事件的 run（run 2 schema:1 零 spawn）回退 batch_start → 首条 gate**
  3. `review_rounds` / `review_min`：Σ「gate/fixer 后 → 下一条非 review 事件」，**含 review 类 infra**（run 1 的 47.7 min 在 `infra where=diff-review` 里，纯按 review 事件只得 74.5 min，凑不到 122±5）；`verdict:unavailable` 单列
  4. `fixer_rounds` / `fixer_min`
  5. `human_stops`：run_finish `blocked|aborted` = 1，`done` = 0；附 `stop_reason`
  6. `final_gate_green`：复用 I4 逻辑（每批最后一条 gate pass）
  7. `distill`：`ingested:N | skipped_clean | failed:<r> | missing`
  8. `recall`：`status, hits`
  9. `review_trigger_rate`：`review_required:true` 的 gate 事件 / 全部 gate 事件（B2 重校后观测它从 100% 降到多少）
- 容错：schema:1 旧事件字段映射（`scripts_check`→`result`、`round`/`attempt`→`attempts`、缺 `feature` 用 `batch`、`concerns_topics`→`topics`）；**映射表补 run 3 形状**（gate 事件 `test_gate`/`hack_count`/`spec_sync` 各自 pass 无总 exit、spawn 用 `role:reviewer|executor` 字段），输出标 `schema:1→2`
- 输出：人读表到 stderr；`--json` 到 stdout；同时写 `$SOCAI_LOG_ROOT/REPORT.md`（覆盖）
- **不改写**任何 jsonl

**基线文档 `docs/socai-eval-baseline.md`（新）**
- 固化现有 3 条 run 的数字（**下表为手工推算占位，report 实算为准**——run 2 total 按 08:12 公式 ≈4380 min、run 3 事件键形状不同，冲突时改文档不改代码，review #19）：
  - run 1 `pg-service-migration`：total ≈300 / exec ≈131 / review ≈122 / fixer ≈41 / stops 1（reviewer 空输出）/ gate 绿
  - run 2 `site-fde-a2e_cy_1127`（11-27）：total ≈252 / exec ≈143 / review ≈28 / fixer ≈74 / stops 1（429）/ unfinished
  - run 3（11-30 续跑）：review-only，review ≈84（含 71 min 离群）/ fixer 28 / unfinished
- 附「改后对照模板」：同样的 9 列，下一个真实目标跑完填
- 附「A/B 流程」：同一任务三组（旧 socai / 新 socai / 单 agent + hooks）——人工活动，不在本批执行

## Invariants（本批继承）
I3（消费 schema:2，兼容 schema:1）；jsonl 只读

## Test（先行）
`test-fixtures/report/*.jsonl`（新，复制现有 3 条 run 去掉绝对路径）：
- report 对 run 1 fixture：`total_min` 300±2、`exec_min` 131±3、`review_min` 122±5、`fixer_min` 41±2（与 00-master 手算一致）
- 旧字段映射：`scripts_check:"pass"` → gate pass；`round` → attempts
- unfinished run → `unfinished:true`
- `--json` 输出可 `JSON.parse`；REPORT.md 生成

## 验收点
- `node socai-batch.mjs report --all` 对本机真实 `runs/` → 3 行；run 1 数字与 `docs/socai-eval-baseline.md` 一致
- `~/.local/share/socai/logs/REPORT.md` 生成
- 全测绿

## Spec 同步
- `specs/socai/orchestration.spec.md`「执行日志」节补：report 可从 jsonl 算出 9 指标（GWT：schema:1/2 都能读、不改写）
- 新节「评估基线」：改 prompt / gate / 流程前后必跑 report 对照；偏了以实测为准

## 涉及文件白名单
- `socai-batch.mjs`（report）
- `test-fixtures/report/*.jsonl`（新，脱敏）
- `test-fixtures/socai-batch.test.mjs`（扩）
- `docs/socai-eval-baseline.md`（新）
- `specs/socai/orchestration.spec.md`

## 回滚影响
- ✅（纯读，删子命令即回）

## 不做什么
- 不做任务回放（eval 集的「同一任务跑三组」是人工活动，写在 baseline 文档流程里）
- 不做自动 A/B；不接 dashboard；不做 token 成本统计（kimi/dsh backend 不吐 usage，`socai-backends.mjs:166` 已注明）

## 否决方案
- 否决「等有 10 条 run 再做 report」：没有 report 就没有证据；3 条已能出基线
- 否决「用 jq / shell 算」：schema:1→2 字段映射复杂，node 更稳且可测
- 否决「把基线写进 specs/」：基线是观测值不是契约；进 docs/
