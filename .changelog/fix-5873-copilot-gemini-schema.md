---
section: Fixed
audience: user
area: host
---

- **GitHub Copilot Gemini models now work with pi-lens loaded.** Every request
  with `lsp_navigation` active failed with `400 invalid_request_body`, because
  `commandArguments` listed its item types as an array. The items are now
  unconstrained and accept the same values. (refs #5873)
