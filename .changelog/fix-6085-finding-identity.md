---
section: Fixed
audience: user
area: blockers
---

- **`lens_diagnostics` lists a tool's second finding at one place, whatever the row order.** The dispatcher and the report now share one rule for which copy stands. A finding whose wording tripped a defect class in one lane only is listed once, a finding with no column stays apart from one at column 1, and messages that differ only in case or spacing are one. A second tool that reports more messages at a place adds the ones the first lacks, each message once, and the delta reads a message already listed under another tool as seen. (refs #6085)
