/**
 * The one skip of a CLI runner whose tool the file's language server already is
 * (#233, #3968, #5410, #6815).
 */
import { getLSPService } from "../../../lsp/capabilities.js";
import type { DispatchContext, RunnerVerdict } from "../../types.js";
import {
	coveringLaneAnswered,
	lspPrimaryCoversFile,
} from "./runner-helpers.js";

/**
 * The `covered-by-primary` result for `runnerId`, or `undefined` to run the CLI:
 * the file's primary claims the runner, its lane answered these bytes earlier in
 * the group, and, where the claim names a launch, that launch is the live one.
 */
export async function coveredByPrimary(
	ctx: DispatchContext,
	runnerId: string,
): Promise<RunnerVerdict | undefined> {
	const cover = lspPrimaryCoversFile(ctx, runnerId);
	if (!cover || !coveringLaneAnswered(ctx, cover)) return undefined;
	if (cover.launchVariant) {
		const live = await getLSPService().getCapabilitySnapshots(ctx.filePath);
		const launched = live.find((s) => s.serverId === cover.serverId);
		if (launched?.launchVariant !== cover.launchVariant) return undefined;
	}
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
