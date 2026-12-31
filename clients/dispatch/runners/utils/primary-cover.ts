/**
 * The one skip of a CLI runner whose tool the file's language server already is
 * (#233, #3968, #5410, #6815).
 */
import * as path from "node:path";
import { getLSPService } from "../../../lsp/capabilities.js";
import { normalizeMapKey } from "../../../path-utils.js";
import { resolveRunnerCwd } from "../../../tool-cwd.js";
import {
	findToolConfig,
	pyrightConfigDir,
} from "../../../tool-config-presence.js";
import type { DispatchContext, RunnerVerdict } from "../../types.js";
import {
	coveringLaneAnswered,
	lspPrimaryCoversFile,
} from "./runner-helpers.js";

/**
 * Whether a server rooted at `root` reads the config the `runnerId` command
 * would read for this file.
 */
function readsSameConfig(
	ctx: DispatchContext,
	runnerId: string,
	root: string,
): boolean {
	const cwd = resolveRunnerCwd(ctx, runnerId);
	// The Pyright server does not climb above its root for a config.
	if (runnerId === "pyright")
		return (
			normalizeMapKey(pyrightConfigDir(cwd) ?? cwd) === normalizeMapKey(root)
		);
	// `taplo lsp` and the shell servers climb from their root; shellcheck on a
	// file climbs from the script's folder, taplo from its own cwd.
	const tool = runnerId === "shellcheck" ? "shellcheck" : "taplo";
	const start =
		tool === "shellcheck" ? path.dirname(path.resolve(cwd, ctx.filePath)) : cwd;
	return findToolConfig(tool, root)?.dir === findToolConfig(tool, start)?.dir;
}

/**
 * The `covered-by-primary` result for `runnerId`, or `undefined` to run the CLI:
 * the file's primary claims the runner, its lane answered these bytes earlier in
 * the group under the command's configuration, and, where the claim names a
 * launch, that launch is the live one. No live server means unknown: run.
 */
export async function coveredByPrimary(
	ctx: DispatchContext,
	runnerId: string,
): Promise<RunnerVerdict | undefined> {
	const cover = lspPrimaryCoversFile(ctx, runnerId);
	if (!cover || !coveringLaneAnswered(ctx, cover)) return undefined;
	const live = await getLSPService().getCapabilitySnapshots(ctx.filePath);
	const server = live.find((s) => s.serverId === cover.serverId);
	if (!server?.root || !readsSameConfig(ctx, runnerId, server.root))
		return undefined;
	if (cover.launchVariant && server.launchVariant !== cover.launchVariant)
		return undefined;
	return {
		status: "skipped",
		diagnostics: [],
		semantic: "none",
		skipReason: "covered-by-primary",
		// WHO claimed (#3968 F2): declared (the row's own covers, gated on the
		// custom row's own command) or builtin-fact.
		claimSource: cover.claimSource,
		// #4484 round 8: the lane this skip defers to (it answered).
		coveredBy: { runnerId: "lsp", serverId: cover.serverId },
	};
}
