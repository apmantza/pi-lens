/**
 * May this root run its own code?
 *
 * Some whole-project analyzers load code from the project they scan: a JS
 * config (`knip.ts`, `.madgerc`), a module found from the working directory
 * (`python -m vulture`), a binary in `node_modules/.bin`, a build step. A test
 * run always does. Session start, turn end and the full report ask this module
 * before they start one, so no lane decides trust for itself.
 *
 * The source is pi's own answer (`project-trust.ts`); there is no pi-lens
 * setting. Anything but `trusted` refuses.
 */

import * as nodeFs from "node:fs";
import * as path from "node:path";
import { recordDegradationOnce } from "./degradation-ledger.js";
import { detectFileKind } from "./file-kinds.js";
import {
	isWithinIdentity,
	pathsEqual,
	realpathOrResolve,
} from "./path-utils.js";
import { PROJECT_ROOT_MARKERS } from "./project-root-markers.js";
import {
	getProjectTrustFolder,
	getProjectTrustState,
	PROJECT_CODE_REFUSED,
	type ProjectTrustState,
	readAdoptedProjectTrust,
	withProjectTrustRefused,
} from "./project-trust.js";
import { resolveGitCheckout } from "./review-graph/git-identity.js";
import {
	isUntrustedProjectPath,
	withUnadmittedRootSpawns,
} from "./session-repository.js";
import { type RootSubject, resolveProjectRoot } from "./tool-cwd.js";

/**
 * The analyzers that were shown to run nothing from the root they scan. An id
 * that is not here does not start in a refused root, so a new analyzer is
 * refused until someone proves it and adds it.
 *
 * - gitleaks: `--no-git` with a config that pi-lens writes; reads TOML only.
 * - opengrep: YAML rules; it refuses `pattern-where-python`, and the git it
 *   starts gets the spawn seam's settings for an untrusted project.
 */
const RUNS_NO_PROJECT_CODE: ReadonlySet<string> = new Set([
	"gitleaks",
	"opengrep",
]);

/**
 * The answer for `root` in a session whose project is `sessionRoot`.
 *
 * Another root gets the answer pi would give there. A trusted session project
 * covers a root inside it unless pi saved a "no" for that root, the way a saved
 * "yes" covers the folders below it in pi: an approval for one run is not
 * saved, and its packages and linked worktrees are the same project.
 *
 * When the session project is refused, a root that shares its code is refused
 * too, whatever pi says about that folder alone: one inside it, one around it,
 * and a checkout of the same repository. pi reads a folder without `.pi`
 * resources as trusted, so without this rule a subfolder of a refused project
 * would run.
 */
async function rootMayRunItsCode(
	root: string,
	sessionRoot: string,
	signal?: AbortSignal,
): Promise<boolean> {
	const session = getProjectTrustState() === "trusted";
	const inside = isWithinIdentity(root, sessionRoot);
	const around = isWithinIdentity(sessionRoot, root);
	if (inside && around) return session;
	if (!session && (inside || around || isUntrustedProjectPath(root)))
		return false;
	return (await readAdoptedProjectTrust(root, signal, inside)) === "trusted";
}

/**
 * May a second session in this process run the code of its own `folder`? Asked
 * once where its calls enter, so every reader below may take the running
 * session's folder as the one the process answer is about.
 */
export async function secondSessionMayRunItsCode(
	folder: string | undefined,
): Promise<boolean> {
	const answered = getProjectTrustFolder();
	return (
		folder !== undefined &&
		answered !== undefined &&
		rootMayRunItsCode(folder, answered)
	);
}

/** The directory a target stands for: itself for a directory, its parent otherwise. */
function targetDirectory(resolved: string): string {
	try {
		if (nodeFs.statSync(resolved).isDirectory()) return resolved;
	} catch {
		// none: a missing target is a file path whose project is its parent's.
	}
	return path.dirname(resolved);
}

/**
 * The project folders a target belongs to: its language's root and the root
 * any project marker names. Both, because either can be a package with its own
 * saved answer below the other. A target under the session root stays bounded
 * by it: its project is the session's own unless a package inside names itself.
 * A target outside is bounded by pi's home ceiling.
 */
function fileProjectRoots(target: string, sessionRoot: string): string[] {
	const resolved = realpathOrResolve(target);
	const directory = targetDirectory(resolved);
	const session = realpathOrResolve(sessionRoot);
	const underSession = isWithinIdentity(directory, session);
	const options = underSession
		? { cwd: session, fromDir: true }
		: { fromDir: true };
	const kind = directory === resolved ? undefined : detectFileKind(resolved);
	const named = [
		kind
			? resolveProjectRoot(directory, `language:${kind}`, options)?.root
			: undefined,
		resolveProjectRoot(directory, "language:jsts", {
			...options,
			rootMarkers: PROJECT_ROOT_MARKERS,
		})?.root,
	].filter((root) => root !== undefined);
	if (named.length > 0) return named.map((root) => realpathOrResolve(root));
	return [underSession ? session : directory];
}

/**
 * Every root that decides a target's answer: nearest roots, git checkout, and a
 * directory target itself. pi's saved answers hold for a folder and all below
 * it, so asking the directory covers a project whose only marker belongs to one
 * language (`App.csproj`), which a directory's markers do not name.
 */
function trustRootsForTargets(
	targets: readonly string[],
	sessionRoot: string,
): { session: string; roots: string[] } {
	const session = realpathOrResolve(sessionRoot);
	const roots: string[] = [];
	for (const target of targets) {
		const projectRoots = fileProjectRoots(target, session);
		const resolved = realpathOrResolve(target);
		const directory = targetDirectory(resolved);
		const checkoutRoot = resolveGitCheckout(directory)?.root;
		// The session's own answer covers its files. A repository around a
		// session that started in one of its packages is not asked about them.
		const aroundSession =
			checkoutRoot !== undefined &&
			isWithinIdentity(directory, session) &&
			isWithinIdentity(session, realpathOrResolve(checkoutRoot));
		// The session's own answer decides its plain folders until it is trusted.
		const ownRoot =
			directory === resolved &&
			(getProjectTrustState() === "trusted" ||
				!isWithinIdentity(directory, session))
				? directory
				: undefined;
		for (const root of [
			...projectRoots,
			ownRoot,
			aroundSession ? undefined : checkoutRoot,
		]) {
			if (root !== undefined && !roots.some((known) => pathsEqual(known, root)))
				roots.push(realpathOrResolve(root));
		}
	}
	return { session, roots };
}

/**
 * One root's trust decision for server and edit starts: the nearest project
 * root and its git checkout, through {@link rootMayRunItsCode}. A target that
 * resolves only to the session root keeps the session answer with no
 * trust-store read.
 */
export async function fileProjectTrust(
	target: string,
	sessionRoot: string,
	options: { signal?: AbortSignal } = {},
): Promise<ProjectTrustState> {
	const { session, roots } = trustRootsForTargets([target], sessionRoot);
	const asked = roots.filter((root) => !pathsEqual(root, session));
	if (asked.length === 0) return getProjectTrustState();
	for (const root of asked) {
		if (!(await rootMayRunItsCode(root, session, options.signal)))
			return "untrusted";
	}
	return "trusted";
}

/**
 * Run `run`, the edit work for `file` (or every file in a multi-path call),
 * only when each file's own project may run its code. Every nearest project
 * root and git checkout root is asked through {@link rootMayRunItsCode}; any
 * refused root runs the work inside both refusal scopes, with the whole
 * refused root set, so every child sees the refusal and no executable from a
 * refused root starts. Files whose only root is the session root keep today's
 * behaviour with no trust-store read.
 */
export async function runInFileProject<T>(
	file: string | readonly string[],
	sessionRoot: string,
	run: () => T | Promise<T>,
): Promise<T> {
	const files = typeof file === "string" ? [file] : file;
	if (files.length === 0) return run();
	const { session, roots } = trustRootsForTargets(files, sessionRoot);
	const asked = roots.filter((root) => !pathsEqual(root, session));
	if (asked.length === 0) return run();
	const refused: string[] = [];
	for (const root of asked) {
		if (!(await rootMayRunItsCode(root, session))) refused.push(root);
	}
	if (refused.length === 0) return run();
	return withProjectTrustRefused(() => withUnadmittedRootSpawns(refused, run));
}

/**
 * The folder whose config `check` loads when it is started in `root`. knip and
 * vulture run in the project their markers name, and madge reads the nearest
 * `.madgerc`: each can lie above `root`, in a project pi was never asked about.
 */
function configRoot(check: string, root: string): string {
	const climb = (subject: RootSubject, rootMarkers?: readonly string[]) =>
		resolveProjectRoot(root, subject, {
			fromDir: true,
			...(rootMarkers && { rootMarkers }),
		})?.root ?? root;
	if (check === "knip") return climb("tool:knip");
	if (check === "dead-code") return climb("tool:vulture");
	if (check === "madge") return climb("tool:madge", [".madgerc"]);
	return root;
}

/** The answers one scan pass (a session start, a turn end, a report) works by. */
export interface ProjectCodeAdmission {
	/**
	 * Why `check` may not start in `root`, or `undefined` when it may. A refusal
	 * is recorded once per check and root per session.
	 */
	refusal(check: string, root: string): Promise<string | undefined>;
	/**
	 * Run `start`, the start of `check` in `root`, or answer its refusal. A
	 * check that runs no project code also starts in a root that may not run its
	 * own; there its tool is never one that the root provides (#5674).
	 */
	run(
		check: string,
		root: string,
		start: () => Promise<void>,
	): Promise<string | undefined>;
}

/** Each root is asked about once per pass. */
export function projectCodeAdmission(
	sessionRoot: string,
): ProjectCodeAdmission {
	const answers = new Map<string, Promise<boolean>>();
	const mayRun = (root: string): Promise<boolean> => {
		let answer = answers.get(root);
		if (answer === undefined)
			answers.set(root, (answer = rootMayRunItsCode(root, sessionRoot)));
		return answer;
	};
	const refusal = async (check: string, root: string) => {
		if (RUNS_NO_PROJECT_CODE.has(check)) return undefined;
		if ((await mayRun(root)) && (await mayRun(configRoot(check, root))))
			return undefined;
		recordDegradationOnce({
			kind: "trust-refusal",
			subject: `${check}:${path.resolve(root)}`,
			reason: PROJECT_CODE_REFUSED,
		});
		return PROJECT_CODE_REFUSED;
	};
	return {
		refusal,
		async run(check, root, start) {
			const refused = await refusal(check, root);
			if (refused !== undefined) return refused;
			if (await mayRun(root)) await start();
			else await withUnadmittedRootSpawns(root, start);
			return undefined;
		},
	};
}
