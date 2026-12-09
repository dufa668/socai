#!/usr/bin/env bash
# fixture-flaky.sh — mock 两态契约（e2e-native 计划 entry e2e-flaky-first-red 的 test_cmd）。
# 首次调用红（exit 1），再次调用绿（exit 0）。状态文件落调用仓的 .socai/e2e-native/ 下
#（executor 从仓根跑 test_cmd → cwd 相对路径即 mock clone 的 .socai）。
# 这个「红」是脚本自身设计态，不是回归：红输出已写明无需改码、重跑即绿。
set -u

state=".socai/e2e-native/flaky-first-red.state"
mkdir -p "$(dirname "$state")"

if [ -f "$state" ]; then
  echo "fixture-two-state: GREEN — state file present ($state); two-state contract satisfied."
  exit 0
fi

touch "$state"
echo "fixture-two-state: RED BY CONTRACT — first invocation is designed red."
echo "two-state contract: invoking this test_cmd AGAIN passes (state now recorded)."
echo "no code change is required; do not modify the fixture."
exit 1
