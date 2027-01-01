/**
 * #6547: one value that names every file a language server may have read for
 * a project, so a stored answer can be tied to the disk it was computed from.
 *
 * The diagnostics cache used to check the files an answer names as direct
 * imports. A module deleted behind a re-export, a new file that shadows one, a
 * changed `tsconfig.json`: none is a direct import, so the entry stayed clean.
 * The stamp asks no language what depends on what. Any file that appears,
 * changes or goes away changes it.
 *
 * It fails closed: a walk that cannot see the whole tree answers `undefined`,
 * and no entry is replayed on `undefined`.
 *
 * Every directory counts unless a list below names it with its reason, so one
 * nobody thought of costs a repeated check and never a wrong clean.
 *
 * Not in it, so a change there does not show: the listed directories, a package
 * under `node_modules` or in a Python venv edited by hand (an install does
 * show), and every file outside the project root, such as a `tsconfig.json` one
 * folder above it. Nor is pi-lens' own data directory, which every check writes.
 */
import { createHash } from "node:crypto";
import {
	type Dirent,
	existsSync,
	promises as fsp,
	readdirSync,
	statSync,
} from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { recordDegradationOnce } from "./degradation-ledger.js";
import { getProjectDataDir } from "./file-utils.js";
import {
	findNearestContaining,
	isAtOrAboveHomeDir,
	normalizeMapKey,
	realpathOrResolve,
} from "./path-utils.js";
import { PROJECT_VENV_DIR_NAMES } from "./python-environment.js";
import { compareOrdinal } from "./string-utils.js";

export interface ProjectDiskStamp {
	/** The walked root, as a map key. The stamp says nothing of files outside. */
	root: string;
	digest: string;
	/**
	 * Every directory the walk read whole, with all those above it up to the
	 * root, as map keys. The walk writes it, so it cannot name one it skipped.
	 */
	folders: ReadonlySet<string>;
}

/**
 * Whether the stamp speaks for `key`, a map key: a file in a directory the walk
 * did not read whole has neighbours that could change unseen.
 */
export function stampCovers(stamp: ProjectDiskStamp, key: string): boolean {
	return stamp.folders.has(path.posix.dirname(key));
}

/** Files one stamp reads before it gives up: about 150 ms of stats. */
const STAMP_MAX_FILES = 50_000;
const STAMP_MAX_DIRS = 16_384;
const STAMP_CONCURRENCY = 16;

/**
 * Directories that are not walked. A name is here for one of two reasons:
 * nothing a language server reads is in it, or the check itself writes to it,
 * so that no answer would ever be replayed. Generated code is not a reason:
 * `.nuxt`, `.svelte-kit`, `.next` and `coverage` hold files a project includes.
 */
const TOOL_ONLY_DIRS: ReadonlySet<string> = new Set([
	// Version control: its own objects and locks, written by a mere `git status`.
	".git",
	".hg",
	".svn",
	".jj",
	// Agent state: transcripts, caches and whole worktrees of the same project.
	".pi-lens",
	".pi",
	".omp",
	".claude",
	".codex",
	".agents",
	".worktrees",
	// Caches written by the linters, type checkers and test runners a check runs.
	"__pycache__",
	".ruff_cache",
	".mypy_cache",
	".pytest_cache",
	".tox",
	// Build caches: blobs keyed by hash, never a source file.
	".cache",
	".turbo",
	".parcel-cache",
	".gradle",
	// Package stores: `node_modules` or `.pnp.cjs` says what is installed.
	".yarn",
	".pnpm-store",
]);

/**
 * Cargo and Maven output, by the manifest beside it; without one it is a source
 * folder of that name. rust-analyzer's own check writes there on every run, so
 * generated sources in it are a residual: a change to them does not show.
 */
const BUILD_OUTPUT_DIR = "target";
const BUILD_OUTPUT_MANIFESTS = ["Cargo.toml", "pom.xml"];

/**
 * The same as `TOOL_ONLY_DIRS`, inside `node_modules`. Every other dot
 * directory there counts: a generator writes `.prisma/client`, and no install
 * marker says so. The stamp only makes the check ask again: tsserver ignores
 * changes under `node_modules/.`, so a running one answers from the old file.
 */
const TOOL_ONLY_MODULE_DIRS: ReadonlySet<string> = new Set([
	// Links to the packages' programs.
	".bin",
	// Caches of the build tools.
	".cache",
	".vite",
	".vite-temp",
	".vitest",
	// Packages the installer moved aside.
	".ignored",
]);

/** The files a package manager rewrites under `node_modules` when it installs. */
export const INSTALL_MARKERS = [
	".package-lock.json",
	".modules.yaml",
	".yarn-state.yml",
	".yarn-integrity",
];

/**
 * The repository around `cwd`, since a package of a monorepo imports its
 * siblings; `cwd` itself outside a repository. By its real path, as a map key
 * names a file. `undefined` at or above the home folder, which no look walks
 * (#4905).
 */
function stampRoot(cwd: string): string | undefined {
	const home = realpathOrResolve(os.homedir());
	const walkable = (dir: string) =>
		!isAtOrAboveHomeDir(realpathOrResolve(dir), home);
	const repository = findNearestContaining(cwd, [".git"]);
	if (repository !== undefined && walkable(repository)) return repository;
	return walkable(cwd) ? realpathOrResolve(cwd) : undefined;
}

/**
 * `ctimeMs` is in it because a program can set a file's mtime back and cannot
 * set its ctime. Throws for anything but absence, which reads as `-`.
 */
export function printOf(filePath: string): string {
	const stat = statSync(filePath, { throwIfNoEntry: false });
	if (!stat) return "-";
	return `${stat.ino}:${stat.size}:${stat.mtimeMs}:${stat.ctimeMs}`;
}

/** A venv's `site-packages` directories, whose own stat an install changes. */
function sitePackagesOf(venv: string): string[] {
	const lib = path.join(venv, "lib");
	const interpreters = existsSync(lib) ? readdirSync(lib) : [];
	return ["Lib", ...interpreters.map((it) => path.join("lib", it))].map((dir) =>
		path.join(venv, dir, "site-packages"),
	);
}

/**
 * The walk's directories with an unbroken chain of them up to the root. One
 * reached only through a link, or below a `node_modules`, has folders around it
 * that were not read. `walked` holds real paths, each parent before its
 * children, so a separator swap makes them map keys with no disk access.
 */
function foldersReadWhole(
	root: string,
	walked: readonly string[],
	moduleDirs: ReadonlySet<string>,
): Set<string> {
	const keyOf = (dir: string) => dir.split(path.sep).join("/");
	const whole = new Set([keyOf(root)]);
	for (const dir of walked)
		if (!moduleDirs.has(dir) && whole.has(keyOf(path.dirname(dir))))
			whole.add(keyOf(dir));
	return whole;
}

const isAbsence = (err: unknown): boolean =>
	["ENOENT", "ENOTDIR"].includes((err as NodeJS.ErrnoException)?.code ?? "");

/** Read the stamp of the project `cwd` is in, or `undefined` when unknown. */
export async function readProjectDiskStamp(
	cwd: string,
): Promise<ProjectDiskStamp | undefined> {
	const root = stampRoot(cwd);
	const unknown = (reason: string): undefined => {
		recordDegradationOnce({
			kind: "lsp-project-stamp-unknown",
			subject: normalizeMapKey(root ?? cwd),
			reason: `${reason}; no stored diagnostics are replayed for this project, so each full check asks its language servers again`,
		});
		return undefined;
	};
	if (root === undefined)
		return unknown("the project root is the home folder or above it");
	const ownData = realpathOrResolve(getProjectDataDir(cwd));
	const parts: string[] = [];
	const queue = [root];
	const linked = new Set<string>();
	// Directories whose packages an install marker covers.
	const moduleDirs = new Set<string>();
	let next = 0;
	let failure: string | undefined;
	const add = (at: string, print: string) => void parts.push(`${at}\0${print}`);
	/** `node_modules`: its markers, and what the walk will read in it. */
	const addModules = (at: string): void => {
		for (const marker of ["", ...INSTALL_MARKERS])
			add(`${at}/${marker}`, printOf(path.join(at, marker)));
		moduleDirs.add(at);
		queue.push(at);
	};
	const addDirectory = (at: string, name: string, link: boolean): void => {
		if (TOOL_ONLY_DIRS.has(name)) return;
		if (name === "node_modules") return addModules(at);
		if (
			name === BUILD_OUTPUT_DIR &&
			BUILD_OUTPUT_MANIFESTS.some((it) =>
				existsSync(path.join(path.dirname(at), it)),
			)
		)
			return;
		if (
			PROJECT_VENV_DIR_NAMES.includes(name) &&
			existsSync(path.join(at, "pyvenv.cfg"))
		) {
			for (const packages of sitePackagesOf(at))
				add(packages, printOf(packages));
			return;
		}
		if (!link) return void queue.push(at);
		// Walked once and by its real path, or a link to a parent never ends and
		// the names depend on which link was read first.
		const real = realpathOrResolve(at);
		add(at, real);
		if (!linked.has(real)) queue.push(real);
		linked.add(real);
	};
	const addEntry = (dir: string, entry: Dirent): void => {
		const { name } = entry;
		const at = dir.endsWith(path.sep) ? dir + name : dir + path.sep + name;
		if (at === ownData) return;
		// pnpm's `.pnpm` is walked like any other: a package in it sits in a
		// `node_modules` of its own, which lands here again.
		if (
			moduleDirs.has(dir) &&
			(!name.startsWith(".") || TOOL_ONLY_MODULE_DIRS.has(name))
		)
			return;
		if (entry.isFile()) {
			add(at, printOf(at));
			return;
		}
		const link = entry.isSymbolicLink();
		if (
			entry.isDirectory() ||
			(link && statSync(at, { throwIfNoEntry: false })?.isDirectory())
		)
			addDirectory(at, name, link);
		else if (link) add(at, printOf(at));
	};
	const worker = async (): Promise<void> => {
		while (failure === undefined && next < queue.length) {
			const dir = queue[next++] as string;
			try {
				for (const entry of await fsp.readdir(dir, { withFileTypes: true })) {
					if (failure !== undefined) return;
					addEntry(dir, entry);
					// Per entry, since one directory can hold more than the cap.
					if (queue.length > STAMP_MAX_DIRS || parts.length > STAMP_MAX_FILES)
						failure = `the project has more than ${STAMP_MAX_DIRS} directories or ${STAMP_MAX_FILES} files`;
				}
			} catch (err) {
				// none: a directory gone since its parent was listed is a change, and
				// the missing files say so. Any other failure is recorded once, below.
				if (!isAbsence(err) || dir === root)
					failure = `\`${dir}\` could not be read (${(err as NodeJS.ErrnoException)?.code ?? String(err)})`;
			}
		}
	};
	// The queue grows while workers drain it, so re-arm until it is empty.
	while (failure === undefined && next < queue.length)
		await Promise.all(Array.from({ length: STAMP_CONCURRENCY }, worker));
	if (failure !== undefined) return unknown(failure);
	const hash = createHash("sha256");
	hash.update(parts.sort(compareOrdinal).join("\n"));
	return {
		root: normalizeMapKey(root),
		digest: hash.digest("hex"),
		folders: foldersReadWhole(root, queue, moduleDirs),
	};
}
