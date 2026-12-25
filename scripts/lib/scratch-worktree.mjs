import { execFileSync, spawn } from "node:child_process";
import {
	lstatSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	rmSync,
	unlinkSync,
} from "node:fs";
import { constants as osConstants } from "node:os";
import { join } from "node:path";
import { gitExecFileSync } from "./git-fixture-env.mjs";
import {
	ownerAlive,
	SCRATCH_DIR_ROOT,
	sweepScratchDirs,
} from "./scratch-dir.mjs";

/**
 * The detached-tree seam red-on-base and prove-diff share: cut a tree at a
 * commit under a claimed scratch directory, run children in their own process
 * groups, and take the tree down on every exit path. Extracted from
 * red-on-base so a second caller did not copy it (#5854).
 */

function git(args, cwd) {
	return gitExecFileSync(args, { cwd, encoding: "utf8", stdio: "pipe" });
}

/** Thrown out of a run once SIGINT or SIGTERM reached the tool. */
export class Interrupted extends Error {}

/**
 * Build a tree this tool cut: `npm run build`, then `npm run build:dist` when
 * the tree's own package.json declares it (a base that predates the script
 * builds without it). scripts/lib modules and tests import `dist/`, and a cut
 * tree has none, so every test that reached one failed to load there (#6062).
 * `run` is a group runner's `run`; the result is the failing step's, else the
 * last one's.
 */
export async function buildTree(run, options) {
	const built = await run("npm", ["run", "build"], options);
	if (built.timedOut || built.status !== 0) return built;
	const { scripts = {} } = JSON.parse(
		readFileSync(join(options.cwd, "package.json"), "utf8"),
	);
	return "build:dist" in scripts
		? run("npm", ["run", "build:dist"], options)
		: built;
}

/**
 * Remove a scratch directory after the run's work is done (#3801). A left-over
 * child that still writes there makes `rmSync` throw ENOTEMPTY, and a throw
 * from cleanup replaces the finished verdict. So a failure is one stderr line,
 * and a later run's sweep takes what is left.
 */
export function removeScratch(directory, tool) {
	try {
		rmSync(directory, {
			recursive: true,
			force: true,
			maxRetries: 5,
			retryDelay: 100,
		});
	} catch (error) {
		console.error(`${tool}: could not remove ${directory}: ${error.message}`);
	}
}

/** Unlink the shared-install symlink BEFORE git sees the worktree: a forced
 *  remove that follows it can delete the shared install (#3173). An archive
 *  tree has its own `.git` directory and is no registered worktree, so Git
 *  is only asked to remove a linked one (whose `.git` is a file). */
export function removeWorktree(cwd, worktree, tool) {
	const nodeModules = join(worktree, "node_modules");
	try {
		if (lstatSync(nodeModules).isSymbolicLink()) unlinkSync(nodeModules);
	} catch (error) {
		// No link (never created, or already gone) is the one case to pass: any
		// other failure leaves the link in place, so Git must not run (#5870 T7).
		if (error?.code !== "ENOENT") throw error;
	}
	let linked = false;
	try {
		linked = lstatSync(join(worktree, ".git")).isFile();
	} catch {
		// no `.git` at all: an archive tree cut short, or nothing was created
	}
	if (linked)
		try {
			git(["worktree", "remove", "--force", worktree], cwd);
		} catch (error) {
			console.error(`${tool}: worktree remove failed: ${error.message}`);
		}
	removeScratch(worktree, tool);
}

/** The tree at `sha`. A linked worktree when Git allows it; when the lane
 *  refuses `git worktree add` (a guarded plegma worker), the same commit from
 *  the object database: `git archive | tar -x`, then `git init` + `git add -A`
 *  (no commit). The index is not optional: without it the governance suites
 *  that read Git state red on a clean tree and a real head red would read
 *  RED-ON-BASE (#4047 review H1: 5 false reds in 4 files). Returns which form
 *  was cut, `"worktree"` or `"archive"`; `label` names the tree
 *  in messages ("base tree"). */
export function materializeTree({
	cwd,
	worktree,
	sha,
	tarFile,
	ref,
	tool,
	label,
}) {
	try {
		git(["worktree", "add", "--detach", worktree, sha], cwd);
		return "worktree";
	} catch (error) {
		const reason = String(error.stderr || error.message)
			.trim()
			.split("\n")[0];
		console.error(
			`${tool}: git worktree add refused (${reason}); using a git archive ${label}`,
		);
	}
	rmSync(worktree, { recursive: true, force: true });
	mkdirSync(worktree);
	git(["archive", "--format=tar", "-o", tarFile, sha], cwd);
	execFileSync("tar", ["-xf", tarFile, "-C", worktree], { stdio: "pipe" });
	rmSync(tarFile, { force: true });
	git(["init", "-q"], worktree);
	git(["add", "-A"], worktree);
	// The archive is only the tree if Git reads the same tree back: a file an
	// `export-ignore`, a tar fault or an ignore rule dropped would make reds that
	// are not the tree's (or hide the change's).
	const got = git(["write-tree"], worktree).trim();
	const want = git(["rev-parse", `${sha}^{tree}`], cwd).trim();
	if (got !== want)
		throw new Error(
			`archive ${label} ${got} differs from ${ref}^{tree} ${want}; not evidence of unrelated`,
		);
	return "archive";
}

/** A SIGKILLed run leaves a registered worktree behind; reap the ones whose
 *  owner is dead, with the same unlink-first order as a normal exit. `prefix`
 *  names the tool's scratch directories and `treeName` the tree inside each. */
export function reapStaleRuns(cwd, prefix, treeName, tool) {
	let entries;
	try {
		entries = readdirSync(SCRATCH_DIR_ROOT);
	} catch {
		return;
	}
	for (const entry of entries) {
		if (!entry.startsWith(prefix)) continue;
		const dir = join(SCRATCH_DIR_ROOT, entry);
		if (ownerAlive(dir) !== false) continue;
		const tree = join(dir, treeName);
		// One stale tree this run cannot take down must not end the run: leave it
		// for a later reap, its link and the shared install intact (#5870 F13).
		try {
			removeWorktree(cwd, tree, tool);
		} catch (error) {
			console.error(`${tool}: could not reap ${tree}: ${error.message}`);
		}
	}
	sweepScratchDirs(SCRATCH_DIR_ROOT, prefix);
	try {
		git(["worktree", "prune"], cwd);
	} catch {
		// prune is housekeeping; the run itself does not depend on it
	}
}

/**
 * Children in their own process groups, so a build's or a runner's
 * grandchildren die with them. SIGINT or SIGTERM to the tool ends every live
 * group (SIGTERM, then SIGKILL after 3 s) and makes the run that was live throw {@link Interrupted}. A `timeoutMs` ends one run's group the same
 * way and reports `timedOut`. `dispose()` removes the signal listeners.
 */
export function createGroupRunner() {
	const live = new Set();
	let interrupted = 0;
	const signalGroup = (child, signal) => {
		try {
			if (process.platform === "win32") child.kill(signal);
			else process.kill(-child.pid, signal);
		} catch {
			// already gone
		}
	};
	// The SIGKILL timer keeps the tool alive: a group member that outlives its
	// leader's SIGTERM would otherwise outlive the tool too (#5870 T6). Only an
	// ended run pays the 3 s.
	const end = (child) => {
		signalGroup(child, "SIGTERM");
		setTimeout(() => signalGroup(child, "SIGKILL"), 3000);
	};
	const onSignal = (signal) => {
		if (interrupted) return;
		interrupted = osConstants.signals[signal];
		for (const entry of live) end(entry.child);
	};
	const onSigint = () => onSignal("SIGINT");
	const onSigterm = () => onSignal("SIGTERM");
	process.on("SIGINT", onSigint);
	process.on("SIGTERM", onSigterm);

	return {
		interrupted: () => interrupted,
		dispose() {
			process.removeListener("SIGINT", onSigint);
			process.removeListener("SIGTERM", onSigterm);
		},
		async run(command, commandArgs, { timeoutMs, ...options } = {}) {
			const child = spawn(command, commandArgs, {
				...options,
				stdio: ["ignore", "pipe", "pipe"],
				detached: process.platform !== "win32",
			});
			let output = "";
			for (const stream of [child.stdout, child.stderr]) {
				stream.setEncoding("utf8");
				stream.on("data", (chunk) => {
					output = (output + chunk).slice(-4000);
				});
			}
			const entry = { child };
			live.add(entry);
			let timedOut = false;
			const timer =
				timeoutMs === undefined
					? undefined
					: setTimeout(() => {
							timedOut = true;
							end(child);
						}, timeoutMs);
			const result = await new Promise((settle) => {
				child.once("close", (status, signal) => settle({ status, signal }));
				child.once("error", (error) => {
					output += String(error);
					settle({ status: null, signal: null });
				});
			});
			clearTimeout(timer);
			live.delete(entry);
			if (interrupted) throw new Interrupted();
			return { ...result, output, timedOut };
		},
	};
}
