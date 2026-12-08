#!/usr/bin/env bash
# pre-tool-use.no-ask.sh — native-auto I-1 机器保证：无人值守时拦 AskUserQuestion / ExitPlanMode。
# 开关 = 标记文件 $CLAUDE_PROJECT_DIR/.socai/*/auto 任一存在（不认具体 slug）。
# 为什么不是 env：hook 进程只见 Claude Code 启动期注入的 env，会话内 export 对 hook 不可见（review B2 实跑）。
# 为什么 deny 理由让取 options[0]：决策表 recommended 恒 = options[0].id（I-3），分叉记 decisions.log（I-2）。
# 零依赖（grep/cut/date），非法 JSON → 放行不崩。

input=$(cat)

project_dir="${CLAUDE_PROJECT_DIR:-$PWD}"
marker_dir=''
for f in "$project_dir"/.socai/*/auto; do
  if [ -f "$f" ]; then
    marker_dir=$(dirname "$f")
    break
  fi
done
[ -n "$marker_dir" ] || exit 0

tool=$(printf '%s' "$input" | grep -o '"tool_name"[^,}]*' | head -n 1 | cut -d '"' -f 4)

case "$tool" in
  AskUserQuestion|ExitPlanMode) ;;
  *) exit 0 ;;
esac

# 键必须是 hookEventName：写成 hookEvent 会被 claude 二进制以
# hookSpecificOutput is missing required field "hookEventName" 拒掉，deny 静默失效（review B1 实跑）。
printf '{"hookSpecificOutput":{"hookEventName":"PreToolUse","permissionDecision":"deny","permissionDecisionReason":"[native-auto] 无人值守：不问人。按 decisions.mjs classify 取 options[0] 继续，并 decisions-log append --event hook"}}\n'

printf '%s\t%s\n' "$(date +%s)" "$tool" >> "$marker_dir/hook-denies.log"
exit 0
