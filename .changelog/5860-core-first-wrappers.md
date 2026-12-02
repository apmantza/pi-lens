---
section: Changed
audience: internal
---

- `.claude/agents/pi-lens-fixer.md`, `.claude/agents/pi-lens-reviewer.md`, `AGENTS.md`, and the role contract read orders now instruct delegated fixer and reviewer lanes to load `## Core` first with named triggers for each later section, while keeping `docs/pi-lens-subagent.md` and `docs/pi-lens-investigator.md` read in full and moving pre-first-edit/probe refusals into `## Core`. (refs #5860)
