import * as fs from "node:fs";
import * as path from "node:path";
import { pathToFileURL } from "node:url";
import { gitExecFileSync } from "./git-fixture-env.mjs";
import { scratchHomeEnv } from "./scratch-home-env.mjs";
import { assertFixtureWorkspaceRegistered } from "./lsp-fixture-session-guard.mjs";
import { safeRm } from "./safe-rm.mjs";
import {
	claimScratchDir,
	SCRATCH_DIR_ROOT,
	sweepScratchDirs,
} from "./scratch-dir.mjs";
// #6014 r2: how long `readMeasuredDiagnosticMode` waits for a pull outcome,
// measured on rust-analyzer 1.99.1 (the pull answered 3.0 s after the
// capability read). Ten seconds is the answered-late bound with margin; it is
// spent only by an advertised pull that never sent one.
const PULL_OUTCOME_WAIT_MS = 10_000;
const PULL_OUTCOME_POLL_MS = 250;
const importProjectTrust = (repoRoot) =>
	import(
		pathToFileURL(path.join(repoRoot, "dist", "clients", "project-trust.js"))
			.href
	);

/**
 * #4514 (folds the three inline copies in smoke-tools.mjs, #4261/#4301). The
 * one place a script that drives the built LSP service, or any registry
 * dispatch seam, adopts project trust. These scripts are standalone hosts, not
 * pi: with trust left at "unknown", `launchLSP` refuses every project-local
 * candidate (#4248) and every `executesProjectCode` server (#4269), so the
 * nightly measured `unknown` for ~30 of 54 rows and stayed green. Their copied
 * fixtures represent a trusted project, so the adoption goes through the same
 * host accessor seam pi uses (`adoptProjectTrustFromContext`,
 * clients/project-trust.ts). It adds no pi-lens trust policy and bypasses no
 * gate. `tests/config/lsp-script-trust-census.test.ts` fails a
 * `scripts/*.mjs` that imports `dist/clients/lsp/` without calling this.
 *
 * `adopt` is the test seam smoke-tools.mjs's `deps` already carries; omitted,
 * the built module is imported from `repoRoot/dist`. Call it before the first
 * touch: the latch is process-global, so one call per process is enough.
 */
export async function adoptFixtureProjectTrust({ repoRoot, adopt }) {
	const adoptFn =
		adopt ?? (await importProjectTrust(repoRoot)).adoptProjectTrustFromContext;
	adoptFn({ isProjectTrusted: () => true });
}

/**
 * #4514 acceptance 2. The reason a row that observed nothing was refused by
 * trust, or `undefined` when trust is not the cause. A server that never
 * launched reads exactly like a slow one ("no publish observed", mode
 * "unknown"); that wording hid the missing adoption for six days. Under
 * adopted trust this is always `undefined`, so it fires only when an
 * adoption regresses. Public signal only (`getProjectTrustState`): the
 * launch gate's per-candidate refusal lives in the frozen clients/lsp.
 */
export async function fixtureTrustRefusal(repoRoot) {
	const { getProjectTrustState } = await importProjectTrust(repoRoot);
	const state = getProjectTrustState();
	return state === "trusted" ? undefined : `refused: project trust is ${state}`;
}

/**
 * #6014. The diagnostic mode a measurement may claim for a server, from the
 * client's `getWorkspaceDiagnosticsSupport()`. `mode` reads the advertised
 * `diagnosticProvider`, so a server whose pulls only time out still said
 * `pull` and the matrix row, Tier 1 and `n/a (pull)` with it, rested on the
 * capability. A `pull` claim needs a pull that answered: `failed` (every pull
 * timed out or errored, the verdict came from a push) reads `push-only`, and
 * no pull yet reads `unknown`: the caller keeps the prior row and classifies
 * no push behaviour for it. Undefined when there is no support to read (no
 * client), so the caller's own fallbacks stay in order.
 */
export function measuredDiagnosticMode(support) {
	if (!support) return undefined;
	if (support.mode !== "pull") return support.mode;
	if (support.pullOutcome === "answered") return "pull";
	return support.pullOutcome === "failed" ? "push-only" : "unknown";
}

/**
 * #6014 review r1 F1/F2/F7. The one read of a measured mode, taken AFTER the
 * pull outcome settles. An advertised pull with no outcome yet is not
 * `unknown` for good: rust-analyzer answers its pull seconds after the touch
 * returned (inconclusive, server-loading), so a read taken at the touch read
 * `unknown` on every run and kept its curated row stale. While the advertised
 * mode is `pull` and no pull has answered or failed, the read polls, up to
 * `waitMs`, and then takes what it has (`unknown`). A push server, a failed
 * outcome and a missing client are answered at once. A caller reads this once
 * at the end of its measurement, never after its first touch: a first pull
 * that errors and a second that answers is `pull`, not `push-only` (F7).
 *
 * Returns the claimed mode (`measuredDiagnosticMode`) and the outcome behind
 * it, so a log line can say why a server read push-only or unknown (F5).
 *
 * @param {() => Promise<{ mode: string, pullOutcome?: "answered" | "failed" } | null | undefined>} readSupport
 * @param {{ waitMs?: number, pollMs?: number, sleep?: (ms: number) => Promise<unknown> }} [opts]
 * @returns {Promise<{ mode: string | undefined, pullOutcome: "answered" | "failed" | undefined }>}
 */
export async function readMeasuredDiagnosticMode(readSupport, opts = {}) {
	const {
		waitMs = PULL_OUTCOME_WAIT_MS,
		pollMs = PULL_OUTCOME_POLL_MS,
		sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
	} = opts;
	let support = await readSupport();
	for (
		let waited = 0;
		support?.mode === "pull" &&
		support.pullOutcome === undefined &&
		waited < waitMs;
		waited += pollMs
	) {
		await sleep(pollMs);
		support = await readSupport();
	}
	return {
		mode: measuredDiagnosticMode(support),
		pullOutcome: support?.pullOutcome,
	};
}

/**
 * #6475: the one owner of a layer's workspaces at its end: shut the servers
 * down, wait, then remove. A server whose directory is removed under it can
 * abort (sourcekit-lsp 6.4.4, at its next pull).
 */
export function heldWorkspaces() {
	const held = [];
	return {
		hold(remove) {
			if (remove) held.push(remove);
		},
		async release(service) {
			try {
				await service?.shutdown?.();
			} catch {
				// best-effort teardown; the directories still go
			}
			for (const remove of held.splice(0)) remove();
		},
	};
}

/**
 * #6475: the language servers that died on their own, from the run's latency
 * log. A death after a row was judged shows in no row. The client logs none it
 * asked for itself.
 */
export function unexpectedServerExits(logFile, sinceMs) {
	let text;
	try {
		text = fs.readFileSync(logFile, "utf8");
	} catch {
		return [];
	}
	const exits = [];
	for (const line of text.split("\n")) {
		let entry;
		try {
			entry = JSON.parse(line);
		} catch {
			continue;
		}
		if (entry?.phase !== "lsp_server_unexpected_exit") continue;
		if (Date.parse(entry.ts) < sinceMs) continue;
		const { serverId, exitCode, exitSignal } = entry.metadata ?? {};
		exits.push({ serverId, exitCode, exitSignal, root: entry.filePath });
	}
	return exits;
}

/**
 * How a fixture directory is copied. A local build's `_build` is left behind:
 * dune reads its recorded paths and the server answers from the old tree.
 */
export const FIXTURE_COPY = {
	recursive: true,
	filter: (source) => path.basename(source) !== "_build",
};

/** How far in the past a copied fixture file is dated. */
const FIXTURE_AGE_MS = 60 * 60 * 1000;

/**
 * Date every file of a fixture copy in the past (#6475). A copy is made just
 * before its server starts, inside the slack of production's first look, which
 * then reports the manifest as changed: the rust-borrow sweep re-sent the same
 * bytes and read unconfirmed. A user can meet that too, after a checkout or an
 * install; the rust-borrow `[recheck]` row covers it with a manifest dated now.
 * A file a cell writes afterwards is still new.
 */
export function ageFixtureCopy(dir) {
	const past = new Date(Date.now() - FIXTURE_AGE_MS);
	for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
		const file = path.join(dir, entry.name);
		if (entry.isDirectory()) ageFixtureCopy(file);
		else if (entry.isFile()) fs.utimesSync(file, past, past);
	}
}

/**
 * #2670 (folds #2658). The one "copy fixture → register session root →
 * optional `.pi-lens/lsp.json` disable + reload → optional `git init` →
 * assert registered" bootstrap every LSP dev-harness script needs, shared
 * instead of hand-copied. Before this module, `characterize-lsp.mjs` and
 * `server-capabilities.mjs` carried a byte-identical 23-line block,
 * `probe-clean-signal.mjs` the same shape with two flags read from different
 * local names, `smoke-tools.mjs` its own (order-shifted, `fx.setup`/
 * `fx.lombokJar` interleaved) variant, and `bench-lsp.mjs` (#2658) skipped
 * the unconditional register entirely — the exact #2369/#2655 ordering bug,
 * a fifth time.
 *
 * `initLSPConfig` is caller-supplied rather than imported here: each script
 * loads it from a slightly different `dist/` entry point (some via a
 * top-level `await import()`, smoke-tools.mjs from inside a function), and
 * this module has no opinion on that — see lsp-fixture-session-guard.mjs's
 * own doc comment for the identical reasoning about not importing
 * `initLSPConfig` itself.
 *
 * `disableServers`:
 *   - omitted → falls back to `fx.disableServers` (a fixture's own static
 *     list), matching every caller except bench-lsp.
 *   - an array → an explicit override.
 *   - a function `({ workspace, absFile, fx }) => string[]` → computed AFTER
 *     the workspace exists and is registered but BEFORE anything is
 *     disabled — bench-lsp's shape: it disables whatever
 *     `getServersForFileWithConfig(absFile)` returns that isn't this
 *     fixture's measurement target, which needs a real file path inside a
 *     real (already-copied) workspace to compute.
 *
 * `workspace`, when given, is used as-is instead of a fresh `mkdtempSync` —
 * probe-clean-signal.mjs pre-creates its temp dir outside this call so its
 * own `withTimeout` wrapper and `finally` cleanup can own it start to finish
 * even if bootstrapping itself times out.
 *
 * Returns `{ workspace, absFile, cleanup, disabledServers }` — `cleanup()`
 * removes the workspace (Windows-safe retry, matching smoke-tools.mjs's
 * existing `safeRm`); a caller that pre-supplied `workspace` and owns its
 * own cleanup is free to ignore it.
 */
export async function bootstrapFixtureWorkspace(fx, opts) {
	const {
		initLSPConfig,
		repoRoot,
		tmpPrefix = "lsp-fixture-",
		workspace: preMadeWorkspace,
		gitInit = fx.gitInit,
		disableServers,
	} = opts;

	let workspace = preMadeWorkspace;
	if (!workspace) {
		sweepScratchDirs(SCRATCH_DIR_ROOT, tmpPrefix);
		workspace = claimScratchDir(SCRATCH_DIR_ROOT, tmpPrefix);
	}
	fs.cpSync(path.join(repoRoot, fx.dir), workspace, FIXTURE_COPY);
	ageFixtureCopy(workspace);
	// #6117: `serverOverrides` is the built-in server's explicit-command
	// override (the `lsp.serverOverrides` namespace of the project config),
	// written into the fixture workspace's `.pi-lens/lsp.json` beside the
	// custom server and the deny list. It may be a function of the run's
	// resolved tool paths (`resolvedTools`: the Map `ensureFixtureTools`
	// captured), so a fixture can name a binary the installer resolved this
	// run. A rejected callback fails bootstrap; callers contain it in their
	// per-row error handling.
	const serverOverrides =
		typeof fx.serverOverrides === "function"
			? await fx.serverOverrides({ resolvedTools: opts.resolvedTools })
			: fx.serverOverrides;
	let { customServer } = fx;
	if (fx.customServerTool) {
		let command = opts.resolvedTools?.get(fx.customServerTool);
		if (!command) {
			const { getToolPath } = await import(
				pathToFileURL(path.join(repoRoot, "dist/clients/installer/index.js"))
					.href
			);
			command = await getToolPath(fx.customServerTool, { storeOnly: true });
		}
		customServer = {
			...customServer,
			command: command ?? customServer.command,
		};
	}
	if (customServer || serverOverrides) {
		fs.mkdirSync(path.join(workspace, ".pi-lens"), { recursive: true });
		fs.writeFileSync(
			path.join(workspace, ".pi-lens", "lsp.json"),
			JSON.stringify(
				{
					...(customServer
						? { servers: { [customServer.id]: customServer } }
						: {}),
					...(serverOverrides ? { serverOverrides } : {}),
					disabledServers: fx.disableServers ?? [],
				},
				null,
				2,
			),
		);
	}

	// #2369/#2655/#2658: every fixture registers its OWN workspace
	// unconditionally — never only inside the `disableServers` branch below.
	// `clients/lsp/session-roots.ts` fails OPEN (declines nothing) only while
	// its registry is empty; the moment ANY fixture registers its own
	// workspace, every OTHER still-unregistered workspace is silently
	// declined. See lsp-fixture-session-guard.mjs for the full writeup.
	await initLSPConfig(workspace);
	const absFile = path.join(workspace, fx.file);

	if (gitInit) {
		try {
			gitExecFileSync(["init", "-q"], { cwd: workspace, stdio: "ignore" });
		} catch {
			// git unavailable — caller-specific fallback behavior is unaffected
		}
	}

	const resolvedDisable =
		typeof disableServers === "function"
			? disableServers({ workspace, absFile, fx })
			: (disableServers ?? fx.disableServers);

	if (resolvedDisable && resolvedDisable.length) {
		fs.mkdirSync(path.join(workspace, ".pi-lens"), { recursive: true });
		const configPath = path.join(workspace, ".pi-lens", "lsp.json");
		let config = {};
		try {
			config = JSON.parse(fs.readFileSync(configPath, "utf8"));
		} catch {
			// No prior fixture config; the disable list below is still valid.
		}
		fs.writeFileSync(
			configPath,
			JSON.stringify({ ...config, disabledServers: resolvedDisable }, null, 2),
		);
		// The disabled-server list must land in the CACHED config, so reload
		// after writing it — the early call above exists only for session-root
		// registration, which `initLSPConfig` performs before touching disk.
		await initLSPConfig(workspace);
	}

	// Harness guard (#2369/#2655/#2658): every fixture must register its own
	// workspace as a session root before it is touched.
	await assertFixtureWorkspaceRegistered(fx.lang, workspace);

	const cleanup = () => safeRm(workspace);

	return {
		workspace,
		absFile,
		cleanup,
		disabledServers: resolvedDisable ?? [],
	};
}

/**
 * #5348: the one "did the launch the fixture asked for answer?" check, shared by
 * smoke-tools.mjs (#530, both lanes) and probe-clean-signal.mjs (through
 * probe-fixture.mjs). "typescript" is one server id with three launches
 * (classic, native-ts7, effect-tsgo), so a fixture whose `setup` installs
 * TypeScript 7 declares `expectLaunchVariant`; a script that never ran that
 * `setup` got the classic launch and credited its data to the native one (the
 * nightly's typescript7 rows). Returns the refusal text, or `undefined` when the
 * fixture expects no variant or a snapshot carries it. An empty or variant-less
 * snapshot list is a refusal: a launch it cannot name is not the expected one.
 *
 * @param {string | undefined} expected the fixture's `expectLaunchVariant`
 * @param {ReadonlyArray<{ launchVariant?: string }>} snapshots
 */
export function launchVariantMismatch(expected, snapshots) {
	if (!expected) return undefined;
	if (snapshots.some((s) => s.launchVariant === expected)) return undefined;
	const got = [...new Set(snapshots.map((s) => s.launchVariant ?? "(unset)"))];
	return `expected launchVariant '${expected}', got [${got.join(",") || "(no snapshot)"}] — silent fallback?`;
}

/**
 * #2670/#2506-shape. The four sibling scripts' now-unconditional
 * `initLSPConfig` (and smoke-tools.mjs's own) each emit a
 * `config_resolution_pending` + `config_resolved` pair per fixture — 49 on a
 * full `--lsp` run, up from 3 pre-#2369 — into whatever `~/.pi-lens/
 * latency.log`/`sessionstart.log` `getGlobalPiLensLogDir()`/
 * `getGlobalPiLensDir()` resolve to. Both resolve from `PI_LENS_HOME`
 * FIRST, before any other fallback (`clients/file-utils.ts`,
 * `clients/probe-home-state.ts`) — so pinning that one env var (plus its
 * project-scoped sibling `PILENS_DATA_DIR`) is sufficient, and must happen
 * before the first `dist/` import: `dist/clients/latency-logger.js` reads
 * its log directory into a top-level `const` at module load, not lazily
 * per write.
 *
 * Pins only when the caller hasn't already chosen a home (an explicit
 * `PI_LENS_HOME` — set by an operator, a wrapper script, or a test spawning
 * one of these harness scripts as a child — always wins, matching
 * `getGlobalPiLensLogDir()`'s own "PI_LENS_HOME wins over any redirect"
 * contract instead of silently clobbering it). Pass `{ realHome: true }`
 * (with a comment explaining why) to skip pinning even when unset — no
 * caller in this repo does today.
 *
 * Deliberately a FRESH directory per call (an actual "per-run" scratch
 * home, matching what the caller asked for), not a stable one reused across
 * invocations: a stable global path would let concurrent scripts/agents on
 * the same machine race on one `instances.json`/tool tree. The cost is that
 * `--install` runs of these scripts no longer share a tool cache ACROSS
 * separate script invocations (each of the five nightly steps installs its
 * own copy) — acceptable for a nightly, manual-dispatch harness whose
 * runner is itself thrown away every night; see the PR body for the
 * tradeoff this was weighed against.
 */
export function withScratchHome(opts = {}) {
	const { realHome = false, tmpPrefix = "lsp-fixture-home-" } = opts;
	if (realHome) {
		return { dir: undefined, pinned: false, restore: () => {} };
	}
	if (process.env.PI_LENS_HOME?.trim()) {
		// Already pinned by the caller (or a parent process) — respect it.
		return { dir: process.env.PI_LENS_HOME, pinned: false, restore: () => {} };
	}
	// Startup sweep BEFORE minting this run's own dir, so it never sweeps
	// itself (#2670 review F2).
	sweepScratchDirs(SCRATCH_DIR_ROOT, tmpPrefix);
	const dir = claimScratchDir(SCRATCH_DIR_ROOT, tmpPrefix);
	const pin = scratchHomeEnv(dir);
	const priorEnv = Object.fromEntries(
		Object.keys(pin).map((key) => [key, process.env[key]]),
	);
	Object.assign(process.env, pin);
	const dataDirWasUnset = !process.env.PILENS_DATA_DIR?.trim();
	if (dataDirWasUnset) process.env.PILENS_DATA_DIR = dir;
	// #2670 review F3: the redirect otherwise announces itself nowhere — the
	// pin runs BEFORE `getGlobalPiLensLogDir()`'s own `global-dir-probe-redirect`
	// degradation row could ever fire (that row only exists for the DIFFERENT,
	// unpinned probe-redirect path; `PI_LENS_HOME` wins ahead of it and leaves
	// no trace of its own). One line naming the dir is the only way a human
	// reading this run's output can find where its telemetry/tool installs went.
	console.error(
		`[lsp-fixture-workspace] PI_LENS_HOME pinned to ${dir} (#2506 shape) — this run's tool installs and config_resolved/sessionstart telemetry land there, not the real ~/.pi-lens.`,
	);
	let announcedEnd = false;
	const announceEnd = () => {
		if (announcedEnd) return;
		announcedEnd = true;
		console.error(`[lsp-fixture-workspace] scratch home complete: ${dir}`);
	};
	process.once("exit", announceEnd);
	return {
		dir,
		pinned: true,
		restore() {
			for (const [key, value] of Object.entries(priorEnv)) {
				if (value === undefined) delete process.env[key];
				else process.env[key] = value;
			}
			if (dataDirWasUnset) delete process.env.PILENS_DATA_DIR;
			process.off("exit", announceEnd);
			announceEnd();
		},
	};
}
