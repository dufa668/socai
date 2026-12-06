# socai bug-memory — life-kb 路径解析 / doctor / FTS fallback / ingest（行为契约）

> 行为契约的人读镜像；机械口径以 test-fixtures/*.test.mjs 为准，冲突改文档不改代码。
> 记忆层 SSOT：`.claude/skills/socai/_runtime/bug-memory.sh` + `life-fts-fallback.py` 的行为锚点。
> 机械校验：`node --test test-fixtures/bug-memory.test.mjs`（临时 mock life 仓，hermetic，不依赖本机真实 life）。
> 上游契约（召回产物 / 降级标 / frontmatter 范式）见 `specs/ma-v3-architecture.spec.md` 的 bug-memory 节。

## 路径解析（LIFE_DIR）

```GWT
Given 编排者跑 bug-memory.sh（recall / ingest / doctor）
When 解析 life-kb 仓库目录
Then 顺序为：MA_LIFE_DIR → ~/.config/socai/config.json 的 paths.life/life_dir →
  仓旁 ../life → cwd/../life
And 不得把 $HOME/www/life 或 /Volumes/... 当默认候选（个人路径只允许经 env / config 显式指定）
And 首个含 src/cli/search.ts 的目录胜出
```

```GWT
Given MA_LIFE_DIR 被显式设置但指向的目录无 src/cli/search.ts
When 解析 LIFE_DIR
Then 不得静默 fall-through 到 config / 候选目录（否则「无 life」场景被本机另一份真库掩盖，降级原因失真）
And 降级原因必须含该显式路径（如「MA_LIFE_DIR=<path> 无 src/cli/search.ts」）
```

## doctor（开工自检）

```GWT
Given life 仓可解析且 data/life.db 存在（即使缺 node_modules/tsx）
When 跑 bug-memory.sh doctor
Then exit 0，输出 LIFE_DIR / LIFE_AVAILABLE=true / LIFE_VIA / 各依赖有无 / probe=ok
And 不得因默认路径假设写成「life-kb 不可用 / 未找到」
```

```GWT
Given life 仓真不存在（所有候选均无 search.ts）且本地 sqlite 后端可用
When 跑 doctor
Then exit 0，REASON 仍含具体指引（设 MA_LIFE_DIR 或 config paths.life，降级原因不丢），
  并打 STORE=sqlite / PATH / FTS5 / ROWS
And 本地 sqlite 后端也不可用（无 python3 / FTS5 trigram）→ 才 exit 非 0
```

## FTS fallback（向量侧失败 ≠ 没有记忆）

```GWT
Given life 仓可解析但 node CLI 不可用（缺 tsx/better-sqlite3）或 CLI 跑挂（如 embedding fetch failed）
When recall / ingest 执行
Then 降到 life-fts-fallback.py 直接查 data/life.db 的 knowledge_fts（FTS5 MATCH，失败再退 LIKE）
And 有命中时 bug-memory.md 不得含 ⚠️ 降级标
And 真无命中 / 无 db 时才降级，且原因具体（路径 / 缺 db / CLI 错误摘要），禁止只写「不可用」
```

## ingest（写入与去重）

```GWT
Given life-kb 可用（node-cli 或 fts-fallback）
When bug-memory.sh ingest <bug-md-path>
Then 写入 knowledge（category=procedure, source=ai-inferred）并同步 knowledge_fts
And node CLI 失败后 fallback 必须用文件路径（禁止再用已读空的 stdin）
And 同一内容第二次 ingest 按 (owner, content_hash) 去重，stdout JSON 报 inserted=false
And ingest 后 recall 同关键词能搜回该条目
And ingest 可由 socai-batch `finish --distill=done` 流触发（mechanical-loop B4b cross-ref：finish 逐 lesson 文件调用本命令并计数；脚本缺失/单条失败由 finish 降级记 ingest_failed 不阻塞收口，本命令自身行为不变）
```

## recall 输出通道（零渗漏 + 防污染）

```GWT
Given recall 跑完（无论命中或降级）
When 脚本写 .socai/<slug>/bug-memory.md
Then 「bug-memory: wrote …」状态行只打 stderr，stdout 不混状态行
And 禁止 `recall … > bug-memory.md` 用法（stdout 重定向会把状态行/错误摘要写进记忆文件）
```

## 本地 SQLite 存储后端（无 life-kb 时的记忆闭环）

```GWT
Given life-kb 不可解析或不可用（MA_LIFE_DIR 显式无效 / 未找到 / 缺 CLI 且无 db）
When bug-memory.sh 跑 recall / ingest / doctor / ingest-dir
Then 路由顺序：life-kb 可用 > STORE=sqlite（转发 `_runtime/socai-memory.py`，python3 -I 调用）> 现有显式降级
And life-kb 分支的现有行为不变（sqlite 只在 life-kb 不可用时接管）
And MA_LIFE_DIR 显式无效时降级原因不丢：doctor 同时打 REASON 与 STORE=sqlite；
  recall 产物文件尾加一行 `_life-kb: <reason>（已用 sqlite）_`（reason 为空则省略括号）
```

```GWT
Given socai-memory.py（python3 ≥3.9 仅 stdlib sqlite3；DB=$SOCAI_MEMORY_DB 否则 ~/.local/share/socai/memory.db）
When ingest <file.md> [--source X]
Then 解析 frontmatter（paradigm_class；trigger_keywords 支持 `[a, b]` 行内与 yaml 列表两种）
  + 四段（行首 症状：|症状: / 根因 / 修复 / 防回归断言，全半角冒号均可）
And 缺段 → exit 1 并在 stderr 列缺项（与 distill.prompt.md 质量闸一致）
And 四段 normalize 后 sha256 已存在 → stdout `inserted=false` exit 0；否则 insert → `inserted=true`
And 同 slug 内容变更 → 旧条目让位（最新版本胜出）
```

```GWT
Given recall <slug> <query...>
Then 关键词 = query 分词（\w+；CJK ≥3 字段由 FTS5 trigram 处理）∪ lesson trigger_keywords 命中，
  FTS5 MATCH（OR）按 bm25 取 top 8
And query 命中某 paradigm_class（类名出现在 query，或命中条目所属类）→ 该类 top 3 并入
  「范式保底检索」段（不足补该类最近条目）
And 输出 markdown 到 stdout，结构沿用 bug-memory.md（头部说明 + 命中列表 + 范式保底检索段），
  状态行只打 stderr —— stdout/stderr 零渗漏契约在 sqlite 模式同样成立
And 0 命中 → stdout 写「⚠️ bug-memory 降级: 本任务无历史教训兜底 (no-hit)」，exit 0
```

```GWT
Given doctor（sqlite 模式）
Then 输出 STORE=sqlite / PATH / FTS5 / ROWS，exit 0；FTS5 不可用或 DB 不可写 → exit 非 0
And ingest-dir <dir> 批量灌库：stdout 逐文件列 `<name>: inserted=true|inserted=false|skipped:<reason>`，
  单文件失败不中断批量，汇总行打 stderr
```

## 已知边界（不解决，文档化）

- life-kb 不存在 → 本地 sqlite 模式闭环（doctor / recall / ingest / ingest-dir 均 exit 0 或显式降级），不再整体 exit 非 0。
- life 仓 `search.ts` 遇 embedding fetch 仍可能非 0：属 life 仓债（见总纲架构债预算），本侧用 FTS fallback 兜。
- FTS5 unicode61（life.db）对连续 CJK 整段成单 token：中文检索靠 trigger_keywords 英文词或整段匹配，不上 CJK 分词器（非目标）。
  sqlite 后端用 `tokenize='trigram'`（需 sqlite ≥3.34）：≥3 字 CJK 段可全文命中；<3 字靠 trigger_keywords 兜。
