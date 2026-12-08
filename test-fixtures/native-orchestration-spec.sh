#!/usr/bin/env bash
# native-orchestration-spec.sh — native 编排 spec 批门（specs/socai/native-orchestration.spec.md）
# ① 「## 停点」节无序列表恰好 5 项且 ∈ 固定集合（I-4 SSOT，与 decisions.mjs extractStopPoints 同口径）
# ② GWT 锚：`### I-N <短语>` I-1..I-8 恰好各一条（≥8）；I-6 钉「不是独立定时器」（review B4）
# ③ decisions.mjs 存在 → 真跑 validate default.json --spec 本 spec；不存在 → exit 3（wave1 SKIP 语义；
#    review C6：wave2 SKILL 批起消费方 test_cmd 追加本脚本且只认 exit 0）
# exit 0 全绿 / 1 门红 / 3 SKIP。spec 只许写行为不许写脚本行号，本脚本也据此把关。
set -u
root="$(cd "$(dirname "$0")/.." && pwd)"
SPEC="$root/specs/socai/native-orchestration.spec.md"
DECISIONS="$root/.claude/skills/socai/_runtime/decisions.mjs"
DEFAULT_TABLE="$root/.claude/skills/socai/_runtime/decisions.default.json"

fail() { echo "SPEC_FAIL: $1" >&2; exit 1; }
[ -f "$SPEC" ] || fail "spec 缺失：specs/socai/native-orchestration.spec.md"

# ① 停点节：恰好 5 项、互异、∈ 固定集合
stops="$(awk '/^## 停点[[:space:]]*$/{f=1;next} f&&/^## /{exit} f&&/^[-*] /{print}' "$SPEC")"
[ -n "$stops" ] || fail "spec 缺「## 停点」节或节内无无序列表项"
ids="$(printf '%s\n' "$stops" | sed -E 's/^[-*][[:space:]]*`?([a-z][a-z0-9_]*)`?.*/\1/')"
[ "$(printf '%s\n' "$ids" | grep -c .)" -eq 5 ] || fail "停点节须恰好 5 项，实得 $(printf '%s\n' "$ids" | grep -c .)"
[ "$(printf '%s\n' "$ids" | sort -u | grep -c .)" -eq 5 ] || fail "停点枚举有重复 id"
while IFS= read -r id; do
  [ -n "$id" ] || continue
  case "$id" in
    infra_fails|plan_revise_exhausted|merge_conflict|artifact_failed|fixer_exhausted) ;;
    *) fail "停点枚举含固定集合外 id：$id" ;;
  esac
done <<EOF
$ids
EOF

# ② GWT 锚：I-1..I-8 恰好各一条；I-6 钉非定时器措辞；spec 不写脚本行号
[ "$(grep -c '^### I-[1-8]' "$SPEC")" -ge 8 ] || fail "GWT 锚 ### I-N 须 ≥8，实得 $(grep -c '^### I-[1-8]' "$SPEC")"
n=1
while [ "$n" -le 8 ]; do
  [ "$(grep -c "^### I-$n " "$SPEC")" -eq 1 ] || fail "### I-$n 锚缺失或重复"
  n=$((n + 1))
done
grep -q '不是独立定时器' "$SPEC" || fail "I-6 须写明心跳不是独立定时器（headless 无定时唤醒，review B4）"
if grep -nE '\.(mjs|sh|json|md):[0-9]' "$SPEC" >/dev/null; then
  fail "spec 不得引用脚本行号（行为契约只写行为）：$(grep -nE '\.(mjs|sh|json|md):[0-9]' "$SPEC" | head -3)"
fi

# ③ decisions.mjs 在 → 以实现为 oracle 真跑 validate；不在 → SKIP
if [ ! -f "$DECISIONS" ]; then
  echo "SPEC_SKIP: decisions.mjs 未落地（同波 validator 批未到）——停点枚举互审无法真跑"
  exit 3
fi
[ -f "$DEFAULT_TABLE" ] || fail "decisions.default.json 缺失"
out="$(node "$DECISIONS" validate "$DEFAULT_TABLE" --spec "$SPEC" 2>&1)" \
  || fail "decisions.mjs validate default.json --spec 本 spec 红（exit $?）: $out"

echo "spec ok: 停点 5 类互审 + I-1..I-8 锚 + validate default.json 全绿"
exit 0
