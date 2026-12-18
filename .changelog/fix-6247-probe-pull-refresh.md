---
section: Fixed
audience: internal
---

- **Conformance probe pulls after changes and watched events.** On a server that declared pull diagnostics, the probe answers workspace/diagnostic/refresh with a textDocument/diagnostic repull and sends a pull after each document change and watched-file event, so the matrix judges pull evidence instead of an unmeasured push silence. (refs #6247)
