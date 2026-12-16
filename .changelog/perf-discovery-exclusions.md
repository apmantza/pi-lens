---
section: Changed
audience: user
area: tools
---

- **Workspace diagnostics and graph builds find files faster in large Git repositories.** Cold file discovery in a checkout with about 80,000 tracked files dropped from roughly 830 ms to 240 ms. The diagnostic mark store now notices a permission change within one timestamp tick.
