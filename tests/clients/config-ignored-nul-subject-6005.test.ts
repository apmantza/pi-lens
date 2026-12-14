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
 * unreadable ancestor or a cyclic link) that never happened.
 *
 * `logLatency` returns before it normalizes anything in test mode, so this file
 * asserts the seam the row carries — the `filePath` the ledger passes — and then
 * runs the production `normalizeLoggedPath` over exactly that value, which is
 * the step whose tally went wrong. The row keeps the whole subject in
 * `metadata.subject`, so only its `filePath` narrows.
 */
import * as path from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";

const logLatency = vi.hoisted(() => vi.fn());
vi.mock("../../clients/latency-logger.js", async (importOriginal) => ({
	...(await importOriginal()),
	logLatency,
}));

import {
	getDegradationSummary,
	recordDegradationOnce,
	resetDegradationLedger,
} from "../../clients/degradation-ledger.js";
import {
	getPathIdentityFallbacks,
	normalizeLoggedPath,
	resetPathIdentityFallbacks,
} from "../../clients/path-utils.js";

interface DurableRow {
	type?: string;
	phase?: string;
	filePath?: string;
	metadata?: Record<string, unknown>;
}

const FILE = path.join(
	path.sep,
	"home",
	"dev",
	"checkouts",
	"project",
	".pi-lens.json",
);

function durableRow(): DurableRow {
	expect(logLatency).toHaveBeenCalledOnce();
	return logLatency.mock.calls[0]?.[0] as DurableRow;
}

beforeEach(() => {
	resetDegradationLedger();
	resetPathIdentityFallbacks();
	logLatency.mockClear();
});

describe("a keyed config subject is not logged as a path (#6005)", () => {
	it("names only the file in the row's path and keeps the whole subject in metadata", () => {
		recordDegradationOnce({
			kind: "config-ignored",
			subject: `${FILE}\0startup.mode`,
			reason: "unknown key",
		});

		const row = durableRow();
		expect(row.type).toBe("phase");
		expect(row.phase).toBe("degradation_ledger");
		expect(row.filePath).toBe(FILE);
		expect(row.metadata?.kind).toBe("config-ignored");
		expect(row.metadata?.subject).toBe(`${FILE}\0startup.mode`);
	});

	it("leaves the identity walk nothing to fall back from for that row", () => {
		recordDegradationOnce({
			kind: "config-ignored",
			subject: `${FILE}\0startup.mode`,
			reason: "unknown key",
		});

		normalizeLoggedPath(durableRow().filePath ?? "");

		expect(getPathIdentityFallbacks()).toEqual([]);
		expect(
			getDegradationSummary().find(
				(group) => group.kind === "path-identity-fallback",
			),
		).toBeUndefined();
	});

	it("still names the file for a whole-file rejection", () => {
		recordDegradationOnce({
			kind: "config-ignored",
			subject: FILE,
			reason: "file is not valid JSON",
		});

		const row = durableRow();
		expect(row.filePath).toBe(FILE);
		expect(row.metadata?.subject).toBe(FILE);
	});
});
