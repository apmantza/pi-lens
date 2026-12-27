// Fixture for tests/support/tmp-root-teardown.test.ts (#6654): every case was
// gated out by a real skip, so this file creates its module-level roots but
// runs no test or hook. A live interval keeps the worker from draining its
// event loop before the pool's SIGTERM, so the setup's SIGTERM sweep is the
// deterministic terminal path and must remove the observed raw root too.
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { describe, it } from "vitest";
import { setupTestEnvironment } from "../../clients/test-utils.js";

const env = setupTestEnvironment("pi-lens-2912-allskipped-sigterm-reg-");
const raw = fs.mkdtempSync(
	path.join(os.tmpdir(), "pi-lens-2912-allskipped-sigterm-raw-"),
);
const keepAlive = setInterval(() => {}, 1000);
keepAlive.ref();
describe.skipIf(true)("every test skipped at module level", () => {
	it("never runs", () => {
		void env.tmpDir;
		void raw;
	});
});
