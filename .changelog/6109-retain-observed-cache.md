---
section: Changed
audience: user
area: config
---

- **Context-injection retention now defaults on once your model server reuses a cached prompt.** A model served by your own engine behind a public name — a Qwen or llama.cpp server reached at `https://…` — read as remote to every default, so each pi-lens notice vanished from the next request and the server re-processed the whole conversation after it. Once a session's provider reports a cache read, pi-lens now re-sends each injection unchanged in later requests, as it already does for anthropic-messages, claude-bridge and locally served models; `contextInjection.retain=false` opts out. (refs #6109)
