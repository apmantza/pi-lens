/**
 * #4476: disk changes pi-lens learns about only by looking.
 *
 * pi-lens advertises `workspace.didChangeWatchedFiles.dynamicRegistration`, so
 * a server may hand file watching to it: TypeScript 7's native server
 * registers `<root>/**` and its `node_modules` as client watchers and then
 * re-reads a closed file only when a watched-files event names that exact
 * file, or when it restarts (measured with a raw JSON-RPC probe of
 * `tsc --lsp --stdio`, TS 7.0.2; directory and manifest events change
 * nothing). pi-lens reports its own writes and the bash writes it recovers,
 * but not a file a command writes into a gitignored directory (codegen), a
 * change made outside pi, or a dependency install. The server then kept the
 * old declarations for its whole life, and the diagnostics cache served
 * entries whose ambient scope had changed under them.
 *
 * At each #4493 look (a bash tool_result, every tool_call) this module
 * compares the root's install stamps (lockfiles, package-manager install
 * markers and a Python venv's `site-packages` directories) and a bounded walk
 * of the root's declaration files, then publishes
 * what changed as one `DiskChange` (#4535). The publisher allocates the
 * project sequence; its subscribers restart the root's primary clients and
 * send the exact-URI watched-files events (#4528), and move the
 * diagnostics-cache clock so the entries whose scope holds a changed path or
 * an install are refused. This module names no consumer.
 *
 * The same look compares the config files a server reads once and keeps
 * (`pyrightconfig.json`, `pyproject.toml`, `Cargo.toml`, `go.mod`, `go.work`:
 * the closed list in `clients/lsp/server-config-files.ts`) at the root, and a
 * workspace member's `Cargo.toml` or `go.mod` below it (found by the same
 * declaration walk, #5501 r3), and publishes a created, edited or deleted one
 * as a `config` change (#4532 gap 12). A config born after the server answered
 * never reached it before: pyright kept its "could not be resolved" findings
 * for the server's life until a watched-files event named the file.
 *
 * The records are process-wide per root, as the servers are (two sessions on
 * one root share them, so one install restarts once). They describe the disk,
 * not a session, so a session boundary keeps them: an install made between
 * sessions is still seen. A root's first look records and changes nothing
 * unless the caller names the epoch of the live server rooted there (#4532):
 * an install, or a config file (#5501 r3), fresher than that epoch is the
 * change the server missed, so it is published instead of recorded as a
 * baseline the server never read. The session root's and the MCP cwd's looks
 * hand over the live clients instead, whose epoch judges config files only
 * (#5501), so those first looks still restart no client for an install.
 */
import {
	accessSync,
	constants,
	type Dirent,
	promises as fsp,
	lstatSync,
	type Stats,
	statSync,
} from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { basename, dirname, join } from "node:path";
import { isSessionBookkeepingRoot } from "./analysis-root.js";
import type { InlineBlockerRecord } from "./blocker-ledger.js";
import { BoundedFifoMap } from "./bounded-cache.js";
import {
	incrementDegradationCount,
	recordDegradationOnce,
} from "./degradation-ledger.js";
import {
	type DiskChangeInput,
	type DiskChangeRuntime,
	publishDiskChange,
} from "./disk-changes.js";
import {
	ensureDiskChangeSubscribers,
	LSP_CONSUMER,
} from "./disk-change-subscribers.js";
import { untilAborted } from "./deadline-utils.js";
import { nonNegativeIntEnv } from "./env-utils.js";
import {
	getGlobalPiLensDir,
	getProjectDataDir,
	getProjectIgnoreMatcher,
	isExcludedDirName,
} from "./file-utils.js";
import { movedToAmong, uncheckedAmong } from "./gone-importers.js";
import { logLatency } from "./latency-logger.js";
import { listGitArrivals } from "./opaque-mutation-scan.js";
import {
	existingRealPath,
	homeRelativePath,
	isAtOrAboveHomeDir,
	isGone,
	isWindowsPath,
	isUncPath,
	isToolchainPath,
	isUnderDir,
	isWithinPathShape,
	isVendoredSourceDirName,
	isVendoredSourcePath,
	normalizeMapKey,
	pathShapeText,
	realpathOrResolve,
	rootsOverlap,
	toPosix,
} from "./path-utils.js";
import { getProjectTrustState } from "./project-trust.js";
import {
	BELOW_ROOT_CONFIG_FILE_NAMES,
	SERVER_CONFIG_FILE_NAMES,
} from "./lsp/server-config-files.js";
import type { LSPService } from "./lsp/capabilities.js";
import { peekOwnedLspService } from "./lsp/service-singleton.js";
import { registeredOutsideRoots } from "./lsp/watch-queue.js";
import {
	INSTALL_MARKERS,
	type ProjectDiskStamp,
	readProjectDiskStamp,
} from "./project-disk-stamp.js";
import { PROJECT_VENV_DIR_NAMES } from "./python-environment.js";
import { resolveGitCheckout } from "./review-graph/git-identity.js";
import { createSingleFlight } from "./single-flight.js";
import { compareOrdinal } from "./string-utils.js";

/**
 * Files an install rewrites at the root: the lockfiles, and the markers a
 * package manager writes into its install tree (npm rewrites
 * `node_modules/.package-lock.json` on `npm install` and `npm ci`, measured;
 * `npm ci` leaves the lockfile and the `node_modules` inode alone). The
 * `node_modules` directory itself is not one: a tool's cache directory under
 * it would restart the servers.
 */
const INSTALL_LOCKFILES = [
	"package-lock.json",
	"npm-shrinkwrap.json",
	"pnpm-lock.yaml",
	"aube-lock.yaml",
	"yarn.lock",
	"bun.lock",
	"bun.lockb",
	"uv.lock",
	"poetry.lock",
	"Pipfile.lock",
	"pdm.lock",
	"go.sum",
	"Cargo.lock",
];
/** The interpreter level of a POSIX venv's `site-packages` directory. */
const VENV_LIB_DIR = "lib";
/** The Windows venv layout's `site-packages`, relative to the venv root. */
const VENV_WINDOWS_SITE_PACKAGES = join("Lib", "site-packages");
/**
 * Interpreter directories under `<venv>/lib` statted per look. A venv holds one
 * per interpreter on the platform, so the cap never binds on a real
 * environment; it exists so a pathological `lib` cannot turn every look into a
 * stat storm, and an interpreter directory past the cap is not stamped — an
 * install there publishes nothing, which is the bound's stated cost, chosen
 * over an unbounded stat per look.
 */
const VENV_INTERPRETER_DIRS_MAX = 4;

/** Directories one declaration walk reads before it stops (degraded). */
const DECLARATION_WALK_MAX_DIRS = 4096;
/** Declaration files one walk records before it stops (degraded). */
const DECLARATION_WALK_MAX_FILES = 2048;
/**
 * Source files one walk hands to the closed-file check before it stops
 * (degraded): 5,000 cost about 10 ms of stats, so this is about 40 ms.
 */
const SOURCE_WALK_MAX_FILES = 20_000;
/**
 * #6637: the vendored-source walk's own budget, after the project's own walk.
 * It counts only files the walk must stat — watched sources, manifests and
 * declarations — while the directory cap bounds its listings. Measured warm
 * look medians over 50 own files (load average 6.5 on 32 cores): 0 vendored 0.39 ms,
 * 1,000 6.26 ms, 5,000 17.03 ms; 10,000 at load 10.3 was 36.44 ms, over the
 * ~30 ms ceiling, so the cap stays 5,000.
 */
const VENDORED_LOOK_MAX_DIRS = 1024;
const VENDORED_LOOK_MAX_FILES = 5_000;
/**
 * #6637: at most this many outside folders are walked for one live client.
 * The remainder are refused and left unconfirmed with one bounded ledger row per
 * folder and session, never silently dropped.
 */
const OUTSIDE_LOOK_MAX_ROOTS = 8;
/** Live client roots one answer looks at, beside its working directory. */
const ANSWER_LOOK_MAX_ROOTS = 8;
/** Directory reads in flight during one walk. */
const DECLARATION_WALK_CONCURRENCY = 16;
/**
 * Declaration files: TypeScript `.d.ts`/`.d.mts`/`.d.cts` and Python `.pyi`
 * stubs (#4532 gap 3: a stub changed or added outside pi reached no server;
 * pyright keeps the bytes of a closed stub it read for an importer).
 */
const DECLARATION_FILE = /(?:\.d\.[cm]?ts|\.pyi)$/i;
/** Roots kept; the oldest is dropped (its next look is a first look). */
const MAX_ROOTS = 64;

/** Least time between two tool_call walks of one root (bash results always walk). */
export function declarationLookIntervalMs(): number {
	return nonNegativeIntEnv("PI_LENS_DECLARATION_LOOK_MS", 2000);
}

type ClosedFileWatcher = ReturnType<LSPService["closedFileWatchers"]>[number];
type ClosedFile = Parameters<LSPService["syncClosedFiles"]>[1][number];

interface RootRecord {
	stamp: string;
	/** name -> `ino:size:mtimeMs` of each listed server config file (#4532). */
	configs: Map<string, string> | undefined;
	/** Own declaration files: path -> `ino:size:mtimeMs`; undefined until complete. */
	declarations: Map<string, string> | undefined;
	/**
	 * #6637: the vendored-source walk's last complete declaration map, kept
	 * while the vendored part is over budget or unreadable so unchanged files
	 * never read as `deleted` or `created`. Undefined until a complete read.
	 */
	vendoredDeclarations: Map<string, string> | undefined;
	walkedAt: number;
	/**
	 * #4535: the last walk found every source file its live servers watch.
	 * False past a cap, where a folder or file could not be read, and where the
	 * walk is skipped (the home folder). Own scope only; vendor state is
	 * {@link vendoredLook}.
	 */
	sourcesSeen: boolean;
	/**
	 * #6637: ONE per-root completeness value for the last walked vendored-source
	 * look. "complete" only when the own walk could list every folder that might
	 * hide a vendored tree, the vendored walk stayed under budget, and no
	 * vendored directory or file failed to read/stat. Every vendored reader
	 * (`lookOnce` baseline/events, `mayBeStale`, `diskStamp`, the full sweep)
	 * reads this value rather than recomputing one.
	 */
	vendoredLook: "complete" | "incomplete";
}

const records = new BoundedFifoMap<string, RootRecord>(MAX_ROOTS);
/**
 * One look per root at a time: a look that arrives mid-flight joins it and
 * gets one trailing look, which compares against the record the flight left,
 * so two sessions' looks after one install restart once. The trailing look
 * runs the first caller's closure, so a joiner's walk demand rides
 * {@link owedWalks}, not the closure.
 */
type OutsideLookReport = Set<string>;
const looks = createSingleFlight<OutsideLookReport>({ coalesceTrailing: true });

/** #6637: one outside folder's process-wide look state, keyed by {@link outsideFolderKey}. */
interface OutsideFolderRecord {
	/**
	 * Tracked files (declarations, configs, watched sources) with the same
	 * `ino:size:mtimeMs` fingerprint the declaration walk uses; `undefined`
	 * until a complete baseline exists.
	 */
	declarations: Map<string, string> | undefined;
	/** The same complete/incomplete value the vendored look records. */
	look: "complete" | "incomplete";
	walkedAt: number;
	/** True once any look of this folder was incomplete. */
	everIncomplete: boolean;
	/** Never cleared: a config-only folder found too large stays unwatched for the session. */
	tooLarge?: boolean;
}

interface ScopeBudget {
	dirs: number;
	statted: Set<string>;
	capped: boolean;
}

const outsideRecords = new BoundedFifoMap<string, OutsideFolderRecord>(
	MAX_ROOTS,
);
/**
 * #6637: looks at one outside folder run one after another, each with its own
 * caller's closure (watchers, bounds, budget and options). No caller joins or
 * inherits another's trailing rerun. The tail is dropped when idle; a skipped
 * or failed pass still advances it.
 */
const OUTSIDE_LOOK_MAX_TAIL_FOLDERS = MAX_ROOTS * OUTSIDE_LOOK_MAX_ROOTS;
const outsideFolderTails = new BoundedFifoMap<string, Promise<void>>(
	OUTSIDE_LOOK_MAX_TAIL_FOLDERS,
);

function runOutsideFolderLook(
	outsideKey: string,
	options: OutOfBandLookOptions,
	run: () => Promise<boolean>,
): Promise<boolean> {
	const previous = outsideFolderTails.get(outsideKey) ?? Promise.resolve();
	const result = previous.then(() => (options.signal?.aborted ? false : run()));
	const tail = result.then(
		() => undefined,
		() => {
			// none: the caller receives the rejection; only the queue tail must settle.
		},
	);
	outsideFolderTails.set(outsideKey, tail);
	void tail.then(() => {
		if (outsideFolderTails.get(outsideKey) === tail)
			outsideFolderTails.delete(outsideKey);
	});
	return result;
}

/**
 * #4535: the last watched-files event a look forwarded for each path, and the
 * live clients it went to. An event goes to every live client of the file's
 * servers whatever root found it, so where two looked-at roots share a tree (a
 * working directory inside a server's root) the second root's look does not
 * send it again. A client that was not live then (still starting, #5501) makes
 * the entry void. An evicted entry costs one repeated event.
 */
const forwardedEvents = new BoundedFifoMap<
	string,
	{ event: string; clients: WeakSet<object> }
>(DECLARATION_WALK_MAX_FILES);

/** The `changes` some live client has not been sent, now recorded as sent. */
function takeUnsent(
	changes: ReadonlyArray<{ filePath: string; type: number }>,
	printOf: (filePath: string) => string | undefined,
	live: readonly object[],
): Array<{ filePath: string; type: number }> {
	const clients = new WeakSet(live);
	return changes.filter(({ filePath, type }) => {
		const key = normalizeMapKey(filePath);
		const event = `${type}:${printOf(filePath) ?? ""}`;
		const sent = forwardedEvents.get(key);
		if (sent?.event === event && live.every((one) => sent.clients.has(one)))
			return false;
		forwardedEvents.set(key, { event, clients });
		return true;
	});
}

/**
 * #4532 gap 6: roots owed a declaration walk by a caller whose trigger demands
 * one (a bash result), by root key. The trailing pass of a joined flight runs
 * the FIRST caller's closure, so a bash result that joined a `tool_call` look
 * got no walk, and the file its command generated waited for some later walk.
 *
 * Each caller writes its demand here in the same synchronous step as its join
 * ({@link oweDeclarationWalk}), and every pass takes its key's demand before
 * its first await: the running pass has either not taken yet (it walks for
 * the joiner) or has, and then the join earned the trailing pass that takes
 * it. Process-wide like `records` (a session boundary keeps it: it is a demand
 * on the disk, and costs at most one walk); bounded like `records`, and an
 * evicted demand only defers the change to the next walk.
 */
const owedWalks = new BoundedFifoMap<string, true>(MAX_ROOTS);

/**
 * Owe `root`'s next look a declaration walk when this call demands one: a
 * `tool_result` under the `"trigger"` rule. A `tool_call`, and every
 * `"interval"` look, walk only when the interval has passed, which the pass
 * reads from the record itself, so they owe nothing. The HEAD look calls this
 * for its own caller before it joins (`resyncHeadMove`): a HEAD look that
 * joins runs the first caller's closure too.
 */
export function oweDeclarationWalk(
	root: string,
	trigger: "tool_call" | "tool_result",
	walk: OutOfBandLookOptions["walk"] = "trigger",
): void {
	if (demandsWalk(trigger, walk)) owedWalks.set(normalizeMapKey(root), true);
}

/** #4476's rule: a bash result always walks, unless the look is `"interval"`.
 *
 * #4532 gap 5: `"always"` is the caller saying it must not answer from a view
 * the walk has not refreshed — the `lsp_diagnostics` body does, so a
 * declaration file created inside `PI_LENS_DECLARATION_LOOK_MS` reaches the
 * server before the answer rather than after the next bash result. */
function demandsWalk(
	trigger: "tool_call" | "tool_result",
	walk: OutOfBandLookOptions["walk"],
): boolean {
	return (
		walk === "always" || (trigger === "tool_result" && walk !== "interval")
	);
}

const fingerprint = (stat: {
	ino: number;
	size: number;
	mtimeMs: number;
}): string => `${stat.ino}:${stat.size}:${stat.mtimeMs}`;

/** The path went away, as against "this process cannot tell". */
const isAbsence = (err: unknown): boolean => {
	const code = (err as NodeJS.ErrnoException | undefined)?.code;
	return code === "ENOENT" || code === "ENOTDIR";
};

/**
 * #4535: a folder this user can neither list nor enter: no server run as the
 * same user reads a file in it.
 */
const isSealed = (dir: string, err: unknown): boolean => {
	if ((err as NodeJS.ErrnoException).code !== "EACCES") return false;
	try {
		accessSync(dir, constants.X_OK);
		return false;
	} catch (denied) {
		// none: the answer itself, the folder cannot be entered.
		return (denied as NodeJS.ErrnoException).code === "EACCES";
	}
};

/** The mtime a {@link fingerprint} carries (its last field). */
const fingerprintChangedAt = (print: string): number =>
	Number(print.slice(print.lastIndexOf(":") + 1));

/** `filePath` is a workspace member's manifest the walk records (#5501 r3). */
const isBelowRootConfig = (filePath: string): boolean =>
	BELOW_ROOT_CONFIG_FILE_NAMES.has(basename(filePath));

/** Created, changed and deleted server config files between two looks. */
function diffServerConfigs(
	root: string,
	before: ReadonlyMap<string, string>,
	after: ReadonlyMap<string, string>,
): Array<{ filePath: string; type: number }> {
	return diffDeclarations(
		new Map([...before].map(([name, print]) => [join(root, name), print])),
		new Map([...after].map(([name, print]) => [join(root, name), print])),
	);
}

/**
 * The stamp of `root`'s Python venv `site-packages` directories (#4532 gap 3).
 *
 * A project that installs with `pip install` and keeps no lockfile — the
 * reported shape: a `pyproject.toml` and a local `.venv` — wrote nothing the
 * lockfile and `node_modules` stamp could see, so an install published no
 * change, no server restarted, and pyright served the `Import "x" could not be
 * resolved` it had cached for its whole life (measured on real pyright
 * 1.1.414: stale through 40 calls over 20 s; the same install behind a
 * published change clears on call 1).
 *
 * One directory stat per `site-packages` and NO listing of its contents: `pip
 * install` adds the package's directory and its `.dist-info` entry, which moves
 * the directory's own mtime, inode or size. A root with no venv costs no
 * syscall here; a venv costs one `lib` listing and one stat per interpreter
 * directory, plus one stat for the Windows layout (absent on POSIX).
 *
 * Residual: an install that rewrites files INSIDE an existing package
 * directory without adding or removing an entry (a reinstall of the same
 * package release that leaves `<name>` and its `.dist-info` in place)
 * changes no entry of
 * `site-packages` itself, so it publishes nothing; pip's own uninstall-then-
 * install moves the directory. The other side of the same bound is a write AT
 * the `site-packages` root: Python caches a top-level module's bytecode in a
 * `__pycache__` there, so the FIRST import of a top-level installed module
 * moves the directory's identity and publishes one install (which also
 * refuses the diagnostics cache workspace-wide, `clients/disk-change-
 * subscribers.ts`). It is bounded to that first import: the `.pyc` is cached,
 * so a re-import moves nothing. Review 5009 F2.
 */
async function readVenvInstallParts(
	root: string,
	listed: ReadonlySet<string>,
): Promise<Array<{ part: string; changedAt: number }>> {
	const targets: Array<{ label: string; dir: string }> = [];
	for (const name of PROJECT_VENV_DIR_NAMES) {
		if (!listed.has(name)) continue;
		const venvRoot = join(root, name);
		// The Windows layout has no interpreter level, so it is one stat either way.
		targets.push({
			label: `${name}/${VENV_WINDOWS_SITE_PACKAGES}`,
			dir: join(venvRoot, VENV_WINDOWS_SITE_PACKAGES),
		});
		let interpreters: import("node:fs").Dirent[];
		try {
			interpreters = await fsp.readdir(join(venvRoot, VENV_LIB_DIR), {
				withFileTypes: true,
			});
		} catch {
			// none: the Windows layout, or a venv root that holds no `lib`.
			continue;
		}
		// Deterministic order, as the declaration walk's keys are (S2871): the
		// population that fits `VENV_INTERPRETER_DIRS_MAX` must not depend on the
		// order the filesystem listed the entries in. The type guard runs BEFORE
		// the cap, so a stray file in `lib` is never a candidate and cannot spend
		// a slot the venv's own interpreter directory needs (review 5009 F1).
		interpreters.sort((a, b) => compareOrdinal(a.name, b.name));
		const interpreterDirs = interpreters
			.filter((entry) => entry.isDirectory() || entry.isSymbolicLink())
			.slice(0, VENV_INTERPRETER_DIRS_MAX);
		for (const interpreter of interpreterDirs) {
			targets.push({
				label: `${name}/${VENV_LIB_DIR}/${interpreter.name}/site-packages`,
				dir: join(venvRoot, VENV_LIB_DIR, interpreter.name, "site-packages"),
			});
		}
	}
	return Promise.all(
		targets.map(async (target) => {
			try {
				const stat = await fsp.stat(target.dir);
				return {
					part: `${target.label}=${fingerprint(stat)}`,
					changedAt: stat.mtimeMs,
				};
			} catch {
				// none: the venv has no `site-packages` at this layout, which reads as
				// "no entry here" exactly as a listed name that could not be statted
				// does; a layout that appears later changes the stamp.
				return { part: `${target.label}=-`, changedAt: 0 };
			}
		}),
	);
}

/**
 * The root's install stamp and the freshest timestamp in it.
 *
 * `stamp` is opaque equality evidence: one listing of the root, then a stat of
 * each lockfile it holds and, when it holds `node_modules`, of each install
 * marker (a tool call pays a listing and a few stats, not one stat per name). A
 * name that appears, changes or goes away changes the stamp.
 *
 * `newestChangeMs` is what a FIRST look needs (#4532). With no prior record the
 * look has nothing to compare, and the reported case — `ln -s` of another
 * checkout's `node_modules` into a worktree that had none — carries OLD mtimes:
 * the target install predates the server's spawn. So the stamp also carries the
 * `node_modules` entry's OWN `lstat` when it is a symlink: that is the instant
 * the root acquired its dependency tree, which is the change the server missed.
 * A real `node_modules` directory is deliberately NOT an entry — a tool writing
 * a cache directory under it would change the stamp and restart servers for
 * nothing (#4476's reason for listing markers instead of the directory).
 */
async function readInstallStamp(root: string): Promise<{
	stamp: string;
	newestChangeMs: number;
	/** The root's server config files; `undefined` when the root cannot be listed. */
	configs: Map<string, string> | undefined;
}> {
	let listed: Set<string>;
	try {
		listed = new Set(await fsp.readdir(root));
	} catch {
		return { stamp: "-", newestChangeMs: 0, configs: undefined };
	}
	const names: string[] = [];
	for (const name of INSTALL_LOCKFILES) if (listed.has(name)) names.push(name);
	let linkPrint: string | undefined;
	let linkChangedAt = 0;
	if (listed.has("node_modules")) {
		for (const marker of INSTALL_MARKERS) names.push(`node_modules/${marker}`);
		let link: import("node:fs").Stats | undefined;
		try {
			link = await fsp.lstat(join(root, "node_modules"));
		} catch {
			// none: the entry vanished between the listing and the lstat, so this
			// look has no symlink lane to record (the stamp still carries the
			// markers it listed).
			link = undefined;
		}
		if (link?.isSymbolicLink()) {
			linkPrint = `node_modules=${fingerprint(link)}`;
			linkChangedAt = link.mtimeMs;
		}
	}
	// #4532: the root's server config files are statted in the same round as
	// the stamp's names, and kept out of the stamp (a config is no install).
	const configNames: string[] = [];
	for (const name of SERVER_CONFIG_FILE_NAMES)
		if (listed.has(name)) configNames.push(name);
	// #4532 gap 3: the venv's `site-packages` directories ride the same round,
	// so the look pays no extra await for them.
	const [statted, venvParts] = await Promise.all([
		Promise.all(
			[...names, ...configNames].map(async (name) => {
				try {
					const stat = await fsp.stat(join(root, name));
					return {
						part: `${name}=${fingerprint(stat)}`,
						changedAt: stat.mtimeMs,
					};
				} catch {
					return { part: `${name}=-`, changedAt: 0 };
				}
			}),
		),
		readVenvInstallParts(root, listed),
	]);
	const parts = statted.slice(0, names.length);
	// A listed name that could not be statted reads as absent, as in the stamp.
	const configs = new Map<string, string>();
	for (const [index, name] of configNames.entries()) {
		const print = (
			statted[names.length + index] as { part: string }
		).part.slice(name.length + 1);
		if (print !== "-") configs.set(name, print);
	}
	if (linkPrint !== undefined)
		parts.push({ part: linkPrint, changedAt: linkChangedAt });
	parts.push(...venvParts);
	return {
		configs,
		stamp: parts.map((entry) => entry.part).join("|"),
		newestChangeMs: parts.reduce(
			(newest, entry) => Math.max(newest, entry.changedAt),
			0,
		),
	};
}

/**
 * A file's mtime comes from the kernel's COARSER clock and can land a tick
 * BELOW `Date.now()`, so an install written in the same second as the spawn can
 * stamp earlier than the spawn epoch. Comparing exactly would read that install
 * as "the client already saw it" and record its stamp as the baseline, and
 * nothing publishes afterwards because the record now holds the new stamp
 * (#4532 round 4, LOW-5: the margin lived in a test fixture, where it proved
 * nothing about production). One second is the whole slack a coarse-granularity
 * filesystem needs; a wider window would start admitting installs the client
 * really did read.
 */
const COARSE_MTIME_SLACK_MS = 1_000;

/**
 * The FIRST look's verdict for a root with no record yet (#4532): an install
 * counts when the freshest stamp entry is at or after the epoch of the client
 * that has to re-read it. `since` absent or 0 means "no epoch" — the caller
 * has no live client at this root, so the first look keeps #4476's rule and
 * changes nothing.
 *
 * `>=`, not `>`: an install that finished in the same millisecond the client
 * spawned is indistinguishable from one that landed after it, and the safe
 * direction is the restart.
 */
function firstLookSawInstall(
	install: { newestChangeMs: number },
	since: number | undefined,
): boolean {
	return (
		since !== undefined &&
		since > 0 &&
		install.newestChangeMs >= since - COARSE_MTIME_SLACK_MS
	);
}

/**
 * One scope's walk answer: the project's own folders and the vendored-source
 * folders use the same shape, each with its own caps.
 */
interface ScopeWalk {
	declarations: Map<string, string>;
	/** Directories whose listing failed, bounded by the scope's dir cap. */
	unreadable: string[];
	/** Directories whose listing failed for a reason other than absence. */
	uncertain: string[];
	/** Files whose `stat` failed with an error that is not absence (#4603 F2). */
	unreadableFiles: string[];
	/** #4535: the files a live server watches; undefined past the source cap. */
	sources: ClosedFile[] | undefined;
	/**
	 * #4535: a folder, or a file a live server watches, could not be read for a
	 * reason other than absence: `sources` may lack a change there.
	 */
	sourcesUnreadable: boolean;
	/** A directory or declaration budget was exceeded: discard this scope whole. */
	capped: boolean;
}

/** The own and vendored-source walks of one look (#6637). */
interface DeclarationWalk {
	own: ScopeWalk & { vendoredRoots: string[] };
	/** Undefined when the vendored-source walk hit its own budget (left out whole). */
	vendored: ScopeWalk | undefined;
	/** Shared vendored/outside file and directory budget for this look. */
	budget: ScopeBudget;
}

const newScopeBudget = (): ScopeBudget => ({
	dirs: 0,
	statted: new Set<string>(),
	capped: false,
});

type WalkMode = "own" | "vendored" | "outside";

/**
 * The declaration files under the starts, in a deterministic order; capped
 * when the scope's dir/file budget is hit. In `own` mode, excluded directories
 * (gitignored ones included: codegen writes there) are skipped and the
 * vendored-source names are collected for the later vendored pass (#6637). In
 * `vendored` mode, vendored-source names at any depth are entered and every
 * other excluded name (`node_modules`, `target`, build output) stays skipped.
 *
 * A workspace member's server config file below the root
 * (`BELOW_ROOT_CONFIG_FILE_NAMES`) rides the same map, caps, unreadable-subtree
 * carry and order (#5501 r3); `lookOnce` tells the two apart by name, and a
 * vendored manifest at any depth counts in the vendored pass too (#6637).
 *
 * #4596: a directory that cannot be listed is REPORTED, not skipped. Skipping
 * it left the walk's map looking complete, so the diff below read every
 * declaration file under it as deleted (`lsp_out_of_band_change` said
 * `deleted: 1` for a file that still existed), and a consumer acted on that
 * row. The map the caller diffs keeps the previous fingerprint of a file under
 * an unreadable directory instead, so an unreadable subtree reads as
 * "unchanged, as far as this walk could tell" rather than as a deletion.
 *
 * #4603 F2: a file the walk listed but could not stat is the same question one
 * level down. `ENOENT`/`ENOTDIR` mean the file went away between the listing
 * and the stat, which is absence; `EACCES`, `EPERM`, `EIO`, `ESTALE` and
 * `ENOMEM` mean the walk cannot tell, so the file joins `unreadableFiles` and
 * keeps its previous fingerprint exactly as a subtree does.
 */
async function walkScope(
	root: string,
	starts: readonly string[],
	watchers: readonly ClosedFileWatcher[],
	mode: WalkMode,
	maxDirs: number,
	maxDeclarations: number,
	maxSources: number,
	maxStattedFiles: number | undefined,
	budget?: ScopeBudget,
	outsideBounds?: OutsideFolderBounds,
	ownSourceRoots?: ReadonlyMap<ClosedFileWatcher, readonly string[]>,
): Promise<ScopeWalk & { vendoredRoots: string[] }> {
	const rootKey = normalizeMapKey(root);
	let sources: ClosedFile[] | undefined = [];
	let sourcesUnreadable = false;
	const unreadableFiles: string[] = [];
	const uncertain: string[] = [];
	const vendoredRoots: string[] = [];
	let capped = false;
	const shared =
		mode === "outside" || (mode === "vendored" && budget !== undefined)
			? budget
			: undefined;
	// #6637: the vendored/outside budget counts only files this walk must stat —
	// watched sources, manifests and declarations — and the directory cap
	// bounds listings. One budget is shared by both walks of a look.
	const statted = shared
		? shared.statted
		: mode === "vendored" && maxStattedFiles !== undefined
			? new Set<string>()
			: undefined;
	const countStatted = (filePath: string): boolean => {
		if (!statted || maxStattedFiles === undefined) return true;
		if (statted.has(filePath)) return true;
		if (statted.size >= maxStattedFiles) {
			capped = true;
			if (shared) shared.capped = true;
			return false;
		}
		statted.add(filePath);
		return true;
	};
	if (shared?.capped) {
		return {
			declarations: new Map(),
			unreadable: [],
			uncertain: [],
			unreadableFiles: [],
			sources: [],
			sourcesUnreadable: false,
			capped: true,
			vendoredRoots,
		};
	}
	// #6637: an outside folder skips what a normal walk skips: excluded
	// directories and files ignored by its .gitignore / project ignore matcher.
	const outsideMatcher =
		mode === "outside" ? getProjectIgnoreMatcher(root) : undefined;
	let outsideIgnoreActive =
		outsideMatcher !== undefined && outsideMatcher.patterns.length > 0;
	if (outsideIgnoreActive) await outsideMatcher?.ensureTrackedIndex();
	/**
	 * #4535: stat the files of `dir` a live server watches. Synchronous per
	 * directory: a fifth of the cost of one promise per file (measured), with the
	 * listing's own await between two directories.
	 */
	const addSources = (dir: string, entries: readonly Dirent[]) => {
		if (!sources) return;
		const below = toPosix(path.relative(root, dir));
		const dirKey = below ? `${rootKey}/${below}` : rootKey;
		const reading = watchers.filter((watcher) => {
			if (`${dirKey}/`.startsWith(`${watcher.root}/`)) return true;
			return (
				ownSourceRoots
					?.get(watcher)
					?.some((sourceRoot) => `${dirKey}/`.startsWith(`${sourceRoot}/`)) ===
				true
			);
		});
		if (reading.length === 0) return;
		for (const entry of entries) {
			if (!sources) return;
			const filePath = join(dir, entry.name);
			if (!entry.isFile() || !reading.some((w) => w.wants(filePath))) continue;
			if (
				(mode === "vendored" || mode === "outside") &&
				!countStatted(filePath)
			)
				return;
			let stat: Stats | undefined;
			try {
				stat = statSync(filePath, { throwIfNoEntry: false });
			} catch {
				// none: not absence (`throwIfNoEntry`), so the file is left as it was
				// last seen, and the walk's unreadable record names it.
				sourcesUnreadable = true;
				unreadableFiles.push(filePath);
			}
			if (!stat) continue;
			sources.push({
				filePath,
				key: `${dirKey}/${entry.name}`,
				size: stat.size,
				mtimeMs: stat.mtimeMs,
			});
			if (sources.length > maxSources) sources = undefined;
		}
	};
	const found: string[] = [];
	const unreadable: string[] = [];
	const queue = [...starts];
	let next = 0;
	const worker = async () => {
		while (!capped && next < queue.length) {
			if (shared) {
				if (shared.dirs >= maxDirs) {
					capped = true;
					shared.capped = true;
					return;
				}
				shared.dirs += 1;
			} else if (next >= maxDirs) {
				capped = true;
				return;
			}
			const dir = queue[next++] as string;
			let rawEntries: import("node:fs").Dirent[];
			try {
				rawEntries = await fsp.readdir(dir, { withFileTypes: true });
			} catch (err) {
				unreadable.push(dir);
				if (!isAbsence(err)) {
					uncertain.push(dir);
					if (mode === "vendored" || mode === "outside" || !isSealed(dir, err))
						sourcesUnreadable = true;
				}
				continue;
			}
			if (
				outsideMatcher &&
				!outsideIgnoreActive &&
				rawEntries.some(
					(entry) =>
						entry.name === ".gitignore" || entry.name === ".pi-lens.json",
				)
			) {
				outsideIgnoreActive = true;
				await outsideMatcher.ensureTrackedIndex();
			}
			const entries =
				outsideMatcher && outsideIgnoreActive
					? rawEntries.filter(
							(entry) =>
								!outsideMatcher.isIgnored(
									join(dir, entry.name),
									entry.isDirectory(),
								),
						)
					: rawEntries;
			addSources(dir, entries);
			if (capped) return;
			for (const entry of entries) {
				if (entry.isDirectory()) {
					const child = join(dir, entry.name);
					const excluded = isExcludedDirName(entry.name);
					if (mode === "own") {
						if (!excluded) queue.push(child);
						else if (isVendoredSourceDirName(entry.name))
							vendoredRoots.push(child);
					} else if (mode === "vendored") {
						if (!excluded || isVendoredSourceDirName(entry.name))
							queue.push(child);
					} else if (!excluded) {
						if (mode === "outside" && outsideBounds !== undefined) {
							const verdict = judgeOutsideFolderPath(child, outsideBounds);
							if (verdict.kind !== "admit") {
								if (verdict.kind === "refuse")
									noteOutsideBlocked([
										{
											registeredDir: child,
											key: outsideFolderKey(child),
											kind: "skipped",
											unconfirmed: false,
											reason: verdict.reason,
										},
									]);
								continue;
							}
						}
						queue.push(child);
					}
				} else if (entry.isFile()) {
					const isConfigFile =
						mode === "outside"
							? SERVER_CONFIG_FILE_NAMES.includes(entry.name)
							: (mode === "vendored" || dir !== root) &&
								BELOW_ROOT_CONFIG_FILE_NAMES.has(entry.name);
					if (!DECLARATION_FILE.test(entry.name) && !isConfigFile) continue;
					const filePath = join(dir, entry.name);
					if (
						(mode === "vendored" || mode === "outside") &&
						!countStatted(filePath)
					)
						return;
					found.push(filePath);
				}
			}
			if (found.length > maxDeclarations) {
				capped = true;
				if (shared) shared.capped = true;
			}
		}
	};
	// The queue grows while workers drain it; a worker that finds it empty
	// returns, so the walk re-arms until every directory was read.
	while (!capped && next < queue.length)
		await Promise.all(
			Array.from({ length: DECLARATION_WALK_CONCURRENCY }, worker),
		);
	if (capped)
		return {
			declarations: new Map(),
			unreadable,
			uncertain,
			unreadableFiles: [...new Set(unreadableFiles)],
			sources,
			sourcesUnreadable,
			capped: true,
			vendoredRoots,
		};
	// Deterministic, code-unit order (Sonar S2871): `declarations` inserts in
	// this order, so every class `diffDeclarations` emits is in this order. The
	// finished `changes` array is not globally sorted — it is the walk's class
	// first, then the `deleted` class from the previous map — and no consumer
	// reads a position: subscribers key by path and count by type.
	// `compareOrdinal` (the documented comparator for a sort whose output becomes
	// a key), never `localeCompare`, whose answer depends on the machine's locale
	// and ICU build and would order one run's walk differently from another's.
	found.sort(compareOrdinal);
	vendoredRoots.sort(compareOrdinal);
	const declarations = new Map<string, string>();
	// Parallel stats, then one pass into the map: the callback returns its pair
	// so a failed stat is an explicit `undefined` rather than a swallowed
	// statement.
	const prints = await Promise.all(
		found.map(
			async (
				filePath,
			): Promise<[string, string] | [string, undefined] | undefined> => {
				try {
					return [filePath, fingerprint(await fsp.stat(filePath))];
				} catch (err) {
					if (isAbsence(err)) {
						// none: gone between the listing and the stat, which is absence,
						// not a failure reading the subtree (the walk's own listing above
						// is what reports an unreadable directory).
						return undefined;
					}
					// Unreadable is not absent: keep the file's identity and let
					// `carryUnreadable` restore its previous fingerprint.
					return [filePath, undefined];
				}
			},
		),
	);
	for (const print of prints) {
		if (print === undefined) continue;
		if (print[1] === undefined) unreadableFiles.push(print[0]);
		else declarations.set(print[0], print[1]);
	}
	return {
		declarations,
		unreadable,
		uncertain,
		// A file both checks could not stat is one file.
		unreadableFiles: [...new Set(unreadableFiles)],
		sources,
		sourcesUnreadable,
		capped: false,
		vendoredRoots,
	};
}

/**
 * Walk the project's own folders with the present caps (#6637). An own cap
 * keeps its present fail-closed result. The shared vendored/outside budget is
 * returned empty for the caller's outside and vendored passes.
 */
async function walkOwnDeclarations(
	root: string,
	watchers: readonly ClosedFileWatcher[],
	ownSourceRoots?: ReadonlyMap<ClosedFileWatcher, readonly string[]>,
): Promise<
	| { own: ScopeWalk & { vendoredRoots: string[] }; budget: ScopeBudget }
	| undefined
> {
	const budget = newScopeBudget();
	const own = await walkScope(
		root,
		[root],
		watchers,
		"own",
		DECLARATION_WALK_MAX_DIRS,
		DECLARATION_WALK_MAX_FILES,
		SOURCE_WALK_MAX_FILES,
		undefined,
		undefined,
		undefined,
		ownSourceRoots,
	);
	return own.capped ? undefined : { own, budget };
}

/** Walk vendored-source folders with the remaining shared budget (#6637). */
async function walkVendoredDeclarations(
	root: string,
	vendoredRoots: readonly string[],
	watchers: readonly ClosedFileWatcher[],
	budget: ScopeBudget,
): Promise<ScopeWalk | undefined> {
	if (vendoredRoots.length === 0)
		return {
			declarations: new Map(),
			unreadable: [],
			uncertain: [],
			unreadableFiles: [],
			sources: [],
			sourcesUnreadable: false,
			capped: false,
		};
	const vendored = await walkScope(
		root,
		vendoredRoots,
		watchers,
		"vendored",
		VENDORED_LOOK_MAX_DIRS,
		VENDORED_LOOK_MAX_FILES,
		VENDORED_LOOK_MAX_FILES,
		VENDORED_LOOK_MAX_FILES,
		budget,
	);
	return vendored.capped ? undefined : vendored;
}

/**
 * Keep the previous fingerprint of every declaration file the walk could not
 * read — one under a directory it could not list, or one it listed and could
 * not stat for a reason other than absence — so the diff sees it as unchanged
 * rather than absent (#4596, #4603 F2).
 *
 * The carried set is bounded by the walk's own file cap: entries that would
 * take the map past it are counted in `dropped` and not added, and the caller
 * then keeps the previous map whole instead of storing a partial one (#4603
 * F5). Neither the map nor the diff can exceed the cap, and no entry the diff
 * would read as deleted leaves the record.
 */
function carryUnreadable(
	declarations: Map<string, string> | undefined,
	previous: ReadonlyMap<string, string> | undefined,
	walk: Pick<ScopeWalk, "unreadable" | "unreadableFiles"> | undefined,
	maxDeclarations: number,
): { carried: number; dropped: number } {
	if (
		!declarations ||
		!previous ||
		!walk ||
		(walk.unreadable.length === 0 && walk.unreadableFiles.length === 0)
	)
		return { carried: 0, dropped: 0 };
	const unreadableFiles = new Set(walk.unreadableFiles);
	const carried: string[] = [];
	for (const filePath of previous.keys()) {
		if (declarations.has(filePath)) continue;
		const underUnreadableDir = walk.unreadable.some((dir) =>
			isUnderDir(filePath, dir),
		);
		if (!underUnreadableDir && !unreadableFiles.has(filePath)) continue;
		carried.push(filePath);
	}
	// Deterministic order: the population that fits the cap must not depend on
	// Map insertion order or on which parallel stat settled first. Same
	// comparator as the walk's, for the same reason. This one orders the stored
	// record, not a payload: a carried entry keeps its previous fingerprint, so
	// it never appears in this round's diff, and a round that drops carried
	// entries past the cap keeps the previous map whole.
	carried.sort(compareOrdinal);
	let dropped = 0;
	for (const filePath of carried) {
		if (declarations.size >= maxDeclarations) {
			dropped++;
			continue;
		}
		declarations.set(filePath, previous.get(filePath) as string);
	}
	return { carried: carried.length - dropped, dropped };
}

function diffDeclarations(
	before: ReadonlyMap<string, string>,
	after: ReadonlyMap<string, string>,
): Array<{ filePath: string; type: number }> {
	const changes: Array<{ filePath: string; type: number }> = [];
	for (const [filePath, print] of after) {
		const prior = before.get(filePath);
		if (prior === undefined) changes.push({ filePath, type: 1 });
		else if (prior !== print) changes.push({ filePath, type: 2 });
	}
	for (const filePath of before.keys())
		if (!after.has(filePath)) changes.push({ filePath, type: 3 });
	return changes;
}

/**
 * The config files a root's FIRST look forwards (#5501 r3): those whose mtime
 * is at or after the epoch of the live client that has to read them, the root's
 * own and the walk's member manifests, as `Changed`. `since` absent or 0 names
 * no client, so a first look keeps recording only. The same coarse-clock slack
 * as {@link firstLookSawInstall}, and the same safe direction: a manifest
 * written the instant the client spawned costs it one extra reload.
 */
function firstLookFreshConfigs(
	root: string,
	rootConfigs: ReadonlyMap<string, string> | undefined,
	walked: ReadonlyMap<string, string> | undefined,
	since: number | undefined,
): Array<{ filePath: string; type: number }> {
	if (since === undefined || since <= 0) return [];
	const floor = since - COARSE_MTIME_SLACK_MS;
	const fresh: Array<{ filePath: string; type: number }> = [];
	for (const [name, print] of rootConfigs ?? [])
		if (fingerprintChangedAt(print) >= floor)
			fresh.push({ filePath: join(root, name), type: 2 });
	for (const [filePath, print] of walked ?? [])
		if (isBelowRootConfig(filePath) && fingerprintChangedAt(print) >= floor)
			fresh.push({ filePath, type: 2 });
	return fresh;
}

/**
 * #5501: the epoch a first look at `root` names for its config files when the
 * caller hands it the live clients (`liveClients`): the earliest launch among
 * the clients whose root overlaps `root`, 0 (no epoch) when none does. A
 * client with no launch stamp reports 0 (`livePrimaryClientRoots`), so the
 * root then names no epoch, as at a client root.
 */
function earliestOverlappingLaunch(
	root: string,
	clients: ReadonlyArray<{ root: string; spawnedAt: number }>,
): number {
	const rootKey = normalizeMapKey(root);
	let earliest: number | undefined;
	for (const client of clients)
		if (rootsOverlap(normalizeMapKey(client.root), rootKey))
			earliest =
				earliest === undefined
					? client.spawnedAt
					: Math.min(earliest, client.spawnedAt);
	return earliest ?? 0;
}

/** #6637: the verdict of the single outside-folder admission rule. */
export type OutsideFolderVerdict =
	| { kind: "admit" }
	| { kind: "inside" }
	| { kind: "ignore"; reason: "user-settings" }
	| { kind: "refuse"; reason: string };

/** #6637: the bounds one outside-folder admission checks. */
export interface OutsideFolderBounds {
	projectRoot: string;
	homeDir: string;
	tempDir: string;
	dataDirs: readonly string[];
	configDirs: readonly string[];
	trusted: boolean;
}

/** Bounds cache shared by one look's admission checks; `load` builds them on first need. */
interface OutsideBoundsCache {
	value?: OutsideFolderBounds;
	load?: () => OutsideFolderBounds;
}

function boundsFor(
	boundsCache: OutsideBoundsCache | undefined,
	projectRoot: string,
): OutsideFolderBounds {
	const bounds =
		boundsCache?.value ??
		(boundsCache?.load
			? boundsCache.load()
			: trustedOutsideBounds(projectRoot));
	if (boundsCache && boundsCache.value === undefined)
		boundsCache.value = bounds;
	return bounds;
}

function isFilesystemRootShape(dir: string): boolean {
	const text = pathShapeText(dir);
	return text === "/" || /^[A-Za-z]:$/.test(text);
}

/**
 * #6637: the pure admission rule for one REAL folder path (links already
 * resolved). Every refusal is a shape or bound test: inside the project is
 * not an outside folder; user-settings folders are ignored; untrusted, home or
 * above, a root, an ancestor of the project, a temp/data folder, and a
 * network path are refused. A sibling git checkout is allowed.
 */
export function judgeOutsideFolderPath(
	realDir: string,
	bounds: OutsideFolderBounds,
): OutsideFolderVerdict {
	if (isUncPath(realDir)) return { kind: "refuse", reason: "network path" };
	if (isFilesystemRootShape(realDir))
		return { kind: "refuse", reason: "filesystem or drive root" };
	if (isWithinPathShape(realDir, bounds.projectRoot)) return { kind: "inside" };
	if (bounds.configDirs.some((dir) => isWithinPathShape(realDir, dir)))
		return { kind: "ignore", reason: "user-settings" };
	if (!bounds.trusted)
		return { kind: "refuse", reason: "project is not trusted" };
	if (bounds.homeDir === "" || pathShapeText(bounds.homeDir) === "")
		return { kind: "refuse", reason: "the home folder is unknown" };
	if (isWithinPathShape(bounds.homeDir, realDir))
		return { kind: "refuse", reason: "the home folder or above it" };
	if (isWithinPathShape(bounds.projectRoot, realDir))
		return { kind: "refuse", reason: "a parent of the project" };
	if (isToolchainPath(realDir))
		return {
			kind: "refuse",
			reason: "matched by name as a node_modules or toolchain folder",
		};
	if (
		isWithinPathShape(realDir, bounds.tempDir) &&
		isWithinPathShape(bounds.tempDir, realDir)
	)
		return { kind: "refuse", reason: "a temp folder" };
	if (bounds.dataDirs.some((dir) => isWithinPathShape(realDir, dir)))
		return { kind: "refuse", reason: "a pi-lens data folder" };
	return { kind: "admit" };
}

/** #6637: one admission decision, with the resolved identity and a lookup key. */
export type OutsideFolderDecision =
	| {
			kind: "admit";
			registeredDir: string;
			realDir: string;
			key: string;
			/** Not there now: looked at as empty, so its later files are new. */
			missing?: boolean;
	  }
	| { kind: "inside"; realDir: string; key: string }
	| { kind: "ignore" }
	| {
			kind: "refuse";
			registeredDir: string;
			key: string;
			reason: string;
			/** Whether the folder could not be checked (unconfirmed) rather than never checked by rule. */
			unconfirmed: boolean;
	  };

/**
 * #6637: the key an outside-folder record and its plan entry use. A
 * Windows-shaped path folds case, so a refused spelling's text and an admitted
 * folder's kernel-real spelling name one folder; a POSIX-shaped path keeps its
 * case. Trailing separators are dropped.
 */
function outsideFolderKey(filePath: string): string {
	const text = pathShapeText(filePath);
	return isWindowsPath(filePath) ? text.toLowerCase() : text;
}

function trustedOutsideBounds(projectRoot: string): OutsideFolderBounds {
	const homeRaw = os.homedir();
	const homeDir = homeRaw === "" ? "" : (existingRealPath(homeRaw) ?? "");
	const tempRaw = os.tmpdir();
	const tempDir =
		tempRaw === ""
			? ""
			: (existingRealPath(tempRaw) ?? realpathOrResolve(tempRaw));
	const dataCandidates = [
		getGlobalPiLensDir(),
		getProjectDataDir(projectRoot),
		...(homeDir === "" ? [] : [join(homeDir, ".pi-lens")]),
		process.env.PI_LENS_HOME,
		process.env.PILENS_DATA_DIR,
	].filter((dir): dir is string => typeof dir === "string" && dir.length > 0);
	const dataDirs = [
		...new Set(
			dataCandidates.map(
				(dir) => existingRealPath(dir) ?? realpathOrResolve(dir),
			),
		),
	];
	const configCandidates = [
		...(homeDir === "" ? [] : [join(homeDir, ".config")]),
		process.env.XDG_CONFIG_HOME,
	].filter((dir): dir is string => typeof dir === "string" && dir.length > 0);
	const configDirs = [
		...new Set(
			configCandidates.map(
				(dir) => existingRealPath(dir) ?? realpathOrResolve(dir),
			),
		),
	];
	return {
		projectRoot:
			existingRealPath(projectRoot) ?? realpathOrResolve(projectRoot),
		homeDir,
		tempDir,
		dataDirs,
		configDirs,
		trusted: getProjectTrustState() === "trusted",
	};
}

/**
 * #6637: the one admission function for one outside folder candidate. It
 * refuses a raw path by shape before any filesystem call, then resolves the
 * candidate to its kernel-real path (links resolved) and applies
 * {@link judgeOutsideFolderPath}; a path the kernel cannot resolve is refused.
 * The trust check and the raw user-settings ignore run before any filesystem
 * call, so an untrusted project never reads the folder.
 */
export function admitOutsideFolder(
	registeredDir: string,
	projectRoot: string,
	boundsCache?: OutsideBoundsCache,
): OutsideFolderDecision {
	const rawKey = outsideFolderKey(registeredDir);
	const homeRaw = os.homedir();
	const rawConfigDirs = [
		...(homeRaw === "" ? [] : [join(homeRaw, ".config")]),
		process.env.XDG_CONFIG_HOME,
	].filter((dir): dir is string => typeof dir === "string" && dir.length > 0);
	if (rawConfigDirs.some((dir) => isWithinPathShape(registeredDir, dir)))
		return { kind: "ignore" };
	if (isUncPath(registeredDir))
		return {
			kind: "refuse",
			registeredDir,
			key: rawKey,
			reason: "network path",
			unconfirmed: false,
		};
	if (getProjectTrustState() !== "trusted")
		return {
			kind: "refuse",
			registeredDir,
			key: rawKey,
			reason: "project is not trusted",
			unconfirmed: false,
		};
	const bounds = boundsFor(boundsCache, projectRoot);
	const rawVerdict = judgeOutsideFolderPath(registeredDir, bounds);
	if (rawVerdict.kind === "refuse")
		return {
			kind: "refuse",
			registeredDir,
			key: rawKey,
			reason: rawVerdict.reason,
			unconfirmed: false,
		};
	if (rawVerdict.kind === "ignore") return { kind: "ignore" };
	const resolved = existingRealPath(registeredDir);
	// #6637: a folder that is not there holds nothing to read (gopls registers
	// `vendor` unasked). Outside, it is still looked at, as an empty folder. A
	// link whose target is gone is there, and its old files have another key.
	// `lstatSync` throws below a plain file, where nothing can be.
	const parent = path.dirname(registeredDir);
	const missing =
		resolved === undefined &&
		isGone(registeredDir) &&
		!(
			statSync(parent, { throwIfNoEntry: false })?.isDirectory() &&
			lstatSync(registeredDir, { throwIfNoEntry: false })
		);
	if (missing && rawVerdict.kind === "inside") return { kind: "ignore" };
	const real = missing ? realpathOrResolve(registeredDir) : resolved;
	if (real === undefined)
		return {
			kind: "refuse",
			registeredDir,
			key: outsideFolderKey(normalizeMapKey(realpathOrResolve(registeredDir))),
			reason: "the path cannot be resolved",
			unconfirmed: true,
		};
	const verdict = judgeOutsideFolderPath(real, bounds);
	const key = outsideFolderKey(normalizeMapKey(real));
	if (verdict.kind === "admit")
		return { kind: "admit", registeredDir, realDir: real, key, missing };
	if (verdict.kind === "inside") return { kind: "inside", realDir: real, key };
	if (verdict.kind === "ignore") return { kind: "ignore" };
	return {
		kind: "refuse",
		registeredDir,
		key,
		reason: verdict.reason,
		unconfirmed: false,
	};
}

interface OutsidePlanEntry {
	registeredDir: string;
	realDir: string;
	key: string;
	configOnly?: boolean | undefined;
	missing?: boolean | undefined;
}

interface OutsideBlockedEntry {
	/** An unread config file, not a folder. */
	config?: boolean;
	registeredDir: string;
	key: string;
	kind: "skipped" | "capped";
	reason: string;
	/** The folder could not be checked: it leaves project files unconfirmed. */
	unconfirmed: boolean;
}

interface OutsideWatcherPlan {
	watcher: ClosedFileWatcher;
	admitted: OutsidePlanEntry[];
	blocked: OutsideBlockedEntry[];
	inside: OutsidePlanEntry[];
}

function hasOutsideRegistration(watcher: ClosedFileWatcher): boolean {
	return registeredOutsideRoots(watcher).length > 0;
}

function isUnderOutsideEntry(
	entry: OutsidePlanEntry,
	ancestor: OutsidePlanEntry,
): boolean {
	return (
		entry.key !== ancestor.key &&
		isWithinPathShape(entry.realDir, ancestor.realDir)
	);
}

function outermostOutsideEntry(
	entry: OutsidePlanEntry,
	all: readonly OutsidePlanEntry[],
): OutsidePlanEntry {
	let top = entry;
	for (const other of all) {
		if (!isUnderOutsideEntry(entry, other)) continue;
		if (pathShapeText(other.realDir).length < pathShapeText(top.realDir).length)
			top = other;
	}
	return top;
}

function planWatcherOutside(
	watcher: ClosedFileWatcher,
	boundsCache: OutsideBoundsCache = {},
): OutsideWatcherPlan {
	const admitted: OutsidePlanEntry[] = [];
	const blocked: OutsideBlockedEntry[] = [];
	const inside: OutsidePlanEntry[] = [];
	const seenKeys = new Set<string>();
	for (const candidate of registeredOutsideRoots(watcher)) {
		// The one place that says whose failure an answer has to admit.
		const unconfirmed = !candidate.configOnly;
		if (candidate.unreadable !== undefined) {
			blocked.push({
				registeredDir: candidate.registeredDir,
				key: `unreadable:${outsideFolderKey(candidate.registeredDir)}:${candidate.unreadable}`,
				kind: "skipped",
				unconfirmed,
				config: candidate.configOnly === true,
				reason: candidate.unreadable,
			});
			continue;
		}
		const decision = admitOutsideFolder(
			candidate.registeredDir,
			watcher.root,
			boundsCache,
		);
		if (decision.kind === "inside") {
			inside.push({
				registeredDir: candidate.registeredDir,
				realDir: decision.realDir,
				key: decision.key,
			});
			continue;
		}
		if (decision.kind === "ignore") continue;
		if (decision.kind === "refuse") {
			blocked.push({
				registeredDir: decision.registeredDir,
				key: decision.key,
				kind: "skipped",
				unconfirmed: unconfirmed && decision.unconfirmed,
				reason: decision.reason,
			});
			continue;
		}
		if (seenKeys.has(decision.key)) continue;
		if (
			!decision.missing &&
			admitted.filter((entry) => !entry.missing).length >=
				OUTSIDE_LOOK_MAX_ROOTS
		) {
			blocked.push({
				registeredDir: decision.registeredDir,
				key: decision.key,
				kind: "skipped",
				unconfirmed,
				reason: `more than ${OUTSIDE_LOOK_MAX_ROOTS} outside folders registered for one client`,
			});
			continue;
		}
		seenKeys.add(decision.key);
		admitted.push({
			registeredDir: decision.registeredDir,
			realDir: decision.realDir,
			key: decision.key,
			configOnly: candidate.configOnly,
			missing: decision.missing,
		});
	}
	return { watcher, admitted, blocked, inside };
}

function ownWalkReaches(rootKey: string, realDir: string): boolean {
	if (!isWithinPathShape(realDir, rootKey)) return false;
	const rel = toPosix(path.relative(rootKey, realDir));
	if (rel === "") return true;
	return rel.split("/").every((segment) => !isExcludedDirName(segment));
}

interface OutsideLookPlan {
	currentPlans: OutsideWatcherPlan[];
	boundsCache: OutsideBoundsCache;
}

function planCurrentOutsideWatchers(
	root: string,
	watchers: readonly ClosedFileWatcher[],
): OutsideLookPlan {
	const boundsCache: OutsideBoundsCache = {
		load: () => trustedOutsideBounds(root),
	};
	return {
		currentPlans: watchers.map((watcher) =>
			planWatcherOutside(watcher, boundsCache),
		),
		boundsCache,
	};
}

function noteOutsideBlocked(blocked: readonly OutsideBlockedEntry[]): void {
	for (const entry of blocked) {
		recordDegradationOnce({
			kind:
				entry.kind === "capped"
					? "lsp-outside-root-look-capped"
					: "lsp-outside-root-look-skipped",
			subject: entry.key,
			reason: entry.config
				? `config file ${homeRelativePath(entry.registeredDir)} was not read (${entry.reason}); a folder it names is not watched`
				: entry.unconfirmed
					? `outside folder ${homeRelativePath(entry.registeredDir)} was not looked at (${entry.reason}); project files served by its language server read unconfirmed, not clean`
					: `outside folder ${homeRelativePath(entry.registeredDir)} is never looked at (${entry.reason}); a change under it is not noticed`,
			metadata: { outsideRoot: homeRelativePath(entry.registeredDir) },
		});
	}
}

function isOutsideConfigName(filePath: string): boolean {
	return SERVER_CONFIG_FILE_NAMES.includes(basename(filePath));
}

/**
 * What a look needs to know beyond its root (#4532).
 */
export interface OutOfBandLookOptions {
	/**
	 * The epoch ms of the earliest live PRIMARY client rooted here. Used only by
	 * a FIRST look of this root (no record yet): an install whose freshest stamp
	 * entry is at or after it restarts those clients, because they spawned
	 * before the root resolved its dependencies. Absent or 0 keeps #4476's rule —
	 * a first look records and changes nothing.
	 */
	since?: number;
	/**
	 * #5501: the live primary clients, for a caller that looks at one root for
	 * every client under or above it (the session root, the MCP cwd) rather
	 * than per client root. Read only at a FIRST look of this root: the earliest
	 * launch among the clients whose root overlaps it (the set an install there
	 * would restart) is the epoch that judges this look's config files, the
	 * root's own and the walk's member manifests. It never judges an install:
	 * these looks restarted no client at a first look before, and a lockfile a
	 * server's own start writes (rust-analyzer's `cargo metadata` creates
	 * `Cargo.lock`, measured) would read as one. `since` keeps that, at a client
	 * root. A function, so a later look pays nothing for it.
	 */
	liveClients?: () => ReadonlyArray<{ root: string; spawnedAt: number }>;
	/**
	 * When the declaration walk runs. `"trigger"` (the default) keeps #4476's
	 * rule: a `tool_result` always walks, a `tool_call` walks at most once per
	 * `PI_LENS_DECLARATION_LOOK_MS`. `"interval"` walks at most that often on
	 * every trigger, which is what a look at an EXTRA root uses: the walk is
	 * bounded per root, and the install stamp is what an extra root is looked at
	 * for, so a big worktree's walk cannot run on every bash result. `"always"`
	 * walks on this look whatever the interval says, for a caller that is about
	 * to answer from the servers' view (#4532 gap 5).
	 */
	walk?: "trigger" | "interval" | "always";
	/**
	 * The caller's abort signal (#5005 F3). A caller that already abandoned its
	 * answer looks at nothing: no install stamp, no walk, no publish, and no walk
	 * demand owed to the next look. A caller that abandons the answer while its
	 * look runs stops waiting for it, because an answer nobody reads must not be
	 * held by a walk; the look itself still finishes for any caller joined to it
	 * (see `untilAborted`).
	 *
	 * `| undefined` so a caller can pass its own `AbortSignal | undefined`
	 * through the existing options object without a new
	 * `exactOptionalPropertyTypes` diagnostic (`tools/lsp-diagnostics.ts` does).
	 */
	signal?: AbortSignal | undefined;
}

/**
 * Look at `root` for an install or a declaration-file change since its last
 * look, and publish what changed (see the module doc). Looks of one root run
 * one at a time, each against the record the previous one left (`looks`).
 *
 * The consumers are subscribers of the disk-change publisher (#4535): this
 * detector no longer names the LSP service or the diagnostics cache. `runtime`
 * is the bulk mutation seam the publisher allocates the existing project
 * sequence through; without it the change still reaches every subscriber, but
 * no sequence is allocated.
 *
 * `options.since` is the one way a FIRST look of a root publishes an install
 * (#4532): it names the epoch of the server that has to re-read the root, so
 * an install that appeared after that server spawned is not mistaken for state
 * it already read. `options.liveClients` names one for config files only
 * (#5501).
 */
export function lookForOutOfBandChanges(
	root: string,
	trigger: "tool_call" | "tool_result",
	runtime?: DiskChangeRuntime,
	options: OutOfBandLookOptions = {},
): Promise<OutsideLookReport> {
	// #5005 F3: a caller that already abandoned its answer spends nothing at all.
	// Before this guard the answer route's look ran its whole walk for a call
	// whose signal was already aborted, and the batch it was for then answered
	// no file.
	if (options.signal?.aborted) return Promise.resolve(new Set());
	// #4905: the home folder (or a folder above it) holds more directories than
	// the declaration walk's cap on any real machine, so each look would spend
	// its time and end capped. Same ceiling as the opaque prescan, `analysis-root`
	// and `jscpd-client` (#4760): the walk is skipped, and said once per session,
	// because a walk that did not run is not a walk that found nothing. Only the
	// walk: the install stamp (one listing and a few stats) is still read and
	// compared, so an install under this root still publishes and restarts the
	// client rooted here.
	// By real path on both sides, as `analysis-root` does (#4689).
	const homeRoot = isAtOrAboveHomeDir(
		realpathOrResolve(root),
		realpathOrResolve(os.homedir()),
	);
	if (homeRoot)
		recordDegradationOnce({
			kind: "lsp-declaration-look-capped",
			subject: "home-root",
			reason:
				"a session root that is the home folder or above it is not walked for declaration files changed outside pi-lens; such a change under it is not looked for (a dependency install still is)",
		});
	const key = normalizeMapKey(root);
	oweDeclarationWalk(root, trigger, options.walk);
	const look = looks.run(key, () =>
		lookOnce(root, key, trigger, runtime, options, homeRoot),
	);
	return untilAborted(look, options.signal, new Set());
}

/** What {@link lookBeforeAnswer} learned. */
export interface AnswerEvidence {
	mayBeStale: (filePath: string) => boolean;
	diskStamp: ProjectDiskStamp | undefined;
}

/** What {@link lookBeforeAnswer} asks of the LSP service. */
interface AnsweringService {
	livePrimaryClientRoots?(): Array<{ root: string; spawnedAt: number }>;
	closedFileWatchers?(): ClosedFileWatcher[];
	sweepDocumentDrift?: LSPService["sweepDocumentDrift"];
}

/**
 * #4535: the look a diagnostics answer about `targets` (files or directories)
 * rests on: at `cwd`, and at the root of each live primary client that overlaps
 * a target, since a server's project need not be under the working directory.
 * Both hosts' diagnostics tools go through it.
 *
 * Answers whether a file's server may hold older bytes of a file another
 * program changed: it watches closed files, and no complete look at its root
 * could tell it of one (past a cap, over a folder it can enter but not list, or
 * failed). Such a file must not read clean. A server that starts after the look
 * reads the disk itself.
 *
 * And the project's disk stamp (#6547), which decides if a stored answer may be
 * replayed. It is read before the look: a change between the two then leaves an
 * old stamp on the answers recorded now, and they are asked again, while a
 * stamp read after it would vouch for bytes no server was told of. No stamp
 * when the view of a server in that project could not be brought up to date.
 */
export async function lookBeforeAnswer(
	cwd: string,
	targets: readonly string[],
	service: AnsweringService,
	signal?: AbortSignal,
): Promise<AnswerEvidence> {
	const stamp = signal?.aborted
		? undefined
		: await untilAborted(readProjectDiskStamp(cwd), signal);
	const cwdKey = normalizeMapKey(cwd);
	const targetKeys = targets.map(normalizeMapKey);
	const asked = (service.livePrimaryClientRoots?.() ?? []).filter(
		({ root }) =>
			root !== cwdKey &&
			targetKeys.some((target) => rootsOverlap(target, root)),
	);
	const unlooked = new Set(
		asked.slice(ANSWER_LOOK_MAX_ROOTS).map(({ root }) => root),
	);
	const beyond = unlooked.size;
	const options: OutOfBandLookOptions = {
		walk: "always",
		signal,
		// #5501: a server may have started before a root's first look. Never
		// `since`: a server that writes its own lockfile as it starts
		// (rust-analyzer) would read as an install and be started again.
		liveClients: () => service.livePrimaryClientRoots?.() ?? [],
	};
	const reports = await Promise.all([
		lookForOutOfBandChanges(cwd, "tool_call", undefined, options),
		...asked.slice(0, ANSWER_LOOK_MAX_ROOTS).map(({ root }) =>
			lookForOutOfBandChanges(root, "tool_call", undefined, options).catch(
				(cause: unknown) => {
					unlooked.add(root);
					recordDegradationOnce({
						kind: "lsp-client-root-look-failed",
						subject: root,
						reason: `the look at a live client root failed: ${cause instanceof Error ? cause.message : String(cause)}`,
					});
					return new Set<string>();
				},
			),
		),
	]);
	const outsideIncompleteKeys = new Set(
		reports.flatMap((report) => [...report]),
	);
	if (beyond > 0)
		recordDegradationOnce({
			kind: "lsp-source-look-capped",
			subject: "roots",
			reason: `one diagnostics call covered ${asked.length} live server roots and looked at ${ANSWER_LOOK_MAX_ROOTS}; files under the others read unconfirmed, not clean`,
		});
	// #4532 gap 13: the documents a server holds open, whose bytes come from
	// pi-lens and not the disk; after the look, so a client it restarted gets them.
	if (!signal?.aborted)
		await service.sweepDocumentDrift?.({ force: true, full: true });
	// #6872: a scanner's root (the repo's) may sit above every looked root.
	const watchers = (service.closedFileWatchers?.() ?? []).filter(
		(watcher) => !watcher.scanner,
	);
	const unseen = watchers.filter(
		({ root }) => unlooked.has(root) || !records.get(root)?.sourcesSeen,
	);
	const vendoredIncomplete = watchers.filter(({ root }) => {
		const rootRecord = records.get(root);
		return (
			!unlooked.has(root) &&
			rootRecord !== undefined &&
			rootRecord.vendoredLook !== "complete"
		);
	});
	const outsideIncomplete = watchers.filter(
		(watcher) =>
			!unlooked.has(watcher.root) &&
			outsideIncompleteKeys.has(outsideWatcherKey(watcher)),
	);
	const overlapsStamp = ({ root }: { root: string }, stampRoot: string) =>
		isUnderDir(root, stampRoot) || isUnderDir(stampRoot, root);
	return {
		mayBeStale: (filePath) =>
			unseen.some(
				(watcher) =>
					isUnderDir(filePath, watcher.root) && watcher.serves(filePath),
			) ||
			vendoredIncomplete.some(
				(watcher) =>
					isUnderDir(filePath, watcher.root) &&
					watcher.serves(filePath) &&
					isVendoredSourcePath(filePath, watcher.root),
			) ||
			outsideIncomplete.some(
				(watcher) =>
					isUnderDir(filePath, watcher.root) && watcher.serves(filePath),
			),
		diskStamp:
			stamp &&
			[...unseen, ...vendoredIncomplete, ...outsideIncomplete].some((watcher) =>
				overlapsStamp(watcher, stamp.root),
			)
				? undefined
				: stamp,
	};
}

/** The `DiskChange.sources` entry of a server config file change (#4532). */
export const CONFIG_SOURCE = "config";

/** `diffDeclarations`'s watched-files type codes, as the record names them. */
const CHANGE_TYPE = {
	1: "created",
	2: "changed",
	3: "deleted",
} as const;

/**
 * One look's record. `paths` is the population the cache refuses entries for
 * (normalized); `pathChanges` keeps the detector's own spelling for the
 * exact-URI watched-files events. An install cannot be enumerated, so a
 * look that only saw one records `paths: "unknown"`, never an empty list.
 */
function outOfBandChange(
	root: string,
	installed: boolean,
	changes: ReadonlyArray<{ filePath: string; type: number }>,
	configChanges: ReadonlyArray<{ filePath: string; type: number }>,
	/** The changes above no other root's look has sent yet (#4535). */
	unsent: ReadonlyArray<{ filePath: string; type: number }>,
	at: number,
): DiskChangeInput {
	const sources = [
		...(installed ? ["install"] : []),
		...(changes.length > 0 ? ["declarations"] : []),
		...(configChanges.length > 0 ? [CONFIG_SOURCE] : []),
	];
	const pathChanges = unsent.map((change) => ({
		filePath: change.filePath,
		type: CHANGE_TYPE[change.type as 1 | 2 | 3],
	}));
	return {
		root,
		origin: "out-of-band",
		sources,
		// A stat fingerprint, not the bytes: an `inferred` change may never by
		// itself confirm that a finding was not reproduced.
		kind: "inferred",
		// A config file changes the analysis of every file under its root, so it
		// cannot be enumerated any more than an install can: the cache refuses
		// everything scanned before it (`"unknown"`), never just the config path.
		paths:
			configChanges.length > 0
				? "unknown"
				: changes.length > 0
					? changes.map((change) => normalizeMapKey(change.filePath))
					: installed
						? "unknown"
						: [],
		...(pathChanges.length > 0 ? { pathChanges } : {}),
		at,
	};
}

function outsideWatcherKey(watcher: ClosedFileWatcher): string {
	const client = watcher as ClosedFileWatcher & {
		client?: { serverId?: string };
	};
	return `${normalizeMapKey(watcher.root)}\0${client.client?.serverId ?? ""}\0${watcher.launchedAt}`;
}

function earliestLaunchedAt(watchers: readonly ClosedFileWatcher[]): number {
	let earliest = 0;
	for (const watcher of watchers)
		if (watcher.launchedAt > 0)
			earliest =
				earliest === 0
					? watcher.launchedAt
					: Math.min(earliest, watcher.launchedAt);
	return earliest;
}

/**
 * #6637: entries a first complete look after an incomplete one announces,
 * because they were edited since the live client started. Shared by the
 * project's vendored recovery and the outside-folder recovery.
 */
function recoveryChanges(
	current: ReadonlyMap<string, string>,
	options: OutOfBandLookOptions,
	watchers: readonly ClosedFileWatcher[],
	root: string,
): Array<{ filePath: string; type: number }> {
	const startCandidate =
		options.since ??
		(options.liveClients
			? earliestOverlappingLaunch(root, options.liveClients())
			: 0);
	const clientStart =
		startCandidate > 0 ? startCandidate : earliestLaunchedAt(watchers);
	if (clientStart <= 0) return [];
	const floor = clientStart - COARSE_MTIME_SLACK_MS;
	const changes: Array<{ filePath: string; type: number }> = [];
	for (const [filePath, print] of current)
		if (fingerprintChangedAt(print) >= floor)
			changes.push({ filePath, type: 2 });
	return changes;
}

function outsideFileMap(walk: ScopeWalk): Map<string, string> {
	const map = new Map<string, string>();
	for (const [filePath, print] of walk.declarations) map.set(filePath, print);
	for (const source of walk.sources ?? [])
		if (!map.has(source.filePath))
			map.set(source.filePath, `0:${source.size}:${source.mtimeMs}`);
	return map;
}

async function lookOutsideFolder(
	root: string,
	outsideKey: string,
	realDir: string,
	covering: ReadonlyArray<readonly [ClosedFileWatcher, OutsidePlanEntry]>,
	budget: ScopeBudget,
	configOnly: boolean,
	outsideBounds: OutsideFolderBounds,
	runtime: DiskChangeRuntime | undefined,
	options: OutOfBandLookOptions,
	started: number,
): Promise<boolean> {
	const service = peekOwnedLspService<LSPService>();
	const watchers: ClosedFileWatcher[] = [];
	const seenWatchers = new Set<string>();
	for (const [watcher] of covering) {
		const id = outsideWatcherKey(watcher);
		if (seenWatchers.has(id)) continue;
		seenWatchers.add(id);
		watchers.push(watcher);
	}
	const identityKey = normalizeMapKey(realDir);
	const synthetic = watchers.map((watcher) => ({
		...watcher,
		root: identityKey,
	}));
	const walk = await walkScope(
		realDir,
		[realDir],
		synthetic,
		"outside",
		VENDORED_LOOK_MAX_DIRS,
		VENDORED_LOOK_MAX_FILES,
		VENDORED_LOOK_MAX_FILES,
		VENDORED_LOOK_MAX_FILES,
		budget,
		outsideBounds,
	);
	const prior = outsideRecords.get(outsideKey);
	const complete =
		!walk.capped &&
		walk.sources !== undefined &&
		!walk.sourcesUnreadable &&
		walk.unreadableFiles.length === 0 &&
		walk.uncertain.length === 0;
	if (!complete) {
		outsideRecords.set(outsideKey, {
			declarations: prior?.declarations,
			look: "incomplete",
			walkedAt: started,
			everIncomplete: true,
			tooLarge: walk.capped || budget.capped,
		});
		const capped = walk.capped || budget.capped;
		const effect = configOnly
			? "only the project's config names it, so a change under it is not noticed"
			: "project files served by its language server read unconfirmed, not clean";
		recordDegradationOnce({
			kind: capped
				? "lsp-outside-root-look-capped"
				: "lsp-outside-root-look-skipped",
			subject: outsideKey,
			reason: capped
				? `the outside-folder walk passed the shared ${VENDORED_LOOK_MAX_FILES}-file budget (watched files, manifests and declarations) or ${VENDORED_LOOK_MAX_DIRS}-directory budget; ${effect}`
				: `the outside folder could not be read completely (first ${walk.uncertain[0] ?? walk.unreadableFiles[0] ?? realDir}); ${effect}`,
			metadata: {
				budgetFiles: VENDORED_LOOK_MAX_FILES,
				budgetDirs: VENDORED_LOOK_MAX_DIRS,
				outsideRoot: homeRelativePath(realDir),
			},
		});
		return false;
	}
	const current = outsideFileMap(walk);
	const changes: Array<{ filePath: string; type: number }> = [];
	const configChanges: Array<{ filePath: string; type: number }> = [];
	const priorMap = prior?.declarations;
	if (priorMap === undefined) {
		const wasIncomplete =
			prior !== undefined &&
			(prior.look !== "complete" || prior.everIncomplete);
		for (const change of recoveryChanges(current, options, watchers, root)) {
			if (isOutsideConfigName(change.filePath)) configChanges.push(change);
			else if (wasIncomplete) changes.push(change);
		}
	} else {
		for (const change of diffDeclarations(priorMap, current)) {
			// Narrower watcher coverage drops a file from `current` without
			// deleting it: only an absent path is a Deleted event (#6637).
			if (change.type === 3 && !isGone(change.filePath)) continue;
			if (isOutsideConfigName(change.filePath)) configChanges.push(change);
			else changes.push(change);
		}
	}
	outsideRecords.set(outsideKey, {
		declarations: current,
		look: "complete",
		walkedAt: started,
		everIncomplete: prior?.everIncomplete ?? false,
	});
	const hasChanges = changes.length > 0 || configChanges.length > 0;
	if (hasChanges) {
		const found = [...changes, ...configChanges];
		const unsent = takeUnsent(
			found,
			(filePath) => current.get(filePath),
			service?.liveClients?.() ?? [],
		);
		const at = Date.now();
		ensureDiskChangeSubscribers();
		await publishDiskChange(
			outOfBandChange(realDir, false, changes, configChanges, unsent, at),
			runtime,
		);
	}
	if (walk.sources !== undefined && watchers.length > 0) {
		service?.sendGoneDocuments?.(identityKey);
		await service?.syncClosedFiles?.(identityKey, walk.sources, watchers);
	}
	return true;
}

async function walkOutsideFoldersForLook(
	root: string,
	watchers: readonly ClosedFileWatcher[],
	budget: ScopeBudget,
	runtime: DiskChangeRuntime | undefined,
	options: OutOfBandLookOptions,
	started: number,
	plan: OutsideLookPlan,
): Promise<OutsideLookReport> {
	const report = new Set<string>();
	if (!watchers.some(hasOutsideRegistration)) return report;
	const service = peekOwnedLspService<LSPService>();
	const { currentPlans, boundsCache } = plan;
	const boundsForRoot = () => boundsFor(boundsCache, root);
	const allWatchers = service?.closedFileWatchers?.() ?? watchers;
	const allPlans = allWatchers.map((watcher) => planWatcherOutside(watcher));
	noteOutsideBlocked(currentPlans.flatMap((plan) => plan.blocked));
	for (const plan of currentPlans) {
		if (plan.blocked.some((entry) => entry.unconfirmed))
			report.add(outsideWatcherKey(plan.watcher));
		for (const entry of plan.blocked) {
			const prior = outsideRecords.get(entry.key);
			if (prior === undefined || prior.look === "complete")
				outsideRecords.set(entry.key, {
					declarations: prior?.declarations,
					look: "incomplete",
					walkedAt: started,
					everIncomplete: true,
				});
		}
	}
	const admittedAll = allPlans.flatMap((plan) =>
		plan.admitted.map((entry) => ({ watcher: plan.watcher, entry })),
	);
	const admitsRoot = (entry: OutsidePlanEntry) =>
		judgeOutsideFolderPath(entry.realDir, boundsForRoot()).kind === "admit";
	const rootAdmitted = admittedAll.map(({ entry }) => entry).filter(admitsRoot);
	const groups = new Map<
		string,
		{
			realDir: string;
			covering: Array<readonly [ClosedFileWatcher, OutsidePlanEntry]>;
		}
	>();
	for (const plan of currentPlans)
		for (const entry of plan.admitted) {
			// A server's folder is never walked as part of a config-only one.
			const top = outermostOutsideEntry(
				entry,
				entry.configOnly
					? rootAdmitted
					: rootAdmitted.filter((other) => !other.configOnly),
			);
			const group = groups.get(top.key) ?? {
				realDir: top.realDir,
				covering: [],
			};
			group.covering.push([plan.watcher, entry]);
			groups.set(top.key, group);
		}
	// A folder shared by another live client, or nested under an admitted
	// ancestor, is walked once under the outer entry, and every client whose
	// registration covers it gets the event.
	for (const group of groups.values())
		for (const { watcher, entry } of admittedAll) {
			if (!isWithinPathShape(entry.realDir, group.realDir)) continue;
			const id = outsideWatcherKey(watcher);
			if (
				group.covering.some(([existing]) => outsideWatcherKey(existing) === id)
			)
				continue;
			group.covering.push([watcher, entry]);
		}
	const keys = [...groups.keys()].sort(compareOrdinal);
	for (const outsideKey of keys) {
		const group = groups.get(outsideKey);
		if (!group) continue;
		const configOnly = !rootAdmitted.some(
			(entry) => entry.key === outsideKey && !entry.configOnly,
		);
		// Found too large once: not walked again for the config's sake.
		if (configOnly && outsideRecords.get(outsideKey)?.tooLarge) continue;
		const complete = await runOutsideFolderLook(outsideKey, options, () =>
			lookOutsideFolder(
				root,
				outsideKey,
				group.realDir,
				group.covering,
				// Its own budget: it never takes from what a server's folders get.
				configOnly ? newScopeBudget() : budget,
				configOnly,
				boundsForRoot(),
				runtime,
				options,
				started,
			),
		);
		if (!complete && !configOnly)
			for (const [watcher, entry] of group.covering)
				if (!entry.configOnly) report.add(outsideWatcherKey(watcher));
	}
	return report;
}

async function lookOnce(
	root: string,
	key: string,
	trigger: "tool_call" | "tool_result",
	runtime: DiskChangeRuntime | undefined,
	options: OutOfBandLookOptions,
	/** The root is the home folder or above it: no declaration walk (#4905). */
	skipWalk: boolean,
): Promise<OutsideLookReport> {
	// #4532 gap 6: this pass serves every walk demand written before it
	// started, its own caller's and any joiner's, and takes them before its
	// first await (`owedWalks`). A pass with none walks under the interval rule,
	// as a lone `tool_call` or `"interval"` look does.
	const walkOwed = owedWalks.delete(key);
	const started = Date.now();
	const prior = records.get(key);
	const walkDue =
		!skipWalk &&
		(walkOwed ||
			prior === undefined ||
			started - prior.walkedAt >= declarationLookIntervalMs());
	const service = peekOwnedLspService<LSPService>();
	const watchers = (service?.closedFileWatchers?.() ?? []).filter((watcher) =>
		rootsOverlap(watcher.root, key),
	);
	let outsideReport: OutsideLookReport = new Set();
	for (const watcher of watchers)
		if (registeredOutsideRoots(watcher).some((root) => !root.configOnly))
			outsideReport.add(outsideWatcherKey(watcher));
	const installPromise = readInstallStamp(root);
	let walked: DeclarationWalk | undefined;
	if (walkDue) {
		let outsidePlan: OutsideLookPlan | undefined;
		let ownSourceRoots:
			| ReadonlyMap<ClosedFileWatcher, readonly string[]>
			| undefined;
		if (watchers.some(hasOutsideRegistration)) {
			outsidePlan = planCurrentOutsideWatchers(root, watchers);
			const rootKey = normalizeMapKey(root);
			const sourceRoots = new Map<ClosedFileWatcher, string[]>();
			for (const plan of outsidePlan.currentPlans) {
				const roots: string[] = [];
				for (const entry of plan.inside) {
					const realDir = normalizeMapKey(entry.realDir);
					if (ownWalkReaches(rootKey, realDir)) roots.push(realDir);
					else
						plan.blocked.push({
							registeredDir: entry.registeredDir,
							key: entry.key,
							kind: "skipped",
							unconfirmed: false,
							reason: "inside the project and not read by its own walk",
						});
				}
				if (roots.length > 0) sourceRoots.set(plan.watcher, roots);
			}
			ownSourceRoots = sourceRoots;
		}
		const ownWalk = await walkOwnDeclarations(root, watchers, ownSourceRoots);
		if (ownWalk) {
			// #6637: outside folders are walked before vendor/ so a large vendor
			// tree cannot starve a sibling dependency folder.
			if (outsidePlan)
				outsideReport = await walkOutsideFoldersForLook(
					root,
					watchers,
					ownWalk.budget,
					runtime,
					options,
					started,
					outsidePlan,
				);
			const vendored = await walkVendoredDeclarations(
				root,
				ownWalk.own.vendoredRoots,
				watchers,
				ownWalk.budget,
			);
			walked = { own: ownWalk.own, vendored, budget: ownWalk.budget };
		}
	}
	const install = await installPromise;
	const observed = walkDue ? walked : undefined;
	const ownObserved = observed?.own;
	const vendorObserved = observed?.vendored;
	// #4596: a file under a directory this walk could not read — or one it
	// listed and could not stat — keeps the fingerprint the previous walk gave
	// it. The diff then cannot call it deleted, and a real change there is
	// reported by the first walk that can read it again: deferred, never
	// invented and never lost.
	const carry = carryUnreadable(
		ownObserved?.declarations,
		prior?.declarations,
		ownObserved,
		DECLARATION_WALK_MAX_FILES,
	);
	// #4603 F5: when the carried set does not fit the walk's own file cap, the
	// walk is incomplete. Keep the previous map whole (it is at or below the cap
	// by induction) so the stored snapshot can never grow past the cap and the
	// diff cannot read a carried file as deleted.
	const incomplete = carry.dropped > 0;
	const declarations = incomplete
		? prior?.declarations
		: (ownObserved?.declarations ?? prior?.declarations);
	// #6637: the vendored-source baseline survives an over-budget or unreadable
	// vendored look whole, so unchanged files never read as deleted or created.
	const priorVendor = prior?.vendoredDeclarations;
	let vendoredDeclarations = priorVendor;
	let vendorCanDiff = false;
	const vendoredRecoveryChanges: Array<{ filePath: string; type: number }> = [];
	let vendorCarry = { carried: 0, dropped: 0 };
	let vendorCarryDropped = false;
	let vendoredLook: RootRecord["vendoredLook"] =
		prior?.vendoredLook ?? "incomplete";
	if (walkDue && observed && vendorObserved) {
		const ownUncertain = ownObserved?.uncertain ?? [];
		const vendorCarryWalk = {
			// An own folder that failed with a reason other than absence may hide a
			// vendored root the vendor pass never discovered: carry its old
			// fingerprints and mark the look incomplete. Absence is a real deletion.
			unreadable: [...vendorObserved.uncertain, ...ownUncertain],
			unreadableFiles: vendorObserved.unreadableFiles,
		};
		if (priorVendor !== undefined) {
			vendorCarry = carryUnreadable(
				vendorObserved.declarations,
				priorVendor,
				vendorCarryWalk,
				VENDORED_LOOK_MAX_FILES,
			);
			if (vendorCarry.dropped > 0) {
				vendoredDeclarations = priorVendor;
				vendorCarryDropped = true;
			} else {
				vendoredDeclarations = vendorObserved.declarations;
				vendorCanDiff = true;
			}
		}
		const complete =
			ownUncertain.length === 0 &&
			vendorObserved.sources !== undefined &&
			!vendorObserved.sourcesUnreadable &&
			vendorObserved.unreadableFiles.length === 0 &&
			vendorObserved.uncertain.length === 0 &&
			!vendorCarryDropped;
		if (priorVendor === undefined) {
			// First complete vendored read is a baseline, not a batch of Created;
			// an incomplete first read establishes no baseline at all. When an
			// earlier look was incomplete, the completed look is the recovery:
			// compare with the client's start time and announce entries edited
			// since then, as a successful first look announces fresh configs.
			vendoredDeclarations = complete ? vendorObserved.declarations : undefined;
			if (complete && prior !== undefined && prior.vendoredLook !== "complete")
				vendoredRecoveryChanges.push(
					...recoveryChanges(
						vendorObserved.declarations,
						options,
						watchers,
						root,
					),
				);
		}
		vendoredLook = complete ? "complete" : "incomplete";
	} else if (walkDue) {
		vendoredLook = "incomplete";
	}
	records.set(key, {
		stamp: install.stamp,
		// An unlistable root keeps the previous baseline: reading it as "no
		// config files" would publish every one as created on the next look.
		configs: install.configs ?? prior?.configs,
		declarations,
		vendoredDeclarations,
		walkedAt: walkDue && !incomplete ? started : (prior?.walkedAt ?? started),
		sourcesSeen: walkDue
			? ownObserved !== undefined &&
				ownObserved.sources !== undefined &&
				!ownObserved.sourcesUnreadable
			: (prior?.sourcesSeen ?? false),
		vendoredLook,
	});
	if (
		walkDue &&
		((observed !== undefined && vendorObserved === undefined) ||
			vendorCarryDropped)
	)
		recordDegradationOnce({
			kind: "lsp-vendored-look-capped",
			subject: key,
			reason: `the vendored-source walk passed its ${VENDORED_LOOK_MAX_FILES}-file watch budget (watched files, manifests and declarations) or ${VENDORED_LOOK_MAX_DIRS}-directory budget; project files importing vendored code still read confirmed, while its vendored files read unconfirmed, not clean and the project's own files are still looked at`,
			metadata: {
				budgetFiles: VENDORED_LOOK_MAX_FILES,
				budgetDirs: VENDORED_LOOK_MAX_DIRS,
			},
		});
	if (walkDue && watchers.length > 0 && !ownObserved?.sources)
		recordDegradationOnce({
			kind: "lsp-source-look-capped",
			subject: key,
			reason: `the look for source files another program changed passed ${DECLARATION_WALK_MAX_DIRS} directories or ${SOURCE_WALK_MAX_FILES} files; such a change under this root may reach no language server, so its files read unconfirmed, not clean`,
		});
	if (walkDue && observed === undefined)
		recordDegradationOnce({
			kind: "lsp-declaration-look-capped",
			subject: key,
			reason: `the declaration-file walk passed ${DECLARATION_WALK_MAX_DIRS} directories or ${DECLARATION_WALK_MAX_FILES} files; declaration files created, edited or deleted outside pi-lens under this root reach no language server and no diagnostics-cache entry is refused for them`,
		});
	const unreadable = [
		...(ownObserved?.unreadable ?? []),
		...(vendorObserved?.unreadable ?? []),
	];
	const unreadableFiles = [
		...(ownObserved?.unreadableFiles ?? []),
		...(vendorObserved?.unreadableFiles ?? []),
	];
	const carriedCount = carry.carried + vendorCarry.carried;
	const droppedCount = carry.dropped + vendorCarry.dropped;
	if (observed && (unreadable.length > 0 || unreadableFiles.length > 0)) {
		const firstUnreadable = unreadable[0] ?? unreadableFiles[0];
		incrementDegradationCount({
			kind: "lsp-declaration-walk-unreadable",
			subject: key,
			reason: `${carry.dropped > 0 ? `${carry.dropped} declaration file(s) could not be carried past the ${DECLARATION_WALK_MAX_FILES}-file cap, so the previous walk's map stands; ` : vendorCarryDropped ? `${vendorCarry.dropped} vendored declaration file(s) could not be carried past the ${VENDORED_LOOK_MAX_FILES}-file budget, so the previous vendored map stands; ` : ""}${unreadable.length} unreadable dir(s) and ${unreadableFiles.length} unreadable file(s) under this root, first \`${firstUnreadable}\`; ${carriedCount} declaration file(s) kept their previous fingerprint, so a change there is not read as a deletion`,
			metadata: {
				unreadableDirs: unreadable.length,
				firstUnreadableDir: unreadable[0],
				unreadableFiles: unreadableFiles.length,
				firstUnreadableFile: unreadableFiles[0],
				heldBackDeclarations: carriedCount,
				carriedDropped: droppedCount,
			},
		});
	}
	// #4532: a root's FIRST look normally records and changes nothing (#4476).
	// When the caller names the epoch of the live server rooted here, an install
	// fresher than that epoch IS the change the server missed — the worktree
	// whose `node_modules` symlink appeared after its server spawned — so the
	// first look publishes it. Without `since`, this is unchanged behaviour.
	const installed =
		prior === undefined
			? firstLookSawInstall(install, options.since)
			: install.stamp !== prior.stamp;
	// #5501 r3: a config file takes the same test, and goes out as Changed (its
	// birth is not knowable from one look). #5501: a caller that names no
	// `since` but hands the live clients names their epoch for configs only.
	const observedDeclarations = observed
		? new Map([
				...observed.own.declarations,
				...(observed.vendored?.declarations ?? []),
			])
		: undefined;
	const firstLookConfigs =
		prior === undefined
			? firstLookFreshConfigs(
					root,
					install.configs,
					observedDeclarations,
					options.since ??
						(options.liveClients
							? earliestOverlappingLaunch(root, options.liveClients())
							: undefined),
				)
			: [];
	// After this look's own publish: an install restarts servers, and the events
	// a declaration change sends bring its files' records up to date.
	const syncFiles =
		observed === undefined || observed.own.sources === undefined
			? undefined
			: observed.vendored === undefined
				? observed.own.sources
				: [...observed.own.sources, ...(observed.vendored.sources ?? [])];
	const syncSources = async () => {
		service?.sendGoneDocuments?.(key);
		if (service && syncFiles && watchers.length > 0)
			await service.syncClosedFiles(key, syncFiles, watchers);
	};
	if (prior === undefined && !installed && firstLookConfigs.length === 0)
		return syncSources().then(() => outsideReport);
	// An incomplete walk (`incomplete`) leaves the record's own map in place, so
	// there is nothing to diff this round; an over-budget or unreadable vendored
	// look offers no vendored diff either.
	const walkChanges = [
		...(walkDue && !incomplete && declarations && prior?.declarations
			? diffDeclarations(prior.declarations, declarations)
			: []),
		...(walkDue && vendorCanDiff && vendoredDeclarations && priorVendor
			? diffDeclarations(priorVendor, vendoredDeclarations)
			: []),
		...(walkDue ? vendoredRecoveryChanges : []),
	];
	// A member manifest is a config change, not a declaration one: it refuses the
	// cache for the whole root and names no declaration path.
	const changes: Array<{ filePath: string; type: number }> = [];
	const configChanges = [
		...(install.configs && prior?.configs
			? diffServerConfigs(root, prior.configs, install.configs)
			: []),
		...firstLookConfigs,
	];
	for (const change of walkChanges)
		(isBelowRootConfig(change.filePath) ? configChanges : changes).push(change);
	if (!installed && changes.length === 0 && configChanges.length === 0)
		return syncSources().then(() => outsideReport);
	const at = Date.now();
	// I1: the per-root record is committed above, before any consumer runs.
	ensureDiskChangeSubscribers();
	const found = [...changes, ...configChanges];
	const unsent = takeUnsent(
		found,
		(filePath) =>
			declarations?.get(filePath) ??
			vendoredDeclarations?.get(filePath) ??
			install.configs?.get(basename(filePath)),
		service?.liveClients?.() ?? [],
	);
	const { results, failedSubscribers } = await publishDiskChange(
		outOfBandChange(root, installed, changes, configChanges, unsent, at),
		runtime,
	);
	await syncSources();
	// The restart count belongs to the LSP subscriber's own answer; the row
	// keeps reporting it rather than the publisher growing a special case.
	//
	// A consumer that threw is not a consumer that restarted nothing: it never
	// got as far as the look, and `-1` is the same "never answered" the other
	// rows use for `changed`, `held` and `targets` (review round 3, p3-1). The
	// publisher already recorded `disk-change-subscriber-failed` for it.
	const restarted = failedSubscribers.has(LSP_CONSUMER)
		? -1
		: ((results.get(LSP_CONSUMER) as { restarted?: number } | undefined)
				?.restarted ?? 0);
	const count = (type: number) =>
		changes.reduce((n, change) => n + (change.type === type ? 1 : 0), 0);
	logLatency({
		type: "phase",
		phase: "lsp_out_of_band_change",
		filePath: root,
		durationMs: Date.now() - started,
		result: [
			...(installed ? ["install"] : []),
			...(changes.length > 0 ? ["declarations"] : []),
			...(configChanges.length > 0 ? [CONFIG_SOURCE] : []),
		].join("+"),
		metadata: {
			trigger,
			restarted,
			// Which look produced this row: the root's FIRST look (no record yet,
			// so only a live-client epoch can make it publish: `since`, #4532, or
			// `liveClients` for configs, #5501)
			// or a later look compared against the recorded stamp. Both the
			// session-cwd root and a live client's root write the same record,
			// so this names the look, not the caller.
			scope: prior === undefined ? "first-look" : "recorded",
			// #4532 gap 6: the walk served a demand this row's own trigger did not
			// make: a bash result that joined this flight (`owedWalks`).
			joinedWalk: walkOwed && !demandsWalk(trigger, options.walk),
			created: count(1),
			changed: count(2),
			deleted: count(3),
			// #4535: found here, and already sent by the look at another root.
			sentByOtherRoot: found.length - unsent.length,
			// The server config files this look forwarded (#4532), by path from the
			// root: a member manifest below it (#5501 r3) is told apart by its
			// directory.
			configs: configChanges.map(
				(change) =>
					`${CHANGE_TYPE[change.type as 1 | 2 | 3]}:${toPosix(path.relative(root, change.filePath))}`,
			),
		},
	});
	return outsideReport;
}

/** The `source` of a {@link publishGoneBlockedFiles} publish. */
export const GONE_BLOCKED_FILE_SOURCE = "blocked-file-gone";

const goneBlockedLooks = createSingleFlight<void>();

/**
 * #6746: a blocked file that is missing, and that no agent delete or HEAD move
 * accounted for, is a disk change like any other: publish it, with what git
 * lists as new or changed, so the `moved-records` subscriber carries its blocker
 * and marks its importers. The ledger is what notices; nothing is watched.
 *
 * Runs at a `tool_call`, never at a bash `tool_result`: there the command's own
 * delete is still unpublished and would read as another program's. Git is asked
 * only while a record waits, once per checkout, and one `git status` bounds the
 * cost. Tool calls in parallel share one look; a file that goes missing during
 * it waits for the next one.
 */
export function publishGoneBlockedFiles(
	projectRoot: string,
	runtime: DiskChangeRuntime,
): Promise<void> {
	return goneBlockedLooks.run(
		`${normalizeMapKey(projectRoot)}:${runtime.sessionGeneration ?? 0}`,
		async () => {
			const byCheckout = new Map<string | undefined, InlineBlockerRecord[]>();
			for (const blocker of runtime.blockers?.unaskedMissingBlockers() ?? []) {
				const checkout = resolveGitCheckout(
					dirname(blocker.filePath),
				)?.spelledRoot;
				const group = byCheckout.get(checkout);
				if (group) group.push(blocker);
				else byCheckout.set(checkout, [blocker]);
			}
			await Promise.all(
				[...byCheckout].map(([checkout, blockers]) =>
					publishGoneFrom(checkout, blockers, projectRoot, runtime),
				),
			);
		},
	);
}

async function publishGoneFrom(
	checkout: string | undefined,
	blockers: readonly InlineBlockerRecord[],
	projectRoot: string,
	runtime: DiskChangeRuntime,
): Promise<void> {
	const started = Date.now();
	const arrivals = checkout ? await listGitArrivals(checkout) : undefined;
	if (!arrivals)
		for (const { filePath } of blockers)
			recordDegradationOnce({
				kind: "gone-blocker-unplaced",
				subject: normalizeMapKey(filePath),
				reason: checkout
					? "a file with a blocker left the disk and git status could not be read, so whether it was moved is not known; the commit gate says so once"
					: "a file with a blocker left the disk outside a git checkout, so whether it was moved is not known",
			});
	const gone = blockers.map(({ filePath }) => filePath);
	const arrived = arrivals?.changed ?? [];
	const movedTo = movedToAmong(arrived, gone);
	const destinations = new Set(
		blockers.flatMap((blocker) => movedTo(blocker) ?? []),
	);
	const unchecked = uncheckedAmong(arrivals?.created ?? []);
	// The project's own root resolves its aliases; a checkout nested in it, or
	// one outside it, is a tree of its own.
	const root =
		checkout === undefined || isUnderDir(projectRoot, checkout)
			? projectRoot
			: checkout;
	ensureDiskChangeSubscribers();
	await publishDiskChange(
		{
			root,
			origin: "out-of-band",
			sources: [GONE_BLOCKED_FILE_SOURCE],
			paths: [...gone, ...destinations],
			pathChanges: [
				...gone.map((filePath) => ({ filePath, type: "deleted" as const })),
				...[...destinations].map((filePath) => ({
					filePath,
					type: "created" as const,
				})),
			],
			records: {
				ledger: runtime.blockers,
				gone: gone.map((filePath) => ({ filePath, files: [filePath] })),
				arrived: [...destinations],
				uncarried: (blocked) => {
					// Nothing can be committed outside a checkout.
					if (!checkout) return "deleted";
					if (!arrivals) return "unknown";
					const files = unchecked(blocked);
					return files.length > 0 ? { unchecked: files } : "deleted";
				},
			},
		},
		isSessionBookkeepingRoot(root, projectRoot) ? runtime : undefined,
	);
	logLatency({
		type: "phase",
		phase: "blocked_file_gone",
		filePath: root,
		durationMs: Date.now() - started,
		result: arrivals
			? `moved:${destinations.size}`
			: checkout
				? "git-failed"
				: "no-checkout",
		metadata: { gone: gone.length, listed: arrived.length },
	});
}
