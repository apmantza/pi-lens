---
section: Fixed
audience: user
area: runners
---

- **A linter report the runner could not read no longer reads as clean.** A crash banner, an error page or a truncated report at exit 0 read as "no findings" in 37 runners, among them eslint, ruff and shellcheck. So did no output from a tool that always prints a report (19 runners), and a failing exit whose report named no finding (13 runners). Each now reads as not fully checked, or as a parse error, as does a failing one-file run whose report names only another file or none (oxlint on a file it cannot open). Tools whose exit status is their verdict (compilers, `php -l`, taplo) stay clean. markdownlint reports custom-rule findings. SpotBugs no longer reads a missing, unreadable or truncated report as a clean tree, or caches one. (refs #5258)
