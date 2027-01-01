// flake-shape: ungoverned-wait-for — the turn end does not await its test batch and the session exposes no event for it; the wait ends on the stored record
/**
 * #6797: a hold released at the commit gate was stored in the record, and the
 * turn end that pi runs before the next model request retired or rewrote it:
 * the commit went through and the agent never read why. Real pi session, real
 * vitest run as the failing test.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { CacheManager } from "../clients/cache-manager.js";
import {
	CLEAN_FILE,
	commitAttempt,
	endTurn,
	GUARDED_FLAGS,
	RAN_MARKER,
	seed,
	step,
	toolResults,
	writeTarget,
} from "./support/pi-session-commit-gate.js";
import {
	fauxAssistantMessage,
	piSessionFixture,
	startPiSession,
} from "./support/pi-session.js";

const fixture = piSessionFixture();

describe("#6797: a deleted test's hold in a real pi session", () => {
	it("tells the next request after the commit gate let the commit through", async () => {
		const { proj } = seed(fixture.root, "deleted", CLEAN_FILE);
		fs.writeFileSync(
			path.join(proj, "package.json"),
			'{"type":"module","devDependencies":{"vitest":"*"}}\n',
		);
		fs.writeFileSync(
			path.join(proj, "vitest.config.mjs"),
			"export default {};\n",
		);
		fs.symlinkSync(
			path.resolve("node_modules"),
			path.join(proj, "node_modules"),
			"junction",
		);
		const test = path.join(proj, "a.test.ts");
		const flags = new Map(GUARDED_FLAGS);
		flags.set("no-tests", false);
		const session = await startPiSession({
			root: fixture.root,
			cwd: proj,
			flags,
			responses: [
				step(
					writeTarget(
						test,
						'import { expect, it } from "vitest";\nit("fails", () => expect(1).toBe(2));\n',
					),
				),
				endTurn("written"),
				() => {
					fs.rmSync(test);
					return fauxAssistantMessage(commitAttempt());
				},
				endTurn("done"),
			],
		});

		await session.prompt("write a test");
		// The batch is not awaited by the turn end: wait for its own record.
		await vi.waitFor(
			() =>
				expect(
					new CacheManager(false).readCache<{ testFailures?: boolean }>(
						"turn-end-findings",
						proj,
					)?.data.testFailures,
				).toBe(true),
			{ timeout: 60_000, interval: 100 },
		);
		await session.prompt("commit it");

		expect(session.errors).toEqual([]);
		expect(JSON.stringify(session.requests)).toContain("fails");
		expect(
			toolResults(session.requests.at(-1) ?? [], "bash")[0]?.text,
		).toContain(RAN_MARKER);
		expect(JSON.stringify(session.requests.at(-1))).toContain(
			"A failing test file was deleted, so its commit hold ended. This is not a pass: a.test.ts.",
		);
	}, 90_000);
});
