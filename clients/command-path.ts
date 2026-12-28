/**
 * Walk PATH for a command and return the file the spawn would run (#5119).
 * No spawn: ~μs per candidate vs ~50ms for which/where.
 */
import { statSync } from "node:fs";
import * as path from "node:path";
import {
	isUntrustedProjectPath,
	recordProjectCommandRefusal,
} from "./session-repository.js";
import { resolveWindowsCommandForEnvironment } from "./safe-spawn.js";

/**
 * Whether `candidate` is a real file with non-zero size (a broken symlink
 * stats as missing or empty) and is not refused as an untrusted project file.
 */
function commandFileAt(candidate: string): boolean {
	try {
		const stat = statSync(candidate);
		if (!stat.isFile() || stat.size === 0) return false;
	} catch {
		// none: ENOENT or permission denied means this candidate is not the
		// command's file; the walk goes on and ends in null when none is
		return false;
	}
	// #4530: a candidate that is the session repository's bytes (a project
	// PATH entry, a relative one, or a global link into the project) is no
	// answer until pi trusts the project: the installer would otherwise report
	// a project binary as an installed tool.
	if (isUntrustedProjectPath(candidate)) {
		recordProjectCommandRefusal(candidate);
		return false;
	}
	return true;
}

function walkPath(command: string): string | null {
	const pathEnv =
		process.env.PATH || process.env.Path || process.env.path || "";
	for (const dir of pathEnv.split(path.delimiter)) {
		if (!dir) continue;
		// #4530: joined as text on POSIX, as the kernel joins it, so a
		// `link/..` entry is read where the spawn would find it; Win32 folds
		// `..` lexically itself.
		const candidate = `${dir}${path.sep}${command}`;
		if (commandFileAt(candidate)) return candidate;
	}
	return null;
}

/**
 * The exact PATH entry named `command`, with no Windows suffix completion:
 * the extensionless package anchor a Windows launcher may resolve away from.
 */
export function findExactCommandOnPath(command: string): string | null {
	return walkPath(command);
}

/**
 * The first PATH candidate that is a real file with non-zero size, or null.
 * The installer's boolean `isCommandAvailable` and the markdownlint API loader
 * both answer from here. On Windows the file a bare name resolves to is
 * safe-spawn's own PATHEXT lookup (`resolveWindowsCommandForEnvironment`), so
 * the file checked is the file the launch starts (#6670).
 */
export function findCommandOnPath(
	command: string,
	isWindows: boolean,
): string | null {
	if (!isWindows) return walkPath(command);
	const resolved = resolveWindowsCommandForEnvironment(
		command,
		undefined,
		process.env,
	)?.resolvedPath;
	if (!resolved || !commandFileAt(resolved)) return null;
	return resolved;
}
