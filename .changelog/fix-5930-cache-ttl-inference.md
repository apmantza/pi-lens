---
section: Fixed
audience: user
area: config
---

- **Prompt-cache `ttl-expired` now uses the provider's real retention.** The miss verdict infers the TTL from the most recent cache-write evidence — 1 hour when the provider wrote 1-hour cache entries (Claude Code, claude-bridge), carried across cache-read turns that report no write, otherwise Anthropic's 5-minute default — instead of assuming 60 seconds, so a full rewrite minutes after the previous request is no longer labeled as expiry. Each `cache_usage` record now also names its `cacheTtlBasis`, and `PI_LENS_PROVIDER_CACHE_TTL_MS` still overrides both tiers. (refs #5930)
