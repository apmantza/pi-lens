---
section: Fixed
audience: user
area: runners
---

- **A restored edit now follows the same workspace rule as other pi-lens writes.** When `cargo clippy --fix` or `dart fix --apply` overwrites an edit the agent made meanwhile, pi-lens puts the edit back if it recorded the edit in time. It now does so only inside the session's workspace. For a file outside it, pi-lens does not write the edit back and tells the agent to check the file. (refs #6543)
