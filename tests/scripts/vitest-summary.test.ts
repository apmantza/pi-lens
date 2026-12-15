import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import {
	parseVitestRunRecord,
	parseVitestSummary,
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
				testsTodo: null,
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
			testsTodo: null,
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

describe("parseVitestRunRecord (#6018)", () => {
	const fixture = (name: string) =>
		readFileSync(join(here, "fixtures", name), "utf8").replaceAll(
			"<ESC>",
			"\u001b",
		);
	// The tail of a real coloured shard log, run 48372979558 shard 4 on
	// windows-latest (vitest 5.1.2): two unhandled errors from one file.
	const unhandledLog = fixture("vitest-unhandled-windows-color.txt");
	// A whole real coloured vitest 5.1.2 log: a nested `describe` whose afterAll
	// throws beside a test that times out, a `describe` whose afterAll throws in
	// a file whose tests pass, and a file-level afterAll that throws.
	const nestedLog = fixture("vitest-nested-suite-color.txt");
	const SUMMARY = [
		" Test Files  1 failed (1)",
		"      Tests  1 failed (1)",
		"   Start at  10:00:00",
		"   Duration  1.00s",
		"",
	].join("\n");
	const withErrors = (n: number) =>
		SUMMARY.replace(
			"   Start at",
			`     Errors  ${n} error${n > 1 ? "s" : ""}\n   Start at`,
		);
	const banner = (title: string) => `⎯⎯⎯⎯⎯ ${title} ⎯⎯⎯⎯⎯`;
	const unhandledSection = (...blocks: string[]) =>
		[
			banner("Unhandled Errors"),
			"",
			"Vitest caught N errors.",
			...blocks,
			"⎯⎯⎯⎯⎯⎯⎯⎯",
		].join("\n");
	const suitesSection = (count: number, ...lines: string[]) =>
		[banner(`Failed Suites ${count}`), "", ...lines, ""].join("\n");

	// Recurrence prevented (R5, #6018 thread PRRT_kwDORt8rec7CEiG3): vitest's
	// JSON report leaves unhandled errors out, so 2 of 6 shards of every probe
	// run carried one nobody read. The console log names each and its file,
	// and its summary carries the shard's own counts.
	it("reads the counts and each unhandled error of a real coloured log", () => {
		expect(unhandledLog).toContain("\u001b[");
		expect(parseVitestRunRecord(unhandledLog)).toEqual({
			files: 378,
			failedFiles: 64,
			failedTests: 330,
			suites: 0,
			errors: 2,
			failedSuites: [],
			unhandledErrors: [
				{
					file: "tests/clients/mcp/ipc.test.ts",
					message: "Error: write EPIPE",
				},
				{
					file: "tests/clients/mcp/ipc.test.ts",
					message: expect.stringMatching(
						/^Error: listen EACCES: permission denied /,
					),
				},
			],
		});
	});

	// Recurrence prevented (CR13, #6018 thread PRRT_kwDORt8rec7CFZTX): a
	// `describe` whose hook threw leaves no trace in the JSON report (its file
	// message is empty), so the error beside a timed-out test read clean. The
	// console's `Failed Suites` section is its only record.
	it("names each failed suite of a real log, nested ones with their describe path", () => {
		expect(nestedLog).toContain("\u001b[");
		expect(parseVitestRunRecord(nestedLog)).toEqual({
			files: 3,
			failedFiles: 3,
			failedTests: 2,
			suites: 3,
			errors: 0,
			failedSuites: [
				{
					file: "tests/nested.test.ts",
					suite: "outer > inner",
					message: "Error: nested afterAll REAL failure",
				},
				{
					file: "tests/nested2.test.ts",
					suite: "only-pass",
					message: "Error: nested afterAll REAL failure 2",
				},
				{
					file: "tests/top.test.ts",
					suite: null,
					message: "Error: file-level afterAll failure",
				},
			],
			unhandledErrors: [],
		});
	});

	// Recurrence prevented (CR14, #6018 thread PRRT_kwDORt8rec7CFZTa): a log
	// cut between `Test Files` and `Errors` read as "no unhandled error". A
	// summary is whole only once its `Duration` line is there; a log cut
	// anywhere before that has no counts.
	it("answers null for a log cut anywhere before the end of its summary", () => {
		const whole = `${unhandledSection(banner("Uncaught Exception"), "Error: x")}\n${withErrors(1)}`;
		expect(parseVitestRunRecord(whole)?.errors).toBe(1);
		const summaryAt = whole.indexOf(" Test Files");
		for (const marker of ["Test Files", "Tests ", "Errors", "Start at"]) {
			const at = whole.indexOf("\n", whole.indexOf(marker, summaryAt));
			expect(parseVitestRunRecord(whole.slice(0, at + 1)), marker).toBeNull();
		}
		expect(parseVitestRunRecord("RUN  v5.1.2\n ✓ a.test.ts\n")).toBeNull();
		// A `Test Files` line with no total is not a count this reader knows,
		// and a summary without its `Tests` line is not whole.
		expect(
			parseVitestRunRecord(SUMMARY.replace("1 failed (1)", "1 failed")),
		).toBeNull();
		expect(
			parseVitestRunRecord(SUMMARY.replace(/^ +Tests .*\n/m, "")),
		).toBeNull();
		// No failure at all: every count zero.
		expect(
			parseVitestRunRecord(
				SUMMARY.replace("1 failed (1)", "2 passed (2)").replace(
					"1 failed (1)",
					"5 passed (5)",
				),
			),
		).toMatchObject({ files: 2, failedFiles: 0, failedTests: 0, errors: 0 });
	});

	// Recurrence prevented (N1, #6018 verify round 4): vitest prints a throwing
	// globalSetup teardown's `error during close` AFTER `Duration`, outside
	// every count, and exits 1, which a night with baselined reds always does.
	// tests-tree-write-guard-setup.ts and git-config-guard-setup.ts throw
	// there by design, so a night that tripped one read clean. The tail after
	// `Duration` admits only the json reporter's line and blanks.
	it("answers null when anything but the json reporter's line follows Duration", () => {
		const jsonLine = "JSON report written to /work/run/vitest-results.json";
		// A real coloured vitest 5.1.2 log whose teardown threw.
		const closeLog = fixture("vitest-close-error-color.txt");
		expect(closeLog).toContain("error during close");
		expect(parseVitestRunRecord(closeLog)).toBeNull();
		// The same run before the teardown printed anything: a whole record.
		const upToJson = closeLog.slice(0, closeLog.indexOf("error during close"));
		expect(parseVitestRunRecord(upToJson)).toMatchObject({
			files: 2,
			failedFiles: 1,
			failedTests: 1,
		});
		// Known-good tails: the one line, blanks around it, and no line at all.
		for (const tail of [
			"",
			"\n" + jsonLine + "\n",
			"\n\n" + jsonLine + "\n\n  \n",
			"\n" + jsonLine + "\n" + jsonLine + "\n",
		])
			expect(
				parseVitestRunRecord(SUMMARY + tail),
				JSON.stringify(tail),
			).not.toBeNull();
		// Everything else is unrecognised: a close error, a stray word, a
		// second `Duration`, a line before or after the known one, a near
		// miss of the known spelling, and text indented under it.
		for (const tail of [
			"error during close Error: x\n",
			jsonLine + "\nerror during close Error: x\n    at teardown (a.ts:1:1)\n",
			"error during close Error: x\n" + jsonLine + "\n",
			"done\n",
			"   Duration  2.00s\n",
			"JSON report written\n",
			"JSON report written to\n",
			"  " + jsonLine + "\nx\n",
			jsonLine + "\n\u0000\n",
		])
			expect(parseVitestRunRecord(SUMMARY + "\n" + tail), tail).toBeNull();
	});

	// The lines vitest prints for a failed suite: with its project label
	// (coloured, which leaves the bare name, or `|name|` without colour), grouped
	// under one shared error, a suite with two errors (two blocks, counted
	// once), a repeated error (`(2 times)`), and a name this reader does not
	// know, which keeps a null file and still counts.
	it("reads every FAIL line form of the section, counting a suite once", () => {
		const log = [
			suitesSection(
				5,
				" FAIL   default  tests/a.test.ts [ tests/a.test.ts ]",
				" FAIL  |unit| tests/b.test.ts > outer > inner",
				"Error: shared",
				" ❯ tests/b.test.ts:3:1",
				"",
				"⎯⎯⎯⎯⎯⎯⎯⎯⎯⎯[1/4]⎯",
				"",
				" FAIL  tests/c.test.ts > census (#5231)",
				"HookTimeoutError: Hook timed out in 180000ms.",
				"",
				" FAIL  tests/c.test.ts > census (#5231)",
				"Error: second",
				"",
				" FAIL   wall-clock-budget  tests/d.test.ts > s (2 times)",
				"Error: twice",
				"",
				" FAIL  something we do not know",
				"Error: odd",
			),
			banner("Failed Tests 1"),
			"",
			" FAIL  tests/z.test.ts > a test",
			"AssertionError: not a suite",
			SUMMARY,
		].join("\n");
		expect(parseVitestRunRecord(log)?.failedSuites).toEqual([
			{ file: "tests/a.test.ts", suite: null, message: "Error: shared" },
			{
				file: "tests/b.test.ts",
				suite: "outer > inner",
				message: "Error: shared",
			},
			{
				file: "tests/c.test.ts",
				suite: "census (#5231)",
				message: "HookTimeoutError: Hook timed out in 180000ms.",
			},
			{ file: "tests/d.test.ts", suite: "s", message: "Error: twice" },
			{ file: null, suite: "something we do not know", message: "Error: odd" },
		]);
		expect(parseVitestRunRecord(log)?.suites).toBe(5);
	});

	// Recurrence prevented: gates fail closed. The lists are what was printed,
	// never padded or trimmed to the counts, so a caller can see a section
	// printed short.
	it("lists what the sections printed, apart from the counts", () => {
		const log = [
			suitesSection(
				2,
				" FAIL  tests/a.test.ts [ tests/a.test.ts ]",
				"Error: one",
			),
			unhandledSection(
				banner("Unhandled Rejection"),
				"Error: boom",
				" ❯ x.js:1:1",
			),
			withErrors(3),
		].join("\n");
		expect(parseVitestRunRecord(log)).toMatchObject({
			suites: 2,
			errors: 3,
			failedSuites: [
				{ file: "tests/a.test.ts", suite: null, message: "Error: one" },
			],
			unhandledErrors: [{ file: null, message: "Error: boom" }],
		});
		// Counted errors with no section printed: none listed, so the caller
		// sees 0 of 2 rather than the other sections' banners read as errors.
		const unprinted = [
			"RUN  v5.1.2",
			suitesSection(
				1,
				" FAIL  tests/a.test.ts [ tests/a.test.ts ]",
				"Error: one",
			),
			withErrors(2),
		].join("\n");
		expect(parseVitestRunRecord(unprinted)).toMatchObject({
			errors: 2,
			unhandledErrors: [],
		});
	});

	// Recurrence prevented: a failing test that quotes a nested vitest
	// transcript (the mutate and pre-push tests do) prints its own section and
	// summary before the run's; only the run's own summary counts.
	it("reads the run's own summary, not a transcript a failing test quoted", () => {
		const quoted = [
			unhandledSection(
				banner("Uncaught Exception"),
				"Error: quoted",
				'This error originated in "tests/q.test.ts" test file. It does not mean ...',
			),
			withErrors(1),
		].join("\n");
		expect(parseVitestRunRecord(`${quoted}\n${SUMMARY}`)).toMatchObject({
			errors: 0,
			unhandledErrors: [],
		});
		expect(parseVitestRunRecord(quoted)?.unhandledErrors).toEqual([
			{ file: "tests/q.test.ts", message: "Error: quoted" },
		]);
		// The run's own section is the last one before its summary.
		const own = unhandledSection(banner("Uncaught Exception"), "Error: real");
		expect(
			parseVitestRunRecord(`${quoted}\n${own}\n${withErrors(1)}`)
				?.unhandledErrors,
		).toEqual([{ file: null, message: "Error: real" }]);
		// So is its own Failed Suites section, after any a test printed.
		const quotedSuites = suitesSection(
			1,
			" FAIL  tests/q.test.ts [ tests/q.test.ts ]",
			"Error: quoted",
		);
		const ownSuites = suitesSection(
			1,
			" FAIL  tests/r.test.ts > s",
			"Error: real",
		);
		expect(
			parseVitestRunRecord(`${quotedSuites}\n${ownSuites}\n${SUMMARY}`)
				?.failedSuites,
		).toEqual([
			{ file: "tests/r.test.ts", suite: "s", message: "Error: real" },
		]);
	});
});
