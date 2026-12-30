---
section: Fixed
audience: user
area: runners
---

- **An excluded file or a missing tool no longer reads as checked.** A file your
  project excludes now reads as not checked for pyright, credo, trivy, typos and
  swiftlint. Autofix and formatting by ruff, rubocop, standardrb, stylua and
  php-cs-fixer leave it unchanged. A formatter too old for that option still
  formats as before. Two gaps remain: a clean excluded Go file still reads clean,
  and trivy still reads a file that only a `skip-files` glob excludes. Without
  Prisma installed, a `.prisma` edit now says so instead of trying `npx`.
  (refs #6741, #6744)
