---
section: Fixed
audience: user
area: config
---

- **Retained injections keep working in sessions with screenshots.** The rolling digest that anchors a retained injection gave up past 16 Mi characters, and an image counted with all of its base64 text, so about ten screenshots switched retention off for the rest of the session: every pi-lens message was then sent once and dropped from the next request, which made claude-bridge rewrite the whole prompt cache on every request and warn that an extension adds a message without saving it. An image now enters the digest as a hash of its data, so the bound measures text again; two transcripts still share a digest exactly when they share their messages. (refs #6093)
