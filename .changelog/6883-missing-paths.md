---
section: Fixed
audience: user
area: tools
---

- **A path that does not exist is no longer answered as "no matches".** The ast-grep tools, `symbol_search`, `read_symbol`, `read_enclosing`, `module_report`, `lens_diagnostics` (every mode) and `lsp_navigation` now say the path was not found on disk. An ast-grep replace with `apply: true` writes nothing while a named path is missing. (refs #6883)
