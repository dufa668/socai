# socai 用户手册

> 薄编排器：计划会话（`/socai-plan`）拆五件套 + run.json → 脚本 `socai-batch run` 波循环 spawn 外部 executor backend 写码；计划会话不碰源码；收口按 merge target（不自动合 main）。
>
> 相关：入口 `AGENTS.md` · 行为契约 `specs/ma-v3-architecture.spec.md` · 方向决策 `docs/decisions/0001` · 原型验证 `docs/decisions/0002` · 编排 skill `.claude/skills/socai/SKILL.md`

## 它解决什么

**不是「比直接用 Claude Code 更聪明」，是「更不容易在长任务里坏掉」。**

真实工况：弱模型 + 有效上下文远小于标称（长 context 注意力稀释）+ 会话会断。socai 靠「每批独立上下文 + 状态全在文件 + 机械门禁」保住任务——**坏得更慢、能续命**。价值区：**中等偏大、需求有点模糊**的真任务；小清晰任务直接让 Claude Code 干。

## 三层架构

| 层 | 机制 | 治什么 |
|----|------|--------|
| **执行** | `socai-batch run` 每波 spawn 外部 executor backend（全新隔离上下文 + 独立 worktree）→ 写码+测试+commit+回摘要 | 一个 session 戴多 hat → 上下文单调膨胀 |
| **持久（spine）** | 状态全在 `.socai/<slug>/`（相对 cwd，不进 git）+ git commit | 会话断了能续（session 无关） |
| **自治** | 机械 gate + fixer 封顶 3 + 高风险 escalation | 不靠人盯也能放手跑 |

## ★ 铁律（让它 work 的那一条）

> **计划会话不碰源码；编排者是脚本（`socai-batch run`），零渗漏结构性成立。** 源码改造 100% 由 run spawn 的 executor backend 做；计划会话只写 `.socai/<slug>/` 五件套（脚手架，不算源码）。

**为什么**：原型实测（ADR 0002）——LLM 编排者一碰源码，harness 就把后续 diff 自动注入其上下文，「恒定上下文」当场破；编排者降级为脚本后，结构上不存在可被注入的 LLM 上下文。

## 跑一次发生了什么（四步）

```
/socai <目标>
 ├─ 1. 计划：/socai-plan → .socai/<slug>/ 五件套 + run.json（baseline / merge 三选一写进 run.json）
 ├─ 2. 校验：feature-list.mjs validator + socai-batch doctor（非 0 = 计划未完成，不进 run）
 ├─ 3. 跑：socai-batch run --slug <slug> —— 波循环：ready-set → 每 entry 独立 worktree spawn
 │        executor backend → verify 机械 gate → fixer ≤3 轮 → cherry-pick 合入任务分支；
 │        六停点 exit 1 留证（fixer 满 3 / INFRA≥2 / MERGE_CONFLICT / 产物验收失败 /
 │          波末 wave_cmd 全量门非 0 → WAVE_GATE_FAILED:<n>，cherry-pick 不回滚 / review_waves 阶段审 blocker → REVIEW_CHECKPOINT:<n>，检查点非门（reviewer 挂才 warn 继续，blocker 照停））；
 │        attended = --max-waves 1 看状态卡再跑，auto 不带直接跑到底
 └─ 4. 报告：socai-batch report --slug <slug> --json，对照 docs/socai-eval-baseline.md
```

编排者是脚本，跑多少波都不占 LLM 上下文，人只在停点介入。收口后 `socai-batch report` 从 run jsonl 实算指标出表（`--json` 单行），对照 `docs/socai-eval-baseline.md` 看这次比基线好还是坏；口径（attempts / infra_fails / review_unavailable）也在该文件。

executor = config `roles.executor` 的外部 backend（`socai-backends.mjs` `EXTERNAL_EXECUTOR_BACKENDS`：claude-deepseek / cursor / codex / claude-glm / dsh）；原生 subagent 路径退役。

## 怎么用

### 前置
- `socai-call verify` 探各 backend 连通。
- **executor（写码）**：默认 `claude`；换后端配 `~/.config/socai/config.json` 的 `roles.executor`（EXTERNAL 列表内任一）。deepseek/glm 鉴权三件套与 env 名细节见 `socai-backends.mjs` 顶部注释（已内置，无需手配）。
- **reviewer（审码）**：跨模型推荐配 `roles.reviewer`（如 kimi/k3）；不配就全会话模型——review 变同模型 theater，gate 照常工作。
- **★ 跨模型铁律**：executor 与 reviewer 必须**异模型族**（executor=glm 原生 → reviewer 必须 kimi/codex via socai-call；其余族可用原生 glm reviewer）。

### 跑（目标项目目录）
```
/socai <你的目标>
```
- 默认 **attended**：每批停问 y/n。说「放手跑 / auto」→ yes 闸门全跳；停点=上述六停点（:35 清单），不另问。
- 硬约束：在**新窗口 / 新 session** 里敲 `/socai`（agent 类型只在 session 启动时加载）；挑中等偏大、需求有点模糊的真任务。
- 并行度：`run.json` 的 `disk_profile: slow|fast`（基准 `bash scripts/disk-bench.sh`：find 3000 文件计时 >8s → slow，失败亦 slow）；当前编排 parallel 恒 1——慢盘并行是负资产（2026-12-07 复盘实证），并行是另立项，基准命令留此备查。

### 跨项目用 — 跑 install.sh
```bash
./install.sh            # 默认 --host=all（Cursor+Trae+WorkBuddy）；--host=cursor 单宿主；--verify 验装
```
装完任何项目 `/socai` 都能用。本仓是 source of truth（软链；失败则 copy）；落 `$SOCAI_HOME`（默认 `~/.local/share/socai`），不依赖 `~/.claude/skills` 当唯一全局。

## 命令索引

`node socai-batch.mjs <动词>`（bin：`socai-batch`）——**不 spawn 任何 agent**，决策永远在 stdout 单行 JSON 的 `next` 字段，编排者只读它：

- `plan-next` — 选下一条 `passes:false` 且依赖齐的 feature，写 `feature-<id>.prompt.md`（spawn 直接引用，不手拼）
- `plan-revise` — plan 修订一条命令：whitelist 追加 / spec_sync 换 exempt + orig 重快照 + validator + 事件
- `run` — 脚本编排者：`socai-batch run --slug <slug> [--parallel N] [--max-waves N] [--from <dir>]`，波循环 spawn / verify / merge（五件套 + run.json 先齐）
- `verify` — 机械 gate + tamper + trailer 三查 + 风险判定 → `next: fixer|review|next`
- `review-done` — 消费 reviewer verdict：blocker→fixer / concern→carry / APPROVE→next
- `finish` — done 收尾守卫（拒绝撒谎）+ distill prepare/done 收口
- `resume` — 烂尾恢复状态卡（≤40 行，只读）
- `anchor` — 每批 goal/非目标/invariants 锚定卡（≤20 行，只读）
- `doctor` — 五件套六检查（只读，stdout 单行 JSON）
- `report` — 从 run jsonl 实算指标出表，对照 `docs/socai-eval-baseline.md`

`node socai-call.mjs <动词>`（bin：`socai-call`）：`plan-review` / `diff-review`（跨模型审）+ `exec`（外部 executor spawn）+ `verify`（探各 backend 连通，逐行 ok/fail 表）。

runtime（源 `.claude/skills/socai/_runtime/`，装到 `$SOCAI_HOME/runtime/`）：

- `feature-list.mjs` — feature_list validator / `--table` 出表
- `bug-memory.sh recall` — 跨任务失败记忆召回（开工步）
- `run-log.sh start|snapshot-plans|event|finish|spike` — run jsonl 事件记账
- `check-artifact.sh` — 产物验收（非 0 → 停）

机械细节一句话指向：verify 内置 gate 清单 → `socai-batch.mjs` 顶部 USAGE；产物范式检查 `isChoiceApp` → `runtime/lint-smoke.mjs`；distill 质量闸 → `_runtime/distill.prompt.md`；入口与文件角色 → `AGENTS.md`；batch_base 治理 → `socai-batch.mjs` verify 段注释；attempts 口径 → `docs/socai-eval-baseline.md`。

## 现状 / 边界（诚实）

- ✅ 地基已验（ADR 0002：隔离 + 零渗漏在真实 harness 成立）；MVP + 硬化建好，测试跑 `node --test`。
- ⚠️ 机械 gate 抓机械不抓语义 → 语义层靠异模型 reviewer 兜，不保证全抓。
- ⚠️ auto-fix 可能修 A 破 B → 靠封顶 3 + 真兜底到人。
