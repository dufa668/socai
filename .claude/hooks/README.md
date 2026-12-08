# no-ask hook（native-auto I-1 机器保证）

## 开 / 关
- 开：目标仓建标记文件 `.socai/<slug>/auto`（`mkdir -p .socai/<slug> && touch .socai/<slug>/auto`）。任一 `.socai/*/auto` 存在即开，不认具体 slug。
- 关：删标记（`rm .socai/<slug>/auto`），hook 立即放行一切。
- 无人值守 run 由编排者建标记；人接管的会话删标记即恢复问人。

## deny 消息怎么读
拦下 AskUserQuestion / ExitPlanMode 时，Claude 收到 deny，理由文本：
`[native-auto] 无人值守：不问人。按 decisions.mjs classify 取 options[0] 继续，并 decisions-log append --event hook`
含义：不要停，按决策表 classify 机械分类取 options[0] 继续，分叉记入 decisions.log。
每次 deny 另追加一行 `<epoch秒>\t<tool_name>` 到 `.socai/<slug>/hook-denies.log`（审计）。

## 为什么是标记文件不是 env 开关
hook 进程只见 Claude Code 启动期注入的 env（review B2 实跑）：会话内 `export SOCAI_AUTO=1` 对 hook 不可见，env 开关是假的。标记文件按存在性判定，随时开/关，跨会话稳。

## 为什么不是 prompt 约定
prompt 约定会被长上下文稀释、被模型忽略。PreToolUse hook 在工具调用前同步拦截，模型无法绕过——deny 是硬门不是建议（I-1 要求机器保证）。

## 注册（必须，否则不生效）
`node scripts/install-hooks.mjs`（用户级 `~/.claude/settings.json`，对所有仓生效）
`node scripts/install-hooks.mjs --project`（项目级 `<cwd>/.claude/settings.json`）
幂等可重跑；只动 hooks.PreToolUse，其他键原样保留。

## 输出契约
单行 JSON，键必须是 `hookEventName`。写成 `hookEvent` 时 claude 二进制报
`hookSpecificOutput is missing required field "hookEventName"`，deny 静默失效、Bash 照跑（review B1 实跑证据）。
