---
section: Fixed
audience: user
area: tools
---

- **Edits on lone-CR files now get the same indentation and whitespace repairs.** A file whose lines end in a bare carriage return was folded one way by the edit guard and another by the repairs, the Cargo manifest reader and the auto-fix restore check. All of them now treat it like an LF file. (refs #6167)
