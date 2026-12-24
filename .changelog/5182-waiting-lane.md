---
section: Changed
audience: internal
area: config
---

- **Test files that mostly wait run three at a time.** 39 files that use at most half a core moved from the serialized lanes to a `waiting` project, and the Unit suite is split into seven shards with fresh weights. A new test file is planned at its own project's typical time. (refs #5182)
