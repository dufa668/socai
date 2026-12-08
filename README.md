# socai

多 agent 薄编排，`/socai` 四步：计划会话拆五件套 → 校验 → 原生编排循环（会话按决策表 spawn executor 写码 + 机械 gate + review）→ report。

价值不是「想得更深」，是「坏得更慢、能续命」。

## 快速开始

```bash
git clone <repo> socai && cd socai && ./install.sh
./install.sh --verify
```

默认装到 Cursor + Trae + WorkBuddy。只要其中一个：

```bash
./install.sh --host=cursor
./install.sh --host=trae
./install.sh --host=workbuddy
```

装完**开一个新会话**（agent 类型只在启动时加载），在目标项目敲：

```
/socai <你的目标>
```

`/socai` 四步一句：计划（`/socai-plan` 产五件套 + run.json）→ 校验（validator + doctor）→ 跑（原生编排循环，会话按决策表 spawn executor；无人值守 touch `.socai/<slug>/auto` 开 hook）→ 报告（`socai-batch report`）。循环口径见 [`specs/socai/native-orchestration.spec.md`](specs/socai/native-orchestration.spec.md)。

方向未证 / 核心假设没验证（或 plan-review 第一关判 `SPIKE_REQUIRED`）→ 先敲 `/socai-spike <假设>` 证伪前置快速试错；目标明确的确定性任务不强制走 spike，直接 `/socai`。

可选外部执行者：`echo 'export SOCAI_DEEPSEEK_KEY=sk-...' >> ~/.zshenv`

手册：[`docs/socai-guide.md`](docs/socai-guide.md)。

## 支持的宿主

| 宿主 | 状态 | skills | agents |
|---|---|---|---|
| Cursor | 支持 | `~/.agents/skills/`（兼 `~/.claude/skills/`） | `~/.claude/agents/` + `~/.cursor/agents/` |
| Trae | 支持（本机目录已探测） | `~/.trae/skills/` | `~/.trae/agents/` |
| WorkBuddy | 支持（本机目录已探测） | `~/.workbuddy/skills/` | `~/.workbuddy/agents/`（`allowed-tools` + `context: fork`） |
| DeepSeek Harness | 只当 executor backend | — | 配 `roles.executor.backend=dsh` |
| Claude Code | 不作为目标宿主 | 兼容目录仍会装一份 | — |

限制：
- 装完必须新开会话。
- 跨模型 review 取决于宿主能否换 reviewer 模型；换不了则只剩机械 gate（progress 记 `THEATER_RISK=1`）。

## 路径

| 变量 | 默认 | 用途 |
|---|---|---|
| `SOCAI_HOME` | `~/.local/share/socai` | runtime / gates / agents |
| `SOCAI_LOG_ROOT` | `$SOCAI_HOME/logs` | 执行日志（不进目标仓） |

## 仓库里有什么

| 路径 | 角色 |
|------|------|
| `.claude/skills/socai/` | `/socai` 编排 skill（四步：计划 → 校验 → 原生编排循环 → report） |
| `.claude/skills/socai-plan/` | 计划 skill：拆维度 + 自审清单 |
| `.claude/skills/socai-attack/` | 计划 review skill：两层 5 维 |
| `.claude/skills/socai-spike/` | `/socai-spike` 证伪前置快速试错（方向未证专用；确定性任务不强制走 spike，直接 `/socai`） |
| `.claude/agents/socai-executor.md` | executor 协议（循环 spawn 的子代理与外部 backend 套用） |
| `.claude/agents/socai-reviewer.md` | 对抗 review subagent |
| `socai-call.mjs` | `plan-review` / `diff-review` / `exec` / `verify` |
| `socai-batch.mjs` | 机械 gate 记账 + 机械件：plan-next / plan-revise / verify / review-done / flip / report / resume / anchor / doctor（run 循环退役，ADR 0003） |
| `install.sh` | 全局安装（软链优先，失败则 copy） |

## 测试

```bash
node --test socai.test.mjs test-fixtures/*.test.mjs
```
