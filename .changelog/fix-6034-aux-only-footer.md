---
section: Fixed
audience: user
area: lsp
---

- **An unanswered language server no longer lets scanner rows replace its footer rows.** When the language server timed out, had not published yet or was still loading, `lsp_diagnostics` wrote the scanners' findings over the footer and retired the blocker that server had raised. It now shows those findings in its own output only, as it already did for a failed TypeScript sync. A row the language server itself published still counts, a file kind with no language server is unchanged, and a directory scan counts such a file as unconfirmed. (refs #6034)
