/**
 * #6308 F5 (CodeRabbit 6399218870): the held-children cell stays at
 * version 2 so coexisting module evaluations (in-process reload after an
 * upgrade, or stale compiled plus fresh source) adopt each other's provider.
 * `mayHold` is an additive optional method: a provider from an older graph
 * without it, or a cell with no provider, must take the base
 * drain-then-check ordering instead of treating a missing method or provider
 * as "nothing held" and removing the recovery row early.
 */

import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { HOOK_WALL_BUDGET_MS } from "../../clients/hook-budgets.js";
import {
	mayHoldChildren,
	provideHeldChildrenLedger,
} from "../../clients/held-children.js";
import {
	_resetProcessSingletonsForTests,
	_seedProcessSingletonCellForTests,
	getProcessSingleton,
} from "../../clients/process-singletons.js";
import {
	_settleRegistryMutationsForTests,
	deregisterInstance,
	registerInstance,
	settleRegistryWritesBeforeExit,
} from "../../clients/instance-registry.js";
import { setupTestEnvironment } from "./test-utils.js";

let dir: string;
let cleanup: () => void;
let previousHome: string | undefined;

beforeEach(() => {
	const env = setupTestEnvironment("pi-lens-held-children-cell-");
	dir = env.tmpDir;
	cleanup = env.cleanup;
	previousHome = process.env.PI_LENS_HOME;
	process.env.PI_LENS_HOME = dir;
	_resetProcessSingletonsForTests();
});

afterEach(() => {
	if (previousHome === undefined) delete process.env.PI_LENS_HOME;
	else process.env.PI_LENS_HOME = previousHome;
	_resetProcessSingletonsForTests();
	cleanup();
});

function registryRows(): Array<{ pid: number }> {
	const file = path.join(dir, "instances.json");
	if (!fs.existsSync(file)) return [];
	return JSON.parse(fs.readFileSync(file, "utf8")).instances;
}

describe("held-children cell compatibility across coexisting graphs (#6308 F5)", () => {
	it("keeps the recovery row when an older version-2 provider cell lacks mayHold", async () => {
		let held = false;
		let releaseDrain = () => {};
		const drain = new Promise<void>((resolve) => {
			releaseDrain = resolve;
		});
		_seedProcessSingletonCellForTests("held-children.ledger", {
			schema: "pi-lens.process-singletons",
			version: 2,
			value: {
				ledger: {
					holds: () => held,
					end: () => true,
					settleOwnedRows: () => drain,
					releaseWhenGroupGone: (_pid: number, release: () => void) =>
						release(),
				},
				owned: undefined,
			},
		});
		await registerInstance("/proj-a");
		expect(registryRows()).toHaveLength(1);
		deregisterInstance({
			processExiting: true,
			deadlineAt: Date.now() + HOOK_WALL_BUDGET_MS.session_shutdown_quit,
		});
		const settling = settleRegistryWritesBeforeExit();
		await new Promise<void>((resolve) => setImmediate(resolve));
		// The live leader exits during the quit join; its group becomes held.
		held = true;
		releaseDrain();
		const settled = await settling;
		await _settleRegistryMutationsForTests();
		expect({ settled, rows: registryRows().length }).toEqual({
			settled: true,
			rows: 1,
		});
	});

	it("keeps the recovery row when an older version-2 graph looks up the provider cell", async () => {
		provideHeldChildrenLedger({
			holds: () => true,
			mayHold: () => true,
			end: () => true,
			settleOwnedRows: () => Promise.resolve(),
			releaseWhenGroupGone: (_pid, release) => release(),
		});
		await registerInstance("/proj-a");
		expect(registryRows()).toHaveLength(1);
		// The older graph's cell() asks the same family lookup at version 2.
		const olderCell = getProcessSingleton<{
			ledger?: { holds(): boolean };
		}>("held-children.ledger", 2, () => ({ ledger: undefined }));
		const oldListenerHolds = olderCell.ledger?.holds() ?? false;
		deregisterInstance({
			processExiting: true,
			deadlineAt: Date.now() + HOOK_WALL_BUDGET_MS.session_shutdown_quit,
		});
		const settled = await settleRegistryWritesBeforeExit();
		await _settleRegistryMutationsForTests();
		expect({
			settled,
			rows: registryRows().length,
			oldListenerHolds,
		}).toEqual({ settled: true, rows: 1, oldListenerHolds: true });
	});

	it("does not treat an absent provider as nothing held", () => {
		expect(mayHoldChildren()).toBe(true);
	});
});
