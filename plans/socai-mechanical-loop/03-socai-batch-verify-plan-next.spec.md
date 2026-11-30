# Batch 3 — socai-batch：`plan-next` + `verify`

risk: low
tags: orchestration,cli

> 跨模型 review 修订（2026-11-30）：① 合成临时 spec 喂 gate（原稿会因 hack-count/spec-sync 空 argv exit 2 → 每批无限 fixer）② `tree_clean`/`wip_head` 内置 gate（原 exit 2 不记事件 = auto 死路）③ gates 目录解析防 vendored 旧 gate 假绿 ④ gate fail 由 socai-batch 写 fixer 事件 + 事件带 head sha ⑤ `feature` 走 `--json`（run-log.sh argv 不认 `--feature`）⑥ tamper 先于 eval ⑦ is-high-risk exit 2 = gate 错误。

## Spec（行为契约）

新 `socai-batch.mjs`（repo 根，与 `socai-call.mjs` 并列；零依赖 node 内建；`isMain` 判定沿用 `socai-call.mjs:363`；export 供测试）。本批两个子命令，**不 spawn 任何 agent**。

**`plan-next --slug S [--cwd P]`**（只读，不写任何文件——写 prompt 文件是 B7 的事）
- 读 `.socai/S/feature_list.json` → B1 validator，非 ok → exit 2
- 选第一条 `passes:false` 且 `depends_on` 全 `passes:true` 的 entry
- 无 JSON 且 `progress.md` 有批次表 → Markdown 退路（债 #1），stdout `source:"markdown"` + stderr warn
- 无可做 → `{"next":"none","remaining":N}` exit 0
- stdout 单行 JSON：`{source, feature:{…含 whitelist/spec_sync/contract/artifact/tags}, remaining}`

**`verify --slug S --base <sha> --feature <id> [--batch N] [--test-cmd "<cmd>"] [--gate-timeout 1200] [--cwd P]`**
- **前置即 gate**（不是死路）：`tree_clean`（`git status --porcelain` 空）、`wip_head`（扫 `base..HEAD` 全部 commit subject，任一 `^wip\(batch\):` → fail，排除 `plans/` `.socai/` 治理 commit）——不满足 → 记 `{name, exit:2}`，`next:"fixer", reason:"gate:<name>"`，attempts+1（吃封顶 3）
- `test_cmd` 来源：`--test-cmd` > entry.test_cmd → 都无 exit 2（`NO_TEST_CMD`，用法错不记事件）
- **步骤 1 tamper 先于一切 eval**：orig 存在 → 对比除 `passes|commit` 外字段，不等 → fail `FEATURE_LIST_TAMPERED`（被篡改的 `test_cmd` 不许先 eval）；缺失 → 事件记 `tamper:"skipped_no_orig"` + stderr warn；JSON 已存在而 orig 缺 → fail
- gate 顺序（每个记 `{name, exit, ms, tail≤20行}`，全带 `LT_DIFF_BASE=$base`）：
  1. **gate 目录解析**：`$SOCAI_HOME/gates/` 优先；用仓内副本前 `grep -q LT_DIFF_BASE` 该脚本，否则 warn + 记 `gate_skipped:<name>` 并跳过（lesson `socai-whitelist-committed-diff`：旧 vendored gate 对已 commit diff 假绿）
  2. 从 entry **合成临时 spec** `.socai/S/.verify/<id>.spec.md`（`## 涉及文件白名单` ← entry.whitelist；`## Spec 同步` ← entry.spec_sync；`risk:`/`tags:`/`acceptance.artifact:` 行 ← entry）→ 喂：
     - `check-test-gate.sh "$test_cmd"`；entry.`contract` 存在 → 另跑 `check-source-contract.sh <合成spec> <cwd>`
     - `check-hack-count.sh`（目标仓扫描目录为空时记 `n/a`，不算 fail）
     - `check-spec-sync.sh <合成spec>`（`specs/` 存在时跑；entry.spec_sync.exempt → 记 exempt）
     - `check-file-whitelist.sh <合成spec>`
     - `CONTRACT_DIR` 存在 → `check-contract-change.sh <合成spec>`（B2 删 `contract` 关键词的前提）
  3. diff cap：`git diff --numstat $base..HEAD` >400 行或 >8 文件 → warning `DIFF_TOO_LARGE`（只观测）
  4. 跑完复查 `git status --porcelain` 空 → 否则 fail `TREE_NOT_RESTORED`（test-gate 的 cp 恢复无校验）
  5. `is-high-risk.sh $base HEAD --explain` → 解析 `rule=`；**exit 2 = gate 错误（fail）**，exit 1 = 低风险；`>300 行` 补充信号 → `risk={high, rule?, lines, files}`
- 决策：任一 gate fail（含 tree_clean/wip_head/tamper/TREE_NOT_RESTORED）→ `next:"fixer", reason:"gate:<name>"`，**socai-batch 自己 append fixer 事件** `{reason:"gate:<name>", attempts}`（attempts 真源 = jsonl）；否则 `risk.high` → `next:"review", delta_base:$base`；否则 `next:"next"`
- 事件（I3 schema:2）：`gate` 事件 `{schema:2, origin:"batch", feature, head:<sha>, gates:[…], risk, tamper, next, reason?, attempts}`——`feature` 放 `--json` payload
- 输出：摘要 ≤15 行 stderr；**stdout 单行 JSON**；exit 0 = 跑完（决策在 JSON），2 = 用法错

## Invariants（本批继承）
I2（只调用不改 gate；合成 spec 是喂参不是替代）、I3、I8、I10

## Test（先行）`test-fixtures/socai-batch.test.mjs`：
- plan-next：选第一条可做 / 依赖未满足跳过 / none / markdown 退路 / 非法 exit 2 / **不写任何文件**（目录快照对比）
- verify：全绿低风险 → `next:next`；test_gate fail → fixer 事件 `reason:gate:test_gate` attempts 1；改 `auth/x.ts` → `next:review` + `rule=path:`；wip_head / 脏树 → **gate 事件 + next:fixer**（非 exit 2 死路）；`TREE_NOT_RESTORED`；tamper steps 改动 → fail 且 **不 eval test_cmd**；orig 缺失 → `skipped_no_orig` warn；fake `$SOCAI_HOME` 优先 + 仓内副本无 LT_DIFF_BASE → `gate_skipped`；is-high-risk fake exit 2 → gate 错误；事件含 head sha、feature 在 `--json`
- 协议锚点：SKILL.md 步骤 2.2 含 `socai-batch verify`

## 验收点
- `node socai-batch.mjs plan-next --slug x --cwd <fixture>` → 单行 JSON
- `node socai-batch.mjs verify --slug self --base HEAD~1 --test-cmd "node --test test-fixtures/is-high-risk.test.mjs" --cwd .` → exit 0 + jsonl 新事件（本仓 specs/ 存在 → spec_sync 跑）
- 全测绿；`./install.sh --verify` 列出 socai-batch

## Spec 同步
- `specs/socai/orchestration.spec.md` 新节「socai-batch 协议」：tree_clean/wip_head 内置 gate、合成 spec、fixer 事件、head sha、feature 字段（**同时改 :94「含 batch」→ `feature` 字段**，review #20）
- SKILL.md：2.1 加一句 plan-next；2.2 gate 段 ~25 行 → ~8 行「跑 verify 读 next」；保留「wip 收口」规则文字（机械判定移交 tree_clean）

## 涉及文件白名单
- `socai-batch.mjs`（新）
- `install.sh`（install_runtime 加 place_file socai-batch）
- `.claude/skills/socai/SKILL.md`（2.1 / 2.2）
- `specs/socai/orchestration.spec.md`
- `test-fixtures/socai-batch.test.mjs`（新）+ 夹具
- `socai.test.mjs`（import 一行）
- `docs/socai-guide.md`（各文件角色表 +1 行）

## 回滚影响
- ✅ 删 `socai-batch.mjs` + 还原 SKILL；schema:2 事件向后兼容（run-log.sh 不校验字段）

## 不做什么
- 不改 run-log.sh（B4b）；不做 review-done / finish；不 spawn；gate 不并行；DIFF_TOO_LARGE 只 warning
- plan-next 不写 prompt 文件（B7）；不动 `.codex/` `.agents/`

## 否决方案
- 否决 gate 并行（test-gate 会 revert 文件，有竞争）
- 否决 LLM 读 gate 输出判 next（现状漂移）
- 否决 gate 逻辑搬进 socai-batch（I2）
- 否决 WIP/脏树 exit 2 静默不记事件（review blocker：auto 死路）
