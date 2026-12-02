diff 审核：fake-base..fake-head

- 严重 bug：❌ src/auth.ts:42 — session token 未校验过期即放行
- 测试覆盖：❌ 改了过期分支却没加测试

```socai-verdict
{
  "verdict": "CONCERNS",
  "blocker": [
    { "id": "b1", "severity": "crash", "file": "src/auth.ts", "line": 42, "title": "token 未校验过期直接放行" }
  ],
  "concern": [
    { "id": "c1", "severity": "acceptance", "file": "test/auth.test.mjs", "line": 8, "title": "缺过期分支测试" }
  ],
  "nit": []
}
```
