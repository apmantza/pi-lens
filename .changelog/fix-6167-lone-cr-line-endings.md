---
section: Fixed
audience: user
area: tools
---

- **Edits on lone-CR files now get the same repairs and read check.** A file whose lines end in a bare carriage return was folded one way by the edit guard and another by the indentation and whitespace repairs, the Cargo manifest reader and the auto-fix restore check, and the read guard counted its lines as one, so an edit past the first line was refused "File modified since read" after any timestamp change. All of them now number and fold such a file like an LF file. (refs #6167)
