---
section: Fixed
audience: user
area: config
---

- **Stray test-only environment variables no longer change production behavior.** Test switches are honoured only for an explicit `PI_LENS_TEST_MODE=1`, a Vitest runner, or the explicit `PI_LENS_TEST_SCANNER_HARNESS=1` harness opt-in, never for a stray `NODE_ENV=test`, and `PI_LENS_TEST_MODE=0` closes them even under Vitest. The documented `PI_LENS_TEST_SNAPSHOT_WORKER_FAIL` snapshot-worker smoke exception used by `rpc-load-check` still applies. Boolean environment flags flip only on the literal `"1"` or `"0"`. (refs #6008)
