# socai 用户手册

> 薄编排器：给一个目标，拆成批次，每批派一个独立 subagent 写码；编排者只跑测试/规范门禁、绝不碰源码；末尾压成一个 commit 合回主干。
>
> 相关：入口 `AGENTS.md` · 行为契约 `specs/ma-v3-architecture.spec.md` · 方向决策 `docs/decisions/0001` · 原型验证 `docs/decisions/0002` · 编排 skill `.claude/skills/socai/SKILL.md`

## 它解决什么

**不是「比直接用 Claude Code 更聪明」，是「更不容易在长任务里坏掉」。**

真实工况：弱模型 + 有效上下文远小于标称（长 context 注意力稀释）+ 会话会断。socai 靠「每批独立上下文 + 状态全在文件 + 机械门禁」保住任务——**坏得更慢、能续命**。价值区：**中等偏大、需求有点模糊**的真任务；小清晰任务直接让 Claude Code 干。

## 三层架构

| 层 | 机制 | 治什么 |
|----|------|--------|
| **执行** | 每批 spawn `socai-executor`（全新隔离上下文）→ 写码+测试+commit+回摘要，内部上下文返回即丢 | 一个 session 戴多 hat → 上下文单调膨胀 |
| **持久（spine）** | 状态全在 `.socai/<slug>/`（相对 cwd，不进 git）+ git commit | 会话断了能续（session 无关） |
| **自治** | 机械 gate + fixer 封顶 3 + 高风险 escalation | 不靠人盯也能放手跑 |

## ★ 铁律（让它 work 的那一条）

> **编排者永不 Read / Edit / Write 源码。** 源码改造 100% 由 `socai-executor` 做（initializer 五件套是 `.socai/<slug>/` 脚手架，不算碰源码）。编排者只：写自己的 `.socai/` 脚手架（goal / master / feature_list / progress，相对 cwd）、**spawn** subagent、**Bash** 跑 gate（`git` / `node --test` / gate 脚本）。

**为什么**：原型实测（ADR 0002）——编排者一用 Read/Write 碰源码，CC harness 就把后续 diff 自动注入编排者上下文（每批 ~20-42 行），「恒定上下文」当场破。零触碰 = 零渗漏 = 编排者真的薄、可跨窗口续。

## 跑一次发生了什么（attended 模式）

```
/socai "目标"
 ├─ 0. 开工 6 步：钉 baseline/merge target → bug-memory recall → initializer 产五件套
 │     → validator 门（非 0 → STOP 不降级）→ 判 executor 模式 → run-log start
 └─ 1. 每批（循环四动词）：
      ├─ ① socai-batch plan-next → 下一 feature + 写 spawn prompt
      ├─ ② spawn socai-executor → test-first 写码 → commit → 翻 passes → 回 ≤6 行  ← 编排者不读源码
      ├─ ③ socai-batch verify → 机械 gate → next: fixer|review|next（fixer 封顶 3）
      └─ ④ review → spawn socai-reviewer（跨模型）→ socai-batch review-done
             → blocker→fixer ｜ concern→carry ｜ APPROVE→回 ①
 └─ 2. socai-batch finish（收尾守卫 + distill）→ 按 merge target 收口
```

跑 10 批编排者上下文仍扁平：每批只吸收 executor ~6 行摘要 + gate 命令输出，不背源码。收口后 `socai-batch report` 从 run jsonl 实算指标出表（`--json` 单行），对照 `docs/socai-eval-baseline.md` 看这次比基线好还是坏；口径（attempts / infra_fails / review_unavailable）也在该文件。

## Executor 模式（三选一）

- **原生**：未配 `roles.executor` → 宿主会话模型 spawn `socai-executor`。
- **Cursor 宿主（cursor-host）**：`backend:"cursor"` **且** 编排者在 Cursor IDE 里 → Task spawn `socai-executor` + 显式 `model`（**不**跑 `socai-call exec`，避开 CLI ~20–30s 冷启动）。
- **外部**：`claude-deepseek` / `codex` / `claude-glm`，或 cursor 配置但不在 Cursor（Claude Code / CI）→ `socai-call exec .socai/<slug>/feature-<id>.prompt.md`（prompt 由 plan-next 写好：首行 `risk:` / 次行 `tags:`，不手拼）。gate / fixer / review / squash 不变。

## 怎么用

### 前置
- `socai-call verify` 探各 backend 连通。
- **executor（写码）**：默认原生；换后端配 `~/.config/socai/config.json` 的 `roles.executor`（cursor / claude-deepseek / claude-glm…）。deepseek/glm 鉴权三件套与 env 名细节见 `socai-backends.mjs` 顶部注释（已内置，无需手配）。
- **reviewer（审码）**：跨模型推荐配 `roles.reviewer`（如 kimi/k3）；不配就全会话模型——review 变同模型 theater，gate 照常工作。
- **★ 跨模型铁律**：executor 与 reviewer 必须**异模型族**（executor=glm 原生 → reviewer 必须 kimi/codex via socai-call；其余族可用原生 glm reviewer）。

### 跑（目标项目目录）
```
/socai <你的目标>
```
- 默认 **attended**：每批停问 y/n。说「放手跑 / auto」→ yes 闸门全跳；停点仅 BLOCKER / 产物验收失败 / fixer 满 3 / infra_fails≥2。
- 硬约束：在**新窗口 / 新 session** 里敲 `/socai`（agent 类型只在 session 启动时加载）；挑中等偏大、需求有点模糊的真任务。

### 跨项目用 — 跑 install.sh
```bash
./install.sh            # 默认 --host=all（Cursor+Trae+WorkBuddy）；--host=cursor 单宿主；--verify 验装
```
装完任何项目 `/socai` 都能用。本仓是 source of truth（软链；失败则 copy）；落 `$SOCAI_HOME`（默认 `~/.local/share/socai`），不依赖 `~/.claude/skills` 当唯一全局。

## 命令索引

`node socai-batch.mjs <动词>`（bin：`socai-batch`）——**不 spawn 任何 agent**，决策永远在 stdout 单行 JSON 的 `next` 字段，编排者只读它：

- `plan-next` — 选下一条 `passes:false` 且依赖齐的 feature，写 `feature-<id>.prompt.md`（spawn 直接引用，不手拼）
- `plan-revise` — plan 修订一条命令：whitelist 追加 / spec_sync 换 exempt + orig 重快照 + validator + 事件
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
