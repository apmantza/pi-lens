// Fixture for tests/support/tmp-root-teardown.test.ts (#6654): a file that
// DID run a test and forgot to remove its raw root. On POSIX its prepended
// SIGTERM listener takes the natural-exit branch (process.exit emits `exit`),
// so the exit sweep must still hold the observed root for the hygiene owner:
// the removeObserved arm is only for workers whose tests all skipped. On
// win32 the pool kills with TerminateProcess (no signal or exit handler), and
// the outer test gates this case.
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { expect, it } from "vitest";

const raw = fs.mkdtempSync(
	path.join(os.tmpdir(), "pi-lens-6654-forgotten-exit-raw-"),
);
process.prependOnceListener("SIGTERM", () => {
	process.exit(0);
});

it("leaves a raw mkdtemp root behind and exits through the exit event", () => {
	expect(fs.existsSync(raw)).toBe(true);
});
