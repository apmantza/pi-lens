// Fixture for tests/support/tmp-root-teardown.test.ts (#6654): every case was
// gated out by a real skip, so this file creates its module-level roots but
// runs no test or hook. The prepended SIGTERM listener takes the natural-exit
// branch deterministically: process.exit emits `exit` (the shared exit sweep),
// while the setup's SIGTERM handler never runs, matching the coverage shard
// where a worker drained its event loop before the pool's signal arrived.
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { describe, it } from "vitest";
import { setupTestEnvironment } from "../../clients/test-utils.js";

const env = setupTestEnvironment("pi-lens-2912-allskipped-reg-");
const raw = fs.mkdtempSync(
	path.join(os.tmpdir(), "pi-lens-2912-allskipped-raw-"),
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
