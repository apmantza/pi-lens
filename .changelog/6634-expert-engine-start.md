---
section: Fixed
audience: user
area: lsp
---

- **An Elixir file is no longer reported as clean while Expert starts.** Expert compiles nothing until its engine runs, which takes about 30 seconds the first time and a few seconds after that. Until then pi-lens reports the file as not confirmed, and an error found once the engine runs still reaches the agent. (refs #6634)
