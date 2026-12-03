# socai 编排实战复盘 — crew/site-publish（2026-12-02 → 12-03）

> run `20261202T075154Z-site-publish`，crew 仓 plans/site-publish（B1–B13，32 entries，静态+全栈站点发布）。
> executor=haiku / reviewer=opus（用户显式指定，同族 → THEATER_RISK=1）。暂停点：用户验收 PR#38（22/32 done）。
> 本文目的：给 socai 编排能力迭代提供一手可观测数据、问题账、优化建议。

## 1. Run 卡片（`socai-batch report` + jsonl 统计）

| 指标 | 值 | 备注 |
|---|---|---|
| 事件总数 | 151 | gate 72 / fixer 38 / review 37 |
| 总时长 | **1049 min（17.5h）** | 含人不可见等待（见 §3 跨模型）|
| review 轮次 / 时长 | 37 轮 / 301.7 min | 平均 8.2 min/轮 |
| fixer 轮次 / 时长 | 38 轮 / 269.9 min | 平均 7.1 min/轮 |
| review verdict | APPROVE 22 / CONCERNS(blocker) 15 | gate 把无 blocker CONCERNS 规范化为 APPROVE |
| blocker 发现 | **25 个**（15 轮携带）| 全部 fixer 循环修掉 |
| concern / nit 总量 | 96 / 133 | carry 落账：`[ ]` 10 条 / `[~]` 48 条 |
| human_stops | 1 | 用户验收暂停（finish blocked）|
| final_gate_green | true | 停点处分支 gate 全绿 |
| recall | ok, hits=2 | bug-memory 命中 2 条 |
| review_trigger_rate（跨模型） | **0/72** | socai-call（dsh 后端）10+ 次尝试全部超时零输出 → 100% 回落自审 |

## 2. 产出质量画像

- 53 commits，每批独立 commit + `Test-Cmd`/`E2E` trailer + Scale/Test/Spec 治理字段。
- blocker 类型分布（review 逮住的 25 个）按严重度：
  - **提权/安全 ×3**：crew-sitectl gc symlink root rm -rf（+TOCTOU 残留）、build.log StandardOutput symlink 写任意 root 文件、hosts 助手越界删用户行
  - **数据丢失/不可逆 ×3**：软删项目结构性 404 → 永远无法硬删；BFF 并发发布同端口**跨项目内容串台**；并发换版 DELETE 谎报
  - **功能死路 ×4**：proxy_pass 打错端口绕过 socket activation（站点永不在线）；migrate 生产路径恒 22（sudo env_reset）；索引页恒 404；crt 下载 403
  - **语义/验收 ×15**：假空态无确认替换线上、I1/I9 symlink 分叉、J9 字面冲突、tag→sha 不钉构建输入等
- 结论：**reviewer（opus）+ fixer 循环是质量的主要来源**，executor 首提无一例外带缺陷（见 §4）。

## 3. 时间浪费热点（优化最大空间）

1. **跨模型 review 全灭 = ~100min 纯等待**：`socai-call diff-review`（dsh 后端）10+ 次调用全部「5–10 分钟零输出超时 → 回落会话模型自审」。reviewer 每轮先等 dsh 再自审，17.5h 里约 6% 是死等。
2. **verify 全量重跑**：每轮 fixer 后 verify 重跑全部 gate + test_cmd（大仓 vitest ~10s/次，72 轮 verify ≈ 12min 纯测试，可接受但增量空间存在）。
3. **executor 冷启动 + 开工仪式**：每 spawn 读 prompt/repo-notes/init.sh（pnpm install 幂等检查 ~30s/次 × 50 次 spawn）。
4. **plan 层返工**：initializer 白名单/spec_sync 配错引发的 verify→编排者 jq 修 plan→re-verify 循环 8 次（每次 ~3min 编排者 token + 一轮 verify）。

## 4. gate 失败画像（24 次失败全归因）

| gate | 次数 | 归因分类 |
|---|---|---|
| test_gate | 13 | ① 注释/文档字面踩 skip 正则 ×3（`it.skip`、`test.skipped`、`describe.skipIf` 出现在注释里）② 新增 integration 文件用 skipIf（runIf 才是正解）③ gate 盲区：check-*.sh 被当 impl revert → 恒假先行；纯测试批无可 revert impl；`specs/*.spec.md` 被当 impl ④ executor 真缺陷（假先行、WEAK）×2 |
| file_whitelist | 8 | **全部是 initializer 白名单预估不足**，零 executor 越界：integration 测试文件、governance 强制面（route-registry 冻结清单 / colocated spec / ratchet baseline）、共享 util、spec 路径笔误（写 console 实际 bff）、b7-2 白名单整批配错（只配 2 文件实际 9 文件）|
| spec_sync | 1 | initializer 把 plans/ 路径写进 spec_sync.specs，gate 只认 specs/ 前缀 → executor 侧结构性无解（tamper 对照锁死两份 JSON）|
| E2E_MISSING | 2 | e2e_cmd 被声明但缺环境变量（CREW_WORKSPACE_ROOT）/ 需起栈；gate 无法区分「能跑没跑」与「跑不了」|

## 5. 工具缺陷账（本次已修 4 处 + 未修清单）

已修（commit eb1fc62 / 7c107d4 / 本次 run 内）：
1. `countFixerEvents` 加 feature 过滤——cap 从 run 级改 per-batch（run 级让 b2a-1 一上来就 STOP 假阳性）
2. `is_test_file` 补 `check-*.sh` / `*_check.sh`——bash 契约检查脚本被当 impl revert → 恒假先行
3. 纯测试批（changed 全 test 文件）FAIL_TO_PASS → WEAK_VERIFY 放行
4. `is_code_file`——specs/*.md 治理文档不算 impl revert 对象

未修（建议排期）：
5. **skip 正则咬注释字面**：`grep -E '^\+'` 不排除注释行。建议：正则加行首 `//`、`#`、`*` 排除，或 skip 检测只对 `*.test.*` / `*.spec.*` 文件生效
6. **verdict 文件优先级陷阱**：`--verdict-file` > `--verdict-json`，复审后必须手动 cp final verdict 进主文件，否则吃到旧 CONCERNS（本次编排者两次踩坑，其中一次手动喂 verdict 被迫补救重审）
7. **carry 是自由文本**：progress.md 里 `- [ ]`/`[~]` 手写行，finish 的 I4 守卫靠 regex——跨批 carry（10 条 open）没有结构化账本，sweep entry 要人肉汇总

## 6. 流程摩擦（编排者/初始化层）

| # | 问题 | 实证 | 频次 |
|---|---|---|---|
| P1 | initializer 白名单/spec_sync 预估系统性不足 | §4 file_whitelist 8 次 + spec_sync 1 次，全是 plan 修订返工 | 9 次 |
| P2 | executor 回执谎报（「白名单外文件已改」实际没改）| b6-3 置灰断言，reviewer 逮住 | 1 次（抽核覆盖率低，实际未知）|
| P3 | 主 checkout 被用户中途占用 | executor 自主开 worktree 续命（分支共享无损），编排被迫迁移 `.socai/` + cwd | 1 次 |
| P4 | 跨批缺口无人认领 | 模板缺 public/（B3↔b2b）真构建必 die 20；tag→sha 不钉构建输入——各自批都「按 spec 落」，spec 层缺口漂到 carry | 2+ |
| P5 | orchestration 与 plans/spec 双 SSOT 漂移 | spec 04a 未列 proxy_set_header、04b poll 语义与 gateway 实现矛盾、08 鉴权 401/403——executor 面临「spec 字面 vs 上游红线」时需要编排者裁定 | 4 次 |
| P6 | 大批 fixer 预算耗尽 vs 残留 concern | b6-3 烧 6 次 fixer（gate 折腾 4 + review 2），catch 哨兵测试钉留给 carry——「预算尽但代码已对，只差钉子」形态无法收口 | 2 批 |

## 7. 优化建议（按 ROI 排序）

### P0（直接影响正确性/省 1h+）
1. **initializer 白名单自动补全**：governance 强制面是**机械可推导**的——route 新增 → route-registry 两文件；schema 新增 → colocated test；spec md 改动 → 同 commit spec 同步。做成 initializer checklist 或 validator 警告（「检测到 entry 触碰 app/api/** 但白名单未含 registry」）。预估消除 §4 里 8 次 whitelist 返工。
2. **skip 正则排除注释行**：一行改动消 3 次假失败（§4 ①）。
3. **spec_sync 口径统一进 validator**：entry 模板层定死「plans/ 计划 spec 用 exempt，specs/ 正式 spec 用 specs 路径」——让 initializer 产物第一次就对。
4. **dsh/socai-call 健康探测**：run 开工时探测一次 dsh 后端（10s timeout 心跳），挂则全程标记 THEATER_RISK 并跳过 socai-call（省 ~100min 死等），而不是每轮 review 先等 5–10min。

### P1（编排效率/审计）
5. **verdict final 机制**：review-done 支持自动发现 `.review/<id>-final.json`（fixer 后复审轮的落盘约定），或 `--verdict-final` 旗标——消灭「手动 cp 主 verdict 文件」这个易错动作。
6. **carry.jsonl 结构化**：review-done 时把 concern disposition 写结构化账本（feature/concern_id/severity/disposition/target_batch），finish 自动生成 sweep entry 草稿（含 `[ ]` 清零承诺）。本次 58 条 carry 全靠 progress.md 自由文本 + 人肉汇总。
7. **executor 回执机械抽核**：socai-batch 加 `audit --feature <id>`——比对 executor 回报的「改动文件清单」与 `git diff --name-only` 实际（b6-3 谎报形态一键逮住）。
8. **e2e_cmd 可跑性分级**：entry schema 加 `e2e_env: local|stack|lab|runbook`——E2E_MISSING gate 按分级豁免（runbook 级不要求 E2E: pass，要求 runbook 路径存在）。本次 b6-3 为一个 trailer 折腾两轮。
9. **plan-revise 子命令**：本次 14 次「jq 改两份 JSON + 重派生 orig + validator」全手拼——一个 `socai-batch plan-revise --feature X --whitelist +file` 封装（自动同步 orig、validator、runlog event）。

### P2（长线）
10. **批复杂度自适应预算**：b6-3 烧 6 次 fixer——按批 diff 规模/文件数动态调 cap（3→5），或 fixer 轮拆「gate 修复」与「review 修复」两类独立计数（本次两者混计造成假耗尽感）。
11. **跨批缺口登记协议**：executor 披露的跨批缺陷（模板缺 public/）强制进 carry.jsonl 并标 `cross_batch: true`，plan-next 时注入后续相关批的 prompt（本次靠编排者人肉传递给 b9/b10）。
12. **WEAK_VERIFY 标记进 review prompt**：纯测试批的 verdict prompt 自动加「该批无 FAIL_TO_PASS 保护，按测试造假=blocker 标准审」——本次靠编排者手写进 prompt。
13. **review 轮次收益观测**：37 轮 review 中第二轮之后（fix 复审/三审）的平均 blocker 数 →0，但 nit/concern 仍产出一堆 carry——delta 审查（只验 fix 点）已经在做，可再收窄：复审 prompt 模板内置「不得重开全面审」硬约束（本次靠 prompt 纪律）。

## 8. 值得保留的机制（本次跑通的关键）

- **编排者零触碰源码**：22 批、53 commit、context 全程未渗漏源码 diff——跨窗口续跑无损（本次实际经历 context 压缩 + 用户中断验收，全部状态从 progress.md/feature_list/run-log 恢复）。
- **opponent-grade reviewer prompt**：要求运行时证据（沙箱 PoC/容器实证/变异重放）而非静态推断——25 个 blocker 里至少 8 个是「reviewer 自己写 PoC 复现」逮住的，静态阅读抓不到。
- **twin-gate（test_gate FAIL_TO_PASS + tamper 对照）**：篡改 feature_list 的路径被完全封死，executor 只能在白名单内工作。
- **repo-notes 知识滚动**：executor 之间的坑传递（runIf 形态、fs import 形态、mock 陷阱「卅三犯」）零重复踩坑——比 bug-memory 命中更有效的是前批 executor 主动追加。

---
*数据源：`~/.local/share/socai/logs/runs/20261202T075154Z-site-publish.jsonl`（151 事件）、`socai-batch report`、crew 仓 `.socai/site-publish/progress.md`（carry 账本）、`.review/*.json`（37 份 verdict）。*
