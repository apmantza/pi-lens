---
section: Fixed
audience: user
area: runners
---

- **A linter report the runner could not read no longer reads as clean.** A crash banner, an error page or a truncated report at exit 0 used to read as "no findings" in 37 runners, among them eslint, ruff and shellcheck. So did no output at all from a tool that always prints a report (19 runners), and a failing exit whose report named no finding (13 runners). Each now reads as not fully checked, or as a parse error. Tools whose exit status is their verdict (compilers, `php -l`, taplo) stay clean. markdownlint now reports custom-rule findings such as `no-todo/CUSTOM001`. SpotBugs no longer reads a missing, unreadable or truncated report as a clean tree, or caches one. (refs #5258)
