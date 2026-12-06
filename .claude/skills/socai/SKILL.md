---
name: socai
description: >-
  SoCai 薄编排：initializer 产 feature_list.json 执行单元 → 每批 spawn socai-executor
  → socai-batch 机械 gate 循环 → 高风险 reviewer → 一批一 commit；编排者永不碰源码（铁律）。

  触发：/socai，「socai / v3 流程 / subagent 流水线 / 放手跑」。
---

# socai — 计划 → 校验 → 脚本跑 → 报告

编排者是脚本（socai-batch run），不是 LLM。强模型会话写计划，脚本跑循环，人看报告。

## 四步

1. **计划**——/socai-plan <目标> → `.socai/<slug>/` 五件套 + run.json：00-master.md 只留 WHY；feature_list.json 是执行单元；baseline 三选一 baseline=clean-cut|wip-anchor-then-branch|reuse-head（clean-cut 且脏 → run exit 1）与 merge 三选一 merge=main|integration:<branch>|keep-branch 写进 run.json。
2. **校验**——`node $SOCAI_HOME/runtime/feature-list.mjs .socai/<slug>/feature_list.json`（非 0 = 计划未完成）+ `socai-batch doctor --slug <slug>`。
3. **跑**——`socai-batch run --slug <slug> [--parallel N] [--max-waves N] [--from plans/<phase>] [--dry-run]`；run.json 可配 wave_cmd（波末全量门）与 review_waves（阶段审查）；attended = --max-waves 1 看状态卡再跑；auto 不带；方向未证先走 /socai-spike。
4. **报告**——`socai-batch report --slug <slug> --json`，对照 docs/socai-eval-baseline.md。

## 停点（run exit 1，人处理后再 run）

fixer_exhausted:gate|review / 产物验收失败 / infra_fails≥2 / MERGE_CONFLICT / PLAN_REVISE_EXHAUSTED；whitelist 红 = 计划预估错 → 人决定 plan-revise（每 feature ≤2 次）；auto = 无人值守：停点之外不问。

## 铁律

源码只经 executor（run spawn 的外部 backend）改；计划会话不碰源码；不自动合 main（squash 由人）。
