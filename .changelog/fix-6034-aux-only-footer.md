---
section: Fixed
audience: user
area: lsp
---

- **An incomplete check no longer replaces the footer or retires a blocker.** When one language server timed out, had not published yet or was still loading, `lsp_diagnostics` wrote what the others reported over the footer and retired the blocker the silent server had raised, so a second server's still-valid error vanished. Such a check now only adds its findings to the footer and retires nothing, and a directory scan counts the file as unconfirmed. The error a server that did answer has fixed stays until the next complete check. A finding whose message changed shows beside its old row until then, or until the next edit. A complete check replaces the footer as before, a file kind with no language server is unchanged, and a read nothing answered still writes nothing. (refs #6034)
