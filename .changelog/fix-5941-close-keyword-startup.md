---
section: Fixed
audience: internal
---

- Switch `.github/workflows/close-keyword-verification.yml` from `pull_request_target` to `pull_request` (`types: [closed]`) so post-merge close-keyword verification starts under GitHub's default public-repository policy. (refs #5941)
