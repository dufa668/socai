# Batch 6 — initializer：feature_list.json + orig 快照 + init.sh + repo-notes.md

risk: low
tags: plan,anthropic-harness

## Spec（行为契约）

抄 Anthropic harness 的 initializer 模式（结构，不抄信任模型）。SKILL.md 步骤 0.5 / 1 重写：编排者（或 spawn 的方案 subagent）作为 **initializer** 一次产出五件：

1. **`.socai/S/feature_list.json`**（B1 schema）
   - 来源：目标 + 探索仓 + `bug-memory.md` 命中
   - 粒度：一个 entry = 一个可独立验证的行为（Anthropic「一次一个 feature」），预期 diff **≤300 行** / ≤8 文件（与 review 触发阈值对齐——review 指出 ≤400 与「>300 必审」矛盾，350 行既合规又必审）；超过就拆
   - `risk:"high"` + `paths` 标高风险 entry；每条 `test_cmd` **定向**（文件 / 过滤器，validator 的 `TEST_CMD_BROAD` 是警告，initializer 应消除它）
   - 能建真环境验证的加 `e2e_cmd`（起容器 / temp repo / 真命令）；UI 选择类产物填 `artifact`（verify 跑 isChoiceApp，B7）
   - 顺序即 `depends_on`；无依赖的 entry 可并行（本 phase 不做，但拓扑要对）
2. **`.socai/S/feature_list.orig.json`**——产出即快照（I8 tamper 基线）。修订 plan（`/lt-plan` 后）→ 编排者**重新快照**，progress 记 `plan_revised=N`；**编排者加 sweep / 任何 entry → 同样必须重新快照**（B4b 消费）
3. **`.socai/S/init.sh`**——幂等：起依赖（若有）→ 跑冒烟（启动 + 一个基础 e2e；Anthropic「先确认没坏再动手」）→ exit code 反映健康。executor 每次开工跑（B7 消费）
4. **`.socai/S/repo-notes.md`**——≤60 行种子：目录地图（路由 / 契约 / 测试在哪）/ 怎么跑测 / 已知坑（从 bug-memory 命中提炼）/ 不变量。executor 开工必读、收工追加（B7）
5. **`00-master.md` 保留但瘦**：目标 / 拓扑 / Invariants / 非目标 / 根因 / 否决方案——**不再含批次清单**（清单在 JSON）

**门**：写完跑 `node feature-list.mjs .socai/S/feature_list.json` 非 0 → **不得进 executor**；auto 模式也不得跳（BLOCKER 级）。auto 模式下非 trivial 目标无合法 JSON → STOP，不降级到 Markdown（Markdown 退路只服务 B6 前的旧 run 续跑与 lt-plan 产物）。

`NN-<topic>.spec.md` 降为可选：仅 `risk:high` 且 `steps` 写不下时写，路径放 entry 的 `spec_path`。

`run-log.sh snapshot-plans` 的 find 加 `feature_list*.json` / `init.sh` / `repo-notes.md`。

## Invariants（本批继承）
I7（validator 门）、I8（orig 快照）；新增 GWT「非 trivial 必有合法 feature_list，否则 STOP 不降级」

## Test（先行）
- `test-fixtures/protocol-baseline.test.mjs`（锚点）：SKILL.md 含 `feature_list.json` / `feature_list.orig.json` / `init.sh` / `repo-notes.md`；含「不在 00-master 含批次清单」句式；含「validator 非 0 不得进 executor」
- `test-fixtures/run-log.test.mjs`：`snapshot-plans` 目录含三类新文件 → 计数 +3

## 验收点
- 对本仓自己走一遍 initializer（dry：目标「给 socai 加 report 子命令」）→ `node .claude/skills/socai/_runtime/feature-list.mjs .socai/<slug>/feature_list.json` exit 0；`bash .socai/<slug>/init.sh` exit 0（冒烟 = `node --test test-fixtures/is-high-risk.test.mjs`）
- `run-log.sh snapshot-plans --from .socai/<slug>` 计数含三类新文件
- 全测绿

## Spec 同步
- `specs/socai/orchestration.spec.md` 新节「initializer 产物」：GWT 覆盖五产物、validator 门、orig 快照、修订重快照、非 trivial 无 JSON → STOP
- `specs/ma-v3-architecture.spec.md` 持久层：「两层 plan 结构」→「00-master（意图）+ feature_list.json（执行单元）+ 可选 NN-spec」

## 涉及文件白名单
- `.claude/skills/socai/SKILL.md`（步骤 0.5 / 1）
- `.claude/skills/socai/_runtime/run-log.sh`（snapshot find 一行）
- `test-fixtures/protocol-baseline.test.mjs`
- `test-fixtures/run-log.test.mjs`
- `specs/socai/orchestration.spec.md`
- `specs/ma-v3-architecture.spec.md`
- `docs/socai-guide.md`（「跑一次发生了什么」图）

## 回滚影响
- ✅（SKILL 文字 + 一行 find）

## 不做什么
- 不改 `executor.md`（B7）；不写自动 initializer 脚本（拆 feature 要读代码，是 LLM 判断）
- 不替换 lt-plan 的 `plans/` 产物（lt-plan 是独立 skill；socai initializer 可读 `plans/` 当输入）
- 不做并行

## 否决方案
- 否决「继续用 NN-spec.md 当执行单元」：LLM 可漂，无法机械校验 `passes`；Anthropic 原文「模型更不敢乱改 JSON」
- 否决「initializer 全自动无人工」：attended 模式 initializer 产物仍过 yes 闸门
- 否决「跳过 orig 快照，靠 reviewer 查 tamper」：reviewer 不一定上（低风险跳审）；tamper 检查必须是机械的
