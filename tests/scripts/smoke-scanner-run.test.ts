/**
 * The wiring of `liveAdvisories` through `runScannerEvents` (#6475, #6808
 * review): only a tool that fetches an advisory database may ignore an
 * unplanted advisory on a clean read, and the row prints what it ignored.
 *
 * Recurrence prevented: passing `advisories` for every tool loosened all clean
 * reads and no test failed. A new file because the case mocks the scan and the
 * process boundary for its whole file, which `smoke-linter-events.test.ts`
 * cannot: it starts real processes. The findings adapter is the built one.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { SCANNER_EVENTS } from "../../scripts/lib/smoke-scanner-events.mjs";
import { runScannerEvents } from "../../scripts/lib/smoke-scanner-run.mjs";

// No scanner and no child runs: the cache holds what the project says it holds.
vi.mock("../../dist/tools/lens-diagnostics.js", () => ({
	createLensDiagnosticsTool: () => ({
		execute: async () => ({ content: [{ text: "" }], details: {} }),
	}),
}));
vi.mock("../../dist/clients/cache-manager.js", () => ({
	CacheManager: class {
		readCache(_key: string, root: string) {
			const file = path.join(root, "found.json");
			return { data: JSON.parse(fs.readFileSync(file, "utf8")) };
		}
	},
}));
vi.mock("node:child_process", async (importOriginal) => ({
	...(await importOriginal<typeof import("node:child_process")>()),
	execFileSync: () => {
		throw new Error("no child in this test");
	},
}));

const events: Record<string, object> = SCANNER_EVENTS;
const spec = events.gitleaks;
afterEach(() => {
	events.gitleaks = spec;
});

const found = (...ids: string[]) => ({
	"found.json": JSON.stringify({
		success: true,
		findings: ids.map((ruleId) => ({
			ruleId,
			file: "config.js",
			startLine: 1,
		})),
	}),
});

async function fixedRow(liveAdvisories: boolean) {
	events.gitleaks = {
		tools: ["gitleaks"],
		cacheKey: "gitleaks",
		liveAdvisories,
		project: found("planted"),
		planted: { file: "config.js", rule: "gitleaks:planted" },
		fixed: found("other"),
		ignored: { none: "not asked here" },
		broken: { none: "not asked here" },
		refusal: {},
		crash: "gitleaks",
		turn: { none: "not asked here" },
	};
	const rows: Array<{ runner: string; state: string; detail: string }> = [];
	await runScannerEvents("gitleaks", {
		rows,
		expected: [],
		snapshotTree: () => new Map(),
	});
	return rows.find((r) => r.runner === "fixed");
}

describe("runScannerEvents' clean read", () => {
	it("fails on an extra finding of a tool with no live advisories", async () => {
		const row = await fixedRow(false);
		expect(row?.state).toBe("fail");
		expect(row?.detail).not.toContain("advisories not planted");
	});

	it("passes and prints what a live advisory tool left out", async () => {
		const row = await fixedRow(true);
		expect(row?.state).toBe("pass");
		expect(row?.detail).toContain("[advisories not planted: gitleaks:other]");
	});
});
