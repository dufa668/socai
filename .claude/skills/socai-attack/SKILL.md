---
name: socai-attack
description: >-
  Use /socai-attack to review batch plans or batch execution results for long tasks.
  Two modes: plan (direction-first two-layer dims: direction & fatal-assumption
  gate first, then dependency / verification / irreversibility) and batch
  (tests, logs, UI traversal, network, connectivity, process survival, e2e,
  architecture properties, anti-whack-a-mole, report-vs-diff cross-audit,
  adversarial closure). Assume the fix/report is wrong; separate currently-green,
  batch-closed, phase-root-cause, and SSOT-reproducible.
  Use when the user invokes /socai-attack, or asks to review a plan or batch N.
  Not the built-in /review (Bugbot/Security). Trigger terms: review计划,
  审核批次, 检查执行结果, 看看log, 遍历页面, 对抗式review, 真的修好了吗.
disable-model-invocation: true
---

# 计划 review：两层 5 维（只审 plan）

**跨模型优先**：先跑 `socai-call plan-review --slug <slug>`，挂了（exit 1）才回落会话模型审。

**输入**：总纲 `00-master.md` + 子 plan `*.spec.md`。

**第一关（前 2 维）任一 ❌ → 输出「第一关不通过」+ `SPIKE_REQUIRED`，跳过第二关**；第二关仅第一关全 ✅ 才审。

| 维度 | 检查什么 | 反模式信号 |
|------|----------|------------|
| 方向与更简解 | 是否伪需求/治症状；有无成本低一个量级的替代方案 | 大动干戈修一个本可不修的问题 |
| 致命假设与试错 | 哪 1~2 个前提为假则全盘作废；是否已实测 | 未实测就全量开工 |
| 依赖与隐藏影响面 | 依赖顺序/遗漏依赖/契约绑定 | 下游先于上游；迁路由但忘迁 session |
| 验证真值力 | 验收手段是否真打到真实链路 | 「功能正常」这种模糊话；mock 全绿但真实链路没跑 |
| 不可逆/高危边界 | 线上数据/安全信任边界/不可逆迁移 | 无回滚边界的迁移 |

**输出**：

```
计划审核：<总纲路径> + <子plan>
- 方向与更简解：✅ / ❌（伪需求/治症状？更简解？）
- 致命假设与试错：✅ / ❌（已实测？未实测先 /socai-spike）
- 依赖与隐藏影响面：✅ / ❌
- 验证真值力：✅ / ❌
- 不可逆/高危边界：✅ / ❌ / N/A
- 结论：通过 / 需修订 / SPIKE_REQUIRED
- 下一步：通过 → /socai；需修订 → 修订 plan 的 whitelist/invariant（socai-batch plan-revise）；SPIKE_REQUIRED → /socai-spike
```

bug 签名：`references/bug-signatures.md`。
