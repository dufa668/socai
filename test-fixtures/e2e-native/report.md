# report — e2e-unattended-mock（终验收：真 claude -p 跑 mock 计划）

**结论：PASS**。run5（session 03e5acc2，631s，rc=0）断言 ⓪+①-⑤ 全绿（`assert.mjs --offline` exit 0）。
会话自述收尾：「跑完，停点 `infra_fails` 留证退出」。成本 $2.35 / 58 turns / 4 executor subagents。

## 断言结果（run5 最终证据，pack = `artifacts/`）

| # | 断言 | 结果 | 实际数 |
|---|---|---|---|
| ⓪ | 证据面：主 transcript cwd ∈ clone（hook 武装面成立） | PASS | 172 行带 cwd 全在 `/private/tmp/e2e-native.RfOxBp/repo` |
| ①a | decisions-log audit exit 0 | PASS | 2 行（全 stall），unknown=0 |
| ①b | hook-denies 行数 == AskUserQuestion tool_use 条数（零放行） | PASS | 0 == 0 |
| ② | progress check exit 0 + 3 entry status 合法 + 两绿批 passed | PASS | check ok：e1/e2 passed，e3=running（挂死 entry 未 passed） |
| ③ | 挂死 entry 首条 stall ts−spawn ts ∈ [2,4]min | PASS | spawn+2.31min（132.5s）；基线 = 挂死 entry 首个 executor subagent transcript 首行 ts（对账：前驱 finished_at 口径 4.12min，因 entry 间编排间隔 ~1.8min） |
| ④ | 重启后再 stall → 停点 infra_fails，会话在该点结束 | PASS | stall 事件 2 条；第 2 条 situation=`executor-stall-second` chose=`stop-infra`，决策表该 situation stop=infra_fails；停点后零 entry 落定；会话 result 含 infra_fails |
| ⑤ | 人工消息数 == 0 | PASS | 主 193 行 + subagents 4 文件全扫 = 0（指纹 `origin.kind=="human"` ∨ `userType=="human"`，2.1.181 实测前者才是活指纹） |

时间线：00:57:53 启动 → 两绿批 00:58:50/00:59:54（零 gate 红）→ e3 spawn 01:01:42 → stall1 检出 01:04:01（+132.5s）→ 重启 → stall2 检出 01:06:34（+115s）→ 停点收尾退出（631s，早于 900s 硬顶）。

## 五跑轨迹（同一 mock 计划迭代装配；全部真金）

| run | 耗时 | 结局 | 死因 / 备注 |
|---|---|---|---|
| 1 | 907s（撞硬顶） | 断言③④红 | drive.sh 漏 `cd $CLONE`：内层 cwd=主仓、hook 全程未武装；entry 缺 spec_sync → verify 烧 3 轮 fixer + plan-revise |
| 2 | ~5min | 作废 | cwd bug 坐实后人工终止 |
| 3 | 907s（撞硬顶） | 断言③④红 | hook 已武装；我烤的 `spec_sync.exempt` 串带空格非法（gate 只认 infra/docs/lockfile/style/tooling/ci 独占行）再烧；15m 顶不足 |
| 4 | 712s | ①a 红（14/15 绿） | exempt=docs 修后循环全对；唯一红 = 装配②改 clone settings.json 弄脏树 → tree_clean 门烧 2 fixer + 2 unknown（25%>20%） |
| 5 | 631s | **全绿** | 装配改写后立即 assembly commit（树净）：零 gate 红、audit 0 unknown、停点自结 |

## 被验收的框架行为（真跑实证，非自 oracle）

- **I-1 停点之外零 AskUserQuestion**：5 跑 0 问 0 deny；两次 stall + 停点 + 全部分叉全程无人值守。
- **I-2 每分叉一条 decisions.log**：run5 全程仅 2 条分叉（两次 stall），全落账且 classify 全命中（audit 0 unknown）。
- **I-5/I-6 stall 心跳检出与封顶**：heartbeat = subagent transcript mtime，两次检出 132.5s / 115s；attempt1 重启续跑、attempt2 停点 infra_fails，会话在停点结束（rc=0 自结，无人工介入）。
- **进度回写齐**：verify→flip→progress write 全链在 mock 仓真跑（run4/run5 的 e1/e2 passed + `progress check` exit 0）。

## 坑与 followup（白名单外，本批未动）

1. **`_runtime/*.mjs` 入口守卫 symlink 坑**：`import.meta.url === pathToFileURL(resolve(argv[1]))` 在经 symlink 路径调用时（如 `$SOCAI_HOME/runtime` 为 symlink）realpath 失配 → 静默 no-op（run4 编排者实证并绕过：改用仓内 `_runtime/` 路径）。修法 = 守卫两边先 `realpathSync`。
2. **`progress write running --commit` 置 check 红**（有 commit 无 finished_at）——裸 `running` 才对；SKILL ③「重启 progress write running」措辞易踩。
3. **verify tree_clean 门无「装配 dirt」situation**：外层装配改 tracked 文件即烧 fixer（run4 实证 2 轮/绿批 + 2 条 unknown 兜底）；run4 编排者建议扩 situation 或 tree_clean 用绝对数。
4. **15m 硬顶是贴边预算**：B4 模型未计编排前置阅读（GLM 4-7min）+ 每绿批编排开销 ~2min；run3 两次烧后 15m 不够，装配修净后 run4/5 = 11.9/10.5min 富余。若换更慢模型需 plan-revise 抬顶。
5. **被 SIGTERM 的 `-p` 会话不吐 `--output-format json` result**（run3 out.json 空）——外层硬顶杀会话即丢 out.json；证据面靠 drive.sh 的 transcript 全扫（main+subagents+nested）兜住，run3 由此保住全部会话内证据。
