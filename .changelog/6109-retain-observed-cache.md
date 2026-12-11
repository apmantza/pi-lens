---
section: Changed
audience: user
area: config
---

- **Context-injection retention now defaults on once your model server reuses a cached prompt.** A model served by your own engine behind a public name — a Qwen or llama.cpp server reached at `https://…` — read as remote to every default, so each pi-lens notice vanished from the next request and the server re-processed the whole conversation after it. Once a session's provider reports a cache read (or, for a provider that reports only cache writes, a write), pi-lens now retains later injections and re-sends each retained one unchanged in later requests, as it already does for anthropic-messages, claude-bridge and locally served models, up to the session's 64-entry and 256 KiB caps; `contextInjection.retain=false` opts out. (refs #6109)
