/**
 * Builtin runner-cover facts (#3968): dispatch runner capabilities a builtin
 * LSP server subsumes, keyed by server id.
 *
 * This is the ONE importable home for those facts, deliberately LEAF-shaped:
 * `clients/dispatch/runners/utils/runner-helpers.ts` (the #233 self-skip
 * seam) must read them without importing the server registry
 * (`clients/lsp/server.ts`) — that import direction closes a dependency
 * cycle through the installer's graph and is forbidden by the
 * `no-client-cycles` boundary rule (dependency-cruiser, #2125). The facts
 * are plain data about the builtin table's own rows, so they need only a type
 * import; `clients/lsp/server.ts` re-exports the type beside
 * {@link LSPServerInfo} whose `covers` field it complements.
 *
 * A fact is a claim, not a skip: the runner skips only when the server's
 * lane answered the file in this dispatch (`coveringLaneAnswered`, #5410).
 * The runner adds its OWN tool's gate (an embedded linter still needs its
 * binary).
 *
 * Facts (#3968):
 * - `bash` embeds `shellcheck` (bash-language-server lints through it).
 * - `shuck` embeds shellcheck-equivalent lint (binary `shuck`, native
 *   `C/S/P/X/K` codes).
 * - `toml` embeds the `taplo` linter (the LSP binary IS `taplo`, which is
 *   why the old seam call passed the literal server id `toml`).
 * - `python` answers as `pyright` (#6815), but only when its launch was
 *   `pyright-langserver`: the same row also launches basedpyright and ty.
 */

import type { LspLaunchVariant } from "./server-traits.js";
export interface ServerRunnerCoverFact {
	/** The dispatch runner ids this server subsumes. */
	runnerIds: readonly string[];
	/** The claim holds only for a server launched as this variant. */
	launchVariant?: LspLaunchVariant;
}

export const BUILTIN_SERVER_RUNNER_COVERS: ReadonlyMap<
	string,
	ServerRunnerCoverFact
> = new Map<string, ServerRunnerCoverFact>([
	["bash", { runnerIds: ["shellcheck"] }],
	["shuck", { runnerIds: ["shellcheck"] }],
	["toml", { runnerIds: ["taplo"] }],
	["python", { runnerIds: ["pyright"], launchVariant: "pyright" }],
]);
