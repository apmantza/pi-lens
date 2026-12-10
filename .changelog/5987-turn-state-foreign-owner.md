---
section: Fixed
audience: user
area: blockers
---

- **A second live session on one project now gets its own turn-end pass.** A pi session or MCP server that edits while another live one holds the project's turn-end worklist keeps its edits in a worklist of its own, and its turn end runs over them. It used to report `Turn-end over 0 file(s)` and deliver no turn-end findings. Two processes writing the worklist in the same instant can still lose one write. A worklist left by an exited process is no longer run as the next session's edits, and the cold `pi-lens-analyze` fallback no longer registers files no turn end reads. `pilens_turn_end` now counts the files it covered, and when its 3 s wall cuts the pass it says so, as an error result with the count it left uncovered. (refs #5987, #5996)
