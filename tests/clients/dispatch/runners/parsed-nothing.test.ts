/**
 * #1948: a runner whose parser reads NOTHING out of non-empty tool output must
 * leave a bounded record naming the tool, the exit status, the output length,
 * and the first output line.
 *
 * #1816 closed the adjacent hole — the tool produced no output at all. The one
 * left open hid five parser bugs for months: vale (#1933), taplo, stylelint,
 * phpstan (#1946), sqlfluff. Each received a real report, extracted zero
 * diagnostics, and recorded "succeeded, 0 diagnostics" — byte-for-byte what a
 * genuinely clean file records.
 *
 * The vale case is the reproduction here: `vale --output JSON` exits 1, writes
 * a full JSON report to stdout, and the pre-#1933 parser read a
 * `{ Data: { Files: [...] } }` envelope no vale binary emits. That fixture is
 * still unreadable by the CURRENT parser, so it reproduces the shape without
 * reverting the parser fix.
 *
 * Every assertion below is paired with its negative: a clean run must record
 * NOTHING, or a row per clean save would drown the ledger.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { FactStore } from "../../../../clients/dispatch/fact-store.js";
import { setupTestEnvironment } from "../../test-utils.js";
import { reportEntries } from "../../../support/runner-double.js";

const { safeSpawnAsync, getLinterPolicyForCwd } = vi.hoisted(() => ({
	safeSpawnAsync: vi.fn(),
	getLinterPolicyForCwd: vi.fn(),
}));

vi.mock("../../../../clients/safe-spawn.js", async (importOriginal) => ({
	...(await importOriginal<
		typeof import("../../../../clients/safe-spawn.js")
	>()),
	safeSpawnAsync,
}));

vi.mock("../../../../clients/tool-policy.js", async (importOriginal) => ({
	...(await importOriginal<
		typeof import("../../../../clients/tool-policy.js")
	>()),
	getLinterPolicyForCwd,
	markdownlintConfigArgs: () => [],
	getAutofixCapability: () => ({
		toolSupportsFix: false,
		safePipelineAutofix: false,
		fixKind: "none",
	}),
}));

vi.mock(
	"../../../../clients/dispatch/runners/utils/runner-helpers.js",
	async (importOriginal) => ({
		...(await importOriginal<
			typeof import("../../../../clients/dispatch/runners/utils/runner-helpers.js")
		>()),
		createAvailabilityChecker: (command: string) => ({
			isAvailable: () => true,
			isAvailableAsync: async () => true,
			getCommand: () => command,
		}),
		resolveToolCommandWithInstallFallback: async (
			_cwd: string,
			toolId: string,
		) => toolId,
		findLocalBinUpwards: () => null,
		lspPrimaryCoversFile: () => false,
		resolveAvailableOrInstall: async (_checker: unknown, toolId: string) =>
			toolId,
	}),
);

function createCtx(kind: string, filePath: string, cwd: string) {
	return {
		filePath,
		cwd,
		kind,
		pi: { getFlag: () => false },
		autofix: false,
		deltaMode: true,
		facts: new FactStore(),
		hasTool: async () => true,
		log: () => {},
	};
}

/**
 * The envelope the pre-#1933 vale parser expected and no vale binary emits.
 * Real-looking JSON, meaningful length, unreadable by the parser.
 */
const UNREADABLE_VALE_REPORT = JSON.stringify({
	Data: {
		Files: [
			{
				Path: "doc.md",
				Alerts: [{ Line: 1, Column: 1, Severity: "error", Message: "Wordy" }],
			},
		],
	},
});

/** A real vale report: flat map keyed by the linted path. */
const READABLE_VALE_REPORT = JSON.stringify({
	"doc.md": [
		{
			Line: 1,
			Span: [1, 6],
			Severity: "warning",
			Message: "Wordy",
			Check: "Vale.Terms",
		},
	],
});

/** A real vale report with nothing in it — the clean run. */
const CLEAN_VALE_REPORT = JSON.stringify({ "doc.md": [] });

// `vi.resetModules()` gives each test a FRESH module graph, so the ledger the
// runner writes to is only the same instance when it is imported from inside
// the same test.
async function ledger() {
	const mod = await import("../../../../clients/degradation-ledger.js");
	mod.resetDegradationLedger();
	return mod;
}

function parsedNothingRow(
	summary: {
		getDegradationSummary(): Array<{
			kind: string;
			count: number;
			latestReasons: Array<{ subject: string; reason: string }>;
		}>;
	},
	tool: string,
) {
	const group = summary
		.getDegradationSummary()
		.find((entry) => entry.kind === "runner-parsed-nothing");
	return {
		group,
		row: group?.latestReasons.find((entry) => entry.subject === tool),
	};
}

async function runVale(
	env: { tmpDir: string },
	spawn: { stdout?: string; stderr?: string; status: number | null },
) {
	fs.writeFileSync(path.join(env.tmpDir, ".vale.ini"), "StylesPath = styles\n");
	const filePath = path.join(env.tmpDir, "doc.md");
	fs.writeFileSync(filePath, "Some prose.\n");
	safeSpawnAsync.mockResolvedValue({
		stdout: spawn.stdout ?? "",
		stderr: spawn.stderr ?? "",
		status: spawn.status,
	});
	const runner = (await import("../../../../clients/dispatch/runners/vale.js"))
		.default;
	return runner.run(createCtx("markdown", filePath, env.tmpDir) as never);
}

describe("runner-parsed-nothing (#1948)", () => {
	beforeEach(() => {
		vi.resetModules();
		safeSpawnAsync.mockReset();
		getLinterPolicyForCwd.mockReset();
		getLinterPolicyForCwd.mockReturnValue(null);
	});

	it("records when vale fails and its report parses to zero alerts", async () => {
		const env = setupTestEnvironment("pi-lens-1948-vale-");
		try {
			const summary = await ledger();
			await runVale(env, { status: 1, stdout: UNREADABLE_VALE_REPORT });

			const { row } = parsedNothingRow(summary, "vale");
			expect(
				row,
				"expected a runner-parsed-nothing row for vale",
			).toBeDefined();
			// The reason must answer "which tool, how did it exit, how much did
			// it say, and what did it say first".
			expect(row?.reason).toContain("vale");
			expect(row?.reason).toContain("exited 1");
			expect(row?.reason).toContain(String(UNREADABLE_VALE_REPORT.length));
			expect(row?.reason).toContain("Data");
		} finally {
			env.cleanup();
		}
	});

	// Guard 2 (`if (!status)`). Deleting it makes this red: every clean save of
	// every markdown file would then write a ledger row.
	it("records NOTHING when vale exits 0 with a genuinely clean report", async () => {
		const env = setupTestEnvironment("pi-lens-1948-vale-clean-");
		try {
			const summary = await ledger();
			const result = await runVale(env, {
				status: 0,
				stdout: CLEAN_VALE_REPORT,
			});

			expect(result.status).toBe("succeeded");
			expect(result.diagnostics).toEqual([]);
			expect(parsedNothingRow(summary, "vale").group).toBeUndefined();
		} finally {
			env.cleanup();
		}
	});

	// #6205 F11/F13: vale prints a JSON document for a clean file (fixture
	// vale/real, clean run: `{}`), so a run that printed nothing wrote no
	// report. It was read as a clean file; it reaches no verdict and leaves its
	// one record.
	it("reads vale exit 0 with no output at all as not checked, with its record", async () => {
		const env = setupTestEnvironment("pi-lens-1948-vale-silent-");
		try {
			const summary = await ledger();
			const result = await runVale(env, { status: 0, stdout: "" });

			expect(result.status).toBe("skipped");
			expect(result.skipFault).toBe("report-unreadable");
			expect(parsedNothingRow(summary, "vale").group?.count).toBe(1);
		} finally {
			env.cleanup();
		}
	});

	// Guard 1 (`if (parsedCount > 0)`). Deleting it makes this red.
	it("records NOTHING when a failing run DOES yield findings", async () => {
		const env = setupTestEnvironment("pi-lens-1948-vale-findings-");
		try {
			const summary = await ledger();
			const result = await runVale(env, {
				status: 1,
				stdout: READABLE_VALE_REPORT,
			});

			expect(result.diagnostics.length).toBeGreaterThan(0);
			expect(parsedNothingRow(summary, "vale").group).toBeUndefined();
		} finally {
			env.cleanup();
		}
	});

	// Blast radius: a permanently broken parser must cost ONE ledger row, not
	// one per dispatched file.
	it("keeps one bounded row per tool across repeated unparsable runs", async () => {
		const env = setupTestEnvironment("pi-lens-1948-vale-bound-");
		try {
			const summary = await ledger();
			for (let i = 0; i < 25; i += 1) {
				await runVale(env, { status: 1, stdout: UNREADABLE_VALE_REPORT });
			}
			const { group, row } = parsedNothingRow(summary, "vale");
			expect(
				group?.latestReasons.filter((entry) => entry.subject === "vale"),
			).toHaveLength(1);
			expect(group?.count).toBe(25);
			expect(row?.reason).toContain("(count: 25)");
		} finally {
			env.cleanup();
		}
	});

	// The record does NOT displace #1816's: a tool that produced nothing at all
	// still lands under `runner-empty-result`, so the two questions stay
	// separable in the ledger.
	it("leaves the no-output case with runner-empty-result, not this kind", async () => {
		const env = setupTestEnvironment("pi-lens-1948-vale-empty-");
		try {
			const summary = await ledger();
			const result = await runVale(env, {
				status: 1,
				stderr: "E100 [vale] runtime error",
			});

			expect(result.status).toBe("skipped");
			expect(parsedNothingRow(summary, "vale").group).toBeUndefined();
			expect(
				summary
					.getDegradationSummary()
					.find((entry) => entry.kind === "runner-empty-result"),
			).toBeDefined();
		} finally {
			env.cleanup();
		}
	});

	// taplo's exit 1 means "this file is INVALID", so claiming clean would be an
	// outright lie. Since #5411 it gets the verdict every JSON runner gets
	// (failed/parser_error) and still leaves the #1948 row.
	it("taplo fails with a parse error AND records when its failing output parses to nothing", async () => {
		const env = setupTestEnvironment("pi-lens-1948-taplo-");
		try {
			const summary = await ledger();
			const filePath = path.join(env.tmpDir, "config.toml");
			fs.writeFileSync(filePath, "a = 1\n");
			safeSpawnAsync.mockResolvedValue({
				stdout: "",
				// Real taplo tracing output for a schema it could not load: no
				// codespan block, so the parser draws nothing from it.
				stderr:
					"WARN failed to load schema `https://example.invalid/s.json`: request failed\n",
				status: 1,
			});
			const runner = (
				await import("../../../../clients/dispatch/runners/taplo.js")
			).default;
			const result = await runner.run(
				createCtx("toml", filePath, env.tmpDir) as never,
			);

			expect(result.status).toBe("failed");
			expect(result.failureKind).toBe("parser_error");
			expect(result.diagnostics.map((d) => d.id)).toEqual([
				"taplo:parse-error:1",
			]);
			const { row } = parsedNothingRow(summary, "taplo");
			expect(row?.reason).toContain("exited 1");
			expect(row?.reason).toContain("failed to load schema");
		} finally {
			env.cleanup();
		}
	});
});

/**
 * Round 2, finding F1. The first sweep watched `skipUnlessToolRan` alone, so
 * six runners on `spawnFailedWithNoOutput` opted out silently. Two of them
 * carried the live hole. These two cases pin the hole shut with real output
 * shapes, not with the sweep's static scan.
 */
describe("runners that reached the gate through spawnFailedWithNoOutput (#1948 F1)", () => {
	beforeEach(() => {
		vi.resetModules();
		safeSpawnAsync.mockReset();
		getLinterPolicyForCwd.mockReset();
		getLinterPolicyForCwd.mockReturnValue(null);
	});

	// Real `tflint --format=json` payload for a plugin or config failure: the
	// report IS valid JSON with an empty `issues` array and a populated
	// `errors` array the parser never reads. Exit 1, 0 diagnostics, reported
	// clean Terraform.
	const TFLINT_ERROR_REPORT = JSON.stringify({
		issues: [],
		errors: [
			{
				message:
					'Failed to load plugin "aws"; plugin binary not found in .tflint.d',
			},
		],
	});

	it("tflint records when its JSON carries errors the parser never reads", async () => {
		const env = setupTestEnvironment("pi-lens-1948-tflint-");
		try {
			const summary = await ledger();
			const filePath = path.join(env.tmpDir, "main.tf");
			fs.writeFileSync(filePath, 'resource "null_resource" "a" {}\n');
			safeSpawnAsync.mockResolvedValue({
				stdout: TFLINT_ERROR_REPORT,
				stderr: "",
				status: 1,
			});
			const runner = (
				await import("../../../../clients/dispatch/runners/tflint.js")
			).default;
			const result = await runner.run(
				createCtx("terraform", filePath, env.tmpDir) as never,
			);

			// #1839: the parsed-nothing degradation record still fires, AND the
			// result is no longer silently clean — a nonzero exit whose report
			// carries errors our parser never read surfaces as failed with an
			// explicit parse-error diagnostic.
			expect(result.status).toBe("failed");
			expect(result.diagnostics).toHaveLength(1);
			expect(result.diagnostics[0]).toMatchObject({
				id: "tflint:parse-error:1",
				severity: "warning",
				semantic: "warning",
			});
			const { row } = parsedNothingRow(summary, "tflint");
			expect(
				row,
				"expected a runner-parsed-nothing row for tflint",
			).toBeDefined();
			expect(row?.reason).toContain("exited 1");
			expect(row?.reason).toContain("Failed to load plugin");
		} finally {
			env.cleanup();
		}
	});

	it("tflint records NOTHING on a clean exit-0 report", async () => {
		const env = setupTestEnvironment("pi-lens-1948-tflint-clean-");
		try {
			const summary = await ledger();
			const filePath = path.join(env.tmpDir, "main.tf");
			fs.writeFileSync(filePath, 'resource "null_resource" "a" {}\n');
			safeSpawnAsync.mockResolvedValue({
				stdout: JSON.stringify({ issues: [], errors: [] }),
				stderr: "",
				status: 0,
			});
			const runner = (
				await import("../../../../clients/dispatch/runners/tflint.js")
			).default;
			const result = await runner.run(
				createCtx("terraform", filePath, env.tmpDir) as never,
			);

			expect(result.status).toBe("succeeded");
			expect(parsedNothingRow(summary, "tflint").group).toBeUndefined();
		} finally {
			env.cleanup();
		}
	});

	// #4522 review F2: exit 1 is admitted and fails as parser_error (#5411, was a
	// skip) when the parser reads nothing, so the record is runner-parsed-nothing.
	it("detekt records when a config failure yields no parsable finding", async () => {
		const env = setupTestEnvironment("pi-lens-1948-detekt-");
		try {
			const summary = await ledger();
			fs.writeFileSync(path.join(env.tmpDir, "detekt.yml"), "build:\n");
			const filePath = path.join(env.tmpDir, "Main.kt");
			fs.writeFileSync(filePath, "fun main() {}\n");
			safeSpawnAsync.mockResolvedValue({
				stdout: "",
				stderr:
					'Exception in thread "main" InvalidConfig: Run failed with 1 invalid config property.\n',
				status: 1,
			});
			const runner = (
				await import("../../../../clients/dispatch/runners/detekt.js")
			).default;
			const result = await runner.run(
				createCtx("kotlin", filePath, env.tmpDir) as never,
			);

			expect(result.status).toBe("failed");
			expect(result.failureKind).toBe("parser_error");
			const { row } = parsedNothingRow(summary, "detekt");
			expect(
				row,
				"expected a runner-parsed-nothing row for detekt",
			).toBeDefined();
			expect(row?.reason).toContain("invalid config property");
		} finally {
			env.cleanup();
		}
	});
});

describe("recordParsedNothing rule (#1948)", () => {
	beforeEach(() => {
		vi.resetModules();
	});

	async function helper() {
		const summary = await ledger();
		const mod =
			await import("../../../../clients/dispatch/runners/utils/tool-failure.js");
		return { summary, recordParsedNothing: mod.recordParsedNothing };
	}

	// Guard 3 (`if (!text.trim())`). Deleting it makes this red: the no-output
	// case would be recorded twice, once here and once as runner-empty-result.
	it("returns false and records nothing when the output is empty", async () => {
		const { summary, recordParsedNothing } = await helper();
		expect(
			recordParsedNothing({
				tool: "ruff",
				status: 2,
				output: "   \n  ",
				parsedCount: 0,
			}),
		).toBe(false);
		expect(summary.getDegradationSummary()).toEqual([]);
	});

	it("returns false when no exit status ever arrived", async () => {
		const { summary, recordParsedNothing } = await helper();
		expect(
			recordParsedNothing({
				tool: "ruff",
				status: null,
				output: "something",
				parsedCount: 0,
			}),
		).toBe(false);
		expect(summary.getDegradationSummary()).toEqual([]);
	});

	it("carries extra identity fields into the reason", async () => {
		const { summary, recordParsedNothing } = await helper();
		expect(
			recordParsedNothing({
				tool: "ruff",
				status: 2,
				output: "ruff said something we cannot read",
				parsedCount: 0,
				fields: { source: "managed" },
			}),
		).toBe(true);
		const { row } = parsedNothingRow(summary, "ruff");
		expect(row?.reason).toContain("source=managed");
	});
});

/**
 * #4522 matrix cells for detekt, fed by captured bytes through the production
 * runner. Exit 2 is detekt's findings class and exit 1 is its tool-error class
 * (a malformed config, an exception): `detekt --input … --config …` with an
 * invalid detekt.yml exits 1, prints nothing on stdout, and writes the
 * InvalidConfigurationError on stderr. The exit-1 bytes are
 * `tests/fixtures/runner-exit-codes/detekt/broken-config.captured.json`.
 *
 * Recurrence: exit 1 was admitted in the `ran` set and read clean (the
 * "an unanswered tool read clean" red of the tool-state matrix, #4522).
 */
describe("detekt captured exit-code matrix (#4522)", () => {
	beforeEach(() => {
		vi.resetModules();
		safeSpawnAsync.mockReset();
		getLinterPolicyForCwd.mockReset();
		getLinterPolicyForCwd.mockReturnValue(null);
	});

	function fixtureUrl(relative: string): URL {
		return new URL(relative, import.meta.url);
	}

	it("fails with a parse error, never reads clean, when detekt exits 1 on a malformed config", async () => {
		const env = setupTestEnvironment("pi-lens-4522-detekt-exit1-");
		try {
			const summary = await ledger();
			const captured = JSON.parse(
				fs.readFileSync(
					fixtureUrl(
						"../../../fixtures/runner-exit-codes/detekt/broken-config.captured.json",
					),
					"utf8",
				),
			) as { exitCode: number; stdout: string; stderr: string };
			expect(captured.exitCode).toBe(1);
			fs.cpSync(
				fileURLToPath(
					fixtureUrl("../../../fixtures/runner-exit-codes/detekt/workspace/"),
				),
				env.tmpDir,
				{ recursive: true },
			);
			const filePath = path.join(env.tmpDir, "Bad.kt");
			safeSpawnAsync.mockResolvedValue({
				stdout: captured.stdout.split("__WORKSPACE__").join(env.tmpDir),
				stderr: captured.stderr.split("__WORKSPACE__").join(env.tmpDir),
				status: captured.exitCode,
			});
			const runner = (
				await import("../../../../clients/dispatch/runners/detekt.js")
			).default;
			const result = await runner.run(
				createCtx("kotlin", filePath, env.tmpDir) as never,
			);

			expect(
				result.status,
				"detekt exit 1 on a malformed config reads as a completed analysis: an unanswered tool read clean",
			).toBe("failed");
			// #5411: the same verdict every JSON runner gives a nonzero exit whose
			// output cannot be read; it was a skip before.
			expect(result.failureKind).toBe("parser_error");
			// #4522 T4: the run's own record, not any degradation row. A different
			// kind (another tool's, or a different detekt record) must red here.
			const { group, row } = parsedNothingRow(summary, "detekt");
			expect(
				group,
				"the failed run is recorded as runner-parsed-nothing",
			).toBeDefined();
			expect(row, "the record names detekt").toBeDefined();
		} finally {
			env.cleanup();
		}
	});

	it("keeps exit 2 with findings as a completed analysis", async () => {
		const env = setupTestEnvironment("pi-lens-4522-detekt-exit2-");
		try {
			const captured = JSON.parse(
				fs.readFileSync(
					fixtureUrl(
						"../../../fixtures/runner-output/detekt/real.captured.json",
					),
					"utf8",
				),
			) as { stdout: string; stderr: string };
			fs.cpSync(
				fileURLToPath(fixtureUrl("../../../fixtures/tool-smoke/detekt/")),
				env.tmpDir,
				{ recursive: true },
			);
			const filePath = path.join(env.tmpDir, "Bad.kt");
			safeSpawnAsync.mockResolvedValue({
				stdout: captured.stdout.split("__WORKSPACE__").join(env.tmpDir),
				stderr: captured.stderr.split("__WORKSPACE__").join(env.tmpDir),
				status: 2,
			});
			const runner = (
				await import("../../../../clients/dispatch/runners/detekt.js")
			).default;
			const result = await runner.run(
				createCtx("kotlin", filePath, env.tmpDir) as never,
			);

			expect(result.status).not.toBe("skipped");
			expect(result.diagnostics.length).toBeGreaterThan(0);
			// #4522 F1: exit 2 is the complete findings class, so it is never flagged.
			expect(result.inconclusive).toBeUndefined();
		} finally {
			env.cleanup();
		}
	});
});

describe("detekt findings on stderr (#4522)", () => {
	beforeEach(() => {
		vi.resetModules();
		safeSpawnAsync.mockReset();
		getLinterPolicyForCwd.mockReset();
		getLinterPolicyForCwd.mockReturnValue(null);
	});

	// Moved here from nonzero-exit-no-output.test.ts: the witness ratchet reads
	// status literals per matrix file, so a detekt status here must not count as
	// a hadolint cell there. Exit 2 is detekt's measured findings class.
	it("detekt still parses findings that arrive on stderr with a nonzero exit", async () => {
		const env = setupTestEnvironment("pi-lens-detekt-stderr-");
		try {
			fs.writeFileSync(
				path.join(env.tmpDir, "detekt.yml"),
				"build:\n  maxIssues: 0\n",
			);
			const filePath = path.join(env.tmpDir, "Main.kt");
			fs.writeFileSync(filePath, 'fun main() { println("hi") }\n');
			safeSpawnAsync.mockResolvedValue({
				status: 2,
				stdout: "",
				stderr: `${filePath}:1:1: warning: This expression contains a magic number [MagicNumber]\n`,
			});
			const runner = (
				await import("../../../../clients/dispatch/runners/detekt.js")
			).default;
			const result = await runner.run(
				createCtx("kotlin", filePath, env.tmpDir) as never,
			);

			expect(result.status).not.toBe("skipped");
			expect(result.diagnostics.length).toBeGreaterThan(0);
		} finally {
			env.cleanup();
		}
	});
});

/**
 * #4522 review F2: detekt can print a finding and then exit 1, when a
 * configuration value fails after the report is written. The captured bytes
 * are `tests/fixtures/runner-exit-codes/detekt/findings-then-exit1.captured.json`
 * (detekt 1.23.8, a non-numeric `build.weights` entry). The finding must
 * survive: a run that already printed findings is not an unanswered tool.
 *
 * Recurrence: exit 1 was rejected as a tool error before the parser ran, so
 * the printed finding was dropped (`skipped`, 0 diagnostics).
 */
describe("detekt findings printed before exit 1 (#4522 F2)", () => {
	beforeEach(() => {
		vi.resetModules();
		safeSpawnAsync.mockReset();
		getLinterPolicyForCwd.mockReset();
		getLinterPolicyForCwd.mockReturnValue(null);
	});

	it("keeps the finding when detekt prints it and then exits 1", async () => {
		const env = setupTestEnvironment("pi-lens-4522-detekt-findings-exit1-");
		try {
			const captured = JSON.parse(
				fs.readFileSync(
					new URL(
						"../../../fixtures/runner-exit-codes/detekt/findings-then-exit1.captured.json",
						import.meta.url,
					),
					"utf8",
				),
			) as { exitCode: number; stdout: string; stderr: string };
			expect(captured.exitCode).toBe(1);
			fs.cpSync(
				fileURLToPath(
					new URL(
						"../../../fixtures/runner-exit-codes/detekt/findings-workspace/",
						import.meta.url,
					),
				),
				env.tmpDir,
				{ recursive: true },
			);
			const filePath = path.join(env.tmpDir, "Bad.kt");
			safeSpawnAsync.mockResolvedValue({
				stdout: captured.stdout.split("__WORKSPACE__").join(env.tmpDir),
				stderr: captured.stderr.split("__WORKSPACE__").join(env.tmpDir),
				status: captured.exitCode,
			});
			const runner = (
				await import("../../../../clients/dispatch/runners/detekt.js")
			).default;
			const result = await runner.run(
				createCtx("kotlin", filePath, env.tmpDir) as never,
			);

			expect(
				result.status,
				"detekt exit 1 after printing a finding read as skipped: the printed finding was dropped",
			).not.toBe("skipped");
			expect(result.diagnostics.map((d) => d.rule)).toContain(
				"ForbiddenComment",
			);
			// #4522 T1: a tool error after printed findings is an incomplete read, flagged
			// inconclusive, the existing "reached no verdict" shape (tree-sitter query-run-threw).
			expect(result.inconclusive).toBe(true);
		} finally {
			env.cleanup();
		}
	});
});

/**
 * #5258: the one producer of the exit-0 verdict. Each row is a different
 * answer to "the parser found nothing": a read report holding nothing, a run
 * that printed nothing, bytes that are no report, and a tool whose exit status
 * is its verdict.
 *
 * Recurrence prevented: 37 runners read exit 0 plus bytes no parser could read
 * as `succeeded` with no findings (a crash banner rendered as a clean file).
 * Deleting the exit-0 arm in `finishParsedRun` reds rows 2 and 4; deleting the
 * `statusIsVerdict` exception reds row 5; deleting the `recordParsedNothing`
 * exit-0 exception leaves rows 2 and 4 skipped but with no ledger row.
 */
describe("finishParsedRun reads exit 0 plus an unread report as not checked (#5258)", () => {
	beforeEach(() => {
		vi.resetModules();
	});

	async function finish(
		input: {
			status: number | null;
			stdout?: string;
			stderr?: string;
			report?: "not-a-report" | "nothing" | "entries" | "silent";
			statusIsVerdict?: true;
		},
		tool = "sometool",
	) {
		const summary = await ledger();
		const failure =
			await import("../../../../clients/dispatch/runners/utils/tool-failure.js");
		const { finishParsedRun, readReport } = failure;
		// #6205: a reading is the owner's alone, so each comes from `readReport`.
		const readings = {
			"not-a-report": () => readReport("x", () => null).report,
			nothing: () => readReport("x", () => failure.EMPTY_REPORT).report,
			entries: () =>
				readReport("x", (_out, sink) => {
					sink.otherFile({ file: "other.txt", line: 1, message: "m" });
					return failure.EMPTY_REPORT;
				}).report,
			silent: () =>
				readReport("", () => null, { silentWhenClean: true }).report,
		};
		const fields = {
			tool,
			ctx: { filePath: "a.txt" },
			result: {
				status: input.status,
				stdout: input.stdout,
				stderr: input.stderr,
			},
			diagnostics: [],
		};
		const result =
			input.report === undefined
				? finishParsedRun({ ...fields, statusIsVerdict: true })
				: finishParsedRun({
						...fields,
						report: readings[input.report](),
						...(input.statusIsVerdict && { statusIsVerdict: true }),
					});
		return { result, summary };
	}

	it("row 1: a silent tool that printed nothing is clean", async () => {
		const { result, summary } = await finish({ status: 0, report: "silent" });
		expect(result.status).toBe("succeeded");
		expect(result.diagnostics).toEqual([]);
		expect(summary.getDegradationSummary()).toEqual([]);
	});

	it("row 2: bytes the parser could not read at exit 0 reach no verdict, and the record says so", async () => {
		const { result, summary } = await finish({
			status: 0,
			stdout: "<html>502 Bad Gateway</html>",
			report: "not-a-report",
		});
		expect(result.status).toBe("skipped");
		expect(result.skipFault).toBe("report-unreadable");
		const { group, row } = parsedNothingRow(summary, "sometool");
		expect(group?.count).toBe(1);
		expect(row?.reason).toContain("exited 0");
		expect(row?.reason).toContain("502 Bad Gateway");
	});

	it("row 3: a report that was read and holds nothing is clean, with no record", async () => {
		const { result, summary } = await finish({
			status: 0,
			stdout: "[]",
			report: "nothing",
		});
		expect(result.status).toBe("succeeded");
		expect(summary.getDegradationSummary()).toEqual([]);
	});

	// #6205 round 2: a runner that passes no reading must be a status-verdict
	// runner (the input type says so), and its blank nonzero exit is no clean
	// file: the old fallback read a missing reading as a silent tool's.
	it("row 4: a status-verdict runner's blank output at a nonzero exit is a parse error", async () => {
		const { result } = await finish({ status: 2, statusIsVerdict: true });
		expect(result.status).toBe("failed");
		expect(result.failureKind).toBe("parser_error");
		expect(result.failureMessage).toBe(
			"sometool exited 2 but its output could not be parsed",
		);
	});

	it("row 5: a tool whose exit status is its verdict stays clean whatever it printed", async () => {
		const { result, summary } = await finish({
			status: 0,
			stdout: "Compiling 1 file (.ex)\n",
			report: "not-a-report",
			statusIsVerdict: true,
		});
		expect(result.status).toBe("succeeded");
		expect(summary.getDegradationSummary()).toEqual([]);
	});

	// #6205 F1/F4: a nonzero exit is clean only when the report named some entry
	// (for another file, #3295). A report with no entry at all (cli2's
	// `Summary:` line alone, an empty JSON array) explains nothing about the
	// failure; it was read as clean.
	it("row 6: at a nonzero exit only a report of other files is clean; an empty or unread one is a parse error", async () => {
		const others = await finish({
			status: 1,
			stdout: "[...]",
			report: "entries",
		});
		expect(others.result.status).toBe("succeeded");
		const empty = await finish({ status: 1, stdout: "[]", report: "nothing" });
		expect(empty.result.status).toBe("failed");
		expect(empty.result.failureKind).toBe("parser_error");
		expect(empty.result.failureMessage).toBe(
			"sometool exited 1 but its report named no finding",
		);
		const unread = await finish({
			status: 1,
			stdout: "not a report",
			report: "not-a-report",
		});
		expect(unread.result.status).toBe("failed");
		expect(unread.result.failureKind).toBe("parser_error");
	});

	// #6205 F13: a tool that always prints a report and printed nothing reached
	// no verdict, and that verdict leaves its record like any other.
	it("row 7: blank output that is no report at exit 0 reaches no verdict and records it", async () => {
		const { result, summary } = await finish({
			status: 0,
			report: "not-a-report",
		});
		expect(result.skipFault).toBe("report-unreadable");
		const { group, row } = parsedNothingRow(summary, "sometool");
		expect(group?.count).toBe(1);
		expect(row?.reason).toContain("with 0 chars of output");
	});

	it("keeps one bounded row per tool across repeated unreadable exit-0 runs", async () => {
		const summary = await ledger();
		const { finishParsedRun, readReport } =
			await import("../../../../clients/dispatch/runners/utils/tool-failure.js");
		for (let i = 0; i < 25; i++)
			finishParsedRun({
				tool: "sometool",
				ctx: { filePath: `f${i}.txt` },
				result: { status: 0, stdout: `banner ${i}`, stderr: "" },
				diagnostics: [],
				report: readReport(`banner ${i}`, () => null).report,
			});
		const rows = summary
			.getDegradationSummary()
			.filter((entry) => entry.kind === "runner-parsed-nothing");
		expect(rows).toHaveLength(1);
		expect(rows[0]?.count).toBe(25);
		expect(rows[0]?.latestReasons.length).toBeLessThanOrEqual(5);
	});

	it("recordParsedNothing records exit 0 only when the caller says the output is unreadable", async () => {
		const summary = await ledger();
		const { recordParsedNothing } =
			await import("../../../../clients/dispatch/runners/utils/tool-failure.js");
		expect(
			recordParsedNothing({
				tool: "sometool",
				status: 0,
				output: "a clean run's banner",
				parsedCount: 0,
			}),
		).toBe(false);
		expect(summary.getDegradationSummary()).toEqual([]);
		// A run that never exited (no status) is no exit-0 reading, whatever the
		// caller says about its bytes (#5258).
		expect(
			recordParsedNothing({
				tool: "sometool",
				status: null,
				output: "garbage",
				parsedCount: 0,
				unreadable: true,
			}),
		).toBe(false);
		expect(summary.getDegradationSummary()).toEqual([]);
		expect(
			recordParsedNothing({
				tool: "sometool",
				status: 0,
				output: "garbage",
				parsedCount: 0,
				unreadable: true,
			}),
		).toBe(true);
	});
});

/**
 * #6205: the reading `finishParsedRun` judges, built by the owner alone.
 *
 * Recurrences prevented: markdownlint read a cli2 run that failed on a custom
 * rule as clean because its `Summary:` line alone marked the report read (F1),
 * a report with no entry at a nonzero exit read clean (F4), and 14 runners whose
 * tool always prints a report read empty output as clean (F11).
 */
describe("readReport and readReportLines (#6205)", () => {
	async function owner() {
		return await import("../../../../clients/dispatch/runners/utils/tool-failure.js");
	}

	it("reads blank output as a report only from a tool that is silent on clean, and never calls the parser for it", async () => {
		const { readReport } = await owner();
		const parse = vi.fn((): [string] => ["x"]);
		expect(readReport("  \n", parse).report.kind).toBe("not-a-report");
		expect(readReport("", parse, { silentWhenClean: true }).report.kind).toBe(
			"nothing",
		);
		expect(parse).not.toHaveBeenCalled();
	});

	it("tells a report of other files from an empty one and from no report", async () => {
		const failure = await owner();
		const { readReport } = failure;
		expect(readReport("x", () => null).report.kind).toBe("not-a-report");
		expect(readReport("x", () => failure.EMPTY_REPORT).report.kind).toBe(
			"nothing",
		);
		expect(readReport("x", () => ["finding"]).report.kind).toBe("entries");
		const others = readReport("x", (_out, sink) => {
			sink.otherFile({ file: "other.go", line: 3, message: "unused x" });
			return failure.EMPTY_REPORT;
		});
		expect(others).toEqual({ diagnostics: [], report: { kind: "entries" } });
	});

	// #6205 r3 F32: a record counts as another file's finding only when it is one:
	// a path, a positive line and a message. Recurrence: real oxlint's error for
	// an unreadable target names no file, a wrapper's `{filepath, error}` has no
	// line or message, and each turned a failing run into a clean file.
	it.each([
		["no path", { file: undefined, line: 1, message: "m" }],
		["an empty path", { file: "", line: 1, message: "m" }],
		["a blank path", { file: "  ", line: 1, message: "m" }],
		["a path that is no string", { file: 3, line: 1, message: "m" }],
		["no line", { file: "o.go", line: undefined, message: "m" }],
		["line 0", { file: "o.go", line: 0, message: "m" }],
		["a fractional line", { file: "o.go", line: 1.5, message: "m" }],
		["a line that is a string", { file: "o.go", line: "3", message: "m" }],
		["no message", { file: "o.go", line: 1, message: undefined }],
		["a blank message", { file: "o.go", line: 1, message: " " }],
		["a message that is no string", { file: "o.go", line: 1, message: {} }],
	])(
		"never counts a record with %s as another file's finding",
		async (_label, record) => {
			const failure = await owner();
			const read = failure.readReport("x", (_out, sink) => {
				sink.otherFile(record);
				return failure.EMPTY_REPORT;
			});
			expect(read.report.kind).toBe("nothing");
		},
	);

	// #6216: a parser reads its report through `sink.json(text, shape)`, which
	// checks each record against the fields the parser declared. Recurrence:
	// sqlfluff's `[{filepath, error}]`, swiftlint's `[{rule_id}]` and ktlint's
	// `[{}]` were cast to the tool's shape, their records dropped or defaulted,
	// and each exit-0 run read as a clean file.
	describe("sink.json reads a report against its parser's shape (#6216)", () => {
		const SHAPE = {
			list: {
				fields: {
					message: "text",
					note: "string",
					line: "line",
					column: { optional: "number" },
					fix: { nullable: "string" },
					tags: { optional: { map: "boolean" } },
					extra: { optional: "unknown" },
				},
			},
		} as const;
		const GOOD = { message: "m", note: "n", line: 1, fix: null };

		/** What the owner reads when the parser answers EMPTY_REPORT on a null read. */
		async function readAs(raw: string) {
			const failure = await owner();
			return failure.readReport(raw, (out, sink) => {
				const [first, ...rest] = sink.json(out, SHAPE) ?? [];
				return first
					? [first.message, ...rest.map((r) => r.message)]
					: failure.EMPTY_REPORT;
			}).report.kind;
		}

		it.each([
			["no JSON", "not json"],
			["another container", JSON.stringify({ message: "m" })],
			["a scalar", "3"],
			["an empty list", "[]"],
		])(
			"answers null without marking the report for %s, so the parser may try another form",
			async (_label, raw) => {
				expect(await readAs(raw)).toBe("nothing");
			},
		);

		it.each([
			["no message", { note: "n", line: 1, fix: null }],
			["no note", { message: "m", line: 1, fix: null }],
			["a note that is no string", { ...GOOD, note: 3 }],
			["a blank message", { ...GOOD, message: "  " }],
			["a message that is no string", { ...GOOD, message: 3 }],
			["line 0", { ...GOOD, line: 0 }],
			["a fractional line", { ...GOOD, line: 1.5 }],
			["a line that is a string", { ...GOOD, line: "1" }],
			["a column that is a string", { ...GOOD, column: "1" }],
			["no nullable field at all", { message: "m", note: "n", line: 1 }],
			["a map value of the wrong kind", { ...GOOD, tags: { a: "yes" } }],
			["a record that is null", null],
			["a record that is a list", [GOOD]],
		])(
			"reads a report holding a record with %s as no report",
			async (_label, record) => {
				expect(await readAs(JSON.stringify([GOOD, record]))).toBe(
					"not-a-report",
				);
			},
		);

		it.each([
			["only its required fields", GOOD],
			// `string` passes a blank value through, as the tools' own parsers did
			// before the owner (#6250 F2); `text` refuses it above.
			["a blank string field", { ...GOOD, note: " " }],
			["optional fields absent or null", { ...GOOD, column: null }],
			["a nullable field set", { ...GOOD, fix: "x", column: 2 }],
			["a map of its kind", { ...GOOD, tags: { a: true } }],
			["a field the shape does not name", { ...GOOD, other: [{}] }],
		])("reads a record with %s", async (_label, record) => {
			expect(await readAs(JSON.stringify([record]))).toBe("entries");
		});

		// Recurrence prevented: `conforms` once read `value[field]`, so a record
		// that printed no `toString` still held one (inherited from Object). A
		// field is what the tool printed: an own property.
		it("counts only a record's own members as the fields it printed", async () => {
			const failure = await owner();
			const shape = { list: { fields: { toString: "unknown" } } } as const;
			const kind = (raw: string) =>
				failure.readReport(raw, (out, sink) =>
					sink.json(out, shape) ? failure.EMPTY_REPORT : null,
				).report.kind;
			expect(kind("[{}]")).toBe("not-a-report");
			expect(kind('[{"toString":1}]')).toBe("nothing");
		});

		it("keeps findings read from another form of the output", async () => {
			const failure = await owner();
			const read = failure.readReport(
				`${JSON.stringify([{ line: 1 }])}\n`,
				(out, sink) => {
					sink.json(out, SHAPE);
					return ["from the text form"];
				},
			);
			expect(read).toEqual({
				diagnostics: ["from the text form"],
				report: { kind: "entries" },
			});
		});

		it("checks a list of alternatives against any one of them", async () => {
			const failure = await owner();
			const either = {
				either: [{ map: { list: "text" } }, { list: { list: "text" } }],
			} as const;
			const kind = (raw: string) =>
				failure.readReport(raw, (out, sink) =>
					sink.json(out, either) ? failure.EMPTY_REPORT : null,
				).report.kind;
			expect(kind('{"a":["x"]}')).toBe("nothing");
			expect(kind('[["x"]]')).toBe("nothing");
			expect(kind('[["x", 1]]')).toBe("not-a-report");
			expect(kind('{"a":[" "]}')).toBe("not-a-report");
		});
	});

	it("refuses a finding-shaped line its grammar cannot read, wherever it sits", async () => {
		const { readReportLines, REPORT_LINE } = await owner();
		const readLine = (line: string) =>
			line.startsWith("Summary:") || line.startsWith("other.md:")
				? REPORT_LINE
				: line.startsWith("a.md:1 MD001")
					? "finding"
					: undefined;
		expect(
			reportEntries(
				readReportLines("other.md:1 MD001 x\na.md:3 error\n", readLine),
			),
		).toBeNull();
		expect(
			reportEntries(
				readReportLines("C:\\w\\a.md:3:1 custom\nSummary: 1\n", readLine),
			),
		).toBeNull();
		// Banner and progress lines are no finding and are skipped.
		expect(
			reportEntries(
				readReportLines(
					"markdownlint-cli2 v0.24.2\nLinting: 1 file\na.md:1 MD001 x\nSummary: 1\n",
					readLine,
				),
			),
		).toEqual(["finding"]);
	});

	it("reads output with no line the grammar read as no report", async () => {
		const { readReportLines, REPORT_LINE } = await owner();
		expect(
			reportEntries(
				readReportLines(
					"Traceback (most recent call last):\n",
					() => undefined,
				),
			),
		).toBeNull();
		expect(
			reportEntries(readReportLines("Summary: 0 issues\n", () => REPORT_LINE)),
		).toEqual([]);
	});
});
