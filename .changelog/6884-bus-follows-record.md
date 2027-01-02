---
section: Fixed
audience: user
area: host
---

- **Other extensions now hear of every change to the findings.** A late answer, a scan by `lens_diagnostics`, a deleted file and a new session now reach `pilens:diagnostics`, not only an edit. A file whose check is not complete is listed in the new `unchecked` field with the reason, and is no longer sent as clean. A check that ends after its file was deleted no longer brings that file back. `pilens:format:done` names each formatter that did not work, in `failed`. `PI_LENS_BUS_PUBLISH=0` now also stops the three `pi-lens/*` events. (refs #6884)
