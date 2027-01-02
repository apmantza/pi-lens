import {
	toolAbsentSkip,
	type AvailabilityVerdict,
} from "./utils/runner-helpers.js";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { incrementDegradationCount } from "../../degradation-ledger.js";
import { HOOK_WALL_BUDGET_MS } from "../../hook-budgets.js";
import { safeSpawnAsync, type SpawnResult } from "../../safe-spawn.js";
import { scannerReportParentDir } from "../../scanner-temp-root.js";
import { probeToolAsync } from "../../tool-probe.js";
import { resolveRunnerCwd } from "../../tool-cwd.js";
import { classifyRunOutcome } from "./utils/spawn-outcome.js";
import type {
	Diagnostic,
	DispatchContext,
	RunnerDefinition,
	RunnerVerdict,
} from "../types.js";
import {
	cleanResult,
	faultSkip,
	findingsResult,
	hasEntries,
	skipped,
} from "../types.js";
import {
	EMPTY_REPORT,
	finishParsedRun,
	readReport,
	type ReportAnswer,
	type ReportShape,
	type ReportSink,
	type ShapedReport,
} from "./utils/tool-failure.js";
import { PRIORITY } from "../priorities.js";
import {
	type AvailabilityCause,
	type AvailabilityOutcome,
	classifyProbeFailure,
	createAvailabilityLatch,
	isLatchingOutcome,
	logAvailabilityDecision,
	startHostStallSampler,
} from "./utils/availability-policy.js";
import { semanticFor } from "../types.js";

// The PS script written to a temp file each run. `-File` with a temp script
// keeps the analysis argv free of embedded script text; safe-spawn itself never
// uses a shell (#817), so nothing here is quoting-sensitive.
const PS_SCRIPT = `
param([string]$FilePath)
Import-Module PSScriptAnalyzer -ErrorAction Stop
# -Path is a wildcard pattern: a folder named "[1]" matches nothing and says
# nothing (#6475). Escaped, a path that names no file is an error.
$literal = [WildcardPattern]::Escape($FilePath)
try {
  $results = @(Invoke-ScriptAnalyzer -Path $literal | Select-Object RuleName,@{N='Severity';E={$_.Severity.ToString()}},Line,Column,Message)
} catch {
  if ($_.FullyQualifiedErrorId -notlike 'SETTINGS_ERROR,*') { throw }
  Write-Output (ConvertTo-Json -Compress @{ SettingsError = $_.Exception.Message })
  exit 0
}
# A settings file that does not parse is dropped without a word and the file is
# analysed on the defaults (1.25.0, #6735). PowerShell's parser says so.
$settings = [System.IO.Path]::Combine([System.IO.Path]::GetDirectoryName($FilePath), 'PSScriptAnalyzerSettings.psd1')
$tokens = $null; $parseErrors = $null
if ([System.IO.File]::Exists($settings)) { [void][System.Management.Automation.Language.Parser]::ParseFile($settings, [ref]$tokens, [ref]$parseErrors) }
if ($parseErrors) {
  Write-Output (ConvertTo-Json -Depth 4 -Compress @{ SettingsError = $parseErrors[0].Message; SettingsFile = $settings; Results = $results })
  exit 0
}
if ($results.Count -eq 0) { Write-Output '[]'; exit 0 }
$results | ConvertTo-Json -Depth 3 -Compress
`.trim();

const PS_TIMEOUT_MS = 30000;

/** The interpreter candidates the serial search walks, in order (#1490). */
const PS_CMD_CANDIDATES = ["pwsh", "powershell"] as const;

/**
 * The budget a probe spawned NOW actually runs under: safe-spawn enforces
 * the earlier of `timeout` (PS_TIMEOUT_MS) and the absolute `deadlineAt`,
 * floored at 0 — the contract the serial-search test double honours. Once
 * the serial search has spent part of the wall, the enforced ceiling is the
 * remaining wall, and the decision record must name what was enforced
 * (#6130 CRvP: every probe row used to name the configured 30 s the wall
 * had capped).
 */
function enforcedProbeBudgetMs(availabilityDeadlineAt: number): number {
	return Math.max(
		0,
		Math.min(PS_TIMEOUT_MS, availabilityDeadlineAt - Date.now()),
	);
}

/**
 * PowerShell spawns go through `safeSpawnAsync` (#1490).
 *
 * The hand-rolled version returned `status: null` for a timeout, a synchronous
 * `spawn UNKNOWN` and a missing binary alike, so the call site had nothing to
 * classify and remembered every one of them as "PowerShell analysis is not
 * available". `safeSpawnAsync` carries the standard taxonomy — `failure`,
 * `spawnFailure.kind` and the errno on `error` — which is what lets the
 * availability policy tell a stall from an absence.
 *
 * The two presence probes that used to share this wrapper now go through
 * `probeToolAsync` (#2894), so the only spawn left here is the ANALYSIS pass
 * — which always has a project to resolve `PSScriptAnalyzerSettings.psd1`
 * against. `cwd` is required to keep it that way.
 */
function spawnPs(
	cmd: string,
	args: string[],
	options: { timeoutMs?: number; cwd: string },
): Promise<SpawnResult> {
	const { timeoutMs = PS_TIMEOUT_MS, cwd } = options;
	return safeSpawnAsync(cmd, args, {
		cwd,
		timeout: timeoutMs,
		resourceLabel: "psscriptanalyzer",
	});
}

/**
 * The two verdicts this runner memoizes, both owned by the shared policy.
 *
 * The availability-policy coverage gate never flagged either of them, and the
 * reason is not a bug in the gate: it recognises a probe by a quoted VERSION
 * FLAG, and neither probe below asks for a version. One runs `exit 0` to see if
 * an interpreter answers; the other asks `Get-Module -ListAvailable`. A
 * capability probe with no version flag is invisible to that pre-filter, so this
 * file was skipped before any unit was analysed. The residual gate blindness is
 * tracked with #1489's gate work; the migration here does not depend on it.
 */
const psCmdLatch = createAvailabilityLatch();
const psAnalyzerLatchByCmd = new Map<
	string,
	ReturnType<typeof createAvailabilityLatch>
>();
/**
 * Whether `-File` actually executes, keyed by interpreter (#1540).
 *
 * Neither probe above asks `-File` a question -- both use `-Command`, which
 * PowerShell's execution policy does not gate. Under `Restricted`/`AllSigned`
 * that lets both probes report "available" while the real analysis spawn
 * (which DOES go through `-File`) gets a policy `SecurityError` on stderr and
 * exits nonzero with empty stdout. This latch is deliberately populated by
 * the real analysis run rather than a third `-Command`-shaped probe, so the
 * verdict it records is direct evidence about `-File`, not an inference from
 * a proxy that has already been shown to disagree with it.
 */
const psExecLatchByCmd = new Map<
	string,
	ReturnType<typeof createAvailabilityLatch>
>();
let psCmd: string | null = null;

/** Record one decision, and report whether the caller may retry later. */
function notePsDecision(
	latch: ReturnType<typeof createAvailabilityLatch>,
	tool: string,
	/**
	 * The budget THIS verdict's work ran under — the enforced ceiling, not
	 * the configured constant (#6130 CRvP). The probe sites draw it at their
	 * probe; the analysis pass passes PS_TIMEOUT_MS, because its spawn
	 * carries no deadline and 30 s is what it enforces.
	 */
	budgetMs: number,
	verdict:
		| { available: true; elapsedMs: number; hostStallMs: number }
		| {
				available: false;
				outcome: AvailabilityOutcome;
				cause: AvailabilityCause;
				elapsedMs: number;
				hostStallMs: number;
		  },
): void {
	let retryAfterMs: number | undefined;
	if (verdict.available) {
		latch.noteAvailable();
	} else {
		const delay = latch.noteUnavailable(verdict.outcome, verdict.cause);
		if (delay > 0) retryAfterMs = delay;
	}
	logAvailabilityDecision({
		tool,
		verdict: verdict.available ? "available" : "unavailable",
		outcome: verdict.available ? "success" : verdict.outcome,
		cause: verdict.available ? "ok" : verdict.cause,
		elapsedMs: verdict.elapsedMs,
		latched: verdict.available || isLatchingOutcome(verdict.outcome),
		classifiedBy: "probe",
		hostStallMs: verdict.hostStallMs,
		...(retryAfterMs !== undefined && { retryAfterMs }),
		budgetMs,
	});
}

/**
 * Drop both verdicts at the session boundary (#1490 review).
 *
 * Every other runner gets this for free through
 * `resetDispatchAvailabilityState`'s generation counter; these latches are local
 * to the module, so `session_start` clears them explicitly. Without it, a
 * PowerShell or module install performed mid-process is invisible until the host
 * restarts — the same "suppression outliving its session" defect #1222 fixed for
 * install attempts.
 */
export function resetPsScriptAnalyzerAvailability(): void {
	psCmdLatch.reset();
	psAnalyzerLatchByCmd.clear();
	psExecLatchByCmd.clear();
	psCmd = null;
}

/**
 * Resolve the PowerShell binary, once per session per verdict.
 *
 * A candidate that times out is NOT evidence that PowerShell is absent, so the
 * loop only concludes "missing" when every candidate answered with a durable
 * failure. One transient candidate makes the whole verdict transient, and the
 * next turn after the cooldown probes again.
 *
 * #6130 R3b: the serial pwsh/powershell search shares ONE wall deadline with
 * the module probe (the dart-analyze seam, drawn in `run`), passed down as
 * safe-spawn's `deadlineAt`: the earlier of `timeout` and `deadlineAt` wins,
 * so a candidate spends at most the remaining wall instead of a fresh
 * PS_TIMEOUT_MS.
 */
async function resolvePowerShellCmd(
	availabilityDeadlineAt: number,
): Promise<string | null> {
	const memo = psCmdLatch.read();
	if (memo !== null) return memo ? psCmd : null;

	// #6130 CRvP: the budget the WHOLE search was measured against — the
	// wall remaining at the search's start, capped by the candidates'
	// configured timeouts adding up. The aggregate row names it the way the
	// toolchain sweep names its sweep budget (one search-level number beside
	// the summed elapsed), never the per-probe constant the wall capped.
	const searchBudgetMs = Math.min(
		PS_CMD_CANDIDATES.length * PS_TIMEOUT_MS,
		Math.max(0, availabilityDeadlineAt - Date.now()),
	);

	// Rank what the candidates said, rather than collapsing every failure to
	// "not-found" (#1490 review). A stall outranks everything: it means we never
	// got an answer. A present-but-rejecting interpreter (nonzero exit, EACCES)
	// is durable but is NOT a missing install, and reporting it as one both sends
	// the user to install PowerShell they already have and fabricates the cause in
	// `availability_decision`. Only an all-candidates ENOENT sweep is `missing`.
	let transient: {
		outcome: AvailabilityOutcome;
		cause: AvailabilityCause;
	} | null = null;
	let rejected: {
		outcome: AvailabilityOutcome;
		cause: AvailabilityCause;
	} | null = null;
	let elapsedTotalMs = 0;
	let stallTotalMs = 0;
	for (const candidate of PS_CMD_CANDIDATES) {
		const sampler = startHostStallSampler();
		const startedAt = Date.now();
		// Drawn at the probe: the ceiling safe-spawn will enforce for it.
		const probeBudgetMs = enforcedProbeBudgetMs(availabilityDeadlineAt);
		const result = await probeToolAsync(
			candidate,
			["-NoProfile", "-NonInteractive", "-Command", "exit 0"],
			{
				timeout: PS_TIMEOUT_MS,
				deadlineAt: availabilityDeadlineAt,
				resourceLabel: "psscriptanalyzer",
			},
		);
		const hostStallMs = sampler.stop();
		const elapsedMs = Date.now() - startedAt;
		elapsedTotalMs += elapsedMs;
		stallTotalMs += hostStallMs;
		if (!result.error && result.status === 0) {
			psCmd = candidate;
			notePsDecision(psCmdLatch, "powershell", probeBudgetMs, {
				available: true,
				elapsedMs,
				hostStallMs,
			});
			return candidate;
		}
		const classified = classifyProbeFailure(result, { hostStallMs });
		if (classified.outcome === "transient") transient ??= classified;
		else if (classified.outcome !== "missing") rejected ??= classified;
	}

	psCmd = null;
	const verdict = transient ??
		rejected ?? {
			outcome: "missing" as const,
			cause: "not-found" as const,
		};
	notePsDecision(psCmdLatch, "powershell", searchBudgetMs, {
		available: false,
		outcome: verdict.outcome,
		cause: verdict.cause,
		elapsedMs: elapsedTotalMs,
		hostStallMs: stallTotalMs,
	});
	return null;
}

/** The typed verdict of the module probe for `cmd`, for the skip's stated cause (#5258). */
function moduleVerdict(cmd: string): AvailabilityVerdict {
	const latch = psAnalyzerLatchByCmd.get(cmd);
	const outcome = latch?.getOutcome() ?? null;
	return {
		outcome,
		cause: latch?.getCause() ?? null,
		elapsedMs: 0,
		latched: outcome !== null,
		retryAtMs: latch?.getRetryAtMs() ?? 0,
	};
}

async function checkModuleAvailable(
	cmd: string,
	availabilityDeadlineAt: number,
): Promise<boolean> {
	let latch = psAnalyzerLatchByCmd.get(cmd);
	if (!latch) {
		latch = createAvailabilityLatch();
		psAnalyzerLatchByCmd.set(cmd, latch);
	}
	const memo = latch.read();
	if (memo !== null) return memo;

	const sampler = startHostStallSampler();
	const startedAt = Date.now();
	// Drawn at the probe: the ceiling safe-spawn will enforce for it.
	const probeBudgetMs = enforcedProbeBudgetMs(availabilityDeadlineAt);
	const result = await probeToolAsync(
		cmd,
		[
			"-NoProfile",
			"-NonInteractive",
			"-Command",
			"if (Get-Module -ListAvailable PSScriptAnalyzer) { exit 0 } else { exit 1 }",
		],
		{
			timeout: PS_TIMEOUT_MS,
			deadlineAt: availabilityDeadlineAt,
			resourceLabel: "psscriptanalyzer",
		},
	);
	const hostStallMs = sampler.stop();
	const elapsedMs = Date.now() - startedAt;
	if (!result.error && result.status === 0) {
		notePsDecision(latch, "psscriptanalyzer", probeBudgetMs, {
			available: true,
			elapsedMs,
			hostStallMs,
		});
		return true;
	}
	// A CLEAN `exit 1` is the module genuinely not being installed — the one
	// outcome an install fixes, so that alone earns the `missing` override.
	//
	// Everything else did not answer the question (#1490 review). A `spawn
	// UNKNOWN`, an EMFILE, an EACCES, or a PowerShell that vanished between the
	// two probes all arrive with an error and no status, and calling those
	// "PSScriptAnalyzer is not installed" latched PowerShell analysis off for the
	// session on hosts where the module was present the whole time.
	const moduleAbsent = result.status === 1 && !result.failure && !result.error;
	const classified = classifyProbeFailure(result, {
		hostStallMs,
		...(moduleAbsent && { unclassifiedFailureOutcome: "missing" as const }),
	});
	let { outcome, cause } = classified;
	if (!moduleAbsent && outcome !== "transient") {
		// Nothing here is evidence about the module, so the verdict must expire.
		outcome = "transient";
		cause = "probe-rejected";
	}
	notePsDecision(latch, "psscriptanalyzer", probeBudgetMs, {
		available: false,
		outcome,
		cause,
		elapsedMs,
		hostStallMs,
	});
	return false;
}

/**
 * One `PS_SCRIPT` record: its `Select-Object` always writes the `RuleName` and
 * `Severity` strings, and a finding carries its `Message` and a `Line`. A
 * file-level rule (PSUseBOMForUnicodeEncodedFile) prints `Line: null`: that is
 * a finding about the whole file, read at line 1, and not a malformed record
 * (#6136). Any other record without one makes the report unreadable (#6205
 * F19, #6216).
 */
const PS_RESULT = {
	fields: {
		RuleName: "string",
		Severity: "string",
		Message: "nonempty",
		Line: { nullable: "line" },
		Column: { optional: "number" },
	},
} as const satisfies ReportShape;

/**
 * `PS_SCRIPT`'s record for a settings file that was refused or not read
 * (#6735), with the findings of the defaults in the second case.
 */
const PS_SETTINGS_REFUSED = {
	fields: {
		SettingsError: "nonempty",
		SettingsFile: { optional: "string" },
		Results: { optional: { list: PS_RESULT } },
	},
} as const satisfies ReportShape;

/**
 * `null` means "unreadable" (#1598): empty stdout, or stdout that is no
 * `PS_SCRIPT` report. `PS_SCRIPT` writes either the literal `[]` marker or a
 * `ConvertTo-Json` object or array of objects (`PS_RESULT`). Anything else on
 * an exit-0 run is not a clean-file answer: a lost or truncated write between
 * the child and us, or JSON of another shape (`{}`, `123`, `[1]`, #6205 F19).
 */
export function parsePSAnalyzerOutput(
	raw: string,
	filePath: string,
	sink: ReportSink,
): ReportAnswer<Diagnostic> {
	const trimmed = raw.trim();
	if (trimmed === "[]") return EMPTY_REPORT;
	const single = sink.json(trimmed, PS_RESULT);
	const items = single ? [single] : sink.json(trimmed, { list: PS_RESULT });
	if (!items || !hasEntries(items)) return null;
	const diagnostics = toDiagnostics(items, filePath);
	return hasEntries(diagnostics) ? diagnostics : EMPTY_REPORT;
}

function toDiagnostics(
	items: readonly ShapedReport<typeof PS_RESULT>[],
	filePath: string,
): Diagnostic[] {
	return items.map((item) => {
		const sev = item.Severity.toLowerCase();
		const severity: "error" | "warning" | "info" =
			sev === "error" || sev === "parseerror"
				? "error"
				: sev === "information"
					? "info"
					: "warning";
		const rule = item.RuleName;
		const line = item.Line ?? 1;
		return {
			id: `psscriptanalyzer-${rule}-${line}`,
			message: `[${rule}] ${item.Message}`,
			filePath,
			line,
			column: item.Column ?? 1,
			severity,
			semantic: semanticFor(severity),
			tool: "psscriptanalyzer",
			rule,
			fixable: false,
		};
	});
}

function readReportObject(
	stdout: string,
): ShapedReport<typeof PS_SETTINGS_REFUSED> | undefined {
	let refusal: ShapedReport<typeof PS_SETTINGS_REFUSED> | undefined;
	readReport(stdout, (out, sink) => {
		refusal = sink.json(out.trim(), PS_SETTINGS_REFUSED) ?? undefined;
		return null;
	});
	return refusal;
}

const psScriptAnalyzerRunner: RunnerDefinition = {
	id: "psscriptanalyzer",
	appliesTo: ["powershell"],
	priority: PRIORITY.GENERAL_ANALYSIS,
	skipTestFiles: false,

	async run(ctx: DispatchContext): Promise<RunnerVerdict> {
		// #6130 R3b: ONE wall deadline for the whole serial availability
		// search (pwsh, then powershell, then the module probe), drawn once
		// and passed down through safe-spawn's `deadlineAt` — the dart-analyze
		// seam the R3 serial searches use. Each raw probe otherwise restarts a
		// fresh PS_TIMEOUT_MS (30 s): a slow-rejecting pwsh plus a hanging
		// powershell ran 60 s against the 10 s tool_result_edit wall, so the
		// first edit's skip verdict rendered only after the wall abandoned it.
		const availabilityDeadlineAt =
			Date.now() + HOOK_WALL_BUDGET_MS.tool_result_edit;
		const cmd = await resolvePowerShellCmd(availabilityDeadlineAt);
		if (!cmd) return toolAbsentSkip(ctx.cwd);

		if (!(await checkModuleAvailable(cmd, availabilityDeadlineAt))) {
			return toolAbsentSkip(ctx.cwd, { verdict: moduleVerdict(cmd) });
		}

		let execLatch = psExecLatchByCmd.get(cmd);
		if (!execLatch) {
			execLatch = createAvailabilityLatch();
			psExecLatchByCmd.set(cmd, execLatch);
		}
		// A durably blocked `-File` execution (an execution policy, typically) is
		// a fact about the interpreter, not about any one file -- re-spawning on
		// every save would just re-confirm the same policy every time (#1540).
		if (execLatch.read() === false) {
			// Only the host's policy is a stated cause. A latch cooling down after a
			// broken run stays bare, so the commit gate keeps refusing (#6759).
			if (execLatch.getCause() === "policy-denied")
				return skipped("probe-rejected");
			return { status: "skipped", diagnostics: [], semantic: "none" };
		}

		const cwd = resolveRunnerCwd(ctx, "psscriptanalyzer");
		const absPath = path.resolve(cwd, ctx.filePath);

		// Write script to temp file so we avoid cmd.exe quoting entirely
		const tmpScript = path.join(
			scannerReportParentDir(),
			`pi-lens-psa-${process.pid}.ps1`,
		);
		await fs.writeFile(tmpScript, PS_SCRIPT, "utf-8");

		try {
			const sampler = startHostStallSampler();
			const startedAt = Date.now();
			const result = await spawnPs(
				cmd,
				[
					"-NoProfile",
					"-NonInteractive",
					"-File",
					tmpScript,
					"-FilePath",
					absPath,
				],
				{ timeoutMs: PS_TIMEOUT_MS, cwd },
			);
			const hostStallMs = sampler.stop();
			const elapsedMs = Date.now() - startedAt;
			// Refused by project trust: that says nothing about the interpreter, and
			// the latch below would answer the next edit with no reason.
			if (result.spawnFailure?.kind === "trust-refused")
				return skipped("trust-refused");

			// The two probes above use `-Command`, which PowerShell's execution
			// policy does not gate; this run uses `-File`, which it does. A
			// crashed/signal-killed process (#1540 second gap) or a blocked/
			// erroring run (#1540 primary gap) must both produce a recorded,
			// legible availability_decision -- never a silent "clean" read of
			// empty stdout, and never a silent skip.
			const runOutcome = classifyRunOutcome({
				result,
				output: result.stdout ?? "",
				exitCodes: { ran: [] },
			});
			if (runOutcome.kind === "did-not-run") {
				const classified = classifyProbeFailure(result, { hostStallMs });
				let { outcome, cause } = classified;
				// A `spawn UNKNOWN`/EMFILE/crash never ran the script, so it is not
				// evidence that `-File` is broken (mirrors the nonzero-exit guard
				// below, and checkModuleAvailable's own guard against over-latching
				// an unclassified failure). Latching an unspawnable prober's
				// verdict would durably disable analysis for the whole session on
				// a host where `-File` works fine.
				if (outcome !== "transient") {
					outcome = "transient";
					cause = "probe-rejected";
				}
				notePsDecision(execLatch, "psscriptanalyzer-exec", PS_TIMEOUT_MS, {
					available: false,
					outcome,
					cause,
					elapsedMs,
					hostStallMs,
				});
				incrementDegradationCount({
					kind: "powershell-run-failed",
					subject: "psscriptanalyzer",
					reason: `PowerShell (${cmd}) -File analysis exited with no status -- crash or signal-killed process`,
				});
				return faultSkip("did-not-run");
			}

			if (runOutcome.kind !== "ran") {
				const stderrText = result.stderr ?? "";
				// Require the SecurityError/UnauthorizedAccess pairing that a real
				// script-load block produces, not a bare "unauthorizedaccess"
				// match (#1556 review F4) -- that word alone also appears in
				// unrelated file-permission and access-denied stderr that has
				// nothing to do with the execution policy, and misclassifying it
				// as `policy-denied` would latch analysis off durably for a
				// transient, per-file permission error.
				const policyDenied =
					/securityerror/i.test(stderrText) &&
					(/execution polic(y|ies)/i.test(stderrText) ||
						/running scripts is disabled/i.test(stderrText) ||
						/unauthorizedaccess/i.test(stderrText));
				const classified = classifyProbeFailure(result, { hostStallMs });
				let { outcome, cause } = classified;
				if (policyDenied) {
					// Direct, unambiguous evidence: PowerShell's own execution
					// policy refused to load the script. Durable until the policy
					// changes, so this is the one case allowed to latch.
					outcome = "non-installable";
					cause = "policy-denied";
				} else if (outcome !== "transient") {
					// A single nonzero exit is not durable evidence that `-File`
					// is broken for every file (mirrors checkModuleAvailable's own
					// guard against over-latching an unclassified failure).
					outcome = "transient";
					cause = "probe-rejected";
				}
				notePsDecision(execLatch, "psscriptanalyzer-exec", PS_TIMEOUT_MS, {
					available: false,
					outcome,
					cause,
					elapsedMs,
					hostStallMs,
				});
				incrementDegradationCount({
					kind: "powershell-run-failed",
					subject: "psscriptanalyzer",
					reason: policyDenied
						? `PowerShell execution policy blocked -File analysis for ${cmd}: ${stderrText.trim().split("\n")[0] || "SecurityError"}`
						: `PowerShell -File analysis for ${cmd} exited ${result.status}: ${stderrText.trim().slice(0, 200) || "no stderr"}`,
				});
				return faultSkip("rejected-invocation");
			}

			// `-File` ran and exited 0: direct proof it works. Log the decision
			// once (memoized by the latch) rather than on every save.
			if (execLatch.read() === null) {
				notePsDecision(execLatch, "psscriptanalyzer-exec", PS_TIMEOUT_MS, {
					available: true,
					elapsedMs,
					hostStallMs,
				});
			}

			const refused = readReportObject(result.stdout);
			if (refused)
				return finishParsedRun({
					tool: "psscriptanalyzer",
					ctx,
					result,
					diagnostics: toDiagnostics(refused.Results ?? [], ctx.filePath),
					report: readReport(result.stdout, () => null).report,
					rejectedConfig: {
						file: refused.SettingsFile ?? undefined,
						detail: refused.SettingsError,
					},
				});

			const { diagnostics, report } = readReport(result.stdout, (out, sink) =>
				parsePSAnalyzerOutput(out, ctx.filePath, sink),
			);

			if (report.kind === "not-a-report") {
				// Exit 0 proves `-File` itself ran, so this does NOT reuse the
				// exec latch above -- one bad read says nothing durable about the
				// interpreter (mirrors the nonzero-exit branch's own guard against
				// over-latching an unclassified failure), and it is logged rather
				// than latched. It must still never be read as a clean file
				// (#1598): empty/malformed stdout on a successful exit is a lost
				// or truncated write, not evidence of zero diagnostics.
				const unreadableReason = result.stdout.trim() ? "unparseable" : "empty";
				logAvailabilityDecision({
					tool: "psscriptanalyzer-stdout",
					verdict: "unavailable",
					outcome: "transient",
					cause: "empty-result",
					elapsedMs,
					latched: false,
					hostStallMs,
					budgetMs: PS_TIMEOUT_MS,
					// A read of the process's own stdout, not classifyProbeFailure, is
					// what decided this (#2209).
					classifiedBy: "caller",
				});
				incrementDegradationCount({
					kind: "powershell-run-failed",
					subject: "psscriptanalyzer",
					reason: `PowerShell -File analysis for ${cmd} exited 0 but stdout was ${unreadableReason}`,
				});
				return faultSkip("report-missing");
			}

			if (!hasEntries(diagnostics)) return cleanResult();

			const hasErrors = diagnostics.some((d) => d.severity === "error");
			return findingsResult(diagnostics, {
				status: hasErrors ? "failed" : "succeeded",
				semantic: hasErrors ? "blocking" : "warning",
			});
		} finally {
			await fs.unlink(tmpScript).catch(() => {});
		}
	},
};

export default psScriptAnalyzerRunner;
