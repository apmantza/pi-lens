// Fixture for tests/support/tmp-root-teardown.test.ts (#6654): every case was
// gated out by a real skip, so this file creates its module-level roots but
// runs no test or hook. On POSIX the prepended SIGTERM listener takes the
// natural-exit branch deterministically: process.exit emits `exit` (the shared
// exit sweep), while the setup's SIGTERM handler never runs, matching the
// coverage shard where a worker drained its event loop before the pool's
// signal arrived. On win32 the pool kills with TerminateProcess (no signal or
// exit handler), and the outer test gates this case.
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { describe, it } from "vitest";
import { setupTestEnvironment } from "../../clients/test-utils.js";

const env = setupTestEnvironment("pi-lens-6654-allskipped-exit-reg-");
const raw = fs.mkdtempSync(
	path.join(os.tmpdir(), "pi-lens-6654-allskipped-exit-raw-"),
);
process.prependOnceListener("SIGTERM", () => {
	process.exit(0);
});
describe.skipIf(true)("every test skipped at module level", () => {
	it("never runs", () => {
		void env.tmpDir;
		void raw;
	});
});
