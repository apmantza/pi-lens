---
section: Changed
audience: user
area: config
---

- **Three MCP developer tools are now off by default.** `pilens_health`,
  `pilens_latency` and `pilens_rebuild` are no longer listed. Set
  `tools.health.enabled`, `tools.latency.enabled` or `tools.rebuild.enabled` to
  `true` to get one back (`pilens_rebuild` only in a source checkout). Stale
  review-graph notes now name what refreshes the graph. (refs #4835)
