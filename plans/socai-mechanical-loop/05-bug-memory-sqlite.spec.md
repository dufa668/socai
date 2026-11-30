# Batch 5 — bug-memory 独立化：SQLite FTS5 本地库

risk: low
tags: memory,sqlite

## Spec（行为契约）

本机事实：`bug-memory.sh doctor` → `LIFE_AVAILABLE=false`；3/3 run recall degraded；run 1 `distill=ingest_failed:no_life_kb`。本批让记忆在**没有 life-kb** 时也闭环。life-kb 路径**不删**（用户别处可能在用），只是多一个本地后端。

**1. `_runtime/socai-memory.py`（新，python3 ≥3.9，仅 stdlib `sqlite3`；调用加 `-I`）**
- DB：`$SOCAI_HOME/memory.db`（`SOCAI_MEMORY_DB` 覆盖，测试隔离用）
- 表 `lessons(id PK, slug UNIQUE, paradigm_class, trigger_keywords JSON, symptom, root_cause, fix, assertion, source, content_hash UNIQUE, created_at)`
- FTS5 虚表 `lessons_fts(learn_text, keywords, paradigm)`，与 lessons 同步（触发器或同事务双写）
- `ingest <file.md> [--source X]`：解析 frontmatter（`paradigm_class`；`trigger_keywords` 支持 `[a, b]` 与 yaml 列表两种写法）+ 四段（行首 `症状：|症状:` / `根因` / `修复` / `防回归断言`）；缺段 → exit 1 并列缺项（与 `distill.prompt.md` 质量闸一致）；`content_hash`（四段 normalize 后 sha256）已存在 → stdout `inserted=false` exit 0；否则 insert → `inserted=true`
- `recall <slug> <query...>`：关键词 = query 分词（英文 `\w+`，中文 bigram）∪ 各 lesson 的 `trigger_keywords` 命中；FTS5 `MATCH`（OR）按 `bm25()` 取 top 8；范式保底：query 命中某 `paradigm_class` → 该类 top 3 并入；输出 markdown 到 **stdout**（状态行 stderr，保持现有零渗漏契约），结构沿用现有 `bug-memory.md`（含「范式保底检索」段）；0 命中 → stdout 写「⚠️ bug-memory 降级: 本任务无历史教训兜底 (no-hit)」，exit 0
- `doctor`：`STORE=sqlite PATH=... FTS5=yes ROWS=<n>`；DB 不可写 / FTS5 不可用 → exit 非 0
- `ingest-dir <dir>`：批量（一次性灌 `logs/lessons/`）

**2. `bug-memory.sh` 改解析顺序**
- life-kb 可解析且可用 → 现状不变（优先外部库）
- 否则 → `STORE=sqlite`，`recall|ingest|doctor` 转发 `socai-memory.py`
- 两者都不可 → 现有降级路径
- `doctor` 在 sqlite 模式 **exit 0**（I9）；现有「MA_LIFE_DIR 显式但无效 → 不 fall-through」规则不变（那只影响 life-kb 分支）

## Invariants（本批继承）
I9；`bug-memory.spec.md` 既有 GWT（stdout/stderr 分离、降级显式、frontmatter 范式检索）在 sqlite 模式同样成立

## Test（先行，扩 `test-fixtures/bug-memory.test.mjs`，全部 `SOCAI_MEMORY_DB=<tmp>`）
- ingest 合法 → `inserted=true`；重复 → `false` exit 0；缺「防回归断言」段 → exit 1 列缺项
- recall 命中：ingest `trigger_keywords:[rate_limit, 429]` → `recall x "429 限流"` → stdout 含该 lesson；无命中 → 含降级标 + exit 0
- 中文：ingest 中文症状 → recall 中文词命中（FTS5 建表用 `tokenize='trigram'`——sqlite≥3.34，本机 3.54 ✅；unicode61 会把索引侧 CJK 整段成单 token，bigram 查不到，review 实测指出）
- 范式保底：两条同 `paradigm_class` → recall 命中关键词时两条都在
- doctor：无 life-kb 有 sqlite → exit 0 `STORE=sqlite`；**MA_LIFE_DIR 显式无效 → 同时打 `REASON` 与 `STORE=sqlite`**（降级原因不丢，`bug-memory.spec.md:18-23` 语义）
- `bug-memory.sh` 层：无 life-kb 时 `recall` 产物 `.socai/<slug>/bug-memory.md` 无「脚本不存在」类降级（`socai-recall-path-fallback` 那条 lesson 的断言）；**sqlite 命中时文件尾加一行 `_life-kb: <reason>（已用 sqlite）_`**（误配不掩盖）；**现有 `bug-memory.test.mjs` 为改+扩**（:87-103 现断言「降级」在 sqlite 模式会红，改为断言 REASON 行 + sqlite 行并存；helper 统一 `SOCAI_MEMORY_DB=<tmp>`）

先行红点：`socai-memory.py` 不存在 → 全红。

## 验收点
- `bash .claude/skills/socai/_runtime/bug-memory.sh doctor`（本机，无 life-kb）→ exit 0，`STORE=sqlite`
- `bash .claude/skills/socai/_runtime/bug-memory.sh ingest-dir logs/lessons` → 现状 12 文件 8 个合法 → `inserted=true` ×8 + `skipped` ×4（逐文件列名；单文件失败不中断批量）
- `bash .claude/skills/socai/_runtime/bug-memory.sh recall probe "review CONCERNS fixer" 2>/dev/null` → 含 `socai-plan-review-default` 或 `socai-review-event-enrichment`
- `node --test test-fixtures/bug-memory.test.mjs` 绿

## Spec 同步
- `specs/socai/bug-memory.spec.md` 新节「本地 SQLite 存储后端」：GWT 覆盖解析顺序（life-kb > sqlite > 降级）、doctor 语义、ingest 去重、recall 输出格式不变；「已知边界」节「life 不存在 → exit 非 0」改为「→ sqlite 模式 exit 0」
- `specs/socai/orchestration.spec.md` distill 节：`ingest` 目标可为 sqlite（一行）
- `distill.prompt.md`：落点描述加「ingest 进本地 sqlite（life-kb 存在则进 life-kb）」

## 涉及文件白名单
- `.claude/skills/socai/_runtime/socai-memory.py`（新）
- `.claude/skills/socai/_runtime/bug-memory.sh`
- `test-fixtures/bug-memory.test.mjs`
- `test-fixtures/memory-fixtures/*.md`（新）
- `specs/socai/bug-memory.spec.md`
- `specs/socai/orchestration.spec.md`（distill 节一行）
- `.claude/skills/socai/_runtime/distill.prompt.md`（落点一行）

## 回滚影响
- ✅ 删 py + 还原 sh；`memory.db` 留着无害

## 不做什么
- 不做向量 / embedding（FTS5 够用；life-kb 的向量侧不是 socai 的债）
- 不做跨机同步；不改 life-kb 分支任何行为；不删 `life-fts-fallback.py`

## 否决方案
- 否决「装 life-kb」：外部仓，本机没有，依赖 tsx / better-sqlite3 / Ollama——重
- 否决「jsonl + grep」：无排序、无去重、范式检索做不了
- 否决「node better-sqlite3」：需 npm 原生编译；python stdlib 零依赖，且 `bug-memory.sh` 已依赖 python3（`run_life_fallback`）
- 否决「直接复用 life-fts-fallback.py 查 life.db」：那个库不存在；它查的是 life-kb 的表结构
