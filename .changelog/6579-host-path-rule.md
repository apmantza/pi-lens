---
section: Fixed
audience: user
area: host
---

- **pi-lens names the same file pi does on pi 1.11.0.** A leading `@` and unicode
  spaces stay part of a file tool's path; an older pi keeps the older rule, and
  the MCP server and CLI take the path as written. `/lens-allow-edit @file`
  still reads the `@` as a file mention unless a file of that name exists.
  (refs #6579)
