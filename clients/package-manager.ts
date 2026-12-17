/**
 * Node.js package-manager resolution and command building.
 *
 * Single source of truth for "which package manager should we use here, and how
 * do we spell each command (run script / install / exec / global bin) for it".
 * Supports npm, pnpm, yarn and bun so pi-lens works on whatever manager the
 * machine actually ships.
 *
 * Resolution order (see `resolveNodePackageManager`):
 *   1. What the project declares — lockfile, then the corepack `packageManager`
 *      field — *if that manager is actually installed*.
 *   2. Otherwise the first installed manager in `PREFERENCE` (npm first for
 *      maximum compatibility, bun last).
 *   3. `npm` as a final fallback so callers always get a usable value.
 */

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { resolve as resolvePath } from "node:path";
import { readProjectJson } from "./json-cache-read.js";
import {
	type AvailabilityLatch,
	classifyFinderFailure,
	createAvailabilityLatch,
	isTransientDecision,
	logAvailabilityDecision,
	startHostStallSampler,
} from "./dispatch/runners/utils/availability-policy.js";
import { safeSpawnAsync, trustScopedEnvironment } from "./safe-spawn.js";
import { probeToolAsync } from "./tool-probe.js";
import { createAvailabilityProbeFlight } from "./availability-probe-flight.js";
import {
	createGenerationSource,
	type GenerationHandle,
} from "./generation-guard.js";
import {
	isAtOrAboveHomeDir,
	isUnderDir,
	realpathOrResolve,
	walkUpDirs,
} from "./path-utils.js";
import { getProjectTrustState } from "./project-trust.js";
import {
	NODE_MODULES_BIN_DIRS,
	isUntrustedProjectPath,
	projectLocalBinDirs,
	projectSearchJudge,
	recordProjectCommandRefusal,
	sessionRepositoryJudge,
	trustedProjectRoot,
	withUnadmittedRootSpawns,
	unadmittedSpawnRoot,
} from "./session-repository.js";
import { recordDegradationOnce } from "./degradation-ledger.js";
import { logExtension } from "./extension-log.js";
import { registerBackgroundWriteDrain } from "./background-write-drains.js";
import { withDeadline } from "./deadline-utils.js";

// The project-local bin layouts moved to `session-repository.ts` (#4530),
// which the spawn seam can import; existing importers keep this seam.
export {
	NODE_MODULES_BIN_DIRS,
	PROJECT_BIN_DIR_WINDOWS_EXT,
	PROJECT_LOCAL_BIN_DIRS,
	VENDOR_BIN_DIRS,
	VENV_BIN_DIRS,
} from "./session-repository.js";

export type NodePackageManager = "npm" | "pnpm" | "yarn" | "bun";

/**
 * Fallback preference when nothing is declared (or the declared manager is
 * missing). npm first for maximum compatibility; bun last. A project lockfile
 * always overrides this order.
 */
const PREFERENCE: readonly NodePackageManager[] = [
	"npm",
	"pnpm",
	"yarn",
	"bun",
];

const packageManagerProbeFlights =
	createAvailabilityProbeFlight<
		Awaited<ReturnType<typeof probeAvailability>>
	>();

function onWindows(): boolean {
	return process.platform === "win32";
}

function isNodePackageManager(value: string): value is NodePackageManager {
	return (
		value === "npm" || value === "pnpm" || value === "yarn" || value === "bun"
	);
}

// ============================================================================
// DETECTION
// ============================================================================

/**
 * Detect the package manager a Node.js project declares, without checking
 * whether it is installed. Lockfiles win over the corepack `packageManager`
 * field. Returns `undefined` when the project makes no declaration.
 */
export function detectNodePackageManager(
	targetPath: string,
): NodePackageManager | undefined {
	if (
		fs.existsSync(path.join(targetPath, "bun.lockb")) ||
		fs.existsSync(path.join(targetPath, "bun.lock"))
	) {
		return "bun";
	}
	if (fs.existsSync(path.join(targetPath, "pnpm-lock.yaml"))) {
		return "pnpm";
	}
	if (fs.existsSync(path.join(targetPath, "yarn.lock"))) {
		return "yarn";
	}
	if (fs.existsSync(path.join(targetPath, "package-lock.json"))) {
		return "npm";
	}
	return readPackageManagerField(targetPath);
}

/** Read the corepack `"packageManager": "pnpm@8.15.0"` field from package.json. */
function readPackageManagerField(
	targetPath: string,
): NodePackageManager | undefined {
	const pkg = readProjectJson<{ packageManager?: unknown } | null>(
		path.join(targetPath, "package.json"),
	);
	if (pkg.kind !== "ok") return undefined;
	const field = pkg.value?.packageManager;
	if (typeof field !== "string") return undefined;
	const name = field.split("@")[0].trim().toLowerCase();
	return isNodePackageManager(name) ? name : undefined;
}

// ============================================================================
// AVAILABILITY (cached per process; reset in tests)
// ============================================================================

/**
 * Budget for the `where`/`which <pm>` probe. Matches the previous
 * `isCommandAvailableAsync` default so the observable timing is unchanged.
 */
const PROBE_TIMEOUT_MS = 5_000;

/**
 * A timed-out probe used to be memoized as a permanent `false` — the process
 * would silently downgrade a declared pnpm/yarn manager to npm for its whole
 * life. The blast radius was internal: this resolver only serves installs
 * into pi-lens's own managed tools directory and `pilens_rebuild` on a
 * pi-lens source checkout, never a user project's lockfile (#1496). Each
 * manager now sits behind the shared transient-aware latch (#1467/#1476):
 * only a genuine absence (`where`/`which` ran and exited non-zero) latches; a
 * finder that cannot spawn, ENOENT included, and a timeout, abort or host
 * stall expire on a cooldown and are re-probed.
 */
type LatchSlot = { scope: string; latch: AvailabilityLatch; flight: string };

const availabilityLatches = new Map<NodePackageManager, LatchSlot>();
let latchGeneration = 0;

// Each latch owns its flight key: a probe records its outcome on one latch,
// so only callers reading that latch may join it (#5782 r6). Another scope
// can replace the slot mid-flight; the returning scope then gets a fresh
// latch and must run its own probe rather than join one it cannot read.
function getLatch(pm: NodePackageManager, scope: string): LatchSlot {
	let entry = availabilityLatches.get(pm);
	if (!entry || entry.scope !== scope) {
		latchGeneration += 1;
		entry = {
			scope,
			latch: createAvailabilityLatch(),
			flight: `package-manager:${pm}:${latchGeneration}`,
		};
		availabilityLatches.set(pm, entry);
	}
	return entry;
}

// A bounded per-manager slot holds only evidence from this execution context.
function probeScope(env: NodeJS.ProcessEnv): string {
	return JSON.stringify([
		getProjectTrustState(),
		unadmittedSpawnRoot(),
		process.cwd(),
		env,
	]);
}

async function probeAvailability(
	pm: NodePackageManager,
	env: NodeJS.ProcessEnv,
	latch: AvailabilityLatch,
): Promise<boolean> {
	const startedAt = Date.now();
	const finder = onWindows() ? "where" : "which";
	const sampler = startHostStallSampler();
	let result: Awaited<ReturnType<typeof safeSpawnAsync>>;
	let hostStallMs: number;
	try {
		result = await probeToolAsync(finder, [pm], {
			timeout: PROBE_TIMEOUT_MS,
			env,
		});
	} finally {
		hostStallMs = sampler.stop();
	}
	const elapsedMs = Date.now() - startedAt;

	if (result.status === 0 && !result.error) {
		latch.noteAvailable();
		logAvailabilityDecision({
			tool: pm,
			verdict: "available",
			outcome: "success",
			cause: "ok",
			elapsedMs,
			latched: true,
			hostStallMs,
			budgetMs: PROBE_TIMEOUT_MS,
			classifiedBy: "probe",
		});
		return true;
	}

	const { outcome, cause, evidence, forced } = classifyFinderFailure(result, {
		hostStallMs,
	});
	const retryAfterMs = latch.noteUnavailable(outcome, cause);
	logAvailabilityDecision({
		tool: pm,
		verdict: "unavailable",
		outcome,
		cause,
		elapsedMs,
		latched: outcome !== "transient",
		hostStallMs,
		...(retryAfterMs > 0 && { retryAfterMs }),
		budgetMs: PROBE_TIMEOUT_MS,
		classifiedBy: forced ? "caller" : "probe",
		evidence,
	});
	return false;
}

/**
 * Resolve whether `pm` is available. `onTransient`, when given, fires
 * whenever the resolved `false` came from a probe that never got a fair
 * hearing (a stall, an abort, a host-level failure classified `transient` by
 * `classifyProbeFailure`) rather than a genuine absence — including when that
 * verdict is served from the latch's own cooldown-bounded memo, not just on a
 * fresh probe (#1585).
 *
 * Before this, the return type was a bare boolean: a caller like
 * `allAvailableGlobalBinDirs` could not tell "pnpm isn't installed" from
 * "the `where pnpm` probe stalled", so a transient miss silently dropped
 * pnpm's global bin dir with no way to flag the result as provisional —
 * exactly the boolean-collapse `getToolPath`'s `onTransient` plumbing (#1569)
 * was built to avoid, one layer up.
 */
function isAvailable(
	pm: NodePackageManager,
	onTransient?: () => void,
	env: NodeJS.ProcessEnv = trustScopedEnvironment(process.env),
): Promise<boolean> {
	const { latch, flight } = getLatch(pm, probeScope(env));

	const reportIfTransient = (result: boolean): boolean => {
		if (!result && isTransientDecision({ outcome: latch.getOutcome() })) {
			onTransient?.();
		}
		return result;
	};

	const memo = latch.read();
	if (memo !== null) return Promise.resolve(reportIfTransient(memo));

	// A verdict can now expire, so concurrent callers arriving just after a
	// cooldown must share ONE probe rather than each spawning their own.
	const shared = packageManagerProbeFlights.run(flight, () =>
		probeAvailability(pm, env, latch),
	);
	return shared.promise.then(reportIfTransient);
}

/**
 * Clear the process-wide availability cache: pnpm/yarn/bun/npm each sit
 * behind their own module-local `AvailabilityLatch` in `availabilityLatches`,
 * so `resetDispatchAvailabilityState`'s generation counter (the mechanism
 * most dispatch runners inherit) never reaches them — the same shape as
 * psscriptanalyzer's (#1490) and zizmor's (#1535) module-local latches.
 * Without this wired into `session_start`, a genuine "pnpm is missing"
 * verdict from one session stayed latched into the next: install pnpm mid
 * day, start a fresh session, pi-lens still reports it missing until a
 * process restart (#1653). Called from `handleSessionStart`'s per-session
 * reset block beside `resetZizmorTokenAvailability()` /
 * `resetPsScriptAnalyzerAvailability()`; also used directly by tests. Also
 * clears `globalBinDirCache`, whose memo lifetime rides the same reset — it
 * must not outlive the availability verdicts it was derived from (#1602).
 */
export function _resetPackageManagerCache(): void {
	packageManagerCacheGeneration.bump();
	availabilityLatches.clear();
	packageManagerProbeFlights.clear();
	globalBinDirCache.clear();
	globalBinDirProbeFlights.clear();
}

// ============================================================================
// RESOLUTION
// ============================================================================

/**
 * Resolve which package manager to use for `cwd`: the project's declared manager
 * if installed, otherwise the first installed manager in `PREFERENCE`, otherwise
 * `npm`.
 */
export async function resolveNodePackageManager(
	cwd: string = process.cwd(),
): Promise<NodePackageManager> {
	const declared = detectNodePackageManager(cwd);
	if (declared && (await isAvailable(declared))) {
		return declared;
	}
	for (const pm of PREFERENCE) {
		if (await isAvailable(pm)) return pm;
	}
	return "npm";
}

// ============================================================================
// COMMAND BUILDERS
// ============================================================================

/** Platform-specific executable name (`.cmd`/`.exe` on Windows). */
export function pmBinary(pm: NodePackageManager): string {
	if (!onWindows()) return pm;
	return pm === "bun" ? "bun.exe" : `${pm}.cmd`;
}

/** Args to run a package.json script — `run <script>` works for all managers. */
export function runScriptArgs(script: string): string[] {
	return ["run", script];
}

export interface InstallOptions {
	/** Skip lifecycle scripts (`--ignore-scripts`). */
	ignoreScripts?: boolean;
	/** npm-only escape hatch for peer-dep conflicts (`--legacy-peer-deps`). */
	legacyPeerDeps?: boolean;
}

/**
 * Args to install a single package. npm uses `install`; pnpm/yarn/bun use `add`.
 * `--legacy-peer-deps` is npm-only and silently dropped for other managers.
 */
export function installArgs(
	pm: NodePackageManager,
	pkg: string,
	options: InstallOptions = {},
): string[] {
	const args = [pm === "npm" ? "install" : "add"];
	if (options.ignoreScripts) args.push("--ignore-scripts");
	if (options.legacyPeerDeps && pm === "npm") args.push("--legacy-peer-deps");
	args.push(pkg);
	return args;
}

/**
 * Args to re-resolve an already-declared dependency to the newest version its
 * recorded range still permits. npm/pnpm/bun spell this `update`; yarn classic
 * spells it `upgrade`.
 *
 * This is the command that repairs a dependency frozen by its own lockfile.
 * `installArgs` re-runs the install, and a lockfile entry that already
 * satisfies the range makes that a no-op: pi-lens's managed tools tree stayed
 * on the version written at first install for the life of the machine even
 * though the declared caret range permitted 28 newer minors (#1730).
 */
export function updateArgs(
	pm: NodePackageManager,
	pkg: string,
	options: Pick<InstallOptions, "ignoreScripts"> = {},
): string[] {
	const args = [pm === "yarn" ? "upgrade" : "update"];
	if (options.ignoreScripts) args.push("--ignore-scripts");
	args.push(pkg);
	return args;
}

// ============================================================================
// GLOBAL BIN DISCOVERY
// ============================================================================

/**
 * Per-manager global bin dir, memoized for the process (cleared alongside
 * `availabilityLatches` in `_resetPackageManagerCache`). Only a SUCCESSFUL
 * lookup is cached: a spawn failure here is evidence about this call, not
 * about the manager (the manager already passed `isAvailable`'s own probe),
 * so it must not latch an empty result the way a genuine absence would. The
 * generation guard owns post-await cache publication, so a probe crossing
 * a session reset cannot repopulate the fresh memo. Reset clears the flight
 * map separately, so later callers cannot share the pre-reset probe.
 */
const globalBinDirCache = new Map<string, { scope: string; dirs: string[] }>();
const packageManagerCacheGeneration = createGenerationSource(
	"package-manager-global-bin",
);
const globalBinDirProbeFlights = createAvailabilityProbeFlight<string[]>();

/** Directories where a given manager installs global binaries. */
async function globalBinDirsFor(
	pm: NodePackageManager,
	env: NodeJS.ProcessEnv,
): Promise<string[]> {
	// #5689: fixed per-manager slots retain only answers from the same trust,
	// refused root, cwd, and environment. Capture that scope before awaiting;
	// a prime under another root cannot authorize a later caller (shape 58).
	const scoped = getProjectTrustState() !== "trusted";
	const key = `${scoped ? "scoped" : "trusted"}:${pm}`;
	const scope = probeScope(env);
	const cached = globalBinDirCache.get(key);
	if (cached?.scope === scope) return cached.dirs;
	const generation = packageManagerCacheGeneration.capture();

	// Concurrent callers (dispatch runs several tools per edit) must share ONE
	// probe rather than each spawning their own `npm config get prefix` (#1602).
	const shared = globalBinDirProbeFlights.run(`${key}:${scope}`, () =>
		probeGlobalBinDirs(pm, key, generation, env),
	);
	return shared.promise;
}

async function probeGlobalBinDirs(
	pm: NodePackageManager,
	key: string,
	generation: GenerationHandle,
	env: NodeJS.ProcessEnv,
): Promise<string[]> {
	const scope = probeScope(env);
	if (pm === "bun") {
		// bun has no per-call query cost — the global bin dir is deterministic.
		const base = process.env.BUN_INSTALL || path.join(os.homedir(), ".bun");
		const dirs = [path.join(base, "bin")];
		generation.guardedWrite(key, () => {
			globalBinDirCache.set(key, { scope, dirs });
		});
		return dirs;
	}

	const query =
		pm === "npm"
			? ["config", "get", "prefix"]
			: pm === "pnpm"
				? ["bin", "-g"]
				: ["global", "bin"]; // yarn
	// #4530 and #5632: the managers read project configuration (`.npmrc`,
	// `.yarnrc`) and create their bin dir relative to their cwd, so the query
	// always runs from HOME, whatever the trust. Trust decides what else is
	// read, not where the query runs: a trusted session got a `${HOME}` tree in
	// the repository from a relative PNPM_HOME.
	const res = await safeSpawnAsync(pmBinary(pm), query, {
		timeout: 5000,
		cwd: os.homedir(),
		env,
	});
	if (res.status !== 0 || res.error) return [];
	const out = res.stdout.trim();
	if (!out) return [];

	// npm reports a prefix; binaries live in `<prefix>/bin` on Unix, `<prefix>`
	// on Windows. pnpm/yarn already print the bin dir directly.
	const dirs =
		pm === "npm" ? [onWindows() ? out : path.join(out, "bin")] : [out];
	generation.guardedWrite(key, () => {
		globalBinDirCache.set(key, { scope, dirs });
	});
	return dirs;
}

/**
 * Global bin directories for every installed manager, deduped. Used to locate a
 * globally-installed tool binary when PATH is stale (e.g. right after an
 * `install -g`) or when the tool was installed via a non-npm manager.
 *
 * `onTransient`, when given, fires once per manager whose `isAvailable` probe
 * was transient (stalled/unspawnable, not a genuine absence) — the boolean
 * `allAvailableGlobalBinDirs` returns can't itself distinguish "not
 * installed" from "couldn't tell", so a caller that persists this result
 * needs the callback to know the answer may be incomplete (#1585).
 */
export async function allAvailableGlobalBinDirs(
	onTransient?: () => void,
	root: string = process.cwd(),
): Promise<string[]> {
	const refusedRoot = refusedRootFor(root);
	if (refusedRoot !== undefined && unadmittedSpawnRoot() === undefined) {
		return withUnadmittedRootSpawns(refusedRoot, () =>
			allAvailableGlobalBinDirs(onTransient, root),
		);
	}
	const scopedEnv = trustScopedEnvironment(
		process.env,
		process.cwd(),
		refusedRoot === undefined ? undefined : projectSearchJudge(refusedRoot),
	);
	// safeSpawn merges ambient env underneath overrides. Preserve a deleted
	// PATH as an explicit undefined override, including Windows key spellings.
	const env = Object.fromEntries(
		Object.keys(process.env).map((key) => [key, scopedEnv[key]]),
	);
	// One lookup per manager, side by side (#6122): each is a spawned child
	// (`where`, then `npm config get prefix` or `yarn global bin`), measured at
	// 0.2 to 5 s apiece on windows-latest through cmd.exe, so run in turn the
	// prime cost 3.7 to 9.8 s alone and outran the harness's 10 s drain under
	// load. The answer keeps PREFERENCE order, and so does `dirs`.
	const perManager = await Promise.all(
		PREFERENCE.map(async (pm) =>
			(await isAvailable(pm, onTransient, env))
				? await globalBinDirsFor(pm, env)
				: [],
		),
	);
	const dirs: string[] = [];
	const seen = new Set<string>();
	for (const found of perManager) {
		for (const dir of found) {
			// #5632 F1: a relative answer resolves against HOME, the cwd the query
			// ran from, not against the session cwd.
			const normalized = path.resolve(os.homedir(), dir);
			if (seen.has(normalized)) continue;
			seen.add(normalized);
			dirs.push(normalized);
		}
	}
	return dirs;
}

/**
 * The root a global lookup for `root` refuses: launch's unadmitted root when
 * this context runs inside one, else `root` unless pi trusts the project.
 */
function refusedRootFor(root: string): string | undefined {
	return (
		unadmittedSpawnRoot() ??
		(getProjectTrustState() === "trusted" ? undefined : root)
	);
}

/**
 * Start the global-bin-dir lookup without waiting for it (#5261).
 *
 * The lookup spawns `which <pm>` and `npm config get prefix` (about 0.35 s when
 * the event loop is busy), and the first dispatch of a session that reaches the
 * global rung of tool resolution paid all of it on its critical path. The
 * result is memoized per session by {@link allAvailableGlobalBinDirs}, so
 * starting it at `session_start`, after the session reset has cleared the memo,
 * turns that wait into a join on a lookup already under way or finished. The
 * lookup is the same single flight the dispatch would have started: no second
 * spawn, no new cache, and nothing here changes what a tool resolves to.
 */
export function primeGlobalBinDirs(): void {
	primesRunning += 1;
	const flight = allAvailableGlobalBinDirs()
		.then(
			() => undefined,
			() => {
				// none: a head start only. A failed probe is not memoized, so the first
				// consumer runs its own lookup and sees the failure itself.
			},
		)
		.finally(() => {
			primesRunning -= 1;
		});
	primesSettled = Promise.all([primesSettled, flight]).then(() => undefined);
}

/**
 * The primes still running in this evaluation of the module, and a promise that
 * settles once every prime started so far has. Neither is cleared by
 * `_resetPackageManagerCache`: a reset drops the memo, not the child the prime
 * already spawned, and that child's resource row is a write a fixture can
 * outlive (see {@link settlePrimedGlobalBinDirsForTests}).
 */
let primesRunning = 0;
let primesSettled: Promise<void> = Promise.resolve();

/** Longest {@link settlePrimedGlobalBinDirsForTests} waits for a prime. */
const PRIME_SETTLE_BOUND_MS = 10_000;

/**
 * Test-only strict drain for the fire-and-forget prime. Every `safeSpawnAsync`
 * the prime makes logs a `spawn_resource_usage` row when its child ends; a
 * tier-2 session's `session_start` starts the prime in the loaded extension
 * copy, which a test's own import cannot reach, so a fixture removed right
 * after `dispose()` got its home re-created by that row (the NDJSON writer
 * re-creates a missing directory) and `tmp-fixture-hygiene` read it as a leak.
 * Settled only when no prime is left; otherwise it names what remains. No
 * `await`: this module is a one-hop helper of the `session_start` handler, and
 * `tests/config/hook-await-bounds.test.ts` pins its unbounded awaits.
 */
function settlePrimedGlobalBinDirsForTests(): Promise<string | undefined> {
	return withDeadline(primesSettled, {
		ms: PRIME_SETTLE_BOUND_MS,
		onTimeout: "undefined",
	}).then(() =>
		primesRunning > 0
			? "global-bin-dir prime still running after the bounded wait"
			: undefined,
	);
}

// The prime runs in whichever copy of this module `session_start` loaded; the
// tier-2 harness joins every copy's prime through the registry
// (`clients/background-write-drains.ts`).
registerBackgroundWriteDrain(
	settlePrimedGlobalBinDirsForTests,
	() => primesRunning > 0,
);

/**
 * Locate a globally-installed tool binary across every installed manager's
 * global bin dir (npm/pnpm/yarn/bun) by direct file lookup — no spawn, no PATH
 * reliance. Returns the full path, or `undefined` if not found.
 *
 * This is the manager-agnostic replacement for a bare `<tool> --version` PATH
 * probe: it finds tools installed via `pnpm add -g` / `bun add -g` (whose bin
 * dirs are often not on PATH) and survives the PATH-cache staleness that follows
 * an `install -g`. On Windows it checks the `.cmd` shim, then `.exe`, then the
 * bare name; on Unix just the bare name.
 */
export async function findGlobalBinary(
	command: string,
	windowsExt = ".cmd",
	root: string = process.cwd(),
): Promise<string | undefined> {
	const candidates = onWindows()
		? [`${command}${windowsExt}`, `${command}.exe`, command]
		: [command];
	const refusedRoot = refusedRootFor(root);
	const inRefusedRoot =
		refusedRoot === undefined ? undefined : projectSearchJudge(refusedRoot);
	try {
		for (const binDir of await allAvailableGlobalBinDirs(undefined, root)) {
			for (const name of candidates) {
				const full = path.join(binDir, name);
				if (!fs.existsSync(full)) continue;
				// #4530: a global bin dir can hold a link into the project (an
				// `npm link`ed tool), and the spawn follows it. The target is
				// what runs, so the target is what the trust judgment reads.
				// #5782 R5: the refused root is judged the same way, by the
				// target's real directory, as the spawn seam judges a lookup.
				if (
					isUntrustedProjectPath(full) ||
					inRefusedRoot?.(path.dirname(realpathOrResolve(full))) === true
				) {
					recordProjectCommandRefusal(full);
					continue;
				}
				return full;
			}
		}
	} catch {
		// Manager probes can fail (missing binary, spawn error) — treat as "not
		// found" so callers fall through to their next resolution step.
	}
	return undefined;
}

/** A local candidate was present, but pi's trust policy refused its use. */
export interface LocalBinTrustRefusal {
	readonly kind: "refused-by-trust";
	readonly tool: string;
	readonly root: string;
	readonly trust: "untrusted" | "unknown";
}

export type LocalBinLookup = string | LocalBinTrustRefusal;

export function isLocalBinTrustRefusal(
	value: LocalBinLookup | undefined,
): value is LocalBinTrustRefusal {
	return (
		typeof value === "object" &&
		value !== null &&
		value.kind === "refused-by-trust"
	);
}

export function localBinPath(
	value: LocalBinLookup | undefined,
): string | undefined {
	return typeof value === "string" ? value : undefined;
}

function refuseLocalBin(tool: string, root: string): LocalBinTrustRefusal {
	const trust = getProjectTrustState() as "untrusted" | "unknown";
	const resolvedRoot = resolvePath(root);
	const subject = `project-local-binary:${resolvedRoot}:${tool}`;
	if (
		recordDegradationOnce({
			kind: "trust-refusal",
			subject,
			reason: `project-local binary refused: pi project trust is ${trust}`,
		})
	) {
		logExtension({
			subsystem: "project-trust",
			level: "warn",
			message:
				"project-local binary refused: mark the project trusted in pi or upgrade pi",
			metadata: { tool, root: resolvedRoot, trust },
		});
	}
	return { kind: "refused-by-trust", tool, root: resolvedRoot, trust };
}

/** Keep trust classification beside the resolver's canonical directory set. */
export function isProjectLocalBinPath(
	resolvedCommand: string,
	cwd: string,
): boolean {
	for (const binDir of projectLocalBinDirs(cwd)) {
		if (isUnderDir(resolvedCommand, binDir)) return true;
	}
	return false;
}

/**
 * #4515: whether a bare name this process spawns (its PATH, pi's cwd) can
 * resolve into the project at `cwd`, by {@link projectSearchJudge}. #5674: an
 * entry the spawn seam already strips from every start (#4530: an absolute
 * entry in the session repository, under pi trust other than `trusted`) does
 * not count. Relative and empty entries always count: they follow each
 * spawn's cwd. Each judge is built once per scan (#5678 verify V2).
 */
export function commandSearchReachesProject(cwd: string): boolean {
	const reaches = projectSearchJudge(cwd);
	const stripped =
		getProjectTrustState() === "trusted" ? undefined : sessionRepositoryJudge();
	return (process.env.PATH ?? "")
		.split(path.delimiter)
		.some(
			(entry) =>
				reaches(entry) &&
				!(path.isAbsolute(entry) && stripped?.(entry) === true),
		);
}

/** Tuning for {@link findLocalBinUpwards}. */
export interface LocalBinWalkOptions {
	/**
	 * Extension tried BEFORE the bare name on Windows. Default `.cmd`. An
	 * EMPTY string means the caller already spelled every name it wants, in an
	 * order this option cannot express — without that case the bare name would
	 * be probed twice and reported twice.
	 */
	readonly windowsExt?: string;
	/**
	 * The launcher extension a bin dir holds on Windows, keyed by the dir as
	 * listed in `binDirs` (`PROJECT_BIN_DIR_WINDOWS_EXT`). A mapped dir tries its
	 * own extension first, then `windowsExt`; an unmapped dir tries `windowsExt`
	 * alone. Absent, every dir takes `windowsExt` (#5410 S1 F2).
	 */
	readonly binDirWindowsExt?: Readonly<Record<string, string>> | undefined;
	/** HOME ceiling; injectable so tests never touch the real home. */
	readonly homeDir?: string;
	/**
	 * Project-relative directories that hold the bin, most-preferred first.
	 * Default {@link NODE_MODULES_BIN_DIRS}; {@link VENDOR_BIN_DIRS} (Composer)
	 * and {@link VENV_BIN_DIRS} (Python) are the other two shapes in the repo.
	 */
	readonly binDirs?: readonly string[];
	/**
	 * Whether to expand `windowsExt` into the candidate names. Defaults to a
	 * LIVE `process.platform` read (never a module-load constant, shape 30).
	 * Injectable so the ubuntu Unit tests lane can exercise the Windows
	 * candidate ORDER — which only exists when there are two names — instead of
	 * leaving it to a dev box (#2544 review F4).
	 */
	readonly isWindows?: boolean;
	/**
	 * Whether the HOME ceiling applies to this walk. Default `true` — the
	 * ceiling is the right default for every PROJECT-tree resolution (#2514).
	 *
	 * `false` is for pi-lens's OWN install directory, never a project cwd. Its
	 * only caller, the ast-grep sweep, went with #5345, so no production call
	 * passes `false` now. `pi install npm:pi-lens` installs into the HOME-level
	 * manifest
	 * (`~/package.json` → `~/node_modules/pi-lens`), so the bundled
	 * `@ast-grep/cli` shim can sit AT `~/node_modules/.bin/ast-grep` — a
	 * directory the ceiling exists precisely to stop at. The ceiling is a
	 * project-tree policy ("a bin found at or above HOME can never be THIS
	 * PROJECT's own dependency"); it says nothing about where pi-lens's own
	 * install tree is allowed to live, so this walk is exempt (#2544 round 4
	 * F1).
	 */
	readonly ceiling?: boolean;
}

/**
 * THE project-local tool-bin walk: yields every `<binDir>/<tool>` that exists
 * in `startDir` or one of its ancestors, nearest first, stopping at the HOME
 * ceiling (never the fs root — see below).
 *
 * A generator on purpose: {@link findLocalBinUpwards} takes the first match and
 * the walk suspends there, so no ancestor above the hit is ever stat'd, which
 * is what a per-edit resolver needs.
 * `ceiling: false` opts a walk out of the HOME stop entirely (own-install
 * trees only, see {@link LocalBinWalkOptions.ceiling}). For the session's
 * repository the walk also stops at the trusted project root
 * ({@link trustedProjectRoot}),
 * and {@link findLocalBinsAt} / {@link findLocalBinAt} below are the same walk
 * for callers that want every tool's match in the nearest directory
 * (`createVenvFinder`, vulture's `venvCandidates`).
 *
 * `tools` is a LIST and the preference order is per-directory: all of a
 * directory's candidates, in `tools` order, before the parent directory is
 * looked at.
 *
 * `binDirs` makes this the ONLY such walker in the repo. Before #2544 there
 * were SIX copies of this loop — `formatters.ts`'s `findInNodeModules` /
 * `findInVendorBin` / `findInVenv`, `oxlint.ts`'s `resolveLocalVp`,
 * `runner-helpers.ts`'s `findNodeBinRoots` and `resolveVendorToolCommand` —
 * and they had drifted apart: only this one resolved a relative `startDir`,
 * only this one had the #2514 HOME ceiling, and `vp` was resolved with
 * OPPOSITE ceiling policies depending on whether `formatters.ts` or `oxlint.ts`
 * asked (#2544 review F1). They all delegate here now.
 *
 * Candidate order is EXT-OUTER, DIR-INNER: on Windows every `binDir` is tried
 * with `windowsExt` before any is tried with the bare name, matching what the
 * `.venv/Scripts` walker did before the fold.
 */
/**
 * Every `<dir>/<binDir>/<tool>` that exists, for exactly `dir` — no walk.
 *
 * Candidate order per tool is EXT-OUTER. On Windows, each `binDir` has an
 * extension list: its launcher from `binDirWindowsExt` when the map names it,
 * then `windowsExt`. Duplicates and empty values drop out. Round `r` tries the
 * `r`-th extension of every `binDir`, in `binDirs` order. The bare name comes
 * last, in every `binDir`. A `windowsExt` of `""` does not mean bare name only.
 * An unmapped `binDir` tries the bare name alone, and a mapped `binDir` still
 * tries its own extension. Off Windows, the walk tries bare names only.
 */
function* matchesInDir(
	dir: string,
	tools: readonly string[],
	binDirs: readonly string[],
	windowsExt: string,
	binDirWindowsExt: Readonly<Record<string, string>> | undefined,
	isWindows: boolean,
): Generator<string, undefined> {
	const extsByDir = binDirs.map((binDir) =>
		isWindows
			? [
					...new Set(
						[binDirWindowsExt?.[binDir], windowsExt].flatMap((ext) =>
							ext ? [ext] : [],
						),
					),
				]
			: [],
	);
	const rounds = Math.max(0, ...extsByDir.map((exts) => exts.length));
	for (const tool of tools) {
		const candidates: Array<[binDir: string, name: string]> = [];
		for (let round = 0; round < rounds; round++) {
			for (const [i, binDir] of binDirs.entries()) {
				const ext = extsByDir[i]?.[round];
				if (ext !== undefined) candidates.push([binDir, tool + ext]);
			}
		}
		for (const binDir of binDirs) candidates.push([binDir, tool]);
		for (const [binDir, name] of candidates) {
			const full = path.join(dir, binDir, name);
			if (fs.existsSync(full)) yield full;
		}
	}
}

/**
 * The directories a project-local bin lookup visits, nearest first: `startDir`
 * up to `root` (inclusive) when given, else up to the HOME ceiling (never past
 * the filesystem root). `root` is the trusted project root a lookup never
 * climbs past (#5410 D10); it is judged by containment, so a start reached
 * through a link, or outside `root`, ends the climb instead of skipping it.
 */
function* localBinDirs(
	startDir: string,
	options: { homeDir?: string; ceiling: boolean; root?: string },
): Generator<string, undefined> {
	const { homeDir = os.homedir(), ceiling, root } = options;
	// The ceiling compares real paths (#4911): a HOME or an ancestor spelled
	// through a link is still the home folder. A start whose spelling is its
	// real path has no link in it, so neither has any ancestor the walk yields:
	// each step is then compared as spelled, one realpath for the whole walk
	// instead of one per step (measured 4x at depth 12 on Linux).
	const home = ceiling ? realpathOrResolve(homeDir) : homeDir;
	let startIsReal: boolean | undefined;
	// Spelled by design (#4689 item 6): the resolver climbs the axis its trust
	// classifier (`projectLocalBinDirs`) climbs; see there.
	for (const dir of walkUpDirs(startDir, { spelling: true })) {
		// Tool-resolution walker, not a config lookup (#2514/#2517 policy):
		// escaping the project upward past HOME means STOP, not keep reading. A
		// config-file lookup (`findLocalToolConfig`) keeps climbing past HOME
		// because the underlying tool would find a legitimate global config
		// there too; a `node_modules/.bin` match found at or above HOME can
		// never be THIS project's own installed dependency — it is some
		// unrelated home-level manifest (the pi-extensions bin shim, #2514).
		// Default-on (not opt-in like `findLocalToolConfig`'s `options.homeDir`)
		// because there is no legitimate case for this resolver to hand back a
		// bin from outside the project tree. `ceiling: false` (own-install
		// walk only, #2544 round 4 F1) skips this check entirely.
		// The first step is the start itself.
		startIsReal ??= ceiling && realpathOrResolve(dir) === dir;
		if (
			ceiling &&
			isAtOrAboveHomeDir(startIsReal ? dir : realpathOrResolve(dir), home)
		)
			return;
		// The trusted root is the project: a bin above it is another project's
		// (a sibling's `.venv`, a parent manifest), however trusted pi is.
		if (root !== undefined && !isUnderDir(dir, root)) return;
		yield dir;
	}
}

function* localBinMatches(
	tools: readonly string[],
	startDir: string,
	options: LocalBinWalkOptions,
): Generator<string, undefined> {
	const {
		windowsExt = ".cmd",
		homeDir,
		binDirs = NODE_MODULES_BIN_DIRS,
		binDirWindowsExt,
		isWindows = onWindows(),
		ceiling = true,
	} = options;
	const root = ceiling ? trustedProjectRoot(startDir) : undefined;
	for (const dir of localBinDirs(startDir, {
		...(homeDir !== undefined && { homeDir }),
		ceiling,
		...(root !== undefined && { root }),
	})) {
		yield* matchesInDir(
			dir,
			tools,
			binDirs,
			windowsExt,
			binDirWindowsExt,
			isWindows,
		);
	}
}

/**
 * The nearest project-local `<binDir>/<tool>` at or above `startDir`, or
 * `undefined`. See {@link localBinMatches} for the walk itself.
 *
 * Exported so callers that must NOT pay for global-bin discovery can reuse this
 * walk instead of copying it. `findNodeToolBinary` below adds `findGlobalBinary`,
 * which spawns a probe per package manager; a caller resolving a command on
 * every run (knip, #1721) needs the filesystem half only.
 */
export function findLocalBinUpwards(
	tool: string,
	startDir: string,
	options: LocalBinWalkOptions = {},
): LocalBinLookup | undefined {
	// `.next().value`, not a `for…of` that returns on its first iteration: the
	// latter is a single-iteration loop (SonarCloud S1751, and it reads as one
	// too). The generator is simply left suspended after the first match — it
	// holds no resource that needs closing, which is exactly why the walk above
	// never stats an ancestor beyond the hit.
	const match = localBinMatches([tool], startDir, options).next().value;
	if (match === undefined || options.ceiling === false) return match;
	if (getProjectTrustState() !== "trusted")
		return refuseLocalBin(tool, startDir);
	return match;
}

/**
 * EVERY `<dir>/<binDir>/<tool>` that exists in the nearest directory holding
 * one, walking from `dir` up to the trusted project root (its git checkout
 * root, {@link trustedProjectRoot}) and never past it (#5410 D10): a monorepo
 * package finds its hoisted root venv or `node_modules`, and nothing above the
 * project. A `dir` outside the session's repository has no trusted root, so
 * it is checked exactly, with no climb at all.
 *
 * For the "project's own venv/vendor-bin first" resolvers (`createVenvFinder`,
 * vulture's `venvCandidates`). #2544 round 3 made them unbounded ancestor
 * walks, and round 4 F2 reverted that: an unrelated sibling project's
 * interpreter at `~/code/.venv` outranked PATH for `~/code/app`. The trusted
 * root is the bound that keeps that sibling out. The HOME ceiling is moot: the
 * root sits below HOME. `binDirs`/`windowsExt` stay shared with the walk above
 * so the directory shapes have exactly one spelling.
 */
export function findLocalBinsAt(
	tools: readonly string[],
	dir: string,
	options: Pick<
		LocalBinWalkOptions,
		"windowsExt" | "binDirs" | "binDirWindowsExt" | "isWindows"
	> = {},
): LocalBinLookup[] {
	const {
		windowsExt = ".cmd",
		binDirs = NODE_MODULES_BIN_DIRS,
		binDirWindowsExt,
		isWindows = onWindows(),
	} = options;
	const start = path.resolve(dir);
	const root = trustedProjectRoot(start) ?? start;
	for (const candidate of localBinDirs(start, { ceiling: false, root })) {
		const matches = [
			...matchesInDir(
				candidate,
				tools,
				binDirs,
				windowsExt,
				binDirWindowsExt,
				isWindows,
			),
		];
		if (matches.length === 0) continue;
		return getProjectTrustState() === "trusted"
			? matches
			: [refuseLocalBin(tools.join(","), dir)];
	}
	return [];
}

/** The nearest — i.e. first-listed — `<dir>/<binDir>/<tool>` match, or `undefined`. */
export function findLocalBinAt(
	tool: string,
	dir: string,
	options: Pick<
		LocalBinWalkOptions,
		"windowsExt" | "binDirs" | "binDirWindowsExt" | "isWindows"
	> = {},
): LocalBinLookup | undefined {
	const match = findLocalBinsAt([tool], dir, options)[0];
	return match;
}

/**
 * Locate a Node CLI tool's binary, preferring a local `node_modules/.bin`
 * (walking up from `cwd`) then any installed package manager's global bin dir
 * (npm/pnpm/yarn/bun). Returns the absolute path, or `undefined` so the caller
 * can fall back to its own `npx` invocation.
 *
 * This is the shared "widen the global-bin lookup" step from #375: the client
 * resolvers that previously jumped straight from a local check to `npx <tool>`
 * now find tools installed via `pnpm add -g` / `bun add -g` (off PATH) too,
 * without changing their npx fallback semantics.
 */
export async function findNodeToolBinary(
	tool: string,
	cwd: string,
	windowsExt = ".cmd",
): Promise<string | undefined> {
	return (
		localBinPath(findLocalBinUpwards(tool, cwd, { windowsExt })) ??
		(await findGlobalBinary(tool, windowsExt, cwd))
	);
}
