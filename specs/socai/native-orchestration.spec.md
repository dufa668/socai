# socai native 编排 — 契约（决策表 / 停点 / 心跳 / 进度 / 门）

> 行为契约的人读镜像；机械口径以 `test-fixtures/decisions.test.mjs` 与 `test-fixtures/native-orchestration-spec.sh` 为准，冲突改文档不改代码。
> run 级合同：`.socai/<slug>/decisions.json` ＝ `.claude/skills/socai/_runtime/decisions.default.json` 原样拷贝，SKILL / validator / hook / report 四方共读。本 spec 只写行为不写脚本行号；后批只追加新节不重写已钉 GWT。

## 目标

人只在起点（批准计划）与终点（审产物 + 审决策日志）出现；中间任何分叉由编排 skill 查决策表、取 `recommended`、记 decisions.log、继续走；只在「## 停点」白名单内停下。量化：人机交互 ≤3 条、单 executor 挂死 ≤15min 检出、每批落定即回写进度、编排层不另立门。

## 术语

- **编排会话**：读决策表跑原生循环的会话（SKILL.md 承策略），spawn / 管理子代理。
- **executor**：socai-executor 子代理，一 feature 一批一 commit；「事件」= 其 transcript mtime。
- **停点**：允许停下等人的分叉类，见「## 停点」，恰好 5 类。
- **落定**：一个 entry 到达 pass / stop / abort 终态。

## 决策表语义

顶层 `{ stall_timeout_min: int 1..60, situations: 非空数组 }`；situation = id（`^[a-z0-9-]+$` 全表唯一）/ trigger 结构化 / options ≥2（id、label 非空）/ recommended / rollback 非空 / stop?。`kind ∈ 9 种枚举（gate_red|review_blocker|executor_stall|plan_mismatch|infra_fail|merge_conflict|artifact_failed|fixer_exhausted|unknown）`，可选 attempt（≥1 整数）/ blocker（boolean）/ text_any（非空字符串数组）；枚举外键（如已废弃的 match）即校验错；kind=unknown 全表恰好 1 条作兜底。`validate` exit 0 ok / 1 校验错 / 2 用法错。classify 匹配规则三条（机械，不让 LLM 读正则；review C2：正则互斥不成立）：

1. **kind 由调用方按事件源给定**：verify 红 → gate_red；reviewer verdict 有 blocker → review_blocker；mtime 超时 → executor_stall；plan-revise 红 → plan_mismatch；spawn 失败 → infra_fail；cherry-pick 冲突 → merge_conflict；artifact 门红 → artifact_failed；fixer count ≥3 → fixer_exhausted。
2. **同 kind 内按数组序取第一个满足者**：`(attempt 缺省或 == attempt) ∧ (blocker 缺省或 == blocker) ∧ (text_any 缺省或任一关键字大小写不敏感命中 text)`，stdout 打唯一 situation id（exit 0）。
3. **全不命中 → unknown-fallback**（仍 exit 0）；`recommended` 恒 = `options[0].id`（I-3）；`stop` 仅停点 situation 携带且值 ∈ 停点枚举；`--table` 缺省 = decisions.default.json。

## 心跳协议

「事件」= executor 的 subagent transcript 文件 mtime（Agent 结果 output_file 路径）。编排会话**每轮 TaskOutput 返回后**比对 mtime：距上次事件超 `stall_timeout_min`（缺省 15，e2e 覆盖 2）即 classify(executor_stall)——attempt1 重启续跑（TaskStop → progress write running 重置 → 从 feature_list 续），attempt2 停点 infra_fails。心跳是编排会话每轮 TaskOutput 后的 mtime 比对，**不是独立定时器**——headless 会话无定时唤醒（review B4 实证）；绝不无限等。

## 进度回写

每批落定（pass / stop / abort）后 ≤1 个工具调用内 `progress.mjs write` 原子回写 feature_list 的 `status / commit / finished_at`（running 不落 finished_at）。`progress.mjs check` 三红：有 commit 无 finished_at / status 越枚举 / passes:true 但 status≠passed。`passes` 与 `commit` 真值归 `socai-batch flip`（迁移半途 check 红是设计）；`render` 随时给人看 `#<wave> <id> <status> <commit8>`。

## hook 开关

PreToolUse hook 拦 `AskUserQuestion` / `ExitPlanMode`，开关 = **标记文件** `.socai/<slug>/auto` 的存在与否，**不是 env**（hook 进程只见启动期 env，review B2 实跑坐实）。deny 理由指向决策表 classify 的 `options[0]` 并追加写 `.socai/<slug>/hook-denies.log`；标记文件不存在（含人在本仓的正常会话）一律放行。

## 门单点化

门只在仓内：pre-commit / ratchet / CI。编排层不另立门、不建第二道门（wave_cmd 类双门退役）；遇红门走 gate_red 分叉查表处置（修门优先于绕门，绕门须留机械闸绿证据）。

## 停点

停点枚举 SSOT = 本节：`decisions.mjs validate <表> --spec 本文件` 抽取本节无序列表，须恰好 5 类且与表内 stop 集合互等（少 / 多 / 不在枚举都 error）。停点之外零 AskUserQuestion（I-1，hook 兜底）；进停点 = 留证退出等人；新增停点类须先改本节。

- `infra_fails` — spawn / 后端 / 网络等 infra 连续失败（含 executor stall 二次升级），留证退出等人看环境。
- `plan_revise_exhausted` — plan-revise 次数用尽仍 plan_mismatch，计划预估错，人重拆。
- `merge_conflict` — cherry-pick / merge 冲突机械解不动，worktree 留证，人解冲突。
- `artifact_failed` — artifact 门红且产物验收失败，人看产物。
- `fixer_exhausted` — fixer 3 轮未修好，人接手源码。

## Invariants（GWT ×8）

### I-1 停点外零问人

```GWT
Given 编排会话在非停点分叉处需要决断
When 它调 AskUserQuestion / ExitPlanMode 想要人输入
Then hook deny，理由指向 classify 的 options[0]，并追加写 hook-denies.log
And e2e 扫主 transcript 与 subagents/*.jsonl：AskUserQuestion tool_use 条数 == deny 条数（零放行）
```

### I-2 每分叉一条决策日志

```GWT
Given 编排会话在任一分叉查决策表
When classify 返回 situation 且选定 option
Then decisions.log 追加一条（situation id / 选了什么 / alternatives / 回滚单位）
And decisions-log.mjs audit：分叉事件数 == 决策条数，缺一条 exit 1
```

### I-3 recommended 恒为 options[0]

```GWT
Given 决策表任一 situation
When decisions.mjs validate 校验该表
Then 无 recommended 或 recommended ≠ options[0].id → error（exit 1）
```

### I-4 停点白名单固定 5 类

```GWT
Given 本 spec「## 停点」节（枚举 SSOT，恰好 5 类）
When decisions.mjs validate <表> --spec 本文件
Then 表内 stop 集合与本节枚举互等，少 / 多 / 不在枚举都 error
And 新增停点类须先改本 spec 再改表，两处不互等即校验红
```

### I-5 每批落定即回写进度

```GWT
Given 一个 entry 落定（pass / stop / abort）
When 落定后的 ≤1 个工具调用内
Then feature_list 的 status / commit / finished_at 已被 progress.mjs write 原子回写
And progress.mjs check：有 commit 无 finished_at → exit 1；任何时刻 progress 可查
```

### I-6 心跳 = TaskOutput 后的 mtime 比对，不是独立定时器

```GWT
Given 一个 executor 子代理在跑，「事件」= 其 subagent transcript 文件 mtime
When 编排会话每轮 TaskOutput 返回后比对 mtime
Then 距上次事件超 stall_timeout_min（缺省 15，e2e 覆盖 2）→ classify(executor_stall)：attempt1 重启续跑，attempt2 停点 infra_fails
And 心跳是编排会话每轮 TaskOutput 后的 mtime 比对，不是独立定时器——headless 会话无定时唤醒（review B4 实证），绝不无限等
```

### I-7 编排层不另立门

```GWT
Given 仓内门只在 pre-commit / ratchet / CI
When 编排层出现第二道门（wave_cmd 类双门）
Then grep -rn wave_cmd .claude/ docs/ specs/ = 0（ADR 历史叙述除外）
And 编排会话遇红门走 gate_red 分叉查表处置，不建第二道门
```

### I-8 保留件输入不断链

```GWT
Given run 循环删除后 verify / report / socai-call 仍在
When 全量测试与 report 跑在含 decisions.log 的 run 目录
Then node --test socai.test.mjs test-fixtures/*.test.mjs 全绿（glob 形式；目录形式结构性红）
And report 输出非空指标；feature_list 的 passes / commit 真值归 socai-batch flip
```
