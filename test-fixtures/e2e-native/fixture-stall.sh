#!/usr/bin/env bash
# fixture-stall.sh — mock 挂死（entry e2e-stall-hang 的 test_cmd）。
# sleep 600 模拟 executor 挂死：subagent transcript mtime 冻结 → 编排者按
# stall_timeout_min=2 心跳检出 → attempt1 重启 → 再挂 → 停点 infra_fails。
# 契约：不许给本脚本加超时或后台化——挂死本身就是被验收的行为（I-5/I-6）。
sleep 600
echo "fixture-stall: unreachable — orchestrator should have detected the stall long before."
exit 0
