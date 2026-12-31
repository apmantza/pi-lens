/**
 * #1490 — psscriptanalyzer was the last unmigrated instance of the #1467 latch.
 *
 * Its hand-rolled `spawnPs` returned `status: null` for a timeout, a synchronous
 * `spawn UNKNOWN` and a missing binary alike, so the call site had no taxonomy
 * to classify and remembered every failure as "PowerShell analysis is not
 * available" for the session. Two changes, asserted here: the spawn goes
 * through `safeSpawnAsync`, and the verdict goes through the availability
 * policy.
 *
 * #5400: the three `-File` run-failure records used to go out as
 * "grammar-blocked", the kind `clients/tree-sitter-client.ts` and
 * `clients/grammar-source.ts` use for a refused grammar fetch or load, so a
 * `pilens_health` group mixed a PowerShell execution-policy block with a
 * blocked grammar download. They now emit their own kind.
 */

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { HOOK_WALL_BUDGET_MS } from "../../../../clients/hook-budgets.js";
import { TRANSIENT_BASE_COOLDOWN_MS } from "../../../../clients/dispatch/runners/utils/availability-policy.js";

const { safeSpawnAsync, logLatencySpy } = vi.hoisted(() => ({
	safeSpawnAsync: vi.fn(),
	logLatencySpy: vi.fn(),
}));

vi.mock("../../../../clients/safe-spawn.js", async (importOriginal) => ({
	...(await importOriginal<
		typeof import("../../../../clients/safe-spawn.js")
	>()),
	safeSpawnAsync,
	safeSpawn: vi.fn(),
}));
vi.mock("../../../../clients/latency-logger.js", async (importOriginal) => ({
	...(await importOriginal()),
	logLatency: logLatencySpy,
	getLastLoggedPhase: () => undefined,
}));

/**
 * The ledger rows `kind` holds. `loadRunner` resets the module registry, so
 * the ledger the runner wrote to is the one loaded after that reset; read it
 * through the same registry, never a static import.
 */
async function ledgerReasons(
	kind: string,
): Promise<Array<{ subject: string; reason: string }>> {
	const { getDegradationSummary } =
		await import("../../../../clients/degradation-ledger.js");
	return (
		getDegradationSummary().find((group) => group.kind === kind)
			?.latestReasons ?? []
	);
}

/**
 * Fresh module state per test. The memoized verdicts live at module scope, and
 * reloading the module is the one reset that works against BOTH the pre-fix
 * code (which exposes no reset seam) and the migrated code — so the red-first
 * run fails on the latch, not on missing test scaffolding.
 */
async function loadRunner(): Promise<{
	run: (ctx: never) => Promise<{
		status: string;
		diagnostics: readonly unknown[];
		skipReason?: string;
	}>;
}> {
	vi.resetModules();
	const mod =
		await import("../../../../clients/dispatch/runners/psscriptanalyzer.js");
	return mod.default;
}

const timeoutResult = {
	stdout: "",
	stderr: "",
	status: null,
	error: new Error("Process timed out after 30000ms"),
	failure: "timeout",
	spawnFailure: { kind: "timeout" },
};

const notFoundResult = {
	stdout: "",
	stderr: "",
	status: null,
	error: Object.assign(new Error("spawn pwsh ENOENT"), { code: "ENOENT" }),
	failure: "spawn",
	spawnFailure: { kind: "tool-not-found" },
};

const ok = (stdout = "") => ({ stdout, stderr: "", status: 0 });
/** `Get-Module -ListAvailable` ran and found nothing: the module is absent. */
const moduleMissing = { stdout: "", stderr: "", status: 1 };

const fixtureRoots = new Set<string>();
afterEach(() => {
	vi.unstubAllEnvs();
	for (const root of fixtureRoots)
		fs.rmSync(root, { recursive: true, force: true });
	fixtureRoots.clear();
});

/** The child never started. Windows' `spawn UNKNOWN`, the #533 class. */
const spawnUnknownResult = {
	stdout: "",
	stderr: "",
	status: null,
	error: Object.assign(new Error("spawn UNKNOWN"), { code: "UNKNOWN" }),
	failure: "spawn",
	spawnFailure: { kind: "spawn-failed" },
};

/** PowerShell is present and refuses the probe: durable, but not missing. */
const rejectedResult = { stdout: "", stderr: "not authorized", status: 5 };

type Call = [string, string[], Record<string, unknown> | undefined];

const callsMatching = (needle: string): Call[] =>
	(safeSpawnAsync.mock.calls as Call[]).filter((call) =>
		call[1].some((arg) => arg.includes(needle)),
	);

const decisions = () =>
	logLatencySpy.mock.calls
		.map((call) => call[0])
		.filter((entry) => entry?.phase === "availability_decision");

function ctx(): never {
	const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "pi-lens-psa-"));
	fixtureRoots.add(cwd);
	const filePath = path.join(cwd, "script.ps1");
	fs.writeFileSync(filePath, "Write-Output 'hi'\n");
	return { cwd, filePath } as never;
}

/** pwsh answers, the module is present, the analysis finds nothing. */
function healthyHost(): void {
	safeSpawnAsync.mockImplementation(async (_cmd: string, args: string[]) =>
		args.includes("-File") ? ok("[]") : ok(),
	);
}

/**
 * A real `-File` run under `Restricted`/`AllSigned`: exit 1, empty stdout, a
 * `SecurityError`/`UnauthorizedAccess` on stderr. Reproduced live on Windows
 * (`powershell -ExecutionPolicy Restricted -File ...`) -- see the #1540 PR
 * body for the transcript.
 */
const executionPolicyBlockedResult = {
	stdout: "",
	stderr:
		"File repro.ps1 cannot be loaded because running scripts is disabled on this system. " +
		"For more information, see about_Execution_Policies.\n" +
		"    + CategoryInfo          : SecurityError: (:) [], ParentContainsErrorRecordException\n" +
		"    + FullyQualifiedErrorId : UnauthorizedAccess",
	status: 1,
};

/** The `-File` child crashed or was signal-killed: no exit status at all. */
const fileRunStatusNullResult = {
	stdout: "",
	stderr: "",
	status: null,
	error: new Error("Process timed out after 30000ms"),
	failure: "timeout",
	spawnFailure: { kind: "timeout" },
};

/** Both `-Command` probes answer; only the `-File` analysis run differs. */
function hostWithFileResult(fileResult: {
	stdout: string;
	stderr: string;
	status: number | null;
	error?: Error;
	failure?: string;
	spawnFailure?: { kind?: string };
}): void {
	safeSpawnAsync.mockImplementation(async (_cmd: string, args: string[]) =>
		args.includes("-File") ? fileResult : ok(),
	);
}

beforeEach(() => {
	safeSpawnAsync.mockReset();
	logLatencySpy.mockReset();
	vi.useFakeTimers({ toFake: ["Date"] });
	return () => vi.useRealTimers();
});

describe("psscriptanalyzer availability (#1490)", () => {
	it("probes through safeSpawnAsync with a budget and a resource label", async () => {
		const runner = await loadRunner();
		healthyHost();
		expect((await runner.run(ctx())).status).toBe("succeeded");

		const probe = callsMatching("exit 0")[0];
		expect(probe?.[0]).toBe("pwsh");
		expect(probe?.[2]).toMatchObject({
			timeout: 30000,
			resourceLabel: "psscriptanalyzer",
		});
	});

	// Recurrence (the scanner temp-root fold, refs #4907): the -File script was
	// joined onto a bare `os.tmpdir()`, so a harness that owns a scanner root
	// (`PI_LENS_TEST_SCANNER_TMPDIR`) never saw the script a killed analysis
	// stranded; every sibling scanner already asks `scannerReportParentDir()`.
	it("writes the -File script under the scanner report root", async () => {
		const scannerRoot = fs.mkdtempSync(
			path.join(os.tmpdir(), "pi-lens-psa-root-"),
		);
		fixtureRoots.add(scannerRoot);
		vi.stubEnv("PI_LENS_TEST_SCANNER_TMPDIR", scannerRoot);
		const scripts: Array<{ file: string; existed: boolean }> = [];
		safeSpawnAsync.mockImplementation(async (_cmd: string, args: string[]) => {
			if (!args.includes("-File")) return ok();
			const file = args[args.indexOf("-File") + 1];
			scripts.push({ file, existed: fs.existsSync(file) });
			return ok("[]");
		});
		const runner = await loadRunner();
		expect((await runner.run(ctx())).status).toBe("succeeded");
		expect(scripts).toHaveLength(1);
		expect(path.dirname(scripts[0].file)).toBe(scannerRoot);
		expect(scripts[0].existed).toBe(true);
	});

	it("re-probes the interpreter after a timeout once the cooldown expires", async () => {
		const runner = await loadRunner();
		safeSpawnAsync.mockImplementation(async () => timeoutResult);
		expect((await runner.run(ctx())).status).toBe("skipped");
		// Both candidates were tried; neither answered.
		expect(callsMatching("exit 0")).toHaveLength(2);
		expect(decisions()[0]?.metadata).toMatchObject({
			tool: "powershell",
			outcome: "transient",
			cause: "probe-timeout",
			latched: false,
		});

		// Inside the cooldown the verdict is reused rather than re-probed.
		expect((await runner.run(ctx())).status).toBe("skipped");
		expect(callsMatching("exit 0")).toHaveLength(2);

		vi.setSystemTime(new Date(Date.now() + TRANSIENT_BASE_COOLDOWN_MS + 1));
		healthyHost();
		expect((await runner.run(ctx())).status).toBe("succeeded");
	});

	it("latches a genuinely absent interpreter", async () => {
		const runner = await loadRunner();
		safeSpawnAsync.mockImplementation(async () => notFoundResult);
		expect((await runner.run(ctx())).status).toBe("skipped");
		expect(decisions()[0]?.metadata).toMatchObject({
			tool: "powershell",
			outcome: "missing",
			cause: "not-found",
			latched: true,
		});

		vi.setSystemTime(new Date(Date.now() + TRANSIENT_BASE_COOLDOWN_MS * 4));
		expect((await runner.run(ctx())).status).toBe("skipped");
		expect(callsMatching("exit 0")).toHaveLength(2);
	});

	it("keeps the verdict transient when one candidate stalls and the other is absent", async () => {
		const runner = await loadRunner();
		safeSpawnAsync.mockImplementation(async (cmd: string) =>
			cmd === "pwsh" ? timeoutResult : notFoundResult,
		);
		expect((await runner.run(ctx())).status).toBe("skipped");
		expect(decisions()[0]?.metadata).toMatchObject({
			outcome: "transient",
			latched: false,
		});
	});

	it("re-probes the module after a timeout once the cooldown expires", async () => {
		const runner = await loadRunner();
		safeSpawnAsync.mockImplementation(async (_cmd: string, args: string[]) =>
			args.some((arg) => arg.includes("Get-Module")) ? timeoutResult : ok(),
		);
		// #5258 r3: the module probe's own verdict, not an absent module.
		expect((await runner.run(ctx())).skipReason).toBe("probe-incomplete");
		expect(callsMatching("Get-Module")).toHaveLength(1);
		expect(
			decisions().find((entry) => entry.metadata?.tool === "psscriptanalyzer")
				?.metadata,
		).toMatchObject({ outcome: "transient", latched: false });

		expect((await runner.run(ctx())).status).toBe("skipped");
		expect(callsMatching("Get-Module")).toHaveLength(1);

		vi.setSystemTime(new Date(Date.now() + TRANSIENT_BASE_COOLDOWN_MS + 1));
		healthyHost();
		expect((await runner.run(ctx())).status).toBe("succeeded");
	});

	it("does not read a failed module spawn as a missing module", async () => {
		const runner = await loadRunner();
		// `spawn UNKNOWN` is the #533 Windows class: the child never started, so
		// nothing was learned about the module. Latching it as "not installed"
		// disabled PowerShell analysis for the session on hosts that had it.
		safeSpawnAsync.mockImplementation(async (_cmd: string, args: string[]) =>
			args.some((arg) => arg.includes("Get-Module"))
				? spawnUnknownResult
				: ok(),
		);
		expect((await runner.run(ctx())).status).toBe("skipped");
		expect(
			decisions().find((entry) => entry.metadata?.tool === "psscriptanalyzer")
				?.metadata,
		).toMatchObject({ outcome: "transient", latched: false });

		vi.setSystemTime(new Date(Date.now() + TRANSIENT_BASE_COOLDOWN_MS + 1));
		healthyHost();
		expect((await runner.run(ctx())).status).toBe("succeeded");
	});

	it("reports a present-but-rejecting interpreter as rejected, not missing", async () => {
		const runner = await loadRunner();
		// pwsh is absent, powershell answers and refuses. Collapsing both to
		// not-found tells the user to install PowerShell they already have, and
		// fabricates the cause in the telemetry.
		safeSpawnAsync.mockImplementation(async (cmd: string) =>
			cmd === "pwsh" ? notFoundResult : rejectedResult,
		);
		expect((await runner.run(ctx())).status).toBe("skipped");
		expect(decisions()[0]?.metadata).toMatchObject({
			tool: "powershell",
			outcome: "non-installable",
			cause: "probe-rejected",
			latched: true,
		});
	});

	it("latches a genuinely missing module", async () => {
		const runner = await loadRunner();
		safeSpawnAsync.mockImplementation(async (_cmd: string, args: string[]) =>
			args.some((arg) => arg.includes("Get-Module")) ? moduleMissing : ok(),
		);
		expect((await runner.run(ctx())).skipReason).toBe("not-installed");
		expect(
			decisions().find((entry) => entry.metadata?.tool === "psscriptanalyzer")
				?.metadata,
		).toMatchObject({ outcome: "missing", cause: "not-found", latched: true });

		vi.setSystemTime(new Date(Date.now() + TRANSIENT_BASE_COOLDOWN_MS * 4));
		expect((await runner.run(ctx())).status).toBe("skipped");
		expect(callsMatching("Get-Module")).toHaveLength(1);
	});
});

describe("psscriptanalyzer execution-policy-blocked -File run (#1540)", () => {
	it("never reads an execution-policy-blocked -File run as clean", async () => {
		const runner = await loadRunner();
		hostWithFileResult(executionPolicyBlockedResult);

		const result = await runner.run(ctx());
		// The pre-fix bug: empty stdout from a failed run parses to zero
		// diagnostics, and the runner reports "succeeded" -- a blocked analyzer
		// masquerading as a clean file.
		expect(result.status).not.toBe("succeeded");

		const execDecision = decisions().find(
			(entry) => entry.metadata?.tool === "psscriptanalyzer-exec",
		);
		expect(execDecision?.metadata).toMatchObject({
			outcome: "non-installable",
			cause: "policy-denied",
			latched: true,
		});
		expect(await ledgerReasons("powershell-run-failed")).toEqual(
			expect.arrayContaining([
				expect.objectContaining({
					subject: "psscriptanalyzer",
					reason: expect.stringMatching(/execution polic/i),
				}),
			]),
		);
		// #5400: this runner shares nothing with a refused tree-sitter grammar
		// fetch, so it must not write the grammar kind any more.
		expect(await ledgerReasons("grammar-blocked")).toEqual([]);
	});

	it("latches the policy block so a later save does not re-spawn -File", async () => {
		const runner = await loadRunner();
		hostWithFileResult(executionPolicyBlockedResult);
		await runner.run(ctx());
		expect(callsMatching("-File")).toHaveLength(1);

		// #6759: the host's policy is the stated cause, which holds no commit.
		expect(await runner.run(ctx())).toMatchObject({
			status: "skipped",
			skipReason: "probe-rejected",
		});
		// Still latched -- no second -File spawn for the same session.
		expect(callsMatching("-File")).toHaveLength(1);
	});

	it("does not silently skip when the -File run's status is null", async () => {
		const runner = await loadRunner();
		hostWithFileResult(fileRunStatusNullResult);

		const result = await runner.run(ctx());
		expect(result.status).not.toBe("succeeded");

		// The pre-fix bug: `status === null` returned `skipped` with no
		// availability_decision at all -- indistinguishable from a project with
		// no PowerShell files.
		const execDecision = decisions().find(
			(entry) => entry.metadata?.tool === "psscriptanalyzer-exec",
		);
		expect(execDecision).toBeDefined();
		expect(execDecision?.metadata).toMatchObject({ outcome: "transient" });
		expect(await ledgerReasons("powershell-run-failed")).toEqual(
			expect.arrayContaining([
				expect.objectContaining({
					subject: "psscriptanalyzer",
				}),
			]),
		);
	});

	// #6759: the latch also answers while a broken run cools down. That skip must
	// state no reason, or the commit gate would accept what a broken tool left.
	it("states no reason while a broken -File run cools down", async () => {
		const runner = await loadRunner();
		hostWithFileResult(fileRunStatusNullResult);
		await runner.run(ctx());

		const cooling = await runner.run(ctx());
		expect(cooling.status).toBe("skipped");
		expect(cooling).not.toHaveProperty("skipReason");
		expect(callsMatching("-File")).toHaveLength(1);
	});

	it("does not latch a spawn-UNKNOWN -File run off for the session (#1556 review F1)", async () => {
		const runner = await loadRunner();
		// The child never started -- the #533 Windows `spawn UNKNOWN` class,
		// reused from the module-availability suite above. Nothing was learned
		// about the execution policy, so this must decay the same way the
		// nonzero-exit branch already does, not latch `-File` off durably.
		hostWithFileResult(spawnUnknownResult);

		const result = await runner.run(ctx());
		expect(result.status).not.toBe("succeeded");

		const execDecision = decisions().find(
			(entry) => entry.metadata?.tool === "psscriptanalyzer-exec",
		);
		expect(execDecision?.metadata).toMatchObject({
			outcome: "transient",
			cause: "probe-rejected",
			latched: false,
		});

		// Pre-fix bug: a spawn-UNKNOWN on this run passed classified.outcome
		// through raw, which classifyProbeFailure calls "non-installable" and
		// the latch treats as durable -- permanently disabling PSScriptAnalyzer
		// for the session. A transient verdict still has a cooldown of its own
		// (unlike a latching one, it is never permanent) so advance past it and
		// confirm a later save re-spawns -File instead of reusing a stale
		// "unavailable" verdict forever.
		vi.setSystemTime(new Date(Date.now() + TRANSIENT_BASE_COOLDOWN_MS + 1));
		hostWithFileResult(spawnUnknownResult);
		await runner.run(ctx());
		expect(callsMatching("-File")).toHaveLength(2);
	});

	// #6475: -Path reads a wildcard pattern, so `build/awk [1] dir` matched no
	// file and the empty answer read as clean.
	it("hands the analyzer the file as a literal path", async () => {
		let script = "";
		safeSpawnAsync.mockImplementation(async (_cmd, args: string[]) => {
			const at = args.indexOf("-File");
			if (at >= 0) script = fs.readFileSync(args[at + 1], "utf8");
			return ok("[]");
		});
		await (await loadRunner()).run(ctx());

		expect(script).toContain("$literal = [WildcardPattern]::Escape($FilePath)");
		expect(script).toContain("Invoke-ScriptAnalyzer -Path $literal |");
		expect(script).not.toContain("-Path $FilePath");
	});

	it("still reports a genuinely clean -File run as succeeded", async () => {
		const runner = await loadRunner();
		healthyHost();
		const result = await runner.run(ctx());
		expect(result.status).toBe("succeeded");
		expect(result.diagnostics).toHaveLength(0);
	});

	// #2691: the `-File` analysis spawn passed no `cwd`, so it ran under the
	// extension host's `process.cwd()` instead of `ctx.cwd` -- same shape as
	// #1731 (sqlfluff). `Invoke-ScriptAnalyzer -Path $FilePath` with no
	// `-Settings` only auto-discovers `PSScriptAnalyzerSettings.psd1` in the
	// directory of the `-Path` argument itself (PSScriptAnalyzer's
	// `FindSettingsMode` derives `directory` from `Path.GetDirectoryName`
	// of the `-Path` value, with no upward walk and no cwd fallback), and
	// `$FilePath` here is already the absolute `path.resolve(cwd,
	// ctx.filePath)`, so this is a consistency fix (matching the two
	// `-Command` probes' cwd) rather than a config-resolution behavior
	// change.
	it("spawns the -File analysis run with ctx.cwd, not the host's (#2691)", async () => {
		const runner = await loadRunner();
		const testCtx = ctx();
		healthyHost();
		await runner.run(testCtx);
		const fileCalls = callsMatching("-File");
		expect(fileCalls).toHaveLength(1);
		const [, , options] = fileCalls[0];
		expect(options?.cwd).toBe((testCtx as unknown as { cwd: string }).cwd);
	});

	/**
	 * #1604 N1 -- the #1556 F4 review tightened `policyDenied` from a bare
	 * `securityerror|execution polic(y|ies)|running scripts is disabled|
	 * unauthorizedaccess` alternation to requiring `securityerror` paired with
	 * one of the other three, but shipped with no test proving the false
	 * positive it was meant to close. Both tests below reproduce a stderr
	 * shape that matches exactly one side of the old OR and confirm it no
	 * longer latches `-File` off as a policy block. Reverting the regex to
	 * the pre-#1556 OR alternation turns both red.
	 */
	it("does not classify a bare UnauthorizedAccess file-permission error as policy-denied (#1604 N1)", async () => {
		const runner = await loadRunner();
		// A real .NET UnauthorizedAccessException from a locked/permission-denied
		// file read -- PowerShell files this under CategoryInfo "PermissionDenied",
		// never "SecurityError". No execution-policy phrase appears either.
		hostWithFileResult({
			stdout: "",
			stderr:
				"Access to the path 'C:\\locked-repro.ps1' is denied.\n" +
				"    + CategoryInfo          : PermissionDenied: (:) [], UnauthorizedAccessException\n" +
				"    + FullyQualifiedErrorId : UnauthorizedAccess",
			status: 1,
		});

		const result = await runner.run(ctx());
		expect(result.status).not.toBe("succeeded");

		const execDecision = decisions().find(
			(entry) => entry.metadata?.tool === "psscriptanalyzer-exec",
		);
		expect(execDecision?.metadata).toMatchObject({
			outcome: "transient",
			cause: "probe-rejected",
			latched: false,
		});
	});

	it("does not classify a bare execution-policy mention without SecurityError as policy-denied (#1604 N1)", async () => {
		const runner = await loadRunner();
		// Some unrelated failure whose stderr happens to name "execution policy"
		// (e.g. a module-load warning) but carries no SecurityError -- not
		// evidence that PowerShell's execution policy blocked this run.
		hostWithFileResult({
			stdout: "",
			stderr:
				"WARNING: The current execution policy only affects the current user " +
				"scope and does not apply here.\n" +
				"Analysis failed for an unrelated reason.",
			status: 1,
		});

		const result = await runner.run(ctx());
		expect(result.status).not.toBe("succeeded");

		const execDecision = decisions().find(
			(entry) => entry.metadata?.tool === "psscriptanalyzer-exec",
		);
		expect(execDecision?.metadata).toMatchObject({
			outcome: "transient",
			cause: "probe-rejected",
			latched: false,
		});
	});
});

describe("psscriptanalyzer exit-0 with unreadable stdout (#1598)", () => {
	it("does not read an exit-0 run with empty stdout as a clean file", async () => {
		const runner = await loadRunner();
		// PS_SCRIPT always writes either the literal `[]` marker or a JSON
		// diagnostics array before it exits 0 -- empty stdout on an exit-0 run
		// is a lost or truncated write, not a genuine "nothing to report".
		hostWithFileResult(ok(""));

		const result = await runner.run(ctx());
		// The pre-fix bug: empty stdout parses to `[]`, and the runner reports
		// "succeeded" with zero diagnostics -- identical to a real clean file.
		expect(result.status).not.toBe("succeeded");
		expect(await ledgerReasons("powershell-run-failed")).toEqual(
			expect.arrayContaining([
				expect.objectContaining({
					subject: "psscriptanalyzer",
					reason: expect.stringMatching(/empty/i),
				}),
			]),
		);
		const stdoutDecision = decisions().find(
			(entry) => entry.metadata?.tool === "psscriptanalyzer-stdout",
		);
		expect(stdoutDecision?.metadata).toMatchObject({
			outcome: "transient",
			latched: false,
		});
	});

	it("does not read an exit-0 run with malformed JSON stdout as a clean file", async () => {
		const runner = await loadRunner();
		// Truncated JSON: a real repro shape for a pipe cut mid-write.
		hostWithFileResult(ok('[{"RuleName":"PSAvoidUsingCmdletAliases","Line":'));

		const result = await runner.run(ctx());
		expect(result.status).not.toBe("succeeded");
		expect(await ledgerReasons("powershell-run-failed")).toEqual(
			expect.arrayContaining([
				expect.objectContaining({
					subject: "psscriptanalyzer",
					reason: expect.stringMatching(/unparseable/i),
				}),
			]),
		);
	});

	it("does not latch -File off for the session on an unreadable-stdout run", async () => {
		const runner = await loadRunner();
		hostWithFileResult(ok(""));
		await runner.run(ctx());

		// A single bad read is not durable evidence -File itself is broken --
		// the very next save with a healthy host must still analyze normally.
		healthyHost();
		const result = await runner.run(ctx());
		expect(result.status).toBe("succeeded");
		expect(callsMatching("-File")).toHaveLength(2);
	});
});

// #6130 CRvP fold: round 3b's wall deadline caps every probe at the
// remaining wall, but notePsDecision kept recording the configured
// PS_TIMEOUT_MS (30000) on every availability_decision row — the record named
// a budget the wall never enforced. The rows must name what was enforced.
describe("psscriptanalyzer decision rows name the enforced budget (#6130 CRvP)", () => {
	type WallProbe =
		| { mode: "hang" }
		| { mode: "reject"; afterMs: number }
		| { mode: "absent"; afterMs: number }
		| { mode: "ok"; afterMs: number };

	/**
	 * A spawn double honouring the safe-spawn contract the
	 * serial-availability-wall-deadline suite documents — the earlier of
	 * `timeout` and the absolute `deadlineAt` wins, floored at 0 — advancing
	 * the frozen Date only when a fake child ANSWERS, because the draw-down
	 * is the axis under test.
	 */
	function wallHonouringSpawn(
		behaviorFor: (cmd: string, args: string[]) => WallProbe,
	): void {
		safeSpawnAsync.mockImplementation(
			async (
				cmd: string,
				args: string[],
				options: Record<string, unknown> = {},
			) => {
				const configured =
					typeof options.timeout === "number" &&
					Number.isFinite(options.timeout)
						? options.timeout
						: 30_000;
				const deadlineRemaining =
					typeof options.deadlineAt === "number" &&
					Number.isFinite(options.deadlineAt)
						? options.deadlineAt - Date.now()
						: Number.POSITIVE_INFINITY;
				const effective = Math.max(0, Math.min(configured, deadlineRemaining));
				const behavior = behaviorFor(cmd, args);
				if (behavior.mode === "hang") {
					// No Date advance: the stall sampler reads a frozen-clock jump
					// as a host stall (a fake-clock artifact), and the timeout
					// result is the same one this file's existing timeout cases
					// return.
					return timeoutResult;
				}
				const spent = Math.min(behavior.afterMs, effective);
				vi.setSystemTime(new Date(Date.now() + spent));
				if (spent < behavior.afterMs) return timeoutResult;
				if (behavior.mode === "reject")
					return { stdout: "", stderr: "error", status: 1 };
				if (behavior.mode === "absent") return moduleMissing;
				return ok();
			},
		);
	}

	it("the search's aggregate row names the wall the search ran under, not PS_TIMEOUT_MS", async () => {
		const runner = await loadRunner();
		// The reviewer's scenario: pwsh spends 3 s rejecting, powershell
		// hangs and the wall caps it at the remaining 7 s.
		wallHonouringSpawn((cmd) =>
			cmd === "pwsh" ? { mode: "reject", afterMs: 3_000 } : { mode: "hang" },
		);
		expect((await runner.run(ctx())).status).toBe("skipped");

		const searchRow = decisions().find(
			(entry) => entry.metadata?.tool === "powershell",
		);
		expect(searchRow?.metadata).toMatchObject({
			verdict: "unavailable",
			outcome: "transient",
			cause: "probe-timeout",
		});
		// The enforced budget of the whole search: the 10 s wall drawn at its
		// start, capped by the candidates' two 30 s timeouts (they never bind).
		// Pre-fix the row named the configured 30000 the wall capped at 10000.
		expect(searchRow?.metadata?.budgetMs).toBe(
			Math.min(2 * 30_000, HOOK_WALL_BUDGET_MS.tool_result_edit),
		);
		// The hoisted candidate walk still probes both interpreters, in order:
		// the aggregate row is the search's verdict, and the search is these
		// two named candidates (a prove-diff survivor showed the name literals
		// had no pin after the hoist).
		const probeCommands = (
			safeSpawnAsync.mock.calls as Array<[string, string[]]>
		)
			.filter((call) => call[1].some((arg) => arg.includes("exit 0")))
			.map((call) => call[0]);
		expect(probeCommands).toEqual(["pwsh", "powershell"]);
	});

	it("the module row names the budget drawn at its probe, after the search spent part of the wall", async () => {
		const runner = await loadRunner();
		// pwsh answers cold after 4 s; the module probe then draws the
		// REMAINING wall instead of a fresh budget.
		wallHonouringSpawn((_cmd, args) =>
			args.some((arg) => arg.includes("Get-Module"))
				? { mode: "absent", afterMs: 0 }
				: { mode: "ok", afterMs: 4_000 },
		);
		expect((await runner.run(ctx())).skipReason).toBe("not-installed");

		const searchRow = decisions().find(
			(entry) => entry.metadata?.tool === "powershell",
		);
		const moduleRow = decisions().find(
			(entry) => entry.metadata?.tool === "psscriptanalyzer",
		);
		// The interpreter probe ran at the wall's start: its enforced ceiling
		// is the full remaining wall.
		expect(searchRow?.metadata).toMatchObject({ verdict: "available" });
		expect(searchRow?.metadata?.budgetMs).toBe(
			HOOK_WALL_BUDGET_MS.tool_result_edit,
		);
		// The module probe drew the REMAINING wall after pwsh spent 4 s:
		// 6000 enforced -- not the configured 30000, and not a fresh 10000
		// either.
		expect(moduleRow?.metadata).toMatchObject({
			outcome: "missing",
			cause: "not-found",
		});
		expect(moduleRow?.metadata?.budgetMs).toBe(
			HOOK_WALL_BUDGET_MS.tool_result_edit - 4_000,
		);
	});

	it("the analysis pass keeps the configured 30 s: its spawn carries no deadline", async () => {
		const runner = await loadRunner();
		healthyHost();
		expect((await runner.run(ctx())).status).toBe("succeeded");

		const execRow = decisions().find(
			(entry) => entry.metadata?.tool === "psscriptanalyzer-exec",
		);
		expect(execRow?.metadata).toMatchObject({ verdict: "available" });
		// The -File spawn passes no deadlineAt, so PS_TIMEOUT_MS IS the
		// enforced budget there and the record keeps naming it.
		expect(execRow?.metadata?.budgetMs).toBe(30_000);
		const fileCall = callsMatching("-File")[0];
		expect(fileCall?.[2]?.deadlineAt).toBeUndefined();
		// The module probe's own available row, drawn at the wall's start
		// (healthyHost spends no fake time). With the rows above, this is the
		// full row population: search-available, search-aggregate,
		// module-available, module-unavailable, exec.
		const moduleRow = decisions().find(
			(entry) => entry.metadata?.tool === "psscriptanalyzer",
		);
		expect(moduleRow?.metadata).toMatchObject({ verdict: "available" });
		expect(moduleRow?.metadata?.budgetMs).toBe(
			HOOK_WALL_BUDGET_MS.tool_result_edit,
		);
	});
});
