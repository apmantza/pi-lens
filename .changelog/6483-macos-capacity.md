---
section: Changed
audience: internal
area: config
---

- **macOS runner capacity no longer holds a pull request.** `CI gate` no longer waits for the macOS install leg, which still runs with the same name and steps. `ci-verdict` reports a queued or unacquired leg as untested on macOS; a failure on a runner still gates. The macOS cells of the install matrix follow the same rule, and a queued job whose runner reads null counts as queued. (refs #6483, refs #6481)
