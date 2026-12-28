---
section: Changed
audience: user
area: tools
---

- **Marked findings now cost one pass over each file.** Filtering them split the
  whole file once per finding, and a clipped bash view of an ignored file still
  counted its lines. Saved marks keep their ids. (refs #1649)
