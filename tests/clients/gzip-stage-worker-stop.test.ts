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
import { expect, it } from "vitest";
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
	const worker = startGzipStageWorker(script);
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
