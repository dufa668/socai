diff 审核：fake-base..fake-head

- 严重 bug：❌ src/x.ts:1 崩溃

```socai-verdict
{"verdict": "CONCERNS", "blocker": [{"id": "b1", "severity": "crash",}
```

围栏里是截断的坏 JSON——parser 应 ok:false，不得半猜。
