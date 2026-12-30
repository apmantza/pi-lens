/**
 * Recurrence (#6448): Node aborts the process when a worker thread is
 * terminated between creating a zlib stream and initialising it. The exit hook
 * stopped the persist worker at any moment, so a vitest fork (run 50933632637)
 * died with SIGABRT, and so could a pi process at exit.
 *
 * A real worker thread holds the creation step open; the stop must let it
 * finish, and must keep a stopped worker out of the step.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { pathToFileURL } from "node:url";
import { expect, it, vi } from "vitest";
import {
	createZlibUnderGate,
	startGzipStageWorker,
	stopGzipStageWorker,
} from "../../clients/gzip-stage-write.js";
import { waitFor } from "./interleaving-kit.js";
import { setupTestEnvironment, useTrackedTempDirs } from "./test-utils.js";

const PREFIX = "pi-lens-gzip-stop-";
useTrackedTempDirs(PREFIX);

const seam = pathToFileURL(
	path.resolve(import.meta.dirname, "../../clients/gzip-stage-write.js"),
).href;

it("lets the worker finish creating its zlib stream before it stops it", async () => {
	const { tmpDir } = setupTestEnvironment(PREFIX);
	const entered = path.join(tmpDir, "entered");
	const created = path.join(tmpDir, "created");
	const script = path.join(tmpDir, "worker.mjs");
	fs.writeFileSync(
		script,
		[
			'import { writeFileSync } from "node:fs";',
			'import { workerData } from "node:worker_threads";',
			"import { createZlibUnderGate } from " + JSON.stringify(seam) + ";",
			"createZlibUnderGate(workerData.zlibGate, () => {",
			"	writeFileSync(" + JSON.stringify(entered) + ', "");',
			"	const until = Date.now() + 200;",
			"	while (Date.now() < until);",
			"	writeFileSync(" + JSON.stringify(created) + ', "");',
			"});",
			"setInterval(() => {}, 1000);",
			"",
		].join("\n"),
	);
	const worker = startGzipStageWorker(script, {
		isBusy: () => true,
		requestCount: () => 0,
		release: () => {},
	});
	await waitFor(() => fs.existsSync(entered), Boolean);

	await stopGzipStageWorker(worker);

	expect(fs.existsSync(created)).toBe(true);
});

it("refuses to create a stream once the host closed the gate", () => {
	const closed = new Int32Array([2]);
	expect(() => createZlibUnderGate(closed, () => "stream")).toThrow(
		"persist worker is stopping",
	);
});

// Recurrence (#6749): a persist worker ran from its first request to process
// exit, and its listeners kept the module copy that a `/reload` had replaced.
it("stops a worker nobody used for a whole interval, and none that is in use", async () => {
	const { tmpDir } = setupTestEnvironment(PREFIX);
	const script = path.join(tmpDir, "idle.mjs");
	fs.writeFileSync(script, "setInterval(() => {}, 1000);");
	vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
	try {
		let requests = 0;
		let busy = true;
		const release = vi.fn();
		const worker = startGzipStageWorker(script, {
			isBusy: () => busy,
			requestCount: () => requests,
			release,
		});
		const exited = new Promise((resolve) => worker.once("exit", resolve));

		vi.advanceTimersByTime(30_000);
		expect(release, "a request is unanswered").not.toHaveBeenCalled();
		busy = false;
		requests += 1;
		vi.advanceTimersByTime(30_000);
		expect(release, "used since the last look").not.toHaveBeenCalled();
		vi.advanceTimersByTime(30_000);
		expect(release).toHaveBeenCalledTimes(1);
		await exited;
		expect(vi.getTimerCount()).toBe(0);
	} finally {
		vi.useRealTimers();
	}
});

// Drift this catches (#6749): `release` drops the module's current worker, so a
// look that outlived a crashed worker would drop the one that replaced it.
it("stops looking once the worker is gone", async () => {
	const { tmpDir } = setupTestEnvironment(PREFIX);
	const script = path.join(tmpDir, "crash.mjs");
	fs.writeFileSync(script, "process.exit(3);");
	vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
	try {
		const release = vi.fn();
		const worker = startGzipStageWorker(script, {
			isBusy: () => false,
			requestCount: () => 0,
			release,
		});
		await new Promise((resolve) => worker.once("exit", resolve));
		vi.advanceTimersByTime(60_000);
		expect(release).not.toHaveBeenCalled();
	} finally {
		vi.useRealTimers();
	}
});
