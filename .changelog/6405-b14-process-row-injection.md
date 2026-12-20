---
section: Changed
audience: user
area: host
---

- **Process-table rows can no longer be forged by a command line.** Windows CIM listings encode each field as base64, so a newline or tab inside a command line never starts a row, and a duplicate pid in any process table makes the acquisition unavailable instead of letting one row override another's identity. (refs #6358)
