---
section: Changed
audience: user
area: host
---

- **The Claude Code edit hook now answers sooner when no warm server runs.** Each edit then starts a new process, and that process compiled each shipped tree-sitter rule twice. It now compiles them once, which cut the hook from 498 to 355 ms on a small Ruby file, 774 to 726 ms on Python and 865 to 829 ms on TypeScript. Rules from your project or your user folder are still checked one by one. (refs #5260)
