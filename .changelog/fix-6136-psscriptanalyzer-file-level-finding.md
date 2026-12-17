---
section: Fixed
audience: user
area: runners
---

- **PSScriptAnalyzer findings no longer vanish from a PowerShell file that has a file-level warning.** A script with non-ASCII text and no byte-order mark makes PSScriptAnalyzer report `PSUseBOMForUnicodeEncodedFile` with no line number. That one record made the whole report read as unreadable, so every other finding in the file was lost and the run read as "tool produced no result". The file-level finding now reads at line 1, and the rest of the report is kept. (refs #6136)
