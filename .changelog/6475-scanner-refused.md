---
section: Fixed
audience: user
area: tools
---

- **A project scanner that is installed but refuses to run is no longer reported as missing.** A broken `.madgerc` made `madge` fail its version check, and `lens_diagnostics` said it was unavailable on this host. The report now says the tool was found but refused to run, with its own error. (refs #6475)
