---
section: Changed
audience: internal
area: config
---

- **A small follow-up push runs only the tests for what is new.** When the
  remote tip already passed the pre-push hook and the merge base is unchanged,
  the hook selects from that delta, and it runs knip when exports can go stale.
  (refs #5182)
