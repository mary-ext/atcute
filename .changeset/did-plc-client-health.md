---
'@atcute/did-plc': major
---

replace `PlcClient#ping()` with `health()`, which returns the directory's version and throws if it's
unhealthy or unreachable

```ts
// before
const ok = await client.ping();

// after
const { version } = await client.health();
```
