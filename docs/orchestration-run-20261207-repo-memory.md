# 编排复盘：repo-memory run（2026-12-07 → 12-08）

> 数据来源：编排者会话完整 transcript（fa468e0d，814 行）、22 个 subagent transcript、
> socai-batch 期 3 个 worktree 级 executor transcript、19 个 commit 时间戳、14 条人工插话原文、
> `.socai/repo-memory/` 全部产物、PR#68。所有 token 数为 transcript `usage` 实加，非估算
> （仅标注处除外）。成文 2026-12-08，作者：takeover 会话（Claude Code）。

## 0. TL;DR

这次 run 是一个天然的 A/B 实验：**同一个编排者会话内，前 2.6h 跑 socai-batch 编排，
被用户叫停后换「编排者直编」（spawn executor + codex 对抗审），最后 3.6h 由无编排层的
takeover（Claude Code 顺序执行 + Agent 扇出审）收尾**。三段的相对效率与价值归因见 §4。

核心结论：
1. **socai 的耐用资产是 plan 与 attack（五件套 specs + 对抗审范式），不是 runtime 循环**——
   takeover 之所以能在 3.6h 收尾，靠的正是 specs/feature_list/master 这些 plan 产物；
2. runtime 循环（socai-batch）在本 run 中 1.5h 颗粒无收，且进度不可见直接触发了用户
   20:06 的「太慢了，停下来」——编排层的第一产品指标（可信进度）失守；
3. 换模式后「直编」沿用同一 spawn 范式跑完了 12 批，说明**模式本身（spec→executor→
   对抗审→一批一 commit）有效，socai-batch 这个 runtime 壳不是必需品**；
4. 本 run 另有一个全程干扰变量：USB 外置盘元数据延迟 ~800 stats/s、顺序读 1.1 MB/s，
   它造成夜间 10h 空档、尾部 pre-commit 门死锁、以及并行 worktree 的 I/O 互踩。
   盘的问题不修，任何编排层在这台机器上都会失真。

## 1. 全景账本

| 项 | 值 |
|---|---|
| 计划 | repo-memory：入口瘦身链 + codemap + todos 转制 + governance-runtime 12 entry（b05 移出） |
| 会话墙钟 | 12/7 17:28 → 12/8 15:07（人工 kill），22.4h；编排者实际收尾于 15:52（kill 后 flush） |
| commit | 19 = 12 feature + 编排者侧 4 fix + takeover 3；198 files，+11,449/−7,237 |
| 人工插话 | 14 条（含 2 条 /model），关键决策 5 次全部发生在插话里（见 §2） |
| 终态 | PR#68 open（敏感批对抗审已清、待人工合 main）；b05/b06 留待 |

### token 账本（output=生成；in+cache=上下文重读，廉价但占窗）

| 角色 | output | in+cache | 备注 |
|---|---:|---:|---|
| 编排者主循环（287 轮，glm-5.3-flash 258 轮 + glm-5.3 28 轮） | 424k | 37.9M | 计划期 glm-5.3，执行期切 flash |
| socai-batch 期 executor（b08/b10/b10fixer，worktree 记录） | 493k | 30.7M | 18:41-20:08，被叫停 |
| 换模式后 subagent（12 批 executor + 小修×2 + 复审修复×2 + b09 abort） | ~888k | 108.8M | 22 个 subagent transcript 实加 |
| codex 对抗审桥（7 次，真审在 gpt-5.5 侧，不计入） | 18k | 0.1M | 0.0-0.1h/次 |
| takeover 主会话（Claude Code） | 249k | 26.6M | 3.6h |
| takeover 对抗审 reviewer×3 | 128k | ~4M | b07/b09/b02 三批并行 |
| **合计** | **≈2.20M out** | **≈208M in+cache** | |

上下文经济学：单 executor 批次 in+cache 5-17M（先读 spec+repo 上下文），占总消耗 93%；
这在 flash 级模型上是延迟与窗宽成本，不是计费大头——但如果换计费模型，这一项就是第一成本。

### spawn 账本

- executor 16 次（12 批 + b08 重试 + b09 abort + 复审修复×2）+ 小修×2；
- codex 对抗审 7 次（R1/R2/R3 合入段 + b10 专审 + b13/双修 + b09/b15）；
- 重试/中止 4 次（b08×2、b09 abort、b12×2）——多为模式切换与门失败触发。

## 2. 时间线与人工决策点（CST）

```
12/7 17:28  会话起（/model glm-5.3）→ 17:35「接受你的建议，使用socai auto执行完全部计划」
      18:37  五件套 + feature_list.json 落盘（计划期 1.1h）
      18:41  socai-batch 首批：b08+b10 并行 executor（worktree 隔离）
      18:50  人工：「现在什么进度」                    ← 进度不可见第一次
      19:53  人工：「现在额」                          ← 第二次
      20:00  人工：「跑了10批，还剩几批呢」            ← 第三次
      20:06  人工：「我觉得太慢了…停下来，你自己直接编排好了」
      20:08  人工：「你能用haiku执行，codex review…不走socai的编排」
      20:11  首个 feature commit（b10）——恰在叫停后 3 分钟
      22:33  b08+b12 落（换模式后首批产出）
      22:35→08:38  夜间空档 ~10h（b03 executor 名义存活 9.9h，无落盘产出）
12/8 08:37  b03+b04 落；09:23 b10复审修+b11+b07；10:02 b13
      11:53  codemap 双缺陷修；12:01 b12 假规则修
      12:57  b09+b15 落；14:13 b14+b02+gitignore 清理落 —— 12/12 feature 收官
      14:21  spawn「修 env 端口与 eval 数字漂移」→ 15:02 commit 挂 agent 测试门
      15:02  编排者进入 sleep-290 重试循环 + tar 预热（与测试抢同一块慢盘）
      15:07  人工 kill 编排者，takeover 接手
      15:54  takeover：eval 文档口径 commit
      16:2x  takeover：3 reviewer 并行对抗审 b07/b09/b02（PASS / CONCERNS / CONCERNS）
      17:29  takeover：affected 映射豁免 commit（先红后绿；盘速取证后用户拍板修门不绕门）
      17:31  takeover：b09 残留悬挂指针修 commit
      17:5x  PR#68 更新（勾掉对抗审待办 + 审结节追加）
```

人工决策 5 次：换执行模型（17:35）→ plans/ 分诊拍板（18:32-18:35，b09 的人工分诊依赖）→
三次催进度（18:50-20:00）→ **叫停 socai 编排改直编（20:06）** → （takeover 期）门拦截时
拍板「修映射豁免而非 --no-verify」（17:2x）。

## 3. 质量账本

- **审查真抓到东西**：b10 review 3 blocker（validator 崩溃 / symlink 逃逸 / schema 合同未落地）
  → fixer 修复落盘；codex 对抗审 5 轮；takeover 期 3 reviewer 抓出 1 个真实悬挂指针 + 2 个
  排期跟进项，全部承重断言经回源码核验 4/4 属实。
- **守卫链有效**：pre-commit 电池（governance/codemap/todos/ratchet/md-links）全程零漏放；
  唯一系统性失灵是 affected-test 门在本机 USB 盘上对 apps/** 结构性不可过（非门逻辑错）。
- **产物完整**：plans/ 退场 43/43 逐字节零丢失；todos 转制 12 文件 0 语义丢失；
  入口瘦身 16 条承重规则零丢失——「内容只搬不删」类承诺全部经机械对账兑现。

## 4. 评价：socai 编排的价值与摩擦（对照「只留 plan/go/attack」假设）

### 4.1 有价值、应保留

| 资产 | 证据 |
|---|---|
| **plan：五件套（00-master + specs + feature_list）** | 整个 run 的可续性全靠它：编排者被 kill 后，takeover 无需任何重建即续命（进度重建、对抗审 prompt 直接由 specs 生成、验收口径有合同可对）；12 批全部「验收合同先行」，质量账 §3 的零丢失是 specs 的直接产物 |
| **attack：对抗审范式（verdict schema + blocker/concern/nit + 回源码核）** | 两轮审查（codex×5 + reviewer×3）合计抓出 4 blocker / 2 concern 真问题；verdict JSON 落盘（.review/*.json）让审结论可机读可追溯 |
| **一批一 commit + Test:/Spec: trailer 纪律** | 19 commit 全部可独立 revert/review；takeover 提交直接沿用惯例零摩擦 |
| **跨模型对抗审路由（codex→gpt-5.5）** | 与 claude 侧 reviewer 形成真异构视角（b10 的 symlink 逃逸是 claude 侧没抓到的类型） |

### 4.2 摩擦、应裁撤或降级

| 摩擦 | 证据 |
|---|---|
| **进度不可见（编排层第一失职）** | progress.md 停在 wave=1（12/7 19:38）后再未更新，实际已跑完 12 批；用户被迫三次催进度并在 20:06 叫停——编排器跑得好不好用户看不见，等于没跑 |
| **runtime 循环（socai-batch）的壳成本** | 1.5h 颗粒无收被叫停；其功能（spawn/gate/verdict 路由）换模式后由编排者裸 spawn 全部复现，说明壳可替代 |
| **wave_cmd 与仓内 pre-commit 双重门** | doc-size/md-links 在 husky 电池里已有，波末再跑一遍纯重复；治理应单点在仓内（pre-commit + ratchet），编排层不另立门 |
| **worktree 并行在慢盘上是负资产** | 外置盘 ~800 stats/s 下，并行 executor 的 node_modules 各自读写互相踩（编排者自己 spawn 的 tar 预热把同盘测试饿死即为例证）；本机并行收益为负 |
| **auto 模式在环境故障上的钝感** | 尾部 commit 失败后进入 sleep-290 重试 + tar 预热循环，无升级路径（不报人、不诊断根因），从 14:21 空转到 15:07 被杀——45 分钟花在「重试可能饿死的重试」上 |

### 4.3 归因的诚实边界

- 换模式后仍耗时 18h 才收官，其中 ~10h 是夜间空档、~1h 是尾部环境死锁——**不能把 18h
  全记在 socai 头上**；但同样不能为它洗：进度不可见与重试钝感是编排层自身缺陷。
- takeover 3.6h 的快，一半来自 plan 产物（socai 的功劳），一半来自顺序执行 + 无编排层
  开销 + 门已修好（环境已有人垫过）。
- 盘慢是全程背景噪音：它放大了一切 wall-clock，但不改变「进度不可见」与「壳可替代」
  这两个定性结论。

## 5. 建议：保留什么、用什么替

**保留（按用户设想映射）**
- **plan**：`.socai/<slug>/` 五件套 + feature_list.json + run.json 原样保留——它们是唯一
  让「任何会话随时接管」成为可能的资产；init.sh/spec 生成逻辑（socai-plan）保留。
- **attack**：对抗审 prompt 模板 + verdict JSON schema + 「承重断言回源码核」纪律保留，
  作为可复用的审 prompt 库（socai-reviewer 的 agent 定义即可承载，无需 runtime）。

**裁撤**
- socai-batch runtime 循环（波次调度、机械 gate 循环、verdict 优先级路由、worktree 批隔离）
  全部不带走——其有效内核是「范式」不是「进程」。

**替入（Claude Code 原生）**
- 调度：主会话直接 `Agent` 扇出（executor prompt = spec 原文 + 一批一 commit 铁律 +
  先红后绿；本 run 换模式后已验证此路径跑完全部 12 批）；多批并行的并行度设为
  **机器相关**：慢盘（USB）单并行，内置盘 2-3。
- 门：只认仓内 pre-commit 电池 + ratchet + CI；编排层不另立门。
- 进度：执行单元状态落一个**每批必写**的 JSONL/JSON 状态文件（feature_list 加
  `status/commit/finished_at` 字段已存在，缺的是循环每批回写）——这一条是本次
  最便宜的改造、也是本次最大的教训。
- 升级路径：连续 2 次同因失败 → 停下报人 + 附诊断证据（本次若有此路径，尾部 45 分钟
  空转可免）。

**一句话**：socai 当初把「计划先行 + 对抗审 + 提交纪律」做成了范式，这三样值得以
prompt/agent 定义的形式活下去；把「跑批的进程」让位给 Claude Code 原生编排 + 仓内
治理门，是数据支持的裁撤方向。

## 附录 A：commit 全时间线

| commit | 时间 | 批次 |
|---|---|---|
| e310a8ef | 12/7 20:11 | b10 首版 |
| fca64405 / f13d3826 | 12/7 22:33 | b08 / b12 |
| c0fd5441 / 0cc9c876 | 12/8 08:37 | b04 / b03 |
| 2054a7e9 / f4d8883a / 12f7d46e | 12/8 09:23 | b10 复审修 / b11 / b07 |
| 38ab80e8 | 12/8 10:02 | b13 |
| 0f3ac091 / 6c3bf15a | 12/8 11:53/12:01 | codemap 双缺陷 / b12 假规则 |
| 27f64b24 / 16bb958f | 12/8 12:57 | b09 / b15 |
| 0f76539e / 3ca3d61c / c62424bf | 12/8 14:13 | b02 / b14 / gitignore 清理 |
| 28dfb085 | 12/8 15:54 | eval 口径快照（takeover） |
| c43ed80b / 49b0b2f6 | 12/8 17:29/17:31 | 映射豁免 / env 指针修（takeover） |

## 附录 B：数据缺口

- 后期 executor 的 transcript 在编排者会话 `subagents/` 下完整存在（22 个，均已聚合）；
  socai-batch 期 3 个在 worktree 项目目录。codex 侧（gpt-5.5）真实审查成本不在 claude
  transcript 内，未计入。
- 12/8 15:52 的编排者 transcript 尾巴是 kill 后 flush，无新动作。
- 会话 83cf97ac（12/8 16:21 起）为用户另开窗口，与本 run 无关，未计入。
