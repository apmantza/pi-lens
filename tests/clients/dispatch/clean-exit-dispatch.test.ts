/**
 * #5258: an exit-0 run a runner could not read is not a clean file.
 *
 * Recurrence prevented: 37 CLI runners (eslint, shellcheck, yamllint, ...)
 * turned "the tool exited 0 and printed something that is no report" into
 * `status: "succeeded"` with no diagnostics, so a crash banner, a proxy error
 * page or a truncated document rendered as a clean file. The tool-state matrix
 * replays recorded bytes through a mocked spawn; this file drives the
 * PRODUCTION path with no mock at all: the real `dispatchForFile`, the real
 * runner and availability checker, the real `safeSpawnAsync`, and a real
 * executable shim on PATH that exits 0 and prints garbage.
 *
 * Each family has a clean control (the same shim printing what the real tool
 * prints for a clean file), so the red rows cannot be a runner that fails
 * everything. `taplo` is the known-good form: its exit status is its verdict,
 * so its exit-0 run with a free-form banner stays clean.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
	getDegradationSummary,
	resetDegradationLedger,
} from "../../../clients/degradation-ledger.js";
import {
	clearCoverageNoticeState,
	createDispatchContext,
	dispatchForFile,
	RunnerRegistry,
} from "../../../clients/dispatch/dispatcher.js";
import { FactStore } from "../../../clients/dispatch/fact-store.js";
import { registerDefaultRunners } from "../../../clients/dispatch/runners/index.js";
import {
	reachedNoVerdict,
	type RunnerResult,
} from "../../../clients/dispatch/types.js";
import { resetProbeCacheStateForTesting } from "../../../clients/installer/index.js";
import { setupTestEnvironment } from "../test-utils.js";

interface Family {
	/** The runner id and the executable the shim stands in for. */
	runner: string;
	file: string;
	content: string;
	garbage: string;
	/** What the real tool prints for a clean file (empty means silent). */
	clean: string;
	/** Project files the runner needs before it will run at all. */
	project?: Record<string, string>;
}

const FAMILIES: Family[] = [
	{
		// A JSON reporter: `[]` is what eslint prints for a clean file.
		runner: "eslint",
		file: "a.js",
		content: "export const a = 1;\n",
		garbage: "Oops! Something went wrong! :(\n",
		clean: "[]\n",
		// eslint is skipped without a config the project owns.
		project: { "eslint.config.js": "export default [];\n" },
	},
	{
		runner: "shellcheck",
		file: "a.sh",
		content: "#!/bin/sh\necho ok\n",
		garbage: "<html><body>502 Bad Gateway</body></html>\n",
		clean: "[]\n",
	},
	{
		// A grammar reporter: yamllint is silent on a clean file.
		runner: "yamllint",
		file: "a.yaml",
		content: "key: value\n",
		garbage:
			'Traceback (most recent call last):\n  File "yamllint", line 1\nImportError: no module named yaml\n',
		clean: "",
	},
];

let env: ReturnType<typeof setupTestEnvironment>;
let shimDir: string;
const saved: Record<string, string | undefined> = {};

/** An executable named `name` that answers `--version`, then prints `body` and exits 0. */
function plantShim(name: string, body: string): void {
	const script = [
		"#!/bin/sh",
		'case "$1" in --version|-v|version) echo "shim 1.0.0"; exit 0;; esac',
		`cat <<'__SHIM_BODY__'`,
		body.replace(/\n$/, ""),
		"__SHIM_BODY__",
		"exit 0",
		"",
	].join("\n");
	const file = path.join(shimDir, name);
	fs.writeFileSync(file, script, { mode: 0o755 });
}

beforeEach(() => {
	env = setupTestEnvironment("pi-lens-clean-exit-");
	// Shims live in the fixture root and are reached through PATH only.
	shimDir = path.join(env.tmpDir, ".shims");
	fs.mkdirSync(shimDir);
	for (const key of [
		"PATH",
		"HOME",
		"PI_LENS_HOME",
		"PILENS_DATA_DIR",
		"PI_LENS_DISABLE_TOOL_INSTALL",
	])
		saved[key] = process.env[key];
	process.env.PATH = `${shimDir}${path.delimiter}${saved.PATH ?? ""}`;
	process.env.HOME = path.join(env.tmpDir, "home");
	process.env.PI_LENS_HOME = path.join(env.tmpDir, "pi-lens-home");
	process.env.PILENS_DATA_DIR = path.join(env.tmpDir, "data");
	process.env.PI_LENS_DISABLE_TOOL_INSTALL = "1";
	resetProbeCacheStateForTesting();
	resetDegradationLedger();
	clearCoverageNoticeState();
});

afterEach(() => {
	for (const [key, value] of Object.entries(saved)) {
		if (value === undefined) delete process.env[key];
		else process.env[key] = value;
	}
	env.cleanup();
});

async function dispatchRunner(
	runnerId: string,
	file: string,
	content: string,
	project: Record<string, string> = {},
): Promise<{
	outcome: RunnerResult | undefined;
	inconclusive: readonly string[];
}> {
	const filePath = path.join(env.tmpDir, file);
	fs.writeFileSync(filePath, content);
	for (const [name, text] of Object.entries(project))
		fs.writeFileSync(path.join(env.tmpDir, name), text);
	const registry = new RunnerRegistry();
	registerDefaultRunners(registry);
	const outcomes = new Map<string, RunnerResult>();
	const ctx = createDispatchContext(
		filePath,
		env.tmpDir,
		// `no-lsp`: a language server on the host would otherwise cover the file.
		{ getFlag: (flag: string) => flag === "no-lsp" },
		new FactStore(),
		undefined,
		undefined,
		env.tmpDir,
	);
	const result = await dispatchForFile(
		ctx,
		[{ mode: "all", runnerIds: [runnerId] }],
		registry,
		(id, r) => outcomes.set(id, r),
		{ dedupeCoverageNotice: false },
	);
	return {
		outcome: outcomes.get(runnerId),
		inconclusive: result.inconclusiveSources?.runnerIds ?? [],
	};
}

describe("a real tool that exits 0 and prints no report reads as not checked (#5258)", () => {
	for (const family of FAMILIES) {
		describe(family.runner, () => {
			it("reads garbage at exit 0 as unreadable, never clean", async () => {
				plantShim(family.runner, family.garbage);
				const { outcome, inconclusive } = await dispatchRunner(
					family.runner,
					family.file,
					family.content,
					family.project,
				);
				expect(outcome?.status).toBe("skipped");
				expect(outcome?.skipFault).toBe("report-unreadable");
				expect(outcome && reachedNoVerdict(outcome)).toBe(true);
				expect(inconclusive).toContain(family.runner);
				// The record names the tool once, bounded, readable after the run.
				const rows = getDegradationSummary().filter(
					(row) => row.kind === "runner-parsed-nothing",
				);
				expect(rows.map((row) => row.latestReasons[0]?.subject)).toEqual([
					family.runner,
				]);
			});

			it("reads the tool's own clean output as clean (the control)", async () => {
				plantShim(family.runner, family.clean);
				const { outcome, inconclusive } = await dispatchRunner(
					family.runner,
					family.file,
					family.content,
					family.project,
				);
				expect(outcome?.status).toBe("succeeded");
				expect(outcome?.diagnostics).toEqual([]);
				expect(inconclusive).not.toContain(family.runner);
				expect(
					getDegradationSummary().filter(
						(row) => row.kind === "runner-parsed-nothing",
					),
				).toEqual([]);
			});
		});
	}

	// The known-good form: taplo's exit status is its verdict and its clean run
	// prints tracing lines (fixture taplo/real), so an exit-0 run stays clean
	// whatever it printed. Pins that the producer rule admits the form instead of
	// refusing every exit-0 run that printed something.
	it("keeps a statusIsVerdict runner clean at exit 0 whatever it printed", async () => {
		plantShim("taplo", "INFO taplo: a banner no report grammar reads");
		const { outcome } = await dispatchRunner(
			"taplo",
			"a.toml",
			'name = "demo"\n',
		);
		expect(outcome?.status).toBe("succeeded");
		expect(outcome?.diagnostics).toEqual([]);
	});
});
