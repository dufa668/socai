# ADR 0003：编排从脚本 run 循环 → 会话原生循环 + 决策表

- **状态**：ACCEPTED（迁移中：决策表 / hook / SKILL / verify-report 接线已落地，socai-batch run 循环本体随 wave4 删除）
- **日期**：2026-12-08
- **关联**：`specs/socai/native-orchestration.spec.md`（契约 SSOT）、`.claude/skills/socai/SKILL.md`（策略）、`docs/orchestration-run-20261207-repo-memory.md`（证据源复盘）、`docs/decisions/0001` + `0002`

## WHY：2026-12-07 复盘的两定性结论

12 批真实 run 的复盘（对照「只留 plan/go/attack」假设）给出两条不随盘速 / 负载漂移的定性结论：

1. **进度不可见（编排层第一失职）**：progress 停在 wave=1 后再未更新，实际已跑完 12 批；用户被迫三次催进度并叫停。编排器跑得好不好用户看不见，等于没跑。
2. **壳可替代**：runtime 循环（socai-batch）1.5h 颗粒无收被叫停后，其有效功能（spawn / gate / verdict 路由）由编排会话裸 spawn **全部复现**——壳是可替代的，范式才是承重的。

辅证（同复盘 §4.2）：波末全量门与仓内 pre-commit 双重门纯重复（治理应单点在仓内）；worktree 并行在慢盘上是负资产（node_modules 互相踩）；auto 模式对环境故障钝感（无升级路径空转 45 分钟）。另 ADR 0002 已证：隔离 subagent 打破 context 复利、编排者不碰源码则零渗漏结构性成立——这两条地基原生 subagent 直接继承，脚本壳不是必要条件。

## 决策

`/socai` 的循环由**编排会话按决策表跑原生循环**承担：按 wave 顺序 spawn `socai-executor` 子代理 → mtime 心跳 → `socai-batch verify` 机械 gate → 分叉查 `decisions.json` classify → 取 `recommended`（恒 = options[0].id）→ 记 decisions.log → 继续。判断不进循环代码：决策表是数据（validate/classify 是机械件），SKILL 只写策略，WHY 进本文件。socai-batch 降级为机械件（verify / flip / plan-next / plan-revise / review-done / report / doctor / resume / anchor）。

## 否决方案

- **否决「保脚本 run 循环 + 给它加进度上报」**：正是结论 1 的病灶——给壳补可见性是分期付款；进度不可见的根因是循环进程与会话视图脱节，原生循环的每批回写（progress write）从结构上消掉这个距离。
- **否决「LLM 自由裁量编排 + 更多护栏散文」**：ADR 0001 已判 v1 死刑（0/3 自主跑完的根因之一是弱模型编排）；散文护栏越加越多 = v1 分期付款。决策表把判断压缩成数据 + 机械 classify，LLM 只取 options[0]，不许读正则不许裁量。
- **否决「hook 开关用 env」**：实跑坐实 hook 进程只见启动期 env，运行中改 env 不可达——开关必须是标记文件（`.socai/<slug>/auto` 存在即拦）。
- **否决「心跳用独立定时器 / cron」**：headless 会话无定时唤醒（复盘 B4 实证），定时器要么不触发要么引入常驻进程；心跳 = 编排会话每轮 TaskOutput 返回后比对 transcript mtime，超时升级。
- **否决「原生循环顺势打开并行」**：慢盘并行是负资产（复盘实证 node_modules 互相踩、tar 预热饿死同盘测试）；编排 parallel 恒 1，并行另立项不接调度（disk-bench 基准留作备查）。
- **否决「保留波末全量门 + 阶段审查双门」**：与仓内 pre-commit / ratchet 重复，编排层不另立门（spec I-7）；遇红门走 gate_red 分叉查表处置。

## 后果

**得到**：
- 进度可见：每批落定 ≤1 个工具调用内 progress write 回写 feature_list（status / commit / finished_at），`progress render` 随时人可查。
- 判断可审计：每个分叉一条 decisions.log（situation / 选了什么 / 回滚单位）；unknown 占比由 `decisions-log audit` 报（>20% exit 2），表覆盖不足是真信号不是噪音。
- 门单点化：治理只在仓内（pre-commit / ratchet / CI），编排层零自建门。

**代价与约束（接受）**：
- **hook 拦截范围**：PreToolUse 只拦 `AskUserQuestion` / `ExitPlanMode` 两个工具；文本形式的问拦不住——「停点之外不问」由 SKILL 纪律 + 决策表兜，hook 是机器兜底不是全覆盖。
- **标记文件开关**：hook 对某会话生效 = `.socai/<slug>/auto` 存在；循环第①步 touch、收尾 rm。文件不存在（含人在本仓的正常会话）一律放行，故 hook 必须用户级注册（`install.sh` → `scripts/install-hooks.mjs`，幂等）才对任意目标仓生效。
- **parallel=1**：顺序 spawn，单批串行；慢盘基准只影响是否告警 slow，不改变并发度。
- **退役的 run 循环功能清单**（两轮 review 对账结论：保留面 = verify / review-done / report / plan-next / plan-revise / doctor / flip / feature-list validator / is-high-risk / bug-memory / check-artifact，终绿真值归 flip；删除面随 wave4 走）：
  - 波次调度（wave 分组 / ready-set 选择 / batch_base 记账）→ 原生循环按 feature_list 的 wave/depends_on 取 ready set。
  - worktree 批隔离与 cherry-pick merge / teardown（pruneOrphanWorktrees）→ 保留单分支一 feature 一 commit 的 cherry-pick 模型（I-8），循环动作归会话。
  - fixer 双通道封顶循环与 verdict 优先级路由 → 决策表 gate_red / review_blocker 分叉 + fixer_exhausted 停点。
  - 波末 wave_cmd 全量门与 review_waves 阶段审查 → 退役（双门冗余）；阶段审保留为 risk=high 时 spawn socai-reviewer。
  - finish / distill 收口与 kill-resume 进程模型 → 终绿真值归 flip + progress；resume / anchor 只读卡保留。
  - 外部 backend spawn 编排（runAgent）→ `socai-call exec` 保留为手动薄壳，不自动接线（非目标）。
