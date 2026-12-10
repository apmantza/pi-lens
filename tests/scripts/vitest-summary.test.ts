import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
	parseVitestSummary,
	parseVitestUnhandledErrors,
} from "../../scripts/lib/vitest-summary.mjs";

const here = dirname(fileURLToPath(import.meta.url));

describe("parseVitestSummary (#4087)", () => {
	const load = (name: string) =>
		readFileSync(join(here, "fixtures", name), "utf8").replaceAll(
			"<ESC>",
			"\u001b",
		);
	const ID = "default::tests/scripts/zz-probe-4087.test.ts › probe red";

	// Recurrence: #4087. CI colours Vitest, and escape codes split `Tests` from
	// its counts; one real FORCE_COLOR=1 run and its plain twin must parse alike.
	it.each(["vitest-mixed-plain.txt", "vitest-mixed-color.txt"])(
		"reads counts, ids and files from the real transcript %s",
		(name) => {
			expect(parseVitestSummary(load(name))).toEqual({
				noTests: false,
				testsFailed: 1,
				testsPassed: 2,
				testsSkipped: 1,
				failedTestsHeader: 1,
				suitesFailed: null,
				filesFailed: 1,
				unhandledErrors: null,
				failureIds: [ID],
				failedFiles: ["tests/scripts/zz-probe-4087.test.ts"],
			});
		},
	);

	it("strips Actions timestamps and CRLF from a coloured transcript", () => {
		const log = load("vitest-mixed-color.txt")
			.split("\n")
			.map((line) => `2026-10-07T09:33:20.0019603Z ${line}`)
			.join("\r\n");
		expect(parseVitestSummary(log)).toMatchObject({
			testsFailed: 1,
			testsPassed: 2,
			filesFailed: 1,
			failureIds: [ID],
		});
	});

	it("reports an absent summary as null, never as zero", () => {
		expect(parseVitestSummary("Vitest crashed\n")).toEqual({
			noTests: false,
			testsFailed: null,
			testsPassed: null,
			testsSkipped: null,
			failedTestsHeader: null,
			suitesFailed: null,
			filesFailed: null,
			unhandledErrors: null,
			failureIds: [],
			failedFiles: [],
		});
	});

	it.each([
		["\u001b[2m      Tests \u001b[22m \u001b[33mno tests\u001b[39m\n", true],
		["      Tests  0 tests\n", true],
		["      Tests  1 passed (1)\n", false],
	])("detects a run with no tests (%j)", (log, expected) => {
		expect(parseVitestSummary(log).noTests).toBe(expected);
	});

	it("takes a failing file from FAIL and inline suite lines, not stack frames", () => {
		const log =
			" FAIL  |default| tests/a.test.ts > t\n" +
			" \u001b[31m❯\u001b[39m |default| tests/b.test.ts (2 tests | 1 failed) 8ms\n" +
			" ❯ tests/c.test.ts:5:35\n";
		expect(parseVitestSummary(log).failedFiles).toEqual([
			"tests/a.test.ts",
			"tests/b.test.ts",
		]);
	});

	// Recurrence: PR #4109 review F1. Master's ci-test-diff skipped any `Tests`
	// line that was not `Tests N failed`, and its Windows count took the last
	// one; a first-`Tests`-line rule read a prose line, or a nested summary a
	// failing assertion quoted, instead of the run's own (printed last).
	it("skips a prose Tests line around the real summary", () => {
		const log =
			"Tests are great\n  Tests  the harness prints this\n      Tests  1 failed | 2 passed (3)\nTests are great again\n";
		expect(parseVitestSummary(log)).toMatchObject({
			testsFailed: 1,
			testsPassed: 2,
			noTests: false,
		});
	});

	it("takes the last summary when a nested one is printed before it", () => {
		const nested =
			"Tests  5 passed (5)\n FAIL  tests/a.test.ts > x\n Test Files  1 failed (1)\n      Tests  1 failed | 4 passed (5)\n";
		expect(parseVitestSummary(nested)).toMatchObject({
			testsFailed: 1,
			testsPassed: 4,
			filesFailed: 1,
		});
		// The other direction: a nested failure must not outlive a green run.
		const green =
			"Tests  1 failed | 4 passed (5)\n\n      Tests  5 passed (5)\n";
		expect(parseVitestSummary(green)).toMatchObject({
			testsFailed: null,
			testsPassed: 5,
		});
	});
});

describe("parseVitestUnhandledErrors (#6018)", () => {
	// The tail of a real coloured shard log, run 48372979558 shard 4 on
	// windows-latest (vitest 5.1.2): two unhandled errors from one file.
	const real = readFileSync(
		join(here, "fixtures", "vitest-unhandled-windows-color.txt"),
		"utf8",
	).replaceAll("<ESC>", "\u001b");
	const SUMMARY = " Test Files  1 failed (1)\n      Tests  1 failed (1)\n";
	const banner = (title: string) => `⎯⎯⎯⎯⎯ ${title} ⎯⎯⎯⎯⎯`;
	const section = (...blocks: string[]) =>
		[
			banner("Unhandled Errors"),
			"",
			"Vitest caught N errors.",
			...blocks,
			"⎯⎯⎯⎯⎯⎯⎯⎯",
		].join("\n");

	// Recurrence prevented (R5, #6018 thread PRRT_kwDORt8rec7CEiG3): vitest's
	// JSON report leaves unhandled errors out, so 2 of 6 shards of every probe
	// run carried one nobody read. The console log names each and its file.
	it("names each unhandled error of a real coloured log and the file it came from", () => {
		expect(real).toContain("\u001b[");
		const errors = parseVitestUnhandledErrors(real);
		expect(errors).toEqual([
			{ file: "tests/clients/mcp/ipc.test.ts", message: "Error: write EPIPE" },
			{
				file: "tests/clients/mcp/ipc.test.ts",
				message: expect.stringMatching(
					/^Error: listen EACCES: permission denied /,
				),
			},
		]);
	});

	// Recurrence prevented: a log cut before vitest's summary (a killed shard)
	// cannot say it had no unhandled error; a summary with no `Errors` line can.
	it("answers null for a log with no summary and none for a summary without errors", () => {
		expect(
			parseVitestUnhandledErrors("RUN  v5.1.2\n ✓ a.test.ts\n"),
		).toBeNull();
		expect(parseVitestUnhandledErrors(SUMMARY)).toEqual([]);
	});

	// Recurrence prevented: gates fail closed. An error the section did not
	// print in full, or printed with no origin, is still listed, never dropped.
	it("lists an error with no origin, and every error the summary counts that the section did not print", () => {
		const log = [
			section(banner("Unhandled Rejection"), "Error: boom", " ❯ x.js:1:1"),
			SUMMARY + "     Errors  3 errors\n",
		].join("\n");
		expect(parseVitestUnhandledErrors(log)).toEqual([
			{ file: null, message: "Error: boom" },
			{ file: null, message: "the log printed 1 of 3 unhandled errors" },
			{ file: null, message: "the log printed 1 of 3 unhandled errors" },
		]);
		// A summary count with no section at all, and a two-digit count.
		const unprinted = parseVitestUnhandledErrors(
			`${SUMMARY}     Errors  12 errors\n`,
		);
		expect(unprinted).toHaveLength(12);
		expect(unprinted?.[0]).toEqual({
			file: null,
			message: "the log printed 0 of 12 unhandled errors",
		});
	});

	// Recurrence prevented: a failing test that quotes a nested vitest
	// transcript (the mutate and pre-push tests do) prints its own section and
	// summary before the run's; only the run's own summary counts.
	it("reads the run's own summary, not a transcript a failing test quoted", () => {
		const quoted = [
			section(
				banner("Uncaught Exception"),
				"Error: quoted",
				'This error originated in "tests/q.test.ts" test file. It does not mean ...',
			),
			SUMMARY + "     Errors  1 error\n",
		].join("\n");
		expect(parseVitestUnhandledErrors(`${quoted}\n${SUMMARY}`)).toEqual([]);
		expect(parseVitestUnhandledErrors(quoted)).toEqual([
			{ file: "tests/q.test.ts", message: "Error: quoted" },
		]);
		// The run's own section is the last one before its summary.
		const own = section(banner("Uncaught Exception"), "Error: real");
		expect(
			parseVitestUnhandledErrors(
				`${quoted}\n${own}\n${SUMMARY}     Errors  1 error\n`,
			),
		).toEqual([{ file: null, message: "Error: real" }]);
	});
});
