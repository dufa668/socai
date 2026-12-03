import test from 'node:test';
import assert from 'node:assert/strict';

// 旧例曾用 it.skip('legacy') 与 test.skipped 字面——注释行不得触发 skip gate（复盘 2026-12-02 §4-①）
// describe.skipIf 也是注释里的历史名词，不是真 skip。

test('base', () => {
  assert.ok(true);
});
