/**
 * The wiring of `liveAdvisories` through `runScannerEvents` (#6475, #6808
 * review): only a tool that fetches an advisory database may ignore an
 * unplanted advisory on a clean read, and the row prints what it ignored.
 *
 * Recurrence prevented: passing `advisories` for every tool loosened all clean
 * reads and no test failed. The tool run is the `scan` argument, so no scanner
 * and no child process starts; the projects are written for real.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { SCANNER_EVENTS } from "../../scripts/lib/smoke-scanner-events.mjs";
import { runScannerEvents } from "../../scripts/lib/smoke-scanner-run.mjs";

const events: Record<string, object> = SCANNER_EVENTS;
const spec = events.gitleaks;
afterEach(() => {
	events.gitleaks = spec;
});

const found = (...ids: string[]) => ({ "found.json": ids.join(",") });
// Reports the ids the project names, as the tool's scan would.
const scan = async (_event: string, _tool: string, root: string) => ({
	text: "",
	ran: true,
	diagnostics: fs
		.readFileSync(path.join(root, "found.json"), "utf8")
		.split(",")
		.map((id) => ({
			filePath: path.join(root, "config.js"),
			rule: `gitleaks:${id}`,
			line: 1,
		})),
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
		scan,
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
