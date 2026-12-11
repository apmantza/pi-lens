---
section: Changed
audience: internal
---

- The nightly clean-signal probe measures two more columns, `withdrawal` (does a fix publish the empty set) and `open-clean` (does a never-opened clean document publish), so "silent because unchanged" is told from "silent because clean"; a window that published nothing counts as silence only after the same client publishes the dirty text's finding for a fresh sibling, and a census reds when a marker contradicts a measurement or a measured row has no marker. (refs #5960)
