// Fixture for tests/support/tmp-root-teardown.test.ts (#6654): every case was
// gated out by a real skip, so this file creates its module-level roots but
// runs no test or hook. A live interval keeps the worker from draining its
// event loop before the pool's SIGTERM, so on POSIX the setup's SIGTERM sweep
// is the deterministic terminal path and must remove the observed raw root
// too. On win32 the pool kills with TerminateProcess, which delivers no
// SIGTERM to a handler, and the outer test gates this case.
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { describe, it } from "vitest";
import { setupTestEnvironment } from "../../clients/test-utils.js";
import { HANG_MS } from "../../support/hang-child.mjs";

const env = setupTestEnvironment("pi-lens-6654-allskipped-sigterm-reg-");
const raw = fs.mkdtempSync(
	path.join(os.tmpdir(), "pi-lens-6654-allskipped-sigterm-raw-"),
);
const keepAlive = setTimeout(() => {}, HANG_MS);
keepAlive.ref();
describe.skipIf(true)("every test skipped at module level", () => {
	it("never runs", () => {
		void env.tmpDir;
		void raw;
	});
});
