---
section: Added
audience: user
area: runners
---

- **pi-lens now skips files marked `linguist-generated` in `.gitattributes`.** A file that git reports as `set` or `true` is treated as generated, while secret scanning keeps covering it. (refs #6647)
