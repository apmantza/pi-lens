---
section: Changed
audience: internal
area: config
---

- **The model check uses five shards and skips two files it never reads.** A change to only `formal/coverage-map.json` or `formal/switch-pins.json` no longer starts it, and each shard is capped at 13 minutes. (refs #5182)
