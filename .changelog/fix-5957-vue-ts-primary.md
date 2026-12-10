---
section: Fixed
audience: user
area: lsp
---

- **Vue components now receive TypeScript diagnostics through the Vue plugin.** Classic TypeScript checks Vue files when project code is permitted and the plugin is available. Native TypeScript declines Vue files so an unanswered check stays inconclusive. Plugins you list under `serverOverrides.typescript` stay loaded beside the Vue plugin. (refs #5957)
