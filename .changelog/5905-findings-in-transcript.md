---
section: Changed
audience: user
area: host
---

- **Turn-end findings now stay in the conversation, and pi 1.8.0 is the new minimum.** Until now, pi-lens added the problems it found at the end of a turn to one request only, so the agent lost them after its next tool call, and each prompt repeated the open ones. Now each finding is a normal entry of the session: it keeps its place and its text in every later request, after a restart and after `/resume`, which also helps prompt caching. An open blocker found in an edited file comes back once if a compaction, `/tree` or a fork removed it. To see these findings yourself, set `contextInjection.show` or run `/lens-context-show-toggle`. On an older pi, pi-lens tells you to upgrade. (refs #5905, #6552)
