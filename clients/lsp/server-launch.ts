/**
 * LSP server launch resolution (#277 step 1, split from server.ts): the
 * negative command cache, the launch generation, `resolveAndLaunch` and its
 * bundle and tree-binary siblings, the candidate builders, and the factories
 * that derive a definition's `spawn`.
 */

import { BoundedFifoMap } from "../bounded-cache.js";
import { recordDegradationOnce } from "../degradation-ledger.js";
import {
	type AvailabilityLatch,
	classifyProbeFailure,
	createAvailabilityLatch,
	describeInstallAttempt,
	logAvailabilityDecision,
} from "../dispatch/runners/utils/availability-policy.js";
import { isLspInstallDisabled } from "../env-utils.js";
import { getGlobalPiLensDir } from "../file-utils.js";
import {
	createGenerationSource,
	type GenerationHandle,
} from "../generation-guard.js";
import * as installer from "../installer/index.js";
import {
	ensureTool,
	findManagedToolBinary,
	getToolPath,
} from "../installer/index.js";
import { logLatency } from "../latency-logger.js";
import { commandSearchReachesProject } from "../package-manager.js";
import {
	isFullyQualified,
	normalizeMapKey,
	pathsEqual,
} from "../path-utils.js";
import { getProcessSingleton } from "../process-singletons.js";
import {
	isLspSpawnAllowedByTrust,
	type ProjectTrustState,
	projectTrustDenialReason,
} from "../project-trust.js";
import {
	hasSpawnFailureKind,
	isCommandAvailableAsync,
	safeSpawnAsync,
} from "../safe-spawn.js";
import {
	isUntrustedProjectPath,
	recordProjectCommandRefusal,
	withUnadmittedRootSpawns,
} from "../session-repository.js";
import { logSessionStart } from "../sessionstart-logger.js";
import { resolveJavaRuntimeEnv } from "./jvm-runtime.js";
import {
	isLspProjectCodeAdmitted,
	launchLSP,
	type LSPProcess,
	refuseUntrustedLspExecution,
} from "./launch.js";
import { getRubyVersionDirNamesSync } from "./ruby-drive-dirs.js";
import { declinesProjectlessRoot, type RootFunction } from "./server-roots.js";
import {
	DEFAULT_LSP_SERVER_ROLE,
	type LspResendRecheck,
} from "./server-traits.js";
import type { LSPServerInfo } from "./server.js";
import { existsSync, mkdirSync, readdirSync } from "node:fs";
import os from "node:os";
import path from "node:path";

export function canInstall(allowInstall?: boolean): boolean {
	return allowInstall !== false && !isLspInstallDisabled();
}

const DIRECT_LSP_NEGATIVE_TTL_MS = Math.max(
	30_000,
	Number.parseInt(
		process.env.PI_LENS_DIRECT_LSP_NEGATIVE_TTL_MS ?? "600000",
		10,
	) || 600_000,
);

/**
 * #5410: a direct LSP command that came back `tool-not-found`, held in the
 * shared availability latch. The key is the lookup that missed, the command
 * and the root it was searched from (relative PATH entries and the trust
 * scope both resolve against the root), so a miss at one root never answers
 * for another. The latch drops the verdict when pi's trust answer changes, as
 * every runner verdict does (#4530); the TTL still re-arms a command installed
 * mid-session.
 */
interface DirectLspCommandMiss {
	latch: AvailabilityLatch;
	until: number;
	skipLogged: boolean;
}
const MAX_DIRECT_LSP_COMMAND_MISSES = 256;
const directLspCommandMisses = new BoundedFifoMap<string, DirectLspCommandMiss>(
	MAX_DIRECT_LSP_COMMAND_MISSES,
);

function directLspCommandMissKey(command: string, root: string): string {
	return `${command}\0${normalizeMapKey(root)}`;
}

// Availability rows are emitted from the same async launch path that owns the
// live LSP generation. A session reset can retire that generation while a
// managed lookup, install, or launch is still awaiting; stale work must not
// publish into the replacement session (#2351, shape 22).
//
// The LSP service is a process singleton, so this counter is one too: a source
// built per module evaluation would give a second evaluation a second counter
// for one service, and a handle captured through the first would stay current
// after the second's `resetLSPService` (#3733, N4 of #3609). The cell shares
// the `lsp.service` lifetime; it is a sibling family because `lsp/index.ts`,
// which owns that cell, imports this module.
const LSP_SERVICE_GENERATION_FAMILY = "lsp.service.generation";

/**
 * The counter name `generation` is frozen: a cell of another version hands it
 * over by name, so a renamed or nested counter would restart its sequence
 * within the process. Add a field beside it; never rename or move it.
 */
const LSP_SERVICE_GENERATION_VERSION = 1;

function lspServiceGenerationCell(): { generation: number } {
	let seed = 0;
	return getProcessSingleton(
		LSP_SERVICE_GENERATION_FAMILY,
		LSP_SERVICE_GENERATION_VERSION,
		() => ({ generation: seed }),
		(previous) => {
			// A cell from another build is replaced, but its count seeds the new
			// one: a generation never repeats within a process.
			const value = (previous as { generation?: unknown } | undefined)
				?.generation;
			seed =
				typeof value === "number" && Number.isSafeInteger(value) && value > 0
					? value
					: 0;
		},
	);
}

const lspLaunchAvailabilityGeneration = createGenerationSource(
	"lsp-launch-availability",
	lspServiceGenerationCell,
);

export function resetLspLaunchAvailabilityGeneration(): void {
	lspLaunchAvailabilityGeneration.bump();
}

/**
 * #3576: the LSP service generation, for work that outlives the hook that
 * started it. `resetLSPService` bumps it on every retire (session_start,
 * session_shutdown, the idle reset), including the two that do not bump the
 * runtime session; a stale handle means `getLSPService()` would now build,
 * and a touch spawn, a server for a service that was retired.
 */
export function captureLspServiceGeneration(): GenerationHandle {
	return lspLaunchAvailabilityGeneration.capture();
}

function staleLaunch(
	generation: GenerationHandle,
	subject: string,
	proc?: LSPProcess,
): boolean {
	if (generation.isCurrent()) return false;
	// #5985 L1: a process returned after the service retired goes down the
	// shutdown ladder, which ends its whole process group and escalates to
	// SIGKILL; one SIGTERM to the leader left a hardy server running. Loaded
	// on use: client.js reaches server.js, whose server rows import this
	// module, so a static import would close a load-order cycle.
	if (proc?.process) {
		const { process: child, pid } = proc;
		void import("./client.js")
			.then(({ killProcessTree }) =>
				killProcessTree(child, pid, { fast: true }),
			)
			.catch((cause: unknown) => {
				// #5985 F4: no ladder ran. End the leader through its own handle;
				// its group stays held, so host exit still ends the rest.
				try {
					child.kill("SIGKILL");
				} catch {
					// none: the record below is the answer.
				}
				recordDegradationOnce({
					kind: "lsp-stale-launch-kill-failed",
					subject,
					reason: `shutdown ladder for a stale launch failed (${String(cause)}); leader sent SIGKILL, its group is left to host exit`,
				});
			});
	}
	generation.guardedWrite(subject, () => undefined);
	return true;
}

async function installEvidenceForLaunch(
	toolId: string,
	installed: string,
	attempt: Parameters<typeof describeInstallAttempt>[0],
): Promise<Record<string, unknown>> {
	const evidence = describeInstallAttempt(attempt);
	const confirmedManagedPath = await findManagedToolBinary(toolId);
	return {
		...evidence,
		binary: path.basename(installed),
		...(confirmedManagedPath !== undefined &&
			pathsEqual(confirmedManagedPath, installed) && {
				source: "managed-dir",
			}),
	};
}

function captureInstallAttempt(
	toolId: string,
): Parameters<typeof describeInstallAttempt>[0] {
	try {
		// Capture synchronously after ensureTool resolves. Reading this later, after
		// launch/evidence awaits, can observe another concurrent ensure's outcome.
		return installer.getInstallAttempt?.(toolId);
	} catch {
		// Older test doubles do not expose this production export.
	}
	return undefined;
}

/** Re-arm direct-command availability for the next session. */
export function resetDirectLspCommandAvailability(): void {
	directLspCommandMisses.clear();
	lspLaunchNotFoundByServer.clear();
}

/**
 * #6051: a server whose every launch candidate came back `tool-not-found` and
 * whose repair stages then launched nothing. The launcher swallows that typed
 * failure into `undefined`, so the report read "could not be started" and, for
 * a server that needs a project, a missing-project sentence. The latest outcome
 * per server id (bounded like `spawn-history.ts`) is kept here, beside the negative command cache
 * it shares a lifetime with, and read by `lsp_diagnostics` to name the binary.
 */
export interface LspLaunchNotFound {
	serverName: string;
	/** The candidate commands the launcher tried, in order. */
	tried: readonly string[];
}
const MAX_LAUNCH_NOT_FOUND_SERVERS = 64;
const lspLaunchNotFoundByServer = new BoundedFifoMap<string, LspLaunchNotFound>(
	MAX_LAUNCH_NOT_FOUND_SERVERS,
);

export function getLspLaunchNotFound(
	serverId: string,
): LspLaunchNotFound | undefined {
	return lspLaunchNotFoundByServer.get(serverId);
}

function noteLspLaunchNotFound(
	serverId: string,
	serverName: string,
	tried: readonly string[],
): void {
	if (tried.length === 0) lspLaunchNotFoundByServer.delete(serverId);
	else lspLaunchNotFoundByServer.set(serverId, { serverName, tried });
}

/** Test seam for seeding the real negative-cache path. */
export function _markDirectLspCommandUnavailableForTests(
	command: string,
	root: string,
): void {
	markDirectLspCommandUnavailable(command, root);
}

function isSimpleCommand(command: string): boolean {
	return (
		!isFullyQualified(command) &&
		!command.includes("/") &&
		!command.includes("\\")
	);
}

export function isDirectLspCommandTemporarilyUnavailable(
	command: string,
	root: string,
): boolean {
	const key = directLspCommandMissKey(command, root);
	const miss = directLspCommandMisses.get(key);
	if (!miss) return false;
	const now = Date.now();
	// `read()` is `null` once pi's trust answer changed since the miss.
	if (miss.until <= now || miss.latch.read() !== false) {
		directLspCommandMisses.delete(key);
		return false;
	}
	if (!miss.skipLogged) {
		logSessionStart(
			`lsp direct command ${command} at ${root}: skipped by negative availability cache (${Math.max(0, miss.until - now)}ms remaining)`,
		);
		miss.skipLogged = true;
	}
	return true;
}

function markDirectLspCommandUnavailable(command: string, root: string): void {
	if (!isSimpleCommand(command)) return;
	const latch = createAvailabilityLatch();
	latch.noteUnavailable("missing", "not-found");
	directLspCommandMisses.set(directLspCommandMissKey(command, root), {
		latch,
		until: Date.now() + DIRECT_LSP_NEGATIVE_TTL_MS,
		skipLogged: false,
	});
}

const PI_LENS_BIN_DIR = path.join(getGlobalPiLensDir(), "bin");

// ---------------------------------------------------------------------------
// Unified binary resolution + launch
// ---------------------------------------------------------------------------
//
// Replaces the four ad-hoc patterns (launchWithDirectOrPackageManager,
// spawnWithInteractiveInstall, manual ensureTool chains, installPolicy enum).
//
// Resolution chain (first match wins):
//   1. Explicit candidates (project node_modules, full paths)
//   2. System PATH (bare command name)
//   3. ensureTool() — managed npm/pip install via installer registry
//   4. runtimeInstall — language-native install (go install, gem install, …)
//   5. [future] github — platform binary download
//
// All steps are silent and gated by canInstall(). Returns undefined if no
// binary can be found or installed.

export interface ResolveAndLaunchSpec {
	/** Ordered list of full paths / bare commands to try first */
	candidates: string[];
	/** LSP args to pass on launch */
	args: string[];
	/** Working directory */
	cwd: string;
	/** Optional env overrides */
	env?: NodeJS.ProcessEnv;
	/** installer tool ID — checked/installed via ensureTool() */
	managedToolId?: string;
	/** Runtime install: check this command is on PATH, then run installer */
	runtimeInstall?: {
		runtimeCommand: string;
		install: () => Promise<boolean>;
		/** After a successful install, retry these candidates (defaults to spec.candidates) */
		retryCandidates?: string[];
	};
	/**
	 * #5674: the trust refusals of a spawn that tries several stages. The spawn
	 * passes one object to every stage; each call adds the refusals it met, so a
	 * later managed lookup obeys a refusal an earlier stage met (#4515).
	 */
	refusals?: { refused: boolean; bareRefused: boolean };
	/**
	 * #6051: out-parameter. Receives the candidate commands when every one of
	 * them came back `tool-not-found`, before any install stage runs; the
	 * caller reads it only when the launch returned nothing.
	 */
	toolNotFound?: string[];
}

/**
 * #4515/#5674: whether a bare-name lookup this process starts (the installer's
 * PATH rung, its npm and Python probes, a runtime install) can reach a root the
 * spawn has not admitted for project code: a PATH entry reaches the root, or a
 * stage already refused a bare candidate that resolved into it. The launcher
 * drops those entries from its own child's PATH; these lookups read the
 * process PATH, so their callers skip the lookup instead.
 */
function bareLookupReachesUnadmittedRoot(
	cwd: string,
	refusals?: ResolveAndLaunchSpec["refusals"],
): boolean {
	return (
		!isLspProjectCodeAdmitted() &&
		(refusals?.bareRefused === true || commandSearchReachesProject(cwd))
	);
}

/**
 * #4515: the managed rung of a launch. The repair must not run project code,
 * so when a bare-name lookup can reach an unadmitted root, only pi-lens's own
 * store is read and nothing is installed. Every LSP managed lookup goes
 * through here: the resolver, Python's managed stage, and TypeScript's.
 */
export async function lookupManagedTool(
	toolId: string,
	cwd: string,
	refusals: ResolveAndLaunchSpec["refusals"],
	...ensureOptions: [] | [{ allowInstall?: boolean; forceReinstall?: boolean }]
): Promise<{ found: string | undefined; storeOnly: boolean }> {
	const storeOnly = bareLookupReachesUnadmittedRoot(cwd, refusals);
	if (storeOnly) {
		// #5678 verify V3: the reason names the trigger that held.
		const trigger =
			refusals?.bareRefused === true
				? "a bare candidate resolved into the project and was refused"
				: "a PATH entry reaches a project not admitted for project code";
		recordDegradationOnce({
			kind: "lsp-registry-decision",
			subject: `store-only-repair:${toolId}`,
			reason: `LSP repair read only the pi-lens tool store: ${trigger}, so nothing was probed on PATH or installed`,
			metadata: { field: "store-only-repair", tool: toolId },
		});
	}
	logSessionStart(
		`lsp launch ensure-tool start tool=${toolId} cwd=${cwd} storeOnly=${storeOnly}`,
	);
	return {
		found: await (storeOnly
			? getToolPath(toolId, { storeOnly: true })
			: spawnsJudgedAgainstRoot(cwd, () =>
					ensureTool(toolId, ...ensureOptions),
				)),
		storeOnly,
	};
}

/**
 * #5674: run `lookup` so that, for a root not admitted for project code, every
 * bare name it spawns (the installer's PATH rung and probes, a runtime
 * install) is refused at the spawn seam when it resolves into the root: a
 * link in a global bin dir passes the PATH-entry test above, not this one.
 */
function spawnsJudgedAgainstRoot<T>(cwd: string, lookup: () => T): T {
	return isLspProjectCodeAdmitted()
		? lookup()
		: withUnadmittedRootSpawns(cwd, lookup);
}

export async function resolveAndLaunch(
	spec: ResolveAndLaunchSpec,
	allowInstall: boolean | undefined,
): Promise<
	| { process: LSPProcess; source: "direct" | "managed" | "package-manager" }
	| undefined
> {
	const generation = lspLaunchAvailabilityGeneration.capture();
	const toolLabel =
		spec.managedToolId ??
		spec.candidates[spec.candidates.length - 1] ??
		"unknown";
	let lastRuntimeFailure: Error | undefined;
	const trackRuntimeFailure = (err: unknown): void => {
		const message = err instanceof Error ? err.message : String(err);
		if (!hasSpawnFailureKind(err, "tool-not-found")) {
			lastRuntimeFailure = err instanceof Error ? err : new Error(message);
		}
	};

	// #2140: consult the release-managed binary directory (~/.pi-lens/bin)
	// BEFORE the bare-PATH candidates below. A bare `candidates: ["opengrep"]`
	// entry only ever resolves through the OS's own PATH lookup — never that
	// directory — so a github/maven/archive-strategy tool installed there with
	// no PATH entry ENOENTs every direct candidate first, only to have the
	// managed-install step further down find the very same binary a few
	// hundred ms later. `findManagedToolBinary` does a bare `fs.access`, no
	// spawn, so this costs at most a few stat calls per server launch attempt
	// (not per file/dispatch — launches are session-scoped). Mirrors
	// `findManagedNodeToolBinary`'s npm-managed fast path (runner-helpers.ts)
	// and `SecurityScanClient.probeVersion`'s equivalent fix for the CLI-scan
	// half of this same issue (#2140, landed in PR #2148/#2137).
	const managedProbeStartedAt = Date.now();
	const managedCandidate = spec.managedToolId
		? await findManagedToolBinary(spec.managedToolId)
		: undefined;
	if (staleLaunch(generation, `${toolLabel}:findManagedToolBinary`)) {
		return undefined;
	}
	const candidates =
		managedCandidate && !spec.candidates.includes(managedCandidate)
			? [managedCandidate, ...spec.candidates]
			: spec.candidates;

	// A candidate that fails while a LATER candidate (or managed install)
	// succeeds is just fallback, not a failure — logging each immediately floods
	// the logs with scary "candidate failed / npm shim failed / Run npm install"
	// lines that read as smells even though the launch succeeded. Collect them and
	// surface only if ALL direct candidates fail.
	const candidateFailures: Array<{
		index: number;
		command: string;
		message: string;
		err: unknown;
	}> = [];

	// Step 1 & 2 — try all explicit candidates (includes bare command = PATH lookup)
	for (const [index, command] of candidates.entries()) {
		logLatency({
			type: "phase",
			phase: "lsp_launch_candidate_attempt",
			filePath: spec.cwd,
			durationMs: 0,
			metadata: {
				tool: toolLabel,
				command,
				index,
				totalCandidates: candidates.length,
				allowInstall: canInstall(allowInstall),
			},
		});
		logSessionStart(
			`lsp launch candidate attempt tool=${toolLabel} idx=${index}/${candidates.length - 1} command=${command} cwd=${spec.cwd}`,
		);
		try {
			const proc = await launchLSP(command, spec.args, {
				cwd: spec.cwd,
				env: spec.env,
			});
			if (staleLaunch(generation, `${toolLabel}:launchLSP:${command}`, proc)) {
				return undefined;
			}
			logLatency({
				type: "phase",
				phase: "lsp_launch_candidate_success",
				filePath: spec.cwd,
				durationMs: 0,
				metadata: {
					tool: toolLabel,
					command,
					index,
					source: "direct",
				},
			});
			logSessionStart(
				`lsp launch candidate success tool=${toolLabel} idx=${index} command=${command} source=direct`,
			);
			// The managed-dir fast path (#2140) IS the availability probe for a
			// release-managed tool: a real spawn just confirmed the binary
			// findManagedToolBinary resolved actually launches. Gated on the exact
			// managed candidate (never a later bare-PATH fallback), so a session
			// start with the binary present emits exactly one decision and a
			// developer-PATH-resolved copy (no managed binary at all) emits none —
			// unchanged from before this fix.
			if (managedCandidate !== undefined && command === managedCandidate) {
				logAvailabilityDecision({
					tool: toolLabel,
					verdict: "available",
					outcome: "success",
					cause: "ok",
					elapsedMs: Date.now() - managedProbeStartedAt,
					latched: false,
					producer: "lsp-launch",
					classifiedBy: "probe",
					evidence: {
						binary: path.basename(managedCandidate),
						source: "managed-dir",
						correctsLatchedRow: false,
					},
				});
			}
			return { process: proc, source: "direct" };
		} catch (err) {
			if (staleLaunch(generation, `${toolLabel}:launchLSP:${command}`)) {
				return undefined;
			}
			const message = err instanceof Error ? err.message : String(err);
			// Defer logging: only a failure if no later candidate/install succeeds.
			candidateFailures.push({ index, command, message, err });
			// try next
		}
	}

	// All direct candidates failed (a successful one returns above). Surface the
	// deferred failures now so the all-failed case stays fully diagnosable.
	for (const failure of candidateFailures) {
		logLatency({
			type: "phase",
			phase: "lsp_launch_candidate_failed",
			filePath: spec.cwd,
			durationMs: 0,
			metadata: {
				tool: toolLabel,
				command: failure.command,
				index: failure.index,
				error: failure.message,
			},
		});
		logSessionStart(
			`lsp launch candidate failed tool=${toolLabel} idx=${failure.index} command=${failure.command} error=${failure.message}`,
		);
		trackRuntimeFailure(failure.err);
	}
	if (
		candidateFailures.length > 0 &&
		candidateFailures.every((failure) =>
			hasSpawnFailureKind(failure.err, "tool-not-found"),
		)
	) {
		spec.toolNotFound?.push(...candidateFailures.map((f) => f.command));
	}
	const refusals = spec.refusals ?? { refused: false, bareRefused: false };
	for (const failure of candidateFailures) {
		if (!hasSpawnFailureKind(failure.err, "trust-refused")) continue;
		refusals.refused = true;
		if (isSimpleCommand(failure.command)) refusals.bareRefused = true;
	}
	// #4515: a project-local candidate refused by trust is repairable too: the
	// managed install lives outside the project, so it needs no trust.
	const hasOnlyRepairableCandidateFailures = candidateFailures.every(
		(failure) =>
			hasSpawnFailureKind(failure.err, "tool-not-found") ||
			hasSpawnFailureKind(failure.err, "trust-refused"),
	);
	if (!hasOnlyRepairableCandidateFailures) {
		if (lastRuntimeFailure) throw lastRuntimeFailure;
		return undefined;
	}

	if (!canInstall(allowInstall)) {
		logSessionStart(
			`lsp launch install blocked tool=${toolLabel} cwd=${spec.cwd} allowInstall=${allowInstall !== false} globalDisabled=${isLspInstallDisabled()}`,
		);
		logLatency({
			type: "phase",
			phase: "lsp_launch_install_blocked",
			filePath: spec.cwd,
			durationMs: 0,
			metadata: {
				tool: toolLabel,
				allowInstall,
				globalInstallDisabled: isLspInstallDisabled(),
			},
		});
		// #5410: refusing installs is discovery-only, not no-discovery (#241).
		// A copy already in pi-lens's own store starts, as the covering-lane
		// gate (`serverLaunchable`) reads it; it is not project code, so no trust
		// is needed. Nothing on PATH is probed and nothing is installed; the
		// read spawns no store shim, so `launchLSP` and its trimmed PATH run it.
		const stored = spec.managedToolId
			? await getToolPath(spec.managedToolId, { storeOnly: true })
			: undefined;
		if (staleLaunch(generation, `${toolLabel}:storeOnly`) || !stored) {
			// #5674: repairable candidates exhausted this stage, not the caller's
			// later stages. Refusals retain their decision and candidate records.
			return undefined;
		}
		try {
			const proc = await launchLSP(stored, spec.args, {
				cwd: spec.cwd,
				env: spec.env,
			});
			if (staleLaunch(generation, `${toolLabel}:launchLSP:stored`, proc)) {
				return undefined;
			}
			logSessionStart(
				`lsp launch managed success tool=${spec.managedToolId} command=${stored} source=managed storeOnly=true`,
			);
			return { process: proc, source: "managed" };
		} catch (err) {
			// none: a failure from a retired generation; staleLaunch records it.
			if (staleLaunch(generation, `${toolLabel}:launchLSP:stored`)) {
				return undefined;
			}
			throw err;
		}
	}

	// Step 3 — managed install via installer registry (#4515: store only after
	// a refusal that a bare-name lookup could reach; see lookupManagedTool)
	if (spec.managedToolId) {
		// Neither the managed-dir stat (#2140) nor any bare-PATH candidate
		// resolved this tool — the negative counterpart to the fast-path
		// "available" decision above, mirroring `SecurityScanClient.probeVersion`'s
		// failure record so the negative case is visible in latency.log rather
		// than swallowed by going straight to the install attempt.
		const failedCandidate = candidateFailures.at(-1);
		const classifiedFailure = classifyProbeFailure(
			{
				error:
					failedCandidate?.err instanceof Error
						? failedCandidate.err
						: undefined,
				spawnFailure: {
					kind: (["tool-not-found", "trust-refused"] as const).find((kind) =>
						hasSpawnFailureKind(failedCandidate?.err, kind),
					),
				},
			},
			{ command: failedCandidate?.command },
		);
		logAvailabilityDecision({
			tool: spec.managedToolId,
			verdict: "unavailable",
			outcome: classifiedFailure.outcome,
			cause: classifiedFailure.cause,
			elapsedMs: Date.now() - managedProbeStartedAt,
			latched: false,
			classifiedBy: "probe",
			producer: "lsp-launch",
			evidence: classifiedFailure.evidence,
		});
		const installStartedAt = Date.now();
		const { found: installed, storeOnly } = await lookupManagedTool(
			spec.managedToolId,
			spec.cwd,
			refusals,
		);
		const installAttempt = storeOnly
			? undefined
			: captureInstallAttempt(spec.managedToolId);
		if (staleLaunch(generation, `${toolLabel}:ensureTool`)) {
			return undefined;
		}
		logSessionStart(
			`lsp launch ensure-tool result tool=${spec.managedToolId} installed=${installed ? "yes" : "no"} path=${installed ?? ""}`,
		);
		logLatency({
			type: "phase",
			phase: "lsp_launch_ensure_tool_result",
			filePath: spec.cwd,
			durationMs: 0,
			metadata: {
				tool: spec.managedToolId,
				installed: Boolean(installed),
				path: installed,
			},
		});
		if (installed) {
			try {
				const proc = await launchLSP(installed, spec.args, {
					cwd: spec.cwd,
					env: spec.env,
				});
				if (staleLaunch(generation, `${toolLabel}:launchLSP:managed`, proc)) {
					return undefined;
				}
				logSessionStart(
					`lsp launch managed success tool=${spec.managedToolId} command=${installed} source=managed`,
				);
				logLatency({
					type: "phase",
					phase: "lsp_launch_managed_success",
					filePath: spec.cwd,
					durationMs: 0,
					metadata: {
						tool: spec.managedToolId,
						command: installed,
					},
				});
				// Compensating row for the "unavailable" decision logged above (#1606
				// shape): the install fixed exactly what the fast path found missing,
				// so the durable record must not be left saying the tool is off.
				// `source` is only asserted when a fresh managed-dir lookup confirms
				// the install actually landed in ~/.pi-lens/bin (github/maven/archive
				// strategies) rather than an npm/pip/gem install elsewhere, so the
				// evidence never claims a resolution this call didn't derive.
				const evidence = await installEvidenceForLaunch(
					spec.managedToolId,
					installed,
					installAttempt,
				);
				if (staleLaunch(generation, `${toolLabel}:managed-evidence`, proc)) {
					return undefined;
				}
				logAvailabilityDecision({
					tool: spec.managedToolId,
					verdict: "available",
					outcome: "success",
					cause: "ok",
					elapsedMs: Date.now() - installStartedAt,
					latched: false,
					classifiedBy: "caller",
					producer: "lsp-launch",
					evidence: {
						...evidence,
						correctsLatchedRow: false,
					},
				});
				return { process: proc, source: "managed" };
			} catch (err) {
				if (
					staleLaunch(generation, `${toolLabel}:launchLSP:managed-rejection`)
				) {
					return undefined;
				}
				const message = err instanceof Error ? err.message : String(err);
				logSessionStart(
					`lsp launch managed failed tool=${spec.managedToolId} command=${installed} error=${message}`,
				);
				logLatency({
					type: "phase",
					phase: "lsp_launch_managed_failed",
					filePath: spec.cwd,
					durationMs: 0,
					metadata: {
						tool: spec.managedToolId,
						command: installed,
						error: message,
					},
				});
				trackRuntimeFailure(err);

				// force-reinstall: when a PATH-resolved tool (bare command name)
				// fails to launch (e.g. broken symlink, missing .dll), nuke the
				// caches and download a managed copy from the registry.
				const looksPathResolved =
					!installed.includes("/") && !installed.includes("\\");
				if (looksPathResolved && hasSpawnFailureKind(err, "tool-not-found")) {
					logSessionStart(
						`lsp launch managed retry force-reinstall tool=${spec.managedToolId}`,
					);
					const reinstalled = await ensureTool(spec.managedToolId, {
						forceReinstall: true,
					});
					const reinstallAttempt = captureInstallAttempt(spec.managedToolId);
					if (staleLaunch(generation, `${toolLabel}:forceReinstall`)) {
						return undefined;
					}
					if (reinstalled) {
						try {
							const proc = await launchLSP(reinstalled, spec.args, {
								cwd: spec.cwd,
								env: spec.env,
							});
							if (
								staleLaunch(
									generation,
									`${toolLabel}:launchLSP:forceReinstall`,
									proc,
								)
							) {
								return undefined;
							}
							logSessionStart(
								`lsp launch managed force-reinstall success tool=${spec.managedToolId} command=${reinstalled}`,
							);
							logLatency({
								type: "phase",
								phase: "lsp_launch_managed_force_reinstall_success",
								filePath: spec.cwd,
								durationMs: 0,
								metadata: {
									tool: spec.managedToolId,
									command: reinstalled,
								},
							});
							const evidence = await installEvidenceForLaunch(
								spec.managedToolId,
								reinstalled,
								reinstallAttempt,
							);
							if (
								staleLaunch(
									generation,
									`${toolLabel}:forceReinstall-evidence`,
									proc,
								)
							) {
								return undefined;
							}
							logAvailabilityDecision({
								tool: spec.managedToolId,
								verdict: "available",
								outcome: "success",
								cause: "ok",
								elapsedMs: Date.now() - installStartedAt,
								latched: false,
								classifiedBy: "caller",
								producer: "lsp-launch",
								evidence: {
									...evidence,
									correctsLatchedRow: false,
								},
							});
							return { process: proc, source: "managed" };
						} catch (retryErr) {
							logSessionStart(
								`lsp launch managed force-reinstall failed tool=${spec.managedToolId} error=${retryErr instanceof Error ? retryErr.message : String(retryErr)}`,
							);
							// #6051: a reinstalled binary that fails to run is no longer
							// "not found"; surface it as the first-install branch does.
							trackRuntimeFailure(retryErr);
						}
					}
				}
				// fall through
			}
		}
	}

	// Step 4 — language-native runtime install (go install, gem install, …).
	// #4515: it runs a runtime in the project cwd, so any refusal skips it.
	// #5674: so does a PATH that reaches an unadmitted root (the runtime is a
	// bare name resolved through the process PATH).
	const runtimeInstall =
		refusals.refused || bareLookupReachesUnadmittedRoot(spec.cwd, refusals)
			? undefined
			: spec.runtimeInstall;
	const runtimeAvailable = runtimeInstall
		? await isCommandAvailableAsync(runtimeInstall.runtimeCommand)
		: false;
	if (staleLaunch(generation, `${toolLabel}:runtimeAvailability`)) {
		return undefined;
	}
	if (runtimeInstall && runtimeAvailable) {
		const ok = await spawnsJudgedAgainstRoot(spec.cwd, () =>
			runtimeInstall.install(),
		);
		if (staleLaunch(generation, `${toolLabel}:runtimeInstall`)) {
			return undefined;
		}
		if (ok) {
			const retry = runtimeInstall.retryCandidates ?? spec.candidates;
			for (const command of retry) {
				try {
					const proc = await launchLSP(command, spec.args, {
						cwd: spec.cwd,
						env: spec.env,
					});
					if (staleLaunch(generation, `${toolLabel}:launchLSP:runtime`, proc)) {
						return undefined;
					}
					return { process: proc, source: "managed" };
				} catch (err) {
					if (staleLaunch(generation, `${toolLabel}:launchLSP:runtime`)) {
						return undefined;
					}
					trackRuntimeFailure(err);
					// try next
				}
			}
		}
	}

	if (lastRuntimeFailure) {
		throw lastRuntimeFailure;
	}

	return undefined;
}

interface BundledServerLaunchSpec {
	/** Runtime interpreters to try, in order (first on PATH wins), e.g.
	 *  ["pwsh", "powershell"]. The bundle is launched THROUGH this runtime. */
	runtimeCandidates: string[];
	/** Managed archive TREE-BUNDLE tool id (installStrategy "archive", no
	 *  launcher); resolves to the extracted bundle directory. */
	bundleToolId: string;
	cwd: string;
	/** Build the runtime args from the resolved bundle directory. */
	args: (bundleDir: string) => string[];
	env?: Record<string, string>;
}

/**
 * Launch a language server that ships as a multi-folder MODULE BUNDLE driven by a
 * separate runtime (e.g. PowerShell Editor Services via `pwsh ...
 * Start-EditorServices.ps1 -Stdio`), rather than a single executable on PATH.
 *
 * Resolution order: (1) a runtime interpreter must be on PATH — else GRACEFUL
 * SKIP (returns undefined → the runner's coverage notice, never a hard fail);
 * (2) the bundle must be installed (already-extracted, or installed now when
 * `allowInstall`) — else graceful skip; (3) launch the runtime against the
 * bundle over stdio. A launch failure is logged and also degrades to a skip.
 */
export async function resolveAndLaunchBundle(
	spec: BundledServerLaunchSpec,
	allowInstall: boolean | undefined,
): Promise<{ process: LSPProcess; source: "managed" } | undefined> {
	// 1. Resolve the runtime interpreter on PATH (don't spawn it bare — that would
	// hang; just probe). No runtime → graceful skip (coverage notice).
	let runtime: string | undefined;
	for (const candidate of spec.runtimeCandidates) {
		if (await isCommandAvailableAsync(candidate)) {
			runtime = candidate;
			break;
		}
	}
	if (!runtime) {
		logSessionStart(
			`lsp launch bundle skip tool=${spec.bundleToolId}: no runtime on PATH (tried ${spec.runtimeCandidates.join(", ")})`,
		);
		return undefined;
	}

	// 2. Resolve the bundle directory: already installed, else install when allowed.
	let bundleDir = await getToolPath(spec.bundleToolId);
	if (!bundleDir && canInstall(allowInstall)) {
		bundleDir = await ensureTool(spec.bundleToolId);
	}
	if (!bundleDir) {
		logSessionStart(
			`lsp launch bundle skip tool=${spec.bundleToolId}: bundle not installed (allowInstall=${allowInstall !== false})`,
		);
		return undefined;
	}

	// 3. Launch the runtime against the bundle over stdio.
	try {
		const proc = await launchLSP(runtime, spec.args(bundleDir), {
			cwd: spec.cwd,
			env: spec.env,
		});
		logSessionStart(
			`lsp launch bundle success tool=${spec.bundleToolId} runtime=${runtime} bundle=${bundleDir}`,
		);
		return { process: proc, source: "managed" };
	} catch (err) {
		const message = err instanceof Error ? err.message : String(err);
		logSessionStart(
			`lsp launch bundle failed tool=${spec.bundleToolId} runtime=${runtime} error=${message}`,
		);
		return undefined;
	}
}

interface TreeBinaryLaunchSpec {
	/** PATH candidates to try FIRST — a user/system install wins (fast, already
	 *  on PATH), e.g. ["clangd"]. */
	candidates: string[];
	/** Managed archive TREE-BUNDLE tool id (installStrategy "archive", no
	 *  launcher); resolves to the extracted bundle directory. */
	bundleToolId: string;
	/** Path to the executable INSIDE the bundle, relative + POSIX-separated,
	 *  WITHOUT the platform suffix (".exe" is appended on win32), e.g.
	 *  "bin/clangd". */
	binRelPath: string;
	cwd: string;
	args: string[];
	env?: Record<string, string>;
}

/**
 * Launch a language server that ships as a self-contained native TREE BUNDLE with
 * its executable INSIDE the extracted tree (e.g. clangd: `<bundle>/bin/clangd`
 * plus the bundled libclang headers under `lib/`), as opposed to a single binary
 * on PATH or a runtime-driven module bundle (see {@link resolveAndLaunchBundle}).
 *
 * Resolution order: (1) PATH candidates first — a system install wins; (2) the
 * managed bundle (already-extracted, or installed now when `allowInstall`), then
 * launch the bin within it. No external runtime. Anything missing → GRACEFUL SKIP
 * (returns undefined → the runner's coverage notice, never a hard fail).
 */
export async function resolveAndLaunchTreeBinary(
	spec: TreeBinaryLaunchSpec,
	allowInstall: boolean | undefined,
): Promise<{ process: LSPProcess; source: "direct" | "managed" } | undefined> {
	// 1. PATH-first — a system install wins (user-managed, no 150MB download).
	for (const command of spec.candidates) {
		try {
			const proc = await launchLSP(command, spec.args, {
				cwd: spec.cwd,
				env: spec.env,
			});
			return { process: proc, source: "direct" };
		} catch {
			// not on PATH (or broken) — fall through to the managed bundle
		}
	}

	// 2. Managed tree bundle: already-extracted, else install when allowed.
	let bundleDir = await getToolPath(spec.bundleToolId);
	if (!bundleDir && canInstall(allowInstall)) {
		bundleDir = await ensureTool(spec.bundleToolId);
	}
	if (!bundleDir) {
		logSessionStart(
			`lsp launch tree-bin skip tool=${spec.bundleToolId}: not on PATH and bundle not installed (allowInstall=${allowInstall !== false})`,
		);
		return undefined;
	}

	const suffix = process.platform === "win32" ? ".exe" : "";
	const binPath = path.join(bundleDir, ...spec.binRelPath.split("/")) + suffix;
	try {
		const proc = await launchLSP(binPath, spec.args, {
			cwd: spec.cwd,
			env: spec.env,
		});
		logSessionStart(
			`lsp launch tree-bin success tool=${spec.bundleToolId} bin=${binPath}`,
		);
		return { process: proc, source: "managed" };
	} catch (err) {
		const message = err instanceof Error ? err.message : String(err);
		logSessionStart(
			`lsp launch tree-bin failed tool=${spec.bundleToolId} bin=${binPath} error=${message}`,
		);
		return undefined;
	}
}

export function nodeBinLocalCandidates(
	root: string,
	baseName: string,
): string[] {
	const localBase = path.join(root, "node_modules", ".bin", baseName);
	if (process.platform === "win32") {
		return [`${localBase}.cmd`, `${localBase}.exe`];
	}
	return [localBase];
}

export function nodeBinCandidates(root: string, baseName: string): string[] {
	return [...nodeBinLocalCandidates(root, baseName), baseName];
}

export function rubyBinCandidates(baseName: string): string[] {
	const candidates: string[] = [];
	const home = os.homedir();
	const isWin = process.platform === "win32";
	const ext = isWin ? ".bat" : "";

	// mise and asdf version managers — same layout on all platforms
	candidates.push(
		path.join(
			home,
			".local",
			"share",
			"mise",
			"installs",
			"ruby",
			"bin",
			`${baseName}${ext}`,
		),
	);
	candidates.push(
		path.join(home, ".asdf", "installs", "ruby", "bin", `${baseName}${ext}`),
	);

	if (isWin) {
		// Ruby installer drops versioned dirs on C: by convention, but the drive
		// and version suffix vary — scan what's actually present instead of
		// hardcoding. Memoized once per process (#1137): a synchronous drive-root
		// enumeration per LSP spawn was an event-loop offender.
		const driveRoot = path.parse(home).root; // e.g. "C:\"
		for (const entry of getRubyVersionDirNamesSync(driveRoot)) {
			candidates.push(path.join(driveRoot, entry, "bin", `${baseName}.bat`));
			candidates.push(path.join(driveRoot, entry, "bin", baseName));
		}
	}

	return candidates;
}

type InitializationConfig = Record<string, unknown>;

/**
 * What a definition launches, as data (#277). `launchedServer` derives the
 * row's `spawn` from it: one `resolveAndLaunch` rooted at the workspace root,
 * then the initialization options, if any, on the launched result. A row whose
 * launch needs more than this (a computed env, a pre-launch probe, a second
 * launcher) keeps a hand-written `spawn`.
 */
export interface LaunchField {
	/** PATH or full-path candidates; a function is evaluated at each spawn. */
	candidates: readonly string[] | ((root: string) => string[]);
	args: readonly string[];
	/** Installer tool id, checked and installed through `ensureTool()`. */
	managedToolId?: string;
	/** Language-native install; the retry reuses `candidates`. */
	runtimeInstall?: {
		runtimeCommand: string;
		install: () => Promise<boolean>;
	};
	/** `initializationOptions`, evaluated after a launch; `undefined` sets none. */
	initialization?: (root: string) => InitializationConfig | undefined;
}

/** What a `launchedServer` row tries, in order, at `root`. */
export interface ServerLaunchPlan {
	candidates(root: string): string[];
	managedToolId?: string;
}

/**
 * #5410: each `launchedServer` row's plan, keyed by the row object. A config
 * override's copy of a builtin row is another object and launches its own
 * command, so it has no plan here.
 */
const serverLaunchPlans = new WeakMap<LSPServerInfo, ServerLaunchPlan>();

/**
 * The plan `server.spawn` launches from (#5410), for a caller that must answer
 * "would this server start" without starting it: the covering-lane gate reads
 * the same candidate list the launcher tries. `undefined` for a row with a
 * hand-written `spawn` or a config override.
 */
export function serverLaunchPlan(
	server: LSPServerInfo,
): ServerLaunchPlan | undefined {
	return serverLaunchPlans.get(server);
}

/**
 * A refusal `ClientRegistry.spawnClient` applies before it starts any
 * process. `kind` names the rule, so the registry writes each one's own record.
 */
export type LspSpawnRefusal =
	| {
			kind: "project-code";
			verdict: "trust-refused" | "failed";
			reason: string;
	  }
	| { kind: "trust"; verdict: "trust-refused"; reason: string }
	| { kind: "projectless-root"; verdict: "declined"; reason: string };

/**
 * The registry's spawn admission (#5410 V5-1): every refusal `spawnClient`
 * applies before it launches, in its order, or `undefined` when the spawn may
 * go ahead. `spawnClient` calls it and the covering-lane gate
 * (`serverLaunchable`) returns the same answer, so a refusal added here or
 * removed from here moves the launch and the gate together. `rootTrust` is
 * the trust the project-code rule decides on: an adopted root's own answer in
 * the registry, pi's answer for a session file.
 */
export async function lspSpawnRefusal(
	server: LSPServerInfo,
	root: string,
	rootTrust: () => ProjectTrustState | Promise<ProjectTrustState>,
): Promise<LspSpawnRefusal | undefined> {
	if (server.executesProjectCode === true) {
		// #6098: an `unknown` answer (a host that gave none) is a failed start;
		// only an `untrusted` one is a refusal.
		let trust: ProjectTrustState | undefined;
		try {
			trust = await rootTrust();
			refuseUntrustedLspExecution(
				{ kind: "project-code-server", serverId: server.id, root },
				trust,
			);
		} catch (err) {
			// none: the refusal is returned; `spawnClient` logs it and records
			// its verdict, and the gate answers "not covered" from it.
			return {
				kind: "project-code",
				verdict: trust === "untrusted" ? "trust-refused" : "failed",
				reason: err instanceof Error ? err.message : String(err),
			};
		}
	}
	// Admission is normally performed by compileLspRegistry. This backstop keeps
	// an uncompiled test or host entry from bypassing the trust decision.
	if (server.trustAllowed !== true && !isLspSpawnAllowedByTrust()) {
		return {
			kind: "trust",
			verdict: "trust-refused",
			reason: `${projectTrustDenialReason()}`,
		};
	}
	// #4806: a server whose process aborts without a project file below its
	// root (csharp-ls, SIGABRT) is declined before any process starts.
	if (await declinesProjectlessRoot(server, root)) {
		return {
			kind: "projectless-root",
			verdict: "declined",
			reason: `LSP spawn declined for ${server.id}: no project file at or below ${root}`,
		};
	}
	return undefined;
}

/**
 * A definition with a declarative `launch` in place of `spawn` (#277). The
 * returned row has no `launch` key, so every `LSPServerInfo` consumer, and a
 * config override that replaces `spawn`, sees the same shape as before.
 */
export function launchedServer(
	def: Omit<LSPServerInfo, "spawn"> & { launch: LaunchField },
): LSPServerInfo {
	const { launch, ...info } = def;
	const plan: ServerLaunchPlan = {
		candidates: (root) =>
			typeof launch.candidates === "function"
				? launch.candidates(root)
				: [...launch.candidates],
		...(launch.managedToolId !== undefined && {
			managedToolId: launch.managedToolId,
		}),
	};
	const row: LSPServerInfo = {
		...info,
		async spawn(root, options) {
			const candidates = plan.candidates(root);
			// A throw below must not leave the previous attempt's record standing.
			noteLspLaunchNotFound(info.id, info.name, []);
			// #6051: a launch that outlives the service must not publish into the
			// record the re-arm cleared.
			const generation = captureLspServiceGeneration();
			const toolNotFound: string[] = [];
			const launched = await resolveAndLaunch(
				{
					candidates,
					args: [...launch.args],
					cwd: root,
					toolNotFound,
					...(launch.managedToolId !== undefined && {
						managedToolId: launch.managedToolId,
					}),
					...(launch.runtimeInstall !== undefined && {
						runtimeInstall: { ...launch.runtimeInstall },
					}),
				},
				options?.allowInstall,
			);
			if (!launched)
				generation.guardedWrite(info.id + ":launch-not-found", () =>
					noteLspLaunchNotFound(info.id, info.name, toolNotFound),
				);
			if (!launched || launch.initialization === undefined) return launched;
			const initialization = launch.initialization(root);
			return initialization === undefined
				? launched
				: { ...launched, initialization };
		},
	};
	serverLaunchPlans.set(row, plan);
	return row;
}

interface InteractiveServerSpec {
	orphanProcess: NonNullable<LSPServerInfo["orphanProcess"]>;
	id: string;
	name: string;
	extensions: readonly string[];
	root: RootFunction;
	language: string;
	fallbackFor?: string;
	requiresProjectRoot?: boolean;
	executesProjectCode?: boolean;
	command: string | ((root: string) => string);
	args?: string[] | ((root: string) => string[]);
	initialization?:
		| InitializationConfig
		| ((root: string) => InitializationConfig);
	/**
	 * Language-runtime dependency to resolve before launch (#241). The server's
	 * binary is itself run by this runtime (jdtls → java); when the runtime isn't
	 * on PATH, a discovered install is injected into the spawn env instead of
	 * silently failing. Currently only "java" (jdtls).
	 */
	runtime?: "java";
	/** #4782 unchanged-bytes re-check; see {@link LspResendRecheck}. */
	resendRecheck?: LspResendRecheck;
}

export function createInteractiveServer(
	spec: InteractiveServerSpec,
): LSPServerInfo {
	return {
		orphanProcess: spec.orphanProcess,
		id: spec.id,
		name: spec.name,
		extensions: spec.extensions,
		idleEviction: "unmeasured",
		// `InteractiveServerSpec` declares no role, so the factory applies the
		// stated default rather than leaving `role` absent for each consumer to
		// read by negation (#1488). An auxiliary would declare its role on a
		// row of its own, the way the four scanner rows do.
		role: DEFAULT_LSP_SERVER_ROLE,
		root: spec.root,
		rootMarkers: spec.root.rootMarkers,
		fallbackFor: spec.fallbackFor,
		requiresProjectRoot: spec.requiresProjectRoot,
		executesProjectCode: spec.executesProjectCode,
		...(spec.resendRecheck !== undefined && {
			resendRecheck: spec.resendRecheck,
		}),
		availabilityKey:
			typeof spec.command === "string" && isSimpleCommand(spec.command)
				? spec.command
				: undefined,
		async spawn(root) {
			const command =
				typeof spec.command === "function" ? spec.command(root) : spec.command;
			const args =
				typeof spec.args === "function" ? spec.args(root) : spec.args || [];
			// #6051: captured before any await, so a re-arm during the launch is seen.
			const generation = captureLspServiceGeneration();
			// Try to launch directly — no auto-install for language-runtime tools
			// (C#, Java, Swift, etc. require their SDK; cannot npm/pip install them)
			if (
				isSimpleCommand(command) &&
				isDirectLspCommandTemporarilyUnavailable(command, root)
			) {
				return undefined;
			}
			// #241: the server binary is run by a language runtime (jdtls → java).
			// When that runtime isn't on PATH, inject a discovered install's env so
			// it launches instead of silently failing with no_clients.
			const runtimeEnv =
				spec.runtime === "java" ? await resolveJavaRuntimeEnv() : undefined;
			noteLspLaunchNotFound(spec.id, spec.name, []);
			try {
				const proc = await launchLSP(command, args, {
					cwd: root,
					...(runtimeEnv ? { env: runtimeEnv } : {}),
				});
				const initialization =
					typeof spec.initialization === "function"
						? spec.initialization(root)
						: spec.initialization;
				return { process: proc, source: "direct", initialization };
			} catch (err) {
				if (hasSpawnFailureKind(err, "tool-not-found")) {
					markDirectLspCommandUnavailable(command, root);
					generation.guardedWrite(spec.id + ":launch-not-found", () =>
						noteLspLaunchNotFound(spec.id, spec.name, [command]),
					);
				}
				return undefined;
			}
		},
	};
}

// --- Runtime Tool Helpers ---

/**
 * Try to install gopls via `go install`. Resolves true if the install succeeded.
 *
 * Async (was a blocking `spawnSync`): runs on the LSP runtime-install gate, off
 * the event loop. `ignoreAmbientSignal` keeps the install running to completion
 * even if the agent turn is interrupted, matching the old uncancellable sync
 * behaviour. Success semantics preserved: true iff the process exits 0.
 */
export async function tryGoInstallGopls(): Promise<boolean> {
	const isWindows = process.platform === "win32";
	const result = await safeSpawnAsync(
		isWindows ? "go.exe" : "go",
		["install", "golang.org/x/tools/gopls@latest"],
		{ timeout: 180000, ignoreAmbientSignal: true },
	);
	return !result.error && result.status === 0;
}

export async function tryDotnetToolInstall(tool: string): Promise<boolean> {
	mkdirSync(PI_LENS_BIN_DIR, { recursive: true });
	const result = await safeSpawnAsync(
		"dotnet",
		["tool", "install", "--tool-path", PI_LENS_BIN_DIR, tool],
		{ timeout: 180000, ignoreAmbientSignal: true },
	);
	if (!result.error && result.status === 0) return true;

	const stderr = result.stderr ?? "";
	if (stderr.includes("No NuGet sources are defined or enabled")) {
		logSessionStart(
			`lsp dotnet-install: NuGet sources missing — cannot install ${tool}. ` +
				`Run: dotnet nuget add source https://api.nuget.org/v3/index.json -n nuget.org`,
		);
		return false;
	}

	const updateResult = await safeSpawnAsync(
		"dotnet",
		["tool", "update", "--tool-path", PI_LENS_BIN_DIR, tool],
		{ timeout: 180000, ignoreAmbientSignal: true },
	);
	return !updateResult.error && updateResult.status === 0;
}

export function dotnetToolCandidates(tool: string): string[] {
	const home = os.homedir();
	return [
		path.join(PI_LENS_BIN_DIR, `${tool}.exe`),
		path.join(PI_LENS_BIN_DIR, tool),
		path.join(home, ".dotnet", "tools", `${tool}.exe`),
		path.join(home, ".dotnet", "tools", tool),
		tool,
	].filter(Boolean);
}

/**
 * Both filename forms for a tool in a directory (`.exe` first on Windows). A
 * managed binary may carry the extension or not depending on how the toolchain
 * dropped it, so we try both.
 *
 * #4530 (#4776): these are toolchain dirs (`$GOPATH/bin`, `$CARGO_HOME/bin`),
 * and the launcher starts a named file without judging it, so an entry that is
 * the session repository's bytes is dropped here until pi trusts the project.
 *
 * #5715: on win32 the extensionless spelling is only ever a PATHEXT completion
 * (cmd.exe runs `<dir>\<tool>.exe`, `.cmd`, `.bat`, ... for it), so judging the
 * file by that spelling cannot see what runs. It is withheld from an untrusted
 * project dir whatever sits beside it; no list of extensions is consulted to
 * decide, only to name the refused sibling in the record.
 */
function binExeVariants(dir: string, tool: string): string[] {
	const win32 = process.platform === "win32";
	const bare = path.join(dir, tool);
	const variants = win32 ? [path.join(dir, `${tool}.exe`), bare] : [bare];
	const admitted: string[] = [];
	for (const candidate of variants) {
		if (existsSync(candidate) && isUntrustedProjectPath(candidate)) {
			recordProjectCommandRefusal(candidate);
			continue;
		}
		if (win32 && candidate === bare && isUntrustedProjectPath(bare)) {
			const sibling = pathextSibling(dir, tool);
			if (sibling) recordProjectCommandRefusal(sibling);
			continue;
		}
		admitted.push(candidate);
	}
	return admitted;
}

/** A file in `dir` named `<tool>` or `<tool>.<anything>`, case-insensitively. */
function pathextSibling(dir: string, tool: string): string | undefined {
	const wanted = tool.toLowerCase();
	try {
		const name = readdirSync(dir).find((entry) => {
			const lower = entry.toLowerCase();
			return lower === wanted || lower.startsWith(`${wanted}.`);
		});
		return name === undefined ? undefined : path.join(dir, name);
	} catch {
		// none: a missing or unreadable dir has no sibling to name; the
		// candidate is withheld by the caller whatever this returns.
		return undefined;
	}
}

/**
 * Canonical-bin discovery (#241): a runtime-managed server can be installed yet
 * absent from the shell PATH — the toolchain drops it in a well-known dir the
 * user's PATH often omits (fresh installs, Windows, non-login shells). Returning
 * the bare command FIRST keeps PATH authoritative when it resolves; the explicit
 * dir paths are the fallback (and the post-`go install` retry target).
 *
 * Go: `$GOPATH/bin` (first GOPATH entry) or `~/go/bin` — where `go install` lands.
 */
export function goBinCandidates(tool: string): string[] {
	const gopath =
		process.env.GOPATH?.split(path.delimiter)[0] ||
		path.join(os.homedir(), "go");
	return [tool, ...binExeVariants(path.join(gopath, "bin"), tool)];
}

/** Rust: `$CARGO_HOME/bin` or `~/.cargo/bin` — cargo/rustup binaries + proxies. */
export function cargoBinCandidates(tool: string): string[] {
	const cargoHome = process.env.CARGO_HOME || path.join(os.homedir(), ".cargo");
	return [tool, ...binExeVariants(path.join(cargoHome, "bin"), tool)];
}

/**
 * Try to install a gem to the pi-lens bin dir. Resolves true if the install succeeded.
 */
export async function tryGemInstall(gem: string): Promise<boolean> {
	const { join } = await import("node:path");
	const binDir = join(getGlobalPiLensDir(), "bin");
	const { mkdir } = await import("node:fs/promises");
	await mkdir(binDir, { recursive: true });

	const result = await safeSpawnAsync(
		"gem",
		["install", gem, "--bindir", binDir, "--no-document"],
		{ timeout: 180000, ignoreAmbientSignal: true },
	);
	const ok = !result.error && result.status === 0;
	// Add binDir to PATH so subsequent lookups find the installed gem
	if (ok) {
		const sep = process.platform === "win32" ? ";" : ":";
		if (!process.env.PATH?.includes(binDir)) {
			process.env.PATH = `${binDir}${sep}${process.env.PATH ?? ""}`;
		}
	}
	return ok;
}

/**
 * Build an {@link LSPServerInfo} for a language server that ships as a
 * self-contained native TREE BUNDLE (single archive, `bin/<binary>` inside,
 * no external runtime — clangd #241, lua-language-server #564, and the
 * kotlin-language-server/elixir-ls follow-on #565). Extracted once both
 * `CppServer` and `LuaServer` turned out to be a near-verbatim structural
 * copy of each other (same `resolveAndLaunchTreeBinary` call shape) —
 * flagged by SonarCloud's new-code duplication gate on PR #567 — so a third
 * and fourth server of this shape (#565) can call this instead of
 * copy-pasting a `spawn` again. Each server's own "why archive-tree, why
 * stripComponents differs, etc." explanation stays as a comment at its own
 * call site below, since that reasoning is genuinely per-server.
 */
export function createTreeBinaryServer(spec: {
	id: string;
	name: string;
	extensions: readonly string[];
	root: RootFunction;
	/** PATH candidate + managed bundle tool id, e.g. "clangd", "lua-language-server". */
	binaryName: string;
	/** Path to the executable inside the extracted bundle, e.g. "bin/clangd". */
	binRelPath: string;
	args?: string[];
	/** Idle-eviction policy override; defaults to `unmeasured` (resident). */
	idleEviction?: "transparent" | "resident" | "unmeasured";
}): LSPServerInfo {
	return {
		orphanProcess: {
			names: [spec.binaryName],
			images: [`${spec.binaryName}.exe`],
		},
		id: spec.id,
		name: spec.name,
		extensions: spec.extensions,
		idleEviction: spec.idleEviction ?? "unmeasured",
		// The spec declares no role, so the factory applies the stated default
		// (#1488) — see `createInteractiveServer`.
		role: DEFAULT_LSP_SERVER_ROLE,
		root: spec.root,
		spawn(root, options) {
			return resolveAndLaunchTreeBinary(
				{
					candidates: [spec.binaryName],
					bundleToolId: spec.binaryName,
					binRelPath: spec.binRelPath,
					cwd: root,
					args: spec.args ?? [],
				},
				options?.allowInstall,
			);
		},
	};
}
