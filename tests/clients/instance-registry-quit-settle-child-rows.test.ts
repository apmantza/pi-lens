/**
 * #6306: on Windows the quit settle join waited for safe-spawn's owned-child
 * row work before queueing the host-row removal. A child start-time query can
 * outlast the 500 ms session_shutdown_quit budget; the join then timed out
 * with the row still present, and the abandoned work later queued a removal
 * that raced a successor session. The removal is queued at the start of the
 * join.
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { HOOK_WALL_BUDGET_MS } from "../../clients/hook-budgets.js";
import { provideHeldChildrenLedger } from "../../clients/held-children.js";
import {
	_settleRegistryMutationsForTests,
	deregisterInstance,
	registerInstance,
} from "../../clients/instance-registry.js";
import { settleRegistryWritesBeforeExit } from "../../clients/instance-registry.js";
import { removeTempDirSync } from "./test-utils.js";

let dir: string;
let previousHome: string | undefined;

beforeEach(() => {
	dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-lens-quit-child-rows-"));
	previousHome = process.env.PI_LENS_HOME;
	process.env.PI_LENS_HOME = dir;
});

afterEach(() => {
	if (previousHome === undefined) delete process.env.PI_LENS_HOME;
	else process.env.PI_LENS_HOME = previousHome;
	removeTempDirSync(dir);
});

function registryRows(): Array<{ pid: number }> {
	const file = path.join(dir, "instances.json");
	if (!fs.existsSync(file)) return [];
	return JSON.parse(fs.readFileSync(file, "utf8")).instances;
}

describe("quit settle with pending owned-child row work (#6306)", () => {
	it("removes the host row within the production quit budget while child work is pending", async () => {
		let release = () => {};
		const pending = new Promise<void>((resolve) => {
			release = resolve;
		});
		provideHeldChildrenLedger({
			holds: () => false,
			mayHold: () => false,
			end: () => true,
			settleOwnedRows: () => pending,
			releaseWhenGroupGone: (_pid, release) => release(),
		});
		await registerInstance("/proj-a");
		expect(registryRows()).toHaveLength(1);

		deregisterInstance({
			processExiting: true,
			deadlineAt: Date.now() + HOOK_WALL_BUDGET_MS.session_shutdown_quit,
		});
		const settled = await settleRegistryWritesBeforeExit();
		await _settleRegistryMutationsForTests();

		expect(settled).toBe(false);
		expect(registryRows()).toEqual([]);
		release();
	});
});
