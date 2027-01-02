---
section: Fixed
audience: user
area: rules
---

- **Two projects no longer mix each other's rules and findings.** A check that ran
  while another project loaded its structural rules could use that project's rules
  and keep them in its cache. Old caches are rebuilt once. A full project scan of
  one folder also no longer clears the stored findings of another. (refs #6591)
