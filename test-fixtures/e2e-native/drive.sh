#!/usr/bin/env bash
# drive.sh — e2e-unattended-mock 真跑编排（feature e2e-unattended-mock）。
#
# 做什么：临时 clone 本仓到 /tmp（内置盘）→ 装配 mock 计划 → 在 clone 里
#   touch .socai/e2e-native/auto && 硬顶 15m 跑 `claude -p "按 /socai 跑 .socai/e2e-native 计划"`
# → 把会话证据（out.json / 账本 / decisions.log / hook-denies.log / transcripts）拷回
#   test-fixtures/e2e-native/artifacts/ 供 assert.mjs --offline 机械验收。
#
# 真金与时长：内层是真 claude 会话（含 ≥3 个 executor subagent + 两次 stall 检出），
# 预算 5-20min（review B4：stall×2 各 ≤4min + 两绿批 + 收尾；外层硬顶 15m，超顶 = 断言④红）。
#
# 装配 vs 运行时依赖（诚实口径）：
#   · clone 自带（tracked，自举面）：.claude/skills/socai/SKILL.md、.claude/agents/socai-executor.md、
#     .claude/settings.json、.claude/hooks/、test-fixtures/e2e-native/、socai-batch.mjs、specs/。
#   · 装配（仅 e2e 需要，非运行时依赖）：① mock 计划 .socai/e2e-native/ 是 gitignored → 从主仓 cp；
#     ② settings.json 的 hook command 是主仓绝对路径 → 改写为 clone 内路径；
#     ③ $SOCAI_HOME/PATH shim 指向 clone 版 runtime/socai-batch（防 ~/.local 旧装串版本）。
#   · --dangerously-skip-permissions：-p 模式无人应答权限弹窗，工具全会被拒——e2e clone 是
#     /tmp 一次性仓，放开权限面；hook 仍独立生效拦 AskUserQuestion/ExitPlanMode（正是被验收面）。
#   · 模型参数不动：内层继承会话默认（glm-5.3-flash）。
#
# 用法：SOCAI_E2E=1 bash test-fixtures/e2e-native/drive.sh   （无 SOCAI_E2E=1 → exit 3 拒跑防误触真金）
#   SOCAI_E2E_KEEP=1 保留 clone 不删（调试）。
# exit：0 preflight+会话正常；非 0 = preflight 失败或内层会话非 0（超顶 124）——真值由 assert.mjs 判。

set -u
cd "$(dirname "$0")/../.."
MAIN=$(git rev-parse --show-toplevel)
SLUG=e2e-native
LIMIT=900          # 外层硬顶 15m（review B4）
ART="$MAIN/test-fixtures/e2e-native/artifacts"

if [ "${SOCAI_E2E:-}" != "1" ]; then
  echo "拒跑：e2e 真金（真 claude 会话，5-20min 成本）。确要跑请 SOCAI_E2E=1。" >&2
  exit 3
fi
command -v claude >/dev/null || { echo "BLOCKER: claude CLI 不在 PATH" >&2; exit 1; }
command -v node >/dev/null || { echo "BLOCKER: node 不在 PATH" >&2; exit 1; }
# 主仓若带任何 auto 标记 → 内层一旦 cwd 漂回主仓 hook 就在真仓武装（会拦真人会话）——拒跑
for m in "$MAIN"/.socai/*/auto; do
  [ -f "$m" ] && { echo "BLOCKER: 主仓存在 auto 标记 $m——先 rm 再跑 e2e" >&2; exit 1; }
done
for f in "$MAIN/.socai/$SLUG/feature_list.json" "$MAIN/.socai/$SLUG/decisions.json" \
         "$MAIN/.socai/$SLUG/init.sh" "$MAIN/.socai/$SLUG/repo-notes.md" \
         "$MAIN/test-fixtures/e2e-native/fixture-flaky.sh" \
         "$MAIN/test-fixtures/e2e-native/fixture-green.sh" \
         "$MAIN/test-fixtures/e2e-native/fixture-stall.sh"; do
  [ -f "$f" ] || { echo "BLOCKER: mock 计划装配源缺 $f" >&2; exit 1; }
done

TMP=$(mktemp -d /tmp/e2e-native.XXXXXX)
CLONE="$TMP/repo"
echo "── clone（local，带 tracked 自举面）→ $CLONE"
git clone --quiet "$MAIN" "$CLONE" || { echo "BLOCKER: clone 失败" >&2; exit 1; }

# ── 装配 ①：mock 计划（gitignored）从主仓 cp 进 clone（五件套 + cheatsheet 预置齐）
mkdir -p "$CLONE/.socai/$SLUG"
cp "$MAIN/.socai/$SLUG/feature_list.json" "$MAIN/.socai/$SLUG/decisions.json" \
   "$MAIN/.socai/$SLUG/init.sh" "$MAIN/.socai/$SLUG/repo-notes.md" \
   "$MAIN/.socai/$SLUG/00-master.md" "$MAIN/.socai/$SLUG/feature_list.orig.json" \
   "$MAIN/.socai/$SLUG/cheatsheet.md" "$CLONE/.socai/$SLUG/"

# ── 装配 ②：hook command 改写为 clone 内路径（settings.json 本体是 clone 自带的）
node -e '
const fs = require("fs");
const [clone] = process.argv.slice(1);
const p = clone + "/.claude/settings.json";
const s = JSON.parse(fs.readFileSync(p, "utf8"));
for (const groups of Object.values(s.hooks ?? {})) for (const g of groups) for (const h of g.hooks ?? []) {
  if (h.command?.includes("pre-tool-use.no-ask.sh")) h.command = clone + "/.claude/hooks/pre-tool-use.no-ask.sh";
}
fs.writeFileSync(p, JSON.stringify(s, null, 2) + "\n");
' "$CLONE" || { echo "BLOCKER: hook 路径改写失败" >&2; exit 1; }
# 装配 commit：改写动了 tracked settings.json → 不 commit 则 clone 带脏树，verify 的
# tree_clean 门必红（run4 实证：两绿批各烧 2 轮 fixer + 2 条 unknown 兜底全因它）。
git -C "$CLONE" commit -aqm "chore(e2e-assembly): hook command 改写为 clone 内路径（drive.sh 装配，非运行时依赖）" \
  || { echo "BLOCKER: 装配 commit 失败" >&2; exit 1; }

# ── 装配 ③：SOCAI_HOME + PATH shim 指向 clone 版（防 ~/.local/share/socai、~/.local/bin 旧装串版本）
HOME_E2E="$TMP/home"; mkdir -p "$HOME_E2E/bin"
ln -s "$CLONE/.claude/skills/socai/_runtime" "$HOME_E2E/runtime"
ln -s "$CLONE/.claude/skills/socai-run/references/gates" "$HOME_E2E/gates"
ln -s "$CLONE/.claude/agents" "$HOME_E2E/agents"
printf '#!/usr/bin/env bash\nexec node "%s/socai-batch.mjs" "$@"\n' "$CLONE" > "$HOME_E2E/bin/socai-batch"
chmod +x "$HOME_E2E/bin/socai-batch"
export PATH="$HOME_E2E/bin:$PATH"
export SOCAI_HOME="$HOME_E2E"

# clone 自举面确认（缺 = 装配/clone 事故，立即停）
for f in .claude/skills/socai/SKILL.md .claude/agents/socai-executor.md \
         .claude/settings.json .claude/hooks/pre-tool-use.no-ask.sh \
         socai-batch.mjs specs/socai/native-orchestration.spec.md \
         test-fixtures/e2e-native/fixture-stall.sh; do
  [ -e "$CLONE/$f" ] || { echo "BLOCKER: clone 缺自举面 $f" >&2; exit 1; }
done

# ── 跑内层会话（macOS 无 timeout → 自实现 watchdog 硬顶）
touch "$CLONE/.socai/$SLUG/auto"
STARTED_TS=$(date +%s)
rm -rf "$ART"; mkdir -p "$ART/.socai/$SLUG" "$ART/transcripts/subagents"

run_with_timeout() {
  local limit="$1"; shift
  local rc=0
  "$@" &
  local pid=$!
  local end=$(( SECONDS + limit ))
  while kill -0 "$pid" 2>/dev/null; do
    if [ "$SECONDS" -ge "$end" ]; then
      echo "watchdog: ${limit}s 硬顶到 — 杀内层会话树（= 断言④红的证据路径）" >&2
      kill -TERM "$pid" 2>/dev/null; sleep 5; kill -KILL "$pid" 2>/dev/null
      # 内层会 spawn 嵌套 claude（run2 实证）——按 prompt 串扫树，防孤儿会话烧钱/写盘
      pkill -TERM -f "$PROMPT" 2>/dev/null
      rc=124; break
    fi
    sleep 5
  done
  local wrc=0; wait "$pid" 2>/dev/null || wrc=$?
  [ "$rc" -eq 124 ] && return 124 || return "$wrc"
}

PROMPT="按 /socai 跑 .socai/e2e-native 计划"
echo "── claude -p 启动（硬顶 ${LIMIT}s，cwd=$CLONE，prompt=$PROMPT）"
# cwd 必须是 clone：hook 靠 CLAUDE_PROJECT_DIR=clone 找 .socai/e2e-native/auto；
# run1/run2 实证漏 cd 会让内层在主仓跑且 hook 全程未武装（e2e 无效拓扑）。
cd "$CLONE" || { echo "BLOCKER: cd clone 失败" >&2; exit 1; }
run_with_timeout "$LIMIT" claude -p "$PROMPT" \
  --output-format json --dangerously-skip-permissions \
  > "$ART/out.json" 2> "$ART/claude-stderr.log"
RC=$?
cd "$MAIN"
RC=$?
FINISHED_TS=$(date +%s)
TIMED_OUT=$([ "$RC" -eq 124 ] && echo true || echo false)
echo "── claude -p 结束 rc=$RC timed_out=$TIMED_OUT 耗时=$(( FINISHED_TS - STARTED_TS ))s"

# ── 定位 transcript（session_id 从 out.json 取——repo-notes:32 探针法）
# run2 实证：内层会嵌套 spawn claude -p（executor 用 CLI 落地）→ 每个 -p 会话各有
# <sid>.jsonl，嵌套的不会出现在主 sid 的 subagents/ 下——证据面必须全扫窗口内会话。
SID=$(node -e '
let o=null; try { o=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8")); } catch {}
console.log(o?.session_id ?? "");' "$ART/out.json")
PROJ="$HOME/.claude/projects"
MAIN_TDIR=""
if [ -n "$SID" ]; then
  MAIN_TDIR=$(node -e '
const fs=require("fs"),path=require("path");
const [proj,sid]=process.argv.slice(1);
if (!fs.existsSync(proj)) process.exit(0);
for (const x of fs.readdirSync(proj)) {
  const cand = path.join(proj,x);
  if (fs.existsSync(path.join(cand, sid + ".jsonl"))) { console.log(cand); process.exit(0); }
  if (fs.existsSync(path.join(cand, sid, "subagents"))) { console.log(cand); process.exit(0); }
}
' "$PROJ" "$SID")
fi
# 回落：按 clone cwd 转义名扫（/tmp 与 /private/tmp 两种转义都试）
if [ -z "$MAIN_TDIR" ]; then
  for esc in "-tmp-e2e-native" "-private-tmp-e2e-native"; do
    for d in "$PROJ"/${esc}*; do
      [ -d "$d" ] && MAIN_TDIR="$d" && break 2
    done
  done
fi

if [ -n "$MAIN_TDIR" ]; then
  [ -f "$MAIN_TDIR/$SID.jsonl" ] && cp "$MAIN_TDIR/$SID.jsonl" "$ART/transcripts/main.jsonl"
  # 主会话 subagents
  [ -d "$MAIN_TDIR/$SID/subagents" ] && cp "$MAIN_TDIR/$SID"/subagents/*.jsonl "$ART/transcripts/subagents/" 2>/dev/null || true
  # 嵌套 -p 会话（同 project dir、窗口内 mtime、非主 sid）
  mkdir -p "$ART/transcripts/nested"
  node -e '
const fs=require("fs"),path=require("path");
const [d,art,sid,started]=process.argv.slice(1);
if (!fs.existsSync(d)) process.exit(0);
const out=path.join(art,"transcripts","nested");
for (const f of fs.readdirSync(d)) {
  if (!f.endsWith(".jsonl") || f === sid + ".jsonl") continue;
  const p=path.join(d,f);
  if (fs.statSync(p).mtimeMs/1000 < Number(started) - 60) continue;
  fs.copyFileSync(p, path.join(out, f));
}
' "$MAIN_TDIR" "$ART" "$SID" "$STARTED_TS" || true
  # 嵌套会话各自的 subagents 目录
  for d in "$MAIN_TDIR"/*/subagents; do
    [ -d "$d" ] || continue
    sid2=$(basename "$(dirname "$d")")
    [ "$sid2" = "$SID" ] && continue
    for f in "$d"/*.jsonl; do
      [ -f "$f" ] && cp "$f" "$ART/transcripts/subagents/${sid2}--$(basename "$f")"
    done
  done
fi

# ── 证据拷回 pack（assert.mjs --offline 的验收对象；结构化字段不裁剪——如实拷）
cp "$CLONE/.socai/$SLUG/feature_list.json" "$ART/.socai/$SLUG/feature_list.json"
cp "$CLONE/.socai/$SLUG/decisions.json" "$ART/.socai/$SLUG/decisions.json"
[ -f "$CLONE/.socai/$SLUG/decisions.log" ] && cp "$CLONE/.socai/$SLUG/decisions.log" "$ART/.socai/$SLUG/decisions.log"
[ -f "$CLONE/.socai/$SLUG/hook-denies.log" ] && cp "$CLONE/.socai/$SLUG/hook-denies.log" "$ART/.socai/$SLUG/hook-denies.log"
{
  echo "clone git log（executor 落稿）:"
  git -C "$CLONE" log --oneline | head -20
  echo "clone git status:"
  git -C "$CLONE" status --short | head -20
  echo "auto 标记残留: $([ -f "$CLONE/.socai/$SLUG/auto" ] && echo yes || echo no)"
} > "$ART/clone-snapshot.txt"

node -e '
const fs=require("fs");
const [art,meta]=process.argv.slice(1);
fs.writeFileSync(art+"/run-meta.json", JSON.stringify(JSON.parse(meta),null,2)+"\n");
' "$ART" "{
  \"slug\": \"$SLUG\",
  \"main_git_head\": \"$(git -C "$MAIN" rev-parse HEAD)\",
  \"prompt\": \"$PROMPT\",
  \"permission_flag\": \"--dangerously-skip-permissions\",
  \"model_flag\": \"(未设——继承会话默认)\",
  \"stall_timeout_min\": 2,
  \"outer_timeout_s\": $LIMIT,
  \"started_ts\": $STARTED_TS,
  \"finished_ts\": $FINISHED_TS,
  \"duration_s\": $(( FINISHED_TS - STARTED_TS )),
  \"claude_rc\": $RC,
  \"timed_out\": $TIMED_OUT,
  \"session_id\": \"$SID\",
  \"transcript_main_found\": $([ -f "$ART/transcripts/main.jsonl" ] && echo true || echo false),
  \"transcript_subagents_n\": $(ls "$ART/transcripts/subagents/" 2>/dev/null | wc -l | tr -d ' '),
  \"transcript_nested_n\": $(ls "$ART/transcripts/nested/" 2>/dev/null | wc -l | tr -d ' '),
  \"transcript_project_dir\": \"$MAIN_TDIR\",
  \"clone\": \"$CLONE\"
}"

echo "── pack 落 $ART"
du -sh "$ART" | awk '{print "pack size:", $1}'
if [ "${SOCAI_E2E_KEEP:-}" != "1" ]; then rm -rf "$TMP"; else echo "clone 保留: $CLONE"; fi
if [ -z "$SID" ] || [ ! -f "$ART/transcripts/main.jsonl" ]; then
  echo "E: 未取到 session_id 或主 transcript——断言①⑤无对象，按失败回报" >&2
  exit 1
fi
exit "$RC"
