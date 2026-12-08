/**
 * socai-backends — 兼容 shim（wave4 ① 起，退役中）。实现已整体迁至 socai-routing.mjs
 * （socai-call 的载体，B3 断链修复）；本文件只剩 `export *` 回传，供尚未迁移的旧 import 不断链：
 *   - socai-batch.mjs（runAgent/backendFamily）→ wave4 ② 删 run 循环时去掉；
 *   - socai.test.mjs / test-fixtures/socai-batch.test.mjs（backends.* 符号钉）→ ② 的白名单迁移；
 *   - scripts/ablation-judge.mjs（runAgent/resolveRouting）→ 无任何批次白名单它，计划缺口，须 plan-revise。
 * 四处迁完即删本文件（回滚/追溯：wave4 ① routing-extract-and-backends-retire）。
 */
export * from './socai-routing.mjs';
