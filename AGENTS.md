# socai — Agent Entry

> 多 agent 薄编排。家 = 本 repo。
> 结构：`AGENTS.md`（本文件）+ `specs/`（行为契约）+ `docs/decisions/`（ADR）+ `plans/`（临时脚手架）。

## 现行：`/socai`

| 入口 | 说明 |
|------|------|
| `/socai <目标>` | 编排 skill：四步——计划（`/socai-plan`）→ 校验 → `socai-batch run` 脚本波循环 → report（`.claude/skills/socai/`） |
| `/socai-spike <假设>` | 证伪前置快速试错（`.claude/skills/socai-spike/`）；方向未证/SPIKE_REQUIRED 时用，清晰确定性任务不强制，直接走 /socai |
| `/socai-plan` | 计划 skill：拆总纲 + 子 plan（`.claude/skills/socai-plan/`） |
| `/socai-attack` | 计划 review：两层 5 维方向一票否决（`.claude/skills/socai-attack/`） |
| `socai-executor` / `socai-reviewer` | subagent（`.claude/agents/`） |
| `socai-call` | 多模型薄壳：`plan-review` / `diff-review` / `exec` |
| `socai-batch` | 机械 gate 记账 + 脚本编排者 `run`：plan-next / verify / review-done / finish / doctor / report |
| `socai-backends.mjs` | `runAgent` / `resolveRouting` spawn 单点 |

手册：`docs/socai-guide.md` · 契约：`specs/ma-v3-architecture.spec.md` · 决策：`docs/decisions/0001` + `0002`。
三层 = run 波循环 spawn 外部 backend 执行 + spine 持久 + 机械 gate（详见 docs/socai-guide.md）。
**价值**：不是「想得更深」，是「**坏得更慢、能续命**」——弱模型 + 短 context + 会话会断时，靠 durable 产物 + 每批 commit 跨窗口续。

## 已删除（勿复活）

v1 自治 CLI / v2 /ma skill 已删，见 docs/decisions/0001。

## 约定

- `specs/` — 行为契约（GWT），**SSOT**。
- `docs/decisions/` — WHY / ADR。
- `.socai/<slug>/` — 单次任务临时脚手架（相对 cwd，gitignore），结束人工删。

## 安装

```bash
make install && make verify   # 或 make host HOST=cursor（单宿主）
```

默认装 Cursor+Trae+WorkBuddy；装完开新会话敲 `/socai <目标>`。
