---
section: Fixed
audience: user
area: runners
---

- **A linter report holding a record without its required fields no longer reads as clean.** A JSON report whose records missed the fields a finding is built from (sqlfluff's wrapper error, swiftlint's `[{rule_id}]`, ktlint's `[{}]`, a vale or oxlint record with no message) parsed to no finding and read as a clean file. Each such report now reads as not fully checked. A record of that kind no longer becomes a finding with a made-up message (actionlint) or crashes the run (eslint). Real tool output reads as before, except that sqlfluff 3+ findings now sit on their own line (they all read as line 1) and a typos typo in a file's name reads at line 1. (refs #6216)
