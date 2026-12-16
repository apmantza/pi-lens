---
section: Fixed
audience: user
area: runners
---

- **A linter report holding a record without its required fields no longer reads as clean.** A JSON report whose records missed the fields a finding is built from (sqlfluff's wrapper error, swiftlint's `[{rule_id}]`, ktlint's `[{}]`, a vale or oxlint record with no message) parsed to no finding and read as a clean file. Each such report now reads as not fully checked. A record of that kind no longer becomes a finding with a made-up message (actionlint) or crashes the run (eslint). Real tool output reads as before. (refs #6216)
