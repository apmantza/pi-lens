/**
 * Auto-Installation System for pi-lens
 *
 * Minimal auto-install: Core tools that run frequently.
 * Other tools require manual installation with clear instructions.
 *
 * Auto-install (22 tools):
 * - typescript-language-server (TypeScript LSP)
 * - pyright (Python LSP)
 * - bash-language-server (Bash LSP)
 * - yaml-language-server (YAML LSP)
 * - vscode-langservers-extracted (JSON LSP)
 * - ruff (Python linting)
 * - @biomejs/biome (JS/TS/JSON linting/formatting)
 * - oxlint (JS/TS linting)
 * - madge (circular dependency detection)
 * - jscpd (duplicate code detection)
 * - @ast-grep/cli (structural code search)
 * - knip (dead code detection)
 * - yamllint (YAML linting)
 * - actionlint (GitHub Actions workflow linting) [GitHub release]
 * - sqlfluff (SQL linting/formatting)
 * - markdownlint-cli2 (Markdown linting)
 * - mypy (Python type checking)
 * - rubocop (Ruby linting/autofix)
 * - stylelint (CSS/SCSS/Less linting)
 * - shellcheck (shell script linting) [GitHub release]
 * - shfmt (shell script formatting) [GitHub release]
 * - rust-analyzer (Rust LSP) [GitHub release]
 * - golangci-lint (Go linting) [GitHub release]
 *
 * Every other managed tool (including several the list above omits, e.g.
 * bash-language-server, yaml-language-server, svelte-language-server,
 * @prisma/language-server, @vue/language-server, dockerfile-language-server-nodejs,
 * and vscode-css-languageserver — all of which ARE auto-installed) is
 * documented by the `TOOLS` array below, not restated here. #2638: a
 * hand-kept "manual install" list naming specific package specs used to live
 * in this comment, drifted from `TOOLS` (it named a since-unpublished npm
 * package for the CSS entry, and several tools it called "manual" were
 * already auto-install above) and nothing caught it. `TOOLS` is the single
 * source of truth for every id, package, and strategy; deleted rather than
 * re-derived, since a comment cannot be generated from code at write time.
 *
 * Strategies:
 * - npm packages via npx/bun
 * - pip packages
 * - GitHub releases (platform-specific binaries → ~/.pi-lens/bin/)
 */

import {
	existsSync,
	readFileSync,
	statSync,
	unlinkSync,
	writeFileSync,
} from "node:fs";
import { createReadStream, createWriteStream } from "node:fs";
import fs from "node:fs/promises";
import { randomUUID } from "node:crypto";
import https from "node:https";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { writeFileAtomicAsync } from "../atomic-write.js";
import { registerBackgroundWriteDrain } from "../background-write-drains.js";
import { BoundedLruCache } from "../bounded-cache.js";
import { findCommandOnPath } from "../command-path.js";
import { logExtension } from "../extension-log.js";
import {
	isToolInstallDisabled,
	MAX_TIMER_DELAY_MS,
	positiveIntEnv,
	testNpmScriptOverride,
	testOnlyEnv,
} from "../env-utils.js";
import {
	isFullyQualified,
	isUnderDir,
	realpathOrResolve,
} from "../path-utils.js";
import { realIsPidAlive } from "../pid-liveness.js";
import {
	assertInstallAllowed,
	projectTrustDenialReason,
} from "../project-trust.js";
import {
	inUnadmittedSpawnRoot,
	isUntrustedProjectPath,
	recordProjectCommandRefusal,
} from "../session-repository.js";

const _installerRequire = createRequire(import.meta.url);

import { createGunzip } from "node:zlib";
import { pipeline } from "node:stream/promises";
import { downloadInstallerFile as streamDownloadInstallerFile } from "./download.js";
import { extractVersionToken } from "./version-token.js";
import { TRANSIENT_MAX_COOLDOWN_MS } from "../dispatch/runners/utils/availability-policy.js";
import {
	getDegradationLedgerGeneration,
	recordDegradationOnce,
} from "../degradation-ledger.js";
import { notifyUserDegradation } from "../user-notify.js";
import { commitDurableStoreAsync } from "../durable-store.js";
import { getGlobalPiLensDir } from "../file-utils.js";
import {
	captureVerifiedToolPath,
	forgetVerifiedToolPath,
	pathWalkMemoKey,
	publishVerifiedToolPath,
	resetVerifiedToolPaths,
} from "../verified-tool-path.js";
import { createGenerationMap } from "../generation-guard.js";
import {
	type GenerationHeartbeat,
	type GenerationHold,
	heartbeatIntervalMs,
	isLockContention,
	ownsTopGeneration,
	recordGenerationTakeover,
	recordLegacyLockHeld,
	releaseGeneration,
	startGenerationHeartbeat,
	tryAcquireGeneration,
} from "../generation-lock.js";
import { windowsExe } from "../process-snapshot.js";
import { resolveToolCwd } from "../tool-cwd.js";
import {
	allAvailableGlobalBinDirs,
	installArgs,
	pmBinary,
	resolveNodePackageManager,
} from "../package-manager.js";
import {
	resetSafeSpawnWindowsCommandCache,
	type SpawnResult,
	safeSpawnAsync,
} from "../safe-spawn.js";
import { probeToolAsync, untrustedProbeOptions } from "../tool-probe.js";
import { logSessionStart } from "../sessionstart-logger.js";
import { resolveGitHubToken } from "../zizmor-config.js";

// Global installation directory for pi-lens tools
const TOOLS_DIR = path.join(getGlobalPiLensDir(), "tools");

/**
 * #4530: bounds for the probes that moved onto the spawn seam. Both were raw
 * `spawn` calls with no timeout: an interpreter whose `site` import stalls
 * parked the installer's promise forever. 5 s matches the other interpreter
 * probes; 120 s matches the install budget a cold, large archive needs.
 */
const USER_BASE_PROBE_TIMEOUT_MS = 5_000;
const ARCHIVE_COMMAND_TIMEOUT_MS = 120_000;
const INSTALL_LOCK_PATH = path.join(TOOLS_DIR, ".install.lock");
const INSTALL_LOCK_GENERATIONS = `${INSTALL_LOCK_PATH}s`;
const activeInstallLocks = new Set<InstallLockHold>();
let installLockExitCleanupRegistered = false;

/**
 * The managed tools tree, for callers that need to tell a path `getToolPath()`
 * returned from the managed install apart from a global/PATH hit (the tool
 * registry is this module's business — don't re-derive `<pi-lens home>/tools`).
 */
export function getManagedToolsDir(): string {
	return TOOLS_DIR;
}

interface InstallLockOwner {
	pid: number;
	createdAt: number;
}

/**
 * A held install lock: its generation, the exact text it wrote to the old
 * file, and the heartbeat keeping the generation's mtime fresh for the whole
 * hold (#3515). Release compares that text, as the bounded lock compares its
 * token: a pid alone also matches a newer hold of this same process (#3476
 * review F3). The `nonce` keeps two holds created in one millisecond apart;
 * older installers read only `pid` and `createdAt`.
 */
interface InstallLockHold {
	generation: GenerationHold;
	token: string;
	heartbeat: GenerationHeartbeat;
}

/**
 * How old a lock may be before it is stale whatever its pid says: longer than
 * any legitimate install (the owner's install bound plus slack). #946 review
 * F1: pid liveness alone cannot detect a hard-killed owner whose pid Windows
 * has recycled, and that lock would poison every later install.
 */
function installLockMaxAgeMs(): number {
	return installTimeoutMs() + 60_000;
}

/**
 * The owner's install bound (`PI_LENS_INSTALL_TIMEOUT_MS`, default 120 s), read
 * once for the install spawn and the lock's stale age. Zero is invalid, not
 * "no wait": a spawn armed with a 0 ms budget times out before it starts
 * (`safeSpawnAsync`), so a zero or negative value is the default. Capped at the
 * timer ceiling (#4907).
 */
function installTimeoutMs(): number {
	return positiveIntEnv(
		"PI_LENS_INSTALL_TIMEOUT_MS",
		120_000,
		MAX_TIMER_DELAY_MS,
	);
}

/**
 * The pre-#3476 install lock file. Installers from older versions take only
 * this file, so while mixed versions run a generation holder holds it too: an
 * older installer blocks on it, and a live older installer blocks the holder.
 * Only a generation holder creates or removes it, so installers of this
 * version never race each other for it. A stale one is removed by path,
 * which races only an older installer's own takeover.
 */
function legacyInstallLockIsStale(maxAgeMs: number): boolean {
	try {
		const owner = JSON.parse(
			readFileSync(INSTALL_LOCK_PATH, "utf8"),
		) as InstallLockOwner;
		const expired =
			Number.isFinite(owner.createdAt) &&
			Date.now() - owner.createdAt > maxAgeMs;
		return (
			expired ||
			(Number.isInteger(owner.pid) &&
				owner.pid > 0 &&
				!realIsPidAlive(owner.pid))
		);
	} catch {
		// An unreadable/empty lock has no createdAt to age out: fall back to the
		// file's own mtime so it is eventually recoverable (#946 review F1/F6).
		try {
			return Date.now() - statSync(INSTALL_LOCK_PATH).mtimeMs > maxAgeMs;
		} catch {
			return false;
		}
	}
}

function createLegacyInstallLock(token: string): boolean {
	try {
		writeFileSync(INSTALL_LOCK_PATH, token, { flag: "wx" });
		return true;
	} catch (cause) {
		if (isLockContention(cause)) return false;
		throw cause;
	}
}

function takeLegacyInstallLock(maxAgeMs: number, token: string): boolean {
	if (createLegacyInstallLock(token)) return true;
	if (!legacyInstallLockIsStale(maxAgeMs)) return false;
	try {
		unlinkSync(INSTALL_LOCK_PATH);
	} catch {
		// Gone since the create, or (Windows) still open elsewhere: retry.
		return false;
	}
	return createLegacyInstallLock(token);
}

function installLockOwner(): string {
	try {
		const owner = JSON.parse(
			readFileSync(INSTALL_LOCK_PATH, "utf8"),
		) as InstallLockOwner;
		return `pid=${owner.pid} createdAt=${owner.createdAt}`;
	} catch {
		return "unknown owner";
	}
}

/**
 * One attempt at the install lock (#3476): a generation in
 * `TOOLS_DIR/.install.locks` with the install max age as its lease, then the
 * pre-#3476 file. Of two takers of one stale generation exactly one exclusive
 * create succeeds; the old takeover removed the lock by path, and a taker
 * acting on an earlier judgement could remove a live successor's lock.
 *
 * #3515: the generation's mtime is kept fresh by a heartbeat for as long as
 * the hold lives — an ERESOLVE npm install can run two 120s
 * `runInstallAttempt`s inside `maxAgeMs` (180s by default), and nothing
 * previously renewed the generation while that ran.
 */
function tryAcquireInstallLock(
	maxAgeMs: number,
): InstallLockHold | "busy" | "legacy-held" {
	const hold = tryAcquireGeneration(INSTALL_LOCK_GENERATIONS, maxAgeMs);
	if (!hold) return "busy";
	if (hold.tookOverStale) recordGenerationTakeover(hold);
	const heartbeat = startGenerationHeartbeat(
		hold,
		heartbeatIntervalMs(maxAgeMs),
	);
	const token = JSON.stringify({
		pid: process.pid,
		createdAt: Date.now(),
		nonce: randomUUID(),
	});
	let took: boolean;
	try {
		took = takeLegacyInstallLock(maxAgeMs, token);
	} catch (cause) {
		heartbeat.stop();
		releaseGeneration(hold);
		throw cause;
	}
	if (took) return { generation: hold, token, heartbeat };
	heartbeat.stop();
	releaseGeneration(hold);
	return "legacy-held";
}

/**
 * Release a held install lock. The old file is removed only while it still
 * holds this hold's own text: after an age-out takeover it names the new
 * holder, an older installer or a newer hold of this process.
 */
function releaseInstallLock(hold: InstallLockHold): void {
	activeInstallLocks.delete(hold);
	hold.heartbeat.stop();
	try {
		if (readFileSync(INSTALL_LOCK_PATH, "utf8") === hold.token)
			unlinkSync(INSTALL_LOCK_PATH);
	} catch {
		// Already gone: nothing of ours to remove.
	}
	releaseGeneration(hold.generation);
}

async function acquireInstallLock(): Promise<{
	release?: () => Promise<void>;
	reason?: string;
	/**
	 * Present only when `release` is: whether this hold is still the live top
	 * generation right now (#3515). The heartbeat is what usually keeps this
	 * true for the hold's whole lifetime; a strategy with more than one
	 * critical write inside one hold (npm's ERESOLVE retry) checks this
	 * between them and aborts rather than risk racing a second holder.
	 */
	ownsLock?: () => boolean;
}> {
	// #946 review F2: the waiter's bound must exceed the owner's install bound
	// (PI_LENS_INSTALL_TIMEOUT_MS, default 120s) — a 30s waiter gave up on a
	// legitimate slow install and reported the tool unavailable for the whole
	// session even though it arrived seconds later.
	const timeoutMs = positiveIntEnv("PI_LENS_INSTALL_LOCK_TIMEOUT_MS", 150_000);
	const deadline = Date.now() + timeoutMs;
	const maxAgeMs = installLockMaxAgeMs();
	let legacyHeldRecorded = false;

	while (Date.now() < deadline) {
		const hold = tryAcquireInstallLock(maxAgeMs);
		if (hold === "legacy-held" && !legacyHeldRecorded) {
			legacyHeldRecorded = true;
			recordLegacyLockHeld(INSTALL_LOCK_PATH);
		}
		if (typeof hold === "object") {
			activeInstallLocks.add(hold);
			if (!installLockExitCleanupRegistered) {
				installLockExitCleanupRegistered = true;
				process.once("exit", () => {
					for (const held of activeInstallLocks) releaseInstallLock(held);
				});
			}
			let released = false;
			return {
				release: async () => {
					if (released) return;
					released = true;
					releaseInstallLock(hold);
				},
				ownsLock: () => ownsTopGeneration(hold.generation),
			};
		}
		await new Promise((resolve) => setTimeout(resolve, 100));
	}
	return {
		reason: `timed out after ${timeoutMs}ms waiting for shared tools install lock (${installLockOwner()})`,
	};
}

// Directory for GitHub-downloaded binaries
const GLOBAL_HOME_DIR = getGlobalPiLensDir();
const GITHUB_BIN_DIR = path.join(GLOBAL_HOME_DIR, "bin");
// Whether PI_LENS_HOME named the home GITHUB_BIN_DIR derives from. Read at the
// same moment as the directory itself, so the answer cannot drift from it.
const GITHUB_BIN_DIR_PINNED = Boolean(process.env.PI_LENS_HOME?.trim());

/**
 * Refuse a managed bin directory that leaves a PINNED home (#4789). A probe or
 * test worker pins `PI_LENS_HOME`; a `bin` there that is a link to a directory
 * outside it lets every write below land in the target, and the #4780 lane probe
 * overwrote the maintainer's real `~/.pi-lens/bin/opengrep` that way (a symlinked
 * FILE is replaced by the atomic writer's rename and never written through).
 * Called after each `mkdir(GITHUB_BIN_DIR)`, so the link resolves. Throws, so
 * each caller's existing install-failed catch reports it; the refusal is
 * recorded once per tool. The default home is the user's own, so a link there
 * (dotfiles) stays honored.
 */
function assertManagedBinDirInsidePinnedHome(toolId: string): void {
	assertInsidePinnedHome(toolId, "bin", GITHUB_BIN_DIR);
}

/**
 * The refresh record lives in `tools`; a linked `tools` would record into
 * another home a version whose binary went into this one (#6509).
 */
export function assertManagedToolsDirInsidePinnedHome(toolId: string): void {
	assertInsidePinnedHome(toolId, "tools", TOOLS_DIR);
}

function assertInsidePinnedHome(
	toolId: string,
	name: "bin" | "tools",
	dir: string,
): void {
	if (!GITHUB_BIN_DIR_PINNED) return;
	const home = realpathOrResolve(GLOBAL_HOME_DIR);
	const resolved = realpathOrResolve(dir);
	if (isUnderDir(resolved, home)) return;
	const reason = `${name} directory escapes the pinned PI_LENS_HOME: ${dir} resolves to ${resolved}, outside ${home}; refusing to write through the link`;
	recordDegradationOnce({
		kind: "managed-tool-install",
		subject: `${toolId}:${name}-dir-escape`,
		reason,
	});
	throw new Error(reason);
}

/**
 * The one start check for an artifact pi-lens is about to publish or record
 * (#6509). `unproven` is a probe that never got a verdict (timeout, spawn
 * failure, truncated output): not proof the file is broken.
 */
async function startVerdict(
	tool: ToolDefinition,
	file: string,
): Promise<"starts" | "broken" | "unproven"> {
	let unproven = false;
	const noVerdict = () => {
		unproven = true;
	};
	const starts = await verifyToolBinary(
		file,
		undefined,
		noVerdict,
		getToolVerificationTimeout(tool),
		tool.checkArgs,
		undefined,
		noVerdict,
	);
	if (starts) return "starts";
	return unproven ? "unproven" : "broken";
}

/**
 * One download per failed version: has the version this install is about to
 * fetch already failed its start check inside the refresh retry cooldown?
 */
async function rejectedStartBlocks(tool: ToolDefinition): Promise<boolean> {
	const id = lastInstallResolutionId.get(tool.id);
	if (id === undefined) return false;
	const refresh = await import("./managed-tool-refresh.js");
	const until = await refresh.rejectedStartRetryAt(tool.id, id);
	if (until === undefined) return false;
	recordStartFailure(
		tool,
		`${tool.name} ${id} did not pass its start check; not downloading it again until ${new Date(until).toISOString()} or a new version`,
	);
	return true;
}

/** What the user does about a runtime a tool cannot start without. */
const RUNTIME_HINTS: Record<string, string> = {
	java: "Install a Java runtime (JRE or JDK) and put `java` on PATH.",
	php: "Install PHP and put `php` on PATH.",
};

/**
 * Why `runtime`, which the tool cannot start without, is missing, if it is.
 * The user is told once per session.
 */
async function missingRuntime(
	tool: ToolDefinition,
	runtime: string,
	checkArgs?: string[],
): Promise<string | undefined> {
	// An archive's launcher reads the runtime's home variable; the others run
	// what PATH finds.
	const viaHome = tool.archive ? runtimeHomeVerdict(runtime) : undefined;
	if (viaHome ?? (await isCommandAvailable(runtime, checkArgs))) return;
	const home = ARCHIVE_RUNTIME_HOMES[runtime]?.env;
	const reason =
		viaHome === undefined
			? `runtime ${runtime} not found on PATH`
			: `runtime ${runtime} is not an executable file under ${home}`;
	installFailureReasons.set(tool.id, reason);
	const message = `${tool.name} is not installed: ${reason}`;
	const first = recordDegradationOnce({
		kind: "managed-tool-install",
		subject: `${tool.id}:runtime`,
		reason: message,
	});
	if (first) {
		const hint =
			viaHome === undefined
				? RUNTIME_HINTS[runtime]
				: `Point ${home} at a JDK, or unset it.`;
		notifyUserDegradation(`pi-lens: ${message}. ${hint}`);
	}
	return reason;
}

function recordStartFailure(tool: ToolDefinition, reason: string): void {
	installFailureReasons.set(tool.id, reason);
	recordDegradationOnce({
		kind: "managed-tool-install",
		subject: `${tool.id}:start-check`,
		reason,
	});
	logSessionStart(`auto-install ${tool.id}: ${reason}`);
}

/**
 * May the staged artifact replace `destination`? A broken one never does. An
 * unproven one fills an empty slot only, and is then recorded without a
 * version, so a later refresh checks it again.
 */
async function mayPublish(
	tool: ToolDefinition,
	staged: string,
	destination: string,
): Promise<boolean> {
	const verdict = await startVerdict(tool, staged);
	if (verdict === "starts") return true;
	const installed = existsSync(destination);
	if (verdict === "unproven" && !installed) {
		lastInstallResolutionId.delete(tool.id);
		logSessionStart(
			`auto-install ${tool.id}: the start check did not finish; installed without a recorded version`,
		);
		return true;
	}
	recordStartFailure(
		tool,
		`${verdict === "broken" ? "the downloaded file does not start" : "the downloaded file's start check did not finish"}; ${installed ? "the installed copy is unchanged" : "not installed"}`,
	);
	const id = lastInstallResolutionId.get(tool.id);
	if (id !== undefined) {
		const refresh = await import("./managed-tool-refresh.js");
		await refresh.stampRejectedStart(tool.id, id);
	}
	return false;
}

/**
 * Check the staged start file, then move everything staged into the managed
 * bin. `payload` moves first: if Windows holds it open, nothing else moved.
 */
async function publishStaged(
	tool: ToolDefinition,
	stageDir: string,
	startName: string,
	payload: string,
): Promise<string | undefined> {
	const destination = path.join(GITHUB_BIN_DIR, startName);
	if (!(await mayPublish(tool, path.join(stageDir, startName), destination)))
		return undefined;
	const names = (await fs.readdir(stageDir)).sort(
		(a, b) => Number(b === payload) - Number(a === payload),
	);
	for (const name of names) {
		await fs.rename(path.join(stageDir, name), path.join(GITHUB_BIN_DIR, name));
	}
	return destination;
}

/**
 * Size and mtime of the file that holds a github, maven or archive tool's
 * version, so a record is trusted only while that file is the one it saw.
 */
export async function installedFileStamp(
	toolId: string,
): Promise<string | undefined> {
	const tool = TOOLS.find((t) => t.id === toolId);
	if (!tool) return undefined;
	let file: string | undefined;
	if (tool.maven) {
		file = path.join(GITHUB_BIN_DIR, `${tool.id}.jar`);
	} else if (tool.archive) {
		const platform = installerPlatform();
		const inner = tool.archive.launcher
			? `${tool.archive.launcher}${platform === "win32" ? ".bat" : ""}`
			: resolveTreeMarker(tool.archive, platform);
		file = path.join(TOOLS_DIR, tool.id, ...(inner ? inner.split("/") : []));
		// A folder marker (clangd's `bin`): stamp the executable the spec names.
		const exe = path.join(
			file,
			`${tool.binaryName ?? tool.id}${platform === "win32" ? ".exe" : ""}`,
		);
		if (existsSync(exe)) file = exe;
	} else if (tool.github) {
		file = ["jar", "phar"]
			.map((ext) => path.join(GITHUB_BIN_DIR, `${tool.id}.${ext}`))
			.find((candidate) => existsSync(candidate));
		file ??= await findGitHubToolPath(tool.binaryName ?? tool.id);
	}
	if (!file || !existsSync(file)) return undefined;
	const stat = await fs.stat(file);
	return `${stat.size}:${stat.mtimeMs}`;
}

// Debug flag - set via PI_LENS_DEBUG=1 or --debug
const DEBUG =
	process.env.PI_LENS_DEBUG === "1" || process.argv.includes("--debug");

/** Test-only platform seam for Windows resource-layout coverage on Linux CI. */
function installerPlatform(): NodeJS.Platform {
	const override = testOnlyEnv("PI_LENS_TEST_PLATFORM");
	if (override === "win32" || override === "linux") {
		return override;
	}
	return process.platform;
}

/**
 * Log debug messages only when DEBUG is enabled
 */
function debugLog(...args: unknown[]): void {
	if (DEBUG) {
		// #1333: DEBUG gate preserved; sink is extension.log, never the TUI.
		logExtension({
			subsystem: "auto-install",
			level: "debug",
			message: args
				.map((arg) => (typeof arg === "string" ? arg : JSON.stringify(arg)))
				.join(" "),
		});
	}
}

// --- Tool Definitions ---

/**
 * The subset of a GitHub `releases/latest` response pi-lens reads: the tag that
 * identifies the release, and the downloadable assets attached to it.
 */
export interface GitHubReleaseMetadata {
	tag_name?: string;
	assets: Array<{ name: string; browser_download_url: string }>;
}

interface GitHubAssetSpec {
	/** owner/repo on GitHub */
	repo: string;
	/**
	 * Return the asset filename substring to match for this platform/arch,
	 * or undefined if the platform is unsupported.
	 * platform: "linux" | "darwin" | "win32"
	 * arch:     "x64" | "arm64" | "ia32" | ...
	 */
	assetMatch: (platform: string, arch: string) => string | undefined;
	/**
	 * If the asset is an archive, the name of the binary inside it.
	 * For bare .gz files (e.g. rust-analyzer) leave undefined — the asset IS the binary.
	 */
	binaryInArchive?: string;
	/**
	 * For a project whose GitHub release does not carry the archives (HashiCorp
	 * publishes on releases.hashicorp.com, helm on get.helm.sh): build the asset
	 * the tool downloads from the release tag and the `assetMatch` substring.
	 * Consulted only when no release asset matches; return undefined when the
	 * tag yields no usable version.
	 */
	derivedAsset?: (
		tagName: string,
		assetSubstring: string,
	) => DownloadAsset | undefined;
	/**
	 * Additional release assets (EXACT names) to download as bare files alongside
	 * the primary binary. Needed when the primary is a wrapper that references a
	 * sibling file — e.g. ktlint's Windows `ktlint.bat` runs `java -jar %~dp0ktlint`,
	 * so the `ktlint` jar must land next to it (#218).
	 */
	extraAssets?: (platform: string, arch: string) => string[];
	/** Runtime wrapper for a platform asset that is a PHAR or runnable JAR. */
	launcher?: "php" | "java";
	/** Runtime the asset cannot start without; checked before any request. */
	runtime?: string;
	/**
	 * A Windows zip whose executable imports DLLs shipped beside it (opengrep:
	 * libstdc++-6, libgmp-10, libpcre2-8-0, libzstd-1 and their dependencies).
	 * Every `.dll` next to the extracted binary moves into the managed bin
	 * with it; without them the exe fails to load.
	 */
	bundleArchiveDlls?: boolean;
}

/**
 * A tool distributed as a runnable fat JAR on a Maven repository (default Maven
 * Central). Installed by downloading the JAR into the managed bin and writing a
 * `java -jar` launcher next to it, so it resolves like any other managed binary.
 * Requires a JRE at run time.
 */
export interface MavenJarSpec {
	groupId: string;
	artifactId: string;
	version: string;
	/** Classifier for the runnable fat jar, e.g. "with-dependencies". */
	classifier?: string;
	/** Maven repo base URL (default Maven Central). */
	repoBaseUrl?: string;
}

export interface ArchiveSpec {
	/**
	 * Download URL for the distribution archive (.tgz/.zip). Either a single
	 * platform-agnostic string (e.g. PowerShell Editor Services, a .NET bundle) or
	 * a resolver `(platform, arch) => url | undefined` for servers that ship a
	 * per-platform (and sometimes per-arch) archive — clangd, lua-language-server,
	 * etc. Returning `undefined` marks the current platform/arch unsupported, and
	 * the install degrades to "unavailable" (never a hard failure).
	 *   platform: "linux" | "darwin" | "win32"
	 *   arch:     "x64" | "arm64" | ...
	 */
	url: string | ((platform: string, arch: string) => string | undefined);
	/** Archive kind, or a platform/arch resolver for releases that vary by OS. */
	kind: "tgz" | "zip" | ((platform: string, arch: string) => "tgz" | "zip");
	/**
	 * Launcher path relative to the archive's top-level dir (which is stripped on
	 * extraction), e.g. "bin/spotbugs". On win32 the installer resolves the
	 * sibling `.bat`. OMIT for a TREE BUNDLE (a multi-folder module distribution
	 * with no single launcher binary, e.g. PowerShellEditorServices) — the whole
	 * extracted tree is the artifact and the install resolves to the extract dir
	 * (`~/.pi-lens/tools/<id>`) rather than a shim. The consuming server then
	 * launches a runtime (pwsh/java/node) against a bootstrap inside the tree.
	 */
	launcher?: string;
	/**
	 * Components to strip on extraction. Default 1: drops a single versioned
	 * top-level dir so launcher paths are stable (spotbugs-X.Y.Z/bin → bin). Set 0
	 * for a multi-folder bundle that has NO wrapping dir (PSES extracts several
	 * sibling module folders at the root — stripping would flatten/merge them).
	 */
	stripComponents?: number;
	/**
	 * For a tree bundle (no launcher), a path relative to the extract dir that must
	 * exist after extraction to confirm success, e.g.
	 * "PowerShellEditorServices/Start-EditorServices.ps1". Used in place of the
	 * launcher-existence check. A resolver `(platform) => path` is for a flat
	 * bundle whose one marker file is spelled per platform (`fallow-lsp` against
	 * `fallow-lsp.exe`, #4929).
	 */
	treeMarker?: string | ((platform: string) => string);
	/**
	 * Lowercase-hex sha256 of every archive this spec can resolve, KEYED BY THE
	 * RESOLVED URL (#3400). An archive install has no `--version` verdict, so the
	 * bytes are checked against this pin before anything is extracted; a missing
	 * key is a refusal, never an unchecked install. Keying by URL (not by a
	 * parallel `(platform, arch)` resolver) means bumping a URL without its pin
	 * reds `tests/clients/installer/tool-registry-consistency.test.ts` offline,
	 * and a wrong pin reds the nightly tool-smoke row that downloads the archive.
	 * Refresh a pin from the release: `gh api repos/<o>/<r>/releases/tags/<tag>
	 * --jq '.assets[]|[.name,.digest]|@tsv'` (GitHub publishes `sha256:<hex>`).
	 */
	sha256?: Record<string, string>;
	/**
	 * Command the extracted launcher needs at run time (`java` for a JVM launcher
	 * script), checked spawn-free BEFORE the download so a box without it is
	 * `unavailable` rather than holding an 87 MB tree that cannot start. The
	 * check is "the executable under the runtime's home env var when that is set
	 * and non-empty (it decides alone, as the launcher's own does), else a
	 * non-empty file named `runtime` on PATH" (`ARCHIVE_RUNTIME_HOMES`). It is a presence check, not a
	 * working-JDK check: stock macOS ships `/usr/bin/java` as a stub, so there the
	 * precheck passes and the download still happens.
	 */
	runtime?: string;
}

export interface ToolDefinition {
	id: string;
	name: string;
	checkCommand: string;
	checkArgs: string[];
	/** Verification timeout for this tool's managed-binary probe, in ms. */
	verificationTimeoutMs?: number;
	installStrategy: "npm" | "pip" | "gem" | "github" | "maven" | "archive";
	/**
	 * The only place pi-lens records that it may install this tool without being
	 * asked (#5410 D9). Absent means it may not: pi-lens does not install the
	 * tool, and the user runs the install. The rubocop runner then reports
	 * `not-installed`, the rust-clippy runner reports `probe-rejected`, and the
	 * rustfmt and rubocop formatters skip silently.
	 * `shouldAutoInstallTool` (`clients/tool-policy.ts`) reads this field; no
	 * policy table, formatter map or lazy-install table holds a second copy.
	 */
	autoInstall?: true;
	packageName?: string;
	binaryName?: string;
	github?: GitHubAssetSpec;
	maven?: MavenJarSpec;
	archive?: ArchiveSpec;
	/**
	 * For npm tools whose runnable binary ships in a per-platform
	 * optional-dependency package (e.g. `@ast-grep/cli-<platform>`,
	 * `@biomejs/cli-<platform>`). Under pnpm/bun the main package's JS launcher
	 * frequently can't locate that binary (symlink store / skipped postinstall),
	 * but the binary itself IS installed — so resolve it directly. The general
	 * mechanism for any npm/pnpm/bun-distributed platform-CLI tool.
	 */
	platformPackage?: PlatformPackageSpec;
	/**
	 * Extra requirement specifiers that bound what pip may resolve for a
	 * `"pip"`-strategy entry, applied through pip's own `PIP_CONSTRAINT` (#3311).
	 * For a package whose published metadata under-constrains a dependency that
	 * then breaks it: `cmake-language-server` 0.1.11 declares `pygls>=1.1.1`,
	 * pip resolves pygls 2.x, and pygls 2 removed `pygls.server.LanguageServer`
	 * — so every invocation of the installed launcher, `--version` included, dies
	 * in an ImportError. A constraint, not a `packageName` pin: the app version
	 * is fine, its dependency floor is what is wrong, and `packageName` is a
	 * single argv token that cannot say anything about a dependency.
	 */
	pipConstraints?: string[];
	/**
	 * How the managed binary is verified. Absent (the default) spawns
	 * `checkArgs`. `"package-entry"` verifies SPAWN-FREE — see
	 * {@link verifyNpmPackageEntry} — for an npm stdio LSP server that has no
	 * CLI surface at all AND whose transport-required diagnostic cannot be read
	 * back through a pipe, so neither `checkArgs` nor #208's rescue can produce
	 * a verdict (#2722). `"tree-manifest"` is the same spawn-free stance for an
	 * ARCHIVE whose launcher starts a JVM/BEAM on any argument: it is verified AT
	 * INSTALL by the pinned archive sha256 plus the launcher/marker found on disk
	 * by `installArchiveTool` (later resolution only checks the shim exists), and
	 * no `--version` is ever spawned: not after a refresh, not on the PATH rung,
	 * not in the `/lens-tools` listing (#3400). The
	 * initialize handshake stays in the nightly tool-smoke.
	 */
	verification?: "package-entry" | "tree-manifest";
}

export interface PlatformPackageSpec {
	/** Base name; the platform package is `${base}-${suffix}`. Defaults to `packageName`. */
	base?: string;
	/** node `${platform}-${arch}` → npm package-name suffix. */
	suffixes: Record<string, string>;
	/** Candidate binary filenames at the platform package root (first existing wins). */
	binaries: string[];
}

/**
 * Build a GitHub-release `assetMatch` from a small per-platform table, replacing
 * the copy-pasted `if (platform === "linux") return arch === "arm64" ? … : …`
 * ladder that several release entries repeat verbatim. Each platform maps to its
 * `x64` (default) and optional `arm64` asset substring; a missing platform or
 * arch ⇒ unsupported (`undefined`). Arches outside x64/arm64 (ia32, ppc64, …)
 * are unsupported too — no release entry ships a 32-bit or exotic asset, and
 * handing back the x64 substring there would install an unrunnable binary.
 */
function archAssetMatch(table: {
	linux?: { x64?: string; arm64?: string };
	darwin?: { x64?: string; arm64?: string };
	win32?: { x64?: string; arm64?: string };
}): (platform: string, arch: string) => string | undefined {
	return (platform, arch) => {
		if (arch !== "x64" && arch !== "arm64") return undefined;
		return table[platform as "linux" | "darwin" | "win32"]?.[arch];
	};
}

// Go-style `<os>_<arch>.zip` release assets, shared verbatim by tflint and
// terraform-ls — both entries carried byte-identical ladders, down to the asset
// strings themselves. tflint overrides win32/arm64: it has no such build.
const OS_ARCH_ZIP_ASSETS = {
	linux: { x64: "linux_amd64.zip", arm64: "linux_arm64.zip" },
	darwin: { x64: "darwin_amd64.zip", arm64: "darwin_arm64.zip" },
	win32: { x64: "windows_amd64.zip", arm64: "windows_arm64.zip" },
};

type ManagedPackageFormatterSpec = {
	id: string;
	name: string;
	installStrategy: "npm" | "pip";
	packageName: string;
};

function managedPackageFormatterTool(
	spec: ManagedPackageFormatterSpec,
): ToolDefinition {
	return {
		id: spec.id,
		name: spec.name,
		checkCommand: spec.id,
		checkArgs: ["--version"],
		installStrategy: spec.installStrategy,
		packageName: spec.packageName,
		binaryName: spec.id,
	};
}

const MANAGED_PACKAGE_FORMATTERS = [
	{ id: "black", name: "Black", installStrategy: "pip", packageName: "black" },
	{
		id: "cmake-format",
		name: "cmake-format",
		installStrategy: "pip",
		// The `yaml` EXTRA, never the bare distribution (#3312). cmakelang reads a
		// `.cmake-format.yaml` project config through `import yaml`, and upstream
		// puts PyYAML behind an extra: cmakelang 0.6.13's PyPI metadata declares
		// `pyyaml (>=5.3) ; extra == 'yaml'`. A bare install still answers
		// `cmake-format --version` with status 0 and then dies with
		// `ModuleNotFoundError: No module named 'yaml'` on the first YAML config —
		// the nightly's red cmake row. Every rung of the pip ladder passes this
		// string verbatim to pip/pipx, which both accept the `pkg[extra]` spec.
		packageName: "cmakelang[yaml]",
	},
	{ id: "oxfmt", name: "oxfmt", installStrategy: "npm", packageName: "oxfmt" },
] satisfies ManagedPackageFormatterSpec[];

type ManagedGitHubFormatterSpec = {
	id: string;
	name: string;
	autoInstall?: true;
	owner: string;
	repo: string;
	assetPattern: GitHubAssetSpec["assetMatch"];
	kind: "binary" | "phar" | "jar";
	binaryInArchive?: string;
};

function managedGitHubFormatterTool(
	spec: ManagedGitHubFormatterSpec,
): ToolDefinition {
	return {
		id: spec.id,
		name: spec.name,
		checkCommand: spec.id,
		checkArgs: ["--version"],
		installStrategy: "github",
		...(spec.autoInstall && { autoInstall: true as const }),
		binaryName: spec.id,
		github: {
			repo: `${spec.owner}/${spec.repo}`,
			assetMatch: spec.assetPattern,
			...(spec.binaryInArchive && { binaryInArchive: spec.binaryInArchive }),
			...(spec.kind === "phar" && { launcher: "php" as const }),
			...(spec.kind === "jar" && { launcher: "java" as const }),
		},
	};
}

const MANAGED_GITHUB_FORMATTERS = [
	{
		id: "typstyle",
		name: "typstyle",
		autoInstall: true,
		owner: "typstyle-rs",
		repo: "typstyle",
		assetPattern: archAssetMatch({
			linux: {
				x64: "typstyle-x86_64-unknown-linux-gnu",
				arm64: "typstyle-aarch64-unknown-linux-gnu",
			},
			darwin: {
				x64: "typstyle-x86_64-apple-darwin",
				arm64: "typstyle-aarch64-apple-darwin",
			},
			win32: {
				x64: "typstyle-x86_64-pc-windows-msvc.exe",
				arm64: "typstyle-aarch64-pc-windows-msvc.exe",
			},
		}),
		kind: "binary",
	},
	{
		id: "stylua",
		name: "StyLua",
		owner: "JohnnyMorganz",
		repo: "StyLua",
		assetPattern: archAssetMatch({
			linux: { x64: "linux-x86_64.zip", arm64: "linux-aarch64.zip" },
			darwin: { x64: "macos-x86_64.zip", arm64: "macos-aarch64.zip" },
			win32: { x64: "windows-x86_64.zip" },
		}),
		kind: "binary",
		binaryInArchive: "stylua",
	},
	{
		id: "php-cs-fixer",
		name: "PHP CS Fixer",
		owner: "PHP-CS-Fixer",
		repo: "PHP-CS-Fixer",
		assetPattern: (platform) =>
			platform === "linux" || platform === "darwin" || platform === "win32"
				? "php-cs-fixer.phar"
				: undefined,
		kind: "phar",
	},
	{
		id: "cljfmt",
		name: "cljfmt",
		owner: "weavejester",
		repo: "cljfmt",
		assetPattern: (platform, arch) => {
			if (platform === "linux")
				return arch === "arm64"
					? "standalone.jar"
					: "linux-amd64-static.tar.gz";
			if (platform === "darwin") return "standalone.jar";
			if (platform === "win32") return "win-amd64.zip";
			return undefined;
		},
		kind: "jar",
		binaryInArchive: "cljfmt",
	},
] satisfies ManagedGitHubFormatterSpec[];

const MANAGED_MAVEN_FORMATTERS = [
	{
		id: "google-java-format",
		name: "google-java-format",
		groupId: "com.google.googlejavaformat",
		artifactId: "google-java-format",
		version: "1.27.0",
		classifier: "all-deps",
	},
];

function managedMavenFormatterTool(
	spec: (typeof MANAGED_MAVEN_FORMATTERS)[number],
): ToolDefinition {
	return {
		id: spec.id,
		name: spec.name,
		checkCommand: spec.id,
		checkArgs: ["--version"],
		installStrategy: "maven",
		binaryName: spec.id,
		maven: {
			groupId: spec.groupId,
			artifactId: spec.artifactId,
			version: spec.version,
			classifier: spec.classifier,
		},
	};
}

export const TOOLS: ToolDefinition[] = [
	// Core LSP servers
	{
		id: "typescript-language-server",
		// Preinstalled at session start for a TypeScript project, as before (#5410 D9).
		autoInstall: true,
		name: "TypeScript Language Server",
		checkCommand: "typescript-language-server",
		checkArgs: ["--version"],
		installStrategy: "npm",
		// Pinned below the package's own floor: 6.0.0 declares
		// engines.node >=22.22.2, above the pi host's own floor (pi-lens
		// must never require more than pi does — #2633) — an unpinned
		// install here resolves latest and prints EBADENGINE on any pi
		// host's supported Node. 5.3.0's own floor is engines.node >=20.
		packageName: "typescript-language-server@5.3.0",
		binaryName: "typescript-language-server",
	},
	{
		id: "typescript",
		name: "TypeScript",
		checkCommand: "tsc",
		checkArgs: ["--version"],
		installStrategy: "npm",
		// The managed compiler serves the classic typescript-language-server
		// fallback. TypeScript 7 removed lib/tsserver.js and is selected only from
		// project-local installs through the native `tsc --lsp --stdio` path.
		// Revisit when typescript-language-server supports TS 7 — refs #1436.
		packageName: "typescript@5.9.3",
		binaryName: "tsc",
	},
	{
		id: "pyright",
		autoInstall: true,
		name: "Pyright",
		checkCommand: "pyright",
		checkArgs: ["--version"],
		installStrategy: "npm",
		packageName: "pyright",
		binaryName: "pyright",
	},
	// Linting/formatting tools
	{
		id: "prettier",
		autoInstall: true,
		name: "Prettier",
		checkCommand: "prettier",
		checkArgs: ["--version"],
		installStrategy: "npm",
		packageName: "prettier",
		binaryName: "prettier",
	},
	...MANAGED_PACKAGE_FORMATTERS.map(managedPackageFormatterTool),
	{
		id: "ruff",
		autoInstall: true,
		name: "Ruff",
		checkCommand: "ruff",
		checkArgs: ["--version"],
		installStrategy: "pip",
		packageName: "ruff",
		binaryName: "ruff",
	},
	{
		// Alternate Python LSP (fallback when pyright/the `python` server is
		// unavailable or disabled). Used as a managedToolId by PythonJediServer.
		id: "jedi-language-server",
		name: "Jedi Language Server",
		checkCommand: "jedi-language-server",
		checkArgs: ["--version"],
		installStrategy: "pip",
		packageName: "jedi-language-server",
		binaryName: "jedi-language-server",
	},
	{
		id: "biome",
		autoInstall: true,
		name: "Biome",
		checkCommand: "biome",
		checkArgs: ["--version"],
		installStrategy: "npm",
		packageName: "@biomejs/biome",
		binaryName: "biome",
		platformPackage: {
			base: "@biomejs/cli",
			suffixes: {
				"linux-x64": "linux-x64",
				"linux-arm64": "linux-arm64",
				"darwin-x64": "darwin-x64",
				"darwin-arm64": "darwin-arm64",
				"win32-x64": "win32-x64",
				"win32-arm64": "win32-arm64",
			},
			binaries: ["biome"],
		},
	},
	// Analysis tools (run at session start / turn end)
	{
		id: "madge",
		autoInstall: true,
		name: "Madge",
		checkCommand: "madge",
		checkArgs: ["--version"],
		installStrategy: "npm",
		packageName: "madge",
		binaryName: "madge",
	},
	{
		id: "jscpd",
		autoInstall: true,
		name: "jscpd",
		checkCommand: "jscpd",
		checkArgs: ["--version"],
		installStrategy: "npm",
		packageName: "jscpd@5.4.4", // v5.4.4 is the repository's exact devDependency; the v4 packaging defect that required the older v5.0.12 pin is gone, and parseReport() reads the unchanged clone-report fields.
		binaryName: "jscpd",
	},
	// Structural search and dead code detection
	{
		id: "ast-grep",
		autoInstall: true,
		name: "ast-grep CLI",
		checkCommand: "ast-grep",
		checkArgs: ["--version"],
		installStrategy: "npm",
		packageName: "@ast-grep/cli",
		binaryName: "ast-grep",
		platformPackage: {
			suffixes: {
				"linux-x64": "linux-x64-gnu",
				"linux-arm64": "linux-arm64-gnu",
				"darwin-x64": "darwin-x64",
				"darwin-arm64": "darwin-arm64",
				"win32-x64": "win32-x64-msvc",
				"win32-arm64": "win32-arm64-msvc",
				"win32-ia32": "win32-ia32-msvc",
			},
			binaries: ["ast-grep", "sg"],
		},
	},
	{
		id: "knip",
		autoInstall: true,
		name: "Knip",
		checkCommand: "knip",
		checkArgs: ["--version"],
		installStrategy: "npm",
		packageName: "knip",
		binaryName: "knip",
	},
	{
		id: "yamllint",
		autoInstall: true,
		name: "yamllint",
		checkCommand: "yamllint",
		checkArgs: ["--version"],
		installStrategy: "pip",
		packageName: "yamllint",
		binaryName: "yamllint",
	},
	{
		id: "sqlfluff",
		autoInstall: true,
		name: "sqlfluff",
		checkCommand: "sqlfluff",
		checkArgs: ["--version"],
		installStrategy: "pip",
		packageName: "sqlfluff",
		binaryName: "sqlfluff",
	},
	{
		id: "bash-language-server",
		name: "Bash Language Server",
		checkCommand: "bash-language-server",
		checkArgs: ["--version"],
		// The #2188 sweep measured a 9,667ms cold `--version` start with closed
		// stdin — close enough to the 10s installer default that modest host
		// contention pushes it over and emits a false verification degradation.
		// 20s gives the same kind of headroom Vue's 30s bound gives its own
		// slower cold start (#2176), without inventing a shared literal (#2194).
		verificationTimeoutMs: 20_000,
		installStrategy: "npm",
		packageName: "bash-language-server",
		binaryName: "bash-language-server",
	},
	{
		id: "fish-lsp",
		name: "Fish Language Server",
		checkCommand: "fish-lsp",
		checkArgs: ["--version"],
		installStrategy: "npm",
		packageName: "fish-lsp",
		binaryName: "fish-lsp",
	},
	{
		id: "cmake-language-server",
		name: "CMake Language Server",
		checkCommand: "cmake-language-server",
		checkArgs: ["--version"],
		installStrategy: "pip",
		packageName: "cmake-language-server>=0.1.11",
		binaryName: "cmake-language-server",
		// Upstream 0.1.11 (the latest release) imports `LanguageServer` from
		// `pygls.server`, a symbol pygls 2 removed, while declaring only
		// `pygls>=1.1.1` — so an unconstrained install resolves pygls 2.1.1 and
		// produces a launcher that cannot start. Measured against PyPI for the
		// nightly's interpreter (#3311): `pip download --python-version 3.12
		// cmake-language-server` → `pygls-2.1.1`; with this constraint →
		// `pygls-1.3.1` + `lsprotocol-2023.0.1`, and `cmake-language-server
		// --version` then prints `cmake-language-server 0.1.11` and exits 0.
		pipConstraints: ["pygls<2"],
	},
	{
		id: "yaml-language-server",
		name: "YAML Language Server",
		checkCommand: "yaml-language-server",
		checkArgs: ["--version"],
		installStrategy: "npm",
		packageName: "yaml-language-server",
		binaryName: "yaml-language-server",
	},
	{
		id: "vscode-json-language-server",
		name: "VSCode JSON Language Server",
		checkCommand: "vscode-json-language-server",
		checkArgs: ["--version"],
		// The #2188 sweep measured an 11,047ms cold `--version` start with closed
		// stdin — over the 10s installer default, so a cold or contended host can
		// see a false verification degradation before the binary ever answers.
		// 20s mirrors the bash-language-server bound above (#2194).
		verificationTimeoutMs: 20_000,
		installStrategy: "npm",
		packageName: "vscode-langservers-extracted",
		binaryName: "vscode-json-language-server",
	},
	{
		id: "vscode-html-languageserver-bin",
		name: "VSCode HTML Language Server",
		checkCommand: "vscode-html-language-server",
		checkArgs: ["--version"],
		installStrategy: "npm",
		packageName: "vscode-langservers-extracted",
		binaryName: "vscode-html-language-server",
	},
	{
		id: "htmlhint",
		autoInstall: true,
		name: "HTMLHint",
		checkCommand: "htmlhint",
		checkArgs: ["--version"],
		installStrategy: "npm",
		packageName: "htmlhint",
		binaryName: "htmlhint",
	},
	{
		id: "hadolint",
		autoInstall: true,
		name: "Hadolint",
		checkCommand: "hadolint",
		checkArgs: ["--version"],
		installStrategy: "github",
		binaryName: "hadolint",
		github: {
			repo: "hadolint/hadolint",
			assetMatch: (platform, arch) => {
				if (platform === "linux")
					return arch === "arm64" ? "linux-arm64" : "linux-x86_64";
				if (platform === "darwin")
					return arch === "arm64" ? "macos-arm64" : "macos-x86_64";
				if (platform === "win32") return "windows-x86_64.exe";
				return undefined;
			},
		},
	},
	{
		id: "helm",
		autoInstall: true,
		name: "Helm",
		checkCommand: "helm",
		// Probed against helm 4.3.0: `--version` exits 1 ("unknown flag"), `version --short` exits 0.
		checkArgs: ["version", "--short"],
		installStrategy: "github",
		binaryName: "helm",
		github: {
			repo: "helm/helm",
			// The GitHub release holds only `.asc` signatures (#5643); the
			// archives are served from get.helm.sh under the same names.
			derivedAsset: (tagName, assetSubstring) => {
				const name = `helm-${tagName}-${assetSubstring}`;
				return {
					name,
					browser_download_url: `https://get.helm.sh/${name}`,
				};
			},
			assetMatch: (platform, arch) => {
				// helm publishes per-OS archives: tar.gz for POSIX, zip for Windows.
				const cpu = arch === "arm64" ? "arm64" : "amd64";
				if (platform === "linux") return `linux-${cpu}.tar.gz`;
				if (platform === "darwin") return `darwin-${cpu}.tar.gz`;
				if (platform === "win32") return `windows-${cpu}.zip`;
				return undefined;
			},
			// Release archives nest the executable under an OS/arch directory;
			// the installer searches recursively and adds the Windows suffix.
			binaryInArchive: "helm",
		},
	},
	{
		// Opengrep: a single standalone binary per platform on GitHub releases —
		// no login, no telemetry (the reason for switching off Semgrep, #111).
		id: "opengrep",
		autoInstall: true,
		name: "Opengrep",
		checkCommand: "opengrep",
		checkArgs: ["--version"],
		installStrategy: "github",
		binaryName: "opengrep",
		github: {
			repo: "opengrep/opengrep",
			assetMatch: (platform, arch) => {
				// v2.0.0 renamed the assets (#5624); each also ships .cert and .sig
				// siblings, which `pickReleaseAsset` refuses. `releases/latest` is
				// the only release the installer reads, so the v1 names are not kept.
				if (platform === "linux")
					return arch === "arm64"
						? "opengrep_linux_aarch64"
						: "opengrep_linux_x86";
				if (platform === "darwin")
					return arch === "arm64" ? "opengrep_osx_arm64" : "opengrep_osx_x86";
				// One x86 Windows build; runs on arm64 Windows via emulation. It is
				// a zip: opengrep.exe plus the mingw DLLs it imports.
				if (platform === "win32") return "opengrep_windows_x86.zip";
				return undefined;
			},
			bundleArchiveDlls: true,
		},
	},
	{
		id: "vscode-css-languageserver",
		name: "VSCode CSS Language Server",
		checkCommand: "vscode-css-language-server",
		checkArgs: ["--version"],
		installStrategy: "npm",
		packageName: "vscode-langservers-extracted",
		binaryName: "vscode-css-language-server",
	},
	{
		id: "dockerfile-language-server-nodejs",
		name: "Dockerfile Language Server",
		checkCommand: "docker-langserver",
		checkArgs: ["--version"],
		installStrategy: "npm",
		packageName: "dockerfile-language-server-nodejs",
		binaryName: "docker-langserver",
	},
	{
		// #2722: intelephense has no CLI — its entry calls createConnection()
		// unconditionally — and Node prints the offending source line before the
		// error. The bundle is one ~4 MB minified line, so the transport-required
		// marker #208 rescues on lands at byte 4,154,741 of a 4,423,356-byte
		// stderr while Node truncates piped stderr at 1 MiB on exit. Measured on
		// intelephense@1.18.5, linux, Node v22.22.1:
		//   $ intelephense --version 2>&1 | wc -c              -> 1048576
		//   $ intelephense --version 2>&1 | grep -c "Connection input stream is not set" -> 0
		//   $ intelephense --version 2>err.txt; wc -c < err.txt -> 4423356
		// Same run over the alternatives, each with stdin closed the way
		// verifyToolBinary closes it (`input: ""`):
		//   --help, -v, --socket=0 -> identical dump (exit 1, 4423356 bytes,
		//     marker at 4154741, 1048576 through a pipe, marker absent)
		//   --stdio                -> exit 1 with ZERO bytes on either stream,
		//     so it carries no marker to rescue on either.
		// No checkArgs value produces a verdict. Verified spawn-free instead.
		id: "intelephense",
		name: "Intelephense",
		checkCommand: "intelephense",
		checkArgs: ["--version"],
		verification: "package-entry",
		installStrategy: "npm",
		packageName: "intelephense",
		binaryName: "intelephense",
	},
	{
		id: "@prisma/language-server",
		name: "Prisma Language Server",
		checkCommand: "prisma-language-server",
		checkArgs: ["--version"],
		// #2169: a real closed-stdin cold run measured 27,265ms, and a warm-cache
		// rerun still took 9,860ms — well past the 10s installer default. 40s
		// keeps the same margin-over-worst-observed ratio Vue's 30s bound uses
		// (#2176) rather than trimming it for a slower binary.
		verificationTimeoutMs: 40_000,
		installStrategy: "npm",
		packageName: "@prisma/language-server",
		binaryName: "prisma-language-server",
	},
	{
		id: "@vue/language-server",
		name: "Vue Language Server",
		checkCommand: "vue-language-server",
		checkArgs: ["--version"],
		// Vue's launcher loads the full language-service bundle before answering
		// --version. Its cold start exceeds the dispatch probe budget on some hosts
		// even though warm starts complete quickly (#2176).
		verificationTimeoutMs: 30_000,
		installStrategy: "npm",
		packageName: "@vue/language-server",
		binaryName: "vue-language-server",
	},
	{
		id: "svelte-language-server",
		name: "Svelte Language Server",
		checkCommand: "svelteserver",
		checkArgs: ["--version"],
		// #2169: a real closed-stdin cold run measured 12,410ms — over the 10s
		// installer default, matching the bash/JSON class of false verification
		// degradation from a cold-cache host (#2194). 20s mirrors that bound.
		verificationTimeoutMs: 20_000,
		installStrategy: "npm",
		packageName: "svelte-language-server",
		binaryName: "svelteserver",
	},
	{
		id: "markdownlint",
		autoInstall: true,
		name: "markdownlint-cli2",
		checkCommand: "markdownlint-cli2",
		// `--version` is interpreted as a file glob by markdownlint-cli2. Use
		// stdin with globs disabled so verification cannot scan the workspace.
		checkArgs: ["--no-globs", "-"],
		installStrategy: "npm",
		packageName: "markdownlint-cli2",
		binaryName: "markdownlint-cli2",
	},
	{
		id: "mypy",
		autoInstall: true,
		name: "mypy",
		checkCommand: "mypy",
		checkArgs: ["--version"],
		installStrategy: "pip",
		packageName: "mypy",
		binaryName: "mypy",
	},
	{
		id: "rubocop",
		name: "RuboCop",
		checkCommand: "rubocop",
		checkArgs: ["--version"],
		installStrategy: "gem",
		packageName: "rubocop",
		binaryName: "rubocop",
	},
	{
		id: "stylelint",
		autoInstall: true,
		name: "Stylelint",
		checkCommand: "stylelint",
		checkArgs: ["--version"],
		installStrategy: "npm",
		packageName: "stylelint",
		binaryName: "stylelint",
	},
	{
		id: "oxlint",
		autoInstall: true,
		name: "Oxlint",
		checkCommand: "oxlint",
		checkArgs: ["--version"],
		installStrategy: "npm",
		packageName: "oxlint",
		binaryName: "oxlint",
	},
	// GitHub release binaries
	{
		id: "shellcheck",
		autoInstall: true,
		name: "ShellCheck",
		checkCommand: "shellcheck",
		checkArgs: ["--version"],
		installStrategy: "github",
		binaryName: "shellcheck",
		github: {
			repo: "koalaman/shellcheck",
			assetMatch: (platform, arch) => {
				if (platform === "linux")
					return arch === "arm64"
						? "linux.aarch64.tar.xz"
						: "linux.x86_64.tar.xz";
				if (platform === "darwin")
					return arch === "arm64"
						? "darwin.aarch64.tar.xz"
						: "darwin.x86_64.tar.xz";
				if (platform === "win32") return "zip";
				return undefined;
			},
			binaryInArchive: "shellcheck",
		},
	},
	{
		id: "shfmt",
		autoInstall: true,
		name: "shfmt",
		checkCommand: "shfmt",
		checkArgs: ["--version"],
		installStrategy: "github",
		binaryName: "shfmt",
		github: {
			repo: "mvdan/sh",
			assetMatch: (platform, arch) => {
				if (platform === "linux")
					return arch === "arm64" ? "linux_arm64" : "linux_amd64";
				if (platform === "darwin")
					return arch === "arm64" ? "darwin_arm64" : "darwin_amd64";
				// No windows_arm64 build upstream (#5624): x64 via emulation.
				if (platform === "win32") return "windows_amd64.exe";
				return undefined;
			},
			// bare binary, no archive
		},
	},
	...MANAGED_GITHUB_FORMATTERS.map(managedGitHubFormatterTool),
	...MANAGED_MAVEN_FORMATTERS.map(managedMavenFormatterTool),
	{
		id: "rust-analyzer",
		name: "rust-analyzer",
		checkCommand: "rust-analyzer",
		checkArgs: ["--version"],
		installStrategy: "github",
		binaryName: "rust-analyzer",
		github: {
			repo: "rust-lang/rust-analyzer",
			assetMatch: (platform, arch) => {
				if (platform === "linux")
					return arch === "arm64"
						? "aarch64-unknown-linux-gnu.gz"
						: "x86_64-unknown-linux-gnu.gz";
				if (platform === "darwin")
					return arch === "arm64"
						? "aarch64-apple-darwin.gz"
						: "x86_64-apple-darwin.gz";
				if (platform === "win32") return "x86_64-pc-windows-msvc.zip";
				return undefined;
			},
			// Linux/macOS: bare .gz; Windows: .zip archive containing rust-analyzer.exe
		},
	},
	{
		// Alternate JS/TS LSP (fallback when the `typescript` server is unavailable
		// or disabled — e.g. Deno projects). Used as a managedToolId by DenoServer.
		// Every platform ships a .zip containing the `deno` binary (the github
		// strategy extracts it, as it does for rust-analyzer's Windows .zip).
		id: "deno",
		name: "Deno",
		checkCommand: "deno",
		checkArgs: ["--version"],
		installStrategy: "github",
		binaryName: "deno",
		github: {
			repo: "denoland/deno",
			assetMatch: (platform, arch) => {
				if (platform === "linux")
					return arch === "arm64"
						? "deno-aarch64-unknown-linux-gnu.zip"
						: "deno-x86_64-unknown-linux-gnu.zip";
				if (platform === "darwin")
					return arch === "arm64"
						? "deno-aarch64-apple-darwin.zip"
						: "deno-x86_64-apple-darwin.zip";
				// Windows ships only x86_64 (runs under emulation on arm64).
				if (platform === "win32") return "deno-x86_64-pc-windows-msvc.zip";
				return undefined;
			},
		},
	},
	{
		id: "golangci-lint",
		autoInstall: true,
		name: "golangci-lint",
		checkCommand: "golangci-lint",
		checkArgs: ["--version"],
		installStrategy: "github",
		binaryName: "golangci-lint",
		github: {
			repo: "golangci/golangci-lint",
			assetMatch: (platform, arch) => {
				if (platform === "linux")
					return arch === "arm64" ? "linux-arm64.tar.gz" : "linux-amd64.tar.gz";
				if (platform === "darwin")
					return arch === "arm64"
						? "darwin-arm64.tar.gz"
						: "darwin-amd64.tar.gz";
				if (platform === "win32")
					return arch === "arm64" ? "windows-arm64.zip" : "windows-amd64.zip";
				return undefined;
			},
			binaryInArchive: "golangci-lint",
		},
	},
	{
		id: "ktlint",
		autoInstall: true,
		name: "ktlint",
		checkCommand: "ktlint",
		checkArgs: ["--version"],
		installStrategy: "github",
		binaryName: "ktlint",
		github: {
			// ktlint ships a self-executable `ktlint` (a JAR with a shell preamble)
			// for Linux/macOS, plus a `ktlint.bat` wrapper for Windows that runs
			// `java -jar %~dp0ktlint`. On Windows BOTH files are needed: the .bat AND
			// the `ktlint` jar it wraps (#218). No arm64-specific asset.
			repo: "pinterest/ktlint",
			assetMatch: (platform, _arch) => {
				if (platform === "linux") return "ktlint";
				if (platform === "darwin") return "ktlint";
				if (platform === "win32") return "ktlint.bat";
				return undefined;
			},
			extraAssets: (platform) => (platform === "win32" ? ["ktlint"] : []),
			runtime: "java",
		},
	},
	{
		// ktfmt (Meta's opinionated Kotlin formatter) ships only as a Maven-Central
		// fat JAR — no native binary, no npm package — so it uses the maven strategy
		// (#129). Run via a `java -jar` launcher; requires a JRE.
		id: "ktfmt",
		autoInstall: true,
		name: "ktfmt",
		checkCommand: "ktfmt",
		checkArgs: ["--version"],
		installStrategy: "maven",
		binaryName: "ktfmt",
		maven: {
			groupId: "com.facebook",
			artifactId: "ktfmt",
			version: "0.63",
			classifier: "with-dependencies",
		},
	},
	{
		// SpotBugs (bytecode bug-pattern analyzer for Java/Kotlin/Scala/Groovy)
		// ships as a distribution archive — a lib/ of many JARs + bin/ launchers,
		// NOT a runnable fat JAR — so it uses the archive strategy, not maven
		// (refs #133). Requires a JRE (`runtime`: no download without one).
		id: "spotbugs",
		autoInstall: true,
		name: "SpotBugs",
		checkCommand: "spotbugs",
		// Probed against spotbugs 4.10.2 (JRE 21): `--version` exits 1 ("Unknown option"), `-version` prints 4.10.2.
		checkArgs: ["-version"],
		installStrategy: "archive",
		binaryName: "spotbugs",
		archive: {
			url: "https://github.com/spotbugs/spotbugs/releases/download/4.10.2/spotbugs-4.10.2.tgz",
			kind: "tgz",
			launcher: "bin/spotbugs",
			runtime: "java",
			sha256: {
				"https://github.com/spotbugs/spotbugs/releases/download/4.10.2/spotbugs-4.10.2.tgz":
					"63d7687c35fba12cbc8e55ec2a889a2bbf1b9be299dea91f2b0d351dc285308a",
			},
		},
	},
	{
		// kotlin-language-server (fwcd, #3400) — a platform-agnostic launcher ZIP
		// (`server/{bin,lib}`, 87 MB) whose `bin/kotlin-language-server` script
		// starts a JVM on ANY argument and has no stable `--version`, so it is
		// verified at install by manifest, not by spawn: the pinned sha256, the
		// launcher on disk with an exec bit, and `java` on PATH or JAVA_HOME before
		// the download (`verification: "tree-manifest"`). The 2025 release publishes
		// no digest, so its pin is trust-on-first-use (the hash of the download). The initialize handshake is the nightly
		// tool-smoke `kotlin` row. fwcd 1.3.13 (2025-01-18) rather than JetBrains'
		// kotlin-lsp (v263.4702.0): its CDN ships the macOS standalone archives as
		// `.sit`, which this installer's tar/unzip paths cannot
		// extract, and its six per-platform archives would need six pins.
		id: "kotlin-language-server",
		name: "Kotlin Language Server",
		checkCommand: "kotlin-language-server",
		checkArgs: ["--version"],
		installStrategy: "archive",
		binaryName: "kotlin-language-server",
		verification: "tree-manifest",
		archive: {
			url: "https://github.com/fwcd/kotlin-language-server/releases/download/1.3.13/server.zip",
			kind: "zip",
			launcher: "bin/kotlin-language-server",
			runtime: "java",
			sha256: {
				"https://github.com/fwcd/kotlin-language-server/releases/download/1.3.13/server.zip":
					"4fe7d71d087b307c7869036171bd9d8c6a4284cd7c25b89098b0a24eb2d9b6d2",
			},
		},
	},
	{
		// PowerShell Editor Services (#278). NOT a single binary — a multi-folder
		// PowerShell MODULE BUNDLE launched via `pwsh Start-EditorServices.ps1
		// -Stdio` (see PowerShellServer.spawn). archive TREE BUNDLE: the release zip
		// extracts sibling module dirs (PowerShellEditorServices/, PSReadLine/,
		// PSScriptAnalyzer/) at the root with no wrapping dir, so stripComponents:0
		// + no launcher — the whole tree is kept and resolved to its extract dir.
		// checkCommand "pwsh" documents the runtime but is unused for resolution
		// (tree bundles resolve only via the extract dir + treeMarker).
		id: "powershell-editor-services",
		name: "PowerShell Editor Services",
		checkCommand: "pwsh",
		checkArgs: [
			"-NoProfile",
			"-Command",
			"$PSVersionTable.PSVersion.ToString()",
		],
		installStrategy: "archive",
		binaryName: "powershell-editor-services",
		archive: {
			url: "https://github.com/PowerShell/PowerShellEditorServices/releases/download/v4.6.0/PowerShellEditorServices.zip",
			kind: "zip",
			stripComponents: 0,
			treeMarker: "PowerShellEditorServices/Start-EditorServices.ps1",
			sha256: {
				"https://github.com/PowerShell/PowerShellEditorServices/releases/download/v4.6.0/PowerShellEditorServices.zip":
					"0d91898f73d4faeb64291336f6386f0c890a933df012827571adf7008480a04a",
			},
		},
	},
	{
		// clangd (C/C++/Obj-C LSP, #241) — a self-contained native TREE BUNDLE: the
		// release zip wraps `clangd_<ver>/{bin,lib}` (bin/clangd[.exe] + the bundled
		// libclang headers under lib/), so stripComponents:1 drops the version dir and
		// the whole tree is kept (no launcher). Unlike PSES there is no external
		// runtime — CppServer launches `<bundle>/bin/clangd` directly. checkCommand
		// documents the binary but is unused for resolution (tree bundles resolve only
		// via the extract dir + treeMarker). Platform-matched url: clangd ships x64
		// prebuilts; arm runs the x64 build under Rosetta/emulation (darwin/win32),
		// while linux/arm64 has no official build → undefined (graceful unavailable).
		id: "clangd",
		name: "clangd",
		checkCommand: "clangd",
		checkArgs: ["--version"],
		installStrategy: "archive",
		binaryName: "clangd",
		archive: {
			url: (platform, arch) => {
				const version = "22.1.0";
				const base = `https://github.com/clangd/clangd/releases/download/${version}`;
				if (platform === "linux")
					return arch === "x64"
						? `${base}/clangd-linux-${version}.zip`
						: undefined;
				if (platform === "darwin") return `${base}/clangd-mac-${version}.zip`;
				if (platform === "win32")
					return `${base}/clangd-windows-${version}.zip`;
				return undefined;
			},
			kind: "zip",
			stripComponents: 1,
			treeMarker: "bin",
			sha256: {
				"https://github.com/clangd/clangd/releases/download/22.1.0/clangd-linux-22.1.0.zip":
					"c54e57dbff3ccc9e8352367ddb7030ad3f624073ec58c7477424e7919f578572",
				"https://github.com/clangd/clangd/releases/download/22.1.0/clangd-mac-22.1.0.zip":
					"71eddc5303da9a5bc5e8b509488b5b2c5acf45f20e33b8394e71a12a56d67198",
				"https://github.com/clangd/clangd/releases/download/22.1.0/clangd-windows-22.1.0.zip":
					"e31e271fe11f6dcd7cf87ca74be4a12788ff8ce5a0b07762583e335c058e939a",
			},
		},
	},
	{
		// lua-language-server (#564, split from #241) — same self-contained native
		// TREE BUNDLE shape as clangd: bin/lua-language-server[.exe] + bundled
		// locale/meta files, no external runtime. UNLIKE clangd, the release
		// archive has NO wrapping version dir (verified by inspecting the actual
		// 3.18.2 linux-x64 .tar.gz and win32-x64 .zip contents: `bin/`, `LICENSE`,
		// `locale/`, … sit at archive root) — so stripComponents:0, not 1.
		// LuaServer launches `<bundle>/bin/lua-language-server` directly.
		// checkCommand documents the binary but is unused for resolution (tree
		// bundles resolve only via the extract dir + treeMarker). Platform-matched
		// url: LuaLS publishes darwin/linux x64+arm64 and win32 x64 (no win32/arm64
		// build as of 3.18.2 → undefined, graceful unavailable); asset naming
		// verified against the live GitHub release listing, not guessed.
		id: "lua-language-server",
		name: "lua-language-server",
		checkCommand: "lua-language-server",
		checkArgs: ["--version"],
		installStrategy: "archive",
		binaryName: "lua-language-server",
		archive: {
			url: (platform, arch) => {
				const version = "3.18.2";
				const base = `https://github.com/LuaLS/lua-language-server/releases/download/${version}`;
				if (platform === "linux")
					return arch === "arm64"
						? `${base}/lua-language-server-${version}-linux-arm64.tar.gz`
						: `${base}/lua-language-server-${version}-linux-x64.tar.gz`;
				if (platform === "darwin")
					return arch === "arm64"
						? `${base}/lua-language-server-${version}-darwin-arm64.tar.gz`
						: `${base}/lua-language-server-${version}-darwin-x64.tar.gz`;
				if (platform === "win32")
					return arch === "arm64"
						? undefined
						: `${base}/lua-language-server-${version}-win32-x64.zip`;
				return undefined;
			},
			kind: (platform) => (platform === "win32" ? "zip" : "tgz"),
			stripComponents: 0,
			treeMarker: "bin",
			sha256: {
				"https://github.com/LuaLS/lua-language-server/releases/download/3.18.2/lua-language-server-3.18.2-linux-arm64.tar.gz":
					"273af33f26f4a1143f27c96d9f9e1188aba619c71e0807042134f66b4bd27f24",
				"https://github.com/LuaLS/lua-language-server/releases/download/3.18.2/lua-language-server-3.18.2-linux-x64.tar.gz":
					"ca71415dd19f19e30aaa35a4915aefca9fdb5fec31b98331cc3d77f778d539c5",
				"https://github.com/LuaLS/lua-language-server/releases/download/3.18.2/lua-language-server-3.18.2-darwin-arm64.tar.gz":
					"cec99d70b1f612acec4a10a79a03664e3aa0c229d4d8a586cb3f928ec37d509e",
				"https://github.com/LuaLS/lua-language-server/releases/download/3.18.2/lua-language-server-3.18.2-darwin-x64.tar.gz":
					"e26cfefe423dd7326fc7c649539e4d4aaa4f35f34d2fefd8af2ed7090b72c556",
				"https://github.com/LuaLS/lua-language-server/releases/download/3.18.2/lua-language-server-3.18.2-win32-x64.zip":
					"a4439a8f5e8e9e6505c11f045a7bf45db602124a1e246371c1dbe34924f3cf71",
			},
		},
	},
	{
		id: "actionlint",
		autoInstall: true,
		name: "actionlint",
		checkCommand: "actionlint",
		checkArgs: ["--version"],
		installStrategy: "github",
		binaryName: "actionlint",
		github: {
			repo: "rhysd/actionlint",
			assetMatch: (platform, arch) => {
				if (platform === "linux")
					return arch === "arm64" ? "linux_arm64.tar.gz" : "linux_amd64.tar.gz";
				if (platform === "darwin")
					return arch === "arm64"
						? "darwin_arm64.tar.gz"
						: "darwin_amd64.tar.gz";
				if (platform === "win32")
					return arch === "arm64" ? "windows_arm64.zip" : "windows_amd64.zip";
				return undefined;
			},
			binaryInArchive: "actionlint",
		},
	},
	{
		// zizmor: GitHub Actions workflow security scanner that speaks LSP (#272).
		// cargo-dist release archives, one per target triple, each holding a single
		// `zizmor` binary (extracted via the recursive binary find). Online audits
		// (known-vulnerable-actions, unpinned-uses, …) need a GitHub token — the LSP
		// spawn forwards one via resolveZizmorGitHubToken (clients/zizmor-config.ts).
		id: "zizmor",
		name: "zizmor",
		checkCommand: "zizmor",
		checkArgs: ["--version"],
		installStrategy: "github",
		binaryName: "zizmor",
		github: {
			repo: "zizmorcore/zizmor",
			assetMatch: (platform, arch) => {
				if (platform === "linux")
					return arch === "arm64"
						? "aarch64-unknown-linux-gnu.tar.gz"
						: "x86_64-unknown-linux-gnu.tar.gz";
				if (platform === "darwin")
					return arch === "arm64"
						? "aarch64-apple-darwin.tar.gz"
						: "x86_64-apple-darwin.tar.gz";
				// One x86 Windows build; arm64 Windows runs it under emulation.
				if (platform === "win32") return "x86_64-pc-windows-msvc.zip";
				return undefined;
			},
			binaryInArchive: "zizmor",
		},
	},
	{
		// typos-lsp: source-code spell checker that speaks LSP (#283). cargo-dist
		// release archives, one per target triple, each holding a single `typos-lsp`
		// binary (extracted via the recursive binary find). NO token / network — the
		// dictionary is compiled in. The binary takes no `--version` (it ignores args
		// and serves the LSP on stdin/stdout); the PATH probe ignores checkArgs and
		// verifyToolBinary runs with stdin:ignore so the server gets EOF and exits.
		id: "typos-lsp",
		name: "typos-lsp",
		checkCommand: "typos-lsp",
		checkArgs: ["--version"],
		installStrategy: "github",
		binaryName: "typos-lsp",
		github: {
			repo: "tekumara/typos-lsp",
			assetMatch: (platform, arch) => {
				if (platform === "linux")
					return arch === "arm64"
						? "aarch64-unknown-linux-gnu.tar.gz"
						: "x86_64-unknown-linux-gnu.tar.gz";
				if (platform === "darwin")
					return arch === "arm64"
						? "aarch64-apple-darwin.tar.gz"
						: "x86_64-apple-darwin.tar.gz";
				if (platform === "win32")
					// Native win-arm64 build (one better than zizmor, which emulates).
					return arch === "arm64"
						? "aarch64-pc-windows-msvc.zip"
						: "x86_64-pc-windows-msvc.zip";
				return undefined;
			},
			binaryInArchive: "typos-lsp",
		},
	},
	{
		// fallow-lsp (#4929): the TS/JS dead-code, duplication and cycle analyzer's
		// LSP server, an OPT-IN language-scoped auxiliary (`--lens-fallow`). One
		// release archive per target holds four sibling binaries (`fallow`,
		// `fallow-lsp`, `fallow-mcp`, `fallow-similar-code`) at the archive root
		// (verified on the 3.37.0 tar.gz and zip listings), so this is a native TREE
		// BUNDLE like clangd and FallowServer launches `<bundle>/fallow-lsp`. The
		// version is pinned and every archive is checked against its sha256 before
		// extraction (a mismatch or an unpinned URL refuses the install). The
		// release's `SHA256SUMS` lists only the VS Code extension files, so the pins
		// are the per-asset digests GitHub publishes (`gh api
		// repos/fallow-rs/fallow/releases/tags/v3.37.0 --jq
		// '.assets[]|[.name,.digest]|@tsv'`), each re-computed here from the
		// downloaded bytes. The tree marker is the `fallow-lsp` binary itself
		// (`fallow-lsp.exe` on Windows). Linux uses the gnu build (needs glibc 2.30);
		// Windows arm64 has its own build.
		id: "fallow-lsp",
		name: "fallow-lsp",
		checkCommand: "fallow-lsp",
		checkArgs: ["--version"],
		installStrategy: "archive",
		binaryName: "fallow-lsp",
		archive: {
			url: (platform, arch) => {
				const base =
					"https://github.com/fallow-rs/fallow/releases/download/v3.37.0";
				if (arch !== "x64" && arch !== "arm64") return undefined;
				if (platform === "linux")
					return arch === "arm64"
						? `${base}/fallow-aarch64-unknown-linux-gnu.tar.gz`
						: `${base}/fallow-x86_64-unknown-linux-gnu.tar.gz`;
				if (platform === "darwin")
					return arch === "arm64"
						? `${base}/fallow-aarch64-apple-darwin.tar.gz`
						: `${base}/fallow-x86_64-apple-darwin.tar.gz`;
				if (platform === "win32")
					return arch === "arm64"
						? `${base}/fallow-aarch64-pc-windows-msvc.zip`
						: `${base}/fallow-x86_64-pc-windows-msvc.zip`;
				return undefined;
			},
			kind: (platform) => (platform === "win32" ? "zip" : "tgz"),
			stripComponents: 0,
			treeMarker: (platform) =>
				platform === "win32" ? "fallow-lsp.exe" : "fallow-lsp",
			sha256: {
				"https://github.com/fallow-rs/fallow/releases/download/v3.37.0/fallow-aarch64-unknown-linux-gnu.tar.gz":
					"cbbf98681687fd2f43be852f15aab8ad34fb51cf6f7e354d3bdc1a9b7cba9c5a",
				"https://github.com/fallow-rs/fallow/releases/download/v3.37.0/fallow-x86_64-unknown-linux-gnu.tar.gz":
					"7c09d9b7812be030951f75ebfdd98a4e23ecaee6260c34d7e7f3a6c28a0c3cf0",
				"https://github.com/fallow-rs/fallow/releases/download/v3.37.0/fallow-aarch64-apple-darwin.tar.gz":
					"02caed6d3da52ea5ffff84b8619bc399a9302c5c6748633177db64005895a159",
				"https://github.com/fallow-rs/fallow/releases/download/v3.37.0/fallow-x86_64-apple-darwin.tar.gz":
					"abf1897d6521dbd8fbfb01a4add5070538fdb7cde049090f991780fd3576acc6",
				"https://github.com/fallow-rs/fallow/releases/download/v3.37.0/fallow-aarch64-pc-windows-msvc.zip":
					"26529ecf3a031c01d13adbdbf831ba627c20cf5e4ff95000a1b6ec1497513c83",
				"https://github.com/fallow-rs/fallow/releases/download/v3.37.0/fallow-x86_64-pc-windows-msvc.zip":
					"f20ad53eb2190e9ab04288a58068f568699757744fccf5adca216a5250789134",
			},
		},
	},
	{
		id: "tflint",
		autoInstall: true,
		name: "tflint",
		checkCommand: "tflint",
		checkArgs: ["--version"],
		installStrategy: "github",
		binaryName: "tflint",
		github: {
			repo: "terraform-linters/tflint",
			// No windows_arm64 build upstream (#5624): x64 via emulation.
			assetMatch: archAssetMatch({
				...OS_ARCH_ZIP_ASSETS,
				win32: { x64: "windows_amd64.zip", arm64: "windows_amd64.zip" },
			}),
			binaryInArchive: "tflint",
		},
	},
	{
		// Terragrunt ships a bare native binary per platform on GitHub releases.
		// Windows arm64 uses the x64 binary through Windows' built-in emulation —
		// there is no terragrunt_windows_arm64.exe upstream.
		id: "terragrunt",
		autoInstall: true,
		name: "terragrunt",
		checkCommand: "terragrunt",
		checkArgs: ["--version"],
		installStrategy: "github",
		binaryName: "terragrunt",
		github: {
			repo: "gruntwork-io/terragrunt",
			assetMatch: archAssetMatch({
				linux: {
					x64: "terragrunt_linux_amd64",
					arm64: "terragrunt_linux_arm64",
				},
				darwin: {
					x64: "terragrunt_darwin_amd64",
					arm64: "terragrunt_darwin_arm64",
				},
				win32: {
					x64: "terragrunt_windows_amd64.exe",
					arm64: "terragrunt_windows_amd64.exe",
				},
			}),
			// bare binary — no binaryInArchive
		},
	},
	{
		id: "gitleaks",
		name: "gitleaks",
		checkCommand: "gitleaks",
		// Probed against gitleaks 8.30.1: `--version` exits 0.
		checkArgs: ["--version"],
		installStrategy: "github",
		binaryName: "gitleaks",
		github: {
			repo: "gitleaks/gitleaks",
			// gitleaks asset naming uses `x64` not `amd64` (unlike most Go-built
			// tools). Substring match is exact-enough — release assets are
			// named e.g. `gitleaks_8.18.4_linux_x64.tar.gz`.
			assetMatch: archAssetMatch({
				linux: { x64: "linux_x64.tar.gz", arm64: "linux_arm64.tar.gz" },
				darwin: { x64: "darwin_x64.tar.gz", arm64: "darwin_arm64.tar.gz" },
				win32: { x64: "windows_x64.zip", arm64: "windows_arm64.zip" },
			}),
			binaryInArchive: "gitleaks",
		},
	},
	{
		id: "trivy",
		autoInstall: true,
		name: "Trivy",
		checkCommand: "trivy",
		checkArgs: ["--version"],
		installStrategy: "github",
		binaryName: "trivy",
		github: {
			repo: "aquasecurity/trivy",
			// Trivy asset naming is `trivy_<ver>_<OS>-<bits>.{tar.gz,zip}` with a
			// capitalized OS and `64bit`/`ARM64` arch tokens — e.g.
			// `trivy_0.71.2_Linux-64bit.tar.gz`, `trivy_0.71.2_macOS-ARM64.tar.gz`.
			// No windows-arm64 asset exists (win32.arm64 omitted), so (like
			// swiftlint) trivy is absent from GITHUB_TOOLS and covered by the
			// weaker "at least one platform" guard.
			assetMatch: archAssetMatch({
				linux: { x64: "Linux-64bit.tar.gz", arm64: "Linux-ARM64.tar.gz" },
				darwin: { x64: "macOS-64bit.tar.gz", arm64: "macOS-ARM64.tar.gz" },
				win32: { x64: "windows-64bit.zip" },
			}),
			binaryInArchive: "trivy",
		},
	},
	{
		id: "swiftlint",
		autoInstall: true,
		name: "SwiftLint",
		checkCommand: "swiftlint",
		checkArgs: ["--version"],
		installStrategy: "github",
		binaryName: "swiftlint",
		github: {
			repo: "realm/SwiftLint",
			assetMatch: (platform, arch) => {
				if (platform === "darwin") return "portable_swiftlint.zip";
				if (platform === "linux")
					return arch === "arm64"
						? "swiftlint_linux_arm64.zip"
						: "swiftlint_linux_amd64.zip";
				return undefined;
			},
			binaryInArchive: "swiftlint",
		},
	},
	{
		id: "taplo",
		autoInstall: true,
		name: "taplo",
		checkCommand: "taplo",
		checkArgs: ["--version"],
		installStrategy: "github",
		binaryName: "taplo",
		github: {
			repo: "tamasfe/taplo",
			assetMatch: (platform, arch) => {
				if (platform === "linux")
					return arch === "arm64"
						? "taplo-linux-aarch64.gz"
						: "taplo-linux-x86_64.gz";
				if (platform === "darwin")
					return arch === "arm64"
						? "taplo-darwin-aarch64.gz"
						: "taplo-darwin-x86_64.gz";
				if (platform === "win32") return "taplo-windows-x86_64.gz";
				return undefined;
			},
		},
	},
	{
		id: "vale",
		name: "Vale",
		checkCommand: "vale",
		checkArgs: ["--version"],
		installStrategy: "github",
		binaryName: "vale",
		github: {
			repo: "vale-cli/vale",
			assetMatch: (platform, arch) => {
				// The installer reads `releases/latest`, so the asset name carries no
				// version (a pinned 3.14.2 matched nothing once latest moved, #5624).
				if (platform === "linux")
					return arch === "arm64"
						? "_Linux_arm64.tar.gz"
						: "_Linux_64-bit.tar.gz";
				if (platform === "darwin")
					return arch === "arm64"
						? "_macOS_arm64.tar.gz"
						: "_macOS_64-bit.tar.gz";
				if (platform === "win32") return "_Windows_64-bit.zip";
				return undefined;
			},
			binaryInArchive: "vale",
		},
	},
	{
		id: "terraform-ls",
		name: "terraform-ls",
		checkCommand: "terraform-ls",
		// Probed against terraform-ls 0.39.0: `--version` exits 0.
		checkArgs: ["--version"],
		installStrategy: "github",
		binaryName: "terraform-ls",
		github: {
			repo: "hashicorp/terraform-ls",
			derivedAsset: (tagName, assetSubstring) => {
				const version = tagName.replace(/^v/, "").trim();
				if (!version) return undefined;
				const name = `terraform-ls_${version}_${assetSubstring}`;
				return {
					name,
					browser_download_url: `https://releases.hashicorp.com/terraform-ls/${version}/${name}`,
				};
			},
			assetMatch: archAssetMatch(OS_ARCH_ZIP_ASSETS),
			binaryInArchive: "terraform-ls",
		},
	},
	{
		id: "zls",
		name: "zls",
		checkCommand: "zls",
		checkArgs: ["--version"],
		installStrategy: "github",
		binaryName: "zls",
		github: {
			repo: "zigtools/zls",
			assetMatch: (platform, arch) => {
				if (platform === "linux")
					return arch === "arm64"
						? "aarch64-linux.tar.xz"
						: "x86_64-linux.tar.xz";
				if (platform === "darwin")
					return arch === "arm64"
						? "aarch64-macos.tar.xz"
						: "x86_64-macos.tar.xz";
				if (platform === "win32")
					return arch === "arm64"
						? "aarch64-windows.zip"
						: "x86_64-windows.zip";
				return undefined;
			},
			binaryInArchive: "zls",
		},
	},
	{
		// clojure-lsp ships a self-contained native (GraalVM) binary per platform
		// on GitHub releases — no JVM needed. Used as managedToolId by ClojureServer.
		// The .zip carries the bare binary (located recursively on extract).
		id: "clojure-lsp",
		name: "clojure-lsp",
		checkCommand: "clojure-lsp",
		checkArgs: ["--version"],
		installStrategy: "github",
		binaryName: "clojure-lsp",
		github: {
			repo: "clojure-lsp/clojure-lsp",
			assetMatch: (platform, arch) => {
				if (platform === "linux")
					return arch === "arm64"
						? "native-linux-aarch64.zip"
						: "native-linux-amd64.zip";
				if (platform === "darwin")
					return arch === "arm64"
						? "native-macos-aarch64.zip"
						: "native-macos-amd64.zip";
				// Only an x86_64 Windows native build; runs on arm64 via emulation.
				if (platform === "win32") return "native-windows-amd64.zip";
				return undefined;
			},
			binaryInArchive: "clojure-lsp",
		},
	},
	{
		// CUE ships a single native binary per platform on GitHub releases;
		// the LSP runs via `cue lsp serve`. Used as managedToolId by CueServer.
		id: "cue",
		name: "CUE",
		checkCommand: "cue",
		// Probed locally with CUE v0.17.1: `cue version` exits 0.
		checkArgs: ["version"],
		installStrategy: "github",
		binaryName: "cue",
		github: {
			repo: "cue-lang/cue",
			assetMatch: (platform, arch) => {
				if (platform === "linux")
					return arch === "arm64" ? "linux_arm64.tar.gz" : "linux_amd64.tar.gz";
				if (platform === "darwin")
					return arch === "arm64"
						? "darwin_arm64.tar.gz"
						: "darwin_amd64.tar.gz";
				if (platform === "win32")
					return arch === "arm64" ? "windows_arm64.zip" : "windows_amd64.zip";
				return undefined;
			},
			binaryInArchive: "cue",
		},
	},
	{
		// gleam ships a single static binary per platform on GitHub releases; the
		// LSP runs via `gleam lsp`. Used as managedToolId by GleamServer. The linux
		// build is a FLAT musl tarball (a bare `gleam`), handled by the recursive
		// tar-binary lookup in installGitHubTool.
		id: "gleam",
		name: "Gleam",
		checkCommand: "gleam",
		checkArgs: ["--version"],
		installStrategy: "github",
		binaryName: "gleam",
		github: {
			repo: "gleam-lang/gleam",
			assetMatch: (platform, arch) => {
				if (platform === "linux")
					return arch === "arm64"
						? "aarch64-unknown-linux-musl.tar.gz"
						: "x86_64-unknown-linux-musl.tar.gz";
				if (platform === "darwin")
					return arch === "arm64"
						? "aarch64-apple-darwin.tar.gz"
						: "x86_64-apple-darwin.tar.gz";
				if (platform === "win32")
					return arch === "arm64"
						? "aarch64-pc-windows-msvc.zip"
						: "x86_64-pc-windows-msvc.zip";
				return undefined;
			},
			binaryInArchive: "gleam",
		},
	},
	{
		// Tinymist publishes cargo-dist archives containing the `tinymist` binary
		// for the supported desktop targets. The LSP server uses `tinymist lsp`.
		id: "tinymist",
		name: "Tinymist",
		checkCommand: "tinymist",
		checkArgs: ["--version"],
		installStrategy: "github",
		binaryName: "tinymist",
		github: {
			repo: "Myriad-Dreamin/tinymist",
			assetMatch: archAssetMatch({
				linux: {
					x64: "tinymist-x86_64-unknown-linux-gnu.tar.gz",
					arm64: "tinymist-aarch64-unknown-linux-gnu.tar.gz",
				},
				darwin: {
					x64: "tinymist-x86_64-apple-darwin.tar.gz",
					arm64: "tinymist-aarch64-apple-darwin.tar.gz",
				},
				win32: {
					x64: "tinymist-x86_64-pc-windows-msvc.zip",
					arm64: "tinymist-aarch64-pc-windows-msvc.zip",
				},
			}),
			binaryInArchive: "tinymist",
		},
	},
	{
		// marksman ships a single BARE (uncompressed) binary per platform on GitHub
		// releases — no archive, so it lands via the bare-binary branch of
		// installGitHubTool (the `else` that writes the asset directly, like shfmt).
		// Used as managedToolId by MarksmanServer; LSP entrypoint is `marksman
		// server` (stdio). macOS ships a universal binary; Windows has only x64
		// (runs on arm64 via emulation) — so all six platform/arch combos resolve.
		id: "marksman",
		name: "Marksman",
		checkCommand: "marksman",
		checkArgs: ["--version"],
		installStrategy: "github",
		binaryName: "marksman",
		github: {
			repo: "artempyanykh/marksman",
			assetMatch: (platform, arch) => {
				if (platform === "linux")
					return arch === "arm64"
						? "marksman-linux-arm64"
						: "marksman-linux-x64";
				if (platform === "darwin") return "marksman-macos";
				if (platform === "win32") return "marksman.exe";
				return undefined;
			},
			// bare binary — no binaryInArchive
		},
	},
	{
		// Expert ships a bare native binary per platform on GitHub releases. Its
		// `--stdio` flag is required to start the LSP transport. Windows arm64 uses
		// the x64 binary through Windows' built-in x64 emulation.
		id: "expert",
		name: "Expert",
		checkCommand: "expert",
		checkArgs: ["--version"],
		installStrategy: "github",
		binaryName: "expert",
		github: {
			repo: "expert-lsp/expert",
			assetMatch: (platform, arch) => {
				if (arch !== "x64" && arch !== "arm64") return undefined;
				if (platform === "linux")
					return arch === "arm64" ? "expert_linux_arm64" : "expert_linux_amd64";
				if (platform === "darwin")
					return arch === "arm64"
						? "expert_darwin_arm64"
						: "expert_darwin_amd64";
				if (platform === "win32") return "expert_windows_amd64.exe";
				return undefined;
			},
			// bare binary — no binaryInArchive
		},
	},
];

/** Return the bounded managed-binary verification budget for a registered tool. */
export function getToolVerificationTimeout(tool: ToolDefinition): number {
	return tool.verificationTimeoutMs ?? 10_000;
}

const ensureInFlight = new Map<string, Promise<string | undefined>>();
const installFailureReasons = new Map<string, string>();

/** Last honest install refusal/failure reason for callers that need diagnostics. */
export function getInstallFailureReason(toolId: string): string | undefined {
	return installFailureReasons.get(toolId);
}

/**
 * What the last install attempt for a tool actually DID (#1500 review).
 *
 * `installFailureReasons` cannot reliably answer this on its own: it started as
 * a REFUSAL map (written by the `PI_LENS_DISABLE_TOOL_INSTALL` branches and the
 * install-lock skip) and #2638 added writers on the npm/pip/gem genuine-failure
 * paths too (so a caller that specifically needs the installer's own error TEXT
 * for a KNOWN failure — e.g. the tool-smoke lane's row detail — can read it),
 * but it still says nothing for github/maven/archive failures, and a decline
 * can still overwrite a stale failure's entry or vice versa across calls.
 * Inferring ATTEMPT-NESS (did an install even run) from presence-in-this-map
 * would still invert the answer in both directions — so that question is
 * answered here instead, explicitly, at each branch that knows it, and a
 * caller that needs to tell "genuinely failed" from "declined"/"skipped" MUST
 * gate on `outcome` first and treat `installFailureReasons`/`reason` as detail
 * only, never as the yes/no signal itself.
 *
 *   * `succeeded`  — an install ran and reported success.
 *   * `failed`     — an install ran and did not succeed. The retry candidate.
 *   * `unavailable` — the install cannot run on this platform. Nothing ran.
 *   * `declined`   — policy said no: kill switch, `allowInstall: false`, project
 *                    trust, an unknown tool id. Nothing ran.
 *   * `skipped`    — another process holds the install lock. Nothing ran.
 */
export type InstallAttemptOutcome =
	| "succeeded"
	| "failed"
	| "unavailable"
	| "declined"
	| "skipped";

export interface InstallAttempt {
	outcome: InstallAttemptOutcome;
	/** Why, when there is something to say. */
	reason?: string;
	/** Epoch ms, so a caller can tell a fresh record from a stale one. */
	at: number;
}

const installAttempts = new Map<string, InstallAttempt>();

function noteInstallAttempt(
	toolId: string,
	outcome: InstallAttemptOutcome,
	reason?: string,
): void {
	installAttempts.set(toolId, { outcome, reason, at: Date.now() });
}

/** Record an outcome only if this attempt has not already recorded its own. */
function noteInstallAttemptIfUnrecorded(
	toolId: string,
	outcome: InstallAttemptOutcome,
	reason?: string,
): void {
	if (installAttempts.has(toolId)) return;
	noteInstallAttempt(toolId, outcome, reason);
}

/**
 * What the last install attempt for `toolId` did, or `undefined` when no attempt
 * has been recorded in this session. Consumers map this onto the
 * `availability_decision` record's install evidence (#1500).
 */
export function getInstallAttempt(toolId: string): InstallAttempt | undefined {
	return installAttempts.get(toolId);
}

/**
 * How the last `ensureTool` call for `toolId` resolved a path WITHOUT
 * recording an install attempt (#1636 review). `getInstallAttempt` answers
 * "undefined" for three different situations that a compensating-row consumer
 * must not collapse into one label:
 *
 *   * `"session-cache"` — the in-memory `resolvedPathCache` already held a
 *     verified path (fast path 1).
 *   * `"probe-cache"`   — the persistent on-disk probe cache answered without
 *     a fresh spawn (fast path 2).
 *   * `"path"`          — `getToolPath` found the binary this call, on PATH,
 *     a package manager's global bin dir, or the managed tools dir — a plain
 *     discovery, not a cache hit.
 *
 * Reset alongside `installAttempts` at the top of every `ensureToolResolved`
 * call so a stale source never survives past the attempt it described.
 */
export type EnsureResolutionSource = "session-cache" | "probe-cache" | "path";

const lastEnsureResolutionSource = new Map<string, EnsureResolutionSource>();

export function getLastEnsureResolutionSource(
	toolId: string,
): EnsureResolutionSource | undefined {
	return lastEnsureResolutionSource.get(toolId);
}

// Session-lifetime cache: once a tool path is resolved, skip the process-spawn check on subsequent calls.
const resolvedPathCache = new BoundedLruCache<string, string>(256);

/**
 * Re-arm resolved tool paths when a new session may have changed PATH, and drop
 * the last install attempts: `getInstallAttempt` answers "in this session", and
 * `/lens-tools` renders the attempt's reason, so a failure from an earlier
 * session must not read as the current one (#5827).
 */
export function resetResolvedPathCache(): void {
	resolvedPathCache.clear();
	resetVerifiedToolPaths();
	installAttempts.clear();
}

// --- Persistent probe cache ---

interface ProbeCacheEntry {
	path: string;
	mtimeMs: number;
	/**
	 * #2300: byte size at the same stat call as `mtimeMs`. A binary replaced
	 * in-place (an upgrade landing in the same coarse-granularity mtime tick)
	 * would otherwise pass the mtime-only freshness check unnoticed. Optional
	 * so a pre-#2300 persisted entry doesn't need a version bump to stay
	 * loadable — `checkProbeCache` fails OPEN (mtime-only) when absent; it
	 * self-heals on the entry's next `updateProbeCache` write or 24h TTL
	 * expiry, whichever comes first.
	 */
	sizeBytes?: number;
	cachedAt: number;
	/**
	 * True when the `getToolPath` resolution that produced `path` saw a
	 * transient probe failure (a stall, a kill, an unspawnable candidate) on
	 * some tier before landing here — never a clean "not found" (#1569). Such
	 * a selection may be a degraded fallback masking a preferred tier that was
	 * merely unlucky at that moment, so it is not trusted for the full 24h
	 * TTL: it ages out after `PROBE_CACHE_TRANSIENT_COOLDOWN_MS` instead, the
	 * same window the live probe policy (`availability-policy.ts`) uses to
	 * decide a transient verdict is worth re-checking. Absent/`false` means
	 * every candidate along the way either succeeded or was cleanly missing.
	 */
	transient?: boolean;
}

type ProbeCache = Record<string, ProbeCacheEntry>;

const PROBE_CACHE_PATH = path.join(getGlobalPiLensDir(), "probe-cache.json");
const PROBE_CACHE_LOCK_STALE_MS = 180_000;
const PROBE_CACHE_TTL_MS = 24 * 60 * 60 * 1000;
/**
 * How long a transient-tainted entry (see `ProbeCacheEntry.transient`) is
 * served before `getToolPath` is asked again, instead of the full 24h TTL
 * (#1569). Shares the shared probe policy's transient ceiling rather than
 * inventing a new number for the same "how long is a stall worth trusting"
 * question.
 */
const PROBE_CACHE_TRANSIENT_COOLDOWN_MS = TRANSIENT_MAX_COOLDOWN_MS;
const PROBE_CACHE_FLUSH_LOCK_WAIT_MS = 250;
const PROBE_CACHE_FLUSH_RETRY_DELAY_MS = 300;
const PROBE_CACHE_FLUSH_RETRY_MAX_DELAY_MS = 30_000;

let _probeCache: ProbeCache | null = null;
let _probeCacheDirty = false;
let _probeCacheFlushTimer: ReturnType<typeof setTimeout> | null = null;
let _probeCacheWriteInFlight: Promise<ProbeCacheFlushResult> | null = null;
let _probeCacheRetryAttempt = 0;
let _probeCacheChangeGeneration = 0;
// Read-modify-write deltas let a long-lived process merge with entries another
// process discovered after this process's initial read. `null` is a deliberate
// deletion (TTL/stale-path eviction), not an absent map value.
const _probeCacheChanges = new Map<string, ProbeCacheEntry | null>();
const _probeCacheChangeVersions = new Map<string, number>();

/**
 * `updateProbeCache` calls that have not settled yet (#5657). Bound: one entry
 * per call in flight, deleted when that call settles, so the Set is empty when
 * the installer is idle. A call that never settles keeps its entry until
 * `resetProbeCacheStateForTesting` clears the Set.
 */
const _probeCacheUpdatesPending = new Set<Promise<void>>();

async function readProbeCache(): Promise<ProbeCache> {
	if (_probeCache !== null) return _probeCache;
	try {
		const raw = await fs.readFile(PROBE_CACHE_PATH, "utf-8");
		const parsed: unknown = JSON.parse(raw);
		if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
			throw new Error("probe-cache root is not an object");
		}
		_probeCache = parsed as ProbeCache;
	} catch (err) {
		const code = (err as NodeJS.ErrnoException | undefined)?.code;
		if (code !== "ENOENT") {
			logSessionStart(
				`auto-install probe-cache: read failed (${code ?? "invalid"}); treating cache as unavailable`,
			);
		}
		_probeCache = {};
	}
	return _probeCache;
}

function markProbeCacheChange(
	toolId: string,
	entry: ProbeCacheEntry | null,
): void {
	_probeCacheChanges.set(toolId, entry);
	_probeCacheChangeVersions.set(toolId, ++_probeCacheChangeGeneration);
	_probeCacheDirty = true;
	scheduleProbeFlush();
}

function scheduleProbeFlush(delayMs = PROBE_CACHE_FLUSH_RETRY_DELAY_MS): void {
	if (_probeCacheFlushTimer !== null) return;
	_probeCacheFlushTimer = setTimeout(() => {
		void flushProbeCache();
	}, delayMs);
	_probeCacheFlushTimer.unref?.();
}

function scheduleProbeFlushRetry(): void {
	const delay = Math.min(
		PROBE_CACHE_FLUSH_RETRY_MAX_DELAY_MS,
		PROBE_CACHE_FLUSH_RETRY_DELAY_MS *
			2 ** Math.min(_probeCacheRetryAttempt, 6),
	);
	_probeCacheRetryAttempt += 1;
	scheduleProbeFlush(delay);
}

export type ProbeCacheFlushResult =
	| "idle"
	| "written"
	| "written-with-pending"
	| "deferred"
	| "failed";

type ProbeCacheFlushSnapshot = {
	changes: Map<string, ProbeCacheEntry | null>;
	versions: Map<string, number>;
};

function snapshotProbeCacheChanges(): ProbeCacheFlushSnapshot {
	return {
		changes: new Map(_probeCacheChanges),
		versions: new Map(_probeCacheChangeVersions),
	};
}

/**
 * Deserialize the on-disk probe-cache for the LOCKED write-side merge
 * (`writeProbeCache`'s `commitDurableStoreAsync` call). Unlike `readProbeCache`
 * (the ordinary session-lookup path, which already degrades a parse/shape
 * failure to `{}`), this used to THROW on a torn/corrupt file — which does
 * not crash the caller (`writeProbeCache` wraps the whole commit in try/catch
 * and retries), but it also means the corrupt file on disk is never repaired:
 * every retry re-reads the same torn bytes, re-throws, and gives up again,
 * forever (#1609 layer b). Degrading here too, exactly like `readProbeCache`,
 * lets the next successful flush's `merge` step overwrite the torn file with
 * a valid one instead of looping on it indefinitely.
 */
function deserializeProbeCache(contents: string | undefined): ProbeCache {
	if (contents === undefined) return {};
	try {
		const parsed: unknown = JSON.parse(contents);
		if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
			throw new Error("probe-cache root is not an object");
		}
		return parsed as ProbeCache;
	} catch (err) {
		logSessionStart(
			`auto-install probe-cache: write-side read was corrupt (${(err as Error).message}); recovering as empty`,
		);
		return {};
	}
}

function applyProbeCacheChanges(
	disk: ProbeCache,
	changes: Map<string, ProbeCacheEntry | null>,
): void {
	for (const [toolId, entry] of changes) {
		if (entry === null) delete disk[toolId];
		else disk[toolId] = entry;
	}
}

/**
 * Install-lifetime ageing belongs to the authoritative merge, not only to the
 * lookup path: a sibling process may have left expired entries on disk since
 * this process loaded its in-memory snapshot. The async durable-store lock
 * supplies the probe cache's former quarantine/stale-owner recovery.
 */
function ageProbeCache(disk: ProbeCache): void {
	const now = Date.now();
	for (const [toolId, entry] of Object.entries(disk)) {
		const ttl = entry.transient
			? PROBE_CACHE_TRANSIENT_COOLDOWN_MS
			: PROBE_CACHE_TTL_MS;
		if (!Number.isFinite(entry.cachedAt) || entry.cachedAt < now - ttl) {
			delete disk[toolId];
		}
	}
}

function publishProbeCacheWrite(
	disk: ProbeCache,
	snapshotVersions: Map<string, number>,
): ProbeCacheFlushResult {
	// Publish the sibling-process merge plus any updates that arrived during
	// the write. Only an unchanged snapshot entry is retired.
	const pendingAfterWrite = new Map(_probeCacheChanges);
	_probeCache = disk;
	for (const [toolId, entry] of pendingAfterWrite) {
		if (entry === null) delete _probeCache[toolId];
		else _probeCache[toolId] = entry;
	}
	for (const [toolId, version] of snapshotVersions) {
		if (_probeCacheChangeVersions.get(toolId) === version) {
			_probeCacheChanges.delete(toolId);
			_probeCacheChangeVersions.delete(toolId);
		}
	}
	_probeCacheDirty = _probeCacheChanges.size > 0;
	_probeCacheRetryAttempt = 0;
	return _probeCacheDirty ? "written-with-pending" : "written";
}

async function writeProbeCache(): Promise<ProbeCacheFlushResult> {
	try {
		// Snapshot versions before the awaited disk read/write. A new update for
		// the same tool may arrive while the atomic write is in flight; its newer
		// version must remain pending for the next flush.
		const { changes, versions } = snapshotProbeCacheChanges();
		let result: ProbeCacheFlushResult = "written";
		const outcome = await commitDurableStoreAsync({
			path: PROBE_CACHE_PATH,
			deserialize: deserializeProbeCache,
			merge: (disk) => {
				ageProbeCache(disk);
				applyProbeCacheChanges(disk, changes);
				return disk;
			},
			serialize: (disk) => JSON.stringify(disk, null, 2),
			waitMs: PROBE_CACHE_FLUSH_LOCK_WAIT_MS,
			retryMs: 25,
			staleMs: PROBE_CACHE_LOCK_STALE_MS,
			timeoutMessage: "Timed out waiting for probe-cache lock",
			onContention: "skip-log",
			logContention: () => {
				logSessionStart(
					"auto-install probe-cache: flush deferred because another process owns the lock",
				);
			},
			afterWriteLocked: (disk) => {
				result = publishProbeCacheWrite(disk, versions);
			},
		});
		if (outcome.kind === "written") return result;
		if (outcome.kind === "contention" && outcome.deferred) {
			scheduleProbeFlushRetry();
			return "deferred";
		}
		if (
			outcome.kind === "contention" ||
			outcome.kind === "refused" ||
			outcome.kind === "failed" ||
			outcome.kind === "hook-failed"
		)
			throw outcome.error;
		throw new Error(`probe-cache commit unexpectedly ${outcome.kind}`);
	} catch (err) {
		// Keep dirty state so a later timer/explicit flush can retry. The error
		// is logged without paths, source, or command text; an unavailable cache
		// must never look like a clean empty cache to operators.
		logSessionStart(
			`auto-install probe-cache: flush failed (${(err as NodeJS.ErrnoException | undefined)?.code ?? "write error"}); pending update retained`,
		);
		scheduleProbeFlushRetry();
		return "failed";
	}
}

/** Await pending probe-cache persistence before a one-shot process exits. */
export async function flushProbeCache(): Promise<ProbeCacheFlushResult> {
	if (_probeCacheFlushTimer !== null) {
		clearTimeout(_probeCacheFlushTimer);
		_probeCacheFlushTimer = null;
	}
	// #946 review F4: the 300ms timer may have started a write that is
	// still in flight. An immediate process.exit would truncate it, so
	// always await that write before checking whether another is needed.
	if (_probeCacheWriteInFlight) {
		await _probeCacheWriteInFlight;
		if (!_probeCacheDirty) return "written";
	}
	if (!_probeCacheDirty || _probeCache === null) return "idle";

	const write = writeProbeCache();
	_probeCacheWriteInFlight = write;
	try {
		return await write;
	} finally {
		if (_probeCacheWriteInFlight === write) _probeCacheWriteInFlight = null;
	}
}

/**
 * Test-only strict form of {@link flushProbeCache}: a flush that fails or is
 * deferred behind another process's lock arms a retry timer, and that retry
 * would write after a fixture root was removed. Also joins the in-flight
 * `updateProbeCache` calls first (#5657). Settled only on a flush that
 * left nothing pending; otherwise cancel the retry and report it.
 */
async function settleProbeCacheForTests(): Promise<string | undefined> {
	// #5657: an update that has not marked its change yet is invisible to the
	// flush below, which would report idle and let the debounce timer the update
	// then arms write after the fixture root is gone.
	await Promise.allSettled(_probeCacheUpdatesPending);
	const result = await flushProbeCache();
	if (result === "idle" || result === "written") return undefined;
	if (_probeCacheFlushTimer !== null) {
		clearTimeout(_probeCacheFlushTimer);
		_probeCacheFlushTimer = null;
	}
	return `probe-cache flush did not land (${result})`;
}

// #4937: the debounced flush timer above lives in this evaluation of the module;
// the tier-2 harness's loaded extension copy owns one the test's own import
// cannot reach, so its write lands after the fixture root is removed. The
// harness joins it through the registry (`clients/background-write-drains.ts`).
// Pending: an update that has not marked its change yet, or a change the flush
// above would write. An armed timer and a write in flight both keep the change
// dirty until a write publishes it, so they need no term of their own; a dirty
// change with no loaded cache is not pending, the flush answers it `idle`.
registerBackgroundWriteDrain(
	settleProbeCacheForTests,
	() =>
		_probeCacheUpdatesPending.size > 0 ||
		(_probeCacheDirty && _probeCache !== null),
);

function isAstGrepVersionOutput(output: string): boolean {
	return /\bast[- ]grep\b/i.test(output);
}

async function verifyAstGrepProbePath(binPath: string): Promise<boolean> {
	// #2894: through the probe seam rather than a hand-rolled `spawn` promise.
	// `probeToolAsync` already owns the synchronous-throw case (#533), the
	// Windows `.cmd`/`.bat` resolution this used `shell: true` for, and the
	// timeout tree-kill a bare `spawn({ timeout })` does not do.
	const result = await probeToolAsync(binPath, ["--version"], {
		timeout: 5000,
	});
	return (
		!result.error &&
		result.status === 0 &&
		isAstGrepVersionOutput(`${result.stdout}${result.stderr}`)
	);
}

// Exported for testing only.
export async function checkProbeCache(
	toolId: string,
): Promise<string | undefined> {
	const cache = await readProbeCache();
	const entry = cache[toolId];
	if (!entry) return undefined;

	// #6504: in the shared venv another install changes a tool's dependencies
	// without touching its launcher, so mtime and size are no evidence it starts.
	// A miss sends it back through the spawn-verified discovery.
	// A non-string path (a hand-edited cache) falls through to the eviction below.
	if (
		typeof entry.path === "string" &&
		entry.path.startsWith(sharedPipVenvDir() + path.sep)
	)
		return undefined;

	// A transient-tainted entry (#1569) is not trusted past the shorter
	// transient cooldown, even inside the 24h TTL — the selection it recorded
	// may be a degraded fallback that a since-recovered preferred tier should
	// now beat.
	const ttl = entry.transient
		? PROBE_CACHE_TRANSIENT_COOLDOWN_MS
		: PROBE_CACHE_TTL_MS;
	if (Date.now() - entry.cachedAt > ttl) {
		logSessionStart(
			`auto-install probe-cache ${toolId}: miss (${entry.transient ? "transient cooldown" : "ttl"} expired)`,
		);
		delete cache[toolId];
		markProbeCacheChange(toolId, null);
		return undefined;
	}

	try {
		await fs.access(entry.path);
		const stat = await fs.stat(entry.path);
		// #2300: size alongside mtime, from the same stat — a binary replaced
		// in-place within the same coarse-granularity mtime tick would otherwise
		// pass this check unnoticed. `entry.sizeBytes` absent (pre-#2300 entry)
		// fails open to the mtime-only check (see the field's doc comment).
		if (
			stat.mtimeMs !== entry.mtimeMs ||
			(entry.sizeBytes !== undefined && stat.size !== entry.sizeBytes)
		) {
			logSessionStart(
				`auto-install probe-cache ${toolId}: miss (mtime/size changed)`,
			);
			delete cache[toolId];
			markProbeCacheChange(toolId, null);
			return undefined;
		}
		if (toolId === "ast-grep" && !(await verifyAstGrepProbePath(entry.path))) {
			logSessionStart(
				`auto-install probe-cache ${toolId}: miss (not ast-grep: ${entry.path})`,
			);
			delete cache[toolId];
			markProbeCacheChange(toolId, null);
			return undefined;
		}
		return entry.path;
	} catch {
		logSessionStart(
			`auto-install probe-cache ${toolId}: miss (gone: ${entry.path})`,
		);
		delete cache[toolId];
		markProbeCacheChange(toolId, null);
		return undefined;
	}
}

// Exported for testing only.
export function updateProbeCache(
	toolId: string,
	resolvedPath: string,
	transient = false,
): Promise<void> {
	const pending = (async () => {
		try {
			const stat = await fs.stat(resolvedPath);
			const cache = await readProbeCache();
			const entry: ProbeCacheEntry = {
				path: resolvedPath,
				mtimeMs: stat.mtimeMs,
				sizeBytes: stat.size,
				cachedAt: Date.now(),
				...(transient && { transient: true }),
			};
			cache[toolId] = entry;
			markProbeCacheChange(toolId, entry);
		} catch {
			// best-effort
		}
	})();
	// #5657: `ensureTool` calls this with `void`, so an update can still be
	// between its `stat` and its `markProbeCacheChange` when a teardown asks the
	// cache to settle. The settle joins this set before it flushes.
	_probeCacheUpdatesPending.add(pending);
	void pending.finally(() => _probeCacheUpdatesPending.delete(pending));
	return pending;
}

// Exported for testing only. Returns how many `updateProbeCache` calls were still
// unsettled and drops them (#5657), so a test reads the pending set through this
// seam rather than a separate export.
export function resetProbeCacheStateForTesting(): number {
	const unsettled = _probeCacheUpdatesPending.size;
	_probeCache = null;
	_probeCacheDirty = false;
	_probeCacheChanges.clear();
	_probeCacheChangeVersions.clear();
	_probeCacheUpdatesPending.clear();
	_probeCacheChangeGeneration = 0;
	_probeCacheRetryAttempt = 0;
	resetResolvedPathCache();
	ensureInFlight.clear();
	installFailureReasons.clear();
	lastEnsureResolutionSource.clear();
	lastManagedInstallVersion.clear();
	lastResolveTransient.clear();
	resetPathWalkMemo();
	if (_probeCacheFlushTimer !== null) {
		clearTimeout(_probeCacheFlushTimer);
		_probeCacheFlushTimer = null;
	}
	return unsettled;
}

/**
 * Exported for testing only. Read the `ensureTool` in-flight map directly
 * (#1968's ABA regression: a second writer replacing an entry mid-flight,
 * then a late-settling first run evicting it with a bare delete-by-key).
 */
export function _peekEnsureInFlightForTesting(): Map<
	string,
	Promise<string | undefined>
> {
	return ensureInFlight;
}

// --- Check Functions ---

const pathWalkMemo = new Map<string, boolean>();

export function resetPathWalkMemo(): void {
	pathWalkMemo.clear();
}

/**
 * Check if a command is available in PATH by walking PATH entries and
 * verifying each candidate is a real file with non-zero size
 * (`findCommandOnPath`, shared with the markdownlint API loader, #5119).
 */
export async function isCommandAvailable(
	command: string,
	_args?: string[],
): Promise<boolean> {
	return findCommandOnPath(command, installerPlatform() === "win32") !== null;
}

/**
 * Can `command` even be spawned? Path-bearing commands stat the file directly;
 * bare names walk PATH. ~μs either way — callers use this to skip a `--version`
 * probe that is guaranteed to fail with a full spawn round-trip.
 */
export async function isSpawnableCommand(command: string): Promise<boolean> {
	// The platform's separators (#4776): on POSIX a backslash is a name
	// character, so such a name is a search-path lookup, not a file to stat.
	const namesPath =
		installerPlatform() === "win32"
			? /[\\/]/.test(command)
			: command.includes("/");
	if (namesPath) {
		try {
			const stat = statSync(command);
			return stat.isFile() && stat.size > 0;
		} catch {
			return false;
		}
	}
	// #4530: the walk's answer depends on project trust as well as PATH.
	const memoKey = pathWalkMemoKey(command);
	if (pathWalkMemo.has(memoKey)) return pathWalkMemo.get(memoKey) ?? false;
	const isSpawnable = await isCommandAvailable(command);
	pathWalkMemo.set(memoKey, isSpawnable);
	return isSpawnable;
}

// --- Verification Functions

/**
 * Stdio LSP servers built on `vscode-languageserver-node` (the entire
 * `vscode-langservers-extracted` family — json/css/html/eslint, and markdown)
 * reject a bare `--version`: `createConnection()` throws immediately because no
 * transport flag was supplied, and the process exits non-zero. That error is
 * positive proof the binary loaded and is a working LSP server — it just needs
 * `--stdio` to actually run — so `--version`-based verification must treat it as
 * success rather than a broken install (#208). A genuinely broken binary fails
 * with a different error (SyntaxError, ERR_MODULE_NOT_FOUND, …) that does not
 * match this pattern, so the broken-install guard is preserved.
 */
export function isLspTransportRequiredError(output: string): boolean {
	return /Connection (?:input|output) stream is not set|Use arguments of createConnection/i.test(
		output,
	);
}

const lspTransportRequiredMatcher =
	/Connection (?:input|output) stream is not set|Use arguments of createConnection/i;

/**
 * Parse the exact version pinned in a TOOLS `packageName` spec, e.g.
 * `"jscpd@3.5.10"` -> `"3.5.10"`. Scoped packages (`"@ast-grep/cli"`) have no
 * pin unless a version is appended after the package name
 * (`"@scope/pkg@1.2.3"`) — `lastIndexOf("@")` on a bare scope marker (index 0)
 * correctly reports "no pin" rather than mistaking the scope for a version.
 * Returns undefined when packageName has no explicit `@version` suffix.
 */
export function parsePinnedVersion(packageName: string): string | undefined {
	const at = packageName.lastIndexOf("@");
	if (at <= 0) return undefined;
	return packageName.slice(at + 1) || undefined;
}

/**
 * Version reported by the last successful `--version` probe of a pi-lens
 * managed local npm install, keyed by toolId. Populated only inside
 * getToolPath()'s managed-local-install checks below — i.e. only when that
 * code path already spawns verifyToolBinary anyway (cache hits in
 * ensureTool()'s fast paths never reach getToolPath, so this never adds a new
 * spawn). Consumed by ensureTool() to detect drift against the tool's current
 * `packageName` pin (#589) — deliberately scoped to installStrategy "npm"
 * with an explicit version pin; unpinned tools and non-npm strategies (github/
 * maven/archive) never populate or read this map.
 */
const lastManagedInstallVersion = new Map<string, string>();

/**
 * The package whose entry module verifies `tool`'s managed install spawn-free,
 * or undefined when the tool is verified by spawning `checkArgs` (#2722).
 * Registry-declared per tool — never inferred from the strategy: a spawn probe
 * is the stronger check everywhere it can actually return a verdict.
 */
export function packageEntryVerification(
	tool: ToolDefinition,
): string | undefined {
	return tool.verification === "package-entry" ? tool.packageName : undefined;
}

/**
 * Spawn-free verification of a managed npm install (#2722).
 *
 * For an stdio LSP server with no CLI surface, every `checkArgs` value is a
 * throw, and #208's transport-required rescue is output-ORDER dependent: Node
 * prints the offending source line ahead of the error, so a server whose bundle
 * is megabytes of minified JS pushes the marker past both our retained window
 * and Node's own 1 MiB pipe truncation. The bytes never leave the child, so no
 * spawn can answer "is this install intact".
 *
 * The evidence used instead is the same class the `archive` strategy already
 * accepts through `treeMarker`: the installed tree is inspected on disk. The
 * install verifies when the package directory beside the `.bin` shim carries a
 * readable `package.json` with a `version`, and the entry module that
 * package.json itself names — `bin[<shim name>]` or a bare `bin` string —
 * exists as a non-empty file. `main` is deliberately NOT a fallback: npm
 * creates the `node_modules/.bin/<shim>` this function is given only from a
 * `bin` field, so a manifest without one cannot be the manifest behind this
 * shim. That is exactly what `verifyToolBinary` was documented to catch here —
 * broken symlinks and partial installs — and it is strictly more than the
 * `--version` spawn can report for this class.
 */
export async function verifyNpmPackageEntry(
	binPath: string,
	packageName: string,
): Promise<boolean> {
	// `<...>/node_modules/.bin/<shim>` → `<...>/node_modules`.
	const nodeModulesDir = path.dirname(path.dirname(binPath));
	const pinned = parsePinnedVersion(packageName);
	const bareName = pinned
		? packageName.slice(0, -(pinned.length + 1))
		: packageName;
	const packageDir = path.join(nodeModulesDir, ...bareName.split("/"));
	const shimName = path
		.basename(binPath)
		.replace(WINDOWS_LAUNCHER_SUFFIX, "")
		.toLowerCase();

	const fail = (reason: string): false => {
		logSessionStart(
			`auto-install verify: failed for ${binPath} (check=package-entry, kind=${reason})`,
		);
		return false;
	};

	// R2-F1: the shim ITSELF, before anything else. Every path below is DERIVED
	// from `binPath`, so without this a partial install — npm never wrote the
	// `.bin` entry, or wrote one that is empty, a directory, or a symlink
	// dangling at a deleted target — verified `true` on the strength of a
	// package tree that nothing can execute, and `installNpmTool` then recorded
	// the install as SUCCEEDED. `classifyInstallOutcome` grades any non-"failed"
	// outcome as `⚠ unavailable (succeeded)`, so that answer re-hid exactly the
	// nightly row #2722 exists to expose. `statSync` FOLLOWS the link, which is
	// what makes missing and dangling one branch.
	try {
		const shim = statSync(binPath);
		if (!shim.isFile() || shim.size === 0) return fail("shim-not-a-file");
	} catch {
		return fail("shim-missing");
	}

	let manifest: {
		version?: unknown;
		bin?: unknown;
	};
	try {
		manifest = JSON.parse(
			await fs.readFile(path.join(packageDir, "package.json"), "utf8"),
		) as typeof manifest;
	} catch {
		return fail("package-json-unreadable");
	}
	if (typeof manifest.version !== "string" || !manifest.version) {
		return fail("package-json-no-version");
	}

	const bin = manifest.bin;
	const entry =
		typeof bin === "string"
			? bin
			: bin && typeof bin === "object"
				? Object.entries(bin as Record<string, unknown>).find(
						// Case-folded on purpose: on a case-insensitive filesystem the
						// shim on disk can differ in case from the manifest key npm
						// wrote it from, and `path.basename` reads the disk name.
						([name]) => name.toLowerCase() === shimName,
					)?.[1]
				: undefined;
	if (typeof entry !== "string" || !entry) {
		return fail("package-json-no-entry");
	}

	try {
		const stat = statSync(path.join(packageDir, entry));
		if (!stat.isFile() || stat.size === 0) return fail("entry-not-a-file");
	} catch {
		return fail("entry-missing");
	}

	// R2-F3 (catalog shape 31): "did the new verifier run at all, and on what"
	// has to be answerable from sessionstart.log, not only from a debug build —
	// the failure branches above already log there. Measured volume on a real
	// intelephense install, scratch PI_LENS_HOME: TWO rows on the session that
	// installs (installNpmTool's verify, then the post-install resolution), and
	// ZERO on every later session — the probe cache answers before any verify
	// runs (`auto-install ensure intelephense: probe cache hit`).
	logSessionStart(
		`auto-install verify: succeeded for ${binPath} (check=package-entry, version=${manifest.version}, entry=${entry})`,
	);
	return true;
}

/**
 * Verify a tool binary actually works by running its configured checkArgs.
 * This catches broken symlinks, partial installs, and corrupted binaries.
 * `onVersionOutput`, when provided, receives the raw stdout on a successful
 * (exit 0) probe — used to piggyback version-pin drift detection onto this
 * already-happening spawn instead of adding a new one (#589).
 *
 * Exported so every managed-binary check runs THIS verification rather than a
 * bare `existsSync` of its own: an on-disk shim that cannot run must not
 * shadow a working PATH binary (#1657).
 */
export async function verifyToolBinary(
	binPath: string,
	onVersionOutput?: (output: string) => void,
	/**
	 * Called when a `false` verdict came from a probe that never got a fair
	 * run — a spawn timeout/signal or a spawn-boundary EAGAIN/EBUSY/sync throw
	 * — rather than the binary actually rejecting `--version` (#1569). An
	 * unspawnable prober is never a durable verdict: a caller that falls
	 * through to a lower-priority candidate on one of these must not let the
	 * fallback's selection be trusted as if the preferred candidate were
	 * genuinely broken.
	 */
	onTransient?: () => void,
	/**
	 * Spawn budget, ms. Install paths keep the generous default; a latency-
	 * sensitive caller on the dispatch hot path passes a shorter one and treats
	 * the expiry as transient rather than as a verdict (#1657).
	 */
	timeoutMs = 10000,
	verificationArgs: string[] = ["--version"],
	/**
	 * Package name from {@link packageEntryVerification} — present only for a
	 * registry entry declaring `verification: "package-entry"`. When present the
	 * spawn is skipped entirely and {@link verifyNpmPackageEntry} answers (#2722).
	 */
	packageEntryOf?: string,
	/**
	 * Called when a `false` verdict is INCONCLUSIVE rather than a verdict: the
	 * transport-required matcher was armed, never matched, and the child's
	 * output was cut off before the tail arrived, so the #208 rescue could not
	 * be evaluated at all (#2722). Distinct from `onTransient` on purpose — the
	 * prober DID run to completion and re-probing reproduces it exactly, so this
	 * is a durable "cannot be verified", not a stall (catalog shape 13). A
	 * caller must not treat it as "broken" and delete the installation.
	 */
	onInconclusive?: () => void,
): Promise<boolean> {
	if (packageEntryOf !== undefined) {
		return verifyNpmPackageEntry(binPath, packageEntryOf);
	}
	// #2015: safeSpawnAsync instead of raw spawn. Raw spawn's timeout
	// SIGTERMed only cmd.exe on Windows (.cmd shims run shell:true), orphaning
	// the grandchild node process - which kept scanning, held handles against
	// the cleanup rm, and turned one slow cold-start verify into an
	// install/verify/reinstall loop (23 SIGTERMs observed in one day).
	// lifetimeCoupled tree-kill prevents orphans; result.signal gives a typed
	// kill-reason for transient classification.
	const isWindows = installerPlatform() === "win32";
	const hasKnownWindowsExt = hasExecutableExtension(binPath);

	// On Windows, resolve the best executable path:
	// - a bare extensionless command (a PATH name): resolve what PATH actually
	//   names, so `helm` reaches `helm.exe` instead of a nonexistent `helm.cmd`
	//   whose ENOENT reads as only a transient stall (#6670)
	// - other extensionless paths → prefer .cmd (cmd.exe-safe)
	// - .ps1 → prefer .cmd sibling to avoid PowerShell execution-policy hangs
	// - .cmd / .bat / .exe → use as-is
	let execPath = binPath;
	if (isWindows && !hasKnownWindowsExt) {
		const bare = !/[\\/]/.test(binPath);
		execPath =
			(bare ? (findCommandOnPath(binPath, true) ?? undefined) : undefined) ??
			`${binPath}.cmd`;
	}

	if (isWindows && /\.ps1$/i.test(execPath)) {
		const cmdSibling = `${execPath.slice(0, -4)}.cmd`;
		if (require("node:fs").existsSync(cmdSibling)) {
			execPath = cmdSibling;
		}
	}
	const useShell = isWindows && /\.(cmd|bat)$/i.test(execPath);
	// safe-spawn routes .cmd/.bat through its cmd.exe wrapper internally
	// (shell:false always at the child boundary; the wrapper string is built
	// there), so no shell option exists or is needed here.
	void useShell;

	try {
		const result = await safeSpawnAsync(execPath, verificationArgs, {
			timeout: timeoutMs,
			input: "",
			// A broken or version-blind language server can emit a bundled
			// megabytes-long diagnostic on stderr. Keep verification bounded even
			// when the child reaches its normal timeout first.
			maxOutputBytes: 64 * 1024,
			matchWhileStreaming: lspTransportRequiredMatcher,
			...untrustedProbeOptions(),
		});
		const output = `${result.stdout}\n${result.stderr}`;
		if (result.outputTruncated) {
			recordDegradationOnce({
				kind: "installer-verification-output-truncated",
				subject: binPath,
				reason: `verification output exceeded 65536 bytes (${verificationArgs.join(" ")})`,
			});
		}
		if (result.status === 0 && !result.error) {
			debugLog(
				`Verified: ${binPath} (${verificationArgs.join(" ")}: ${result.stdout.trim()})`,
			);
			onVersionOutput?.(result.stdout);
			return true;
		}
		if (result.streamingMatch || isLspTransportRequiredError(output)) {
			// Valid stdio LSP server that rejects `--version` (#208) — the
			// transport-required error proves the binary works.
			debugLog(`Verified (stdio LSP, transport-required): ${binPath}`);
			return true;
		}
		// A kill (timeout fired) or spawn-boundary failure is a stall, not a
		// verdict from the binary (#1569 transient semantics).
		if (result.signal !== undefined || result.spawnFailure) onTransient?.();
		if (
			result.outputTruncated &&
			result.signal === undefined &&
			!result.spawnFailure
		) {
			// #2722: the transport-required matcher above is armed on EVERY probe,
			// and it never matched — but the output we kept is a prefix, so the
			// marker may simply sit past it (intelephense emits ~4 MB of bundle
			// ahead of its own diagnostic). "Unmatched within a truncated prefix"
			// is not "this binary is broken"; callers must not delete the install
			// on it. Recorded as its own kind so a monitor can tell an unreadable
			// probe apart from a rejected binary.
			//
			// R2-F4: gated on the probe having actually FINISHED. A verbose child
			// that is SIGTERMed at the timeout also arrives here truncated, and
			// that is the #1569 transient class one line above, not this one —
			// ungated, the two overlapped and `installNpmTool` (which tests
			// inconclusive first) replaced the #2015 transient message with this
			// one. The doc comment's "the prober DID run to completion" is now
			// true rather than aspirational.
			onInconclusive?.();
			recordDegradationOnce({
				kind: "installer-verification-inconclusive",
				subject: binPath,
				reason: `transport-required marker unresolved in truncated output (${verificationArgs.join(" ")})`,
			});
		}
		const kind =
			result.spawnFailure?.kind ??
			(result.signal
				? `killed-signal=${result.signal}`
				: result.error
					? "spawn-error"
					: "exit-nonzero");
		logSessionStart(
			`auto-install verify: failed for ${binPath} (check=${verificationArgs.join(" ")}, kind=${kind}${result.status !== null ? `, exit=${result.status}` : ""})`,
		);
		return false;
	} catch (err) {
		// Spawn-boundary throw (Windows `spawn UNKNOWN`/EINVAL, the pidusage
		// bug class, #533) — best-effort verify, resolve rather than reject.
		// The prober itself never ran, so this says nothing about the binary.
		logSessionStart(
			`auto-install verify: spawn threw for ${binPath} (${err instanceof Error ? err.message : String(err)})`,
		);
		onTransient?.();
		return false;
	}
}

export type ToolSource =
	| "global-path"
	| "npm-global"
	| "pip-user"
	| "pi-lens-auto"
	| "github-release"
	| "maven-jar"
	| "archive-dist"
	| "npx-fallback"
	| "not-installed";

export interface ToolStatus {
	id: string;
	name: string;
	installed: boolean;
	source: ToolSource;
	path?: string;
	version?: string;
	strategy: ToolDefinition["installStrategy"];
	/**
	 * The last same-session failed install attempt's bounded reason, when the
	 * tool is not installed — what /lens-tools shows so a missing tool says why
	 * (#5827).
	 */
	reason?: string;
}

/**
 * Get detailed status for all tools, or for the tool ids named in `toolIds`
 * (the nightly's per-row provenance reads only the servers it drives, #4512).
 */
export async function getAllToolStatuses(
	toolIds?: readonly string[],
): Promise<ToolStatus[]> {
	const statuses: ToolStatus[] = [];

	const only = toolIds ? new Set(toolIds) : undefined;
	for (const tool of TOOLS) {
		if (only && !only.has(tool.id)) continue;
		const status: ToolStatus = {
			id: tool.id,
			name: tool.name,
			installed: false,
			source: "not-installed",
			strategy: tool.installStrategy,
		};

		// 0. Tree-bundle archives resolve ONLY to their extract dir — never via a
		// PATH/global probe (the runtime may be present while the bundle is absent).
		if (tool.installStrategy === "archive" && !tool.archive?.launcher) {
			const bundleDir = await getArchiveTreeBundlePath(tool);
			if (bundleDir) {
				status.installed = true;
				status.source = "archive-dist";
				status.path = bundleDir;
			}
			statuses.push(status);
			continue;
		}

		// 1. Check if in PATH (global)
		if (await isCommandAvailable(tool.checkCommand, tool.checkArgs)) {
			status.installed = true;
			status.source = "global-path";
			status.path = tool.checkCommand;
			// Try to get version — through the probe seam (#2894), which owns the
			// synchronous-throw case (#533) and the timeout tree-kill that a bare
			// `spawn({ timeout })` promise did not do.
			// #3400: a `tree-manifest` launcher answers any argument by starting a
			// JVM, so `--version` is no probe there; the listing shows no version.
			if (tool.verification !== "tree-manifest") {
				const probe = await probeToolAsync(tool.checkCommand, ["--version"], {
					timeout: 5000,
				});
				status.version =
					`${probe.stdout}${probe.stderr}`
						.trim()
						.split("\n")[0]
						?.slice(0, 30) || undefined;
			}
			statuses.push(status);
			continue;
		}

		// 2. Check npm global
		if (tool.installStrategy === "npm") {
			const npmPath = await findNpmGlobalToolPath(
				tool.binaryName || tool.id,
				undefined,
				tool.checkArgs,
				getToolVerificationTimeout(tool),
			);
			if (npmPath) {
				status.installed = true;
				status.source = "npm-global";
				status.path = npmPath;
				statuses.push(status);
				continue;
			}
		}

		// 3. Check pip user install
		if (tool.installStrategy === "pip") {
			const pipPath = await findPipUserToolPath(
				tool.id,
				tool.binaryName || tool.id,
				undefined,
				tool.checkArgs,
				getToolVerificationTimeout(tool),
			);
			if (pipPath) {
				status.installed = true;
				status.source = "pip-user";
				status.path = pipPath;
				statuses.push(status);
				continue;
			}
		}

		// 4. Check managed bin (~/.pi-lens/bin/) — github releases + maven/archive launchers
		if (
			tool.installStrategy === "github" ||
			tool.installStrategy === "maven" ||
			tool.installStrategy === "archive"
		) {
			const githubPath = await findGitHubToolPath(tool.binaryName || tool.id);
			if (githubPath) {
				status.installed = true;
				status.source =
					tool.installStrategy === "maven"
						? "maven-jar"
						: tool.installStrategy === "archive"
							? "archive-dist"
							: "github-release";
				status.path = githubPath;
				statuses.push(status);
				continue;
			}
		}

		// 5. Check pi-lens auto-install (~/.pi-lens/tools/)
		const localBase = path.join(
			TOOLS_DIR,
			"node_modules",
			".bin",
			tool.binaryName || tool.id,
		);
		const localPath =
			installerPlatform() === "win32" ? `${localBase}.cmd` : localBase;
		try {
			await fs.access(localPath);
			if (
				await verifyToolBinary(
					localPath,
					undefined,
					undefined,
					getToolVerificationTimeout(tool),
					tool.checkArgs,
					packageEntryVerification(tool),
				)
			) {
				status.installed = true;
				status.source = "pi-lens-auto";
				status.path = localPath;
				statuses.push(status);
				continue;
			}
		} catch {
			// fall through to not-installed
		}

		// 6. Not installed - will use npx fallback if npm strategy
		if (tool.installStrategy === "npm") {
			status.source = "npx-fallback";
		}

		// A failed install attempt in this session carries its bounded reason so
		// /lens-tools says why the tool is missing (#5827).
		const attempt = installAttempts.get(tool.id);
		if (
			(attempt?.outcome === "failed" || attempt?.outcome === "unavailable") &&
			attempt.reason
		) {
			status.reason = attempt.reason;
		}

		statuses.push(status);
	}

	return statuses;
}

/**
 * Check if a tool is installed (globally or locally)
 */
export async function isToolInstalled(toolId: string): Promise<boolean> {
	return (await getToolPath(toolId)) !== undefined;
}

/**
 * Resolve an installed archive TREE BUNDLE (an `archive` tool with no launcher)
 * to its extract dir, confirmed via the tree marker. Returns undefined when the
 * tool isn't a tree bundle or isn't extracted yet.
 */
async function getArchiveTreeBundlePath(
	tool: ToolDefinition,
): Promise<string | undefined> {
	if (tool.installStrategy !== "archive" || tool.archive?.launcher) {
		return undefined;
	}
	const extractDir = path.join(TOOLS_DIR, tool.id);
	const treeMarker = tool.archive && resolveTreeMarker(tool.archive);
	const marker = treeMarker
		? path.join(extractDir, ...treeMarker.split("/"))
		: extractDir;
	try {
		await fs.access(marker);
		return extractDir;
	} catch {
		return undefined;
	}
}

/**
 * Get the path to a tool (global or local)
 */
/**
 * Resolve a tool's native binary from its per-platform optional-dependency
 * package (e.g. `@ast-grep/cli-linux-x64-gnu`), following pnpm/bun symlinks via
 * the MAIN package's resolver. This is the reliable path for npm/pnpm/bun
 * installs: the JS launcher in the main package frequently can't locate the
 * binary under a symlink/isolated store (or after a skipped postinstall), but
 * the binary is installed — find it directly. Returns undefined if the tool
 * has no platformPackage spec, the platform is unsupported, or it isn't found.
 */
export function resolvePlatformPackageBinary(
	tool: ToolDefinition,
): string | undefined {
	const spec = tool.platformPackage;
	if (!spec || !tool.packageName) return undefined;
	const suffix = spec.suffixes[`${installerPlatform()}-${process.arch}`];
	if (!suffix) return undefined;
	const platformPkg = `${spec.base ?? tool.packageName}-${suffix}`;
	try {
		// Resolve the platform package FROM the main package, which owns it as an
		// optional dependency (pnpm exposes it there, not to arbitrary roots).
		const mainPkgJson = _installerRequire.resolve(
			`${tool.packageName}/package.json`,
		);
		const fromMain = createRequire(mainPkgJson);
		let pkgDir: string;
		try {
			pkgDir = path.dirname(fromMain.resolve(`${platformPkg}/package.json`));
		} catch {
			pkgDir = path.dirname(
				_installerRequire.resolve(`${platformPkg}/package.json`),
			);
		}
		const isWin = installerPlatform() === "win32";
		for (const bin of spec.binaries) {
			for (const name of isWin ? [`${bin}.exe`, bin] : [bin]) {
				const candidate = path.join(pkgDir, name);
				if (existsSync(candidate)) return candidate;
			}
		}
	} catch {
		// not installed / not resolvable for this layout
	}
	return undefined;
}

/**
 * Whether the most recent {@link getToolPath} resolution for a tool saw a
 * transient probe failure on some candidate before landing on its answer
 * (#1569). A side channel, in the same shape as `lastManagedInstallVersion`
 * above: `getToolPath` keeps its `string | undefined` return so its many
 * callers are untouched, and `ensureToolResolved` reads this immediately
 * after awaiting it to decide how long the persisted probe-cache entry may
 * be trusted for.
 */
const lastResolveTransient = new Map<string, boolean>();

/**
 * The resolution identity the most recent install of each tool used — a GitHub
 * release tag, a pinned archive URL, a Maven GAV (#1747).
 *
 * A side channel in the same shape as `lastManagedInstallVersion`: the install
 * functions keep their `string | undefined` return, and `finishInstallAttempt`
 * reads this to stamp the refresh state at install time. Without that stamp a
 * freshly installed tool would look "never refreshed" and pay a redundant
 * re-resolution the first time the cadence came round.
 */
const lastInstallResolutionId = new Map<string, string>();

/**
 * True when the tool path `getToolPath` most recently returned for `toolId`
 * was selected after a candidate tier failed transiently — a stalled or
 * unspawnable probe, never a clean "not found". Such a selection may be a
 * degraded fallback masking a preferred tier that is actually fine, so a
 * caller persisting it must not trust it for the full 24h TTL (#1569).
 */
export function wasLastResolveTransient(toolId: string): boolean {
	return lastResolveTransient.get(toolId) ?? false;
}

export async function getToolPath(
	toolId: string,
	opts?: {
		/**
		 * #4515: read only pi-lens's own store; spawn nothing found on PATH.
		 * #5410: an npm shim there is read by presence, never run.
		 */
		storeOnly?: boolean;
	},
): Promise<string | undefined> {
	let sawTransient = false;
	const markTransient = (): void => {
		sawTransient = true;
	};
	const result = await getToolPathResolved(
		toolId,
		markTransient,
		opts?.storeOnly === true,
	);
	lastResolveTransient.set(toolId, sawTransient);
	return result;
}

async function getToolPathResolved(
	toolId: string,
	onTransient: () => void,
	storeOnly: boolean,
): Promise<string | undefined> {
	// A fresh resolution replaces any earlier PATH verdict for this tool; only
	// the PATH branch below records a new one when its own probe proved it.
	forgetVerifiedToolPath(toolId);
	const tool = TOOLS.find((t) => t.id === toolId);
	if (!tool) return undefined;

	// Tree-bundle archives (no launcher) are "installed" ONLY when extracted — the
	// extract dir is authoritative. No PATH/global/npm fallback: the runtime that
	// drives the bundle (e.g. pwsh) may be on PATH while the bundle itself is
	// absent, which must NOT read as installed (else the bundle never downloads).
	if (tool.installStrategy === "archive" && !tool.archive?.launcher) {
		return getArchiveTreeBundlePath(tool);
	}

	// Version-pin drift detection (#589) is scoped to npm-strategy tools with an
	// explicit `@version` pin — everything else (unpinned npm entries, pip/gem,
	// github/maven/archive) has no drift signal to piggyback on here. Clear any
	// stale entry up front so a miss on the checks below never leaves a prior
	// call's version lingering for ensureTool() to misread.
	const pinnedVersion =
		tool.installStrategy === "npm" && tool.packageName
			? parsePinnedVersion(tool.packageName)
			: undefined;
	if (pinnedVersion) lastManagedInstallVersion.delete(toolId);
	const recordVersion = pinnedVersion
		? (output: string): void => {
				const seen = extractVersionToken(output);
				if (seen) lastManagedInstallVersion.set(toolId, seen);
			}
		: undefined;

	// Fast path: check local npm install first (where auto-install places tools).
	// This avoids the ~2-5s overhead of spawning npm global probes and PATH
	// searches for tools we already manage locally.
	const localBase = path.join(
		TOOLS_DIR,
		"node_modules",
		".bin",
		tool.binaryName || tool.id,
	);
	// #5410 V1: a store-only read spawns nothing. An npm shim starts `node`
	// through a PATH lookup (`#!/usr/bin/env node`, or the `.cmd` shim's
	// fallback), and this process's PATH can reach a root not admitted for
	// project code; the launcher's own spawn drops those entries. So the store
	// read answers by presence and the launch is the only spawn.
	const verifyLocal = (candidate: string): Promise<boolean> =>
		storeOnly
			? Promise.resolve(true)
			: verifyToolBinary(
					candidate,
					recordVersion,
					onTransient,
					getToolVerificationTimeout(tool),
					tool.checkArgs,
					packageEntryVerification(tool),
				);
	if (installerPlatform() === "win32") {
		// Prefer .cmd over extensionless — Node.js can't execute POSIX shell scripts on Windows
		const cmdPath = `${localBase}.cmd`;
		try {
			await fs.access(cmdPath);
			if (await verifyLocal(cmdPath)) {
				return cmdPath;
			}
			logSessionStart(
				`auto-install verify: ${cmdPath} exists but is broken, will reinstall`,
			);
		} catch {
			// fall through to .exe
		}
		// Also check .exe — some postinstall scripts (e.g. @ast-grep/cli) place a
		// .exe directly without a .cmd wrapper
		const exePath = `${localBase}.exe`;
		try {
			await fs.access(exePath);
			if (await verifyLocal(exePath)) {
				return exePath;
			}
			logSessionStart(
				`auto-install verify: ${exePath} exists but is broken, will reinstall`,
			);
		} catch {
			// fall through to extensionless
		}
	}
	if (installerPlatform() !== "win32") {
		try {
			await fs.access(localBase);
			if (await verifyLocal(localBase)) {
				return localBase;
			}
			logSessionStart(
				`auto-install verify: ${localBase} exists but is broken, will reinstall`,
			);
		} catch {
			// fall through to global checks
		}
	}

	// npm/pnpm/bun: prefer the native per-platform binary directly. The main
	// package's launcher often can't find it under a symlink store / after a
	// skipped postinstall, but the binary IS installed — resolve + verify it
	// before falling back to PATH or a (re)install.
	if (tool.platformPackage) {
		const platformBin = resolvePlatformPackageBinary(tool);
		if (
			platformBin &&
			(await verifyToolBinary(
				platformBin,
				undefined,
				onTransient,
				getToolVerificationTimeout(tool),
				tool.checkArgs,
			))
		) {
			logSessionStart(
				`auto-install ${toolId}: resolved platform-package binary at ${platformBin}`,
			);
			return platformBin;
		}
		logSessionStart(
			`auto-install ${toolId}: platform-package binary not resolved (${process.platform}-${process.arch}, base=${tool.platformPackage.base ?? tool.packageName}) — falling back to PATH/managed install`,
		);
	}

	// For github/maven tools, prefer the managed install (~/.pi-lens/bin/) over
	// PATH. Managed installs are known-good binaries/launchers pi-lens downloaded
	// as a fallback when a PATH-resolved tool was broken or missing. Checking
	// before PATH ensures force-reinstall flows find the newly downloaded binary.
	if (
		tool.installStrategy === "github" ||
		tool.installStrategy === "maven" ||
		tool.installStrategy === "archive"
	) {
		const githubPath = await findGitHubToolPath(tool.binaryName || tool.id);
		if (githubPath) return githubPath;
	}

	// #4515: the store ends here, save pi-lens's own pip prefixes. Every other
	// rung below spawns what a bare-name lookup resolves (`<cmd> --version`,
	// `npm prefix -g`, `python -m site`).
	if (storeOnly) {
		return tool.installStrategy === "pip"
			? findPipUserToolPath(
					tool.id,
					tool.binaryName || tool.id,
					onTransient,
					tool.checkArgs,
					getToolVerificationTimeout(tool),
					true,
				)
			: undefined;
	}

	// Check if global. `isCommandAvailable` is a PATH walk plus a stat — it
	// ignores its `_args` parameter by construction — so it answers "a file with
	// that name is on PATH", never "that command runs". Every OTHER rung of this
	// ladder spawn-verifies its candidate with the entry's own `checkArgs` before
	// resolving to it; this rung did not, and a PATH entry that is a file but
	// cannot run then SHADOWED the managed install that would have worked
	// (#3311 lane C):
	//   - rust-analyzer: rustup's `DUP_TOOLS` proxy (rustup 1.29.1 src/lib.rs:32)
	//     sits in ~/.cargo/bin on every rustup box whether or not the
	//     `rust-analyzer` COMPONENT is installed. Where it is not, the proxy
	//     errors out instead of speaking LSP — and the github-release install
	//     pi-lens would have downloaded was never attempted.
	//   - cmake-language-server: `pipx install` exits 0 and drops a launcher on
	//     PATH whose venv resolved pygls 2.x, which removed the symbol the 0.1.11
	//     server imports. This rung returned it ahead of the pip-user rung, whose
	//     verification would have caught it.
	// A VERDICT — the binary ran and rejected its own check (nonzero exit) —
	// falls through to the rungs below and, for an installable strategy, to the
	// managed install. A STALL (timeout/signal, or a spawn-boundary refusal the
	// binary never saw) and an INCONCLUSIVE probe are not verdicts (#1569/#2722
	// semantics), so those keep the pre-#3311 behaviour and resolve to PATH —
	// dropping a working-but-slow tool on a kill would be a worse lie than the
	// one this fixes. `recordVersion` is deliberately NOT passed: version-pin
	// drift (#589) is about pi-lens's own managed installs, and feeding a
	// system-installed version into it would turn every PATH tool at another
	// version into a forced reinstall.
	if (await isCommandAvailable(tool.checkCommand)) {
		// A `verification: "package-entry"` entry (#2722) is verified from the
		// installed tree BESIDE its shim — `verifyNpmPackageEntry` derives the
		// package dir from `<…>/node_modules/.bin/<shim>`. A bare PATH name has no
		// such tree to read, so that evidence is unavailable here and its absence
		// says nothing about the command: this rung keeps the pre-#3311 behaviour
		// for those entries rather than inventing a verdict from a failed lookup.
		if (packageEntryVerification(tool) !== undefined) return tool.checkCommand;
		// #3400: a `tree-manifest` launcher answers any argument by starting a JVM,
		// so `checkArgs` is no verdict here either — a nonzero exit from that probe
		// would drop a working PATH install for a managed one.
		if (tool.verification === "tree-manifest") return tool.checkCommand;
		// #6670 round 3 B: the verdict's evidence is read BEFORE the probe and
		// published only if the same file, memo key and stamp survive it. The
		// probe runs the file the spawn resolves (PATHEXT on Windows), not a
		// second fixed-order suffix list.
		const pathCapture = captureVerifiedToolPath(
			tool.checkCommand,
			installerPlatform() === "win32",
		);
		let probeStalled = false;
		const verified = await verifyToolBinary(
			pathCapture?.resolvedPath ?? tool.checkCommand,
			undefined,
			() => {
				probeStalled = true;
				onTransient();
			},
			getToolVerificationTimeout(tool),
			tool.checkArgs,
			undefined,
			() => {
				probeStalled = true;
			},
		);
		if (verified && pathCapture) {
			// A verified PATH candidate's verdict is reusable by the runner (#6670).
			// A stall is not a verdict: the runner still probes once, as before.
			publishVerifiedToolPath(toolId, pathCapture);
		}
		if (verified || probeStalled) return tool.checkCommand;
		// One record per tool per session: the rejected candidate and the check
		// that rejected it. verifyToolBinary already logged the kind/exit code.
		recordDegradationOnce({
			kind: "installer-path-candidate-unrunnable",
			subject: toolId,
			reason: `${tool.checkCommand} on PATH failed its own check (${tool.checkArgs.join(" ")}); ignoring PATH for this tool`,
		});
		logSessionStart(
			`auto-install ${toolId}: PATH candidate ${tool.checkCommand} failed ${tool.checkArgs.join(" ")} — ignoring PATH, trying managed install`,
		);
	}

	if (tool.installStrategy === "npm") {
		const npmPath = await findNpmGlobalToolPath(
			tool.binaryName || tool.id,
			onTransient,
			tool.checkArgs,
			getToolVerificationTimeout(tool),
		);
		if (npmPath) {
			return npmPath;
		}
	}

	// For pip tools, also probe user-level script locations
	if (tool.installStrategy === "pip") {
		const pipPath = await findPipUserToolPath(
			tool.id,
			tool.binaryName || tool.id,
			onTransient,
			tool.checkArgs,
			getToolVerificationTimeout(tool),
		);
		if (pipPath) {
			return pipPath;
		}
	}

	return undefined;
}

async function findGitHubToolPath(
	binaryName: string,
): Promise<string | undefined> {
	const isWindows = process.platform === "win32";
	const candidates = isWindows
		? [
				path.join(GITHUB_BIN_DIR, `${binaryName}.exe`),
				path.join(GITHUB_BIN_DIR, `${binaryName}.bat`),
				path.join(GITHUB_BIN_DIR, `${binaryName}.cmd`),
				path.join(GITHUB_BIN_DIR, binaryName),
			]
		: [path.join(GITHUB_BIN_DIR, binaryName)];

	for (const candidate of candidates) {
		try {
			await fs.access(candidate);
			return candidate;
		} catch {
			// continue
		}
	}
	return undefined;
}

/** Resolve a release-managed binary without probing PATH first. */
export async function findManagedToolBinary(
	toolId: string,
): Promise<string | undefined> {
	const tool = TOOLS.find((candidate) => candidate.id === toolId);
	if (!tool) return undefined;
	if (
		tool.installStrategy !== "github" &&
		tool.installStrategy !== "maven" &&
		tool.installStrategy !== "archive"
	) {
		return undefined;
	}
	return findGitHubToolPath(tool.binaryName || tool.id);
}

/** Every suffix pi-lens gives a launcher it writes or runs on Windows. */
const WINDOWS_LAUNCHER_SUFFIX = /\.(exe|bat|cmd|ps1)$/i;

function hasExecutableExtension(name: string): boolean {
	return WINDOWS_LAUNCHER_SUFFIX.test(name);
}

function getGitHubInstalledBinaryName(
	binaryName: string,
	platform: string,
	assetName: string,
): string {
	if (platform !== "win32") return binaryName;
	if (hasExecutableExtension(binaryName)) return binaryName;
	if (assetName.endsWith(".bat")) return `${binaryName}.bat`;
	if (assetName.endsWith(".cmd")) return `${binaryName}.cmd`;
	return `${binaryName}.exe`;
}

function launcherForGitHubAsset(
	spec: GitHubAssetSpec,
	assetName: string,
): "php" | "java" | undefined {
	if (spec.launcher === "php" && assetName.endsWith(".phar")) return "php";
	if (spec.launcher === "java" && assetName.endsWith(".jar")) return "java";
	return undefined;
}

function getArchiveBinaryCandidates(
	binaryName: string,
	platform: string,
	assetName: string,
): string[] {
	if (platform !== "win32") return [binaryName];
	if (hasExecutableExtension(binaryName)) return [binaryName];
	const candidates = new Set<string>();
	if (assetName.endsWith(".bat")) candidates.add(`${binaryName}.bat`);
	if (assetName.endsWith(".cmd")) candidates.add(`${binaryName}.cmd`);
	candidates.add(`${binaryName}.exe`);
	candidates.add(binaryName);
	candidates.add(`${binaryName}.bat`);
	candidates.add(`${binaryName}.cmd`);
	return [...candidates];
}

/**
 * The first of `candidates` (in order) that exists, is not the session
 * repository's bytes while pi has not trusted the project (#4530, #4776: the
 * verification below starts the candidate by path, so a refused one is
 * recorded and skipped, never run), and passes `verifyToolBinary` with the
 * caller's argv and budget. A candidate that throws is skipped. Shared by the
 * npm global bin dirs and the pip user bases.
 */
async function firstVerifiedBinary(
	candidates: readonly string[],
	onTransient: (() => void) | undefined,
	verificationArgs: string[],
	verificationTimeoutMs: number,
): Promise<string | undefined> {
	for (const candidate of candidates) {
		try {
			await fs.access(candidate);
			// #5782 R5: an absolute path skips the spawn seam's lookup judgment,
			// so a link into launch's unadmitted root is judged here too.
			if (
				isUntrustedProjectPath(candidate) ||
				inUnadmittedSpawnRoot(candidate)
			) {
				recordProjectCommandRefusal(candidate);
				continue;
			}
			if (
				await verifyToolBinary(
					candidate,
					undefined,
					onTransient,
					verificationTimeoutMs,
					verificationArgs,
				)
			) {
				return candidate;
			}
		} catch {
			// continue
		}
	}
	return undefined;
}

async function findNpmGlobalToolPath(
	binaryName: string,
	onTransient?: () => void,
	verificationArgs: string[] = ["--version"],
	verificationTimeoutMs = 10_000,
): Promise<string | undefined> {
	const isWindows = process.platform === "win32";
	const binDirs = await getNpmGlobalBinCandidates(onTransient);

	for (const dir of binDirs) {
		const candidates = isWindows
			? [
					path.join(dir, `${binaryName}.cmd`),
					path.join(dir, `${binaryName}.exe`),
				]
			: [path.join(dir, binaryName)];

		// #4530 (#4776): a global bin dir can hold a link into the project.
		const verified = await firstVerifiedBinary(
			candidates,
			onTransient,
			verificationArgs,
			verificationTimeoutMs,
		);
		if (verified) return verified;
	}

	return undefined;
}

async function getNpmGlobalBinCandidates(
	onTransient?: () => void,
): Promise<string[]> {
	const dirs: string[] = [];
	const seen = new Set<string>();

	const add = (value: string | undefined): void => {
		if (!value) return;
		const normalized = path.resolve(value.trim());
		if (!normalized) return;
		if (seen.has(normalized)) return;
		seen.add(normalized);
		dirs.push(normalized);
	};

	if (process.platform === "win32") {
		add(path.join(process.env.APPDATA || "", "npm"));
	} else {
		add(path.join(os.homedir(), ".npm-global", "bin"));
	}

	// Global bin dirs for every installed manager (npm/pnpm/yarn/bun) — a tool
	// may have been installed globally via any of them. `onTransient` surfaces
	// a manager whose availability probe stalled rather than genuinely failed,
	// so its bin dir may be missing from `dirs` for a reason other than "not
	// installed" (#1585).
	for (const dir of await allAvailableGlobalBinDirs(onTransient)) {
		add(dir);
	}

	return dirs;
}

/**
 * The venv the pip ladder's venv rung installs `toolId` into: one per tool.
 * pip resolves one version of a shared dependency per environment, so tools
 * sharing one break each other (#6504: jedi needs `pygls>=2`, cmake `<2`).
 */
function pipToolEnvDir(toolId: string): string {
	return path.join(getGlobalPiLensDir(), "pip-envs", toolId);
}

/** The venv every pip tool shared before #6504. Read, never written. */
function sharedPipVenvDir(): string {
	return path.join(getGlobalPiLensDir(), "pip-tools");
}

async function findPipUserToolPath(
	toolId: string,
	binaryName: string,
	onTransient?: () => void,
	verificationArgs: string[] = ["--version"],
	verificationTimeoutMs = 10_000,
	/** #4515: skip the Python user base, which takes a PATH-resolved spawn. */
	piLensPrefixesOnly = false,
): Promise<string | undefined> {
	const isWindows = installerPlatform() === "win32";
	const userBaseCandidates = [
		pipToolEnvDir(toolId),
		sharedPipVenvDir(),
		path.join(getGlobalPiLensDir(), "pip-user"),
		...(piLensPrefixesOnly ? [] : await getPythonUserBaseCandidates()),
	];

	for (const userBase of userBaseCandidates) {
		const scriptDirs: string[] = [pipScriptsDir(userBase, installerPlatform())];

		if (isWindows) {
			try {
				const children = await fs.readdir(userBase, { withFileTypes: true });
				for (const entry of children) {
					if (!entry.isDirectory()) continue;
					if (!/^python\d+$/i.test(entry.name)) continue;
					scriptDirs.push(path.join(userBase, entry.name, "Scripts"));
				}
			} catch {
				// ignore
			}
		}

		for (const dir of scriptDirs) {
			const candidates = isWindows
				? [
						path.join(dir, `${binaryName}.exe`),
						path.join(dir, `${binaryName}.cmd`),
						path.join(dir, binaryName),
					]
				: [path.join(dir, binaryName)];

			// #4530 (#4776): the Python user base is an interpreter's answer, and
			// its scripts dir can link into the project.
			const verified = await firstVerifiedBinary(
				candidates,
				onTransient,
				verificationArgs,
				verificationTimeoutMs,
			);
			if (verified) return verified;
		}
	}

	return undefined;
}

/**
 * The verdict of one `<interpreter> -m site --user-base` probe (#3383): the
 * trimmed path on a clean exit, else empty. A TRUNCATED probe resolves EMPTY
 * rather than trimming a prefix, because the prefix of a path is a different
 * path: `addBinToPath` would put a plausible-looking wrong directory on PATH.
 * Empty is the value a missing interpreter resolves too, and every caller
 * handles it. The spawn seam bounds the output and records the cap trip.
 *
 * Exported for `tests/clients/off-seam-output-bounds.test.ts`.
 */
export function userBaseProbeResult(
	result: Pick<SpawnResult, "status" | "error" | "stdout" | "outputTruncated">,
): string {
	if (result.outputTruncated || result.error || result.status !== 0) return "";
	return result.stdout.trim();
}

/**
 * Ask `command` where Python keeps user installs (#4530). It starts through the
 * spawn seam, so a bare interpreter name is a lookup judged against project
 * trust like every other; the raw `spawn` this replaces (with `shell: true` on
 * Windows, which searches the cwd first) skipped that judgment and had no
 * timeout. It runs from HOME: `-m` puts the cwd on `sys.path`, so a project's
 * own `site.py` would answer from the session cwd.
 */
async function probeUserBase(command: string): Promise<string> {
	return userBaseProbeResult(
		await safeSpawnAsync(command, ["-m", "site", "--user-base"], {
			timeout: USER_BASE_PROBE_TIMEOUT_MS,
			cwd: os.homedir(),
			runsProjectCode: false,
			ignoreAmbientSignal: true,
			lifetimeCoupled: true,
		}),
	);
}

async function getPythonUserBaseCandidates(): Promise<string[]> {
	const candidates: string[] = [];
	const seen = new Set<string>();

	const add = (value: string | undefined): void => {
		if (!value) return;
		const normalized = value.trim();
		if (!normalized) return;
		if (seen.has(normalized)) return;
		seen.add(normalized);
		candidates.push(normalized);
	};

	if (process.platform === "win32") {
		add(path.join(process.env.APPDATA || "", "Python"));
	}

	const probes: Array<{ command: string; args: string[] }> =
		process.platform === "win32"
			? [
					{ command: "py", args: ["-m", "site", "--user-base"] },
					{ command: "python", args: ["-m", "site", "--user-base"] },
				]
			: [
					{ command: "python3", args: ["-m", "site", "--user-base"] },
					{ command: "python", args: ["-m", "site", "--user-base"] },
				];

	for (const probe of probes) {
		const userBase = await probeUserBase(probe.command);
		add(userBase);
	}

	return candidates;
}

// --- Installation Functions

/**
 * Authorization header for the GitHub REST API, when a token is available.
 * Unauthenticated GitHub API is 60 req/hr per IP — exhausted constantly on
 * shared-IP CI runners, which silently fails every github-strategy install.
 * Authenticated is 5000 req/hr. Used ONLY for the `api.github.com` metadata
 * call, never the asset download (see installGitHubTool) — the release CDN must
 * not receive the token.
 */
async function githubApiAuthHeaders(): Promise<Record<string, string>> {
	const token = await resolveGitHubToken();
	return token ? { Authorization: `Bearer ${token}` } : {};
}

class HttpStatusError extends Error {
	readonly statusCode: number;

	constructor(statusCode: number, url?: string) {
		super(url ? `HTTP ${statusCode} for ${url}` : `HTTP ${statusCode}`);
		this.name = "HttpStatusError";
		this.statusCode = statusCode;
	}
}

class GitHubHttpError extends HttpStatusError {
	readonly anonymousRateLimitExhausted: boolean;

	constructor(
		statusCode: number,
		requestHeaders: Record<string, string>,
		responseHeaders: Record<string, string | string[] | undefined>,
	) {
		super(statusCode);
		this.name = "GitHubHttpError";
		this.message = `GitHub API HTTP ${statusCode}`;
		this.anonymousRateLimitExhausted =
			statusCode === 403 &&
			!Object.keys(requestHeaders).some(
				(key) => key.toLowerCase() === "authorization",
			) &&
			readHeader(responseHeaders, "x-ratelimit-remaining") === "0";
	}
}

function readHeader(
	headers: Record<string, string | string[] | undefined>,
	name: string,
): string | undefined {
	const entry = Object.entries(headers).find(
		([key]) => key.toLowerCase() === name.toLowerCase(),
	)?.[1];
	return Array.isArray(entry) ? entry[0]?.trim() : entry?.trim();
}

function isGitHubApiUrl(url: string): boolean {
	try {
		return new URL(url).host.toLowerCase() === "api.github.com";
	} catch {
		return false;
	}
}

function sameHost(a: string, b: string): boolean {
	try {
		return new URL(a).host === new URL(b).host;
	} catch {
		return false;
	}
}

interface HttpGetResponse {
	statusCode: number;
	body: Buffer;
	/** Response `ETag`, when the server sent one. */
	etag?: string;
}

const MAX_GITHUB_METADATA_BYTES = 2 * 1024 * 1024;

/**
 * Fetch a URL, following up to `maxRedirects` redirects, and surface the status
 * line and `ETag` alongside the body.
 *
 * `304 Not Modified` resolves rather than rejects: the periodic GitHub
 * re-resolution (#1747) sends `If-None-Match` and a 304 is its cheapest and
 * most desirable answer — the release has not moved, no asset is downloaded,
 * and GitHub does not charge the request against the caller's rate limit. Every
 * other non-2xx status is still an error.
 *
 * Any caller-supplied headers are dropped when a redirect crosses to a
 * different host, so an Authorization header can never leak to a redirect
 * target (e.g. a release CDN).
 */
function httpsGetWithMeta(
	url: string,
	maxRedirects = 5,
	headers: Record<string, string> = {},
): Promise<HttpGetResponse> {
	return new Promise((resolve, reject) => {
		https
			.get(
				url,
				{ headers: { "User-Agent": "pi-lens/1.0", ...headers } },
				(res) => {
					if (
						res.statusCode &&
						res.statusCode >= 300 &&
						res.statusCode < 400 &&
						res.headers.location
					) {
						if (maxRedirects === 0)
							return reject(new Error("Too many redirects"));
						const location = res.headers.location;
						const nextHeaders = sameHost(url, location)
							? headers
							: (() => {
									const { Authorization: _drop, ...rest } = headers;
									return rest;
								})();
						return resolve(
							httpsGetWithMeta(location, maxRedirects - 1, nextHeaders),
						);
					}
					const etag =
						typeof res.headers.etag === "string" ? res.headers.etag : undefined;
					if (res.statusCode === 304) {
						res.resume();
						return resolve({ statusCode: 304, body: Buffer.alloc(0), etag });
					}
					if (res.statusCode !== 200) {
						res.resume();
						return reject(
							isGitHubApiUrl(url)
								? new GitHubHttpError(res.statusCode ?? 0, headers, res.headers)
								: new HttpStatusError(res.statusCode ?? 0, url),
						);
					}
					const chunks: Buffer[] = [];
					let totalBytes = 0;
					res.on("data", (chunk: Buffer) => {
						chunks.push(chunk);
						totalBytes += chunk.length;
						if (totalBytes > MAX_GITHUB_METADATA_BYTES) {
							res.destroy();
							reject(
								new Error(
									`GitHub metadata exceeds ${MAX_GITHUB_METADATA_BYTES} bytes`,
								),
							);
						}
					});
					res.on("end", () =>
						resolve({ statusCode: 200, body: Buffer.concat(chunks), etag }),
					);
					res.on("error", reject);
				},
			)
			.on("error", reject);
	});
}

/**
 * Fetch a URL and return the raw Buffer of the response body. Rejects on any
 * non-200 status (a 304 is impossible here — no caller of this form sends a
 * validator header).
 */
async function httpsGet(
	url: string,
	maxRedirects = 5,
	headers: Record<string, string> = {},
): Promise<Buffer> {
	const response = await httpsGetWithMeta(url, maxRedirects, headers);
	if (response.statusCode !== 200) {
		throw new Error(`HTTP ${response.statusCode} for ${url}`);
	}
	return response.body;
}

/**
 * Run an archive utility and return true on exit code 0. #4530: through the
 * spawn seam, so the bare utility name is a lookup judged against project
 * trust, and the run is bounded; the raw `spawn` this replaces had neither.
 */
async function runCommand(
	command: string,
	args: string[],
	cwd: string,
): Promise<boolean> {
	const result = await safeSpawnAsync(command, args, {
		cwd,
		timeout: ARCHIVE_COMMAND_TIMEOUT_MS,
		ignoreAmbientSignal: true,
		lifetimeCoupled: true,
	});
	return !result.error && result.status === 0;
}

type UnpackResult =
	| { ok: true }
	| {
			ok: false;
			reason:
				| "extractor-unavailable"
				| "extractor-error"
				| "extractor-exit"
				| "extractor-empty";
			/** The program's own error text, bounded. */
			detail: string;
	  };

/**
 * Unpack a `.zip` or `.tgz` into a fresh `destDir`, which sits on the same
 * volume as the archive. Exit 0 is not proof: an extractor that leaves no file
 * failed (#6517, `Expand-Archive` under a PowerShell 7 parent).
 *
 * Windows uses System32 `tar.exe` (bsdtar, reads both formats), pinned so a
 * writable PATH entry cannot replace it. The paths are relative to the
 * archive's folder because GNU tar reads `C:\…` as `host:path`.
 */
async function unpackArchive(
	archivePath: string,
	destDir: string,
	stripComponents = 0,
): Promise<UnpackResult> {
	try {
		return await runUnpack(archivePath, destDir, stripComponents);
	} catch (error) {
		logSessionStart("archive unpack threw: " + oneLine(String(error)));
		return {
			ok: false,
			reason: "extractor-error",
			detail: oneLine((error as Error).message),
		};
	}
}

/** A program's output as one bounded line, for a log row or a reason. */
function oneLine(text: string): string {
	return text
		.replace(/[\s\p{Cc}]+/gu, " ")
		.trim()
		.slice(0, 400);
}

/**
 * Give every folder of a scratch tree its owner write bit: a release can carry a
 * read-only folder, which would block every later delete of the tree.
 */
async function makeFoldersWritable(dir: string): Promise<void> {
	if (!existsSync(dir)) return;
	await fs.chmod(dir, (await fs.stat(dir)).mode | 0o700);
	for (const entry of await fs.readdir(dir, { withFileTypes: true })) {
		if (entry.isDirectory())
			await makeFoldersWritable(path.join(dir, entry.name));
	}
}

async function runUnpack(
	archivePath: string,
	destDir: string,
	stripComponents: number,
): Promise<UnpackResult> {
	await makeFoldersWritable(destDir);
	// A leftover from an interrupted run must not pass the no-file check below.
	await fs.rm(destDir, { recursive: true, force: true });
	await fs.mkdir(destDir, { recursive: true });
	const cwd = path.dirname(archivePath);
	const archive = path.basename(archivePath);
	const dest = path.relative(cwd, destDir);
	const isZip = archive.endsWith(".zip");
	const isWindows = installerPlatform() === "win32";
	const unzip = isZip && !isWindows;
	const tar = isWindows ? windowsExe("tar.exe") : "tar";
	const result = await safeSpawnAsync(
		unzip ? "unzip" : tar,
		unzip
			? ["-q", "-o", archive, "-d", dest]
			: [
					isZip ? "-xf" : "-xzf",
					archive,
					"-C",
					dest,
					...(!isZip && stripComponents > 0
						? [`--strip-components=${stripComponents}`]
						: []),
				],
		{
			cwd,
			timeout: ARCHIVE_COMMAND_TIMEOUT_MS,
			ignoreAmbientSignal: true,
			lifetimeCoupled: true,
		},
	);
	await makeFoldersWritable(destDir);
	const detail = oneLine(
		result.stderr?.trim() ||
			result.stdout?.trim() ||
			result.error?.message ||
			"no error output",
	);
	if (result.error || result.status !== 0) {
		const reason =
			result.spawnFailure?.kind === "tool-not-found"
				? "extractor-unavailable"
				: result.spawnFailure
					? "extractor-error"
					: "extractor-exit";
		return { ok: false, reason, detail };
	}
	const entries = await fs.readdir(destDir, {
		recursive: true,
		withFileTypes: true,
	});
	if (entries.every((entry) => entry.isDirectory()))
		return { ok: false, reason: "extractor-empty", detail };
	return { ok: true };
}

/**
 * Download and install a tool from a GitHub release.
 * Returns the path to the installed binary, or undefined on failure.
 */
async function installGitHubTool(
	tool: ToolDefinition,
	/**
	 * Release metadata the caller already fetched. The periodic refresh (#1747)
	 * resolves `releases/latest` to decide whether the tag moved at all, and
	 * hands the SAME response here rather than paying a second GitHub API call
	 * for an answer it already has.
	 */
	prefetchedRelease?: GitHubReleaseMetadata,
): Promise<string | undefined> {
	const spec = tool.github;
	if (!spec) return undefined;

	const platform = process.platform; // "linux" | "darwin" | "win32"
	const arch = process.arch; // "x64" | "arm64" | ...
	const assetSubstring = spec.assetMatch(platform, arch);
	if (!assetSubstring) {
		logSessionStart(
			`github-install ${tool.id}: unsupported platform=${platform} arch=${arch}`,
		);
		return undefined;
	}

	// Fetch latest release metadata from GitHub API, unless the caller already did.
	let releaseJson: GitHubReleaseMetadata;
	if (prefetchedRelease) {
		releaseJson = prefetchedRelease;
		logSessionStart(
			`github-install ${tool.id}: using caller-supplied release metadata for ${spec.repo} (${prefetchedRelease.tag_name ?? "untagged"})`,
		);
	} else {
		logSessionStart(
			`github-install ${tool.id}: fetching release metadata from ${spec.repo}`,
		);
		try {
			const body = await httpsGet(
				`https://api.github.com/repos/${spec.repo}/releases/latest`,
				5,
				await githubApiAuthHeaders(),
			);
			releaseJson = JSON.parse(body.toString("utf8"));
		} catch (err) {
			const reason =
				err instanceof GitHubHttpError && err.anonymousRateLimitExhausted
					? "GitHub API rate limit exhausted; authenticate with `gh auth login` or set GITHUB_TOKEN/GH_TOKEN and retry"
					: `release fetch failed: ${(err as Error).message}`;
			if (err instanceof GitHubHttpError && err.anonymousRateLimitExhausted) {
				recordDegradationOnce({
					kind: "github-api-rate-limit",
					subject: tool.id,
					reason,
				});
			}
			logSessionStart(`github-install ${tool.id}: ${reason}`);
			return undefined;
		}
	}

	if (releaseJson.tag_name) {
		lastInstallResolutionId.set(tool.id, releaseJson.tag_name);
	}

	// #1759 review F3: a 200 whose body has no `assets` array (an unexpected
	// GitHub API shape, not a real release) used to reach `pickReleaseAsset`
	// and throw inside `.find`, uncaught by anything in this function. For the
	// REFRESH caller that throw skipped every stamp write, so the tool never
	// got a failure stamp and re-took the one-per-session slot forever. Failing
	// here, like a missing asset match, keeps this an ordinary "no install"
	// outcome both callers already handle.
	if (!Array.isArray(releaseJson.assets)) {
		logSessionStart(
			`github-install ${tool.id}: release metadata has no assets array`,
		);
		return undefined;
	}

	const asset =
		pickReleaseAsset(releaseJson.assets, assetSubstring) ??
		deriveReleaseAsset(tool, releaseJson.tag_name, assetSubstring);
	if (!asset) {
		logSessionStart(
			`github-install ${tool.id}: no asset matched "${assetSubstring}"`,
		);
		return undefined;
	}

	const assetName = asset.name;
	const launcherRuntime = launcherForGitHubAsset(spec, assetName);
	if (
		launcherRuntime &&
		(await missingRuntime(tool, launcherRuntime, ["--version"])) !== undefined
	) {
		logSessionStart(
			`github-install ${tool.id}: ${launcherRuntime} not found — asset requires a runtime launcher`,
		);
		return undefined;
	}
	if (await rejectedStartBlocks(tool)) return undefined;

	logSessionStart(`github-install ${tool.id}: downloading ${asset.name}`);
	debugLog(
		`[github] downloading ${asset.name} from ${asset.browser_download_url}`,
	);

	await fs.mkdir(GITHUB_BIN_DIR, { recursive: true });

	const binaryName = tool.binaryName ?? tool.id;
	const isWindows = platform === "win32";
	const finalBinaryName = getGitHubInstalledBinaryName(
		binaryName,
		platform,
		asset.name,
	);
	// Everything is written here first and moved into the bin only once the
	// start file answers (#6509).
	const stageDir = path.join(
		GITHUB_BIN_DIR,
		`.stage-${tool.id}-${randomUUID()}`,
	);
	let destPath = path.join(stageDir, finalBinaryName);
	let payload = finalBinaryName;
	const downloadPath = path.join(
		GITHUB_BIN_DIR,
		`.${tool.id}.download-${randomUUID()}`,
	);
	const downloadStart = Date.now();
	let downloadedBytes = 0;
	try {
		({ bytes: downloadedBytes } = await streamDownloadInstallerFile(
			asset.browser_download_url,
			downloadPath,
		));
		logSessionStart(
			`github-install ${tool.id}: downloaded ${asset.name} (${downloadedBytes} bytes, ${Date.now() - downloadStart}ms)`,
		);
	} catch (err) {
		await fs.rm(downloadPath, { force: true });
		recordDegradationOnce({
			kind: "managed-tool-download",
			subject: tool.id,
			reason: (err as Error).message,
		});
		logSessionStart(
			`github-install ${tool.id}: streamed download failed: ${(err as Error).message}`,
		);
		return undefined;
	}

	try {
		assertManagedBinDirInsidePinnedHome(tool.id);
		await fs.mkdir(stageDir, { recursive: true });
		if (launcherRuntime) {
			payload = `${tool.id}${assetName.endsWith(".phar") ? ".phar" : ".jar"}`;
			const assetPath = path.join(
				stageDir,
				`${tool.id}${assetName.endsWith(".phar") ? ".phar" : ".jar"}`,
			);
			await fs.rename(downloadPath, assetPath);
			if (!isWindows) await fs.chmod(assetPath, 0o750);
			const launcherName = isWindows ? `${binaryName}.bat` : binaryName;
			destPath = path.join(stageDir, launcherName);
			const runtimeTarget = assetName.endsWith(".phar")
				? `${tool.id}.phar`
				: `${tool.id}.jar`;
			const command = isWindows
				? `@echo off\r\n${launcherRuntime} "%~dp0${runtimeTarget}" %*\r\n`
				: `#!/bin/sh\nexec ${launcherRuntime} "$(dirname "$0")/${runtimeTarget}" "$@"\n`;
			await writeFileAtomicAsync(destPath, command, {
				bestEffort: false,
				mode: isWindows ? undefined : 0o750,
			});
		} else if (assetName.endsWith(".gz") && !assetName.endsWith(".tar.gz")) {
			// Bare gzip (e.g. rust-analyzer-x86_64-unknown-linux-gnu.gz) — decompress directly
			const decompressedPath = `${downloadPath}.decompressed`;
			await pipeline(
				createReadStream(downloadPath),
				createGunzip(),
				createWriteStream(decompressedPath),
			);
			await fs.rename(decompressedPath, destPath);
			if (!isWindows) await fs.chmod(destPath, 0o750);
		} else if (assetName.endsWith(".tar.gz") || assetName.endsWith(".tar.xz")) {
			// Write archive to temp file, extract with system tar
			const tmpArchive = path.join(GITHUB_BIN_DIR, `_tmp_${assetName}`);
			await fs.rename(downloadPath, tmpArchive);
			const tmpDir = path.join(GITHUB_BIN_DIR, `_tmp_extract_${tool.id}`);
			await fs.mkdir(tmpDir, { recursive: true });

			const extracted = await runCommand(
				"tar",
				["xf", tmpArchive, "-C", tmpDir],
				GITHUB_BIN_DIR,
			);
			await fs.rm(tmpArchive, { force: true });

			if (!extracted) {
				await fs.rm(tmpDir, { recursive: true, force: true });
				logSessionStart(
					`github-install ${tool.id}: tar extraction failed for ${assetName}`,
				);
				return undefined;
			}

			// Locate the binary at any depth — handles both flat tarballs (e.g.
			// gleam ships a bare `gleam` at the archive root) and tools nested
			// under a top-level dir (e.g. shellcheck-vX/shellcheck). Each registered
			// tar tool has a uniquely-named binary, so a recursive match is
			// unambiguous; this replaces the old `--strip-components=1` assumption,
			// which silently extracted nothing from a flat tarball.
			const tarBinaryName = spec.binaryInArchive ?? binaryName;
			const tarSrcBinary = await findFirstFileRecursive(
				tmpDir,
				getArchiveBinaryCandidates(tarBinaryName, platform, assetName),
			);
			if (!tarSrcBinary) {
				await fs.rm(tmpDir, { recursive: true, force: true });
				logSessionStart(
					`github-install ${tool.id}: binary candidates ${JSON.stringify(
						getArchiveBinaryCandidates(tarBinaryName, platform, assetName),
					)} not found in tar ${assetName}`,
				);
				return undefined;
			}
			await fs.rename(tarSrcBinary, destPath);
			await fs.rm(tmpDir, { recursive: true, force: true });
			if (!isWindows) await fs.chmod(destPath, 0o750);
		} else if (assetName.endsWith(".zip")) {
			const tmpArchive = path.join(GITHUB_BIN_DIR, `_tmp_${assetName}`);
			await fs.rename(downloadPath, tmpArchive);
			const tmpDir = path.join(GITHUB_BIN_DIR, `_tmp_extract_${tool.id}`);

			const unpacked = await unpackArchive(tmpArchive, tmpDir);

			await fs.rm(tmpArchive, { force: true });

			if (!unpacked.ok) {
				await fs.rm(tmpDir, { recursive: true, force: true });
				reportUnpackFailure(tool.id, "zip", unpacked);
				logSessionStart(
					`github-install ${tool.id}: zip extraction failed for ${assetName} (${unpacked.reason}: ${unpacked.detail})`,
				);
				return undefined;
			}

			// Find binary — may be at root or inside a subdir
			const archiveBinaryName = spec.binaryInArchive ?? binaryName;
			const srcBinary = await findFirstFileRecursive(
				tmpDir,
				getArchiveBinaryCandidates(archiveBinaryName, platform, assetName),
			);
			if (!srcBinary) {
				await fs.rm(tmpDir, { recursive: true, force: true });
				logSessionStart(
					`github-install ${tool.id}: binary candidates ${JSON.stringify(
						getArchiveBinaryCandidates(archiveBinaryName, platform, assetName),
					)} not found in zip ${assetName}`,
				);
				return undefined;
			}
			if (spec.bundleArchiveDlls) {
				const siblingDir = path.dirname(srcBinary);
				for (const entry of await fs.readdir(siblingDir)) {
					if (entry.toLowerCase().endsWith(".dll")) {
						await fs.rename(
							path.join(siblingDir, entry),
							path.join(stageDir, entry),
						);
					}
				}
			}
			await fs.rename(srcBinary, destPath);
			await fs.rm(tmpDir, { recursive: true, force: true });
			if (!isWindows) await fs.chmod(destPath, 0o750);
		} else {
			// Bare binary (e.g. shfmt_*_linux_amd64)
			await fs.rename(downloadPath, destPath);
			if (!isWindows) await fs.chmod(destPath, 0o750);
		}

		// Download any sibling assets the primary wrapper depends on (e.g. ktlint's
		// `ktlint` jar next to `ktlint.bat`, #218). Matched by EXACT name and written
		// as bare files into the same dir; a missing one fails the install.
		for (const extraName of spec.extraAssets?.(platform, arch) ?? []) {
			const extraAsset = releaseJson.assets.find((a) => a.name === extraName);
			if (!extraAsset) {
				logSessionStart(
					`github-install ${tool.id}: required extra asset "${extraName}" not found`,
				);
				return undefined;
			}
			const extraPath = path.join(
				GITHUB_BIN_DIR,
				`.${tool.id}.${extraName}.download-${randomUUID()}`,
			);
			try {
				const { bytes } = await streamDownloadInstallerFile(
					extraAsset.browser_download_url,
					extraPath,
				);
				await fs.rename(extraPath, path.join(stageDir, extraName));
				logSessionStart(
					`github-install ${tool.id}: installed extra asset ${extraName} (${bytes} bytes)`,
				);
			} catch (err) {
				await fs.rm(extraPath, { force: true });
				recordDegradationOnce({
					kind: "managed-tool-download",
					subject: `${tool.id}:${extraName}`,
					reason: (err as Error).message,
				});
				logSessionStart(
					`github-install ${tool.id}: extra asset ${extraName} download failed: ${(err as Error).message}`,
				);
				return undefined;
			}
		}

		const published = await publishStaged(
			tool,
			stageDir,
			path.basename(destPath),
			payload,
		);
		if (!published) return undefined;
		debugLog(`[github] installed ${tool.name} → ${published}`);
		logSessionStart(`github-install ${tool.id}: installed → ${published}`);
		return published;
	} catch (err) {
		logSessionStart(
			`github-install ${tool.id}: install failed: ${(err as Error).message}`,
		);
		return undefined;
	} finally {
		await fs.rm(downloadPath, { force: true });
		await fs.rm(`${downloadPath}.decompressed`, { force: true });
		await fs.rm(stageDir, { recursive: true, force: true });
	}
}

/** Recursively find the first matching file under a directory. */
async function findFirstFileRecursive(
	dir: string,
	names: string[],
): Promise<string | undefined> {
	const wanted = new Set(names.map((name) => name.toLowerCase()));
	const entries = await fs.readdir(dir, { withFileTypes: true });
	for (const entry of entries) {
		const full = path.join(dir, entry.name);
		if (entry.isDirectory()) {
			const found = await findFirstFileRecursive(full, names);
			if (found) return found;
		} else if (wanted.has(entry.name.toLowerCase())) {
			return full;
		}
	}
	return undefined;
}

/**
 * Install an npm package tool
 */
/**
 * Packages that require postinstall scripts to download native binaries.
 * All others get --ignore-scripts to prevent arbitrary code execution during install.
 */
const NEEDS_POSTINSTALL = new Set([
	"@biomejs/biome",
	"@ast-grep/cli", // postinstall copies platform binary (ast-grep.exe/sg.exe) into place
	"@ast-grep/napi",
	"esbuild",
	"intelephense", // postinstall fetches platform binary; --ignore-scripts breaks install
]);

/**
 * Does this npm package need its lifecycle scripts to install correctly?
 *
 * Exported so the periodic refresh (#1730) re-runs each package under the SAME
 * script policy its original install used. A refresh that drops
 * `--ignore-scripts` for biome or `@ast-grep/cli` leaves the JS launcher
 * updated and its native binary on the old version.
 */
export function npmToolNeedsPostinstall(packageName: string): boolean {
	return NEEDS_POSTINSTALL.has(packageName);
}

/**
 * The managed npm tools whose installed version is free to move — every
 * registry entry with `installStrategy: "npm"` and an UNPINNED `packageName`.
 *
 * Derived from `TOOLS` on every call rather than listed by hand: a hand-kept
 * copy of a registry is the single-source-of-truth defect this repo keeps
 * finding, and a new npm tool added to `TOOLS` must be refreshed without anyone
 * remembering a second list.
 *
 * Packages carrying an explicit `name@1.2.3` pin are excluded. The pin IS the
 * intended version, and #589's drift check already reinstalls a managed copy
 * that wanders off it.
 */
export function getRefreshableManagedNpmTools(): Array<{
	toolId: string;
	packageName: string;
	binaryName: string;
}> {
	const seenPackages = new Set<string>();
	return getRefreshableManagedTools()
		.filter((candidate) => candidate.strategy === "npm")
		.map((candidate) => ({
			toolId: candidate.toolId,
			// The npm branch of getRefreshableManagedTools only admits entries that
			// have both, so these are total.
			packageName: candidate.packageName as string,
			binaryName: candidate.binaryName as string,
		}))
		.filter((candidate) => {
			if (seenPackages.has(candidate.packageName)) return false;
			seenPackages.add(candidate.packageName);
			return true;
		});
}

// --- Periodic refresh seam for the non-npm strategies (#1747) ---

export type ManagedToolStrategy = ToolDefinition["installStrategy"];

export interface RefreshableManagedTool {
	toolId: string;
	strategy: ManagedToolStrategy;
	checkArgs: string[];
	packageName?: string;
	/** npm only — what `installNpmTool` verifies after an install or update. */
	binaryName?: string;
	/** Registry-scoped ceiling for managed verification probes. */
	verificationTimeoutMs?: number;
	/**
	 * npm only — see {@link packageEntryVerification}. Carried on the candidate
	 * because the refresh verifies the SAME binary `installNpmTool` does, and a
	 * tool whose `--version` probe can never return a verdict must not have one
	 * demanded of it after an update either (#2722).
	 */
	packageEntryOf?: string;
	/**
	 * The identity of what the tool's coordinate resolves to TODAY, when that
	 * identity is knowable without a network call. `archive` and `maven` entries
	 * carry a version pinned in this registry, so their identity is the resolved
	 * URL or the Maven GAV; a change to it means the installed artifact is stale
	 * against the pin. `github` resolves `releases/latest` at refresh time and
	 * `npm`/`pip`/`gem` resolve inside their package manager, so all three leave
	 * this undefined.
	 */
	pinnedCoordinate?: string;
}

/** The Maven GAV a `maven` entry pins, as a stable identity string. */
function mavenCoordinate(spec: MavenJarSpec): string {
	return [
		spec.repoBaseUrl ?? MAVEN_CENTRAL_BASE,
		spec.groupId,
		spec.artifactId,
		spec.version,
		spec.classifier ?? "",
	].join(":");
}

/**
 * Every managed tool whose installed copy is allowed to move, across ALL six
 * install strategies — the single source of truth the periodic refresh selects
 * from (#1730, #1747).
 *
 * Derived from `TOOLS` on every call rather than listed by hand. A hand-kept
 * copy of a registry is the defect shape this repo keeps re-finding, and a tool
 * added to `TOOLS` must become refreshable without anyone remembering a second
 * list.
 *
 * Excluded: npm packages carrying an explicit `name@1.2.3` pin (the pin IS the
 * intended version, and #589's drift check already repairs those), and any
 * entry with no coordinate to re-resolve at all.
 */
export function getRefreshableManagedTools(): RefreshableManagedTool[] {
	const refreshable: RefreshableManagedTool[] = [];
	for (const tool of TOOLS) {
		switch (tool.installStrategy) {
			case "npm": {
				if (!tool.packageName) continue;
				if (parsePinnedVersion(tool.packageName) !== undefined) continue;
				// `binaryName` is what `installNpmTool` verifies after an install, and
				// the refresh has to verify the SAME path after an update. An npm
				// entry without one cannot be verified, so it is not refreshed either.
				if (!tool.binaryName) continue;
				refreshable.push({
					toolId: tool.id,
					strategy: "npm",
					checkArgs: tool.checkArgs,
					packageName: tool.packageName,
					binaryName: tool.binaryName,
					verificationTimeoutMs: tool.verificationTimeoutMs,
					packageEntryOf: packageEntryVerification(tool),
				});
				break;
			}
			case "pip":
			case "gem": {
				if (!tool.packageName) continue;
				refreshable.push({
					toolId: tool.id,
					strategy: tool.installStrategy,
					checkArgs: tool.checkArgs,
					packageName: tool.packageName,
				});
				break;
			}
			case "github": {
				if (!tool.github) continue;
				refreshable.push({
					toolId: tool.id,
					strategy: "github",
					checkArgs: tool.checkArgs,
				});
				break;
			}
			case "maven": {
				if (!tool.maven) continue;
				refreshable.push({
					toolId: tool.id,
					strategy: "maven",
					checkArgs: tool.checkArgs,
					pinnedCoordinate: mavenCoordinate(tool.maven),
				});
				break;
			}
			case "archive": {
				if (!tool.archive) continue;
				const url = resolveArchiveUrl(tool.archive);
				// No archive for this platform/arch: nothing is installed and nothing
				// can be refreshed.
				if (!url) continue;
				refreshable.push({
					toolId: tool.id,
					strategy: "archive",
					checkArgs: tool.checkArgs,
					pinnedCoordinate: url,
				});
				break;
			}
		}
	}
	return refreshable;
}

/**
 * Is this tool present in a location pi-lens itself installs to?
 *
 * Deliberately filesystem-only — no spawn, no network. The refresh runs this
 * over candidates on a background timer, and a presence check that spawned a
 * probe per tool would cost more than the refresh it gates.
 *
 * A tool pi-lens has never installed is never refreshed: `pip install -U` or a
 * release download on an absent tool would turn a refresh into an unrequested
 * install.
 */
export async function isManagedToolPresent(toolId: string): Promise<boolean> {
	const tool = TOOLS.find((t) => t.id === toolId);
	if (!tool) return false;
	switch (tool.installStrategy) {
		case "npm": {
			if (!tool.packageName) return false;
			try {
				await fs.access(
					path.join(
						TOOLS_DIR,
						"node_modules",
						tool.packageName,
						"package.json",
					),
				);
				return true;
			} catch {
				return false;
			}
		}
		case "github":
		case "maven":
			return (
				(await findGitHubToolPath(tool.binaryName ?? tool.id)) !== undefined
			);
		case "archive":
			// A launcher archive leaves a shim in the managed bin; a TREE BUNDLE
			// leaves only its extract dir, confirmed via the tree marker.
			return (
				(await findGitHubToolPath(tool.binaryName ?? tool.id)) !== undefined ||
				(await getArchiveTreeBundlePath(tool)) !== undefined
			);
		case "pip":
		case "gem": {
			// pip/gem installs are not namespaced to pi-lens: they land in the
			// user's site/gem dirs, so there is no pi-lens-owned directory to look
			// in. The persisted probe cache is the record of where this tool last
			// resolved, and it is written from the same discovery pass the install
			// path uses. An entry whose file is gone is not presence.
			const cached = (await readProbeCache())[toolId];
			return cached?.path !== undefined && existsSync(cached.path);
		}
		default:
			return false;
	}
}

/**
 * Version this tool reports today, read by running its own `--version` probe.
 *
 * Only used for `pip` and `gem`, the two strategies with no readable
 * coordinate: their package managers install into user-owned directories with
 * no manifest pi-lens can read, so the binary itself is the only source. Costs
 * one spawn, bounded by the same one-tool-per-session budget as the refresh.
 */
async function probeManagedToolVersion(
	tool: ToolDefinition,
): Promise<string | undefined> {
	const cached = (await readProbeCache())[tool.id];
	if (!cached?.path || !existsSync(cached.path)) return undefined;
	try {
		const result = await probeToolAsync(cached.path, tool.checkArgs, {
			timeout: getToolVerificationTimeout(tool),
			input: "",
			ignoreAmbientSignal: true,
			resourceLabel: `tool-refresh-version:${tool.id}`,
		});
		if (result.status !== 0) return undefined;
		return extractVersionToken(`${result.stdout}\n${result.stderr}`);
	} catch {
		return undefined;
	}
}

/** What the caller already knows about this tool from its persisted stamp. */
export interface ManagedToolRefreshKnownState {
	/** Last recorded resolution identity (release tag, or pinned coordinate). */
	resolutionId?: string;
	/** Last recorded `ETag` for the GitHub release query. */
	etag?: string;
	/** Last recorded installed version. */
	version?: string;
	/** {@link installedFileStamp} of the file that record describes. */
	file?: string;
}

export interface ManagedToolRefreshAttempt {
	ok: boolean;
	/** True when the re-resolution proved nothing moved, so nothing was downloaded. */
	unchanged: boolean;
	/** Resolution identity to persist for the next comparison. */
	resolutionId?: string;
	/** `ETag` to persist and replay as `If-None-Match` next time. */
	etag?: string;
	/**
	 * Version now installed, when this strategy can read one. Per-strategy
	 * meaning documented once, on `ManagedToolRefreshEntry.version` in
	 * `managed-tool-refresh.ts` (#1759 review F8) — this field feeds that one
	 * directly.
	 */
	version?: string;
	/** Failure detail for the ledger, when `ok` is false. */
	reason?: string;
	/**
	 * Refused before any strategy ran — the install kill-switch, the
	 * project-trust gate, or a held install lock (#1759 review F2). Distinct
	 * from a real failure: the caller neither degrades nor stamps a refusal,
	 * so the retry cooldown is not spent on a block that has nothing to do
	 * with the tool itself.
	 */
	declined?: boolean;
	/** A failed upgrade already replaced the installed files. */
	replaced?: boolean;
}

export interface ManagedInstallGate {
	ok: boolean;
	/** Present only when `ok` is true; the caller must release it when done. */
	release?: () => Promise<void>;
	/** Present only when `ok` is false — always a refusal, never a failure. */
	reason?: string;
}

/**
 * The three checks every install-triggering path must clear before touching
 * `TOOLS_DIR`: the `PI_LENS_DISABLE_TOOL_INSTALL` kill-switch, the
 * `assertInstallAllowed` project-trust gate (the #1334 S5 boundary), and the
 * shared install lock — acquired here, released by the caller when its
 * strategy work finishes.
 *
 * Shared by `refreshManagedTool` below (the five non-npm strategies) and
 * `refreshNpmOne` in `managed-tool-refresh.ts` (#1759 review R2), so a
 * refusal means the same thing everywhere — a declined, unstamped skip, not
 * a degradation — regardless of which of the six strategies asked. Before
 * this was pulled out as its own function, npm's refresh spawned `npm
 * update` directly with none of these three checks: the kill switch, the
 * trust gate and the lock governed five strategies and silently exempted
 * the sixth.
 */
export async function acquireManagedInstallGate(
	context: string,
): Promise<ManagedInstallGate> {
	if (isToolInstallDisabled()) {
		return {
			ok: false,
			reason: "installation disabled by PI_LENS_DISABLE_TOOL_INSTALL=1",
		};
	}
	if (!assertInstallAllowed(context)) {
		return {
			ok: false,
			reason: `project trust: ${projectTrustDenialReason()}`,
		};
	}
	// Held for the whole strategy call, not just the final write — a refresh
	// can race a concurrent `ensureTool` install of the SAME tool into the SAME
	// managed destination, and both write to `TOOLS_DIR` unlocked otherwise.
	const lock = await acquireInstallLock();
	if (!lock.release) {
		return { ok: false, reason: lock.reason ?? "install lock held" };
	}
	return { ok: true, release: lock.release };
}

/**
 * Re-resolve one non-npm managed tool and, only if its coordinate actually
 * moved, reinstall it (#1747).
 *
 * Never throws and never removes the installed copy: on any failure the
 * currently installed version keeps serving and the caller records a
 * degradation. npm is NOT handled here — `managed-tool-refresh.ts` owns that
 * path because it needs the package-manager resolver, and gates itself
 * through `acquireManagedInstallGate` directly.
 *
 * #1759 review F2: this used to call the strategy functions directly, which
 * bypassed every install guard `installTool`/`ensureTool` honor —
 * `PI_LENS_DISABLE_TOOL_INSTALL`, the `assertInstallAllowed` project-trust
 * gate (the #1334 S5 boundary), and `acquireInstallLock`. A refresh IS an
 * install trigger, just an unattended one, so it now passes through the same
 * three gates before any strategy runs. A refusal is `declined: true`, not a
 * degradation — see `ManagedToolRefreshAttempt.declined`.
 */
export async function refreshManagedTool(
	toolId: string,
	known: ManagedToolRefreshKnownState = {},
): Promise<ManagedToolRefreshAttempt> {
	const tool = TOOLS.find((t) => t.id === toolId);
	if (!tool) {
		return { ok: false, unchanged: true, reason: "unknown tool id" };
	}
	if (
		tool.installStrategy !== "github" &&
		tool.installStrategy !== "pip" &&
		tool.installStrategy !== "gem" &&
		tool.installStrategy !== "maven" &&
		tool.installStrategy !== "archive"
	) {
		return {
			ok: false,
			unchanged: true,
			reason: `strategy ${tool.installStrategy} is not refreshable here`,
		};
	}
	// Captured into a local so the narrowing above survives the `await` below —
	// TS drops property narrowing (`tool.installStrategy`) across an `await`,
	// which would otherwise make the switch look non-exhaustive.
	const strategy = tool.installStrategy;

	const gate = await acquireManagedInstallGate(
		`managed tool refresh: ${toolId}`,
	);
	if (!gate.ok) {
		return { ok: false, unchanged: true, declined: true, reason: gate.reason };
	}
	try {
		switch (strategy) {
			case "github":
				return await refreshGitHubManagedTool(tool, known);
			case "pip":
			case "gem":
				return await refreshPackageManagerManagedTool(tool);
			case "maven":
			case "archive":
				return await refreshPinnedManagedTool(tool, known);
			default:
				return {
					ok: false,
					unchanged: true,
					reason: `strategy ${strategy} is not refreshable here`,
				};
		}
	} finally {
		await gate.release?.();
	}
}

/**
 * `github`: ask `releases/latest` whether the tag moved, and download only if
 * it did.
 *
 * Three things keep 27 GitHub-release tools off GitHub's rate limit. The
 * per-tool weekly stamp means one query per tool per week; the one-refresh-per-
 * session budget means at most one query per session; and the stored `ETag`
 * replayed as `If-None-Match` makes the common answer a 304, which GitHub does
 * not charge against the limit at all. A 304, or a tag equal to the recorded
 * one, downloads nothing.
 */
async function refreshGitHubManagedTool(
	tool: ToolDefinition,
	known: ManagedToolRefreshKnownState,
): Promise<ManagedToolRefreshAttempt> {
	const spec = tool.github;
	if (!spec) return { ok: false, unchanged: true, reason: "no github spec" };

	// "Unchanged" needs the installed file to be the one the record saw (#6509).
	// Otherwise a 304 or an equal tag would leave another binary in place, so
	// neither the ETag nor the tag is trusted. A record with no file stamp
	// (written before #6509) reinstalls once.
	const fileMatches = await matchesRecordedFile(tool.id, known);
	const etag = fileMatches ? known.etag : undefined;

	let response: HttpGetResponse;
	try {
		response = await httpsGetWithMeta(
			`https://api.github.com/repos/${spec.repo}/releases/latest`,
			5,
			{
				...(await githubApiAuthHeaders()),
				...(etag ? { "If-None-Match": etag } : {}),
			},
		);
	} catch (err) {
		const reason =
			err instanceof GitHubHttpError && err.anonymousRateLimitExhausted
				? "GitHub API rate limit exhausted; authenticate with `gh auth login` or set GITHUB_TOKEN/GH_TOKEN and retry"
				: `release query failed: ${(err as Error).message}`;
		if (err instanceof GitHubHttpError && err.anonymousRateLimitExhausted) {
			recordDegradationOnce({
				kind: "github-api-rate-limit",
				subject: tool.id,
				reason,
			});
		}
		return {
			ok: false,
			unchanged: true,
			reason,
		};
	}

	if (response.statusCode === 304) {
		return {
			ok: true,
			unchanged: true,
			resolutionId: known.resolutionId,
			etag: known.etag,
			version: known.version,
		};
	}

	let release: GitHubReleaseMetadata;
	try {
		const parsed: unknown = JSON.parse(response.body.toString("utf8"));
		// #1759 review F3: `JSON.parse` succeeds on `null`, an array, or a bare
		// string just as happily as on an object — any of those would throw
		// reading `.tag_name` below, uncaught, and skip every stamp write this
		// candidate ever gets. Reject the shape here instead of downstream.
		if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
			throw new Error("release metadata is not an object");
		}
		release = parsed as GitHubReleaseMetadata;
	} catch (err) {
		return {
			ok: false,
			unchanged: true,
			reason: `release metadata unparseable: ${(err as Error).message}`,
		};
	}
	const tag = release.tag_name;
	if (!tag) {
		return { ok: false, unchanged: true, reason: "release has no tag_name" };
	}
	if (fileMatches && known.resolutionId === tag) {
		return {
			ok: true,
			unchanged: true,
			resolutionId: tag,
			etag: response.etag ?? known.etag,
			version: known.version ?? tag,
		};
	}

	const installed = await installGitHubTool(tool, release);
	if (!installed) {
		return {
			ok: false,
			unchanged: true,
			// Keep the ETag off the failure stamp: replaying it would make the next
			// attempt a 304 and skip the download this one never completed.
			resolutionId: known.resolutionId,
			version: known.version,
			// A publish that stopped half way already moved the recorded file.
			replaced: fileMatches && !(await matchesRecordedFile(tool.id, known)),
			reason: `install from release ${tag} failed: ${installFailureReasons.get(tool.id) ?? "see log"}`,
		};
	}
	await updateProbeCache(tool.id, installed);
	return {
		ok: true,
		unchanged: false,
		resolutionId: tag,
		etag: response.etag,
		version: tag,
	};
}

/** Is the installed file still the one `known` was recorded against? */
async function matchesRecordedFile(
	toolId: string,
	known: ManagedToolRefreshKnownState,
): Promise<boolean> {
	return (
		known.file !== undefined &&
		known.file === (await installedFileStamp(toolId))
	);
}

/**
 * `pip` and `gem`: re-run pi-lens's own install command in upgrade form.
 *
 * There is no coordinate to compare first — the registry pins no version and
 * the package managers install into user-owned directories with no manifest
 * pi-lens can read — so the tool's own `--version` output before and after is
 * what says whether anything moved.
 */
async function refreshPackageManagerManagedTool(
	tool: ToolDefinition,
): Promise<ManagedToolRefreshAttempt> {
	if (!tool.packageName) {
		return { ok: false, unchanged: true, reason: "no package name" };
	}
	const previous = await probeManagedToolVersion(tool);
	const installed =
		tool.installStrategy === "pip"
			? // `-U` is the whole fix: without it pip treats the installed copy as
				// satisfying the requirement and the day-one version never moves.
				await installPipTool(
					tool.id,
					tool.packageName,
					tool.binaryName ?? tool.id,
					{
						upgrade: true,
					},
				)
			: // `gem install` always fetches the newest version that satisfies the
				// requirement, so the install command IS the upgrade command.
				await installGemTool(tool.id, tool.packageName);
	if (!installed) {
		return {
			ok: false,
			unchanged: true,
			version: previous,
			reason: `${tool.installStrategy} upgrade failed`,
		};
	}
	// The launcher this upgrade changed. pip names it (#6504: the upgrade can
	// move a tool out of the shared venv); a bare name from the `--user` rung
	// names nothing, and PATH could answer with an unrelated copy (#6509). gem
	// rewrites the binstub the cache already holds.
	const launcher =
		tool.installStrategy === "gem"
			? (await readProbeCache())[tool.id]?.path
			: isFullyQualified(installed)
				? installed
				: undefined;
	// Drop every cached claim before the check: the upgrade already replaced
	// the files, so nothing earlier still describes them.
	invalidateManagedToolResolution(tool.id);
	const verdict = launcher ? await startVerdict(tool, launcher) : undefined;
	if (!launcher || verdict !== "starts") {
		return {
			ok: false,
			unchanged: false,
			replaced: true,
			reason:
				verdict === "broken"
					? `${tool.installStrategy} upgrade left ${launcher} unable to start; the tool is now broken`
					: verdict === "unproven"
						? `${tool.installStrategy} upgrade ran but the start check of ${launcher} did not finish`
						: `${tool.installStrategy} upgrade ran but the launcher it changed cannot be named; its cached path was dropped`,
		};
	}
	await updateProbeCache(tool.id, launcher);
	const current = await probeManagedToolVersion(tool);
	return {
		ok: true,
		// An unreadable version on both sides cannot prove a move, so it reads as
		// unchanged rather than inventing one.
		unchanged:
			previous === undefined || current === undefined || previous === current,
		version: current ?? previous,
	};
}

/**
 * `maven` and `archive`: both pin an explicit version in THIS registry, so
 * their coordinate cannot move upstream — it moves when pi-lens bumps it.
 *
 * The freeze for these two is therefore the mirror image of the npm one: the
 * installer only installs when the tool is ABSENT, so a repo that bumps
 * spotbugs from 4.10.2 to 4.11.0 leaves every existing machine on 4.10.2
 * forever. Comparing the recorded coordinate against the registry's current one
 * catches exactly that, and costs no network when they match.
 *
 * A tool with no recorded coordinate is reinstalled once. pi-lens cannot read
 * which pin the installed artifact came from — an archive bundle carries no
 * manifest it writes — so the only way to make the installed copy provably
 * match the declared pin is to install it. That happens at most once per tool,
 * ever, and the stamp it writes suppresses it from then on.
 */
async function refreshPinnedManagedTool(
	tool: ToolDefinition,
	known: ManagedToolRefreshKnownState,
): Promise<ManagedToolRefreshAttempt> {
	const coordinate =
		tool.installStrategy === "maven"
			? tool.maven && mavenCoordinate(tool.maven)
			: tool.archive && resolveArchiveUrl(tool.archive);
	if (!coordinate) {
		return {
			ok: false,
			unchanged: true,
			reason: "no coordinate for this platform",
		};
	}
	const fileMatches = await matchesRecordedFile(tool.id, known);
	if (known.resolutionId === coordinate && fileMatches) {
		return {
			ok: true,
			unchanged: true,
			resolutionId: coordinate,
			version: known.version,
		};
	}
	const installed =
		tool.installStrategy === "maven"
			? await installMavenTool(tool)
			: await installArchiveTool(tool);
	if (!installed) {
		return {
			ok: false,
			unchanged: true,
			resolutionId: known.resolutionId,
			version: known.version,
			replaced: fileMatches && !(await matchesRecordedFile(tool.id, known)),
			reason: `reinstall from ${coordinate} failed: ${installFailureReasons.get(tool.id) ?? "see log"}`,
		};
	}
	await updateProbeCache(tool.id, installed);
	// An unproven publish drops the resolution id: record no version for it.
	// (A release never gets here unproven: its refresh replaces a present
	// launcher, which the start check refuses.)
	if (!lastInstallResolutionId.has(tool.id))
		return { ok: true, unchanged: false };
	return {
		ok: true,
		// A first-ever stamp is an adoption, not a version move: the coordinate did
		// not change, pi-lens simply had no record of it. Reporting it as a move
		// would put a false "x → y" row in the log.
		unchanged:
			known.resolutionId === undefined || known.resolutionId === coordinate,
		resolutionId: coordinate,
		version: coordinate,
	};
}

/**
 * The managed `node_modules/.bin` path for a tool binary, spelled the way
 * `installNpmTool` spells it (npm writes a `.cmd` shim on Windows, and that
 * shim — not its extensionless POSIX sibling — is the executable).
 *
 * Exported so the periodic refresh (#1730) verifies the same path the install
 * verified, instead of rebuilding the convention next to it.
 */
export function resolveManagedNpmBinPath(binaryName: string): string {
	const binBase = path.join(TOOLS_DIR, "node_modules", ".bin", binaryName);
	return installerPlatform() === "win32" ? `${binBase}.cmd` : binBase;
}

/**
 * Drop every cached claim about where a tool resolves: the in-memory
 * resolved-path cache and the 24h on-disk probe cache.
 *
 * The probe cache keys on the binary's path and mtime, and a package-manager
 * update rewrites the package while frequently leaving the `.bin` shim's mtime
 * alone. Without this, a refresh that changed the version — or left a binary
 * that no longer runs — kept serving the previous answer from cache for up to
 * a day (#1746 review F2). Callers fall through to a fresh probe, which is the
 * path that can repair a broken install.
 */
export function invalidateManagedToolResolution(toolId: string): void {
	resolvedPathCache.delete(toolId);
	if (_probeCache !== null) delete _probeCache[toolId];
	markProbeCacheChange(toolId, null);
}

const MAVEN_CENTRAL_BASE = "https://repo1.maven.org/maven2";

/**
 * Install a Maven-distributed runnable fat JAR: download it into the managed bin
 * and write a `java -jar` launcher next to it (so it resolves like any managed
 * binary via findGitHubToolPath). Requires a JRE — gated on `java` availability.
 */
async function installMavenTool(
	tool: ToolDefinition,
): Promise<string | undefined> {
	const spec = tool.maven;
	if (!spec) return undefined;
	const binaryName = tool.binaryName ?? tool.id;
	const isWindows = process.platform === "win32";

	if ((await missingRuntime(tool, "java", ["-version"])) !== undefined) {
		logSessionStart(
			`maven-install ${tool.id}: java not found — a JAR tool can't run without a JRE`,
		);
		return undefined;
	}

	// Strip trailing slashes without a regex (the `\/+$` form trips ReDoS
	// scanners — S5852 — even though the input is a trusted constant/registry
	// value). A plain loop is unambiguously linear.
	let base = spec.repoBaseUrl ?? MAVEN_CENTRAL_BASE;
	while (base.endsWith("/")) base = base.slice(0, -1);
	const groupPath = spec.groupId.replace(/\./g, "/");
	const jarFile = `${spec.artifactId}-${spec.version}${
		spec.classifier ? `-${spec.classifier}` : ""
	}.jar`;
	const url = `${base}/${groupPath}/${spec.artifactId}/${spec.version}/${jarFile}`;
	lastInstallResolutionId.set(tool.id, mavenCoordinate(spec));
	if (await rejectedStartBlocks(tool)) return undefined;

	logSessionStart(`maven-install ${tool.id}: downloading ${url}`);
	await fs.mkdir(GITHUB_BIN_DIR, { recursive: true });
	const jarDownloadPath = path.join(
		GITHUB_BIN_DIR,
		`.${tool.id}.jar-${randomUUID()}`,
	);
	try {
		await streamDownloadInstallerFile(url, jarDownloadPath);
	} catch (err) {
		await fs.rm(jarDownloadPath, { force: true });
		recordDegradationOnce({
			kind: "managed-tool-download",
			subject: tool.id,
			reason: (err as Error).message,
		});
		logSessionStart(
			`maven-install ${tool.id}: download failed: ${(err as Error).message}`,
		);
		return undefined;
	}

	const stageDir = path.join(
		GITHUB_BIN_DIR,
		`.stage-${tool.id}-${randomUUID()}`,
	);
	try {
		assertManagedBinDirInsidePinnedHome(tool.id);
		await fs.mkdir(stageDir, { recursive: true });
		const jarPath = path.join(stageDir, `${tool.id}.jar`);
		await fs.rename(jarDownloadPath, jarPath);

		// Launcher so the tool resolves as a normal command in the managed bin.
		const launcherName = isWindows ? `${binaryName}.bat` : binaryName;
		const launcherPath = path.join(stageDir, launcherName);
		if (isWindows) {
			await writeFileAtomicAsync(
				launcherPath,
				`@echo off\r\njava -jar "%~dp0${tool.id}.jar" %*\r\n`,
				{ bestEffort: false },
			);
		} else {
			await writeFileAtomicAsync(
				launcherPath,
				`#!/bin/sh\nexec java -jar "$(dirname "$0")/${tool.id}.jar" "$@"\n`,
				{ bestEffort: false, mode: 0o750 },
			);
		}
		const published = await publishStaged(
			tool,
			stageDir,
			launcherName,
			`${tool.id}.jar`,
		);
		if (!published) return undefined;
		logSessionStart(`maven-install ${tool.id}: installed → ${published}`);
		debugLog(`[maven] installed ${tool.name} → ${published}`);
		return published;
	} catch (err) {
		await fs.rm(jarDownloadPath, { force: true });
		logSessionStart(
			`maven-install ${tool.id}: install failed: ${(err as Error).message}`,
		);
		return undefined;
	} finally {
		await fs.rm(jarDownloadPath, { force: true });
		await fs.rm(stageDir, { recursive: true, force: true });
	}
}

/**
 * Install a tool that ships as a distribution archive (.tgz/.zip with a lib/ of
 * JARs + bin/ launchers — e.g. SpotBugs), not a single runnable binary or fat
 * JAR. Downloads the archive, extracts it (top-level dir stripped) into
 * ~/.pi-lens/tools/<id>/, then writes a thin launcher shim into the managed bin
 * so the tool resolves like any other via findGitHubToolPath. Extraction uses
 * `tar` (present on Windows 10+ as bsdtar, which also reads .zip).
 */
/**
 * Resolve an {@link ArchiveSpec} download URL for the current platform/arch.
 * A string URL is platform-agnostic; a function resolves per platform/arch and
 * may return `undefined` (unsupported → caller degrades to "unavailable").
 * Exported for the tool-registry contract test.
 */
export function resolveArchiveUrl(
	spec: ArchiveSpec,
	platform: string = installerPlatform(),
	arch: string = process.arch,
): string | undefined {
	return typeof spec.url === "function" ? spec.url(platform, arch) : spec.url;
}

/** The tree-bundle marker path for a platform, or undefined when the spec declares none. */
function resolveTreeMarker(
	spec: ArchiveSpec,
	platform: string = installerPlatform(),
): string | undefined {
	return typeof spec.treeMarker === "function"
		? spec.treeMarker(platform)
		: spec.treeMarker;
}

/** Resolve the archive format independently from the extractor implementation. */
export function resolveArchiveKind(
	spec: ArchiveSpec,
	platform: string = installerPlatform(),
	arch: string = process.arch,
): "tgz" | "zip" {
	return typeof spec.kind === "function"
		? spec.kind(platform, arch)
		: spec.kind;
}

function reportUnpackFailure(
	toolId: string,
	format: "tgz" | "zip",
	failed: Extract<UnpackResult, { ok: false }>,
): void {
	const reason = `${failed.reason}: ${failed.detail}`;
	recordArchiveExtractionDegradation(toolId, format, reason);
	installFailureReasons.set(toolId, `archive extraction ${reason}`);
}

function recordArchiveExtractionDegradation(
	toolId: string,
	format: "tgz" | "zip",
	reason: string,
): void {
	recordDegradationOnce({
		kind: "managed-tool-install",
		subject: `${toolId}:${format}`,
		reason: `archive extraction ${reason}`,
	});
}

async function stripExtractedArchiveRoot(
	dir: string,
	components: number,
): Promise<boolean> {
	for (let i = 0; i < components; i++) {
		const entries = await fs.readdir(dir, { withFileTypes: true });
		const [entry] = entries;
		if (entries.length !== 1 || !entry?.isDirectory()) return false;
		const root = path.join(dir, entry.name);
		for (const child of await fs.readdir(root))
			await fs.rename(path.join(root, child), path.join(dir, child));
		await fs.rm(root, { recursive: true, force: true });
	}
	return true;
}

/**
 * Move a verified-good extracted tree into its final, stable location without
 * ever leaving `finalDir` empty or missing while a working copy was there
 * (#1759 review F1).
 *
 * Both renames are same-volume directory renames (TOOLS_DIR never spans a
 * filesystem boundary here), so each one individually is as close to atomic
 * as the OS gives us. The gap between them — `finalDir` briefly absent — is
 * unavoidable without OS-level directory-swap support, but it is now
 * MICROSECONDS, not "however long the network download and tar extraction
 * take", and a failure on the second rename restores the backup rather than
 * leaving `finalDir` gone.
 *
 * Worst case (#1759 review R4): the second rename AND the rollback rename it
 * triggers both fail (e.g. the volume went read-only mid-swap). `finalDir` is
 * then genuinely empty and the only surviving copy sits at `finalDir.rollback`
 * — this function still throws either way, so the caller's install/refresh
 * reports failure rather than success, and `invalidateManagedToolResolution`
 * on that failure path (#1759 review F1) is what actually recovers: it drops
 * the cached resolved path, so the next `ensureTool` probe finds nothing at
 * `finalDir`, treats the tool as absent, and reinstalls from scratch. The
 * orphaned `.rollback` directory is NOT reclaimed by that reinstall — it is
 * only cleaned up the next time `swapExtractedDir` runs a SUCCESSFUL swap for
 * this same tool (the unconditional `fs.rm(backupDir, ...)` below), so it can
 * sit on disk for a while. The degradation this records below is what makes
 * that orphan discoverable rather than a silent leak.
 */
// Exported for the rollback-path unit test (#1759 review R3) — the failure
// this guards is only reachable by making the SECOND rename throw, which a
// full `installArchiveTool` run has no test-controlled pause point to force
// without mocking `node:fs` wholesale.
export async function swapExtractedDir(
	toolId: string,
	tmpDir: string,
	finalDir: string,
): Promise<void> {
	const backupDir = `${finalDir}.rollback`;
	await fs.rm(backupDir, { recursive: true, force: true });
	let hadPrevious = false;
	try {
		await fs.rename(finalDir, backupDir);
		hadPrevious = true;
	} catch (err) {
		// none: ENOENT means there was no previous install to move aside — the
		// tree is absent, not a failure to read it; every other code rethrows.
		if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
	}
	try {
		await fs.rename(tmpDir, finalDir);
	} catch (err) {
		if (hadPrevious) {
			try {
				await fs.rename(backupDir, finalDir);
			} catch (rollbackErr) {
				// The double-failure worst case: `finalDir` is empty and the only
				// surviving copy is the orphan at `backupDir`. Record it — this is
				// the one path where a swallowed catch here would make that orphan
				// invisible, not just inconvenient.
				recordDegradationOnce({
					kind: "managed-tool-refresh",
					subject: toolId,
					reason: `swap rollback failed after a failed install: working copy orphaned at ${backupDir} (${(rollbackErr as Error).message})`,
				});
				logSessionStart(
					`archive-install ${toolId}: swap rollback failed — working copy orphaned at ${backupDir} (${(rollbackErr as Error).message})`,
				);
			}
		}
		throw err;
	}
	if (hadPrevious) {
		await fs.rm(backupDir, { recursive: true, force: true }).catch(() => {});
	}
}

/**
 * Where a launcher's runtime lives when it is not on PATH: the home env var the
 * launcher itself honours and the dir under it that holds the executable (#3400).
 * fwcd's Gradle launcher resolves `$JAVA_HOME/bin/java`, so a JAVA_HOME-only box
 * can run it and must not be refused. A new runtime (OmniSharp's dotnet) adds a
 * row here, not a branch.
 */
const ARCHIVE_RUNTIME_HOMES: Record<string, { env: string; dir: string }> = {
	java: { env: "JAVA_HOME", dir: "bin" },
};

/**
 * The runtime's home-env verdict, or `undefined` when that env var is unset or
 * empty (fall back to PATH). A NON-EMPTY home decides ALONE: fwcd's launcher
 * treats a set JAVA_HOME as authoritative and dies with "JAVA_HOME is set to an
 * invalid directory" when `$JAVA_HOME/bin/java` is not executable, whatever
 * `java` PATH would have found. So the verdict is "a non-empty regular file,
 * with an exec bit on POSIX" at that one path (#3400).
 */
function runtimeHomeVerdict(runtime: string): boolean | undefined {
	const home = ARCHIVE_RUNTIME_HOMES[runtime];
	const root = home ? process.env[home.env] : undefined;
	if (!home || !root) return undefined;
	const windows = installerPlatform() === "win32";
	const names = windows ? [`${runtime}.exe`, runtime] : [runtime];
	return names.some((name) => {
		try {
			const stat = statSync(path.join(root, home.dir, name));
			return (
				stat.isFile() && stat.size > 0 && (windows || (stat.mode & 0o111) !== 0)
			);
		} catch {
			return false;
		}
	});
}

async function installArchiveTool(
	tool: ToolDefinition,
): Promise<string | undefined> {
	const spec = tool.archive;
	if (!spec) return undefined;
	const binaryName = tool.binaryName ?? tool.id;
	const platform = installerPlatform();
	const isWindows = platform === "win32";
	const archiveKind = resolveArchiveKind(spec, platform, process.arch);

	const url = resolveArchiveUrl(spec, platform, process.arch);
	if (!url) {
		logSessionStart(
			`archive-install ${tool.id}: no archive for ${process.platform}/${process.arch} — unsupported, skipping`,
		);
		return undefined;
	}

	lastInstallResolutionId.set(tool.id, url);
	if (await rejectedStartBlocks(tool)) return undefined;

	logSessionStart(`archive-install ${tool.id}: downloading ${url}`);
	await fs.mkdir(TOOLS_DIR, { recursive: true });
	const archiveDownloadPath = path.join(
		TOOLS_DIR,
		`.${tool.id}.archive-${randomUUID()}`,
	);
	let archiveBytes = 0;
	let archiveDigest = "";
	try {
		({ bytes: archiveBytes, sha256: archiveDigest } =
			await streamDownloadInstallerFile(url, archiveDownloadPath));
	} catch (err) {
		await fs.rm(archiveDownloadPath, { force: true });
		recordDegradationOnce({
			kind: "managed-tool-download",
			subject: tool.id,
			reason: (err as Error).message,
		});
		logSessionStart(
			`archive-install ${tool.id}: download failed: ${(err as Error).message}`,
		);
		return undefined;
	}

	// #3400: an archive has no `--version`, so the pinned sha256 is the only
	// integrity evidence there is — checked BEFORE a byte reaches the extractor,
	// and failing closed on a URL with no pin. Its own ledger subject (not the
	// extraction one): `recordDegradationOnce` keys on kind+subject, so sharing
	// `${id}:${format}` would let an earlier extraction row swallow this one.
	const pinned = spec.sha256?.[url];
	const digest = archiveDigest;
	if (digest !== pinned) {
		const reason = pinned === undefined ? "sha256-unpinned" : "sha256-mismatch";
		recordDegradationOnce({
			kind: "managed-tool-install",
			subject: `${tool.id}:${archiveKind}:integrity`,
			reason: `archive integrity ${reason}`,
		});
		installFailureReasons.set(
			tool.id,
			`archive integrity ${reason} (${archiveBytes} bytes from ${url})`,
		);
		logSessionStart(
			`archive-install ${tool.id}: refused ${reason} (got ${digest}, pinned ${pinned ?? "none"}) — keeping installed version`,
		);
		await fs.rm(archiveDownloadPath, { force: true });
		return undefined;
	}

	// #1759 review F1: extraction and verification happen in a TMP dir, never
	// in `extractDir` itself. `extractDir` is the location a refresh's caller
	// (and every prior session) is currently serving from; the old code
	// `fs.rm`'d it before extraction even started, so a corrupt download or a
	// failed tar left the tool GONE rather than "kept the installed version" —
	// exactly the outcome the failure log line claimed did not happen. The
	// installed copy is now untouched until the replacement is proven good.
	const extractName = tool.id;
	const tmpExtractName = `${extractName}.refresh-tmp`;
	const archiveName = `${tool.id}.download.${archiveKind === "zip" ? "zip" : "tgz"}`;
	const extractDir = path.join(TOOLS_DIR, extractName);
	const tmpExtractDir = path.join(TOOLS_DIR, tmpExtractName);
	const tmpArchive = path.join(TOOLS_DIR, archiveName);
	try {
		await fs.mkdir(TOOLS_DIR, { recursive: true });
		await fs.rename(archiveDownloadPath, tmpArchive);

		// `--strip-components=N` drops N leading path components. Default 1 drops a
		// versioned top-level dir so a launcher path stays stable (bin/… not
		// spotbugs-X.Y.Z/bin/…). A TREE BUNDLE (stripComponents:0) has no wrapping
		// dir — stripping would flatten/merge its sibling module folders — so the
		// flag is omitted. A zip is stripped after the unpack instead.
		const stripComponents = spec.stripComponents ?? 1;
		const unpacked = await unpackArchive(
			tmpArchive,
			tmpExtractDir,
			stripComponents,
		);
		await fs.rm(tmpArchive, { force: true });
		if (!unpacked.ok) {
			reportUnpackFailure(tool.id, archiveKind, unpacked);
			logSessionStart(
				`archive-install ${tool.id}: ${archiveKind} extraction failed (${unpacked.reason}: ${unpacked.detail}) — keeping installed version`,
			);
			await fs
				.rm(tmpExtractDir, { recursive: true, force: true })
				.catch(() => {});
			return undefined;
		}
		if (
			archiveKind === "zip" &&
			!(await stripExtractedArchiveRoot(tmpExtractDir, stripComponents))
		) {
			recordArchiveExtractionDegradation(
				tool.id,
				archiveKind,
				"layout-invalid",
			);
			logSessionStart(
				`archive-install ${tool.id}: ${archiveKind} layout invalid — keeping installed version`,
			);
			await fs
				.rm(tmpExtractDir, { recursive: true, force: true })
				.catch(() => {});
			return undefined;
		}

		// Tree bundle (no launcher): the whole extracted tree IS the artifact. Verify
		// the marker exists — in the TMP dir, before it becomes the live one — the
		// consuming server launches a runtime against a bootstrap inside it (e.g.
		// PSES via pwsh).
		if (!spec.launcher) {
			const treeMarker = resolveTreeMarker(spec, platform);
			const tmpMarker = treeMarker
				? path.join(tmpExtractDir, ...treeMarker.split("/"))
				: tmpExtractDir;
			try {
				await fs.access(tmpMarker);
			} catch {
				recordArchiveExtractionDegradation(
					tool.id,
					archiveKind,
					"marker-missing",
				);
				logSessionStart(
					`archive-install ${tool.id}: ${archiveKind} marker missing after extraction — keeping installed version`,
				);
				await fs
					.rm(tmpExtractDir, { recursive: true, force: true })
					.catch(() => {});
				return undefined;
			}
			await swapExtractedDir(tool.id, tmpExtractDir, extractDir);
			logSessionStart(
				`archive-install ${tool.id}: installed tree bundle → ${extractDir} (extracted ${archiveBytes} bytes, sha256 verified ${digest})`,
			);
			debugLog(`[archive] installed ${tool.name} bundle → ${extractDir}`);
			return extractDir;
		}

		// The launcher inside the TMP extracted tree (e.g. bin/spotbugs[.bat]),
		// verified before the tree becomes the live one.
		const launcherParts = spec.launcher.split("/").map((p) => p);
		const tmpInnerLauncher = path.join(tmpExtractDir, ...launcherParts);
		const tmpResolvedInner = isWindows
			? `${tmpInnerLauncher}.bat`
			: tmpInnerLauncher;
		try {
			await fs.access(tmpResolvedInner);
		} catch {
			recordArchiveExtractionDegradation(
				tool.id,
				archiveKind,
				"launcher-missing",
			);
			logSessionStart(
				`archive-install ${tool.id}: ${archiveKind} launcher missing after extraction — keeping installed version`,
			);
			await fs
				.rm(tmpExtractDir, { recursive: true, force: true })
				.catch(() => {});
			return undefined;
		}
		if (!isWindows) await fs.chmod(tmpResolvedInner, 0o750).catch(() => {});
		// #3400: "present" is not "runnable" — an empty file, a directory, or a
		// launcher whose exec bit did not stick (a zip entry extracted without it,
		// or a chmod that silently did nothing, e.g. FAT) would otherwise be shimmed
		// and recorded as a successful install. This reads the mode bits: it cannot
		// see a noexec mount.
		const launcherStat = await fs.stat(tmpResolvedInner).catch(() => undefined);
		const launcherRunnable =
			launcherStat?.isFile() === true &&
			launcherStat.size > 0 &&
			(isWindows || (launcherStat.mode & 0o111) !== 0);
		if (!launcherRunnable) {
			recordArchiveExtractionDegradation(
				tool.id,
				archiveKind,
				"launcher-invalid",
			);
			logSessionStart(
				`archive-install ${tool.id}: ${archiveKind} launcher is empty or not executable — keeping installed version`,
			);
			await fs
				.rm(tmpExtractDir, { recursive: true, force: true })
				.catch(() => {});
			return undefined;
		}

		// #6509: run the launcher from the extracted tree before it replaces the
		// installed one. A tree-manifest launcher answers no check argument.
		if (
			tool.verification !== "tree-manifest" &&
			!(await mayPublish(
				tool,
				tmpResolvedInner,
				path.join(extractDir, path.relative(tmpExtractDir, tmpResolvedInner)),
			))
		) {
			await fs.rm(tmpExtractDir, { recursive: true, force: true });
			return undefined;
		}

		// The managed bin directory is created and checked BEFORE the swap
		// (#4789): the guard throws for a pinned home whose `bin` links out, and a
		// refusal after the swap would already have replaced the installed tree
		// while the failure log says "keeping installed version". A throw from the
		// shim write below still lands after the swap and reports the same words.
		await fs.mkdir(GITHUB_BIN_DIR, { recursive: true });
		assertManagedBinDirInsidePinnedHome(tool.id);
		await swapExtractedDir(tool.id, tmpExtractDir, extractDir);

		// The launcher path inside `extractDir` — stable across every install and
		// refresh, since `extractDir` itself never changes — computed fresh now
		// that the swap has put the verified tree there.
		const innerLauncher = path.join(extractDir, ...launcherParts);
		const resolvedInner = isWindows ? `${innerLauncher}.bat` : innerLauncher;

		// Thin shim in the managed bin so discovery (findGitHubToolPath) resolves
		// it like any other managed tool. `call`/`exec` preserves the real
		// launcher's own %~dp0/$0 so it still finds its sibling lib/.
		const launcherName = isWindows ? `${binaryName}.bat` : binaryName;
		const shimPath = path.join(GITHUB_BIN_DIR, launcherName);
		if (isWindows) {
			await writeFileAtomicAsync(
				shimPath,
				`@echo off\r\ncall "${resolvedInner}" %*\r\n`,
				{ bestEffort: false },
			);
		} else {
			await writeFileAtomicAsync(
				shimPath,
				`#!/bin/sh\nexec "${resolvedInner}" "$@"\n`,
				{ bestEffort: false, mode: 0o750 },
			);
		}
		logSessionStart(
			`archive-install ${tool.id}: installed → ${shimPath} (extracted ${archiveBytes} bytes, sha256 verified ${digest})`,
		);
		debugLog(`[archive] installed ${tool.name} → ${shimPath}`);
		return shimPath;
	} catch (err) {
		await fs.rm(archiveDownloadPath, { force: true }).catch(() => {});
		await fs.rm(tmpArchive, { force: true }).catch(() => {});
		await fs
			.rm(tmpExtractDir, { recursive: true, force: true })
			.catch(() => {});
		logSessionStart(
			`archive-install ${tool.id}: install failed: ${(err as Error).message} — keeping installed version`,
		);
		return undefined;
	}
}

/**
 * Record a genuine pip package-manager install exception against `toolId` and
 * log it — the one place `installPipTool`'s
 * catch blocks funnel through (#2661 review F3/Sonar: the three catches were
 * byte-identical but for the strategy label, a duplication SonarCloud's new-
 * code gate correctly flagged). The real error (registry E404, EBADENGINE, a
 * network failure, "no version satisfies…") lands in `installFailureReasons`
 * so a caller that distinguishes a genuine installer defect from a policy
 * decline (the tool-smoke lane, #2638) sees the actual message, never the
 * generic fallback `finishInstallAttempt` uses when nothing set it.
 */
function recordPackageManagerInstallException(
	toolId: string,
	strategyLabel: string,
	packageName: string,
	err: unknown,
	recordManagedToolInstall = true,
): undefined {
	const message = boundInstallError((err as Error).message);
	if (recordManagedToolInstall && !(err instanceof InstallLockLostError))
		recordDegradationOnce({
			kind: "managed-tool-install",
			subject: toolId,
			reason: message,
		});
	logSessionStart(
		`auto-install ${strategyLabel} ${packageName}: exception: ${message}`,
	);
	installFailureReasons.set(toolId, message);
	return undefined;
}

const INSTALL_ERROR_LINE_LIMIT = 5000;
const INSTALL_CANDIDATE_ERROR_LIMIT = 200;
const PEP668_LOG_ERROR_LIMIT = 1000;

function boundInstallError(
	value: string,
	limit = INSTALL_ERROR_LINE_LIMIT,
): string {
	const line = value.replace(/[\r\n]+/g, " ").trim();
	return line.length > limit ? `${line.slice(0, limit - 3)}...` : line;
}

/**
 * #3515: thrown when a re-check right before a second critical write finds
 * the install lock's generation no longer owned — a competing installer
 * judged this hold stale (the heartbeat missed enough ticks, or the process
 * was suspended) and took over. Caught by `installNpmTool`'s own outer catch
 * like any other install failure; never continues to spawn a second npm
 * process that would race the new holder's writes into `TOOLS_DIR`.
 */
class InstallLockLostError extends Error {}

async function installNpmTool(
	toolId: string,
	packageName: string,
	binaryName: string,
	verificationArgs: string[] = ["--version"],
	verificationTimeoutMs = 10_000,
	/** See {@link packageEntryVerification} — spawn-free verification (#2722). */
	packageEntryOf?: string,
	/** See {@link installTool}'s `ownsLock` parameter. */
	ownsLock?: () => boolean,
): Promise<string | undefined> {
	const assertOwnsLock = (context: string): void => {
		if (ownsLock && !ownsLock()) {
			recordDegradationOnce({
				kind: "install-lock-lost-mid-install",
				subject: toolId,
				reason: `install lock generation lost before ${context}; aborting rather than risk a second writer in TOOLS_DIR`,
			});
			throw new InstallLockLostError(
				`install lock lost before ${context} for ${packageName} (#3515)`,
			);
		}
	};
	try {
		// Ensure tools directory exists
		await fs.mkdir(TOOLS_DIR, { recursive: true });

		// Create a minimal package.json if it doesn't exist
		const packageJsonPath = path.join(TOOLS_DIR, "package.json");
		try {
			await fs.access(packageJsonPath);
		} catch {
			await writeFileAtomicAsync(
				packageJsonPath,
				JSON.stringify({ name: "pi-lens-tools", version: "1.0.0" }, null, 2),
				{ bestEffort: false },
			);
		}

		// Resolve the package manager for the tools dir and build install args.
		const isWindows = installerPlatform() === "win32";
		const pm = await resolveNodePackageManager(TOOLS_DIR);
		const testNpmScript = testNpmScriptOverride();
		const pmCommand = testNpmScript ? process.execPath : pmBinary(pm);
		// Use --ignore-scripts unless the package explicitly needs postinstall
		// (e.g. biome downloads a platform-specific native binary via postinstall).
		const needsScripts = NEEDS_POSTINSTALL.has(packageName);
		const baseInstallArgs = installArgs(pm, packageName, {
			ignoreScripts: !needsScripts,
		});

		// #4907: capped at the timer ceiling (a longer delay is armed as 1 ms).
		const INSTALL_TIMEOUT_MS = installTimeoutMs();
		const runInstallAttempt = async (
			args: string[],
		): Promise<{ ok: boolean; stderr: string }> => {
			const result = await safeSpawnAsync(pmCommand, args, {
				cwd: TOOLS_DIR,
				timeout: INSTALL_TIMEOUT_MS,
				ignoreAmbientSignal: true,
				lifetimeCoupled: true,
			});
			return {
				ok: result.status === 0,
				stderr: result.error?.message ?? result.stderr,
			};
		};

		assertOwnsLock(`spawning ${pmCommand} install`);
		let outcome = await runInstallAttempt([
			...(testNpmScript ? [testNpmScript] : []),
			...baseInstallArgs,
		]);

		// --legacy-peer-deps is npm-only; retry just npm's ERESOLVE failures.
		const erResolve =
			outcome.ok === false &&
			/npm\s+error\s+ERESOLVE|\bERESOLVE\b|could not resolve/i.test(
				outcome.stderr,
			);

		if (pm === "npm" && erResolve) {
			// #3515: the first attempt alone can run up to INSTALL_TIMEOUT_MS
			// (120s default); a second attempt on top of it is exactly the hold
			// the fixed 180s lease used to be too short for. The heartbeat above
			// is what keeps the lock's generation from going stale for real, but
			// this re-check is what stops a WRITE if it ever did anyway.
			assertOwnsLock(`retrying ${pmCommand} install with --legacy-peer-deps`);
			const retryArgs = installArgs(pm, packageName, {
				ignoreScripts: !needsScripts,
				legacyPeerDeps: true,
			});
			logSessionStart(
				`auto-install npm ${packageName}: retry with --legacy-peer-deps after ERESOLVE`,
			);
			outcome = await runInstallAttempt([
				...(testNpmScript ? [testNpmScript] : []),
				...retryArgs,
			]);
		}

		if (!outcome.ok) {
			throw new Error(`Failed to install ${packageName}: ${outcome.stderr}`);
		}

		// npm creates a command shim on Windows; retain that actual executable path
		// rather than probing/storing the extensionless POSIX sibling.
		const binBase = path.join(TOOLS_DIR, "node_modules", ".bin", binaryName);
		const binPath =
			installerPlatform() === "win32" ? `${binBase}.cmd` : binBase;

		// Make executable on Unix
		if (installerPlatform() !== "win32") {
			try {
				await fs.chmod(binPath, 0o750);
			} catch {
				/* ignore */
			}
		}

		// Brief delay — lets npm postinstall scripts finish writing bin wrappers
		// before we stat/exec them (eliminates a race on slow Windows I/O).
		await new Promise((r) => setTimeout(r, 500));

		// Verify the binary actually works, retrying with backoff to handle
		// postinstall scripts that complete asynchronously after npm exits 0.
		debugLog(`Verifying ${binaryName}...`);
		let isValid = false;
		let lastAttemptTransient = false;
		let lastAttemptInconclusive = false;
		for (let attempt = 1; attempt <= 3; attempt++) {
			lastAttemptTransient = false;
			lastAttemptInconclusive = false;
			isValid = await verifyToolBinary(
				binPath,
				undefined,
				() => {
					lastAttemptTransient = true;
				},
				verificationTimeoutMs,
				verificationArgs,
				packageEntryOf,
				() => {
					lastAttemptInconclusive = true;
				},
			);
			if (isValid) break;
			if (attempt < 3) {
				logSessionStart(
					`auto-install verify ${binaryName}: attempt ${attempt} failed, retrying in ${attempt}s`,
				);
				await new Promise((r) => setTimeout(r, 1000 * attempt));
			}
		}
		if (!isValid && lastAttemptInconclusive) {
			// #2722: the probe ran to completion but could not decide — the #208
			// transport-required matcher was armed, never matched, and the kept
			// output is a truncated prefix, so the marker may sit past it (the
			// class intelephense fell into: ~4 MB of bundle ahead of the marker,
			// unreachable through any pipe). Same rule as the transient branch
			// below (#2015): a non-verdict must not delete a freshly installed
			// package. Deliberately NOT folded into `lastAttemptTransient` —
			// re-probing reproduces this exactly, so it is durable, and a
			// transient verdict would keep re-arming the reinstall path
			// (catalog shape 13).
			// R2-F2: a non-verdict is a reason to keep ONLY while the tree on disk
			// still looks like a complete install. With intelephense verified
			// spawn-free, no registry entry reaches this branch healthy (measured:
			// no other npm-strategy LSP server emits more than 1,527 bytes), so
			// its live population is BROKEN servers that spew past the retained
			// window and die — and for those the delete was the only repair that
			// existed. Measured on npm 9.2.0 against a real managed prefix: a
			// package file corrupted IN PLACE is not repaired by re-installing
			// (`up to date`, the zeroed file stays zeroed), while a package
			// directory, a `.bin` shim or a nested dependency that is GONE is
			// reinstalled. So the same on-disk evidence `verification:
			// "package-entry"` uses decides keep-vs-delete here — strictly as a
			// gate, never as a verdict: the install is still recorded as failed,
			// so the tool still reads `✗` and nothing is re-hidden.
			if (await verifyNpmPackageEntry(binPath, packageName)) {
				logSessionStart(
					`auto-install ${packageName}: verification inconclusive (output truncated before the transport-required marker) but the installed tree is intact; keeping installation for re-probe`,
				);
				return undefined;
			}
			logSessionStart(
				`auto-install ${packageName}: verification inconclusive AND the installed tree is incomplete; cleaning up so the next install can repair it`,
			);
		}
		if (!isValid && lastAttemptTransient) {
			// #2015: a killed/spawn-failed prober is NOT a verdict about the
			// binary (#1569 semantics). Cold-start verifies on fresh installs
			// legitimately exceed the budget on Windows (Defender/OneDrive
			// first-touch scanning of new node_modules). Deleting a possibly-
			// healthy install here is what turned one slow verify into the
			// reinstall loop - keep the installation; the next ensureTool
			// re-probes the existing binary via discovery instead of
			// reinstalling from scratch.
			logSessionStart(
				`auto-install ${packageName}: verification inconclusive (transient); keeping installation for re-probe`,
			);
			return undefined;
		}
		if (!isValid) {
			logSessionStart(
				`auto-install ${packageName}: installed but verification failed, cleaning up`,
			);
			// Clean up the broken installation
			try {
				const packagePath = path.join(TOOLS_DIR, "node_modules", packageName);
				await fs.rm(packagePath, { recursive: true, force: true });
				await fs.rm(binBase, { force: true });
				if (isWindows) {
					await fs.rm(`${binBase}.cmd`, { force: true });
					await fs.rm(`${binBase}.ps1`, { force: true });
				}
			} catch {
				/* ignore cleanup errors */
			}
			return undefined;
		}

		return binPath;
	} catch (err) {
		return recordPackageManagerInstallException(
			toolId,
			"npm",
			packageName,
			err,
			// Pass lock loss through the shared helper so its dedicated exclusion
			// remains the single guard against a duplicate managed-install row.
			err instanceof InstallLockLostError,
		);
	}
}
/**
 * The pip command ladder `installPipTool` tries, per platform, in priority
 * order — exported so a caller that needs to know "is ANY pip toolchain
 * reachable on this runner" (without running an install) probes the SAME
 * candidates rather than a second, narrower guess (#2661 review F4/S5: the
 * tool-smoke lane's own presence check tried bare `pip` only and missed a
 * `pip3`-only or python-module-only runner).
 */
export function pipCommandCandidates(): string[] {
	return process.platform === "win32"
		? ["pip", "py", "python"]
		: ["pip3", "pip", "python3", "python"];
}

/** Resolve the script directory used by a Python installation on each OS. */
export function pipScriptsDir(
	base: string,
	platform: NodeJS.Platform = installerPlatform(),
): string {
	return path.join(base, platform === "win32" ? "Scripts" : "bin");
}

const pipPep668LoggedRefusals = createGenerationMap("installer-pep668-log");

/**
 * The constraints environment for `toolId` — `PIP_CONSTRAINT` **and**
 * `UV_CONSTRAINT`, both naming the same written file — or `{}` when its registry
 * entry declares no `pipConstraints` (#3311).
 *
 * Each resolver's own mechanism, not a pi-lens one, and BOTH are needed because
 * `installPipTool`'s first rung is pipx, which chooses its own resolver:
 * - `PIP_CONSTRAINT` is pip's environment form of `-c/--constraint`, and covers
 *   pipx's pip backend, the pi-lens venv rung, `pip --user` and the
 *   private-prefix rung.
 * - `UV_CONSTRAINT` is uv's ("Equivalent to the `--constraints` command-line
 *   argument", uv 0.12.10 `crates/uv-static/src/env_vars.rs`, added in uv
 *   0.1.36) and covers pipx's uv backend — which pipx 1.17.6 makes the DEFAULT
 *   "when uv is available … else 'pip'" (`pipx install --help`). That backend
 *   ignores `PIP_CONSTRAINT` entirely, and its `--pip-args` translation covers
 *   an allowlist (`--index-url`, `--extra-index-url`, `--find-links`,
 *   `--trusted-host`, `--no-binary`, `--only-binary`, `--pre`, `--upgrade`,
 *   `--no-cache-dir`) that does not include constraints — so neither the pip env
 *   var nor a pip argv flag can reach it. Measured on pipx 1.17.6 + uv 0.12.10;
 *   the transcripts are in the PR body (#3396 round 2).
 *
 * Both variables carry a WHITESPACE-SEPARATED LIST of files, so a path with a
 * space in it is not a path to either resolver: uv fails the install outright
 * (`error: File not found: …/space`, measured). The file therefore goes to the
 * first whitespace-free directory, and without one the install proceeds
 * unconstrained rather than broken — which the ladder's PATH verification then
 * judges on its merits.
 *
 * The file is (re)written from the registry on every install, so a constraint
 * that is edited or removed in the registry cannot be served from a stale file.
 * A write failure is recorded and the install proceeds unconstrained — the same
 * resolution as before this field existed.
 */
async function pipConstraintEnvFor(toolId: string): Promise<NodeJS.ProcessEnv> {
	const constraints = TOOLS.find((t) => t.id === toolId)?.pipConstraints;
	if (!constraints || constraints.length === 0) return {};
	const directories = [
		path.join(getGlobalPiLensDir(), "pip-constraints"),
		path.join(os.tmpdir(), "pi-lens-pip-constraints"),
	];
	const directory = directories.find((candidate) => !/\s/.test(candidate));
	if (!directory) {
		recordDegradationOnce({
			kind: "pip-constraint-path-unusable",
			subject: toolId,
			reason: `no whitespace-free directory for the constraints file (tried ${directories.join(", ")}); installing unconstrained`,
		});
		return {};
	}
	const file = path.join(directory, `${toolId}.txt`);
	try {
		await fs.mkdir(path.dirname(file), { recursive: true });
		// The shared atomic seam (#1609), not a raw write: a second pi-lens process
		// may be reading this file as pip's `PIP_CONSTRAINT` while this one
		// rewrites it, and a torn read would silently under-constrain the install.
		await writeFileAtomicAsync(file, `${constraints.join("\n")}\n`, {
			bestEffort: false,
		});
	} catch (err) {
		recordDegradationOnce({
			kind: "pip-constraint-file-unwritable",
			subject: toolId,
			reason: `${file}: ${err instanceof Error ? err.message : String(err)}`,
		});
		return {};
	}
	logSessionStart(
		`auto-install pip ${toolId}: constraining resolution with ${constraints.join(", ")} (${file})`,
	);
	return { PIP_CONSTRAINT: file, UV_CONSTRAINT: file };
}

/**
 * Install a pip package tool
 */
async function installPipTool(
	toolId: string,
	packageName: string,
	binaryName: string,
	/**
	 * Add `-U`, turning the install into an upgrade. Without it `pip install`
	 * treats an already-present package as satisfied and leaves the day-one
	 * version in place forever — the freeze #1747 is about. The flag is the ONLY
	 * difference between install and refresh within each selected environment.
	 */
	options: { upgrade?: boolean } = {},
): Promise<string | undefined> {
	try {
		const isWindows = installerPlatform() === "win32";
		const verb = options.upgrade ? ["install", "-U"] : ["install"];
		// Read from the registry entry rather than added to this function's
		// signature: every pip rung below, and pipx's OWN internal pip, is bounded
		// by one env var, so there is nothing per-call to thread through.
		const pipConstraintEnv = await pipConstraintEnvFor(toolId);
		// Built from `pipCommandCandidates()` — the single source of truth this
		// module and any other caller (the tool-smoke lane's toolchain-presence
		// probe, #2661 review) share, rather than a second, independently
		// maintained ladder that can drift.
		const pipCandidates = pipCommandCandidates().map((command) => ({
			command,
			args:
				command === "pip" || command === "pip3"
					? [...verb, packageName]
					: ["-m", "pip", ...verb, packageName],
		}));

		const pep668 = /externally-managed-environment/i;
		const refuse = (strategy: string, reason: string): void => {
			if (!pep668.test(reason)) return;
			const subject = `${toolId}:${strategy}`;
			recordDegradationOnce({
				kind: "pip-pep668-strategy-refused",
				subject,
				reason,
			});
			const logKey = `${getDegradationLedgerGeneration()}:${subject}`;
			if (pipPep668LoggedRefusals.current(logKey) === 0) {
				pipPep668LoggedRefusals.bump(logKey);
				logSessionStart(
					`auto-install pip ${packageName}: ${strategy} refused by PEP 668 (${boundInstallError(reason, PEP668_LOG_ERROR_LIMIT)})`,
				);
			}
		};
		const succeeded = (strategy: string, binaryPath: string): string => {
			recordDegradationOnce({
				kind: "pip-install-strategy-succeeded",
				subject: `${toolId}:${strategy}`,
				reason: binaryPath,
			});
			return binaryPath;
		};
		const run = (command: string, args: string[], env?: NodeJS.ProcessEnv) => {
			// `pipConstraintEnv` is empty unless the entry declares
			// `pipConstraints`, and it is applied HERE — the single spawn seam every
			// rung of the ladder (pipx, venv, --user, private-prefix) goes through —
			// so no rung can be reached with the constraint missing. pipx forwards
			// it: its `run_subprocess` starts from `dict(os.environ)` and blocklists
			// only PYTHONPATH/__PYVENV_LAUNCHER__ (pipx 1.16.7 src/pipx/util.py
			// `_fix_subprocess_env`), so PIP_CONSTRAINT reaches the pip it drives.
			const spawnEnv =
				Object.keys(pipConstraintEnv).length > 0
					? { ...(env ?? process.env), ...pipConstraintEnv }
					: env;
			return safeSpawnAsync(command, args, {
				timeout: 120_000,
				ignoreAmbientSignal: true,
				lifetimeCoupled: true,
				cwd: resolveToolCwd("runner", toolId, getGlobalPiLensDir(), {
					cwd: getGlobalPiLensDir(),
					suppressTelemetry: true,
				}).cwd,
				...(spawnEnv ? { env: spawnEnv } : {}),
			});
		};
		const pythonReleaseFor = async (
			command: string,
		): Promise<string | undefined> => {
			const interpreter =
				command === "pip3" ? "python3" : command === "pip" ? "python" : command;
			const pipProbe = await run(command, ["--version"]);
			const pipRelease = `${pipProbe.stdout}\n${pipProbe.stderr}`.match(
				/(?:python|Python)\s+([0-9]+(?:\.[0-9]+){1,2})/,
			)?.[1];
			if (pipRelease) return pipRelease;
			if (interpreter === command) return undefined;
			const interpreterProbe = await run(interpreter, ["--version"]);
			return `${interpreterProbe.stdout}\n${interpreterProbe.stderr}`.match(
				/^Python\s+([0-9]+(?:\.[0-9]+){1,2})/m,
			)?.[1];
		};
		const candidateFailure = async (
			command: string,
			args: string[],
			failureText: string,
		): Promise<string> => {
			const pythonRelease = await pythonReleaseFor(command);
			const error = failureText;
			const requiresPython = error.match(
				/ERROR:\s+Ignored[^\r\n]*Requires-Python[^\r\n]*/i,
			)?.[0];
			const tail = requiresPython
				? error.replace(requiresPython, "").trim()
				: error;
			const evidence: string[] = [];
			if (pythonRelease) evidence.push(`Python ${pythonRelease}`);
			if (requiresPython)
				evidence.push(
					boundInstallError(requiresPython, INSTALL_CANDIDATE_ERROR_LIMIT),
				);
			evidence.push(boundInstallError(tail, INSTALL_CANDIDATE_ERROR_LIMIT));
			return `${command} ${args.join(" ")}: ${evidence.join(" | ")}`;
		};
		const addBinToPath = async (
			binDir: string,
		): Promise<string | undefined> => {
			try {
				await fs.access(binDir);
			} catch {
				return undefined;
			}
			const currentPath = process.env.PATH || process.env.Path || "";
			const separator = isWindows ? ";" : path.delimiter;
			if (
				!currentPath
					.toLowerCase()
					.split(separator)
					.includes(binDir.toLowerCase())
			) {
				const updatedPath = `${binDir}${separator}${currentPath}`;
				process.env.PATH = updatedPath;
				if (isWindows) process.env.Path = updatedPath;
			}
			const names = isWindows
				? [`${binaryName}.exe`, `${binaryName}.cmd`, binaryName]
				: [binaryName];
			for (const name of names) {
				const candidate = path.join(binDir, name);
				try {
					await fs.access(candidate);
					return candidate;
				} catch {
					// continue
				}
			}
			return undefined;
		};

		if (await isCommandAvailable("pipx")) {
			// `--force` on the install verb (#3312): this function runs ONLY when the
			// tool was not resolvable, yet plain `pipx install <pkg>` over an
			// existing venv exits 0 while printing "not modifying existing
			// installation. Pass '--force' …" — so an install that changes nothing
			// reports success and hands back the same unusable launcher. That is the
			// #2638/#2661 shape (an install that installs nothing reporting like a
			// real one) and it also swallows a changed package spec, e.g. a venv
			// created before `cmakelang` grew its `[yaml]` extra above.
			const result = await run(
				"pipx",
				options.upgrade
					? ["upgrade", packageName]
					: ["install", "--force", packageName],
			);
			const error = (result.error?.message ?? result.stderr).trim();
			if (result.status === 0) {
				const location = await run("pipx", [
					"environment",
					"--value",
					"PIPX_BIN_DIR",
				]);
				const binDir =
					location.status === 0 && location.stdout.trim()
						? location.stdout.trim()
						: path.join(os.homedir(), ".local", "bin");
				const binaryPath = await addBinToPath(binDir);
				if (binaryPath) return succeeded("pipx", binaryPath);
				throw new Error(
					`pipx installed ${packageName} but ${binaryName} is not resolvable`,
				);
			}
			refuse("pipx", error);
		}

		const pythonCandidates = pipCandidates.filter(
			({ command }) =>
				command === "python3" || command === "python" || command === "py",
		);
		const pythonAvailability = await Promise.all(
			pythonCandidates.map(({ command }) => isCommandAvailable(command)),
		);
		const availablePythonCandidates = pythonCandidates.filter(
			(_, index) => pythonAvailability[index],
		);
		const venvRoot = pipToolEnvDir(toolId);
		// The venv rung's own failures, bounded (#5827): on a host whose
		// python3 has no ensurepip (Debian/Ubuntu without python3-venv) the rung
		// used to skip a pip-less venv silently and the aggregate failure
		// carried only raw "No module named pip" text from the user rung. The
		// ladder's throws lead with these so the reason is actionable.
		// Broken reasons lead: they carry the python3-venv hint, which the
		// 200-char /lens-tools cut must not reach past.
		const brokenVenvErrors: string[] = [];
		const incompleteVenvErrors: string[] = [];
		const venvErrors = (): string[] => [
			...brokenVenvErrors,
			...incompleteVenvErrors,
		];
		// The process ran to a clean non-zero exit. A timeout, spawn error or
		// signal sets `failure` and leaves no exit status: not a verdict.
		const ranAndFailed = (r: {
			status: number | null;
			failure?: string;
		}): boolean => r.failure === undefined && r.status !== 0;
		// `broken`: the interpreter or the pip script answered and there is no
		// pip (a clean non-zero exit, or no pip script at all): the venv is
		// removed and the reason leads with the python3-venv hint, ahead of the
		// 200-char bound. `incomplete`: the check never answered (timeout,
		// spawn error, signal): no evidence about ensurepip, so the venv stays
		// and no hint is given.
		const venvUnavailable = async (
			verdict: "broken" | "incomplete",
			description: string,
			detail: string,
		): Promise<void> => {
			// No path in the reason: the venv root is the documented
			// `<PI_LENS_HOME>/pip-envs/<toolId>`, and the ledger truncates reasons at
			// 200 chars — a path would push the candidate errors out of the
			// managed-tool-install row.
			const text = `${description}${detail ? ` (${detail})` : ""}`;
			const reason = boundInstallError(
				verdict === "broken"
					? `pip venv unusable - install python3-venv: ${text}`
					: `pip venv check did not complete, venv kept: ${text}`,
				INSTALL_CANDIDATE_ERROR_LIMIT,
			);
			const reasons =
				verdict === "broken" ? brokenVenvErrors : incompleteVenvErrors;
			if (!reasons.includes(reason)) reasons.push(reason);
			// Once per (tool, verdict) per session: an incomplete check must not
			// hide the broken one that follows it. The log line follows the first
			// recording only.
			if (
				recordDegradationOnce({
					kind: "pip-venv-unusable",
					subject: `${toolId}:venv:${verdict}`,
					reason,
				})
			) {
				logSessionStart(`auto-install pip ${packageName}: ${reason}`);
			}
			if (verdict === "incomplete") return;
			// A venv the interpreter cannot give pip is what the next run finds
			// and reuses; drop it so the next attempt starts from scratch.
			try {
				await fs.rm(venvRoot, { recursive: true, force: true });
			} catch {
				// best-effort: the unusable-venv record above already stands
			}
		};
		for (const candidate of availablePythonCandidates) {
			const venvBin = pipScriptsDir(venvRoot, installerPlatform());
			let venvPip = path.join(venvBin, isWindows ? "pip.exe" : "pip");
			try {
				await fs.access(venvPip);
			} catch {
				const created = await run(candidate.command, ["-m", "venv", venvRoot]);
				const error = (created.error?.message ?? created.stderr).trim();
				if (created.status !== 0) {
					refuse("venv", error || "python venv module unavailable");
					await venvUnavailable(
						ranAndFailed(created) ? "broken" : "incomplete",
						`${candidate.command} -m venv failed`,
						error || "python venv module unavailable",
					);
					continue;
				}
			}
			try {
				await fs.access(venvPip);
			} catch {
				venvPip = path.join(venvBin, isWindows ? "pip.cmd" : "pip3");
				try {
					await fs.access(venvPip);
				} catch {
					// #5827: the reported host — `python -m venv` exits 0 but the
					// venv holds no pip. Name it and drop the venv rather than
					// skipping silently.
					await venvUnavailable("broken", "the venv has no pip", "");
					continue;
				}
			}
			// A pip script that cannot run is a venv without pip too: verify the
			// binary before handing it the install (#5827).
			const pipProbe = await run(venvPip, ["--version"]);
			const pipProbeError = (pipProbe.error?.message ?? pipProbe.stderr).trim();
			if (pipProbe.status !== 0) {
				await venvUnavailable(
					ranAndFailed(pipProbe) ? "broken" : "incomplete",
					"the venv's pip does not run",
					pipProbeError,
				);
				continue;
			}
			const result = await run(venvPip, [...verb, packageName]);
			const error = (result.error?.message ?? result.stderr).trim();
			if (result.status === 0) {
				const binaryPath = await addBinToPath(venvBin);
				if (binaryPath) return succeeded("venv", binaryPath);
				throw new Error(
					`venv installed ${packageName} but ${binaryName} is not resolvable`,
				);
			}
			refuse("venv", error);
		}

		const candidateErrors: string[] = [];
		let userRefused = false;
		for (const candidate of pipCandidates) {
			const args =
				candidate.command === "pip" || candidate.command === "pip3"
					? [...verb, "--user", packageName]
					: ["-m", "pip", ...verb, "--user", packageName];
			const result = await run(candidate.command, args);
			const error = (result.error?.message ?? result.stderr).trim();
			if (result.status === 0) {
				const base = await probeUserBase(candidate.command);
				const binaryPath = base
					? await addBinToPath(pipScriptsDir(base, installerPlatform()))
					: undefined;
				// Keep the historical normal-user result even when the interpreter's
				// user-base probe is unavailable. The next availability probe owns
				// resolution through PATH and its user-base candidates.
				return succeeded("user", binaryPath ?? packageName);
			}
			candidateErrors.push(
				await candidateFailure(candidate.command, args, error),
			);
			if (pep668.test(error)) {
				userRefused = true;
				refuse("user", error);
			}
		}
		if (!userRefused)
			throw new Error(
				`pip install failed: ${
					[...venvErrors(), ...candidateErrors].join(" | ") || "unknown error"
				}`,
			);

		const privateBase = path.join(getGlobalPiLensDir(), "pip-user");
		const privateEnv = { ...process.env, PYTHONUSERBASE: privateBase };
		for (const candidate of pipCandidates) {
			const args =
				candidate.command === "pip" || candidate.command === "pip3"
					? [...verb, "--user", "--break-system-packages", packageName]
					: [
							"-m",
							"pip",
							...verb,
							"--user",
							"--break-system-packages",
							packageName,
						];
			const result = await run(candidate.command, args, privateEnv);
			const error = (result.error?.message ?? result.stderr).trim();
			if (result.status !== 0) {
				candidateErrors.push(
					await candidateFailure(candidate.command, args, error),
				);
				continue;
			}
			const binaryPath = await addBinToPath(
				pipScriptsDir(privateBase, installerPlatform()),
			);
			if (binaryPath) return succeeded("private-prefix", binaryPath);
			throw new Error(
				`private-prefix pip installed ${packageName} but ${binaryName} is not resolvable`,
			);
		}

		throw new Error(
			`pip install failed: ${
				[...venvErrors(), ...candidateErrors].join(" | ") || "unknown error"
			}`,
		);
	} catch (err) {
		return recordPackageManagerInstallException(
			toolId,
			"pip",
			packageName,
			err,
		);
	}
}

async function installGemTool(
	toolId: string,
	packageName: string,
): Promise<string | undefined> {
	try {
		const gemResult = await safeSpawnAsync(
			"gem",
			["install", packageName, "--no-document"],
			{
				timeout: 120_000,
				ignoreAmbientSignal: true,
				lifetimeCoupled: true,
			},
		);
		const outcome = {
			ok: gemResult.status === 0,
			error: (gemResult.error?.message ?? gemResult.stderr).trim(),
		};

		if (!outcome.ok) {
			throw new Error(
				`Failed to install ${packageName} via gem: ${outcome.error}`,
			);
		}

		return packageName;
	} catch (err) {
		return recordPackageManagerInstallException(
			toolId,
			"gem",
			packageName,
			err,
			err instanceof InstallLockLostError,
		);
	}
}

/**
 * Stamp the refresh state at INSTALL time (#1747).
 *
 * An install has just done, by definition, the freshest possible resolution.
 * Recording it here means the periodic refresh starts its cadence from the
 * install rather than treating a day-old tool as never checked — and it is what
 * spares the archive/maven entries a redundant re-download the first time their
 * coordinate comparison runs with no recorded pin.
 *
 * npm is skipped: its install case already calls `stampManagedToolInstalled`
 * directly (#1746 review F4), which reads the installed version off disk. That
 * call happens synchronously before this funnel runs, so stamping npm again
 * here — with no version, since `lastInstallResolutionId` is never set for
 * npm — would overwrite the version-bearing stamp with a version-less one.
 *
 * Lazily imported so `installer/index.ts` keeps no static dependency on the
 * refresh module (which imports this one). Best-effort: a stamp that cannot be
 * written only costs one extra re-resolution later, so it never fails an
 * install.
 */
async function stampInstallResolution(toolId: string): Promise<void> {
	const tool = TOOLS.find((t) => t.id === toolId);
	if (tool?.installStrategy === "npm") return;
	try {
		const resolutionId = lastInstallResolutionId.get(toolId);
		const refresh = await import("./managed-tool-refresh.js");
		await refresh.stampManagedToolInstall(toolId, resolutionId);
	} catch {
		// best-effort
	}
}

async function finishInstallAttempt(
	toolId: string,
	ok: boolean,
	startedAt: number,
): Promise<boolean> {
	logSessionStart(
		`auto-install ${toolId}: ${ok ? "success" : "failed"} (${Date.now() - startedAt}ms)`,
	);
	if (ok) await stampInstallResolution(toolId);
	// Every install strategy funnels its outcome through here, so this one write
	// records attempt-ness for all of them (#1500).
	noteInstallAttempt(
		toolId,
		ok ? "succeeded" : "failed",
		ok ? undefined : (installFailureReasons.get(toolId) ?? "install failed"),
	);
	if (ok) {
		// A prior availability probe may have cached ENOENT for this exact child
		// PATH. Make a successful mutation visible immediately rather than waiting
		// for the bounded negative-cache TTL or the next session reset (#1199).
		resetSafeSpawnWindowsCommandCache();
		// #1276: the madge managed-path memo is keyed only by projectRoot, but
		// reads PATH/discovery/install state that a completed install can just
		// have changed — drop it here too, right alongside the safe-spawn reset.
		// AWAITED (not fire-and-forget): a caller that starts the next madge
		// resolution the instant `installTool`/`ensureTool` resolves must observe
		// the reset memo, not a stale pre-install one, and a rejected dynamic
		// import must not become a silent unhandled rejection. Dynamic import
		// avoids a static dependency-checker.js <-> installer/index.js cycle
		// (dependency-checker.js already imports this module dynamically for the
		// same reason).
		try {
			const { resetMadgeManagedPathMemo } =
				await import("../dependency-checker.js");
			resetMadgeManagedPathMemo();
		} catch (err) {
			logSessionStart(
				`auto-install ${toolId}: madge memo reset failed: ${(err as Error).message}`,
			);
		}
	}
	return ok;
}

/**
 * pip and gem install in place, so there is nothing to stage: check the
 * launcher the install can name. A name PATH cannot find, or a probe with no
 * verdict, proves nothing and stays a success; the next lookup verifies it.
 */
async function installedLauncherStarts(
	tool: ToolDefinition,
	installed: string,
): Promise<boolean> {
	const launcher = isFullyQualified(installed)
		? installed
		: findCommandOnPath(
				tool.binaryName ?? tool.id,
				installerPlatform() === "win32",
			);
	if (!launcher || (await startVerdict(tool, launcher)) !== "broken")
		return true;
	recordStartFailure(tool, `installed, but ${launcher} does not start`);
	return false;
}

/**
 * Install a tool by ID
 */
export async function installTool(
	toolId: string,
	/**
	 * #3515: whether the caller's install-lock hold is still the live top
	 * generation, threaded down to the npm strategy so it can abort its
	 * ERESOLVE retry rather than risk a second write past a lost lock.
	 * Undefined for a caller with no lock context (there is none today).
	 */
	ownsLock?: () => boolean,
): Promise<boolean> {
	if (isToolInstallDisabled()) {
		installFailureReasons.set(
			toolId,
			"installation disabled by PI_LENS_DISABLE_TOOL_INSTALL=1",
		);
		noteInstallAttempt(
			toolId,
			"declined",
			"installation disabled by PI_LENS_DISABLE_TOOL_INSTALL=1",
		);
		logSessionStart(
			`auto-install ${toolId}: refused — PI_LENS_DISABLE_TOOL_INSTALL=1`,
		);
		return false;
	}
	const tool = TOOLS.find((t) => t.id === toolId);
	if (!tool) {
		noteInstallAttempt(toolId, "declined", "unknown tool id");
		logSessionStart(`auto-install ${toolId}: unknown tool id`);
		return false;
	}

	const startedAt = Date.now();
	logSessionStart(
		`auto-install ${tool.id}: start strategy=${tool.installStrategy} package=${tool.packageName ?? "n/a"}`,
	);

	// #3400: a tool that needs a runtime (java) is `unavailable` without it,
	// decided before any request. A set home env var (JAVA_HOME) decides alone;
	// otherwise a PATH walk.
	const runtime = tool.archive?.runtime ?? tool.github?.runtime;
	const missing = runtime ? await missingRuntime(tool, runtime) : undefined;
	if (missing !== undefined) {
		noteInstallAttempt(tool.id, "unavailable", missing);
		logSessionStart(`auto-install ${tool.id}: ${missing}`);
		return false;
	}

	try {
		switch (tool.installStrategy) {
			case "npm": {
				if (!tool.packageName || !tool.binaryName) return false;
				const npmPath = await installNpmTool(
					tool.id,
					tool.packageName,
					tool.binaryName,
					tool.checkArgs,
					getToolVerificationTimeout(tool),
					packageEntryVerification(tool),
					ownsLock,
				);
				if (npmPath !== undefined) {
					// #1746 review F4: an install just resolved this package's range
					// against the registry, so record it as freshly checked. Otherwise a
					// new machine that installs 22 tools today has 22 unstamped tools,
					// and spends the next 22 sessions running `npm update` on packages
					// it installed minutes ago.
					//
					// Dynamic import, not a static one: managed-tool-refresh.ts imports
					// THIS module for the tool registry, and a static import back would
					// be a cycle. By the time this line runs the module graph is long
					// since evaluated, so the lazy import is safe and also keeps the
					// refresh module off the startup path.
					await import("./managed-tool-refresh.js")
						.then((m) =>
							m.stampManagedToolInstalled(tool.id, tool.packageName as string),
						)
						.catch(() => {
							// Best-effort telemetry: a missing stamp costs one wasted
							// update later, never a wrong version, and must not fail the
							// install that just succeeded.
						});
				}
				return finishInstallAttempt(tool.id, npmPath !== undefined, startedAt);
			}

			case "pip": {
				if (!tool.packageName) return false;
				const pipPath = await installPipTool(
					tool.id,
					tool.packageName,
					tool.binaryName ?? tool.id,
				);
				return finishInstallAttempt(
					tool.id,
					pipPath !== undefined &&
						(await installedLauncherStarts(tool, pipPath)),
					startedAt,
				);
			}

			case "gem": {
				if (!tool.packageName) return false;
				const gemPath = await installGemTool(tool.id, tool.packageName);
				return finishInstallAttempt(
					tool.id,
					gemPath !== undefined &&
						(await installedLauncherStarts(tool, gemPath)),
					startedAt,
				);
			}

			case "github": {
				if (!tool.github) return false;
				if (!tool.github.assetMatch(process.platform, process.arch)) {
					const reason = `unsupported platform=${process.platform} arch=${process.arch}`;
					noteInstallAttempt(tool.id, "unavailable", reason);
					logSessionStart(`auto-install ${tool.id}: ${reason}`);
					return false;
				}
				const ghPath = await installGitHubTool(tool);
				return finishInstallAttempt(tool.id, ghPath !== undefined, startedAt);
			}

			case "maven": {
				if (!tool.maven) return false;
				const mavenPath = await installMavenTool(tool);
				return finishInstallAttempt(
					tool.id,
					mavenPath !== undefined,
					startedAt,
				);
			}

			case "archive": {
				if (!tool.archive) return false;
				if (!resolveArchiveUrl(tool.archive)) {
					const reason = `unsupported platform=${process.platform} arch=${process.arch}`;
					noteInstallAttempt(tool.id, "unavailable", reason);
					logSessionStart(`auto-install ${tool.id}: ${reason}`);
					return false;
				}
				const archivePath = await installArchiveTool(tool);
				return finishInstallAttempt(
					tool.id,
					archivePath !== undefined,
					startedAt,
				);
			}

			default:
				logSessionStart(`auto-install ${tool.id}: unsupported strategy`);
				return false;
		}
	} catch (err) {
		logSessionStart(
			`auto-install ${tool.id}: exception ${(err as Error).message} (${Date.now() - startedAt}ms)`,
		);
		return false;
	}
}

/**
 * Ensure a tool is installed (check first, install if missing).
 *
 * #1334 S5: when the pi host has actively denied project trust, the INSTALL
 * half is switched off here — the request degrades to the existing
 * `allowInstall:false` discovery-only path rather than failing outright, so an
 * already-present binary keeps working while nothing is downloaded or executed
 * on behalf of an untrusted project. A caller with no adopted host decision
 * (`"unknown"`) is unaffected.
 */
export async function ensureTool(
	toolId: string,
	opts?: { forceReinstall?: boolean; allowInstall?: boolean },
): Promise<string | undefined> {
	if (
		opts?.allowInstall !== false &&
		!assertInstallAllowed(`managed tool ensure: ${toolId}`)
	) {
		logSessionStart(
			`auto-install ensure ${toolId}: install gated — ${projectTrustDenialReason()}; discovery only`,
		);
		const denialReason = projectTrustDenialReason();
		const discovered = await ensureToolResolved(toolId, {
			...opts,
			allowInstall: false,
		});
		// AFTER the discovery pass, which clears the per-attempt record on entry.
		noteInstallAttempt(toolId, "declined", `project trust: ${denialReason}`);
		return discovered;
	}
	return ensureToolResolved(toolId, opts);
}

async function ensureToolResolved(
	toolId: string,
	opts?: { forceReinstall?: boolean; allowInstall?: boolean },
): Promise<string | undefined> {
	installFailureReasons.delete(toolId);
	// A fresh ensure supersedes whatever the last one recorded, and the trust-gate
	// branch above deliberately keeps its `declined` record by never reaching here.
	installAttempts.delete(toolId);
	lastEnsureResolutionSource.delete(toolId);
	const cacheResolvedPath = (
		result: string | undefined,
	): string | undefined => {
		if (result) {
			resolvedPathCache.set(toolId, result);
			void updateProbeCache(toolId, result, wasLastResolveTransient(toolId));
		}
		return result;
	};

	// forceReinstall: nuke caches, download from managed source, skip PATH entirely.
	// Used when a PATH-resolved tool proves broken at launch (e.g. broken symlink).
	// allowInstall:false wins over forceReinstall: caches are still cleared, but
	// the function falls back to discovery-only and never downloads.
	if (opts?.forceReinstall) {
		const ensureStartMs = Date.now();
		logSessionStart(
			`auto-install ensure ${toolId}: force reinstall — clearing caches`,
		);

		// Clear in-memory session cache
		resolvedPathCache.delete(toolId);

		// Clear persistent probe cache entry so getToolPath won't return stale PATH result
		try {
			const probeCache = await readProbeCache();
			delete probeCache[toolId];
			markProbeCacheChange(toolId, null);
		} catch {
			// best-effort
		}

		if (opts.allowInstall === false) {
			noteInstallAttempt(toolId, "declined", "install disabled by caller");
			logSessionStart(
				`auto-install ensure ${toolId}: force reinstall blocked — install disabled, discovery only (${Date.now() - ensureStartMs}ms)`,
			);
			return cacheResolvedPath(await getToolPath(toolId));
		}
		if (isToolInstallDisabled()) {
			installFailureReasons.set(
				toolId,
				"installation disabled by PI_LENS_DISABLE_TOOL_INSTALL=1",
			);
			noteInstallAttempt(
				toolId,
				"declined",
				"installation disabled by PI_LENS_DISABLE_TOOL_INSTALL=1",
			);
			logSessionStart(
				`auto-install ensure ${toolId}: refused — PI_LENS_DISABLE_TOOL_INSTALL=1`,
			);
			return undefined;
		}

		const lock = await acquireInstallLock();
		if (!lock.release) {
			noteInstallAttempt(toolId, "skipped", lock.reason ?? "install lock held");
			logSessionStart(`auto-install ensure ${toolId}: ${lock.reason}`);
			return undefined;
		}
		let installed: boolean;
		try {
			installed = await installTool(toolId, lock.ownsLock);
		} finally {
			await lock.release();
		}
		if (!installed) {
			// installTool RAN. Whatever it recorded stands; otherwise this is a
			// genuine failure, which is what the caller needs to see (#1500).
			noteInstallAttemptIfUnrecorded(toolId, "failed", "install failed");
			logSessionStart(
				`auto-install ensure ${toolId}: force reinstall failed (${Date.now() - ensureStartMs}ms)`,
			);
			return undefined;
		}

		// Find the newly installed binary (github-local check now comes before PATH)
		const result = cacheResolvedPath(await getToolPath(toolId));
		if (result) {
			logSessionStart(
				`auto-install ensure ${toolId}: force reinstall success at ${result} (${Date.now() - ensureStartMs}ms)`,
			);
		}
		return result;
	}

	// Fast path 1: in-memory session cache — no I/O.
	const cached = resolvedPathCache.get(toolId);
	if (cached) {
		if (!isFullyQualified(cached)) {
			lastEnsureResolutionSource.set(toolId, "session-cache");
			return cached;
		}
		try {
			await fs.access(cached);
			lastEnsureResolutionSource.set(toolId, "session-cache");
			return cached;
		} catch {
			// The executor would report ENOENT for this cached positive. Evict it
			// before discovery so the failure heals on this call, not after restart.
		}
		resolvedPathCache.delete(toolId);
		const probeCache = await readProbeCache();
		delete probeCache[toolId];
		markProbeCacheChange(toolId, null);
		logSessionStart(
			`auto-install ensure ${toolId}: cached path disappeared; re-probing`,
		);
	}

	// Fast path 2: persistent probe cache — fs.access + stat, no process spawn.
	const diskCached = await checkProbeCache(toolId);
	if (diskCached) {
		resolvedPathCache.set(toolId, diskCached);
		lastEnsureResolutionSource.set(toolId, "probe-cache");
		logSessionStart(
			`auto-install ensure ${toolId}: probe cache hit → ${diskCached}`,
		);
		return diskCached;
	}

	// Coalesce the whole ensure operation, not just installation. Most startup
	// duplicates race while checking already-installed tools, before installTool()
	// would ever run. The key includes the install policy so a discovery-only
	// caller cannot accidentally inherit an install-allowed caller's download (or
	// vice versa).
	const inFlightKey =
		opts?.allowInstall === false ? `${toolId}:discovery-only` : toolId;
	const inFlight = ensureInFlight.get(inFlightKey);
	if (inFlight) {
		logSessionStart(
			`auto-install ensure ${toolId}: waiting for in-flight ensure (${inFlightKey})`,
		);
		return inFlight;
	}

	const ensureStartMs = Date.now();
	const ensurePromise = (async () => {
		logSessionStart(`auto-install ensure ${toolId}: start`);

		// Check if already installed.
		const existingPath = await getToolPath(toolId);
		if (existingPath) {
			// Version-pin drift (#589): getToolPath() above just spawned
			// verifyToolBinary on the managed local install anyway (this is the
			// slow path — fast paths 1/2 above already returned before reaching
			// here), so lastManagedInstallVersion was populated for free if this
			// is a pinned npm tool. Compare it to the current pin and, on
			// mismatch, route through the EXISTING forceReinstall codepath rather
			// than resolving to a known-stale binary. Piggybacks entirely on the
			// probe-cache's ~once-per-24h/once-per-session cadence — no new spawn.
			const tool = TOOLS.find((t) => t.id === toolId);
			const pinnedVersion =
				tool?.installStrategy === "npm" && tool.packageName
					? parsePinnedVersion(tool.packageName)
					: undefined;
			if (pinnedVersion) {
				const seenVersion = lastManagedInstallVersion.get(toolId);
				if (seenVersion && seenVersion !== pinnedVersion) {
					lastManagedInstallVersion.delete(toolId);
					logSessionStart(
						`auto-install ensure ${toolId}: version drift (installed ${seenVersion} != pinned ${pinnedVersion}) — forcing reinstall (${Date.now() - ensureStartMs}ms)`,
					);
					return ensureTool(toolId, {
						forceReinstall: true,
						allowInstall: opts?.allowInstall,
					});
				}
			}

			resolvedPathCache.set(toolId, existingPath);
			void updateProbeCache(
				toolId,
				existingPath,
				wasLastResolveTransient(toolId),
			);
			lastEnsureResolutionSource.set(toolId, "path");
			logSessionStart(
				`auto-install ensure ${toolId}: already available at ${existingPath} (${Date.now() - ensureStartMs}ms)`,
			);
			return existingPath;
		}

		// Discovery and install are SEPARATE concerns. getToolPath() above already
		// probed PATH / npm-global / managed bin — offline-safe, no download. When the
		// caller forbids installs (allowInstall:false, e.g. PI_LENS_DISABLE_LSP_INSTALL=1)
		// we must still return a discovered binary and only skip the actual install.
		if (opts?.allowInstall === false) {
			noteInstallAttempt(toolId, "declined", "install disabled by caller");
			logSessionStart(
				`auto-install ensure ${toolId}: install disabled — discovery only, not found (${Date.now() - ensureStartMs}ms)`,
			);
			return undefined;
		}
		if (isToolInstallDisabled()) {
			installFailureReasons.set(
				toolId,
				"installation disabled by PI_LENS_DISABLE_TOOL_INSTALL=1",
			);
			noteInstallAttempt(
				toolId,
				"declined",
				"installation disabled by PI_LENS_DISABLE_TOOL_INSTALL=1",
			);
			logSessionStart(
				`auto-install ensure ${toolId}: refused — PI_LENS_DISABLE_TOOL_INSTALL=1 (${Date.now() - ensureStartMs}ms)`,
			);
			return undefined;
		}

		const lock = await acquireInstallLock();
		if (!lock.release) {
			installFailureReasons.set(toolId, lock.reason ?? "install lock failed");
			noteInstallAttempt(toolId, "skipped", lock.reason ?? "install lock held");
			logSessionStart(`auto-install ensure ${toolId}: ${lock.reason}`);
			return undefined;
		}
		let installed: boolean;
		try {
			// Cross-process double-check: the lock waiter may now observe the tool
			// installed by its predecessor and must not run a second package manager.
			const installedByPeer = await getToolPath(toolId);
			if (installedByPeer) {
				noteInstallAttempt(
					toolId,
					"succeeded",
					"installed by a concurrent process",
				);
				resolvedPathCache.set(toolId, installedByPeer);
				void updateProbeCache(
					toolId,
					installedByPeer,
					wasLastResolveTransient(toolId),
				);
				return installedByPeer;
			}
			installed = await installTool(toolId, lock.ownsLock);
		} finally {
			await lock.release();
		}
		if (!installed) {
			// installTool RAN and did not succeed. A genuine failure unless it
			// recorded a more specific outcome of its own (#1500).
			noteInstallAttemptIfUnrecorded(toolId, "failed", "install failed");
			logSessionStart(
				`auto-install ensure ${toolId}: unavailable (${Date.now() - ensureStartMs}ms)`,
			);
			return undefined;
		}

		const result = await getToolPath(toolId);
		if (result) {
			resolvedPathCache.set(toolId, result);
			void updateProbeCache(toolId, result, wasLastResolveTransient(toolId));
			logSessionStart(
				`auto-install ensure ${toolId}: success at ${result} (${Date.now() - ensureStartMs}ms)`,
			);
		} else {
			logSessionStart(
				`auto-install ensure ${toolId}: unavailable (${Date.now() - ensureStartMs}ms)`,
			);
		}
		return result;
	})();

	ensureInFlight.set(inFlightKey, ensurePromise);
	try {
		return await ensurePromise;
	} finally {
		// Identity-guarded release (#1968's pattern): delete only if THIS run is
		// still the registered one. A bare delete-by-key lets a late-settling run
		// evict a live successor a second writer registered under the same key
		// mid-flight, after which the next caller starts a duplicate ensure/install.
		if (ensureInFlight.get(inFlightKey) === ensurePromise) {
			ensureInFlight.delete(inFlightKey);
		}
	}
}

// --- Integration Helpers ---

/**
 * Get environment with tool paths added
 */
export async function getToolEnvironment(): Promise<NodeJS.ProcessEnv> {
	const localBin = path.join(TOOLS_DIR, "node_modules", ".bin");
	const currentPath =
		process.env.PATH || process.env.Path || process.env.path || "";
	const separator = process.platform === "win32" ? ";" : ":";
	const nodeDir = path.dirname(process.execPath);
	const withNode = nodeDir
		? `${nodeDir}${separator}${currentPath}`
		: currentPath;
	const augmentedPath = `${GITHUB_BIN_DIR}${separator}${localBin}${separator}${withNode}`;

	const env: NodeJS.ProcessEnv = {
		...process.env,
		PATH: augmentedPath,
	};

	if (process.platform === "win32") {
		env.Path = augmentedPath;
	}

	return env;
}

// --- Status Check ---

/**
 * Check status of all managed tools
 */
export async function checkAllTools(): Promise<
	Array<{ id: string; name: string; installed: boolean; path?: string }>
> {
	const results = [];
	for (const tool of TOOLS) {
		const path = await getToolPath(tool.id);
		results.push({
			id: tool.id,
			name: tool.name,
			installed: path !== undefined,
			path,
		});
	}
	return results;
}

export function isKnownToolId(toolId: string): boolean {
	return TOOLS.some((tool) => tool.id === toolId);
}

/**
 * The registry's own install strategy for `toolId`, or `undefined` for an
 * unknown id. Single source of truth for anything that needs to LABEL how a
 * tool gets installed (e.g. the availability-decision evidence's `source`
 * tag, #1612) — derived from the same `TOOLS` entry `ensureTool` dispatches
 * on, so the label can never drift out of sync with the actual installer.
 */
export function getToolInstallStrategy(
	toolId: string,
): ToolDefinition["installStrategy"] | undefined {
	return TOOLS.find((tool) => tool.id === toolId)?.installStrategy;
}

/**
 * GitHub-release tools that ship an asset for **every** supported
 * platform/arch combo (linux/darwin/win32 × x64/arm64). This is the set the
 * full asset-matrix test (tests/clients/installer/github-release.test.ts)
 * iterates, so membership must stay in lockstep with the registry — the
 * tool-registry-consistency test enforces that every `installStrategy: "github"`
 * entry resolving all six combos appears here, and vice versa.
 *
 * `swiftlint` is deliberately absent: it has no Windows asset (macOS + Linux
 * only), so it cannot satisfy the full matrix and is covered by the weaker
 * "at least one platform" guard instead.
 */
export const GITHUB_TOOLS = [
	"cljfmt",
	"php-cs-fixer",
	"shellcheck",
	"shfmt",
	"rust-analyzer",
	"golangci-lint",
	"ktlint",
	"actionlint",
	"zizmor",
	"typos-lsp",
	"tflint",
	"terragrunt",
	"terraform-ls",
	"zls",
	"hadolint",
	"helm",
	"gitleaks",
	"taplo",
	"vale",
	"opengrep",
	"deno",
	"clojure-lsp",
	"cue",
	"gleam",
	"typstyle",
	"tinymist",
	"marksman",
	"expert",
] as const;
export type GitHubToolId = (typeof GITHUB_TOOLS)[number];

/**
 * Resolve the GitHub asset filename substring for a tool on a given platform/arch.
 * Returns undefined if the tool has no GitHub spec or no asset for the platform.
 * Exported for testing only.
 */
export function resolveGitHubAsset(
	toolId: GitHubToolId,
	platform: string,
	arch: string,
): string | undefined {
	const tool = TOOLS.find((t) => t.id === toolId);
	return tool?.github?.assetMatch(platform, arch);
}

export function resolveGitHubAssetLauncher(
	toolId: string,
	_platform: string,
	assetName: string,
): "php" | "java" | undefined {
	const tool = TOOLS.find((t) => t.id === toolId);
	return tool?.github
		? launcherForGitHubAsset(tool.github, assetName)
		: undefined;
}

export function resolveGitHubInstalledBinaryName(
	toolId: GitHubToolId,
	platform: string,
	assetName: string,
): string | undefined {
	const tool = TOOLS.find((t) => t.id === toolId);
	if (!tool) return undefined;
	return getGitHubInstalledBinaryName(
		tool.binaryName ?? tool.id,
		platform,
		assetName,
	);
}

export function resolveGitHubArchiveBinaryCandidates(
	toolId: GitHubToolId,
	platform: string,
	assetName: string,
): string[] | undefined {
	const tool = TOOLS.find((t) => t.id === toolId);
	if (!tool) return undefined;
	const binaryName = tool.github?.binaryInArchive ?? tool.binaryName ?? tool.id;
	return getArchiveBinaryCandidates(binaryName, platform, assetName);
}

type DownloadAsset = { name: string; browser_download_url: string };

// Signature/checksum siblings a release publishes next to the real asset. A
// bare-binary tool's substring IS the whole asset name, so `includes` alone
// matches `<asset>.asc` too and would install a signature file as the binary.
const ASSET_SIDECAR_SUFFIXES = [
	".asc",
	".sig",
	".minisig",
	".pem",
	".cert",
	".sbom",
	".sha256",
	".sha256sum",
	".md5",
];

function isAssetSidecar(name: string): boolean {
	const lower = name.toLowerCase();
	return ASSET_SIDECAR_SUFFIXES.some((suffix) => lower.endsWith(suffix));
}

export function pickReleaseAsset<T extends { name: string }>(
	assets: T[],
	assetSubstring: string,
): T | undefined {
	return (
		assets.find((a) => a.name === assetSubstring) ??
		assets.find(
			(a) => a.name.includes(assetSubstring) && !isAssetSidecar(a.name),
		)
	);
}

function deriveReleaseAsset(
	tool: ToolDefinition,
	tagName: string | undefined,
	assetSubstring: string,
): DownloadAsset | undefined {
	if (!tagName) return undefined;
	return tool.github?.derivedAsset?.(tagName, assetSubstring);
}

export function resolveDerivedReleaseAsset(
	toolId: string,
	tagName: string,
	platform: string,
	arch: string,
): DownloadAsset | undefined {
	const tool = TOOLS.find((t) => t.id === toolId);
	if (!tool) return undefined;
	const assetSubstring = tool.github?.assetMatch(platform, arch);
	if (!assetSubstring) return undefined;
	return deriveReleaseAsset(tool, tagName, assetSubstring);
}
