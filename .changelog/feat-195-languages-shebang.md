---
section: Added
audience: user
area: config
---

- **Extensionless scripts follow your `languages` settings too.** A file with no extension that pi-lens cannot place by name, such as `bin/deploy`, now takes its language from its first line (`#!/usr/bin/env python3` is `python`, `#!/bin/zsh` is `zsh`), so the `languages` entry for that language applies to it. A file with an extension never uses its first line for this. See "First lines that set a language" in `docs/languages.md`. (refs #195)
