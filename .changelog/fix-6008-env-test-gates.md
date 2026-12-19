---
section: Fixed
audience: user
area: config
---

- **Test-only environment variables no longer change production behavior.** The test switches are honoured only under a test runner, and boolean environment flags flip only on the literal `"1"` or `"0"`. (refs #6008)
