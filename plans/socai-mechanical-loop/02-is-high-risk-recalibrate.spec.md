# Batch 2 — is-high-risk 重校：路径规则 + 去泛词 + `--explain`

risk: low
tags: gate,risk

## Spec（行为契约）

目标：is-high-risk 从「8/8 批命中 = 无筛选力」变成「只对项目无关的真·高风险命中」，且每次命中可追溯到规则（供 report 算命中率）。**保守**：只删泛词、加路径规则，不放宽退出码语义。

**1. `high-risk-keywords.txt`（基线只留项目无关项）**
- 删：`stream`、`token`、`contract`。**保留** `cookie|session`（diff 内容命中时几乎总是真风险——review 探针实证：改 cookie flags 无路径规则可兜）
- 留：`auth|password|secret|schema|migration`、`sse|eventsource`（有 bug-signature 专章）、`sql|injection|crypto|jwt|oauth|rbac|permission|csrf|cors`、`tauri::|PGlite|set_menu`
- `contract` 删除的前提：B3 把 `check-contract-change.sh` 纳入 verify gate 清单（`CONTRACT_DIR` 存在时）——否则不删
- 机制不变：目标仓可放自己的 `.claude/skills/socai/_runtime/high-risk-keywords.txt` 覆盖（`_local`），本批不动

**2. `high-risk-paths.txt`（新，每行一个 glob）**
```
**/auth/**
**/migrations/**
**/*.sql
**/security/**
**/.github/workflows/**
**/publish*
**/release*
**/*.pem
**/.env*
**/*auth*
**/*login*
**/*session*
**/*token*
**/*credential*
**/contracts/**
```
glob → ERE 转换规则（写进脚本注释 + spec）：`**/x/**` → `(^|/)x/`；`**/*.ext` → `\.ext$`；`**/name*` → `(^|/)name[^/]*$`；无 `**` 的按字面。

**3. `is-high-risk.sh` 改**
- 顺序：① `git diff --name-only base..head` 对 paths 匹配 → 命中 exit 0，stdout `rule=path:<glob> file=<f>`；② 现有 diff 内容关键词 grep → 命中 exit 0，stdout `rule=kw:<word>`（保留现有 match 行）；③ 都不中 exit 1；④ 参数错/非 git → **改为 exit 2**（现状 `${1:?}` 与 empty-diff 均 exit 1——B3 会把 exit 1 当低风险，review 实测指出；本批显式改码 + 测）
- `--explain`：可选 flag，无行为差异（rule 行默认就打，便于 jsonl 记）；加了只是语义显式
- 退出码语义不变：0 高风险 / 1 否 / 2 错
- 空参数 / 同 ref 空diff → 现有行为（exit 1 + stderr）

**4. 「>300 行大 diff」补充信号**：不在本脚本，留在 socai-batch verify（B3）。

## Invariants（本批继承）
I2（CLI/退出码不变）、I10、I11（paths 命中 → 高风险）

## Test（先行）
扩展 `test-fixtures/is-high-risk.test.mjs`：
- (a) 新夹具 `test-fixtures/path-risk-diff/`（只改 `src/auth/login.ts`，内容不含任何关键词）→ exit 0 + stdout 含 `rule=path:**/auth/**`
- (b) 现有 `low-risk-diff`（README only）→ 仍 exit 1，stdout 空
- (c) 现有 `high-risk-diff`（EventSource）→ 仍 exit 0，stdout 含 `rule=kw:`
- (d) 新夹具 `test-fixtures/token-only-diff/`（改 `src/lib/util.ts`，内容含单词 `token`，不在 path 规则）→ **exit 1**（泛词已删；`session|cookie` 保留，不以其做删词夹具）
- (d2) 新夹具 `test-fixtures/filename-risk-diff/`（改 `src/contracts/api.ts`，内容无关键词）→ exit 0 `rule=path:**/contracts/**`（文件名 glob 兜住删掉的 `contract`）
- (e) `.env.example` 新增 → exit 0 `rule=path:**/.env*`
- (f) 参数错 → exit 2

先行红点：(a) 改前 exit 1；(d) 改前 exit 0；(e) 改前 exit 1。

## 验收点
- `bash .claude/skills/socai/_runtime/is-high-risk.sh base head --explain` 对 `high-risk-diff` 夹具 → `rule=kw:eventsource`（或 sse），exit 0
- 对 `low-risk-diff` 夹具 → exit 1，stdout 空
- `node --test test-fixtures/is-high-risk.test.mjs` 绿
- `wc -l high-risk-paths.txt` = 15 行规则

## Spec 同步
- `specs/socai/gates.spec.md`「is-high-risk 词边界」节 → 扩为「is-high-risk 词边界 + 路径规则 + `--explain`」：GWT 覆盖 (a)(d)(e) + rule 行格式
- `specs/ma-v3-architecture.spec.md` is-high-risk GWT：补 `rule=` 字段；补「关键词基线只含项目无关项，泛词由目标仓追加」；更新例词（:161 删 contract/stream 例）
- `test-fixtures/is-high-risk.test.mjs` 现有断言涉及被删词的用例同步改

## 涉及文件白名单
- `.claude/skills/socai/_runtime/high-risk-keywords.txt`
- `.claude/skills/socai/_runtime/high-risk-paths.txt`（新）
- `.claude/skills/socai/_runtime/is-high-risk.sh`
- `test-fixtures/is-high-risk.test.mjs`
- `test-fixtures/path-risk-diff/**`、`test-fixtures/session-only-diff/**`（新）
- `specs/socai/gates.spec.md`
- `specs/ma-v3-architecture.spec.md`

## 回滚影响
- ✅ 独立回滚（还原三文件即回旧行为）

## 不做什么
- 不加 diff 行数判断（B3）；不动目标仓 `_local` 覆盖机制；不改 `check-contract-change.sh`
- 不做「低风险跳过 review」的决策（那是 B3 verify 的事；本批只让信号可信）

## 否决方案
- 否决「LLM 判高风险」：ADR 0001 已定，弱模型 oracle 不可靠
- 否决「只删泛词不加路径规则」：会漏 `auth/**` 里不含关键词的改动（例如改一个 if 分支），质量优先不允许
- 否决「关键词全删只留路径」：PG 迁移类 run 1 的 `schema|migration` 命中是真高风险，关键词仍有价值
- 否决「删 cookie/session 不补文件名 glob」的中间态：review 探针实证改 cookie flags 会静默跳审（P3）
