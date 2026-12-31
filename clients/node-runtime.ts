/**
 * Which program runs a Node script here (#6794). Inside the standalone build of
 * pi, `process.execPath` is pi itself: given a script path it starts pi, not
 * the script, and the child runs until its timeout. Every start of a Node
 * script asks here.
 */
import * as path from "node:path";
import { recordDegradationOnce } from "./degradation-ledger.js";
import { resolveAdmittedCommand } from "./safe-spawn.js";
import { notifyUserDegradation } from "./user-notify.js";

export const NO_NODE_MESSAGE =
	"no Node.js found: this pi is not Node, so it cannot run pi-lens's scripts. Install Node.js and put `node` on PATH, then restart pi";

/** What the runtime says of itself; anything but plain Node counts as not Node. */
function hostRunsScripts(): boolean {
	const { bun, deno, electron, node } = process.versions;
	return (
		process.release?.name === "node" &&
		typeof node === "string" &&
		!bun &&
		!deno &&
		!electron &&
		// A single-executable application ignores a script argument as well.
		!process.getBuiltinModule?.("node:sea")?.isSea()
	);
}

/**
 * The program that runs a Node script: this process when it is Node, else the
 * `node` a child started in `cwd` with `env` would find, under the spawn seam's
 * trust judgment. `undefined` when there is none, which is recorded and said
 * to the user once per session. Looked up on every call, so a Node installed
 * later, or a changed trust answer, is followed.
 */
export function nodeProgram(
	cwd: string = process.cwd(),
	env: NodeJS.ProcessEnv = process.env,
): string | undefined {
	// oxlint-disable-next-line no-restricted-properties -- the owner's one read
	if (hostRunsScripts()) return process.execPath;
	const found = resolveAdmittedCommand("node", cwd, env);
	if (
		found === undefined &&
		recordDegradationOnce({
			kind: "node-runtime-missing",
			subject: "node",
			reason: NO_NODE_MESSAGE,
		})
	)
		notifyUserDegradation("pi-lens: " + NO_NODE_MESSAGE + ".");
	return found;
}

/**
 * The folder to put first on a child's PATH so `#!/usr/bin/env node` finds the
 * host's Node. A host that is not Node has no such folder: the child keeps the
 * user's own PATH.
 */
export function hostNodeDir(): string | undefined {
	// oxlint-disable-next-line no-restricted-properties -- the owner's one read
	return hostRunsScripts() ? path.dirname(process.execPath) : undefined;
}
