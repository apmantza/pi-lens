---
section: Fixed
audience: user
area: runners
---

- **A linter that exits 0 with an unreadable report no longer reads as clean.** Thirty-seven runners (eslint, ruff, shellcheck, yamllint, golangci-lint and others) turned a crash banner, an error page or a truncated report at exit 0 into "no findings"; the write notice now says the file was not fully checked because the tool wrote a report the runner could not read. Tools whose exit status is their verdict (compilers, `php -l`, taplo, detekt) stay clean. SpotBugs also stops caching an output file that is no report as a clean tree. (refs #5258)
