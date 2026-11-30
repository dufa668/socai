# Batch 7 — executor 开工仪式 + e2e trailer + 翻 passes 纪律 + SKILL 瘦身

risk: low
tags: executor,e2e,anthropic-harness

## Spec（行为契约）

**1. `socai-executor.md` 重写**（~50 行 → ~60 行，结构变）
- 输入：feature entry（id / title / steps / test_cmd / e2e_cmd / risk）+ 分支 + 仓目录 + `repo-notes.md` 路径 + `init.sh` 路径 + 可选 `spec_path`
- **开工仪式**（替代 `<restate>`）：`pwd` → `git log --oneline -10` → 读 `repo-notes.md` → `bash init.sh`（非 0 → **停，回报 BLOCKER env，不动手**）→ 复述 ≤5 行（feature id + test_cmd + e2e_cmd + 白名单）→ 动手
- 纪律不变：test-first、surgical、一 feature 一 commit、`wip(batch):` 规则、不 switch/merge/push
- **翻 passes 纪律**：commit 前真跑 `test_cmd`（全绿）与 `e2e_cmd`（若有）；commit body 末尾 trailer `Test-Cmd: <cmd>` + `E2E: pass <cmd>` / `E2E: n/a`；然后把 `feature_list.json` 该 entry `passes:true, commit:<sha>`——**只改这两个字段**（I8），禁止改 steps / test_cmd / e2e_cmd / risk / paths
- **收工**：`repo-notes.md` 追加 ≤10 行（下一个 executor 需要的：文件地图新发现 / 坑 / 能跑的测试命令）；>150 行时压缩最旧条目
- 返回 ≤6 行摘要（不变）+ 一行 `E2E: ...`

**2. `socai-batch verify` 扩**
- feature 有 `e2e_cmd` → 扫 `git log $base..HEAD --format=%B`（排除 `plans/` `.socai/` 治理 commit）必含 `E2E: pass`（否则 gate fail `E2E_MISSING`）；`Test-Cmd:` 同——**查 range 不查 `-1`**（编排者治理 commit 在后即假红，review #16②）
- `--feature` 给了 entry 而 `passes` 仍 false → gate fail `PASSES_NOT_FLIPPED`
- tamper（I8）已在 B3；本批补「passes/commit 以外改动」的测试用例

**3. `socai-batch plan-next` 扩**
- 输出加 `spawn_prompt_path`：写 `.socai/S/feature-<id>.prompt.md`（entry 全文 + repo-notes 路径 + init.sh 路径 + 验收命令 + `<gate-summary>` 占位），编排者 spawn 时直接引用；**prompt 文件首行 `risk: high|low` + `tags: …`**（外部模式 `socai-backends.mjs` 的 `extractRiskField` 只认 `^risk:` 行——JSON entry 里的 risk 选不到 `executor_high_risk`，review #16①）
- 范式强检：`bug-memory.md` 命中 paradigm → `paradigm_review:true` 进 prompt；**`isChoiceApp` 挪到 verify**（entry.`artifact` 指向产物 html——plan-next 时产物还不存在，review #16③）

**4. SKILL.md 瘦身至 ≤100 行**
- 删（进 `socai-batch --help` + `docs/socai-guide.md`）：gate 清单细节、attempts 表、batch_base 规则、run-log 事件字段、distill 质量闸、0.1 的 node 一行命令
- 留：铁律（5 行）/ 宿主 spawn 表（~15）/ 开工 6 步含 initializer（~20）/ 循环四动词 plan-next → spawn → verify → review-done（~20）/ auto 默认路线表（~10）/ 收尾 finish（~10）/ 不做（~5）
- 瘦身前先列**存活锚点表**（锚点 → 新落点段落映射），逐条搬家、不静默删（`protocol-baseline.test.mjs` 锚定 40+ 字串，review #12）；「留」清单显式含 recall 事件描述（B8 要读，review #17③）
- 机械锚点：`wc -l SKILL.md` ≤ 100（test 读文件）

## Invariants（本批继承）
I1（编排者零触碰不变）、I7、I8；新增 **I12 补**：executor 对 feature_list 的 diff 只允许 `passes`/`commit` 两键（verify 用 orig 对比）

## Test（先行）
- `executor.md` 锚点：含 `init.sh` / `repo-notes.md` / `E2E: pass` / `Test-Cmd:` / 「只改 passes 与 commit」
- SKILL.md 行数 ≤ 100
- verify 扩：有 `e2e_cmd` 无 trailer → `E2E_MISSING` fail；有 trailer → pass；无 `Test-Cmd:` → `TRAILER_MISSING`；passes 未翻 → `PASSES_NOT_FLIPPED`；orig 对比 passes 以外改动 → `FEATURE_LIST_TAMPERED`
- plan-next：写出 `feature-<id>.prompt.md` 且含 steps + test_cmd + `<gate-summary>`
- `protocol-baseline.test.mjs`：删掉的句式不能再当锚点（更新）

## 验收点
- `wc -l .claude/skills/socai/SKILL.md` ≤ 100
- `node socai-batch.mjs plan-next --slug x --cwd <fixture>` 产出 prompt 文件
- 全测绿；`./install.sh --verify` ok
- **端到端 dry run**（人工观察一次）：在本仓用 B6 产出的 feature_list → `plan-next` → spawn executor（真 LLM）→ `verify` → `review-done` → `finish`；jsonl 全程字段一致（I3）

## Spec 同步
- `specs/socai/orchestration.spec.md`：「每批 N 核心循环」节改写为四动词；新 GWT：开工仪式 init.sh 非 0 → 停；翻 passes 必带 trailer；repo-notes 追加纪律；I12 补
- `specs/ma-v3-architecture.spec.md` 执行层 GWT：executor 返回前「commit + 翻 passes」（替代「更新 progress」）
- `docs/socai-guide.md`：铁律段、「跑一次发生了什么」图

## 涉及文件白名单
- `.claude/agents/socai-executor.md`
- `socai-batch.mjs`（verify 扩 + plan-next spawn_prompt + 范式内置）
- `.claude/skills/socai/SKILL.md`（整体瘦身）
- `specs/socai/orchestration.spec.md`
- `specs/ma-v3-architecture.spec.md`
- `test-fixtures/protocol-baseline.test.mjs`
- `test-fixtures/socai-batch.test.mjs`（扩）
- `docs/socai-guide.md`

## 回滚影响
- ✅（executor.md + SKILL.md `git checkout` 即回；verify 扩是新增 fail 条件，回滚即不检查）

## 不做什么
- 不改 lt-plan / lt-execute / lt-review skill（独立 skill，NN-spec 流程不受影响）
- 不并行；不换模型；不做 worktree
- 不删 `.socai/S/NN-*.spec.md` 可选路径（高风险 feature 仍可写）

## 否决方案
- 否决「保留 `<restate>` 不要 init.sh 冒烟」：Anthropic 原文——每次开工先确认基础功能没坏，否则在新 feature 上叠 bug；run 1 的 `test_db_guard` 担忧就是这类
- 否决「executor 不写 repo-notes，由编排者写」：编排者零触碰 + 不知道 executor 发现了什么
- 否决「e2e 结果写进 progress 而非 commit trailer」：trailer 跟 commit 走，verify 用 `git log` 就能查，不依赖文件同步
- 否决「SKILL 一步删到 50 行」：宿主 spawn 表 + auto 路线表是判断规则，必须留；100 行是本轮可验目标
