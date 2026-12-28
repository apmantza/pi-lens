---
section: Fixed
audience: user
area: runners
---

- **taplo and htmlhint check files with brackets in their name.** A name such as `[id].toml` or `{a,b}.html` matched nothing and read clean, and `taplo fmt` left the file alone. When a taplo config still excludes such a file, the run now reports a skip. (refs #6558)
