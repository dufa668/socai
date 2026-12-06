# socai text-budget — 字节预算脚本（warn 模式）行为契约

> 机械校验：`node --test test-fixtures/text-budget.test.mjs`（fixture 仓 hermetic + 真仓只读 smoke）。
> 数据源：`scripts/agent-text-inventory.mjs` 的 `collect(root)`（path/tier/bytes/description_bytes，tier 语义以 inventory 口径为准）。
> **预算数字以 `scripts/text-budget.mjs` 顶部 `BUDGETS` 常量为准，spec 不抄数字**（spec 只钉行为，翻数字只动常量表）。

## warn 模式（默认）

```GWT
Given 仓内至少一条预算键超限（bytes 严格大于 budget）
When 跑 `node scripts/text-budget.mjs [root]`（默认 warn）
Then 每条超限键各打一行 `TEXT_BUDGET_WARN:<key> bytes=<n> budget=<n>` 到 stdout，行序 = BUDGETS 表序
And exit 0（warn 只通报，不拦截）
And 无超限 → stdout 无任何输出，exit 0
```

```GWT
Given root 无 agent-facing 文本（空仓）或 root 不存在 / 不是目录
When 跑 CLI
Then exit 2，用法（usage）写 stderr，stdout 保持干净
And `check(root, budgets)` 本身不要求真仓存在（任意 root，文件缺失按 0 字节计，不超）
```

```GWT
Given 预算键为 path:<rel> / desc:max / tier:0 / tier:2 / sum:specs
When 取当前字节值
Then path:<rel> = 该文件整文件 bytes（缺失按 0）；desc:max = description_bytes 最大值（null 不计）
And tier:0 = 常驻 description 字节合计（by_tier[0]）；tier:2 = 休眠 skill 正文+references 合计（by_tier[2]）
And sum:specs = specs/**/*.md 字节合计；休眠 skill（disable-model-invocation: true）的 description 不计入 tier:0
```

## fail 模式（--fail）

```GWT
Given 任一预算键超限
When 跑 CLI 带 --fail
Then 每条超限行前缀改为 `TEXT_BUDGET_FAIL:<key> bytes=<n> budget=<n>`（行格式与 warn 一致）
And exit 1（预算硬失败）；全达标仍无输出 exit 0
```

## --json

```GWT
Given 任意仓（超限与否）
When 跑 CLI 带 --json
Then stdout 恰一行 JSON：{ok, over:[{key, bytes, budget}]}（over 元素仅这三字段，顺序 = BUDGETS 表序）
And --json 与 --fail 可叠加：不 ok 且 --fail → 仍 exit 1；json 模式不打 WARN/FAIL 行
```

## runCli 可嵌入

```GWT
Given 编排/harness 想复用 CLI 逻辑
When import { runCli } 直接调用 runCli(argv)
Then 返回 exit code（0/1/2），不在库内 process.exit（仅 isMain 直跑时 exit）
And import { check } 可对任意 root 传自定义 budgets（测试用小预算锁 tier 语义，不必造 20KB fixture）
```

## doctor（五件套六检查）——由后续 entry 补 GWT
