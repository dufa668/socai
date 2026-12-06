# Gate：防越狱 / 防架构烂

接进 pre-commit 后任何走 git 的 AI 都越不过；未装 hook 则手动跑、review 再跑。

## Gate 一览

| 脚本 | 何时跑 | 拦什么 |
|------|--------|--------|
| `check-file-whitelist.sh` | commit 前+指针 | 动白名单外文件 |
| `check-test-gate.sh` | commit 前+指针 | 先行 test 未绿/新增 skip |
| `check-hack-count.sh` | commit 前 | hack 升且未登记债清单 |
| `check-invariant.sh` | commit 前 + review | 跨层 import 违反 |
| `check-contract-change.sh` | commit 前 | 改契约目录未跑契约 test |
| `check-spec-sync.sh` | commit 前+指针 | 改行为未同步 spec；N/A 需独占行 `spec-sync: exempt=<token>` |
| `check-runtime.sh` | verify 步 | 行为类缺 RUNTIME_VERIFY/弱命令/DOM 断言失败 |
| `pre-commit.sh` | 每次 commit | 上列自动编排 |

## 白名单自动豁免

| 豁免 | 条件 |
|------|------|
| 同茎测试 `foo.test.*`/`foo.spec.*` | 白名单含同茎源 `foo.<ext>` |
| `Cargo.lock` 等锁文件 | 白名单命中 `Cargo.toml` / `package.json` |
| `plans/**`、`.socai/**` | 编排治理文档，无条件豁免 |

白名单外业务源码仍拒。

## FAIL_TO_PASS Rust

- 禁 `cd <crate> && cargo test`：一律 `cargo test --manifest-path <crate>/Cargo.toml`，违者非 0。
- orphan 新测须被观察到没过：revert 后旧测仍绿、新测名消失 → 逐条 `cargo test <name> -- --exact` 需非 0；0 匹配且 exit 0 → 恢复 `mod` 接线需 compile-fail。JS/TS 假先行仍拒。

## 装一次

`bash <本 skill 路径>/references/gates/install-pre-commit.sh`。装后 commit 跑 hack-count + invariant + contract-change；写 `.lt-current` 指针（spec+test）再触发白名单 + 先行 test + spec-sync。紧急绕过 `--no-verify`。

## 项目化

`check-invariant.sh` 默认无内置规则：在「项目专属静态 invariant」区加 `check_no_import`/自定义命令。`BEHAVIOR_PATHS`=行为源码目录；`CONTRACT_DIR`=契约目录。
