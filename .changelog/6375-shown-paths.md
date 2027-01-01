---
section: Fixed
audience: user
area: tools
---

- **Some tool messages now show a path you can open.** The MCP
  analyze result and `lens_diagnostic_mark` named a file outside the project
  with `../` steps, and now give its full path. A file inside the project that
  the mark tool or a full diagnostics scan named in full is now shown from the
  project folder. (refs #6375)
