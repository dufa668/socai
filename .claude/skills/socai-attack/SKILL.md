---
name: socai-attack
description: >-
  Cross-model plan review for the /socai pipeline (plans only, not diffs):
  two-layer five-dim audit, first gate = direction & fatal-assumption with
  SPIKE_REQUIRED early stop. Flow: run socai-call plan-review; on failure fall
  back to the session model. Triggers: /socai-attack, review计划, 审核 plan, 审计划.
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

> 模式 2（batch 十维审查）已退役——diff 审查走 socai-reviewer subagent，历史见 commit 8ad2c75。
