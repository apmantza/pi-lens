---
section: Added
audience: user
area: config
---

- **Choose the language server, linters, formatter, and autofix tools for a language yourself.** A new opt-in `languages` setting in `~/.pi-lens/config.json` or a project `.pi-lens.json` takes a language name (`typescript`, `python`, `zsh`) and any of `lsp: { server, enabled }`, `lint: { tools, mode, enabled }`, `format: { formatter, enabled }`, and `autofix: { tools, enabled }`. A language you do not list, and any setting you leave out, keeps the automatic choice. In the global file a tool choice is a default that steps aside where a project has its own tool config (such as `.prettierrc` or `eslint.config.js`); `"apply": "always"` makes it apply anyway, and `"enabled": false` always applies. `files` patterns put files such as `.zshrc` under a language, and the entry from the nearer config file wins when two match. `effective_config` shows which entry applied to a file and why. See `docs/languages.md`. (refs #195, #5840)
