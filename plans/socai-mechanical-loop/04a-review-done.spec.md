# Batch 4a — socai-batch：`review-done`（blocker-only 落地）

risk: high
tags: orchestration,review

> 从原 B4 拆出（review 实测 ≈800 行超阈）。I5/I12 在本批落地；finish 拆到 04b。
> 修订（跨模型 review）：verdict 文件生产者（reviewer Bash 落盘）、concern `disposition`（解决 sweep 循环）、首审重试改全量、SKILL 2.4 与 I5 GWT 从 B1 挪入（消中间态矛盾）。

## Spec（行为契约）

**`socai-batch review-done --slug S --feature <id> [--verdict-file <path>] [--verdict-json '<json>'] [--reviewer <id>] [--cwd P]`**
- verdict 来源：`--verdict-file`（默认 `.socai/S/.review/<feature>.json`，reviewer 按 B1 协议用 Bash 写入）> `--verdict-json`（attended 兜底）> 解析失败
- 解析走 B1 `parseReviewVerdict`；`ok:false` / 空 → review_unavailable 分支
- **concern `disposition`**（reviewer 判，parser 校验枚举 `fix-now|accept|defer`，缺省 → `defer` + warning）
- 决策表（I5）：
  - `blocker>0` → `next:"fixer"`，append fixer 事件 `{reason:"blocker:<ids>", attempts}`（attempts 真源 = jsonl，含 gate 触发的 fixer）；attempts>3 → `next:"STOP", reason:"fixer_exhausted"`
  - `blocker==0`：`fix-now` → carry `- [ ]`；`defer` → carry `- [~]`；`accept` → 只进事件不进 carry → `next:"next"`
  - `APPROVE && blocker==0` → `next:"next"`
- carry 行格式：`- [ ]|[~] [<feature>] <id> <severity> <file:line> <title>`；`[x]` 由 sweep feature 收工划
- **review_unavailable**（I12）：第 1 次 → `next:"review_retry"`，**全量** `base..HEAD`（首审没有 delta 基准）；第 2 次 → review 事件 `verdict:"unavailable"` + carry 追加 `⚠️ review_unavailable <feature>` + `next:"next"`，不 STOP、不计 infra_fails
- 事件（I3）：review `{schema:2, verdict, blockers/concerns/nits, topics≤5, delta, reviewer}`；progress.md 镜像一行
- stdout 单行 JSON `{next, attempts, carry_count, reason?}`

**SKILL.md 步骤 2.3+2.4 替换（~45 行 → ~18 行）**：两动词 + 决策表 + auto 推荐路线；I5 GWT 落 `orchestration.spec.md`（改 :31「review CONCERNS 自动修一轮再审」）+ ma-v3（blocker-only）——本批解掉 B1 留下的中间态矛盾

## Invariants（本批继承）
I5（含内置 gate）、I12、I3

## Test（先行）
- blocker → fixer 事件 `reason:blocker:` attempts 1；第 4 次 → `STOP fixer_exhausted`
- concern `accept` → 无 carry 行、无 fixer 事件；`defer` → `- [~]`；`fix-now` → `- [ ]`；缺 disposition → defer + warning
- 垃圾 verdict 第 1 次 → `review_retry` 全量（无 delta 基准）；第 2 次 → next + `⚠️` 行 + unavailable 事件 + 无 infra 事件
- 协议锚点（`test-fixtures/protocol-baseline.test.mjs` 改+扩）：SKILL 不再含「review CONCERNS 自动修一轮再审」；含 `disposition` 三值；orchestration.spec :31 已改

## 验收点
- `node socai-batch.mjs review-done --slug x --feature f1 --verdict-json '{"verdict":"CONCERNS","blocker":[],"concern":[{"id":"c1","severity":"crash","disposition":"fix-now","file":"a.ts","line":1,"title":"x"}],"nit":[]}'` → carry `[ ]` + `next:next` + 无 fixer 事件
- 全测绿

## Spec 同步
- `specs/socai/orchestration.spec.md`：auto 停点 GWT 改写（I5 + disposition + I12）；**:96 `concerns_topics` → `topics`**（review #20）
- `specs/ma-v3-architecture.spec.md`：「review CONCERNS 自动修」→「blocker 才修」
- `docs/socai-guide.md`：attempts 表

## 涉及文件白名单
- `socai-batch.mjs`
- `.claude/skills/socai/SKILL.md`（2.3 / 2.4）
- `specs/socai/orchestration.spec.md`
- `specs/ma-v3-architecture.spec.md`
- `test-fixtures/socai-batch.test.mjs`（扩）
- `test-fixtures/protocol-baseline.test.mjs`（改+扩）
- `docs/socai-guide.md`

## 回滚影响
- ✅ SKILL 回「LLM 读 JSON 判」——B1 的 reviewer 仍出 JSON，不崩；I5 失效（注明）

## 不做什么
- 不做 finish（B4b）；不自动 accept；不改 gate/executor 侧 `infra_fails≥2` 规则

## 否决方案
- concern 也修一轮（现状，50% 时长来源）
- review 失败 STOP（run 1 实证 48 min + 人工）
- carry 无 disposition 出口（review blocker：sweep 自身再产 concern → 循环，blocked 成默认结局）
