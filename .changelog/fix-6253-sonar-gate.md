---
section: Fixed
audience: internal
area: runners
---

- **Four regexes no longer take cubic time on a long run of blanks, newlines or digits.** A pom `<module>` name, a demoted-findings banner, a `sed` quit scan and a mix failure row each took seconds on a few thousand characters of such input; they now run in linear time and match the same text, except that an all-blank `<module>` is skipped and the mix row reads at most 32 blanks between its fields. The remaining SonarCloud reliability and security findings are rewritten where the result is identical or suppressed on the line with a reason, and the copy-detection false positive in `clients/lsp/spec-contract.ts` is excluded. (refs #6253)
