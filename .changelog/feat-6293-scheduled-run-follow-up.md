---
section: Changed
audience: internal
---

- **A red scheduled run of CodeQL, lifecycle-smoke, osv-scan, parser-smoke or sonar-coverage now opens one follow-up issue.** The notifier that already watched install-smoke and Grammar health lists them, files each tracker `area:tests,priority:p2`, comments on later red runs and closes it on the next green one. A governance test lists every workflow with a `schedule:` trigger and reds when one has no follow-up and no stated exemption. (refs #6293)
