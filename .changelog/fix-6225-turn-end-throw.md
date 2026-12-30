---
section: Fixed
audience: user
area: blockers
---

- **A finding survives a turn end that fails part-way.** When a cache file could not be written, late linter findings and errors in dependent files were lost. They are now kept and reported at the next turn end that completes; an error in a dependent file expires if several turn ends in a row fail. (refs #6225)
