---
section: Changed
audience: user
area: config
---

- **Context-injection retention now defaults on for claude-bridge.** The bridge re-imports the session when an injected finding vanishes from history, which re-writes the whole prompt cache. With nothing set, pi-lens now re-sends each injection unchanged in later requests, as it already does for anthropic-messages and locally served models; `contextInjection.retain=false` opts out. (refs #5931)
