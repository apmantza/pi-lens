---
section: Fixed
audience: user
area: blockers
---

- **A deferred runner that settled skipped now names its cause at turn end.** The edit result promises pending runners are reported at turn end, but a run that later settled without a verdict said nothing, so the agent never learned why the check produced no answer. The turn-end report now renders one line per runner naming it and the cause its result already states: a skip reason, a server that could not start, or an exhausted wait budget. (refs #6105)