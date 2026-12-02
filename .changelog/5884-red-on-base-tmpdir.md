---
section: Fixed
audience: internal
---

- `scripts/red-on-base.mjs` runs the HEAD side and the base side under separate empty `TMPDIR` directories, as it already did for home, so a file a change leaves in its tmp can no longer red the base run and turn `CAUSED-BY-CHANGE` into `RED-ON-BASE`. (refs #5884)
