---
section: Fixed
audience: internal
---

- Clear the nightly SonarCloud master gate in the macOS POSIX process snapshot proof and the install-smoke drift notifier: delete the proof's unreachable fallback install (the shared install step always precedes it) and resolve `gh` from fixed absolute candidates instead of PATH. (refs #6440)
