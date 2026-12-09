---
section: Fixed
audience: user
area: blockers
---

- **A second live session on one project now gets its own turn-end pass.** A pi session or MCP server that edits while another live one holds the project's turn-end worklist keeps its edits in a worklist of its own, and its turn end runs over them. It used to report `Turn-end over 0 file(s)` and deliver no turn-end findings. A worklist left by a process that exited is no longer run as the next session's own edits, and the cold `pi-lens-analyze` fallback no longer registers files no turn end reads. `pilens_turn_end` now counts the worklist it covered, and when its 3 s wall cuts the pass it says so and names how many files the reply did not cover, as an error result instead of `result ok`. (refs #5987)
