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
import { isWithinIdentity } from "./path-utils.js";
import {
	getProjectTrustState,
	PROJECT_CODE_REFUSED,
	readAdoptedProjectTrust,
} from "./project-trust.js";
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
