---
name: socai
description: >-
  SoCai 原生编排：读决策表跑循环——按 wave spawn socai-executor → verify/高风险 reviewer →
  查表决断 → 一批一 commit；停点之外零问人；编排者永不碰源码（铁律）。

  触发：/socai，「socai / v3 流程 / subagent 流水线 / 放手跑」。
---

# socai — 计划 → 校验 → 原生循环 → 报告

## 四步

1. **计划**——/socai-plan <目标> → `.socai/<slug>/` 五件套 + run.json + decisions.json；baseline=clean-cut|wip-anchor-then-branch|reuse-head 与 merge=main|integration:<branch>|keep-branch 写进 run.json（clean-cut 且脏 → run exit 1）；方向未证先走 /socai-spike。
2. **校验**——`node $SOCAI_HOME/runtime/feature-list.mjs .socai/<slug>/feature_list.json` + `socai-batch doctor --slug <slug>` + decisions.mjs validate decisions.json --spec specs/socai/native-orchestration.spec.md。
3. **跑**——原生循环：按 wave/depends_on 取 ready set，顺序 spawn（parallel=1）：
   ① `touch .socai/<slug>/auto`（hook 开始拦）；
   ② spawn socai-executor（Agent 工具 run_in_background）；
   ③ 心跳：每轮 TaskOutput 返回后 `stat -f %m <output_file>` 比对 mtime，超 stall_timeout_min → TaskStop + decisions-log append --event stall + classify(executor_stall, attempt)：attempt1 重启续跑（progress write running 重置），attempt2 停点 infra_fails；
   ④ 每批返回 → socai-batch verify；红 → classify(kind, attempt, 红输出尾) → options[0] 处置（fixer / plan-revise / 停点）→ append --event gate；
   ⑤ 落定即 progress write；
   ⑥ risk=high → spawn socai-reviewer：有 blocker → classify(review_blocker) → fixer（decisions-log count ≥3 轮 → 停点 fixer_exhausted）；CONCERNS 记日志；
   ⑦ 全部落定 → `rm .socai/<slug>/auto` → 第 4 步。
4. **报告**——progress render + decisions-log audit + `socai-batch report --slug <slug> --json`，对照 docs/socai-eval-baseline.md。

## 停点（恰好 5 类；留证退出等人）

`infra_fails` / `plan_revise_exhausted` / `merge_conflict` / `artifact_failed` / `fixer_exhausted`。auto = 无人值守：停点之外不问——分叉 = classify → options[0] → 记日志 → 继续，**不得调用 AskUserQuestion**（hook 兜底）。

## 铁律

源码只经 executor 改；计划会话不碰源码；不自动合 main（squash 由人）；表外情况走 unknown 兜底，不猜不问。
