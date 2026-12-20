/** Shared late-answer delivery policy for turn end and final settlement (#6369). */
import { gateFindingsByPathFreshness } from "./advisory-provenance.js";
import { applyPushedFindingPolicy } from "./dispatch/finding-policy.js";
import { retagAuxiliaryDiagnostics } from "./dispatch/auxiliary-lsp.js";
import { convertLspDiagnostics } from "./dispatch/utils/lsp-diagnostics.js";
import { detectFileRole } from "./file-role.js";
import type { LSPDiagnostic } from "./lsp/client.js";
import { type PendingAuxCoverageEntry } from "./lsp/pending-aux-coverage.js";

/** The post-publication half of the drain; pair ownership stays with its caller. */
export function drainLateAnswer(args: {
	pair: PendingAuxCoverageEntry;
	diags: LSPDiagnostic[];
	cwd: string;
	readContent: () => string | undefined;
}) {
	const { pair, diags: rawDiags, cwd, readContent } = args;
	const isPrimaryPair = pair.role === "primary";
	// Conversion drops entries without a line, so partition before native retagging.
	const anchored = rawDiags.filter((d) => d.range?.start?.line !== undefined);
	if (anchored.length === 0)
		return {
			kind: "empty" as const,
			missing: rawDiags.length,
			stale: 0,
			auxSuppressed: 0,
			suppressed: 0,
			kept: [],
		};
	const content = readContent();
	const converted = convertLspDiagnostics(
		anchored,
		pair.filePath,
		isPrimaryPair ? undefined : { tool: pair.serverId },
	);
	const retained = isPrimaryPair
		? converted
		: retagAuxiliaryDiagnostics(converted, anchored, content ?? "", {
				cwd,
				fileRole: detectFileRole(pair.filePath, content),
			});
	const auxSuppressed = converted.length - retained.length;
	if (retained.length === 0)
		return {
			kind: "empty" as const,
			missing: 0,
			stale: 0,
			auxSuppressed,
			suppressed: 0,
			kept: [],
		};
	const gate = isPrimaryPair
		? gateFindingsByPathFreshness({
				cwd,
				sources: {
					"late-primary-findings": {
						findings: retained,
						scannedAt: pair.markedAtMs,
						citedPath: () => pair.filePath,
					},
				},
			})["late-primary-findings"]
		: gateFindingsByPathFreshness({
				cwd,
				sources: {
					"late-auxiliary-findings": {
						findings: retained,
						scannedAt: pair.markedAtMs,
						citedPath: () => pair.filePath,
					},
				},
			})["late-auxiliary-findings"];
	const missing = retained.length - gate.live.length - gate.stale.length;
	if (gate.live.length === 0)
		return {
			kind: gate.stale.length > 0 ? ("stale" as const) : ("empty" as const),
			missing,
			stale: gate.stale.length,
			auxSuppressed,
			suppressed: 0,
			kept: [],
		};
	const { kept, suppressed } = applyPushedFindingPolicy(gate.live, {
		cwd,
		filePath: pair.filePath,
		content,
	});
	return {
		kind: "answered" as const,
		kept,
		suppressed,
		auxSuppressed,
		missing,
		stale: gate.stale.length,
		content,
	};
}
