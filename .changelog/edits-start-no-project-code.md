---
section: Fixed
audience: user
area: security
---

- **An untrusted project now starts fewer checks, and says which did not run.** Until pi trusts a project, pi-lens does not start linters, compilers, formatters, project-wide scans or tests that can run its own code. A file they cover reads as not checked, even when a language server answered. Built-in checks, gitleaks and opengrep still run. An ast-grep result says when the project's own config was not used. Git commands that pi-lens starts run no filter, hook or other program that the project's own Git settings name. `--lens-guard` refuses a commit when such a filter applies to a tracked file. To change the answer, run `/trust` and restart pi. MCP hosts keep every tool, except a linter installed beside a file outside their projects. On Windows, `GIT_CONFIG_COUNT` is read in any letter case.
