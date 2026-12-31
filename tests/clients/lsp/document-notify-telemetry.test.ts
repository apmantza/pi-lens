import * as fs from "node:fs";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getGlobalPiLensDir } from "../../../clients/file-utils.js";
import { normalizeMapKey } from "../../../clients/path-utils.js";
import { createMockState } from "./mock-client-state.js";
import { openDocumentRecords } from "../../support/lsp-open-documents.js";

const TEST_FILE = "/project/app.ts";
const TEST_KEY = normalizeMapKey(TEST_FILE);

let previousTestMode: string | undefined;
let flushLatencyLog: (() => Promise<void>) | undefined;

beforeEach(() => {
	previousTestMode = process.env.PI_LENS_TEST_MODE;
	process.env.PI_LENS_TEST_MODE = "0";
	fs.rmSync(path.join(getGlobalPiLensDir(), "latency.log"), { force: true });
});

afterEach(async () => {
	if (flushLatencyLog) await flushLatencyLog();
	flushLatencyLog = undefined;
	if (previousTestMode === undefined) delete process.env.PI_LENS_TEST_MODE;
	else process.env.PI_LENS_TEST_MODE = previousTestMode;
});

describe("document notification telemetry (#2357)", () => {
	it("emits the coalesced count through the real latency sink", async () => {
		vi.resetModules();
		const [{ handleNotifyOpen }, latencyLogger] = await Promise.all([
			import("../../../clients/lsp/client.js"),
			import("../../../clients/latency-logger.js"),
		]);
		flushLatencyLog = latencyLogger.flushLatencyLog;
		const state = createMockState();
		openDocumentRecords(state).openDocuments.add(TEST_KEY);
		openDocumentRecords(state).documentVersions.set(TEST_KEY, 0);

		await Promise.all([
			handleNotifyOpen(state, TEST_FILE, "v1", "typescript"),
			handleNotifyOpen(state, TEST_FILE, "v2", "typescript"),
			handleNotifyOpen(state, TEST_FILE, "v3", "typescript"),
		]);
		await latencyLogger.flushLatencyLog();

		const records = fs
			.readFileSync(path.join(getGlobalPiLensDir(), "latency.log"), "utf8")
			.split("\n")
			.filter(Boolean)
			.map((line) => JSON.parse(line) as Record<string, unknown>);
		const record = records.find(
			(entry) => entry.phase === "lsp_document_send",
		) as { metadata?: { coalescedCount?: number } } | undefined;
		expect(record?.metadata?.coalescedCount).toBe(2);
	});

	// #3405 r1: a save with no content (`notify.save`) that merges into an
	// unsent push folds no send into it, so the count names superseded content
	// sends only.
	it("does not count a merged save as a coalesced send", async () => {
		vi.resetModules();
		const [{ handleNotifyOpen, handleNotifySave }, latencyLogger] =
			await Promise.all([
				import("../../../clients/lsp/client.js"),
				import("../../../clients/latency-logger.js"),
			]);
		flushLatencyLog = latencyLogger.flushLatencyLog;
		const state = createMockState();
		state.saveOptions = { includeText: false };
		openDocumentRecords(state).openDocuments.add(TEST_KEY);
		openDocumentRecords(state).documentVersions.set(TEST_KEY, 0);

		await Promise.all([
			handleNotifyOpen(state, TEST_FILE, "v1", "typescript"),
			handleNotifyOpen(state, TEST_FILE, "v2", "typescript"),
			handleNotifySave(state, TEST_FILE),
		]);
		await latencyLogger.flushLatencyLog();

		const records = fs
			.readFileSync(path.join(getGlobalPiLensDir(), "latency.log"), "utf8")
			.split("\n")
			.filter(Boolean)
			.map((line) => JSON.parse(line) as Record<string, unknown>);
		const record = records.find(
			(entry) => entry.phase === "lsp_document_send",
		) as { metadata?: { coalescedCount?: number } } | undefined;
		expect(record?.metadata?.coalescedCount).toBe(1);
	});
});
