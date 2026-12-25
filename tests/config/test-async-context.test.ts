// lane: windows-vitest — admitted in WINDOWS_LANE_ADMISSIONS: that job runs
// without the Node 22 flag, and this file reads that from inside its worker.
import { AsyncLocalStorage } from "node:async_hooks";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import yaml from "../../clients/deps/js-yaml.js";

const FLAG = "--experimental-async-context-frame";
const major = Number(process.versions.node.split(".")[0]);
const hooksRequested = process.env.PI_LENS_TEST_ASYNC_HOOKS === "1";

describe("async context of the test workers (#6553)", () => {
	// Recurrence: the flag stops reaching the workers and the suite pays the
	// async-hook cost again, or it reaches the job that must run as users do.
	it("passes the flag to a Node 22 worker, unless the job asks for hooks", () => {
		expect(process.execArgv.includes(FLAG)).toBe(
			major === 22 && !hooksRequested,
		);
	});

	// A continuation that outlives `disable()` keeps its store only on
	// AsyncContextFrame: the effect, not the argument list.
	it("runs the implementation the flag selects", async () => {
		const storage = new AsyncLocalStorage<string>();
		let release = () => {};
		const gate = new Promise<void>((done) => {
			release = done;
		});
		const straggler = storage.run("kept", async () => {
			await gate;
			return storage.getStore();
		});
		storage.disable();
		release();
		const frame = major >= 24 || (major === 22 && !hooksRequested);
		expect(await straggler).toBe(frame ? "kept" : undefined);
	});

	const workflow = (file: string) =>
		yaml.load(
			readFileSync(
				resolve(import.meta.dirname, "../../.github/workflows", file),
				"utf8",
			),
		) as {
			env?: Record<string, string>;
			jobs: Record<
				string,
				{
					env?: Record<string, string>;
					steps: { id?: string; env?: Record<string, string> }[];
				}
			>;
		};

	// Recurrence: a job without the flag loses its opt-out, and nothing runs the
	// hook-based implementation Node 22 users have.
	it("keeps the Windows Vitest job on the hook-based implementation", () => {
		const run = workflow("ci.yml").jobs["unit-tests-windows"].steps.find(
			(step) => step.id === "windows-vitest",
		);
		expect(run?.env?.PI_LENS_TEST_ASYNC_HOOKS).toBe("1");
	});

	it("keeps the daily full suite on the hook-based implementation", () => {
		const { coverage } = workflow("sonar-coverage.yml").jobs;
		expect(coverage.env?.PI_LENS_TEST_ASYNC_HOOKS).toBe("1");
	});

	it("keeps the weekly Windows full suite on the hook-based implementation", () => {
		const { env } = workflow("unit-windows-nightly.yml");
		expect(env?.PI_LENS_TEST_ASYNC_HOOKS).toBe("1");
	});
});
