---
section: Changed
audience: internal
---

- The TLA+ coverage gate now gates every mapped file. A row of four or more families (the hub files such as `clients/lsp/client.ts`) used to print a note and pass; it now fails the PR body lint until a `.tla`/`.cfg` under one of its families changes or the body carries a `TLA+ unaffected:` line. `index.ts` also gates a change outside every lifecycle handler, on the whole row. A replay of the last 200 merged PRs ran the gate 200 times and missed no model change; the old carve ran it 174 times and missed 4. (closes #3878)
