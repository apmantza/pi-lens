---
section: Fixed
audience: user
area: lsp
---

- **Language servers now hear of changed files they asked to watch.** After an edit to `a.ts`, the Svelte server is told before it is asked about a component that imports it, and `.svelte` importers are now checked too. A server that watches every file is still told only of its own file types. (refs #6706)
