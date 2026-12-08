# socai — Agent Entry

> 多 agent 薄编排。家 = 本 repo。
> 结构：`AGENTS.md` + `specs/`（行为契约）+ `docs/decisions/`（ADR）+ `plans/`（临时脚手架）。

## 现行：`/socai`

| 入口 | 说明 |
|------|------|
| `/socai <目标>` | 编排 skill：计划 → 校验 → 原生编排循环（会话按决策表跑，标记文件开 hook）→ report（`.claude/skills/socai/`） |
| `/socai-spike <假设>` | 证伪前置快速试错（`.claude/skills/socai-spike/`）；方向未证/SPIKE_REQUIRED 时用；确定性任务不强制，直接走 /socai |
| `/socai-plan` | 计划 skill：拆总纲 + 子 plan（`.claude/skills/socai-plan/`） |
| `/socai-attack` | 计划 review：两层 5 维方向一票否决（`.claude/skills/socai-attack/`） |
| `socai-executor` / `socai-reviewer` | subagent（`.claude/agents/`） |
| `socai-call` | 多模型薄壳：`plan-review` / `diff-review` / `exec` |
| `socai-batch` | 机械件：verify / flip / plan-next / plan-revise / review-done / report / doctor（run 循环退役，ADR 0003） |
| hook + `decisions.json` | PreToolUse 拦问（标记文件开）+ 决策表 classify→options[0] |

手册：`docs/socai-guide.md` · 契约：`specs/socai/native-orchestration.spec.md` · 决策：`docs/decisions/0001`-`0003`。
三层 = 原生循环 spawn socai-executor + spine 持久（feature_list + decisions.log）+ 机械 gate / 决策表。
**价值**：不是「想得更深」，是「**坏得更慢、能续命**」——弱模型 + 短 context + 会话会断时，靠 durable 产物 + 每批 commit 跨窗口续。

## 已删除（勿复活）

v1 CLI / v2 /ma 已删，见 docs/decisions/0001。

## 约定

- `specs/` — 行为契约（GWT），**SSOT**。
- `docs/decisions/` — WHY / ADR。
- `.socai/<slug>/` — 任务临时脚手架（gitignore），结束人工删。

## 安装

```bash
make install && make verify   # 或 make host HOST=cursor
```

默认装 Cursor+Trae+WorkBuddy；装完开新会话敲 `/socai <目标>`。
