---
section: Fixed
audience: user
area: install
---

- **Zip-packaged tools install again on Windows when pi runs from PowerShell 7.** Installs of
  tools such as opengrep, tflint and the PowerShell language server failed with no clear error,
  and installed copies stopped upgrading. pi-lens now unpacks with Windows' own `tar.exe`. (refs #6517)
