---
section: Fixed
audience: user
area: tools
---

- **Project file edits now refresh import relationships.** Changing a project
  file such as `go.mod`, `tsconfig.json`, or `pubspec.yaml` refreshes the review
  graph even when the importing source files are unchanged. (refs #6726)
