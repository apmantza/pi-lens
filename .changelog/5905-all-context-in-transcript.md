---
section: Changed
audience: user
area: host
---

- **Everything pi-lens tells the agent on its own now stays in the conversation.** Session guidance, test failures and notes about changed files join turn-end findings as normal entries of the session. Each is told once and keeps its place and text in every later request until pi compacts the conversation, also after a restart and after `/resume`, so prompt caches stay warm on every provider. After a compaction, a restart tells the session guidance once more. A session started in a subfolder of a project now gets its guidance too. With `--lens-guard`, an open blocker in a file that uses the edited one now also comes back after a compaction. `contextInjection.show` covers all of them. The `contextInjection.retain*` keys and `--lens-retain-injections` still load but do nothing; you can remove them. (refs #5905, #6552)
