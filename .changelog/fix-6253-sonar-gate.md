---
section: Fixed
audience: internal
area: runners
---

- **Ten regexes no longer take cubic or quadratic time on a long run of blanks, newlines or digits.** A pom `<module>` name, a demoted-findings banner, a `sed` quit scan, a mix failure row, three generic test-runner summaries, the installer's `--version` token, the opengrep rule count and the `implement ... here` placeholder pattern each took seconds on a few thousand characters of such input; they now run in linear time and match the same text, except that the mix row reads at most 32 blanks between its fields. Every remaining SonarCloud reliability finding is suppressed on its line with a reason that names its input, bound and measured cost, the style rules are off for the whole project in the SonarCloud project settings, recorded in `docs/sonarcloud-ignores.md`, and the copy-detection false positive in `clients/lsp/spec-contract.ts` is excluded. (refs #6253)
