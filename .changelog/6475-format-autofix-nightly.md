---
section: Changed
audience: internal
area: tools
---

- **The nightly's format and autofix rows now prove something.** Most format fixtures chose no formatter, so pi-lens left the file alone and 24 of 37 rows skipped while the job stayed green. Each fixture now carries the lockfile, config or marker its tool asks for, two rows check that pi-lens leaves an unchosen file alone, and a skip with no declared reason fails. `scripts/local-nightly.mjs --formatters=all` and `--autofix=all` run the same rows locally. (refs #6475)
