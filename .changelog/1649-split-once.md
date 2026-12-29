---
section: Changed
audience: user
area: tools
---

- **Filtering marked findings no longer splits the file again for each one.** A
  filter pass now splits it once, however many findings it holds. A clipped bash
  view of an ignored file no longer counts its lines. Saved marks keep their
  ids. (refs #1649)
