---
section: Changed
audience: user
area: host
---

- **After an autofix the agent gets the changed lines, not the whole file.**
  When a formatter or linter corrects a file the agent just wrote, the tool
  result shows the few lines that changed. The agent used to receive the whole
  file a second time, and paid for it again on every later turn. When the change
  is too long to show, the agent is told to read the file again. (refs #6599)
