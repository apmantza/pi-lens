---
section: Fixed
audience: user
area: runners
---

- **A restored edit now follows the same workspace rule as other pi-lens writes.** When `cargo clippy --fix` or `dart fix --apply` overwrites an edit the agent made meanwhile, pi-lens puts the edit back. It now does so only inside the session's workspace. For a file outside it, pi-lens leaves the file alone and tells the agent to check the edit. (refs #6543)
