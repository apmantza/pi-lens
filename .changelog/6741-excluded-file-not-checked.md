---
section: Fixed
audience: user
area: runners
---

- **An excluded file or a missing tool no longer reads as checked.** A file your project excludes now reads as not checked for pyright, credo, trivy, typos and swiftlint (golangci-lint only when the exclusion dropped a finding, so a clean excluded Go file still reads clean; trivy only for a `skip-files` entry that names the file, not a glob), and autofix and formatting by ruff, rubocop, standardrb, stylua and php-cs-fixer leave it unchanged (a formatter that refuses the exclude flag, such as StyLua before 0.19, still formats). Editing a `.prisma` file without Prisma installed now says the tool is not installed instead of trying `npx`. (refs #6741, #6744)
