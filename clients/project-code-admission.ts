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
	getProjectTrustState,
	PROJECT_CODE_REFUSED,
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

/** The session project's answer: pi's, as latched for the current event. */
function sessionMayRunItsCode(): boolean {
	return getProjectTrustState() === "trusted";
}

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
): Promise<boolean> {
	const session = sessionMayRunItsCode();
	const inside = isWithinIdentity(root, sessionRoot);
	const around = isWithinIdentity(sessionRoot, root);
	if (inside && around) return session;
	if (!session && (inside || around || isUntrustedProjectPath(root)))
		return false;
	return (await readAdoptedProjectTrust(root, undefined, inside)) === "trusted";
}

/**
 * The project folder a file belongs to. A file under the session root stays
 * bounded by it: its project is the session's own unless a package inside
 * names itself. A file outside is bounded by pi's home ceiling.
 */
function fileProjectRoot(file: string, sessionRoot: string): string {
	const resolved = realpathOrResolve(file);
	const session = realpathOrResolve(sessionRoot);
	const underSession = isWithinIdentity(resolved, session);
	const options = underSession ? { cwd: session } : {};
	const kind = detectFileKind(resolved);
	const named =
		(kind
			? resolveProjectRoot(resolved, `language:${kind}`, options)?.root
			: undefined) ??
		resolveProjectRoot(resolved, "language:jsts", {
			...options,
			rootMarkers: PROJECT_ROOT_MARKERS,
		})?.root;
	if (named) return realpathOrResolve(named);
	return underSession ? session : path.dirname(resolved);
}

/**
 * Run `run`, the edit work for `file`, only when the file's own project may
 * run its code. The file's nearest project root and the git checkout that
 * holds it, unless that checkout surrounds the session, are both asked through
 * {@link rootMayRunItsCode}; either refused
 * runs the work inside both refusal scopes, so every child sees the refusal
 * and no executable from the root starts. A file whose only root is the
 * session root keeps today's behaviour with no trust-store read.
 */
export async function runInFileProject<T>(
	file: string,
	sessionRoot: string,
	run: () => T | Promise<T>,
): Promise<T> {
	const session = realpathOrResolve(sessionRoot);
	const projectRoot = fileProjectRoot(file, session);
	const resolved = realpathOrResolve(file);
	const checkoutRoot = resolveGitCheckout(path.dirname(resolved))?.root;
	// The session's own answer covers its files. A repository around a session
	// that started in one of its packages is not asked about them.
	const aroundSession =
		checkoutRoot !== undefined &&
		isWithinIdentity(resolved, session) &&
		isWithinIdentity(session, realpathOrResolve(checkoutRoot));
	const roots: string[] = [];
	for (const root of [projectRoot, aroundSession ? undefined : checkoutRoot]) {
		if (root !== undefined && !roots.some((known) => pathsEqual(known, root)))
			roots.push(realpathOrResolve(root));
	}
	if (roots.length === 1 && pathsEqual(roots[0]!, session)) return run();
	const refused: string[] = [];
	for (const root of roots) {
		if (!(await rootMayRunItsCode(root, session))) refused.push(root);
	}
	if (refused.length === 0) return run();
	const scopeRoot =
		refused.find((candidate) =>
			refused.every((other) => isWithinIdentity(other, candidate)),
		) ?? refused[0]!;
	return withProjectTrustRefused(() =>
		withUnadmittedRootSpawns(scopeRoot, run),
	);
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
