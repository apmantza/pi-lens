---
section: Fixed
audience: user
area: blockers
---

- **Files a linter rightly does not check no longer block every commit.** `.vue`, `.svelte`, `.scss` and `.less` files, and Rust files outside a Cargo project, now commit; a file over 1 MiB refuses once and then commits. (refs #6759)
