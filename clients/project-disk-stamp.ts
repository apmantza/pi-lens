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
 * Not in it, so a change there does not show: a file edited by hand inside
 * `node_modules` or a Python venv (an install does show), files outside the project
 * root, and the directories only tools write (`target`, `.cache`, ...). Nor is
 * pi-lens' own data directory, which every check writes.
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
import { getProjectDataDir, isExcludedDirName } from "./file-utils.js";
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
}

/** Files one stamp reads before it gives up: about 150 ms of stats. */
const STAMP_MAX_FILES = 50_000;
const STAMP_MAX_DIRS = 16_384;
const STAMP_CONCURRENCY = 16;

/**
 * Directories the scanners skip as noise but an import can name: build output
 * another package's declarations come from, and vendored source.
 */
const IMPORTABLE_EXCLUDED_DIRS: ReadonlySet<string> = new Set([
	"dist",
	"build",
	"out",
	"vendor",
	"vendors",
	"third_party",
	"third-party",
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
 * siblings; `cwd` itself outside a repository. `undefined` at or above the
 * home folder, which no look walks (#4905).
 */
function stampRoot(cwd: string): string | undefined {
	const home = realpathOrResolve(os.homedir());
	const walkable = (dir: string) =>
		!isAtOrAboveHomeDir(realpathOrResolve(dir), home);
	const repository = findNearestContaining(cwd, [".git"]);
	if (repository !== undefined && walkable(repository)) return repository;
	return walkable(cwd) ? path.resolve(cwd) : undefined;
}

/**
 * `ctimeMs` is in it because a program can set a file's mtime back and cannot
 * set its ctime. Throws for anything but absence, which reads as `-`.
 */
function printOf(filePath: string): string {
	const stat = statSync(filePath, { throwIfNoEntry: false });
	if (!stat) return "-";
	return [stat.ino, stat.size, stat.mtimeMs, stat.ctimeMs].join(":");
}

/** A venv's `site-packages` directories, whose own stat an install changes. */
function sitePackagesOf(venv: string): string[] {
	const lib = path.join(venv, "lib");
	const interpreters = existsSync(lib) ? readdirSync(lib) : [];
	return ["Lib", ...interpreters.map((it) => path.join("lib", it))].map((dir) =>
		path.join(venv, dir, "site-packages"),
	);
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
	const ownData = path.resolve(getProjectDataDir(cwd));
	const parts: string[] = [];
	const queue = [root];
	const linked = new Set<string>();
	let next = 0;
	let failure: string | undefined;
	const add = (at: string, print: string) => parts.push(`${at}\0${print}`);
	const addEntry = (dir: string, entry: Dirent): void => {
		const at = path.join(dir, entry.name);
		if (at === ownData) return;
		let directory = entry.isDirectory();
		if (entry.isSymbolicLink()) {
			const target = statSync(at, { throwIfNoEntry: false });
			directory = target?.isDirectory() === true;
			if (directory && !isExcludedDirName(entry.name)) {
				// Walked once and by its real path, or a link to a parent never ends
				// and the names depend on which link was read first.
				const real = realpathOrResolve(at);
				add(at, real);
				if (!linked.has(real)) queue.push(real);
				linked.add(real);
				return;
			}
		} else if (!directory && !entry.isFile()) return;
		if (!directory) {
			add(at, printOf(at));
		} else if (entry.name === "node_modules") {
			for (const marker of ["", ...INSTALL_MARKERS])
				add(`${at}/${marker}`, printOf(path.join(at, marker)));
		} else if (PROJECT_VENV_DIR_NAMES.includes(entry.name)) {
			for (const packages of sitePackagesOf(at))
				add(packages, printOf(packages));
		} else if (
			!isExcludedDirName(entry.name) ||
			IMPORTABLE_EXCLUDED_DIRS.has(entry.name.toLowerCase())
		) {
			queue.push(at);
		}
	};
	const worker = async (): Promise<void> => {
		while (failure === undefined && next < queue.length) {
			const dir = queue[next++] as string;
			try {
				for (const entry of await fsp.readdir(dir, { withFileTypes: true }))
					addEntry(dir, entry);
			} catch (err) {
				// none: a directory gone since its parent was listed is a change, and
				// the missing files say so. Any other failure is recorded once, below.
				if (!isAbsence(err) || dir === root)
					failure = `\`${dir}\` could not be read (${(err as NodeJS.ErrnoException)?.code ?? String(err)})`;
			}
			if (next > STAMP_MAX_DIRS || parts.length > STAMP_MAX_FILES)
				failure = `the project has more than ${STAMP_MAX_DIRS} directories or ${STAMP_MAX_FILES} files`;
		}
	};
	// The queue grows while workers drain it, so re-arm until it is empty.
	while (failure === undefined && next < queue.length)
		await Promise.all(Array.from({ length: STAMP_CONCURRENCY }, worker));
	if (failure !== undefined) return unknown(failure);
	return {
		root: normalizeMapKey(root),
		digest: createHash("sha256")
			.update(parts.sort(compareOrdinal).join("\n"))
			.digest("hex"),
	};
}
