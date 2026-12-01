---
section: Added
audience: user
area: config
---

- **Extensionless scripts take their language from their first line.** A file with no extension that pi-lens cannot place by name, such as `bin/deploy`, now takes its language from its first line (`#!/usr/bin/env python3` is `python`, `#!/bin/zsh` is `zsh`). The `lsp` and `format` settings for that language apply to it; linters, autofix and the clean verdict do not yet. A file with an extension never uses its first line for this. See "First lines that set a language" in `docs/languages.md`. (refs #195)
