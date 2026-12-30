/**
 * "Does anything check this file?" (#6711). The file-kind table answers for a
 * file with a kind; for any other file the language-server list does. The
 * write path, the coverage notice, the late settle and the runner listing all
 * ask here, so a server's extension cannot be claimed by one and not another.
 */
import type { FileKind } from "../file-kinds.js";
import { getPrimaryDispatchGroup } from "../language-policy.js";
import { primaryServerId } from "../lsp/config.js";
import { disabledPrimaries } from "../lsp/session-roots.js";
import type { RunnerGroup } from "./types.js";

export function primaryGroupFor(
	filePath: string,
	kind: FileKind | undefined,
	lspEnabled: boolean,
): RunnerGroup | undefined {
	// A file with a kind costs no server lookup.
	if (kind) return getPrimaryDispatchGroup(kind, lspEnabled);
	if (!lspEnabled) return undefined;
	// A cross-cutting scanner alone is not a check of the file. A primary the
	// operator switched off still claims it, so the `lsp` runner can say so.
	const claimed =
		primaryServerId(filePath) !== undefined ||
		disabledPrimaries(filePath).disabledServerIds.length > 0;
	return claimed ? { mode: "all", runnerIds: ["lsp"] } : undefined;
}
