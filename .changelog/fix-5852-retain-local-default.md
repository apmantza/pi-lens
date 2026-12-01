---
section: Changed
audience: user
area: config
---

- **Retained injections are now on by default for locally served models.** A model on pi's own `llama.cpp` provider, or one whose base URL is `localhost`, a loopback, a private-network or a link-local address, now gets each injection repeated unchanged, so a local exact-prefix cache is not re-processed after every injection. Remote endpoints keep the old default, and `contextInjection.retain` still decides alone. (refs #5852)
