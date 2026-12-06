---
name: socai-spike
description: >-
  Use /socai-spike for fast falsification when the direction is unproven: requirement
  ambiguous, key technical premise untested, or plan-review first gate failed (SPIKE_REQUIRED).
  Low governance: no五件套, no spec-sync, no whitelist; single hypothesis + objective pass/fail
  criteria on spike/<slug> branch (never merge/squash to main); verdict GO/PIVOT/KILL logged
  via run-log.sh spike. Clear/deterministic tasks skip this and go /socai directly.
  Trigger terms: 证伪, spike, 方向未证, 快速试错, 假设没验证, SPIKE_REQUIRED.
disable-model-invocation: true
---

# socai-spike — 证伪前置快速试错（方向未证专用）

只有用户显式 `/socai-spike <假设>`（或 `socai-call plan-review` 判 `SPIKE_REQUIRED`）才用本 skill。
它是 `/socai` 的**证伪前置轨道**：先用最小探针证明「方向可行」，再谈交付。

## 定位与分流

- 适用：**方向未证 / 需求有歧义 / 技术前提未实测 / plan-review 第一关打 ❌（`SPIKE_REQUIRED`）**。
- 分流：**目标明确、无未知数的确定性任务直接走 `/socai`，不强制走本 skill**（守 ADR 0001——不对清晰任务叠仪式）。
- 触发边界：本 skill 只由用户显式 `/socai-spike` 触发（disable-model-invocation）；`/socai` auto 跑出 `SPIKE_REQUIRED` 时编排者停下提醒用户显式启动本 skill，不代跑。

## 低治理开关（spike 期间全部关闭）

- **关闭五件套**（`feature_list.json` / `feature_list.orig.json` / `init.sh`）——不产、不校验。
- **关闭 spec-sync**（不跑 `check-spec-sync.sh`）——原型不进主干，无需行为契约同步。
- **关闭 whitelist 门禁**——自由探索，不受 feature_list paths 约束。
- **不要求生产级结构**——允许临时脚本、硬编码、跳过抽象；目标是 30 分钟拿到证据，不是交付。

## 三条硬约束（防原型污染主干）

流程违规（如直合 main）不算 KILL——KILL 只表达方向证伪结论；违规应立即停手并回报人工。

1. **单假设 + 客观判据**：动工前在 `.socai/spike-<slug>.md` 写 ≤10 行——① 待证伪的核心假设（1 句）② 最小实验动作 ③ 客观 Pass / Fail 判据（可执行命令 / 可观测数字；禁止「看起来能跑」这种模糊话）。
2. **隔离分支 + 禁直合 main**：切临时分支 `spike/<slug>`，**明文禁止直接 merge / squash 回 main**——原型代码不得借任何豁免混入主干。
3. **单次时间盒 + 三选一裁决 + 1 行观测落盘**：只做 1 轮最小探针（默认 ≤30 分钟），结束后必须落裁决并调 `run-log.sh spike` 追加 1 行观测：

   ```bash
   RUNLOG=.claude/skills/socai/_runtime/run-log.sh   # 缺则回退 $SOCAI_HOME/runtime/run-log.sh（$SOCAI_HOME 默认 ~/.local/share/socai）
   bash "$RUNLOG" spike --slug <slug> --hypothesis "<一句话>" --outcome go|pivot|kill --duration-min <N>
   # → 追加 1 行到 $SOCAI_LOG_ROOT/spikes.jsonl（供 Batch 4 report 统计证伪漏斗）
   #   落完提醒清理 spike/<slug> 分支：git switch <base 分支> && git branch -D spike/<slug>（先切回再删；GO 者由正式 /socai 重建，PIVOT/KILL 直接删）
   ```

## 裁决表（三选一，禁止不落裁决就收工）

| 裁决 | 含义 | 下一步 |
|---|---|---|
| `GO` | 方向成立 | 把真实 `file:line` 锚点、接口实测与坑点写进 repo-notes/踩坑记录，回正式 `/socai` 重写；原型代码本身不合入（含 squash 也不行） |
| `PIVOT` | 假设被证伪但新方向浮现 | 改假设，再开新探针——从原 base 重新切新支 spike/<slug2>（不带走旧原型 commit），重新写 `.socai/spike-<slug>.md` |
| `KILL` | 方向不可行 | 立即止损删支（`git switch <base 分支> && git branch -D spike/<slug>`——先切回再删），不写长报告拖时间 |

## 不做的事

- 不加 socai-batch 状态机（无 plan-next / verify / review-done / finish 循环，纯 skill）。
- 不写五件套、不跑 spec-sync、不走 whitelist、不产 feature_list。
- 不自动合 main（GO 后由正式 `/socai` 按其 merge target 收口）。
- 改用户可见行为必须等 GO 后进正式 `/socai`，由 spec-sync 接住——spike 分支上的行为改动不算交付。
