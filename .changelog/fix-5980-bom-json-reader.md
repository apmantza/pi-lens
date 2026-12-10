---
section: Fixed
audience: user
area: config
---

- **pi-lens now reads project JSON files that start with a UTF-8 byte order mark.** Path aliases from a `tsconfig.json` saved by Visual Studio or Windows PowerShell apply again, and a `.pi-lens.json` written that way loads. A UTF-16 file is reported by its encoding instead of as invalid JSON. (refs #5980)
