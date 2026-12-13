---
section: Fixed
audience: user
area: runners
---

- **A cold first tool probe now gets a first-use budget instead of skipping the tool.** On a cold host the first version probe or toolchain scan can outlast the warm budget, so an installed tool such as helm or go-vet was skipped on the first edit of a session. The first probe of each tool now runs under a stated budget the edit wall can wait for, and warm checks, missing tools and explicit timeouts are unchanged. (refs #6118)