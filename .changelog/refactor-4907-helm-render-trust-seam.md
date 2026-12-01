---
section: Changed
audience: internal
---

- Helm render validation now asks `projectTrustDenialReason()` whether the project is untrusted, instead of comparing the trust state itself and keeping a second fallback wording. (refs #4907)
