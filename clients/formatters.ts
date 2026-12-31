/**
 * Formatter Definitions for pi-lens
 *
 * Auto-detects formatters based on:
 * - Config files (biome.json, .prettierrc, etc.)
 * - Dependencies (package.json, requirements.txt, etc.)
 * - Binary availability (which/where)
 *
 * Inspired by OpenCode's formatter.ts pattern
 */

import { normalizeForLedger } from "./ledger-bounds.js";
import {
	classifyRunOutcome,
	processCutShort,
} from "./dispatch/runners/utils/spawn-outcome.js";
import { logExtension } from "./extension-log.js";
import { AsyncLocalStorage } from "node:async_hooks";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { basename, extname } from "node:path";
import { BoundedLruCache } from "./bounded-cache.js";
import { createGenerationSource } from "./generation-guard.js";
import {
	basenameForShape,
	normalizeMapKey,
	realpathOrResolve,
	walkUpDirs,
} from "./path-utils.js";
import { resolveToolCwd } from "./tool-cwd.js";
import { findToolConfig, hasToolConfig } from "./tool-config-presence.js";
import { TAPLO_ENV, taploFileArg, taploReadNoFile } from "./taplo-file-arg.js";
import { resolveCargoPackageEdition } from "./cargo-manifest.js";
import { resolveKtfmtGradleStyle } from "./gradle-ktfmt-style.js";
import { resolvePhpCsFixerConfig } from "./php-cs-fixer-config.js";
import { TERRAGRUNT_FILENAMES } from "./file-kinds.js";
import { stripAnsi } from "./sanitize.js";
import {
	detectIndentation,
	hasDetectableIndentation,
} from "./dispatch/indent-detect.js";
import { logLatency } from "./latency-logger.js";
import { compareOrdinal } from "./string-utils.js";
import {
	type AvailabilityLatch,
	classifyFinderFailure,
	createAvailabilityLatch,
	logAvailabilityDecision,
	startHostStallSampler,
} from "./dispatch/runners/utils/availability-policy.js";
import {
	findGlobalBinary,
	findLocalBinUpwards,
	localBinPath,
	VENDOR_BIN_DIRS,
} from "./package-manager.js";
import {
	type InstalledToolResolution,
	resolveInstalledToolCommand,
} from "./dispatch/runners/utils/runner-helpers.js";
import { resolveWriteResult } from "./file-utils.js";
import { safeSpawnAsync } from "./safe-spawn.js";
import { isInSpawnTimeoutCooldown } from "./spawn-timeout-cooldown.js";
import {
	flightTail,
	holdFlight,
	runnerFlightKey,
} from "./dispatch/collect-later-tier.js";
import {
	admittedLookupAnswer,
	withUnadmittedRootSpawns,
} from "./session-repository.js";
import { establishToolAgreement } from "./tool-agreement.js";
import { recordDegradationOnce } from "./degradation-ledger.js";
import { probeToolAsync } from "./tool-probe.js";
import {
	assertInstallAllowed,
	getProjectTrustGeneration,
	getProjectTrustState,
	PROJECT_CODE_REFUSED,
} from "./project-trust.js";
import { getToolPath } from "./installer/index.js";
import { getIsolatedNpxSpawnOptions } from "./tool-probe.js";
import { reportPiLensConfigRecords } from "./config-resolve.js";
import { migrationSubject } from "./config-core/records.js";
import {
	configuredFormatterOf,
	languagePointer,
	type ProjectChoice,
	yieldsToProject,
} from "./language-config.js";
import {
	type FilePolicyResolution,
	languagePolicyForFilePath,
} from "./language-policy-for-file.js";
import {
	getFormatterPolicyForFile,
	getSmartDefaultFormatterName,
	getToolCommandSpec,
	shouldAutoInstallTool,
	hasKtfmtConfig,
	hasKtlintConfig,
	hasNearestPackageJsonDependency,
	hasOxfmtSvelteConfig,
	OXFMT_SUPPORTED_EXTENSIONS,
} from "./tool-policy.js";

// --- Types ---

/**
 * Sentinel a `resolveCommand` returns to mean "do not format this file at
 * all" — distinct from `null`, which means "fall back to the static
 * `command`". #1144's style-preserving resolvers return this when the repo
 * has no config AND the file's indentation is undetectable: running the
 * stock command there is exactly the stock-style imposition the fix bans.
 */
export const SKIP_FORMATTING = "skip-formatting" as const;

/**
 * Sentinel a `resolveCommand` returns when it has PROVEN the selected
 * formatter has no executable — the binary is absent from every place the
 * resolver probed (node_modules/.bin, a venv, a managed install dir, PATH) and
 * no alternative resolved (#2413). Distinct from `null` ("no override, fall
 * back to the static `command`") and from SKIP_FORMATTING ("style-preserving
 * refusal"): the static fallback for these formatters is the SAME bare binary
 * the resolver just proved missing, so spawning it only re-triggers the ENOENT
 * the resolver already observed — and reporting that as a formatting failure is
 * the exact defect this fixes (recurring defect shape 10: an unavailable
 * producer collapsed into an ordinary failed result).
 */
export const FORMATTER_UNAVAILABLE = "formatter-unavailable" as const;
export const FORMATTER_AGREEMENT_UNAVAILABLE =
	"formatter-agreement-unavailable" as const;
/** Only an `npx` download could have run it, and the project is untrusted. */
const FORMATTER_REFUSED = "formatter-refused" as const;
/**
 * A tool the ladder found but could not run: it failed its version check and
 * no later rung replaced it (#5492 r2). Distinct from `FORMATTER_UNAVAILABLE`
 * ("nothing found"): the tool is present and broken, so `formatFile` reports a
 * failed outcome that carries the probe's stderr (#3312), never "not found".
 * A string sentinel like its siblings, with the message after the prefix.
 */
const FORMATTER_REJECTED_PREFIX = "formatter-rejected:" as const;
export type FormatterRejected = `formatter-rejected:${string}`;
export type ResolvedFormatterCommand =
	| string[]
	| null
	| typeof SKIP_FORMATTING
	| typeof FORMATTER_UNAVAILABLE
	| typeof FORMATTER_AGREEMENT_UNAVAILABLE
	| FormatterRejected;

/**
 * #1940: what formatter selection actually did to answer one file.
 *
 * `formatter_selected` fired only on a detection-cache miss, so cache hit rate
 * was invisible and a cache-churning regression had no baseline. Emitting on
 * both hit and miss with an explicit `outcome` discriminator gives hit rate
 * from one record family with one denominator (`hit / (hit + miss)`).
 */
export type FormatterSelectionOutcome = "hit" | "miss";

/** How a formatter's {@link FormatterInfo.detect} is asked. */
export interface FormatterDetectOptions {
	/** The operator named this formatter: skip the project-config check. */
	readonly named?: boolean;
}

export interface FormatterInfo {
	name: string;
	command: string[]; // Command with $FILE placeholder — used as fallback
	extensions: string[];
	/** Basenames (lowercase) this formatter applies to regardless of extension. */
	filenames?: readonly string[];
	/**
	 * Detect if this formatter should be used for a project. With `named`, the
	 * operator named this formatter (`languages.<id>.format`), so a check for
	 * the project's own config file is skipped and only whether it can run is
	 * asked (#5838 r4 F8).
	 */
	detect(cwd: string, options?: FormatterDetectOptions): Promise<boolean>;
	/**
	 * Set on the copy `getFormattersForFile` returns when the file's
	 * `languages.<id>.format` chose this formatter, so `formatFile` asks tool
	 * agreement for a named tool, which needs no project config (#5838 r5 N1).
	 */
	readonly named?: true;
	/**
	 * Optionally resolve the full command at runtime (venv, vendor/bin, bundle exec).
	 * Return null to fall back to the static `command` field.
	 * filePath is already resolved to an absolute path.
	 */
	resolveCommand?(
		filePath: string,
		cwd: string,
	): Promise<ResolvedFormatterCommand>;
	/**
	 * The argument of `command` that makes the tool honour the project's
	 * excludes. Some versions and configs refuse it, so a run with it that
	 * completes and fails is run once more without it, and that answer counts
	 * (#6741). An excluded file exits 0 with it and is never run again.
	 */
	excludeArg?: string;
	/**
	 * True when an exit-0 run's stderr says it read no file (#6558); `undefined`
	 * when it does not say, which asks the formatter once more (#6735).
	 */
	readNoFile?(stderr: string): boolean | undefined;
	/** Environment variables the command reads its inputs from. */
	spawnEnv?(filePath: string, cwd: string): NodeJS.ProcessEnv;
	/**
	 * Opt OUT of exit-code strictness, with the justification as the value.
	 *
	 * `formatFile` is strict BY DEFAULT (#1337): a nonzero exit is a formatting
	 * failure, because a formatter that never ran leaves the file byte-identical
	 * and that is indistinguishable from "already formatted". The old default was
	 * the reverse — opt-IN strictness — and it let `ruff format` reject invented
	 * flags with exit 2 and report a clean no-op for a full release cycle (#1336).
	 *
	 * Set this ONLY for lint-autofix formatters, which exit nonzero when offenses
	 * remain AFTER a successful rewrite (`rubocop -a`, `ktlint -F`,
	 * `standardrb --fix`, `sqlfluff fix`); failing those would surface an error on
	 * every file with an unfixable offense. The type is a string rather than a
	 * boolean so the evidence is structurally required at the opt-out site — an
	 * opt-out with no documented benign-nonzero mode cannot be written silently.
	 * `tests/clients/dispatch/formatter-exit-code-posture.test.ts` pins the set.
	 */
	lenientExitCode?: string;
	/**
	 * The EXACT nonzero statuses the documented benign mode covers (#1343
	 * review): lenient tools distinguish "offenses remain after a successful
	 * rewrite" (typically 1) from command/config/crash failure (typically 2+).
	 * Required whenever `lenientExitCode` is set -- a lenient formatter
	 * accepting ALL nonzero statuses would let a bad flag or crashed child
	 * read as success (the #1336 bug surviving behind the lenient label).
	 */
	lenientStatuses?: number[];
}

/**
 * Bounded outcome discriminator for one formatter run (#2413).
 *
 * `success`/`changed` alone cannot separate "the tool is not installed" from
 * "the tool ran and failed" — both used to arrive as `success: false`, so an
 * unavailable formatter was counted as a failed file, requeued on every
 * agent_end, and left a red `fmt-failed` footer marker. This field is the
 * single typed seam every downstream consumer (widget footer, deferred drain,
 * latency logs) reads to keep the two apart.
 *
 *   - `formatted`   — ran, rewrote the file.
 *   - `unchanged`   — ran, file already conformant.
 *   - `skipped`     — style-preserving refusal or trust-gated npx fallback.
 *   - `unavailable` — the executable is absent; NOT a code failure.
 *   - `failed`      — a real failure (timeout, bad config, parse error,
 *                     undocumented nonzero exit).
 */
export type FormatterOutcomeKind =
	| "formatted"
	| "unchanged"
	| "skipped"
	| "unavailable"
	| "failed";

export interface FormatterResult {
	success: boolean;
	changed: boolean;
	error?: string;
	/**
	 * Typed outcome kind (#2413). Required so every producer must declare which
	 * bucket a run fell into — an `unavailable` result can never silently
	 * masquerade as a `failed` one.
	 */
	outcome: FormatterOutcomeKind;
}

// --- Utility Functions ---

async function fileExists(filePath: string): Promise<boolean> {
	try {
		await fs.access(filePath);
		return true;
	} catch {
		return false;
	}
}

async function findUp(
	targets: string[],
	startDir: string,
	stopDir: string = path.parse(startDir).root,
): Promise<string[]> {
	const found: string[] = [];
	// #4689 item 6 (batch 7): the climb starts at the start directory's PATH
	// IDENTITY, through the one shared upward walk. A link spelling's own
	// parents are not the file's parents: the config that governs a file lives
	// on the tree the kernel opens, so `repo/src/linked -> repo/shared` must
	// read `repo/shared`'s configs and never `repo/src`'s. The `stopDir`
	// parameter keeps its exact meaning on that axis (the walk stops AT it,
	// excluding it and everything above), which is why it is a break here
	// rather than a `walkUpDirs` option; no production caller passes one.
	const stopIdentity = realpathOrResolve(stopDir);
	for (const currentDir of walkUpDirs(startDir)) {
		if (currentDir === stopIdentity) break;
		// One `readdir` per directory instead of one `access` per target: the
		// per-target probe made this loop's cost O(targets), so a long target
		// list (e.g. `FORMATTER_CONFIG_FILES`) paid for every entry at every
		// ancestor directory even when almost none of them exist (#1603).
		let entries: string[];
		try {
			entries = await fs.readdir(currentDir);
		} catch {
			entries = [];
		}
		if (entries.length > 0) {
			// On default-case-insensitive platforms the old `fs.access` probe
			// matched a config file regardless of on-disk casing; fold so the
			// readdir membership check keeps that behavior.
			const foldCase =
				process.platform === "win32" || process.platform === "darwin";
			const entrySet = new Set(
				foldCase ? entries.map((e) => e.toLowerCase()) : entries,
			);
			for (const target of targets) {
				// Nested candidates (for example node_modules/.bin/biome) do
				// not appear as direct readdir members. They retain the old
				// bounded candidate probe; direct names use the O(depth + matches)
				// directory-membership path above.
				if (target.includes("/") || target.includes("\\")) continue;
				if (entrySet.has(foldCase ? target.toLowerCase() : target)) {
					const candidate = path.join(currentDir, target);
					// Directory membership is only a cheap candidate filter. Keep the
					// old access check for matched entries so dangling links and entries
					// that cannot be read do not become config evidence (#1603 R2).
					if (await fileExists(candidate)) found.push(candidate);
				}
			}
		}
		for (const target of targets) {
			if (!target.includes("/") && !target.includes("\\")) continue;
			const candidate = path.join(currentDir, target);
			if (await fileExists(candidate)) found.push(candidate);
		}
	}

	return found;
}

/** Test-only access to the real filesystem walker and its candidate filter. */
export function _findUpForTests(
	targets: string[],
	startDir: string,
	stopDir?: string,
): Promise<string[]> {
	return findUp(targets, startDir, stopDir);
}

const WHICH_BUDGET_MS = 5000;

/**
 * PATH lookups, governed by the shared availability policy (#1495).
 *
 * `which()` is a spawn on a 5 s budget, not a filesystem check, and around a
 * dozen `detect*` implementations gate on it. A transient timeout used to drop
 * the formatter AND get written to `detectionCache` as an empty enabled-list —
 * a cache invalidated only by a config file's mtime or size, never by time. One
 * stalled `which rustfmt` therefore disabled Rust formatting for the session
 * unless the user happened to edit a config file.
 *
 * Now: only a genuine absence latches, a stall expires on a cooldown, and the
 * detection pass refuses to cache an empty result a stall caused.
 *
 * `which()` answers "is it on PATH", the `detect()` prefilter. It does not
 * choose the binary a formatter RUNS: that is `resolveFormatterToolCommand`,
 * the formatter ladder (#5410, project, PATH, managed). A tool with no other rung (zig, dart, nixfmt,
 * terraform, ...) has PATH as its whole ladder, so its `which` is the answer.
 */
const whichLatchByCommand = new Map<
	string,
	{ latch: AvailabilityLatch; resolved: string | null }
>();

/**
 * Commands whose CURRENT `which` verdict is transient — a probe that never got a
 * fair hearing, still inside its cooldown.
 *
 * Scoped per command on purpose (#1495 review). The first cut counted transient
 * verdicts process-wide and compared the count across a detection pass, which
 * over-suppressed: one stalled `which rustfmt` stopped an unrelated Python or
 * shell detection from caching, and stamped `reason: "probe-timeout"` on
 * selections where nothing had timed out. A command leaves the set as soon as
 * its verdict becomes trustworthy — a resolved path or a genuine absence.
 */
const whichTransientCommands = new Set<string>();

/**
 * The binaries `which()` was asked about inside the current `detect()` call
 * (#1539).
 *
 * This replaces the `command[0]` approximation the poison guard used to run on.
 * `command[0]` is the formatter's own binary, which is exact for most
 * `detect()`s and wrong for the ones that consult a second binary — and the
 * "extras are harmless" argument does not hold: `rustfmt` answering a GENUINE
 * absence while `which rustup` stalls skips the lazy install and leaves nothing
 * in the transient set for `command[0]` to match. Recording the actual probes
 * makes the guard exact in both directions: it also stops a leftover transient
 * verdict for some other pass's binary from being blamed on this decision.
 *
 * `AsyncLocalStorage` because `detect()` is async and two selection passes can
 * be in flight at once (`tests/clients/formatters-which-latch.test.ts` runs
 * exactly that); a module-level set would let one pass's probes leak into the
 * other's verdict. Built eagerly — unlike `extension-log.ts`'s lazy console
 * capture, this store is entered on every detection pass, so there is no window
 * where paying for it is avoidable.
 */
const probedCommandsStorage = new AsyncLocalStorage<Set<string>>();

/**
 * How a single candidate was eliminated — the per-candidate CAUSE the selection
 * pass needs and a boolean `detect()` cannot carry (#1539).
 *
 * `unreachable` is the one that matters: it means the candidate was never
 * actually asked, so neither "it won" nor "it lost" is a fact about this
 * project.
 */
type CandidateVerdict = "available" | "missing" | "unreachable";

interface CandidateOutcome {
	name: string;
	verdict: CandidateVerdict;
	/** Binaries this candidate probed whose verdict is currently transient. */
	stalledCommands: string[];
}

/**
 * Run one candidate's `detect()` and read the per-candidate verdict back out of
 * the PATH latch (#1539). `detected` is the plain boolean the caller still needs
 * for selection; `verdict` is why.
 */
async function detectCandidate(
	formatter: FormatterInfo,
	cwd: string,
	options?: FormatterDetectOptions,
): Promise<{ detected: boolean; error?: unknown; outcome: CandidateOutcome }> {
	const probed = new Set<string>();
	let detected = false;
	let error: unknown;
	try {
		detected = await probedCommandsStorage.run(probed, () =>
			formatter.detect(cwd, options),
		);
	} catch (err) {
		// A `detect()` that threw still probed whatever it probed first, and those
		// probes are the fact the guard needs. Swallowing them here would let a
		// stall inside a throwing detection cache as a clean "not this project".
		error = err;
	}
	const stalledCommands = [...probed].filter((command) =>
		whichTransientCommands.has(command),
	);
	return {
		detected,
		...(error !== undefined && { error }),
		outcome: {
			name: formatter.name,
			verdict: detected
				? "available"
				: stalledCommands.length > 0
					? "unreachable"
					: "missing",
			stalledCommands,
		},
	};
}

/**
 * Drop the PATH verdicts, so a newly installed binary is visible at once.
 *
 * Module-private on purpose. Clearing the latches alone does NOT re-arm
 * formatter availability: `getFormattersForFile` answers from `detectionCache`
 * before it ever probes PATH, so a caller that wants a genuine re-probe must
 * drop both. `clearFormatterCache` is that pair, and it is the only reset a
 * session boundary should call (#1895 review round).
 */
function resetWhichLatches(): void {
	whichLatchByCommand.clear();
	whichTransientCommands.clear();
	cooldownRecordedForRetryAtMs.clear();
}

/**
 * Last `retryAtMs` a cooldown-served record was emitted for, per command.
 *
 * The bound (#1539): the memo branch used to return before
 * `logAvailabilityDecision`, so a formatter held off by a transient cooldown
 * produced ONE record for arbitrarily many decisions — a reader counting
 * `availability_decision` rows undercounted how long it had been off. Logging
 * every cache hit is not an option either: this seam is consulted per save.
 * One extra row per cooldown WINDOW is the compromise, and `retryAtMs` is the
 * window's identity, so the ladder itself does the rate limiting.
 */
const cooldownRecordedForRetryAtMs = new Map<string, number>();

/**
 * Record that a still-cooling verdict was served from the latch, at most once
 * per cooldown window (#1539's second defect).
 */
function noteCooldownServedVerdict(
	command: string,
	latch: AvailabilityLatch,
): void {
	if (latch.getOutcome() !== "transient") return;
	const retryAtMs = latch.getRetryAtMs();
	if (retryAtMs <= 0) return;
	if (cooldownRecordedForRetryAtMs.get(command) === retryAtMs) return;
	cooldownRecordedForRetryAtMs.set(command, retryAtMs);
	const cause = latch.getCause();
	if (cause === null) {
		// `getOutcome() === "transient"` is only ever set by `noteUnavailable` in
		// the same call that sets `cause`, so this is unreachable today. It is
		// still not a throw (#1539 review F2): this runs inside `which()`, which
		// runs inside `detect()`, and the smart-default branch of the selection
		// pass rethrows a detection failure — so an invariant break in a LOGGING
		// helper could take down formatting for the file. Nothing is fabricated
		// either (#1535's rule: a made-up cause would mislabel WHY a formatter is
		// off, in the record this fix exists to make honest). The row is dropped
		// and the anomaly is reported, bounded by the same once-per-window gate
		// this function already passed.
		logExtension({
			subsystem: "format",
			message: `which latch: transient outcome with no cause for ${command}; cooldown-served record dropped`,
			metadata: { tool: command, retryAtMs },
		});
		return;
	}
	logAvailabilityDecision({
		tool: command,
		verdict: "unavailable",
		outcome: "transient",
		cause,
		elapsedMs: 0,
		latched: false,
		retryAfterMs: Math.max(1, retryAtMs - Date.now()),
		budgetMs: WHICH_BUDGET_MS,
		servedFromCooldown: true,
		// No probe ran here: the latch's own remembered cause is replayed
		// as-is, so the call site is the one asserting it (#2209).
		classifiedBy: "caller",
	});
}

async function which(command: string): Promise<string | null> {
	probedCommandsStorage.getStore()?.add(command);
	let entry = whichLatchByCommand.get(command);
	if (!entry) {
		entry = { latch: createAvailabilityLatch(), resolved: null };
		whichLatchByCommand.set(command, entry);
	}
	const memo = entry.latch.read();
	if (memo !== null) {
		if (!memo) noteCooldownServedVerdict(command, entry.latch);
		return memo ? entry.resolved : null;
	}

	const stallSampler = startHostStallSampler();
	const startedAt = Date.now();
	const result = await safeSpawnAsync(
		process.platform === "win32" ? "where" : "which",
		[command],
		{ timeout: WHICH_BUDGET_MS },
	);
	const hostStallMs = stallSampler.stop();
	const elapsedMs = Date.now() - startedAt;

	// #4530: the answer is started later by its path, past the spawn seam's
	// lookup judgment, so it is judged here: a global entry linking into the
	// project is no answer until pi trusts the project.
	const resolved =
		!result.error && result.status === 0
			? admittedLookupAnswer(result.stdout ?? "")
			: null;
	if (resolved) {
		entry.resolved = resolved;
		entry.latch.noteAvailable();
		whichTransientCommands.delete(command);
		cooldownRecordedForRetryAtMs.delete(command);
		logAvailabilityDecision({
			tool: command,
			verdict: "available",
			outcome: "success",
			cause: "ok",
			elapsedMs,
			latched: true,
			hostStallMs,
			budgetMs: WHICH_BUDGET_MS,
			classifiedBy: "probe",
		});
		return resolved;
	}

	entry.resolved = null;
	// A `which`/`where` that RAN and found nothing exits nonzero with NO spawn
	// error, and only that is a genuine absence an install would fix.
	//
	// An UNSPAWNABLE prober says nothing about the tool asked for, and
	// `classifyFinderFailure` owns that reading (#1495 review): a forced row is
	// a caller assertion over the classifier's answer, so it logs
	// `classifiedBy: "caller"` (#2226 review F1).
	const { outcome, cause, evidence, forced } = classifyFinderFailure(result, {
		hostStallMs,
	});
	const retryAfterMs = entry.latch.noteUnavailable(outcome, cause);
	if (outcome === "transient") whichTransientCommands.add(command);
	else whichTransientCommands.delete(command);
	// A fresh probe opens a new cooldown window (or ends the cooldown), so the
	// next cache hit is entitled to its own record.
	cooldownRecordedForRetryAtMs.delete(command);
	logAvailabilityDecision({
		tool: command,
		verdict: "unavailable",
		outcome,
		cause,
		elapsedMs,
		latched: retryAfterMs === 0,
		hostStallMs,
		...(retryAfterMs > 0 && { retryAfterMs }),
		budgetMs: WHICH_BUDGET_MS,
		classifiedBy: forced ? "caller" : "probe",
		evidence,
	});
	return null;
}

async function resolveGoFmtBinary(): Promise<string | null> {
	const inPath = await which("gofmt");
	if (inPath) return inPath;

	const goCheck = await probeToolAsync("go", ["env", "GOROOT"], {
		timeout: 5000,
	});
	if (goCheck.error || goCheck.status !== 0) return null;

	const goroot = (goCheck.stdout ?? "").trim();
	if (!goroot) return null;

	const binary = path.join(
		goroot,
		"bin",
		process.platform === "win32" ? "gofmt.exe" : "gofmt",
	);
	return (await fileExists(binary)) ? binary : null;
}

// --- Venv / Local Binary Helpers ---

/**
 * The binary a formatter runs for `toolId` (#5410, #5492 r2): the formatter
 * ladder (the project's own `.venv` or `node_modules/.bin` from the root the
 * formatter spawns in up to the trusted project root, then PATH with a version
 * check, then managed). A directory above the trusted root holds another
 * project's interpreter and is never walked to (#2544 r4 F2). PATH outranks
 * managed here, unlike the runners, because the formatter's version decides
 * the bytes it writes. No install: `shouldAutoInstallTool` decides that.
 */
function resolveFormatterToolCommand(
	toolId: string,
	filePath: string,
	formatterName: string = toolId,
): Promise<InstalledToolResolution> {
	return resolveInstalledToolCommand(
		resolveFormatterCwd(filePath, formatterName),
		toolId,
	);
}

function isFormatterRejected(cmd: unknown): cmd is FormatterRejected {
	return typeof cmd === "string" && cmd.startsWith(FORMATTER_REJECTED_PREFIX);
}

/**
 * What a formatter returns when the ladder (and any install) found no binary:
 * a present tool that failed its version check reports itself with the
 * probe's stderr tail, anything else is plainly unavailable.
 */
function ladderMiss(
	found: InstalledToolResolution,
	formatterName: string,
): typeof FORMATTER_UNAVAILABLE | FormatterRejected {
	if (found.rejected === undefined) return FORMATTER_UNAVAILABLE;
	const tail = diagnosticTail(found.rejected);
	return `${FORMATTER_REJECTED_PREFIX}${formatterName}: present but failed its version check${tail ? `:\n${tail}` : ""}`;
}

/**
 * Check vendor/bin for PHP Composer-managed tools.
 * Walks up from cwd to find vendor/bin/<binary>.
 *
 * Tool-resolution walker, not a config lookup (#2514/#2517 policy): escaping
 * the project upward past HOME means STOP, not keep reading — a `vendor/bin`
 * match found at or above HOME can never be THIS project's own Composer
 * install. Same single walker as `findInNodeModules` below; only `binDirs` and the
 * Windows extension differ.
 */
async function findInVendorBin(
	binary: string,
	cwd: string,
): Promise<string | null> {
	return (
		localBinPath(
			findLocalBinUpwards(binary, cwd, {
				windowsExt: ".bat",
				binDirs: VENDOR_BIN_DIRS,
			}),
		) ?? null
	);
}

/**
 * Check node_modules/.bin for locally installed Node tools.
 * Walks up from cwd to find node_modules/.bin/<binary>.
 *
 * #2514: this WAS a private, byte-for-byte duplicate of
 * `findLocalBinUpwards` (`package-manager.ts`) — the same walk `stylua`
 * below, `taplo.ts`, `knip-client.ts`, and (via `findNodeToolBinary`)
 * `dependency-checker.ts`/`jscpd-client.ts` already reuse. A stray
 * `~/node_modules/.bin/oxfmt.cmd` (the home-level pi-extensions manifest
 * installs its own bins) was picked up as the project's formatter because
 * this copy had no HOME ceiling; fixing only this copy would have left every
 * other caller of `findLocalBinUpwards` with the same defect. Delegating
 * here instead of hand-rolling a second ceiling keeps there being exactly one
 * `node_modules/.bin` walker — see that function for the tool-resolution
 * "escaping the project means STOP" policy (#2517).
 */
async function findInNodeModules(
	binary: string,
	cwd: string,
): Promise<string | null> {
	return localBinPath(findLocalBinUpwards(binary, cwd)) ?? null;
}

/**
 * Returns true if `bundle exec <gem>` should be used:
 * bundle binary is available AND Gemfile.lock exists in the tree.
 */
async function canUseBundleExec(cwd: string): Promise<boolean> {
	if ((await which("bundle")) === null) return false;
	const lockfiles = await findUp(["Gemfile.lock"], cwd);
	return lockfiles.length > 0;
}

async function resolveManagedSmartDefaultCommand(
	formatterName: string,
	filePath: string,
	args: string[],
): Promise<string[] | typeof FORMATTER_UNAVAILABLE | FormatterRejected> {
	if (!shouldAutoInstallTool(formatterName)) return FORMATTER_UNAVAILABLE;
	const toolId = formatterName;
	const found = await resolveFormatterToolCommand(
		toolId,
		filePath,
		formatterName,
	);
	if (found.command) return [found.command, ...args, filePath];
	const { ensureTool } = await import("./installer/index.js");
	const installed = await ensureTool(toolId);
	if (!installed) {
		recordDegradationOnce({
			kind: "formatter-unavailable",
			subject: formatterName,
			reason:
				"managed formatter lookup and installation returned no executable",
		});
		return ladderMiss(found, formatterName);
	}
	return [installed, ...args, filePath];
}

/** Resolve an explicitly selected formatter from the shared managed-tool seam. */
async function resolveManagedFormatterCommand(
	toolId: string,
	filePath: string,
	args: string[],
	findLocal?: (
		binary: string,
		cwd: string,
	) => string | null | undefined | Promise<string | null | undefined>,
	cwd?: string,
): Promise<string[] | typeof FORMATTER_UNAVAILABLE | FormatterRejected> {
	const local = findLocal && cwd ? await findLocal(toolId, cwd) : null;
	if (local) return [local, ...args, filePath];
	const found = await resolveFormatterToolCommand(toolId, filePath);
	// A tool with no `TOOL_COMMAND_SPECS` row has no ladder above, so PATH is
	// asked here: the formatter's version decides the bytes it writes, and a
	// missing row must not put the managed copy first (#6475).
	const installed =
		found.command ??
		(getToolCommandSpec(toolId) ? null : await which(toolId)) ??
		(await getToolPath(toolId));
	return installed ? [installed, ...args, filePath] : ladderMiss(found, toolId);
}

function managedFormatterResolver(
	toolId: string,
	args: string[],
	findLocal?: (
		binary: string,
		cwd: string,
	) => string | null | undefined | Promise<string | null | undefined>,
): NonNullable<FormatterInfo["resolveCommand"]> {
	return (filePath, cwd) =>
		resolveManagedFormatterCommand(toolId, filePath, args, findLocal, cwd);
}

function managedToolDetect(
	toolId: string,
	configDetect?: (cwd: string) => boolean | Promise<boolean>,
	nativeDetect?: (cwd: string) => boolean | Promise<boolean>,
): NonNullable<FormatterInfo["detect"]> {
	return async (cwd, options) => {
		const available =
			(nativeDetect && (await nativeDetect(cwd))) ||
			Boolean(await getToolPath(toolId));
		if (!available || options?.named || !configDetect) return available;
		return configDetect(cwd);
	};
}

/**
 * One entry per formatter that can be selected via explicit project config
 * (the `formatterPolicy` "explicit-config" branch of `getFormattersForFile`).
 * A formatter with NO entry here can never win that branch — the switch this
 * table replaced had exactly that failure mode for `psscriptanalyzer-format`
 * (#1572: `.ps1`'s policy sets `defaultWhenUnconfigured: false` AND the
 * formatter had no config check, so neither selection branch could ever pick
 * it).
 *
 * This table IS the source of truth for "which formatters have an explicit-
 * config check" — `FORMATTERS_WITH_EXPLICIT_CONFIG_CHECK` below derives its
 * membership from these keys rather than hand-listing them a second time, so
 * the coverage guard in formatter-policy-consistency.test.ts (#1572) can never
 * drift from what this function actually does.
 */
// A `Map`, not an object literal: an object literal's lookup inherits
// `Object.prototype`, so `checks["toString"]` or `checks["constructor"]`
// resolves to a real (non-formatter) function instead of `undefined` —
// a formatter genuinely NAMED one of those prototype properties would read
// as "has an explicit-config check" when it has none (review finding, #1572).
// `Map.prototype.get` has no such inherited-key hazard.
const EXPLICIT_FORMATTER_CONFIG_CHECKS = new Map<
	string,
	(cwd: string, ext: string) => boolean
>([
	["biome", (cwd) => hasToolConfig("biome", cwd)],
	["prettier", (cwd) => hasToolConfig("prettier", cwd)],
	// .svelte is conditional beyond "an oxfmt config exists": oxfmt requires the
	// `svelte` package installed AND the config's `svelte` flag enabled
	// (verified empirically — see hasOxfmtSvelteConfig). The generic checks
	// below are NOT sufficient for .svelte — an oxfmt.toml with no svelte flag,
	// or an oxfmt dependency alone, both fail at runtime for .svelte
	// specifically (other extensions are unaffected by this stricter gate).
	[
		"oxfmt",
		(cwd, ext) =>
			ext === ".svelte"
				? hasOxfmtSvelteConfig(cwd)
				: hasToolConfig("oxfmt", cwd),
	],
	["ruff", (cwd) => hasToolConfig("ruff", cwd)],
	["black", (cwd) => hasToolConfig("black", cwd)],
	["sqlfluff", (cwd) => hasToolConfig("sqlfluff", cwd)],
	["rubocop", (cwd) => hasToolConfig("rubocop", cwd)],
	["standardrb", (cwd) => hasToolConfig("standardrb", cwd)],
	["clang-format", (cwd) => hasToolConfig("clang-format", cwd)],
	["php-cs-fixer", (cwd) => hasToolConfig("php-cs-fixer", cwd)],
	["stylua", (cwd) => hasToolConfig("stylua", cwd)],
	["ocamlformat", (cwd) => hasToolConfig("ocamlformat", cwd)],
	["google-java-format", (cwd) => hasToolConfig("google-java-format", cwd)],
	["ktfmt", (cwd) => hasKtfmtConfig(cwd)],
	["ktlint", (cwd) => hasKtlintConfig(cwd)],
	["cljfmt", (cwd) => hasToolConfig("cljfmt", cwd)],
	["cmake-format", (cwd) => hasToolConfig("cmake-format", cwd)],
	["psscriptanalyzer-format", (cwd) => hasToolConfig("psscriptanalyzer", cwd)],
	// #1595 sweep — see the note above FORMATTER_POLICY_BY_EXTENSION in
	// tool-policy.ts for why nixfmt (the 8th formatter #1572 flagged) is NOT
	// wired here: it has no config-file convention and no manifest-marker
	// equivalent to `.terraform.lock.hcl`, so there is no honest opt-in signal.
	["csharpier", (cwd) => hasToolConfig("csharpier", cwd)],
	["ormolu", (cwd) => hasToolConfig("ormolu", cwd)],
	["taplo", (cwd) => hasToolConfig("taplo", cwd)],
	["terraform", (cwd) => hasToolConfig("terraform", cwd)],
	["swiftformat", (cwd) => hasToolConfig("swiftformat", cwd)],
	["fantomas", (cwd) => hasToolConfig("fantomas", cwd)],
	["mix", (cwd) => hasToolConfig("mixFormat", cwd)],
]);

function hasExplicitFormatterConfig(
	formatterName: string,
	cwd: string,
	ext: string,
): boolean {
	return (
		EXPLICIT_FORMATTER_CONFIG_CHECKS.get(formatterName)?.(cwd, ext) ?? false
	);
}

/**
 * The formatter a project configured for itself (#5840): the first of the
 * file's candidate formatters with explicit project config, the same check
 * default selection prefers. Undefined when the project configured none.
 */
export function projectFormatterChoice(
	filePath: string,
	cwd: string,
): ProjectChoice | undefined {
	const ext = extname(filePath).toLowerCase();
	const base = basename(filePath).toLowerCase();
	const formatterPolicy = getFormatterPolicyForFile(filePath);
	const chosen = ALL_FORMATTERS.find(
		(formatter) =>
			(formatter.extensions.includes(ext) ||
				formatter.filenames?.includes(base)) &&
			(!formatterPolicy?.formatterNames?.length ||
				formatterPolicy.formatterNames.includes(formatter.name)) &&
			hasExplicitFormatterConfig(formatter.name, cwd, ext),
	);
	return chosen ? { tool: chosen.name } : undefined;
}

// Exported for the "every registered formatter is selectable" coverage guard
// (formatter-policy-consistency.test.ts, #1572): derived from the table above,
// not hand-listed, so it cannot drift from what `hasExplicitFormatterConfig`
// actually checks.
export const FORMATTERS_WITH_EXPLICIT_CONFIG_CHECK = new Set<string>(
	EXPLICIT_FORMATTER_CONFIG_CHECKS.keys(),
);

// --- Formatter Definitions ---

async function hasEditorConfig(cwd: string): Promise<boolean> {
	return hasToolConfig("editorconfig", cwd);
}

async function indentationArgs(
	filePath: string,
	tool: "biome" | "prettier" | "ruff" | "shfmt",
	cwd: string,
): Promise<string[] | null> {
	if (
		(await hasEditorConfig(cwd)) ||
		hasExplicitFormatterConfig(tool, cwd, path.extname(filePath))
	) {
		return [];
	}
	let content: string;
	try {
		content = await fs.readFile(filePath, "utf8");
	} catch {
		// Resolution tests and callers may probe a path before it exists.
		return [];
	}
	if (!hasDetectableIndentation(content)) return null;
	const indentation = detectIndentation(content);
	if (!indentation) {
		// #3038: the file HAS indentation, but only nested runs, so no unit can be
		// proven. The caller turns this into SKIP_FORMATTING — a file the user
		// expected to be formatted silently is not — so the refusal gets one
		// bounded row. Subject is the tool (four possible values, recorded once
		// per session each) rather than the path: a session that edits many such
		// files must not write one ledger key per file.
		recordDegradationOnce({
			kind: "formatter-skip",
			subject: tool,
			reason: "indentation evidence is ambiguous; formatter style not pinned",
		});
		return null;
	}
	// A tab file pins the style and nothing else (#4321): the formatter's own
	// default (or the project's explicit config, handled above) owns the width.
	const tab = indentation.style === "tab";
	if (tool === "shfmt")
		return tab ? ["-i", "0"] : ["-i", String(indentation.width)];
	if (tool === "prettier") {
		return tab
			? ["--use-tabs"]
			: ["--no-use-tabs", "--tab-width", String(indentation.width)];
	}
	if (tool === "ruff") {
		// `ruff format` has NO --indent-style/--indent-width flags (it errors with
		// "unexpected argument" and exits 2, which formatFile reported as a silent
		// clean no-op back when exit-code strictness was opt-in). Style is pinned
		// through inline TOML overrides instead (#1144 follow-up).
		return tab
			? ["--config", "format.indent-style='tab'"]
			: [
					"--config",
					`indent-width=${indentation.width}`,
					"--config",
					"format.indent-style='space'",
				];
	}
	return tab
		? ["--indent-style", "tab"]
		: ["--indent-style", "space", "--indent-width", String(indentation.width)];
}

/**
 * Resolve the cwd for the formatter child, capped at the user's home
 * directory. Files outside a project retain the historical file-directory
 * cwd. The optional homeDir is only for the ceiling regression test.
 */
export function resolveFormatterCwd(
	absolutePath: string,
	formatterName?: string,
	homeDir: string = os.homedir(),
): string {
	return resolveToolCwd("formatter", formatterName ?? "unknown", absolutePath, {
		// Formatter discovery historically walks above the file directory. The
		// filesystem root is the neutral dispatch boundary; the seam's `$HOME`
		// ceiling prevents it from escaping the user's workspace.
		cwd: path.parse(path.resolve(absolutePath)).root,
		homeDir,
	}).cwd;
}

/**
 * Every biome invocation must carry this. Biome exits 1 with "No files were
 * processed in the specified paths" when the path is ignored by the repo's own
 * biome.json or carries an extension biome does not handle — a benign outcome
 * that, under #1337's strict default, would otherwise report a formatting
 * failure on every edit under an ignored directory. Verified against biome
 * 2.4.12: ignored path → exit 1, +flag → exit 0; unsupported extension → exit
 * 1, +flag → exit 0; and a real syntax error still exits 1 WITH the flag, so
 * strictness is preserved for actual failures.
 *
 * `clients/dispatch/runners/biome-check.ts:108` already passes this on the lint
 * path; the formatter path did not, which is what made biome the one
 * misclassified formatter in the #1337 audit.
 */
const BIOME_UNMATCHED_FLAG = "--no-errors-on-unmatched";

export const biomeFormatter: FormatterInfo = {
	name: "biome",
	command: [
		"npx",
		"@biomejs/biome",
		"format",
		"--write",
		BIOME_UNMATCHED_FLAG,
		"$FILE",
	],
	async resolveCommand(filePath, cwd) {
		const editorConfigFlag = (await hasEditorConfig(cwd))
			? ["--use-editorconfig=true"]
			: [];
		const styleArgs = await indentationArgs(filePath, "biome", cwd);
		if (styleArgs === null) return SKIP_FORMATTING;
		const args = [
			"format",
			"--write",
			BIOME_UNMATCHED_FLAG,
			...editorConfigFlag,
			...styleArgs,
		];
		const local = await findInNodeModules("biome", cwd);
		if (local) return [local, ...args, filePath];
		// Any package manager's global bin dir (npm/pnpm/yarn/bun) before we
		// auto-install — catches a `pnpm add -g @biomejs/biome` PATH misses (#375).
		const global = await findGlobalBinary("biome", ".cmd", cwd);
		if (global) return [global, ...args, filePath];
		if (!shouldAutoInstallTool("biome")) return null;
		const { ensureTool } = await import("./installer/index.js");
		const installed = await ensureTool("biome");
		if (installed) return [installed, ...args, filePath];
		return null;
	},
	extensions: [
		".js",
		".jsx",
		".mjs",
		".cjs",
		".ts",
		".tsx",
		".mts",
		".cts",
		".json",
		".jsonc",
		".css",
		".scss",
		".sass",
		".vue",
		".svelte",
		".html",
		".htm",
	],
	async detect(cwd: string) {
		return (
			hasToolConfig("biome", cwd) ||
			hasNearestPackageJsonDependency(cwd, "@biomejs/biome")
		);
	},
};

export const prettierFormatter: FormatterInfo = {
	name: "prettier",
	command: ["npx", "prettier", "--write", "$FILE"],
	async resolveCommand(filePath, cwd) {
		const styleArgs = await indentationArgs(filePath, "prettier", cwd);
		if (styleArgs === null) return SKIP_FORMATTING;
		const args = ["--write", ...styleArgs];
		const local = await findInNodeModules("prettier", cwd);
		if (local) return [local, ...args, filePath];
		// Global bin of any manager (npm/pnpm/yarn/bun) before auto-install (#375).
		const global = await findGlobalBinary("prettier", ".cmd", cwd);
		if (global) return [global, ...args, filePath];
		return getProjectTrustState() === "trusted"
			? resolveManagedSmartDefaultCommand("prettier", filePath, args)
			: withUnadmittedRootSpawns(cwd, () =>
					resolveManagedSmartDefaultCommand("prettier", filePath, args),
				);
	},
	extensions: [
		".js",
		".jsx",
		".mjs",
		".cjs",
		".ts",
		".tsx",
		".mts",
		".cts",
		".json",
		".jsonc",
		".css",
		".scss",
		".sass",
		".less",
		".vue",
		".svelte",
		".html",
		".htm",
		".md",
		".mdx",
		".yaml",
		".yml",
		".graphql",
		".gql",
	],
	async detect(cwd: string) {
		return (
			hasToolConfig("prettier", cwd) ||
			hasNearestPackageJsonDependency(cwd, "prettier")
		);
	},
};

/**
 * Turns "no target files left after ignore rules" into a clean exit 0.
 *
 * oxfmt is offered for every extension in `OXFMT_SUPPORTED_EXTENSIONS` as soon
 * as a config exists, but a config's `ignorePatterns` can exclude any of them.
 * Handed a path it has been told to ignore, oxfmt 0.64.0 exits 2 with
 * "Expected at least one target file. All matched files may have been excluded
 * by ignore rules." Under the #1337 strict default that reads as a formatting
 * failure, so a user whose oxfmt config ignores (say) Markdown sees an error on
 * every Markdown edit.
 *
 * Same class as biome's "No files were processed in the specified paths", and
 * the same fix: ask the tool not to treat an empty target set as an error,
 * rather than teaching `formatFile` to forgive an exit code. This is the
 * narrower repair — a flag cannot mask anything else, whereas status- or
 * message-keyed leniency would have to be trusted to stay tight across oxfmt
 * releases. Verified against oxfmt 0.64.0: with the flag, an ignored path exits
 * 0 untouched, a normal file is still rewritten, and an unparseable file still
 * exits 2. `tests/clients/dispatch/oxfmt-ignored-file-noop.test.ts` pins all
 * three against the real binary.
 *
 * The flag also silences a genuinely missing file, which `formatFile` never
 * reaches: it reads the file before it spawns anything, so a missing path
 * fails there.
 */
const OXFMT_NO_ERROR_ON_UNMATCHED = "--no-error-on-unmatched-pattern";

export const oxfmtFormatter: FormatterInfo = {
	name: "oxfmt",
	command: ["oxfmt", OXFMT_NO_ERROR_ON_UNMATCHED, "$FILE"],
	// #1337 audit: oxfmt (and the `vp fmt --write` path) publish no exit-code
	// table. `--write` is the default and `--check` is the separate verification
	// mode, so there is no documented nonzero-on-reformat. Absent a documented
	// benign-nonzero mode, it stays strict — the safe direction, since the failure
	// mode of guessing wrong the other way is a silent no-op (#1336).
	async resolveCommand(filePath, cwd) {
		if (hasToolConfig("vitePlus", cwd)) {
			// No unmatched-pattern flag here: this is `vp`, a different CLI with
			// its own arguments. Whether `vp fmt` has the same empty-target
			// behavior is unverified, so nothing is claimed about it.
			const localVp = await findInNodeModules("vp", cwd);
			if (localVp) return [localVp, "fmt", filePath, "--write"];
			const globalVp = await which("vp");
			if (globalVp) return [globalVp, "fmt", filePath, "--write"];
		}
		const local = await findInNodeModules("oxfmt", cwd);
		if (local) return [local, OXFMT_NO_ERROR_ON_UNMATCHED, filePath];
		return (
			(await resolveManagedFormatterCommand(
				"oxfmt",
				filePath,
				[OXFMT_NO_ERROR_ON_UNMATCHED],
				findInNodeModules,
				cwd,
			)) ?? FORMATTER_UNAVAILABLE
		);
	},
	// Single source of truth: OXFMT_SUPPORTED_EXTENSIONS in tool-policy.ts.
	// Do not hand-maintain a second copy of this list (#1134 — previously two
	// parallel hand-maintained lists, the #883 single-source-of-truth class).
	extensions: [...OXFMT_SUPPORTED_EXTENSIONS],
	async detect(cwd: string) {
		return hasToolConfig("oxfmt", cwd);
	},
};

export const ruffFormatter: FormatterInfo = {
	name: "ruff",
	// --force-exclude: a file named here is rewritten past ruff's `exclude`
	// without it (#6741). The other flags below of the same kind say the same.
	command: ["ruff", "format", "--force-exclude", "$FILE"],
	excludeArg: "--force-exclude",
	extensions: [".py", ".pyi"],
	// Strict (the #1337 default): `ruff format` exits 0 on a successful in-place
	// rewrite and 2 on argument rejection / syntax error (verified, ruff 0.x:
	// well-formed → 0, reformatted → 0, unparseable → 2). The exit-2 no-op is
	// exactly what hid the bad --indent-style flags for a full release cycle.
	async resolveCommand(filePath, cwd) {
		const styleArgs = await indentationArgs(filePath, "ruff", cwd);
		if (styleArgs === null) return SKIP_FORMATTING;
		const args = ["format", "--force-exclude", ...styleArgs];
		const found = await resolveFormatterToolCommand("ruff", filePath);
		if (found.command) return [found.command, ...args, filePath];
		if (!shouldAutoInstallTool("ruff")) return null;
		const { ensureTool } = await import("./installer/index.js");
		const installed = await ensureTool("ruff");
		if (installed) return [installed, ...args, filePath];
		// #2413: `ensureTool` already resolves PATH, global bins and the managed
		// dir (and attempts an install) before returning falsy, so reaching here
		// means ruff is genuinely nowhere. the config branch of ruff's `detect()` has
		// no binary check, so a config-only project selects ruff with nothing
		// installed; the static bare `ruff` would then ENOENT. Prove it unavailable.
		return ladderMiss(found, "ruff");
	},
	async detect(cwd: string) {
		if (hasToolConfig("ruff", cwd)) return true;
		// No-config fallback: if Ruff is already available, allow formatter usage.
		// This keeps Python default behavior consistent with startup defaults.
		return Boolean(await getToolPath("ruff"));
	},
};

export const blackFormatter: FormatterInfo = {
	name: "black",
	command: ["black", "$FILE"],
	extensions: [".py", ".pyi"],
	resolveCommand: managedFormatterResolver("black", []),
	async detect(cwd: string) {
		return hasToolConfig("black", cwd);
	},
};

export const sqlfluffFormatter: FormatterInfo = {
	name: "sqlfluff",
	command: ["sqlfluff", "fix", "--force", "$FILE"],
	extensions: [".sql"],
	lenientExitCode:
		"lint-autofix: `sqlfluff fix` writes the corrected file and then exits 1 " +
		"when unfixable violations remain (its documented exit codes are 0 = all " +
		"clean, 1 = violations remain, 2 = command/config failure), so a nonzero " +
		"exit routinely accompanies a successful rewrite.",
	lenientStatuses: [1],
	async resolveCommand(filePath, _cwd) {
		const found = await resolveFormatterToolCommand("sqlfluff", filePath);
		if (found.command) return [found.command, "fix", "--force", filePath];
		// Never the static bare `sqlfluff`: it is the binary the ladder just
		// proved absent or rejected, and a rejected run exits 1, which is lenient
		// for sqlfluff and would read as an unchanged file (#5492 r2 F6).
		return ladderMiss(found, "sqlfluff");
	},
	async detect(cwd: string) {
		return hasToolConfig("sqlfluff", cwd);
	},
};

export const gofmtFormatter: FormatterInfo = {
	name: "gofmt",
	command: ["gofmt", "-w", "$FILE"],
	extensions: [".go"],
	async resolveCommand(filePath, _cwd) {
		const gofmtBinary = await resolveGoFmtBinary();
		if (!gofmtBinary) return null;
		return [gofmtBinary, "-w", filePath];
	},
	async detect(_cwd: string) {
		return (await resolveGoFmtBinary()) !== null;
	},
};

export const rustfmtFormatter: FormatterInfo = {
	name: "rustfmt",
	command: ["rustfmt", "$FILE"],
	extensions: [".rs"],
	// #2466: rustfmt defaults to an OLDER edition than the file's actual Cargo
	// package when invoked bare, so it can reject valid newer-edition syntax
	// (e.g. Rust 2024). Carry the nearest package's `edition` (honoring
	// `edition.workspace = true` inheritance) through `--edition`; `undefined`
	// (unreadable/unparseable manifest) falls back to the static command
	// above, unchanged from pre-#2466 behavior.
	async resolveCommand(filePath, _cwd) {
		const edition = await resolveCargoPackageEdition(filePath);
		if (edition === undefined) return null;
		return ["rustfmt", "--edition", edition, filePath];
	},
	async detect(_cwd: string) {
		// Never installed unasked: `rustup component add` rewrites the user's
		// whole toolchain (#5410 D9). An absent rustfmt is "not installed".
		return (await which("rustfmt")) !== null;
	},
};

export const zigFormatter: FormatterInfo = {
	name: "zig",
	command: ["zig", "fmt", "$FILE"],
	extensions: [".zig", ".zon"],
	async detect(_cwd: string) {
		return (await which("zig")) !== null;
	},
};

export const dartFormatter: FormatterInfo = {
	name: "dart",
	command: ["dart", "format", "$FILE"],
	extensions: [".dart"],
	async detect(_cwd: string) {
		return (await which("dart")) !== null;
	},
};

export const shfmtFormatter: FormatterInfo = {
	name: "shfmt",
	command: ["shfmt", "-w", "$FILE"],
	extensions: [".sh", ".bash"],
	async resolveCommand(filePath, cwd) {
		const styleArgs = await indentationArgs(filePath, "shfmt", cwd);
		if (styleArgs === null) return SKIP_FORMATTING;
		return resolveManagedSmartDefaultCommand("shfmt", filePath, [
			"-w",
			...styleArgs,
		]);
	},
	detect: managedToolDetect(
		"shfmt",
		undefined,
		async (cwd) =>
			(await resolveInstalledToolCommand(cwd, "shfmt")).command !== null,
	),
};

export const nixfmtFormatter: FormatterInfo = {
	name: "nixfmt",
	command: ["nixfmt", "$FILE"],
	// #1337 audit: nixfmt's README documents in-place formatting but has no
	// exit-code section and no change-detection mode, so nothing documents a
	// benign nonzero. Strict by default (see oxfmt above for the rationale).
	extensions: [".nix"],
	async detect(_cwd: string) {
		return (await which("nixfmt")) !== null;
	},
};

export const mixFormatter: FormatterInfo = {
	name: "mix",
	command: ["mix", "format", "$FILE"],
	extensions: [".ex", ".exs", ".eex", ".heex", ".leex"],
	async detect(_cwd: string) {
		return (await which("mix")) !== null;
	},
};

export const ocamlformatFormatter: FormatterInfo = {
	name: "ocamlformat",
	command: ["ocamlformat", "-i", "$FILE"],
	extensions: [".ml", ".mli"],
	async detect(cwd: string, options?: FormatterDetectOptions) {
		const hasBinary = (await which("ocamlformat")) !== null;
		if (!hasBinary || options?.named) return hasBinary;
		const configs = [".ocamlformat"];
		const found = await findUp(configs, cwd);
		return found.length > 0;
	},
};

export const clangFormatFormatter: FormatterInfo = {
	name: "clang-format",
	command: ["clang-format", "-i", "$FILE"],
	extensions: [".c", ".cc", ".cpp", ".cxx", ".h", ".hpp", ".ino"],
	async detect(cwd: string, options?: FormatterDetectOptions) {
		const hasBinary = (await which("clang-format")) !== null;
		if (!hasBinary || options?.named) return hasBinary;
		const configs = [".clang-format", "_clang-format"];
		const found = await findUp(configs, cwd);
		return found.length > 0;
	},
};

export const ktlintFormatter: FormatterInfo = {
	name: "ktlint",
	command: ["ktlint", "-F", "$FILE"],
	extensions: [".kt", ".kts"],
	lenientExitCode:
		"lint-autofix: `ktlint -F` autocorrects what it can and then exits 1 if " +
		"any lint error remains unfixed — the documented CLI contract (ktlint " +
		"exits nonzero whenever violations are reported, and -F does not suppress " +
		"the ones it cannot correct).",
	lenientStatuses: [1],
	async resolveCommand(filePath, _cwd) {
		return resolveManagedSmartDefaultCommand("ktlint", filePath, ["-F"]);
	},
	detect: managedToolDetect(
		"ktlint",
		undefined,
		async () => (await which("ktlint")) !== null,
	),
};

export const ktfmtFormatter: FormatterInfo = {
	name: "ktfmt",
	// ktfmt formats in place when given a file path (no flag needed).
	command: ["ktfmt", "$FILE"],
	extensions: [".kt", ".kts"],
	// #2468: ktfmt's CLI never reads a project's Gradle `ktfmt { googleStyle()
	// | kotlinLangStyle() }` selection — style is CLI-flag-only
	// (`--google-style`/`--kotlinlang-style`, verified against ktfmt v0.63's
	// own arg parser). Carry the nearest module's declared style through;
	// `undefined` (no declaration, unreadable/unparseable manifest, or an
	// unsupported style like the removed `dropboxStyle()`) falls back to the
	// bare invocation, unchanged from pre-#2468 behavior.
	async resolveCommand(filePath, _cwd) {
		const styleFlag = await resolveKtfmtGradleStyle(filePath);
		const found = await resolveFormatterToolCommand("ktfmt", filePath);
		if (found.command)
			return styleFlag
				? [found.command, styleFlag, filePath]
				: [found.command, filePath];
		// Installed only when its installer entry opts in (#5410 D9).
		const installed = shouldAutoInstallTool("ktfmt")
			? await (await import("./installer/index.js")).ensureTool("ktfmt")
			: undefined;
		// #2413: the ladder and ensureTool (PATH/global/managed + install) both
		// failed, and `detect()` gates only on hasKtfmtConfig — no binary probe —
		// so a config-only project reaches here with ktfmt absent. The static
		// command is bare `ktfmt`; spawning it reproduces the ENOENT class.
		if (!installed) return ladderMiss(found, "ktfmt");
		return styleFlag ? [installed, styleFlag, filePath] : [installed, filePath];
	},
	async detect(cwd: string) {
		// Opt-in only: ktfmt becomes the formatter when the project elects it.
		// Otherwise ktlint is the default formatter name, but it too runs only
		// with a ktlint config (its lint policy is the smart default, #129).
		return hasKtfmtConfig(cwd);
	},
};

export const rubocopFormatter: FormatterInfo = {
	name: "rubocop",
	command: ["rubocop", "-a", "--no-color", "--force-exclusion", "$FILE"],
	extensions: [".rb", ".rake", ".gemspec", ".ru"],
	lenientExitCode:
		"lint-autofix: `rubocop -a` exits 1 whenever ANY offense remains after it " +
		"has already rewritten the file. Verified locally (rubocop on Ruby 3.4): a " +
		"file with an unfixable Lint/UselessAssignment exits 1, and even a " +
		"tidy file exits 1 on an unfixable Style/Documentation offense — nonzero " +
		"is the normal outcome, not a failure.",
	lenientStatuses: [1],
	async resolveCommand(filePath, cwd) {
		if (await canUseBundleExec(cwd))
			return [
				"bundle",
				"exec",
				"rubocop",
				"-a",
				"--no-color",
				"--force-exclusion",
				filePath,
			];
		return null;
	},
	async detect(cwd: string, options?: FormatterDetectOptions) {
		if (!options?.named && !hasToolConfig("rubocop", cwd)) return false;
		// Never installed unasked: `gem install` writes the user's gem root
		// (#5410 D9). An absent rubocop is "not installed".
		return (await which("rubocop")) !== null;
	},
};

export const standardrbFormatter: FormatterInfo = {
	name: "standardrb",
	command: ["standardrb", "--fix", "--force-exclusion", "$FILE"],
	extensions: [".rb", ".rake"],
	lenientExitCode:
		"lint-autofix: standardrb is a RuboCop wrapper and inherits its exit " +
		"contract — `--fix` exits 1 when offenses remain after the rewrite.",
	lenientStatuses: [1],
	async resolveCommand(filePath, cwd) {
		if (await canUseBundleExec(cwd))
			return [
				"bundle",
				"exec",
				"standardrb",
				"--fix",
				"--force-exclusion",
				filePath,
			];
		return null;
	},
	async detect(cwd: string, options?: FormatterDetectOptions) {
		if (!options?.named && !hasToolConfig("standardrb", cwd)) return false;
		return (await which("standardrb")) !== null;
	},
};

export const gleamFormatter: FormatterInfo = {
	name: "gleam",
	command: ["gleam", "format", "$FILE"],
	extensions: [".gleam"],
	resolveCommand: managedFormatterResolver("gleam", ["format"]),
	async detect(cwd: string, options?: FormatterDetectOptions) {
		// Present if gleam.toml exists (any Gleam project)
		if (!options?.named && (await findUp(["gleam.toml"], cwd)).length === 0)
			return false;
		return managedToolDetect("gleam", undefined, async () =>
			Boolean(await which("gleam")),
		)(cwd);
	},
};

export const typstyleFormatter: FormatterInfo = {
	name: "typstyle",
	command: ["typstyle", "-i", "$FILE"],
	extensions: [".typ", ".typc"],
	async resolveCommand(filePath) {
		return resolveManagedSmartDefaultCommand("typstyle", filePath, ["-i"]);
	},
	detect: managedToolDetect(
		"typstyle",
		undefined,
		async () => (await which("typstyle")) !== null,
	),
};

export const terraformFormatter: FormatterInfo = {
	name: "terraform",
	command: ["terraform", "fmt", "$FILE"],
	extensions: [".tf", ".tfvars"],
	async detect(_cwd: string) {
		return (await which("terraform")) !== null;
	},
};

export const terragruntHclFormatter: FormatterInfo = {
	name: "terragrunt-hcl",
	command: ["terragrunt", "hcl", "fmt", "--file", "$FILE"],
	extensions: [],
	filenames: TERRAGRUNT_FILENAMES,
	// Strict (the #1337 default): verified exit 0 on a successful in-place format
	// against terragrunt v1.1.2. A binary predating the `hcl` command group exits
	// nonzero and touches nothing, which unguarded reads as "already formatted".
	resolveCommand: managedFormatterResolver("terragrunt", [
		"hcl",
		"fmt",
		"--file",
	]),
	detect: managedToolDetect(
		"terragrunt",
		undefined,
		async () => (await which("terragrunt")) !== null,
	),
};

export const phpCsFixerFormatter: FormatterInfo = {
	name: "php-cs-fixer",
	command: ["php-cs-fixer", "fix", "--path-mode=intersection", "$FILE"],
	excludeArg: "--path-mode=intersection",
	extensions: [".php"],
	// #2472: php-cs-fixer does NOT walk up parent directories looking for its
	// own config the way prettier/biome/eslint do (verified against upstream
	// `computeConfigFiles()` — see `resolvePhpCsFixerConfig`'s doc comment),
	// and `formatFile` spawns with cwd = the FILE's own directory, which is
	// not necessarily where the ancestor config `detect()` found actually
	// lives. Always resolve the binary explicitly here (vendor/bin first,
	// then global) rather than falling through to the static `command` above
	// — that static command can never carry `--config`, so a config found at
	// an ancestor would silently be dropped whenever the vendor lookup here
	// missed but a global binary still resolved. `--config` is attached
	// whenever a config resolves, even when it sits in the file's own
	// directory (AC3): unlike the pre-#2472 code, correctness no longer
	// depends on php-cs-fixer's own (nonexistent) upward search.
	async resolveCommand(filePath, cwd) {
		const configPath = resolvePhpCsFixerConfig(filePath);
		const managed = await resolveManagedFormatterCommand(
			"php-cs-fixer",
			filePath,
			[],
			findInVendorBin,
			cwd,
		);
		if (!Array.isArray(managed)) return managed;
		// #2413/#2472 review F4: vendor/bin, the ladder and the managed lookup
		// have PROVEN the binary is absent — returning `null` here would fall
		// back to the static `command` above, which is the SAME bare
		// `php-cs-fixer` this just failed to find, spawning it only to
		// re-observe the ENOENT already known. Report the proven-missing
		// state instead so `formatFile` skips the wasted spawn.
		const resolved = managed[0];
		if (!resolved) return FORMATTER_UNAVAILABLE;
		const fix = [resolved, "fix", "--path-mode=intersection"];
		return configPath
			? [...fix, "--config", configPath, filePath]
			: [...fix, filePath];
	},
	detect: managedToolDetect(
		"php-cs-fixer",
		async (cwd) =>
			(await findUp([".php-cs-fixer.php", ".php-cs-fixer.dist.php"], cwd))
				.length > 0,
		async (cwd) =>
			Boolean(
				(await findInVendorBin("php-cs-fixer", cwd)) ||
				(await which("php-cs-fixer")),
			),
	),
};

export const csharpierFormatter: FormatterInfo = {
	name: "csharpier",
	// CSharpier ≥1.0 is a standalone `csharpier format <file>`; the `dotnet
	// csharpier <file>` form was removed (a bare `dotnet csharpier` now errors
	// "a dotnet-prefixed executable with this name could not be found"). Keep the
	// legacy form as a fallback for CSharpier 0.x via resolveCommand.
	command: ["csharpier", "format", "$FILE"],
	extensions: [".cs"],
	async resolveCommand(filePath, _cwd) {
		if ((await which("csharpier")) !== null) {
			return ["csharpier", "format", filePath];
		}
		// CSharpier 0.x: invoked through the dotnet driver.
		if ((await which("dotnet")) !== null) {
			const legacy = await probeToolAsync(
				"dotnet",
				["csharpier", "--version"],
				{ timeout: 5000 },
			);
			if (!legacy.error && legacy.status === 0) {
				return ["dotnet", "csharpier", filePath];
			}
		}
		return null;
	},
	async detect(_cwd: string) {
		// CSharpier ≥1.0 standalone binary …
		if ((await which("csharpier")) !== null) return true;
		// … or the legacy dotnet-driver form (CSharpier 0.x).
		if ((await which("dotnet")) === null) return false;
		const result = await probeToolAsync("dotnet", ["csharpier", "--version"], {
			timeout: 5000,
		});
		return !result.error && result.status === 0;
	},
};

export const fantomasFormatter: FormatterInfo = {
	name: "fantomas",
	command: ["fantomas", "$FILE"],
	extensions: [".fs", ".fsi", ".fsx"],
	async detect(_cwd: string) {
		return (await which("fantomas")) !== null;
	},
};

export const swiftformatFormatter: FormatterInfo = {
	name: "swiftformat",
	command: ["swiftformat", "$FILE"],
	extensions: [".swift"],
	async detect(_cwd: string) {
		return (await which("swiftformat")) !== null;
	},
};

export const styluaFormatter: FormatterInfo = {
	name: "stylua",
	command: ["stylua", "--respect-ignores", "$FILE"],
	excludeArg: "--respect-ignores",
	extensions: [".lua"],
	resolveCommand: managedFormatterResolver(
		"stylua",
		["--respect-ignores"],
		(binary, cwd) => localBinPath(findLocalBinUpwards(binary, cwd)),
	),
	detect: managedToolDetect(
		"stylua",
		async (cwd) =>
			(await findUp(["stylua.toml", ".stylua.toml"], cwd)).length > 0,
		async (cwd) =>
			Boolean(
				localBinPath(findLocalBinUpwards("stylua", cwd)) ||
				(await which("stylua")),
			),
	),
};

export const ormoluFormatter: FormatterInfo = {
	name: "ormolu",
	command: ["ormolu", "--mode", "inplace", "$FILE"],
	extensions: [".hs", ".lhs"],
	async detect(_cwd: string) {
		return (await which("ormolu")) !== null;
	},
};

export const taploFormatter: FormatterInfo = {
	name: "taplo",
	command: ["taplo", "fmt", "$FILE"],
	extensions: [".toml"],
	async resolveCommand(filePath, _cwd) {
		const cmd = await resolveManagedSmartDefaultCommand("taplo", filePath, [
			"fmt",
		]);
		return Array.isArray(cmd)
			? [...cmd.slice(0, -1), taploFileArg(filePath)]
			: cmd;
	},
	readNoFile: taploReadNoFile,
	spawnEnv: () => TAPLO_ENV,
	detect: managedToolDetect(
		"taplo",
		undefined,
		async () => (await which("taplo")) !== null,
	),
};

export const googleJavaFormatFormatter: FormatterInfo = {
	name: "google-java-format",
	command: ["google-java-format", "--replace", "$FILE"],
	extensions: [".java"],
	resolveCommand: managedFormatterResolver("google-java-format", ["--replace"]),
	detect: managedToolDetect(
		"google-java-format",
		(cwd) => hasToolConfig("google-java-format", cwd),
		async () => (await which("google-java-format")) !== null,
	),
};

export const cljfmtFormatter: FormatterInfo = {
	name: "cljfmt",
	command: ["cljfmt", "fix", "$FILE"],
	extensions: [".clj", ".cljc", ".cljs"],
	resolveCommand: managedFormatterResolver("cljfmt", ["fix"]),
	detect: managedToolDetect(
		"cljfmt",
		(cwd) => hasToolConfig("cljfmt", cwd),
		async () => (await which("cljfmt")) !== null,
	),
};

export const cmakeFormatFormatter: FormatterInfo = {
	name: "cmake-format",
	command: ["cmake-format", "-i", "$FILE"],
	extensions: [".cmake"],
	resolveCommand: managedFormatterResolver("cmake-format", ["-i"]),
	detect: managedToolDetect(
		"cmake-format",
		(cwd) => hasToolConfig("cmake-format", cwd),
		async () => (await which("cmake-format")) !== null,
	),
};

export const cueFormatter: FormatterInfo = {
	name: "cue",
	// `cue fmt <file>` rewrites in place already. There is no `-w`: the only
	// flags are --check, -d/--diff and --files, so `cue fmt -w` aborts with
	// "unknown shorthand flag: 'w'" on every .cue write (verified on cue
	// v0.17.1).
	command: ["cue", "fmt", "$FILE"],
	extensions: [".cue"],
	resolveCommand: managedFormatterResolver("cue", ["fmt"]),
	detect: managedToolDetect(
		"cue",
		undefined,
		async () => (await which("cue")) !== null,
	),
};

/**
 * The PowerShell one-liner behind `psscriptanalyzer-format`.
 *
 * #1337 audit finding: without `$ErrorActionPreference = 'Stop'`, a failing
 * `Invoke-Formatter` is a NON-TERMINATING error — pwsh still exits 0, so this
 * formatter could never report a failure through the strict seam and the #1336
 * silent-no-op class survived intact for `.ps1/.psm1/.psd1`. Verified: an
 * `Invoke-Formatter` argument-validation failure exits 0 under the old script.
 *
 * Two more defects fixed here rather than left as landmines:
 *  - the old script ran `Set-Content -Value $formatted` even when `$formatted`
 *    was `$null`, which TRUNCATES the file it was asked to format;
 *  - single-quoted interpolation broke on any path containing an apostrophe.
 * An empty/whitespace-only file exits 0 without touching anything, so "nothing
 * to format" stays a clean no-op rather than a reported failure.
 *
 * The program is one constant: the target and settings paths reach it as
 * environment variables ({@link psScriptAnalyzerEnv}), never as program text.
 *
 * The settings file, when the project has one (#1572 review F2), is passed to
 * `Invoke-Formatter -Settings`. Gating selection on the file's presence without
 * ever reading its rules would run the project through the stock
 * `CodeFormatting` ruleset regardless of what it declared — the same
 * stock-style imposition #1144 banned for the other config-first formatters.
 */
const PS_FORMAT_PROGRAM = [
	"$ErrorActionPreference = 'Stop'",
	"$p = $env:PI_LENS_FORMAT_PATH",
	"$content = Get-Content -Raw -LiteralPath $p",
	"if ([string]::IsNullOrWhiteSpace($content)) { exit 0 }",
	"$options = @{ ScriptDefinition = $content }",
	"if ($env:PI_LENS_FORMAT_SETTINGS) { $options.Settings = $env:PI_LENS_FORMAT_SETTINGS }",
	"$formatted = Invoke-Formatter @options",
	"if ($null -eq $formatted) { throw 'Invoke-Formatter returned no output' }",
	"Set-Content -LiteralPath $p -Value $formatted",
].join("; ");

/** Both variables are always set, so an ambient value never reaches the run. */
function psScriptAnalyzerEnv(filePath: string, cwd: string): NodeJS.ProcessEnv {
	return {
		PI_LENS_FORMAT_PATH: filePath,
		PI_LENS_FORMAT_SETTINGS:
			findToolConfig("psscriptanalyzer", cwd)?.file ?? "",
	};
}

export const psscriptanalyzerFormatFormatter: FormatterInfo = {
	name: "psscriptanalyzer-format",
	command: ["pwsh", "-NoProfile", "-Command", PS_FORMAT_PROGRAM],
	extensions: [".ps1", ".psm1", ".psd1"],
	spawnEnv: psScriptAnalyzerEnv,
	async resolveCommand() {
		const pwsh = (await which("pwsh")) ?? (await which("powershell"));
		return pwsh ? [pwsh, "-NoProfile", "-Command", PS_FORMAT_PROGRAM] : null;
	},
	async detect(_cwd: string) {
		const pwsh = (await which("pwsh")) ?? (await which("powershell"));
		if (!pwsh) return false;
		// Check PSScriptAnalyzer module is available
		const result = await probeToolAsync(
			pwsh,
			[
				"-NoProfile",
				"-Command",
				"Get-Module -ListAvailable PSScriptAnalyzer | Select-Object -First 1 -ExpandProperty Name",
			],
			{ timeout: 5_000 },
		);
		return (result.stdout ?? "").includes("PSScriptAnalyzer");
	},
};

// --- Registry ---

// Exported for the formatter/policy drift guard (tests/clients/
// formatter-policy-consistency.test.ts, #1135): the test cross-checks these
// definitions against tool-policy.ts's FORMATTER_POLICY_BY_EXTENSION so the two
// hand-maintained inverse mappings can never silently diverge.
export const ALL_FORMATTERS: FormatterInfo[] = [
	biomeFormatter,
	prettierFormatter,
	oxfmtFormatter,
	ruffFormatter,
	blackFormatter,
	sqlfluffFormatter,
	gofmtFormatter,
	rustfmtFormatter,
	zigFormatter,
	dartFormatter,
	shfmtFormatter,
	nixfmtFormatter,
	mixFormatter,
	ocamlformatFormatter,
	clangFormatFormatter,
	ktlintFormatter,
	ktfmtFormatter,
	terraformFormatter,
	terragruntHclFormatter,
	phpCsFixerFormatter,
	csharpierFormatter,
	fantomasFormatter,
	swiftformatFormatter,
	styluaFormatter,
	ormoluFormatter,
	rubocopFormatter,
	standardrbFormatter,
	gleamFormatter,
	typstyleFormatter,
	taploFormatter,
	googleJavaFormatFormatter,
	cljfmtFormatter,
	cmakeFormatFormatter,
	cueFormatter,
	psscriptanalyzerFormatFormatter,
];

// Basenames claimed by a filename-keyed formatter, e.g. terragrunt.hcl.
const FILENAME_FORMATTER_BASENAMES = new Set(
	ALL_FORMATTERS.flatMap((f) => f.filenames ?? []),
);

// Cache for detection results - stores array of enabled formatter names per cwd+ext.
// #4530 (#4776): a selection answers for the pi trust answer of the lookup that
// created it, because a lookup into the project is refused only while trust is
// not `trusted`. An object stamped with an older trust generation is dropped at
// the next read, including entries a detection still in flight writes into it.
type FormatterDetectionEntry = {
	signature: string;
	trustGeneration: number;
	entries: Map<string, string[]>;
};
const detectionCache = new BoundedLruCache<string, FormatterDetectionEntry>(32);
// The signature is immutable for a cache generation. This memo is separate
// from detectionCache because a cwd can have several extension entries, and a
// warm lookup must not repeat the ancestor walk or stat matched configs.
const formatterSignatureFlights = new BoundedLruCache<
	string,
	{ promise: Promise<string> }
>(32);
const formatterCacheGeneration = createGenerationSource("formatter-cache");

// These are the formatter configuration files consulted by the policy helpers
// above. Their metadata is captured by the cold detection signature. The
// write-result seam invalidates that signature when a config path changes, so
// detection re-runs even when PATH and installed tools are unchanged. A
// filename a `has*Config` check reads but this list omits is invisible to the
// cache: the signature never moves when that file is added, so a project that
// opts in AFTER the first `getFormattersForFile` call for its cwd keeps
// getting the stale (pre-opt-in) cached answer for the rest of the session
// (#1572 review F1 — proved for psscriptanalyzer-format's settings file;
// swept against every `EXPLICIT_FORMATTER_CONFIG_CHECKS` entry below, which
// turned up the same gap for google-java-format, cljfmt, cmake-format, the
// Kotlin/Spotless gradle files, sqlfluff's setup.cfg, and oxfmt's
// vite-plus.json / additional vite.config extensions).
const FORMATTER_CONFIG_FILES = [
	"package.json",
	"biome.json",
	"biome.jsonc",
	".prettierrc",
	".prettierrc.json",
	".prettierrc.yml",
	".prettierrc.yaml",
	".prettierrc.js",
	".prettierrc.cjs",
	".prettierrc.mjs",
	"prettier.config.js",
	"prettier.config.cjs",
	"prettier.config.mjs",
	"prettier.config.ts",
	"pyproject.toml",
	"ruff.toml",
	".ruff.toml",
	"black.toml",
	".black",
	"tox.ini",
	"setup.cfg",
	"requirements.txt",
	"Pipfile",
	".sqlfluff",
	".rubocop.yml",
	".rubocop.yaml",
	"Gemfile",
	".clang-format",
	"_clang-format",
	".php-cs-fixer.php",
	".php-cs-fixer.dist.php",
	"stylua.toml",
	".stylua.toml",
	".ocamlformat",
	".editorconfig",
	".google-java-format",
	".ktfmt",
	".ktfmt.kts",
	"build.gradle.kts",
	"build.gradle",
	"settings.gradle.kts",
	"settings.gradle",
	".cljfmt.edn",
	"cljfmt.edn",
	".cljfmt",
	".cmake-format",
	".cmake-format.yaml",
	".cmake-format.yml",
	".cmake-format.json",
	".cmake-format.py",
	"cmake-format.py",
	"cmake-format.yaml",
	"cmake-format.yml",
	"oxfmt.toml",
	".oxfmtrc.json",
	"vite-plus.json",
	"vite.config.ts",
	"vite.config.mts",
	"vite.config.cts",
	"vite.config.js",
	"vite.config.mjs",
	"vite.config.cjs",
	"PSScriptAnalyzerSettings.psd1",
	"ScriptAnalyzerSettings.psd1",
	// #1595 sweep additions.
	".csharpierrc",
	".csharpierrc.json",
	".csharpierrc.yaml",
	".csharpierrc.yml",
	".ormolu",
	"taplo.toml",
	".taplo.toml",
	".terraform.lock.hcl",
	".swiftformat",
	".fantomasignore",
	".formatter.exs",
];

async function formatterConfigSignature(cwd: string): Promise<string> {
	const paths = await findUp(FORMATTER_CONFIG_FILES, cwd);
	const parts = await Promise.all(
		paths.sort(compareOrdinal).map(async (filePath) => {
			try {
				const stat = await fs.stat(filePath);
				return `${filePath}:${stat.mtimeMs}:${stat.size}`;
			} catch {
				return `${filePath}:missing`;
			}
		}),
	);
	return parts.join("|");
}

async function getFormatterConfigSignature(
	cwd: string,
	normalizedCwd: string,
): Promise<string> {
	const existing = formatterSignatureFlights.get(normalizedCwd);
	if (existing) return existing.promise;
	const promise = formatterConfigSignature(cwd).finally(() => {
		const current = formatterSignatureFlights.get(normalizedCwd);
		if (current?.promise === promise)
			formatterSignatureFlights.delete(normalizedCwd);
	});
	formatterSignatureFlights.set(normalizedCwd, { promise });
	return promise;
}

// --- Public API ---

/**
 * `languages.<id>.format` (#195): exactly the named formatter if available,
 * whatever its extensions; detection and the smart default are bypassed. An
 * unknown name or `enabled: false` formats nothing. Kept out of the
 * cwd:extension detection cache, which cannot see dialects or `files`
 * patterns; the PATH probes keep their own latches.
 */
async function configuredFormatters(
	filePath: string,
	cwd: string,
	policy: FilePolicyResolution,
	name: string | null,
): Promise<FormatterInfo[]> {
	const key = policy.match.policy.key;
	const formatter =
		name === null ? undefined : ALL_FORMATTERS.find((f) => f.name === name);
	if (name !== null && formatter === undefined)
		reportUnknownFormatter(policy, key);
	const verdict: CandidateVerdict =
		formatter === undefined
			? "missing"
			: await formatterAvailable(formatter, cwd);
	const available = verdict === "available";
	logLatency({
		type: "phase",
		phase: "formatter_selected",
		filePath,
		durationMs: 0,
		metadata: {
			formatter: available ? (formatter?.name ?? null) : null,
			reason: configuredFormatterReason(name, verdict),
			outcome: "miss" satisfies FormatterSelectionOutcome,
			cached: false,
			cwd,
			languageKey: key,
		},
	});
	if (!formatter || verdict === "missing") return [];
	if (verdict === "unreachable") return notAsked([formatter.name]);
	return [{ ...formatter, named: true }];
}

/**
 * The formatters for one file. An empty list alone means none applies. With
 * `notAsked`, a preferred formatter's lookup gave no answer (#4909): nothing
 * may write the file, and it is not formatted yet.
 */
export type FormatterSelection = FormatterInfo[] & {
	notAsked?: readonly string[];
};

function notAsked(names: readonly string[]): FormatterSelection {
	return Object.assign([] as FormatterInfo[], { notAsked: names });
}

/**
 * Whether a configured formatter can run: auto-installed, or detected as
 * named, which skips the project-config check (#5838 r4 F8). The caller's
 * one `await` covers the detection, so this seam adds none of its own to the
 * hook path (`hook-await-bounds` pins the module's count).
 */
function formatterAvailable(
	formatter: FormatterInfo,
	cwd: string,
): Promise<CandidateVerdict> {
	if (shouldAutoInstallTool(formatter.name))
		return Promise.resolve("available");
	// A detection that threw detected nothing, so it is never "available".
	return detectCandidate(formatter, cwd, { named: true }).then(
		(candidate) => candidate.outcome.verdict,
	);
}

/** The `formatter_selected` reason for a configured-language decision. */
function configuredFormatterReason(
	name: string | null,
	verdict: CandidateVerdict,
): string {
	if (name === null) return "disabled-for-language";
	if (verdict === "unreachable") return "probe-timeout";
	return verdict === "available"
		? "configured-for-language"
		: "configured-unavailable";
}

/**
 * The `PILENS_CFG_0005` record for a `format.formatter` that names no known
 * formatter, located by pointer and never quoting the value.
 */
function reportUnknownFormatter(
	policy: FilePolicyResolution,
	key: string,
): void {
	const pointer = languagePointer(key, "format", "formatter");
	const decidedBy = policy.resolution.provenance.get(pointer);
	const file =
		decidedBy?.file ?? policy.resolution.documents.at(-1)?.file ?? "";
	reportPiLensConfigRecords([
		{
			code: "PILENS_CFG_0005",
			file,
			key: pointer,
			subject: migrationSubject(file, pointer),
			reason: `languages.${key}.format.formatter names an id that is not a known formatter; that language is not formatted`,
			...(decidedBy?.tier ? { tier: decidedBy.tier } : {}),
		},
	]);
}

export async function getFormattersForFile(
	filePath: string,
	cwd: string,
): Promise<FormatterSelection> {
	// The opt-in `languages.<id>.format` policy (#195), ahead of the cache: a
	// file it governs never reads or writes the extension-keyed detection cache.
	const policy = languagePolicyForFilePath(filePath);
	const configured = configuredFormatterOf(policy?.match.policy);
	if (
		policy &&
		configured !== undefined &&
		// #5840: an `unconfigured` choice steps aside for a formatter the
		// project configured itself; the file takes the default path below.
		!yieldsToProject(policy.match.policy.format, () =>
			projectFormatterChoice(filePath, cwd),
		)
	)
		return configuredFormatters(filePath, cwd, policy, configured);
	const ext = path.extname(filePath).toLowerCase();
	const base = path.basename(filePath).toLowerCase();
	// Filename-keyed formatters (e.g. terragrunt.hcl) can share an extension
	// with unrelated files in the same dir (.terraform.lock.hcl next to
	// terragrunt.hcl). Fold the basename into the cache key only when a
	// filename-based formatter actually applies, so a plain .hcl file cached
	// first doesn't poison the cache for terragrunt.hcl/root.hcl, or vice versa.
	const normalizedCwd = normalizeMapKey(cwd);
	const cacheKey = FILENAME_FORMATTER_BASENAMES.has(base)
		? `${normalizedCwd}:${ext}:${base}`
		: `${normalizedCwd}:${ext}`;

	// A warm entry is authoritative until the write-result seam invalidates its
	// config path. This is the only way to make the warm path free of config
	// polling while still reacting immediately to pi-authored create/remove/
	// change events. External editor changes remain a documented session-boundary
	// limitation, like other write-result-owned freshness seams.
	const trustGeneration = getProjectTrustGeneration();
	let cached = detectionCache.get(normalizedCwd);
	if (cached && cached.trustGeneration !== trustGeneration) {
		detectionCache.delete(normalizedCwd);
		cached = undefined;
	}
	if (cached?.entries.has(cacheKey)) {
		const enabledNames = cached.entries.get(cacheKey);
		const selectedFormatterName =
			enabledNames && enabledNames.length > 0 ? enabledNames[0] : null;
		logLatency({
			type: "phase",
			phase: "formatter_selected",
			filePath,
			durationMs: 0,
			metadata: {
				formatter: selectedFormatterName,
				reason: "cache",
				cached: true,
				outcome: "hit" satisfies FormatterSelectionOutcome,
				cwd,
			},
		});
		if (!enabledNames || enabledNames.length === 0) return [];
		return ALL_FORMATTERS.filter((f) => enabledNames.includes(f.name));
	}
	if (!cached) {
		const generation = formatterCacheGeneration.capture();
		const configSignature = await getFormatterConfigSignature(
			cwd,
			normalizedCwd,
		);
		// An invalidation can happen while the first signature walk is in flight.
		// Do not publish a pre-invalidation signature into the new generation.
		if (!generation.isCurrent()) {
			return getFormattersForFile(filePath, cwd);
		}
		// Another cold caller for this cwd can finish the shared signature flight
		// first. Re-read the LRU before installing an object so the later caller
		// merges its extension entry into the existing object instead of replacing
		// the earlier entry.
		cached = detectionCache.get(normalizedCwd);
		if (!cached) {
			cached = {
				signature: configSignature,
				trustGeneration,
				entries: new Map(),
			};
			detectionCache.set(normalizedCwd, cached);
		}
	}

	// Detect formatters for this extension (or exact filename, e.g. terragrunt.hcl)
	const matching = ALL_FORMATTERS.filter(
		(f) => f.extensions.includes(ext) || f.filenames?.includes(base),
	);
	const formatterPolicy = getFormatterPolicyForFile(filePath);
	const smartDefaultFormatterName = getSmartDefaultFormatterName(filePath);

	const candidateFormatters = formatterPolicy?.formatterNames?.length
		? matching.filter((f) => formatterPolicy.formatterNames.includes(f.name))
		: matching;

	let selected: FormatterInfo | undefined;
	/**
	 * One entry per candidate this pass actually ASKED, in the order it asked
	 * them (#1539). Candidates eliminated without a probe — an explicit-config
	 * decision is pure filesystem — contribute nothing, which is the point: a
	 * decision that never probed cannot have been degraded by a probe.
	 */
	const candidateOutcomes: CandidateOutcome[] = [];
	if (formatterPolicy) {
		const explicitlyConfigured = candidateFormatters.filter((formatter) =>
			hasExplicitFormatterConfig(formatter.name, cwd, ext),
		);
		if (explicitlyConfigured.length > 0) {
			// A formatter with explicit project config was found — use it.
			// Prefer the policy's defaultFormatter only if it has explicit config,
			// otherwise pick the first explicitly-configured formatter.
			selected = formatterPolicy.defaultFormatter
				? (explicitlyConfigured.find(
						(f) => f.name === formatterPolicy.defaultFormatter,
					) ?? explicitlyConfigured[0])
				: explicitlyConfigured[0];
		} else if (smartDefaultFormatterName) {
			// Reached only when explicitlyConfigured is empty, so no candidate
			// has explicit config. Safe to activate the smart-default.
			const smartDefaultFormatter = candidateFormatters.find(
				(f) => f.name === smartDefaultFormatterName,
			);
			if (smartDefaultFormatter) {
				if (shouldAutoInstallTool(smartDefaultFormatter.name)) {
					selected = smartDefaultFormatter;
				} else {
					const { detected, error, outcome } = await detectCandidate(
						smartDefaultFormatter,
						cwd,
					);
					candidateOutcomes.push(outcome);
					// This branch never caught a throwing detection, and still
					// does not: `detectCandidate` catches only so the probes survive.
					if (error !== undefined) throw error;
					if (detected) selected = smartDefaultFormatter;
				}
			}
		}
	} else {
		for (const formatter of candidateFormatters) {
			const { detected, error, outcome } = await detectCandidate(
				formatter,
				cwd,
			);
			candidateOutcomes.push(outcome);
			if (error !== undefined) {
				// pi-lens-ignore: missing-error-propagation — optional formatter detection, skip on failure
				logExtension({
					subsystem: "format",
					message: `Detection failed for ${formatter.name}: ${
						error instanceof Error ? error.message : normalizeForLedger(error)
					}`,
					metadata: { formatter: formatter.name, cwd },
				});
				continue;
			}
			if (detected) {
				selected = formatter;
				break;
			}
		}
	}

	const enabled = selected ? [selected] : [];
	// The #925/#1467 `wouldPoisonCache` shape: an empty result produced while a
	// PATH probe was timing out is not a finding about this project. Caching it
	// would survive until a config file's mtime or size changed, so leave the
	// cache untouched and let the next turn re-detect.
	// Which of THIS file's candidates are currently un-answered? Read off the
	// binaries the candidates' own `detect()`s actually probed (#1539), so a
	// stalled `which rustfmt` cannot stop a shell or Python detection from
	// caching (#1495 review) AND a leftover transient verdict for a binary this
	// pass never consulted cannot be blamed on this decision.
	//
	// This replaces the `command[0]` approximation, which missed both shapes of
	// extra probe: a co-equal ALTERNATIVE (`pwsh` ?? `powershell`) and — the
	// case the old comment wrongly called harmless — an install FALLBACK reached
	// after the primary answered a GENUINE absence. `rustfmt` missing plus a
	// stalled `which rustup` skips the lazy install, and nothing named `rustfmt`
	// is transient, so the empty result used to cache for the session.
	//
	// Residual: the record covers this module's own `which()` only. A detection
	// that reaches PATH some other way is invisible to it — ktlint's `detect()`
	// falls back to the installer's `getToolPath("ktlint")`, which has its own
	// probe and its own 24-hour cache. Widening the record to those is deferred to
	// the installer-side follow-up rather than bolted on here.
	const stalledCandidateCommands = [
		...new Set(candidateOutcomes.flatMap((outcome) => outcome.stalledCommands)),
	];
	const poisonedByTransientProbe =
		enabled.length === 0 && stalledCandidateCommands.length > 0;

	// A NON-empty result the poison guard cannot see (#1539): the winner won only
	// because a candidate ahead of it was never asked. `candidateOutcomes` is in
	// ask order and the loop stops at the winner, so every entry before the
	// winner's is a candidate that lost — and an `unreachable` one did not lose
	// on the merits. Caching this would hand the session to the runner-up until
	// a config file's mtime or size changed.
	const winnerIndex = selected
		? candidateOutcomes.findIndex((outcome) => outcome.name === selected.name)
		: -1;
	const unreachablePreferred = candidateOutcomes
		.slice(0, winnerIndex === -1 ? 0 : winnerIndex)
		.filter((outcome) => outcome.verdict === "unreachable")
		.map((outcome) => outcome.name);
	const degradedSelection = unreachablePreferred.length > 0;

	let selectionReason: string;
	if (poisonedByTransientProbe) {
		selectionReason = "probe-timeout";
	} else if (degradedSelection) {
		// The reason now describes how the winner WON, not just what the config
		// looks like. "explicit-config" on a selection whose preferred candidate
		// was never reachable was the most misleading record in this seam.
		selectionReason = "preferred-unreachable";
	} else if (!selected) {
		selectionReason = "none";
	} else if (!formatterPolicy) {
		selectionReason = "detect";
	} else {
		selectionReason = candidateFormatters.some((f) =>
			hasExplicitFormatterConfig(f.name, cwd, ext),
		)
			? "explicit-config"
			: "smart-default";
	}
	const provisional = poisonedByTransientProbe || degradedSelection;
	logLatency({
		type: "phase",
		phase: "formatter_selected",
		filePath: filePath,
		durationMs: 0,
		metadata: {
			formatter: selected?.name ?? null,
			reason: selectionReason,
			outcome: "miss" satisfies FormatterSelectionOutcome,
			cwd,
			...(provisional && {
				cached: false,
				stalledProbes: stalledCandidateCommands,
			}),
			...(degradedSelection && { unreachablePreferred }),
		},
	});

	// Provisional either way: not cached, so the next pass re-detects once the
	// cooldown expires and the preferred formatter's recovery takes effect
	// without waiting on a config-file edit. A runner-up is not used either: it
	// would rewrite the file in another style than the project's (#4909).
	if (poisonedByTransientProbe)
		return notAsked(
			candidateOutcomes.flatMap((o) =>
				o.stalledCommands.length > 0 ? [o.name] : [],
			),
		);
	if (degradedSelection) return notAsked(unreachablePreferred);

	// Store the list of enabled formatter names in cache
	const enabledNames = enabled.map((f) => f.name);
	// An invalidation may have removed or replaced this object while detection
	// awaited a tool probe. Never repopulate the old generation.
	if (detectionCache.get(normalizedCwd) === cached) {
		cached.entries.set(cacheKey, enabledNames);
	}
	return enabled;
}

/**
 * Re-arm formatter availability: drop both the per-cwd selection cache and the
 * PATH latches.
 *
 * #1895: this is the session-boundary reset. Both halves are required. The
 * latches decide whether `which` runs at all, but `detectionCache` short-
 * circuits ahead of them — a same-cwd lookup returns the previous verdict's
 * formatter names without reaching a probe. Clearing only the latches
 * therefore re-arms every directory EXCEPT the one the user is working in.
 */
export function clearFormatterCache(): void {
	formatterCacheGeneration.bump();
	formatterSignatureFlights.clear();
	detectionCache.clear();
	resetWhichLatches();
}

const formatterConfigBasenames = new Set(
	FORMATTER_CONFIG_FILES.map((fileName) => fileName.toLowerCase()),
);

/** Invalidate selection when the write-result seam reports a config path. */
export function invalidateFormatterCacheForPath(filePath: string): void {
	const basename = basenameForShape(filePath);
	if (!formatterConfigBasenames.has(basename.toLowerCase())) return;
	clearFormatterCache();
}

/**
 * Test-only internals access for the session-state registry probe (#1895):
 * the conformance suite must arm all four pieces of state this reset claims
 * to cover and prove none survives.
 */
export function _getFormatterResetStateForTests(): {
	whichLatchByCommand: Map<
		string,
		{ latch: AvailabilityLatch; resolved: string | null }
	>;
	whichTransientCommands: Set<string>;
	cooldownRecordedForRetryAtMs: Map<string, number>;
	detectionCache: BoundedLruCache<string, FormatterDetectionEntry>;
	formatterSignatureFlights: BoundedLruCache<
		string,
		{ promise: Promise<string> }
	>;
} {
	return {
		whichLatchByCommand,
		whichTransientCommands,
		cooldownRecordedForRetryAtMs,
		detectionCache,
		formatterSignatureFlights,
	};
}

export function clearFormatterRuntimeState(): void {
	clearFormatterCache();
}

const BOX_DRAWING_GLOBAL = /[\u2500-\u257F]/g;
/** Blank, or a rule made of box-drawing characters and spacing alone. */
const DECORATION_RULE = /^[\u2500-\u257F\s]*$/;
/** The renderer's section heading: one word, then box-drawing to end of line. */
const DECORATION_HEADING = /^\S+[ \t]+[\u2500-\u257F][\u2500-\u257F\s]*$/;

/**
 * First line of `text` that actually carries a diagnostic.
 *
 * #1337 made nonzero exits user-visible, which put whatever this returns in
 * front of the agent (`clients/pipeline.ts`) and in the end-of-turn summary
 * (`clients/runtime-agent-end.ts`) — so "first line of stderr" is no longer
 * good enough. Biome opens stderr with a decorated section rule
 * (`format ━━━━━━━━━━━`), which as an error message is pure noise.
 *
 * Skips blank lines, pure box-drawing rules, and short banner headings; strips
 * ANSI colour so the message stays readable in a plain-text surface.
 */
export function firstDiagnosticLine(
	text: string | undefined,
): string | undefined {
	for (const raw of (text ?? "").split("\n")) {
		const line = stripAnsi(raw).trimEnd();
		if (isDecorativeLine(line)) continue;
		return line.replace(BOX_DRAWING_GLOBAL, "").trim().slice(0, 300);
	}
	return undefined;
}

/**
 * The two decoration SHAPES a renderer emits, and nothing else: a rule made of
 * box-drawing characters alone (blank lines included), and a `<word> ━━━━`
 * section heading whose remainder after the word is box-drawing only.
 *
 * The single normalization both readers above and below share, so the bounded
 * tail cannot surface what the first-line reader already rejects (#3312 review
 * R3-4: the tail put biome's `format ━━━━` banner back in front of the strict
 * #1337 seam). Matching SHAPES rather than "contains a box character and is
 * short" is #3312 review R4-1: the length heuristic deleted
 * `━ traceback source excerpt`, a diagnostic whose own text opens with a box
 * character. A line carrying any non-decorative text is never decoration.
 */
function isDecorativeLine(line: string): boolean {
	return DECORATION_RULE.test(line) || DECORATION_HEADING.test(line);
}

const FORMATTER_ERROR_TAIL_LINES = 20;

/**
 * Preserve a bounded tail of a formatter's diagnostic output.
 *
 * A traceback's first line is not actionable on its own (#3312). Keep the
 * final lines, which include the exception and its message, while bounding
 * the model-facing error when a formatter emits an unexpectedly large log.
 *
 * Decorative lines are dropped FIRST, by the same predicate `firstDiagnosticLine`
 * uses: a tail that kept them would hand the strict #1337 seam the banner this
 * module already decided is not a diagnostic, and every banner line it kept
 * would evict a real traceback line from the bound.
 */
export function diagnosticTail(
	text: string | undefined,
	maxLines = FORMATTER_ERROR_TAIL_LINES,
): string | undefined {
	const lines: string[] = [];
	for (const raw of (text ?? "").split("\n")) {
		const line = stripAnsi(raw).trimEnd();
		if (isDecorativeLine(line)) continue;
		lines.push(line.slice(0, 300));
	}
	if (lines.length === 0) return undefined;
	return lines.slice(-maxLines).join("\n");
}

/**
 * Resolve a static npx fallback to a pi-lens-managed binary so the tool runs
 * with the PROJECT cwd and still honours cwd-relative config/ignore files
 * (#4268 HIGH-2). The managed install itself runs from the pi-lens-owned env
 * (see `getIsolatedNpxSpawnOptions`), so the project's `.npmrc` is never read.
 * Returns the fallback unchanged when no managed tool id exists or the install
 * fails; `formatFile` then runs npx from the neutral pi-lens-owned cwd.
 */
async function resolveNpxFallback(
	formatterName: string,
	fallback: string[],
): Promise<string[]> {
	if (!shouldAutoInstallTool(formatterName)) return fallback;
	const { ensureTool } = await import("./installer/index.js");
	const installed = await ensureTool(formatterName);
	if (!installed) return fallback;
	// Drop the leading `npx <package>` pair; keep the tool's own argv.
	return [installed, ...fallback.slice(2)];
}

/**
 * Resolve a formatter command without allowing the static command fallback to
 * bypass a resolver's style-preservation refusal (#1345). `null` means the
 * primary command is unavailable; the explicit sentinel means formatting is
 * forbidden for this file and must be returned before the static command is
 * materialized.
 */
async function resolveFormatterCommand(
	formatter: FormatterInfo,
	absolutePath: string,
	cwd: string,
): Promise<
	| string[]
	| typeof SKIP_FORMATTING
	| typeof FORMATTER_UNAVAILABLE
	| typeof FORMATTER_AGREEMENT_UNAVAILABLE
	| typeof FORMATTER_REFUSED
	| FormatterRejected
> {
	const agreement = establishToolAgreement(formatter.name, cwd, {
		named: formatter.named === true,
	});
	if (agreement.decision === "decline") {
		recordDegradationOnce({
			kind: "formatter-agreement-unavailable",
			subject: agreement.subject,
			reason: agreement.reason,
		});
		return FORMATTER_AGREEMENT_UNAVAILABLE;
	}
	const resolved = formatter.resolveCommand
		? await formatter.resolveCommand(absolutePath, cwd)
		: null;
	if (resolved === SKIP_FORMATTING) return SKIP_FORMATTING;
	// The resolver proved the executable absent — DO NOT fall through to the
	// static bare command, which is the same binary it just probed and missing
	// (#2413). The caller turns this into a typed `unavailable` outcome, never a
	// spawn and never a failure.
	if (resolved === FORMATTER_UNAVAILABLE) return FORMATTER_UNAVAILABLE;
	if (resolved !== null) return resolved;
	const fallback = formatter.command.map((c) =>
		c.replace("$FILE", absolutePath),
	);
	// Trust gate on the install-capable static fallback (#1334 S5): npx can
	// DOWNLOAD packages, so an untrusted project treats the fallback as
	// unavailable -- a skip, not a formatter failure; may converge next turn.
	if (fallback[0] === "npx") {
		if (!assertInstallAllowed(`formatter npx fallback: ${formatter.name}`)) {
			// No second ledger entry here (#1366 review): assertInstallAllowed just
			// recorded the trust-refusal with this formatter's context — recording
			// formatter-skip too would count one user-visible degradation twice.
			return FORMATTER_REFUSED;
		}
		// Install/resolve from the pi-lens-owned env, then run the resolved
		// binary with the project cwd so `.prettierignore`/`biome.json` still win
		// (#4268 HIGH-2).
		return resolveNpxFallback(formatter.name, fallback);
	}
	return fallback;
}

/**
 * A formatter that did not start because pi has not trusted the project: no
 * failure and nothing to retry, and never "already formatted".
 */
function refusedFormatter(): FormatterResult {
	return {
		success: true,
		changed: false,
		outcome: "unavailable",
		error: PROJECT_CODE_REFUSED,
	};
}

export async function formatFile(
	filePath: string,
	formatter: FormatterInfo,
	/**
	 * #3558: enters pi's mutation queue for the file. Called once the command
	 * is resolved (an install can take minutes) and before the before-read.
	 */
	enter?: () => Promise<void>,
): Promise<FormatterResult> {
	try {
		// A symlink is never handed to a formatter (Prettier rejects an
		// explicitly named link): format the file it resolves to (#4689).
		const absolutePath = realpathOrResolve(filePath);
		const cwd = path.dirname(absolutePath);
		const formatterCwd = resolveToolCwd(
			"formatter",
			formatter.name,
			absolutePath,
			{ cwd: path.parse(absolutePath).root },
		).cwd;

		// Resolve command: prefer local (venv/vendor/node_modules) over global.
		// The shared seam must honor SKIP_FORMATTING before selecting the static
		// command, including its npx fallback (#1345).
		const cmd = await resolveFormatterCommand(formatter, absolutePath, cwd);
		if (cmd === SKIP_FORMATTING) {
			// Style-preserving refusal (#1144): no repo config and no detectable
			// indentation to pin — formatting would impose the tool's stock style.
			return { success: true, changed: false, outcome: "skipped" };
		}
		if (cmd === FORMATTER_UNAVAILABLE) {
			// The resolver proved the executable absent (#2413): the oxfmt ENOENT
			// trap and its siblings. This is unavailable infrastructure, not a code
			// failure — success stays true so it is never counted as a failed file
			// or requeued, and the typed outcome keeps it out of the failure bucket.
			return {
				success: true,
				changed: false,
				outcome: "unavailable",
				error: `${formatter.name}: formatter executable not found`,
			};
		}
		if (cmd === FORMATTER_REFUSED) return refusedFormatter();
		if (isFormatterRejected(cmd)) {
			// A tool that is present and failed its version check is an errored
			// run, not an absent one (#5492 r2 F2): the stderr tail rides along
			// so the cause is not lost (#3312).
			return {
				success: false,
				changed: false,
				outcome: "failed",
				error: cmd.slice(FORMATTER_REJECTED_PREFIX.length),
			};
		}
		if (cmd === FORMATTER_AGREEMENT_UNAVAILABLE) {
			return {
				success: true,
				changed: false,
				outcome: "unavailable",
				error: `${formatter.name}: project tool agreement could not be established`,
			};
		}
		// #5549: one child of a formatter per project at a time. The call reads
		// the key's tail and claims the key in one synchronous step, then waits
		// its turn; a call that meets a live child queues, it never skips (a
		// healthy drain formats every file). The turn ends when its child
		// settles, whatever its caller's budget did.
		const formatterCooldownSubject = `formatter:${formatter.name}`;
		const formatterFlightKey = runnerFlightKey(
			formatterCwd,
			formatterCooldownSubject,
		);
		const prior = flightTail(formatterFlightKey);
		const turn = (async () => {
			if (prior) await Promise.allSettled([prior]);
			// A child that used up its own spawn budget arms this cooldown before
			// its turn ends, so every waiter behind it skips: a typed skip, never
			// a clean result, and no second wedged child.
			if (isInSpawnTimeoutCooldown(formatterCooldownSubject)) return undefined;
			await enter?.();
			const before = await fs.readFile(absolutePath, "utf-8");
			// Run formatter without blocking the event loop. An unresolved npx/bunx
			// fallback is the ONLY case that gets the neutral pi-lens-owned cwd
			// (#4268 acceptance 3); a resolved binary keeps the project cwd.
			const okStatuses =
				formatter.lenientExitCode === undefined
					? [0]
					: [0, ...(formatter.lenientStatuses ?? [])];
			const spawn = (args = cmd.slice(1)) =>
				safeSpawnAsync(cmd[0], args, {
					timeout: 15000,
					cwd: formatterCwd,
					cooldown: {
						tool: formatter.name,
						subject: formatterCooldownSubject,
						phase: "format",
					},
					...(cmd[0] === "npx" || cmd[0] === "bunx"
						? getIsolatedNpxSpawnOptions()
						: {}),
					...(formatter.spawnEnv
						? { env: formatter.spawnEnv(absolutePath, cwd) }
						: {}),
				});
			let spawned = await spawn();
			const excludeArg = formatter.excludeArg;
			// A timeout, abort or missing tool is cut short: no second run.
			if (
				excludeArg &&
				!processCutShort(spawned) &&
				!okStatuses.includes(spawned.status as number)
			) {
				spawned = await spawn(cmd.slice(1).filter((arg) => arg !== excludeArg));
				if (
					!processCutShort(spawned) &&
					okStatuses.includes(spawned.status as number)
				)
					recordDegradationOnce({
						kind: "formatter-skip",
						subject: `formatter:${formatter.name}`,
						reason: `the run with ${excludeArg} failed; formatted without it`,
					});
			}
			if (
				formatter.readNoFile &&
				classifyRunOutcome({ result: spawned }).status === 0 &&
				formatter.readNoFile(spawned.stderr) === undefined &&
				// Rewritten bytes prove the read; a second run would only risk them.
				(await fs.readFile(absolutePath, "utf-8")) === before
			)
				spawned = await spawn();
			return { before, spawned, okStatuses };
		})();
		holdFlight(formatterFlightKey, turn);
		const ran = await turn;
		if (ran === undefined) {
			recordDegradationOnce({
				kind: "formatter-skip",
				subject: formatterCooldownSubject,
				reason: "formatter spawn timeout cooldown is active",
			});
			return {
				success: true,
				changed: false,
				outcome: "skipped",
				error: `${formatter.name}: spawn timeout cooldown is active`,
			};
		}
		const { before: contentBefore, spawned: result, okStatuses } = ran;

		if (result.spawnFailure?.kind === "trust-refused")
			return refusedFormatter();

		// A resolver that could NOT prove absence (it never probed PATH — e.g.
		// black/sqlfluff, which only look in a venv) legitimately falls back to the
		// bare static command. When that bare command is missing, the spawn boundary
		// reports a typed `tool-not-found` failure — never a nonzero exit. Treat it
		// as unavailable, not a formatting failure, closing the same #2413 class for
		// the formatters whose `null` correctly means "static untried" (no
		// oxfmt-specific string matching — this reads the typed spawn-failure kind).
		if (result.spawnFailure?.kind === "tool-not-found") {
			return {
				success: true,
				changed: false,
				outcome: "unavailable",
				error: result.spawnFailure.message,
			};
		}

		// Strict by default (#1337): only a formatter with a documented
		// benign-nonzero mode (`lenientExitCode`) may exit nonzero and still be
		// read as a successful run. Everything else that exits nonzero is a
		// failure, never {success: true, changed: false}, which is
		// indistinguishable from "already formatted" (the #1336 silent no-op).
		// `changed` is the bytes, not the exit code (#5417): a formatter that
		// rewrites the file and then exits nonzero is a failed run that changed it,
		// and the pipeline must refresh what it read.
		let contentAfter: string | undefined;
		let readBackError: unknown;
		try {
			contentAfter = await fs.readFile(absolutePath, "utf-8");
		} catch (readError) {
			// none: rethrown below, after the exit status has had its verdict.
			readBackError = readError;
		}
		const { changed, success } = resolveWriteResult(
			contentBefore,
			contentAfter,
			result,
			okStatuses,
		);
		if (!success) {
			return {
				success: false,
				changed,
				outcome: "failed",
				error:
					result.error?.message ||
					diagnosticTail(result.stderr) ||
					// biome, ktlint and `mix format` report on STDOUT; without this
					// their diagnostic is discarded and the user is told only that
					// the tool "exited with status 1".
					diagnosticTail(result.stdout) ||
					`${formatter.name} exited with status ${result.status}`,
			};
		}
		if (readBackError !== undefined) throw readBackError;
		const readNoFile = formatter.readNoFile
			? formatter.readNoFile(result.stderr)
			: false;
		if (!changed && readNoFile !== false) {
			const why = readNoFile
				? "read no file"
				: "did not say whether it read the file";
			// The pipeline drops a skipped result's `error`: the ledger says why.
			recordDegradationOnce({
				kind: "formatter-skip",
				subject: `formatter:${formatter.name}`,
				reason: why,
			});
			return {
				success: true,
				changed: false,
				outcome: "skipped",
				error: `${formatter.name}: ${why}`,
			};
		}

		return {
			success: true,
			changed,
			outcome: changed ? "formatted" : "unchanged",
		};
	} catch (err) {
		return {
			success: false,
			changed: false,
			outcome: "failed",
			error: err instanceof Error ? err.message : String(err),
		};
	}
}

export function listAllFormatters(): string[] {
	return ALL_FORMATTERS.map((f) => f.name);
}
