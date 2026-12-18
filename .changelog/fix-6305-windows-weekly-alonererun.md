---
section: Fixed
audience: internal
---

- **The weekly Windows comparison now reruns each new-failure file once alone, bounded by a stated cap.** A file that passes alone is reported as load-only and does not fail the run; a file that fails alone, or one cut by the cap, stays new and fails the run. (refs #6305)
