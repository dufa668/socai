---
name: socai-plan
description: >-
  Use /socai-plan to turn a goal into plans/<phase>/00-master.md (WHY) +
  feature_list.json (B1 execution units, validator-gated). Use when the user
  invokes /socai-plan or asks to split migration/refactor/multi-commit work
  into batches.
disable-model-invocation: true
---

# 规划者：直接产五件套 + run.json

只在显式 `/socai-plan` 用。规划者＝想清楚怎么拆、拆法不养 hack。批次沿**架构边界**切
并带架构意图（invariant/否决/根因），否则每批修一个症状＝打地鼠。

## 第 0 步：现状架构理解（必做）

1. 读现状：路由入口/共享契约/基础设施/`AGENTS.md`。
2. 画现状→目标拓扑，标差异点。
3. 根因分析：是否同一根因？能一批修就合并；不能就写明为何不修。
4. 开工召回（Bash 只 redirect）：`bash $SOCAI_HOME/runtime/bug-memory.sh recall <slug> <目标> > .socai/<slug>/bug-memory.md`（仓内副本 `BUGMEM=.claude/skills/socai/_runtime/bug-memory.sh` 回退）；见 `⚠️ 降级` 标 → `00-master.md` 记一行。

## 五件套 + run.json（产出目录默认 `.socai/<slug>/`；`plans/<phase>/` 仍可用，`socai-batch run --from` 搬运）

1. **`00-master.md` 只留 WHY**：目标 / 现状→目标拓扑 / Invariants（可机器
   验证）/ 根因 / 否决方案 ≥1 / 非目标 / 架构债预算。**不含批次清单表**（doctor
   `DOCTOR_MASTER_HAS_BATCH_TABLE` 拒）；批次清单唯一家是 feature_list.json。
2. **`feature_list.json` 按 B1 schema 直接写**，契约即
   `.claude/skills/socai/_runtime/feature-list.mjs` 顶部注释；表形状内容挂 entry.spec_path 的 md 附件。
3. **`init.sh` 幂等冒烟**：起依赖 → 跑一个基础 e2e，exit code 反映健康；产出后 `chmod +x`，
   在仓里实跑一次（exit 0 才算产出；executor 开工仪式第一步）。
4. **`repo-notes.md` ≤60 行**：目录地图 / 怎么跑测 / 已知坑 / 不变量——executor 开工必读。
5. **`run.json`**：`goal` / `mode` / `baseline` 三选一（`clean-cut` 缺省 / `reuse-head` /
   `wip-anchor-then-branch`）/ `merge` 三选一（`main` / `integration:<branch>` / `keep-branch`）/
   `executor{backend,model}` / `reviewer{backend,model}` / `parallel` / `wave_cmd` / `review_waves`——
   schema 以 `socai-batch.mjs` `mergeRunConfig` 读取代码为准，全部可选。

### entry 粒度

- 一 entry = 一个可独立验证的改动，自带 test_cmd；预期 diff ≤300 行/≤8 文件，超了拆。
- risk:high 必填 whitelist + spec_sync；其 steps[0] 写「依据：<为什么删/改>」
  （executor 只读这条，Intent 不带入）。
- depends_on 编码依赖，数组序即拓扑序；**无依赖省略 depends_on**（空数组被拒）。
- spec_sync 二选一：`{specs:[…]}`（specs/ 前缀）或 `{exempt:token}`。
- UI 选择类产物填 artifact；能真环境验证的加 e2e_cmd。

### wave 分配

- 每 entry 填 `wave`：依赖在更小 wave；同 wave 白名单两两无交集；一个 wave = 一个可独立验收的增量。
- 目标宽度 = 想要的并行数；写完用 `--table` 看分组，宽度不够（关键链全挤在同一文件）时先拆文件再拆 entry。
- 全部 entry 都有 wave 才跑三校验（wave 连续 / depends_on 引用更小 wave / 同波白名单不相交）；部分无 wave 全跳过。

## 拆分维度

### 架构维度

| 维度 | 原则 | 反模式 |
|------|------|--------|
| Invariant 触及 | 触 invariant 的批单独成批 | 混在 CRUD 批里 |
| 半完成态可发布 | 每批 commit 后系统可运行 | 做完这批系统跑不了 |
| 回滚边界 | 一 commit 独立回滚且系统仍活 | 回滚须连锁下批 |
| 契约影响面 | 改 shared contract 标高风险绑消费方 | 适配在另一批 |
| 根因 vs 症状 | root-cause 优先；symptom 批写明为何不修 | 全 symptom 批 |
| **Spec 同步** | 改可见行为 MUST 同批同步 specs/ | spec 同步 defer |

**schema/外键/接口契约用 expand/contract**：expand（加新旧不动）→ migrate（迁消费方）
→ contract（删旧），三批各自可回滚；"一批删旧加新"回滚即崩。

### 战术维度

| 维度 | 原则 | 反模式 |
|------|------|--------|
| 功能域 | 同功能域端点放一批 | GET/POST 拆两批（太细） |
| 依赖顺序 | 基础设施先于业务 | 先迁业务再迁 session |
| 风险等级 | 低风险先迁，高风险（auth/stream）单独批 | auth 混一批，难定位 |
| diff 大小 | >15 文件或 >800 行应再拆 | 一批 30 文件 |

## 计划期门

`VALIDATOR=.claude/skills/socai/_runtime/feature-list.mjs`（缺则 `$SOCAI_HOME/runtime/feature-list.mjs`）；
`node "$VALIDATOR" plans/<phase>/feature_list.json`；非 0 = 计划未完成，不得交规划。人读检查加 `--table`。

## 自审

### 五件套

- [ ] init.sh 实跑 exit 0？
- [ ] feature_list validator ok（errors=0）？

### 战术

- [ ] 验收点可观测（curl/页面/log）？
- [ ] entry 顺序符合依赖？
- [ ] 单批不是"大"（应再拆）？
- [ ] 遗漏依赖（session/env/shared contract）？
- [ ] 范围清晰（每批"不做什么"写明）？

### 架构自审

- [ ] 方向与致命假设已核对（未证伪先走 `/socai-spike`）？
- [ ] 纯脚手架 scaffold 批？有则写明理由
- [ ] 关键路径链长 ≤ 3？
- [ ] 契约改动与消费方适配绑定？
- [ ] 半完成态可发布全 ✅？❌ 则 expand/contract 重拆
- [ ] 每批回滚无连锁？
- [ ] 改用户可见行为的 entry 都有 spec_sync？
- [ ] Invariants 全可机器验证？
- [ ] 否决方案 ≥1？
- [ ] 现状拓扑画了？
- [ ] validator ok（errors=0，warnings 尽量清）？

发现即修订，不留 review。

## 退出条件

五件套 + run.json 落 `.socai/<slug>/`（或 `plans/<phase>/`，`socai-batch run --from` 搬运），自审 +
计划期门 validator ok 后交给 `/socai` 开工（脚本化编排走 `socai-batch run`）。

## 不做的事

- 不写业务代码 / 不审执行结果 / 不一次跑完
- 不拆得太细（GET/POST 拆两批）
- **不在第 0 步（现状架构理解）前拆批次**
- 不写不可机器验证的 invariant
- **不把长期 SSOT 写进 `plans/`**——行为契约进 `specs/`，WHY 进 decisions/ADR（如有）
