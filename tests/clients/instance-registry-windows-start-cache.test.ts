/**
 * #6306: on Windows the process's OS start time is read asynchronously, and
 * pi evaluates the module graph more than once per process (#2146). A removal
 * in a different evaluation than the registration must still prove the row is
 * its own; otherwise `instances.json` keeps the disposed owner's roots.
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { _resetProcessSingletonsForTests } from "../../clients/process-singletons.js";
import { removeTempDirSync } from "./test-utils.js";
import { setPlatform } from "../support/platform-stub.js";

const START = "2026-12-17T09:15:39.4747780Z";

vi.mock("node:child_process", async (importOriginal) => {
	const actual = await importOriginal<typeof import("node:child_process")>();
	const spawn = () => {
		const handlers = new Map<string, Array<(...args: unknown[]) => void>>();
		const data: Array<(chunk: Buffer) => void> = [];
		const emit = (event: string, ...args: unknown[]) => {
			for (const cb of handlers.get(event) ?? []) cb(...args);
		};
		const child = {
			pid: 4242,
			stdout: {
				on: (event: string, cb: (chunk: Buffer) => void) => {
					if (event === "data") data.push(cb);
				},
				unref: () => {},
			},
			unref: () => {},
			kill: () => {},
			once: (event: string, cb: (...args: unknown[]) => void) => {
				handlers.set(event, [...(handlers.get(event) ?? []), cb]);
			},
		};
		queueMicrotask(() => {
			const text = `${process.pid}\t${START}\tnode\r\n`;
			for (const cb of data) cb(Buffer.from(text));
			emit("close", 0, null);
		});
		return child;
	};
	return { ...actual, spawn };
});

// #3917 opt-in: the real process-snapshot module, with the process table
// supplied through the mocked collector above.
vi.unmock("../../clients/process-snapshot.js");

let dir: string;
let previousHome: string | undefined;
const realPlatform = process.platform;

beforeEach(() => {
	dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-lens-win-start-"));
	previousHome = process.env.PI_LENS_HOME;
	process.env.PI_LENS_HOME = dir;
	setPlatform("win32");
	_resetProcessSingletonsForTests();
	vi.resetModules();
});

afterEach(() => {
	setPlatform(realPlatform);
	if (previousHome === undefined) delete process.env.PI_LENS_HOME;
	else process.env.PI_LENS_HOME = previousHome;
	vi.restoreAllMocks();
	removeTempDirSync(dir);
});

function registryRows(): Array<{ processStart?: string }> {
	const file = path.join(dir, "instances.json");
	if (!fs.existsSync(file)) return [];
	return JSON.parse(fs.readFileSync(file, "utf8")).instances;
}

describe("instances.json removal across module evaluations on Windows (#6306)", () => {
	it("drops a row stamped with processStart when another evaluation deregisters", async () => {
		const first = await import("../../clients/instance-registry.js");
		await first.registerInstance("/proj-a");
		expect(registryRows()[0]?.processStart).toBe(START);

		vi.resetModules();
		const second = await import("../../clients/instance-registry.js");
		second.deregisterInstance();
		await second._settleRegistryMutationsForTests();

		expect(registryRows()).toEqual([]);
	});

	it("drops a row stamped with processStart through the quit settle join in another evaluation", async () => {
		const first = await import("../../clients/instance-registry.js");
		await first.registerInstance("/proj-a");
		expect(registryRows()[0]?.processStart).toBe(START);

		vi.resetModules();
		const second = await import("../../clients/instance-registry.js");
		second.deregisterInstance({
			processExiting: true,
			deadlineAt: Date.now() + 2_000,
		});
		await second.settleRegistryWritesBeforeExit();

		expect(registryRows()).toEqual([]);
	});
});
