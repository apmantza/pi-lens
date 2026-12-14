---
section: Fixed
audience: internal
---

- The turn-count-wait governance detector now reports a pure count flush (a counter loop whose every await is a syntactic yield) with no exit besides the count, the pre-#5889 flushAsyncWork shape in #5885. (refs #5885)
