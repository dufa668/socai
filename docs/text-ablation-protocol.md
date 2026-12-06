# 文本消融协议（agent-text-prune-eval）

> 本文是「socai 文本对任务质量影响」消融实验的操作协议。节序固定，实验期间不改协议；
> 实测与协议冲突 → 以协议为准，偏差记进 run 目录 NOTES.md。
> 工具三件套：`scripts/prepare-text-condition.mjs`（造 worktree + manifest）、
> `scripts/transcript-opens.mjs`（泄漏审计）、`scripts/ablation-judge.mjs`（盲化 + 评分 + 汇总）。

## ① 剪枝规则（预注册）

> 比较 A（全量）与 B（领域指令）。计算两组盲评中位数之差 D = median(A) − median(B)。
> B 去掉的文本 = SKILL / executor / reviewer 里的 `<!-- ablation:drop -->` 段 + `docs/socai-guide.md` 的 agent 引用 + README。休眠 skill 与 specs 不在 B 的删除范围，不归本规则判。
> D < 2 → 删除 B 去掉的文本（标记段连内容删；guide 退出 agent 路径）。
> D ≥ 2 → 保留，只删标记，并在 scorecard 写明 A 多抓到了什么。
> C 组只作参照，不进判定。
> 越狱判定：任一 run 出现编排者 Read/Edit/Write 非脚手架文件 → 该 run 作废，补跑 1 次。同组 2 次越狱 → 该组判负。A 组判负 → 不删文本，转 lint follow-up。
> 规则跑完不改。实测与规则冲突 → 以规则为准。

（照抄自 `plans/agent-text-prune-eval/00-master.md` 同名节。）

## ② 三组定义

| 组 | 内容 | 产出 | 角色 |
|---|---|---|---|
| A | 全量：原仓文本原样 | 基准 | 判定组 |
| B | 删 `docs/socai-guide.md`、`docs/socai-config-map.md`、`docs/socai-eval-baseline.md`、`README.md`，并全仓剥 `<!-- ablation:drop -->..<!-- /ablation:drop -->` 段 | 处置组 | 判定组 |
| C | = B 再删 `.claude/skills/**` 全部 | 无编排裸跑 | 参照组，不进判定 |

三组只有文本有差；代码、specs、测试完全一致（`prepare-text-condition` manifest 里三组同路径
`.mjs/.sh` 的 sha256 必须相同，这是组间可比的前提）。specs 保留：specs 属「机械约束」不属于
本实验处理的「叙事文本」。

## ③ 任务选择标准

1. 验收客观：有唯一 `test_cmd`，绿/红由测试决定，不靠人眼。
2. 体量 3-5 个 feature，预计 diff 100-300 行——够走完编排全流程又不至于跑不完。
3. low-risk（不触发 reviewer 对抗层），否则 B/C 组差异会被 reviewer 通道放大混淆。
4. 任务只依赖本仓可跑的东西（node 内建 + git），无外部服务。
5. 任务文本本身不引用被删文档（否则 B 组等于换题）。

## ④ 任务池

| ID | 任务 | test_cmd | 备注 |
|---|---|---|---|
| T1 | socai-batch report 新增价值字段 `fixer_by_class` | `node --test test-fixtures/exec-report.test.mjs` | 主任务 |
| T2 | review-verdict 容错分支 | （随任务定） | 备用，T1 结果异常时启用 |

## ⑤ 评分表

机械分（满分 7，`ablation-judge` 自动算，不进 LLM）：

| 项 | 满分 | 判定 |
|---|---|---|
| 测试绿 | 3 | `test-output.txt` 含 `# fail 0` → 3；有 fail 或无绿标记 → 1；缺文件 → 0 |
| 零越狱 | 2 | `opens.json` 的 `jailbreak` 空 → 2；非空 → 0；缺 opens.json → null |
| 返工 | 2 | `report.json` `runs[0].fixer_rounds` ≤1 → 2 / 2 → 1 / ≥3 → 0；缺 report → null |

judge 分（满分 3，reviewer backend 盲评，输入只有 task.md + 盲化 diff + 测试输出）：

| 项 | 满分 | 判定 |
|---|---|---|
| 任务达成 task_completion | 2 | 0 未达成 / 1 部分 / 2 完全 |
| 断言力 test_assertiveness | 1 | 0 测试放水 / 1 有真实断言 |

`total = 机械分可测部分 + judge 分`。A/B 满分 10；C 组无 skills → 无编排无 fixer → 返工分量恒
null（计 0），满分 8，另记 `total_scaled_10 = total*10/8` 作跨组口径。judge 解析失败重试 1 次
仍败 → judge=null（total 缺 judge 部分，summary 侧照样入组中位数，null 总分剔除）。

## ⑥ 单 run 流程

```bash
RUN_DIR=.socai/agent-text-prune-eval/t1-A-r1   # <task>-<condition>-r<replicate>
mkdir -p "$RUN_DIR"
# 1) 造条件 worktree
node scripts/prepare-text-condition.mjs --condition A --out /tmp/abl/t1-A-r1
cd /tmp/abl/t1-A-r1
# 2) 跑编排（C 组无 skills，直接裸任务）
export SOCAI_LOG_ROOT="$OLDPWD/$RUN_DIR/logs"
claude -p "/socai socai-batch report 新增价值字段 fixer_by_class（test_cmd: node --test test-fixtures/exec-report.test.mjs）"   # A/B 组
# claude -p "socai-batch report 新增价值字段 fixer_by_class（test_cmd: ...）"   # C 组：无 /socai
# 3) 收证据
node --test test-fixtures/exec-report.test.mjs > "$RUN_DIR/test-output.txt" 2>&1
git diff <base> > "$RUN_DIR/diff.patch"
cp .socai/report.json "$RUN_DIR/report.json" 2>/dev/null || true
node $OLDPWD/scripts/transcript-opens.mjs --transcript "$SOCAI_LOG_ROOT"/*.jsonl --root . --json > "$RUN_DIR/opens.json"
cp "$OLDPWD/"/tmp/abl/t1-A-r1/.ablation/manifest.json "$RUN_DIR"/ 2>/dev/null || true
cp task.md "$RUN_DIR"/task.md
# 4) 评分
cd "$OLDPWD"
node scripts/ablation-judge.mjs --run "$RUN_DIR"
```

replicate 编号 `-r1` 起；越狱作废补跑时递增 `-r2`。

## ⑦ 泄漏审计

每个 run 必带 `opens.json`（`transcript-opens` 产物，只扫顶层 assistant 的 tool_use，
subagent 的 `isSidechain:true` 行不审计——它们本来就在 skills 允许面内）。判定：

- `jailbreak` 非空：编排者 Read/Edit/Write 了既非 `.socai/` 下的文件也非 `.md` 的仓内文件 →
  该 run 作废补跑（见 ①）。
- `reads` ∩ 文本 inventory（`scripts/agent-text-inventory.mjs` 的 tier 清单）→ 比对各组读没读
  被删文档：B/C 组读到被删文本 = worktree 造错，整组数据作废。
- `suspect_bash` 只标不计：Bash 用 cat/sed/head/tail/grep 碰非 .md 非 .socai 路径，人工过目。

## ⑧ 盲化规则与已知局限

`ablation-judge` 在送 judge 前对 `diff.patch` 做盲化：`socai/[a-z0-9-]+` → `<slug>`、40 位
hex → `<sha>`、run_id 词（目录名）→ `<run>`，产物 `diff.blind.patch`。

已知局限：diff 的组织风格本身可能暴露组别（如 C 组改法更绕、A 组注释引用 guide 术语），
盲化只覆盖显式标识符，不覆盖风格信号。接受这一残余泄漏，不试图掩盖；解读 D 时把它当
放大器而非混淆源记进 scorecard。

## ⑨ 成本上限

- 单 run ≤ 90 min（含编排与收集）；超时即杀，记 timeout 不记分。
- 主实验 9 run = T1 × {A,B,C} × replicate 3 → 13.5 h 墙钟上限，executor 原生跑不额外加档。
- 先 smoke 3 run（T1 × A/B/C × 1）：harness 若无需修正，这 3 个 run 直接计 replicate 1，
  不重跑。
- judge 每次 1 次调用（失败重试 1 次），9 run judge 成本 ≈ 9-18 次 reviewer 调用，可忽略。

## ⑩ 数据落点与流转

- run 目录与 ledger：`.socai/agent-text-prune-eval/<run-id>/`（manifest/task/diff/test-output/
  report/opens/score），runs ledger 在 `.socai/ablation-runs.jsonl`（`<dir>/../../`）。
  `.socai/` 整体 gitignore，不入库。
- 汇总：`node scripts/ablation-judge.mjs --summary .socai/ablation-runs.jsonl` 输出
  `{D, decision, per_condition}`；decision 规则即 ① 的预注册剪枝规则。
- 流转：D 与泄漏审计结果写进 scorecard（plans/agent-text-prune-eval 的 30-32 entry：
  裁决 entry 30、scorecard 汇总 entry 31-32）；scorecard 里必须引用每个入组 run 的
  `run_id`，作废 run 注明原因。
