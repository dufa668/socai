# Batch 1 — 契约：review verdict JSON + feature_list schema + reviewer 新协议

risk: low
tags: contract,review

## Spec（行为契约）

本批只定义两个契约 + 一个产出方（reviewer），不实现任何消费决策（B3/B4 消费）。纯 expand，无破坏性。

**1. `_runtime/review-verdict.mjs`（新，零依赖，export + CLI）**
- `parseReviewVerdict(text) → {ok:true, verdict:'APPROVE'|'CONCERNS', blocker:[], concern:[], nit:[], warnings:[]}` 或 `{ok:false, reason}`
- finding 结构：`{id, severity, file, line, title, unsure?:bool}`
- 容错解析顺序：``` `socai-verdict` 围栏 → ```` ```json ```` 围栏 → 裸 JSON 对象（须含 `blocker` 键）→ 失败 `ok:false`
- severity 白名单 `['security','data-loss','crash','acceptance']`（I6）：blocker 项不在白名单 → 移入 concern + `warnings.push('downgraded:<id>')`；concern/nit 项 `severity==='security'` → 升入 blocker + `warnings.push('upgraded:<id>')`
- `verdict` 字段与数组不一致时以数组为准（`blocker.length>0` ⇒ CONCERNS），记 warning
- CLI：`node review-verdict.mjs <file>` → stdout 解析结果 JSON，exit 0；`ok:false` exit 2

**2. `_runtime/feature-list.mjs`（新，零依赖，export + CLI）**
- `validateFeatureList(obj) → {ok, errors[], warnings[]}`
- 顶层为数组；entry 契约：
  ```
  { id:"^[a-z0-9-]+$" 唯一, title, steps:[≥1], test_cmd:非空字符串,
    e2e_cmd?:string, risk:"low"|"high", paths?:[glob], depends_on?:[id],
    whitelist?:[glob], spec_sync?:{specs:[…]}|{exempt:token},
    contract?:string, artifact?:string, tags?:[string],
    spec_path?:string, passes:false, commit?:string }
  （非 trivial entry：whitelist 与 spec_sync 必填——B3 verify 从 entry 合成 gate 参数，见 03）
  ```
- errors：缺字段 / 重复 id / `depends_on` 引用不存在或有环 / 初始文件含 `passes:true`（initializer 产出时）
- warnings（不 fail）：`test_cmd` 为裸 `npm test|pnpm test|cargo test|go test .`（无路径/过滤器）→ `TEST_CMD_BROAD:<id>`
- CLI：`node feature-list.mjs <file>` → exit 0/1，stderr 列 errors/warnings

**3. `socai-reviewer.md` 改（产出方）**
- 输出末尾必有 ```` ```socai-verdict ```` JSON 围栏（上述结构）
- **verdict 落盘**：spawn prompt 给 `verdict_path`（`.socai/S/.review/<feature>.json`）时，reviewer 先用 **Bash heredoc** 把围栏 JSON 原样写入该文件，再输出围栏——编排者只传路径、不转录 JSON（reviewer 有 Bash 无 Write；防转录字段漂移与 shell 引号破损）
- blocker 定义收紧为四类 severity（I6）；prompt 明示「gate 已绿的测试缺口不重复报」——spawn 时传入 `<gate-summary>`（哪些 gate 绿 / diff 行数 / 文件数 / 命中 risk rule）
- **delta 模式**：spawn prompt 给 `delta_base` 时只审 `delta_base..HEAD`，声明「只审增量，不重复上轮 concern」
- 时限：「10 分钟内交卷；拿不准的降 concern 并标 `unsure:true`，不许为凑数升 blocker」
- 保留：file:line 引用、不改源码、UI 交互常识维度

**4. `socai-call.mjs` 改**
- `diff-review --format=json` → prompt 末尾追加「以 ```socai-verdict JSON 围栏结尾」；`plan-review` 不变
- re-export `parseReviewVerdict`；`reportHasConcerns` 保留（兼容），新增 `reportVerdict(text)` 走 parser

**5.（挪 B4a）SKILL 步骤 2.4 与 I5 GWT 不在本批改**——跨模型 review 指出：B1 先改会与现行 SKILL「review CONCERNS 自动修一轮再审」及 `orchestration.spec.md:31` 矛盾到 B4a 才解（glm-flash 读到哪条随机）。B1 只落 I6/I7。

## Invariants（本批继承）
I2（gate 不动）、I6（parser 实现）、I7（validator 实现）；I5 文字与 GWT 整体挪 B4a

## Test（先行，commit 前必须 red→green）
- `test-fixtures/review-verdict.test.mjs`（新）：
  - 围栏 / 裸 JSON / 无 JSON 三类输入
  - blocker severity 不在白名单 → 降级 + warning
  - concern 含 `security` → 升 blocker
  - `verdict:"APPROVE"` 但 blocker 非空 → 以数组为准 + warning
  - malformed JSON → `ok:false`
- `test-fixtures/feature-list.test.mjs`（新）：合法 exit 0；缺 `test_cmd` / 重复 id / `depends_on` 环 / 初始 `passes:true` → 各 exit 1；裸 `npm test` → warning 且 exit 0
- `socai.test.mjs`：`diff-review --format=json` 的 prompt 含 `socai-verdict`（fake-agent 回显）；import 两个新测试文件
- `test-fixtures/protocol-baseline.test.mjs`（锚点，改+扩）：reviewer.md 含 `socai-verdict` + 四 severity 词 + `verdict_path`（SKILL「blocker → fixer」锚点挪 B4a 加）

先行红点：parser / validator 文件不存在 → 全红。

## 验收点（机器可跑）
- `node .claude/skills/socai/_runtime/feature-list.mjs test-fixtures/feature-list/valid.json` → exit 0
- `node .claude/skills/socai/_runtime/review-verdict.mjs test-fixtures/review-verdict/concerns.md` → stdout 合法 JSON，`verdict:"CONCERNS"`
- `node --test socai.test.mjs test-fixtures/*.test.mjs` 全绿
- `./install.sh --verify` ok

## Spec 同步（specs/，长期治理）
- `specs/socai/orchestration.spec.md` 新节「review verdict 协议」（GWT：I5/I6）+「feature_list 契约」（GWT：I7）
- `specs/ma-v3-architecture.spec.md` review 节：theater GWT 保留（blocker-only GWT 挪 B4a，避免中间态矛盾）
- 形式 GWT；不写 prompt 措辞细节（那是 agent.md 的事）

## 涉及文件白名单
- `.claude/skills/socai/_runtime/review-verdict.mjs`（新）
- `.claude/skills/socai/_runtime/feature-list.mjs`（新）
- `.claude/agents/socai-reviewer.md`
- `socai-call.mjs`
- `test-fixtures/protocol-baseline.test.mjs`（reviewer 锚点）
- `specs/socai/orchestration.spec.md`（仅 feature_list 契约 + verdict 协议节；I5 GWT 挪 B4a）
- `specs/ma-v3-architecture.spec.md`
- `test-fixtures/review-verdict.test.mjs`（新）
- `test-fixtures/feature-list.test.mjs`（新）
- `test-fixtures/review-verdict/*.md`、`test-fixtures/feature-list/*.json`（新夹具）
- `socai.test.mjs`（仅 import 两行 + 1 个用例）

## 回滚影响
- 回滚本批：系统仍可运行 ✅（parser/validator 是新文件；reviewer.md 回滚即回旧 prose 协议，编排者 LLM 读 prose 照旧）

## 不做什么
- 不实现 socai-batch（B3/B4）；不改 is-high-risk（B2）
- 不动 `.codex/` `.agents/`（债 #2）
- 不删 `reportHasConcerns` / `THEATER_RISK` 逻辑
- 不改 `plan-review` 格式

## 否决方案（本批级）
- 否决「reviewer 输出纯 JSON 无 prose」：跨模型 backend（kimi/codex）对纯 JSON 漂移大；prose + 围栏容错高（`socai-call.mjs:114` 已有此判断）
- 否决「verdict 保持 free-form 由 LLM 编排者解读」：那就是现状；解读不一致是 fixer 100% 触发的根因之一
- 否决「feature_list 用 YAML」：需要依赖；JSON 的「模型更不敢乱改」是 Anthropic 原文理由，且 node 内建解析
