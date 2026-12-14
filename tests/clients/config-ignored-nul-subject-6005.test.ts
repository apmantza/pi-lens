/**
 * #6005: a keyed config notice's `<file>\0<key>` subject is an identity, not a
 * path.
 *
 * Recurrence this file prevents: `warnIgnoredConfigOnce` composes the ledger
 * subject as `file\0key` so that a per-key rejection and a whole-file rejection
 * are distinct rows for one file. The ledger's durable latency mirror then
 * handed that whole subject to `logLatency` as `filePath`, and
 * `normalizeLoggedPath` walks every fully-qualified path through `realpath`: the
 * kernel refuses the NUL byte, `clients/path-utils.ts` tallies a
 * `path-identity-fallback`, and `pilens_health` reports a filesystem fault (an
 * unreadable ancestor or a cyclic link) that never happened. The row keeps the
 * whole subject in `metadata.subject`, so only its `filePath` narrows.
 *
 * The rows are read back from the real sink (`logLatency` writes nothing in
 * test mode), which is why this file turns that mode off for its own cells
 * rather than mocking `clients/latency-logger` (#2547 keeps in-process doubles
 * off this seam).
 */
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	getDegradationSummary,
	recordDegradationOnce,
	resetDegradationLedger,
} from "../../clients/degradation-ledger.js";
import {
	clearLatencyLog,
	flushLatencyLog,
	getLatencyLogPath,
} from "../../clients/latency-logger.js";
import {
	getPathIdentityFallbacks,
	normalizeLoggedPath,
	resetPathIdentityFallbacks,
} from "../../clients/path-utils.js";
import { readNdjsonRows } from "../support/ndjson-rows.js";

// A type alias, not an interface: `readNdjsonRows` constrains its row to
// `Record<string, unknown>`, and an interface carries no index signature.
type DurableRow = {
	phase?: string;
	filePath?: string;
	metadata?: Record<string, unknown>;
};

const FILE = path.join(
	path.sep,
	"home",
	"dev",
	"checkouts",
	"project",
	".pi-lens.json",
);

/** The one `config-ignored` row this test recorded, read from the real sink. */
async function durableRow(): Promise<DurableRow> {
	await flushLatencyLog();
	const { rows, skipped } = readNdjsonRows<DurableRow>(getLatencyLogPath());
	expect(skipped).toBe(0);
	const recorded = rows.filter(
		(row) =>
			row.phase === "degradation_ledger" &&
			row.metadata?.kind === "config-ignored",
	);
	expect(recorded).toHaveLength(1);
	return recorded[0] as DurableRow;
}

beforeEach(async () => {
	// `logLatency` returns before it normalizes anything in test mode, so the
	// row this seam writes only exists with the mode off (the same switch
	// `tests/clients/test-runner-python-environment.test.ts` flips).
	vi.stubEnv("PI_LENS_TEST_MODE", "0");
	resetDegradationLedger();
	resetPathIdentityFallbacks();
	clearLatencyLog();
	await flushLatencyLog();
});

afterEach(() => {
	vi.unstubAllEnvs();
	resetDegradationLedger();
});

describe("a keyed config subject is not logged as a path (#6005)", () => {
	it("names only the file in the row's path and keeps the whole subject in metadata", async () => {
		recordDegradationOnce({
			kind: "config-ignored",
			subject: `${FILE}\0startup.mode`,
			reason: "unknown key",
		});

		const row = await durableRow();
		expect(row.filePath).toBe(FILE);
		expect(row.metadata?.kind).toBe("config-ignored");
		expect(row.metadata?.subject).toBe(`${FILE}\0startup.mode`);
	});

	it("leaves the identity walk nothing to fall back from for that row", async () => {
		recordDegradationOnce({
			kind: "config-ignored",
			subject: `${FILE}\0startup.mode`,
			reason: "unknown key",
		});

		normalizeLoggedPath((await durableRow()).filePath ?? "");

		expect(getPathIdentityFallbacks()).toEqual([]);
		expect(
			getDegradationSummary().find(
				(group) => group.kind === "path-identity-fallback",
			),
		).toBeUndefined();
	});

	it("still names the file for a whole-file rejection", async () => {
		recordDegradationOnce({
			kind: "config-ignored",
			subject: FILE,
			reason: "file is not valid JSON",
		});

		const row = await durableRow();
		expect(row.filePath).toBe(FILE);
		expect(row.metadata?.subject).toBe(FILE);
	});
});
