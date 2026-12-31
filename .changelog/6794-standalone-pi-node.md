---
section: Fixed
audience: user
area: runners
---

- **pi's standalone binary can check Markdown and stylesheets again.** Before, pi-lens
  started its Node scripts with pi itself, which hung until the timeout and then
  blocked commits. It now uses the `node` on your PATH, and says so when there
  is none. Language servers and the MCP fresh analysis use the same rule. (refs #6794)
