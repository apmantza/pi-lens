---
section: Fixed
audience: user
area: runners
---

- **An excluded file or a missing tool no longer reads as checked.** A file your project excludes now reads as not checked for pyright, golangci-lint, credo, trivy, typos and swiftlint, and autofix and formatting by ruff, rubocop, standardrb, stylua and php-cs-fixer leave it unchanged. Editing a `.prisma` file without Prisma installed now says the tool is not installed instead of trying `npx`. (refs #6741, #6744)
