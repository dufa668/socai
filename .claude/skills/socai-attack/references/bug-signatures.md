# Bug 签名速查（项目自填）

按项目/模块分章追加。每条：**症状 → 根因 → 验证手段**。审核时遇到匹配症状直接定位根因，
不必从头排查。这是项目专属的累积资产——每修一个难定位的 bug，就回填一条。

## 模板

```
## <项目 / 模块 / commit>

| 症状 | 根因 | 验证手段 |
|------|------|----------|
| <现象：报错/行为异常/性能问题> | <真实根因，非症状> | <怎么验证根因已消：命令/用例/检查> |
```

## 收录标准

- **难定位的**才收（一眼能看出的不收）。
- 写**根因**不写症状（"SSE 进程崩"是症状，"`enqueue` 未 guard 客户端断开"是根因）。
- 验证手段要**可复现**（一条命令 / 一个用例），不是"看着对了"。

<!-- 项目自填：在下方追加自己的 bug 签名表。 -->

## desktop-lexi / tauri

| 症状 | 根因 | 验证手段 |
|------|------|----------|
| 菜单缺 App/Edit 系统键位，⌘Q 等失效 | `set_menu` 须整表换；只挂 File 子集不够 | 真机点菜单 / 查 menu 表是否含 App+Edit；本阶段仅 prompt 签名弱补 |
| 选文件/目录时窗挂死 | rfd/dialog 不可在主线程 blocking pick | 查 handler 是否把 pick 丢到非阻塞路径；本阶段仅签名弱补 |
| JS `invoke('X')` 与 Rust `fn Y` 对不上，测还绿 | Tauri command 名须两端全等；目标仓自测可包庇 | SoCai `check-source-contract.sh` kind=tauri-command |

## socai / protocol

| 症状 | 根因 | 验证手段 |
|------|------|----------|
| 脏树 `/socai auto` 收尾把无关 WIP squash 灌进 main | 开工未钉 baseline / merge target，默认 squash 回 main 且 auto 旧语义「高风险才 pause」 | `node --test test-fixtures/protocol-baseline.test.mjs`；progress.md 须有 `baseline=` + `merge=` |

## lexi-sites / obs-db-exporters

| 症状 | 根因 | 验证手段 |
|------|------|----------|
| 自定义指标整个消失（Grafana/消费方 No data），exporter 默认指标正常 | postgres-exporter 自定义查询 label 集合在结果集中不唯一（pg_stat_statements 主键 (userid,dbid,queryid)，只选 queryid 跨库必撞），client_golang 判重丢弃**整条 collector** | `curl :9187/metrics \| grep <metric>` 为 0 行 + `docker logs <exporter> \| grep -i duplicate`；对照 `SELECT count(*) FROM (SELECT queryid FROM pg_stat_statements GROUP BY 1 HAVING count(*)>1)` |
| 按 PR 正文 scp 部署 exporter 配置失败/落错地方 | 部署位置权威源是文件头注释+README（`/data/obs-db-exporters/`），PR 正文手写命令可能过时（如 `/opt/`） | `ls -d /data/obs-db-exporters`；以 git 内文件头为准，不信任 PR 正文 |
| big-1 活体验证时 curl 打印 `Enter host password for user '<base64串>'` 后空响应，凭据疑似泄露 | `LEXI_OPS_BASIC` 存的是**裸 base64**（`Authorization: Basic` 头专用），塞给 `curl -u` 被当 username-only，curl 回显该串并等密码 | 一律 `-H "Authorization: Basic $LEXI_OPS_BASIC"` + `-k`（网关内网 CA）；若已回显立即轮换（big-1 `.env.local` 与 `/home/lexi/lexi-test/agent.env.local` 两处，KEY-MATRIX 同步义务） |

## crew / packages/common 数据库迁移

| 症状 | 根因 | 验证手段 |
|------|------|----------|
| 新迁移登记后，上一条迁移的 journal 测试 `findIndex` 返回 -1 | 用「上一条目整块」做字符串替换 marker，把上一条吞了；entries 总数不变容易误判为没丢 | `journal.entries` 数 = 旧数 + 1、idx 连续、上一条迁移自带的 journal 测试绿 |
| `drizzle-kit generate` 报 `Interactive prompts require a TTY terminal` | `drizzle/meta` 只有 0001 快照，手写迁移不维护快照；generate 对比陈旧快照触发重命名交互 | 仓内惯例：手写 `NNNN_*.sql` + 登记 `_journal.json`；迁移后新库与开发库列集合 diff 为空 |
| `db:migrate` 报缺少 `CREW_POSTGRESQL_URL`，或连 5432 认证失败 | migrator fail-closed 不读 .env；开发库端口映射是 15432（AGENTS.md 写的 5432 已过时） | `CREW_POSTGRESQL_URL=postgresql://crew:crew@127.0.0.1:15432/crew pnpm --filter @crew/common db:migrate` |
| lt skill 的白名单/spec-sync gate 在 commit 后全空转或误报 | gate 默认比对未提交 diff；批次 spec 白名单带 `crew/` 前缀（lexi 时代遗留）与仓内相对路径对不上 | `LT_DIFF_BASE=HEAD~1 bash check-*.sh <spec>`；spec 白名单去掉 `crew/` 前缀 |
| 一致性断言运行时报 `Cannot read properties of undefined (reading 'map')`，看似「变异被抓住」 | drizzle-orm 0.44.7 的 `getTableConfig()` 返回字段叫 **`checks`**，没有 `checkConstraints`；TypeError 让测试变红，被误读成断言生效 | 看变红原因是 `AssertionError` 还是 `TypeError`；只有前者算抓住 |
| 变异测试还原后，修复前刚补的代码消失了 | `git checkout -- <file>` 从**暂存区**还原；`git add` 之后才做的修改会被抹掉 | 变异前 `cp` 备份、变异后 `cp` 还原；还原后用 `grep` 确认被变异的代码还在 |
| 批量跑测试「什么都没输出」像通过；并行命令里相对路径集体报 No such file | zsh 不对未加引号的 `$VAR` 做分词（vitest 收到单个带空格的路径）；并行工具调用共享 cwd，一条里的 `cd` 会带偏同批其它命令 | 测试文件逐个显式传参并打印 `Tests N passed`；命令一律用绝对路径 |
| 批量 curl 脚本全部 401（登录成功后），疑似鉴权 bug | 同上 zsh 分词：`C='-b cookies.txt'` 展开成单个参数传给 curl，cookie 没带上；后续直接写 `-b` 的调用全部正常 | 登录后先打一个带 cookie 的既有 API 做对照（200 vs 401 定位在 cookie 层还是路由层）；curl 参数不用变量展开 |
| vitest 用例间 mock 行为泄漏（前一用例的 `mockResolvedValueOnce` 在后一用例生效） | `vi.clearAllMocks()` 只清 calls/results，**不清 Once 队列与 implementation**；`vi.resetAllMocks()` 才全清 | beforeEach 用 `resetAllMocks()` + 重设基础 implementation；用例内多个请求逐个补 Once mock |
| 附加写入「成功不报错但行不存在」（如建项目时的创建者成员行） | 写入点在依赖行落库之前（provider.create 成功 ≠ projects DB 行已写），FK 违规被 try/catch 吞成 warn | 直接搜服务日志的 warn（`creator member row skipped`）；真实建一次项目 + psql 查行，是唯一能抓住的手段 |
| db-helpers `updateOne/selectOne` 用 null 作条件查不到行 | 条件生成 `WHERE col = NULL`（恒假），需要 `col IS NULL` | 用 rawQuery 手写 SQL + RETURNING；单测 mock 会掩盖此问题，必须运行时验证撤销/软删类端点 |
| 单测 mock rawQuery 全绿，真实端点 500（07 review 实抓：POST threads `column "user_id" does not exist`） | 手写 SQL 列名/表结构凭记忆写错（project_members 列是 `subject` 不是 user_id），mock 掩盖 SQL 正确性；e2e `waitForRequest` 只证明请求发出，抓不到 5xx | bff 测试对 rawQuery SQL 做**形态断言**（列名/兜底子串）；e2e 用 `waitForResponse` 断言状态码；新表 SQL 先 `psql \d <table>` 核对列名 |
