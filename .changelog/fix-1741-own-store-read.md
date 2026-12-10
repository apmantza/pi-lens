---
section: Fixed
audience: user
area: blockers
---

- **A mark store saved with a UTF-8 BOM keeps its marks.** An editor such as Visual Studio or Windows PowerShell 5.1 can put a byte-order mark at the start of a hand-edited diagnostic-disposition or actionable-warning store. Such a store is now read as itself and accepts new marks; it was refused as broken before. A store that is still broken is noted once per session as `own-store-unreadable`, and the note says whether the file could not be read, does not parse, or has the wrong shape. (refs #1741)
