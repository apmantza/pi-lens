---
section: Fixed
audience: user
area: blockers
---

- **The panel and `lens_diagnostics` show late scanner findings.** A server that
  has not answered keeps its earlier findings, and its late answer replaces
  them. Each error row in the panel names its file, and a `deferred` note clears
  once the answer arrives. (refs #6626)
