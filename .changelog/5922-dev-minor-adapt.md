---
section: Fixed
audience: internal
---

- Kept the dev-minor dependency bump (oxlint 1.96.0, oxfmt 0.81.0, oxc-parser 0.161.0, knip 6.51.1, biome 2.6.10, marked 18.4.0, pi-coding-agent and pi-tui 1.8.0) green: adapted the oxlint `--fix` fixture to oxc #30349's script-scope `no-var` exclusion, dropped three redundant `length > 0` guards `unicorn/no-useless-length-check` now flags, four unused exported client types knip 6.51.1 now reports, the pi 1.8.0 `appendUsage` host action in the tier-1 double, and two `if (!(...))` rewraps oxfmt 0.81.0 makes.
