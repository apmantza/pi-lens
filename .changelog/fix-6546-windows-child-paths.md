---
section: Fixed
audience: user
area: runners
---

- **Windows tools receive file paths unchanged.** The PowerShell formatter now gets paths separately from the program it runs, and a tool started through a `.cmd` or `.bat` file gets a path holding `,`, `;` or `=` as one word. Programs that pi-lens starts on Windows no longer look up bare names in the current folder, so a project script that runs a sibling script by bare name needs an explicit `.\` prefix.
