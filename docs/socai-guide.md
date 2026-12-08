# socai 用户手册

> 薄编排器：计划会话（`/socai-plan`）拆五件套 + run.json → 会话按**决策表**跑原生编排循环，spawn `socai-executor` 子代理写码；计划会话不碰源码；收口按 merge target（不自动合 main）。
>
> 相关：入口 `AGENTS.md` · 行为契约 `specs/socai/native-orchestration.spec.md` · 决策 `docs/decisions/0001`-`0003` · 编排 skill `.claude/skills/socai/SKILL.md`

## 它解决什么

**不是「比直接用 Claude Code 更聪明」，是「更不容易在长任务里坏掉」。**

真实工况：弱模型 + 有效上下文远小于标称（长 context 注意力稀释）+ 会话会断。socai 靠「每批独立上下文 + 状态全在文件 + 机械门禁」保住任务——**坏得更慢、能续命**。价值区：**中等偏大、需求有点模糊**的真任务；小清晰任务直接让 Claude Code 干。

## 三层架构

| 层 | 机制 | 治什么 |
|----|------|--------|
| **执行** | 原生编排循环每批 spawn `socai-executor` 子代理（全新隔离上下文）→ 写码+测试+commit+回摘要 | 一个 session 戴多 hat → 上下文单调膨胀 |
| **持久（spine）** | 状态全在 `.socai/<slug>/`（相对 cwd，不进 git）+ git commit + decisions.log | 会话断了能续（session 无关） |
| **自治** | 决策表 classify 机械决断 + hook 拦问 + fixer 封顶 3 + 停点恰 5 类 | 不靠人盯也能放手跑 |

## ★ 铁律（让它 work 的那一条）

> **计划会话不碰源码；源码改造 100% 由循环 spawn 的 executor 子代理做。** 计划会话只写 `.socai/<slug>/` 五件套（脚手架，不算源码）；循环只做「查决策表 → 取 recommended → 记 decisions.log → 继续」，每批落定即回写进度。

**为什么**：原型实测（ADR 0002）——LLM 编排者一碰源码，harness 就把后续 diff 自动注入其上下文，「恒定上下文」当场破；编排降级为查表 + 机械件后，结构上不存在可被注入的自由裁量。脚本 run 循环退役（ADR 0003）。

## 跑一次发生了什么（四步）

```
/socai <目标>
 ├─ 1. 计划：/socai-plan → .socai/<slug>/ 五件套 + run.json + decisions.json（baseline / merge 三选一写进 run.json）
 ├─ 2. 校验：feature-list validator + socai-batch doctor + decisions.mjs validate（非 0 不进跑）
 ├─ 3. 跑：原生编排循环——touch .socai/<slug>/auto（标记文件开 hook）→ 按 wave 顺序 spawn socai-executor
 │        → 心跳（每轮 TaskOutput 后比对 transcript mtime，超时 classify：attempt1 重启续跑 / attempt2 停点）
 │        → socai-batch verify；红 → 查决策表 → options[0] 处置（fixer / plan-revise / 停点）→ 记 decisions.log
 │        → 高风险 spawn socai-reviewer（blocker → fixer，封顶 3）→ 全部落定 → rm auto
 │        停点恰好 5 类：infra_fails / plan_revise_exhausted / merge_conflict / artifact_failed / fixer_exhausted
 └─ 4. 报告：progress render + decisions-log audit + socai-batch report --slug <slug> --json，对照 docs/socai-eval-baseline.md
```

分叉 = classify → `recommended`（恒 = options[0]）→ 记 decisions.log → 继续；停点之外零问人（AskUserQuestion 被 PreToolUse hook deny，开关=标记文件 `.socai/<slug>/auto`，不是 env）。`report` 从 decisions.log 实算指标（attempts / infra_fails / hook_denies / unknown 占比），口径在 `docs/socai-eval-baseline.md`。

## 怎么用

### 前置
- 宿主须支持原生 subagent（Agent 工具）——executor / reviewer 都跑成子代理。
- **reviewer（审码）**：跨模型推荐配 `~/.config/socai/config.json` 的 `roles.reviewer`；不配就全会话模型——review 变同模型 theater，gate 照常工作。
- **★ 跨模型铁律**：executor 与 reviewer 必须**异模型族**（executor=glm 原生 → reviewer 必须 kimi/codex via socai-call；其余族可用原生 glm reviewer）。

### 跑（目标项目目录）
```
/socai <你的目标>
```
- auto = 无人值守：人只在起点（批计划）与终点（审 report + 决策日志）出现；停点之外 hook 兜底拦问。hook 须注册一次：`node scripts/install-hooks.mjs`（用户级 `~/.claude/settings.json`，幂等）。
- 硬约束：在**新窗口 / 新 session** 里敲 `/socai`（agent 类型只在 session 启动时加载）；挑中等偏大、需求有点模糊的真任务。
- 并行度：`run.json` 的 `disk_profile: slow|fast`（基准 `bash scripts/disk-bench.sh`：find 3000 文件计时 >8s → slow，失败亦 slow）；编排 parallel 恒 1——慢盘并行是负资产（2026-12-07 复盘实证），并行是另立项，基准命令留此备查。

### 跨项目用 — 跑 install.sh
```bash
./install.sh            # 默认 --host=all（Cursor+Trae+WorkBuddy）；--host=cursor 单宿主；--verify 验装
```
本仓是 source of truth（软链；失败则 copy）；落 `$SOCAI_HOME`（默认 `~/.local/share/socai`），不依赖 `~/.claude/skills` 当唯一全局。装时顺带注册 PreToolUse hook 到用户级 settings（`scripts/install-hooks.mjs`，幂等）。

## 命令索引

`node socai-batch.mjs <动词>`（bin：`socai-batch`）——机械件，不 spawn 任何 agent，决策永远在 stdout 单行 JSON 的 `next` 字段，循环只读它：

- `verify` — 机械 gate + tamper + trailer 三查 + 风险判定 → `next: fixer|review|next`
- `flip` — entry 终绿记账（passes / commit 真值归它）
- `plan-next` — 选下一条 `passes:false` 且依赖齐的 feature，写 `feature-<id>.prompt.md`（spawn 直接引用，不手拼）
- `plan-revise` — plan 修订一条命令：whitelist 追加 / spec_sync 换 exempt + orig 重快照 + validator + 事件
- `review-done` — 消费 reviewer verdict：blocker→fixer / concern→carry / APPROVE→next
- `report` — 从 decisions.log 实算指标出表（`--json` 单行），对照 `docs/socai-eval-baseline.md`
- `doctor` — 五件套六检查（只读，stdout 单行 JSON）
- `resume` / `anchor` — 烂尾状态卡 / 每批锚定卡（只读）
- run 循环（波次调度 / fixer 循环 / merge / finish）退役（ADR 0003）——由会话原生循环承担。

`node socai-call.mjs <动词>`（bin：`socai-call`）：`plan-review` / `diff-review`（跨模型审）+ `exec`（外部 executor spawn，鉴权见 `socai-backends.mjs` 注释）+ `verify`（探各 backend 连通，逐行 ok/fail 表）。

runtime（源 `.claude/skills/socai/_runtime/`，装到 `$SOCAI_HOME/runtime/`）：

- `feature-list.mjs` — feature_list validator / `--table` 出表
- `decisions.mjs` — 决策表 validate / classify（机械分类，不让 LLM 读正则）
- `decisions-log.mjs` — 决策日志 append / count / audit（unknown 占比 >20% exit 2）
- `progress.mjs` — 每批回写 write / check / render
- `bug-memory.sh recall` — 跨任务失败记忆召回（开工步）
- `check-artifact.sh` — 产物验收（非 0 → 停）

机械细节一句话指向：verify 内置 gate 清单 → `socai-batch.mjs` 顶部 USAGE；决策表语义与 classify 三规则 → `specs/socai/native-orchestration.spec.md`；distill 质量闸 → `_runtime/distill.prompt.md`；attempts 口径 → `docs/socai-eval-baseline.md`。

## 现状 / 边界（诚实）

- ✅ 地基已验（ADR 0002：隔离 + 零渗漏在真实 harness 成立）；编排已迁原生循环（ADR 0003），测试跑 `node --test`。
- ✅ 心跳 = 每轮 TaskOutput 后比对 subagent transcript 的 mtime，**不是独立定时器**（headless 会话无定时唤醒）。
- ✅ 决策分叉全落 decisions.log；unknown 占比由 `decisions-log audit` 报（>20% exit 2）；编排 parallel 恒 1。
- ⚠️ 机械 gate 抓机械不抓语义 → 语义层靠异模型 reviewer 兜，不保证全抓。
- ⚠️ auto-fix 可能修 A 破 B → 靠封顶 3 + 真兜底到人。
- ⚠️ hook 只拦 AskUserQuestion / ExitPlanMode；停点之外不问靠 SKILL 纪律 + 决策表，hook 是机器兜底。
