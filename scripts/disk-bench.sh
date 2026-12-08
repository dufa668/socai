#!/bin/sh
# disk-bench.sh — 磁盘基准：find 3000 文件计时，>8s → slow，否则 fast；基准失败 → slow；exit 0 恒。
# 产 run.json 的 disk_profile 字段（slow|fast）；并行调度另立项，此处只出基准值不接调度。
# 用法：bash scripts/disk-bench.sh [基准目录]（默认 $TMPDIR，与仓同卷即可）
set -u
DIR="${1:-${TMPDIR:-/tmp}}"
T="$(mktemp -d "$DIR/socai-disk-bench-XXXXXX" 2>/dev/null)" || T="$(mktemp -d /tmp/socai-disk-bench-XXXXXX 2>/dev/null)" || { echo 'disk_profile: slow'; exit 0; }
trap 'rm -rf "$T"' EXIT
i=0
while [ "$i" -lt 3000 ]; do : > "$T/f$i" 2>/dev/null || break; i=$((i + 1)); done
[ "$i" -eq 3000 ] || { echo 'disk_profile: slow'; exit 0; }
START="$(date +%s)"
find "$T" -type f >/dev/null 2>&1 &
FP=$!
( sleep 30; kill "$FP" 2>/dev/null ) >/dev/null 2>&1 &
WP=$!
wait "$FP"
RC=$?
kill "$WP" 2>/dev/null
wait "$WP" 2>/dev/null
ELAPSED=$(( $(date +%s) - START ))
if [ "$ELAPSED" -gt 8 ] || [ "$RC" -ne 0 ]; then
  echo 'disk_profile: slow'
else
  echo 'disk_profile: fast'
fi
exit 0
