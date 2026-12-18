---
section: Fixed
audience: internal
---

- **`ci-verdict` reads a job GitHub cancelled for lack of a runner as its own `no-runner` kind.** A cancelled job that carries GitHub's "not acquired by Runner" annotation and never started no longer reads as a superseded run: its reason names the job and the rerun hint is `gh run rerun --job <id>`. A superseded cancel, whose job object looks the same, keeps its reading. (refs #6282)
