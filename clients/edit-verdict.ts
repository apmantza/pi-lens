/**
 * What happens after an edit's checks (#6776): the cascade hand-on, the
 * actionable and quality warnings, the turn summary and the verdict (blockers,
 * anchor, commit gate). A host passes the pipeline result and the identity it
 * holds; the text the agent hears stays with the host.
 */
import {
	type AnalysisRootMode,
	canWriteAnalysisRoot,
} from "./analysis-root.js";
import type { CacheManager } from "./cache-manager.js";
import type { CascadeWrite } from "./cascade-format.js";
import { logCascadeDelivery } from "./cascade-logger.js";
import type { CascadeRun } from "./cascade-types.js";
import { bounded } from "./deadline-utils.js";
import { CASCADE_GRAPH_KINDS } from "./dispatch/integration.js";
import { detectFileKind } from "./file-kinds.js";
import {
	checkoutInScopeAt,
	resyncGitGuardAfterRetire,
	syncGitGuardRecord,
} from "./git-guard.js";
import { isCrossFileBlocker } from "./inline-blocker-fields.js";
import { claimPhaseOncePerSession } from "./latency-logger.js";
import { showPath, toolBaseDir } from "./path-types.js";
import { normalizeMapKey } from "./path-utils.js";
import type { PipelineResult } from "./pipeline.js";
import type { RuntimeCoordinator } from "./runtime-coordinator.js";
import type { LineageHandle } from "./session-scope.js";
import {
	cascadeCapScope,
	cascadeIndeterminateDetail,
	cascadeSectionShowsNoFinding,
	keepUnsuperseded,
	unconfirmedGap,
} from "./turn-end/cascade.js";
import { writeOrderToken } from "./write-ordering-guard.js";

/**
 * What a route does after the checks, beside the verdict every route
 * publishes. A record, so a new caller states its answer to each here.
 */
export interface EditRoute {
	/** Tell what the edit did to the files that depend on it. */
	handOnCascade: boolean;
	/**
	 * Does the text of this host's turn end reach the agent? If not, what there
	 * is to tell has to be in the reply to the edit.
	 */
	canDeliverLater: boolean;
	/** Keep the actionable and code-quality warnings for the turn end. */
	recordWarnings: boolean;
	/** Feed the opt-in per-turn summary (#484). */
	summariseTurn: boolean;
}

/** An edit or write that pi classified and is still waiting on. */
export const CLASSIFIED_EDIT_ROUTE: Readonly<EditRoute> = {
	handOnCascade: true,
	canDeliverLater: true,
	recordWarnings: true,
	summariseTurn: true,
};

/**
 * Only the verdict. The observed write (#2464) has never published more. An
 * analysis whose wait was abandoned (#5165) still owes its blockers, and
 * records no warnings and hands on no cascade.
 */
export const VERDICT_ONLY_ROUTE: Readonly<EditRoute> = {
	handOnCascade: false,
	canDeliverLater: true,
	recordWarnings: false,
	summariseTurn: false,
};

/**
 * An edit a hook told of (#6776). Claude Code shows its agent nothing of a turn
 * end, and nothing on that host reads the turn summary, which would only grow.
 */
export const HOOK_EDIT_ROUTE: Readonly<EditRoute> = {
	handOnCascade: true,
	canDeliverLater: false,
	recordWarnings: true,
	summariseTurn: false,
};

/** What a reply says of the files that depend on the edit. */
export interface DependentsReply {
	/** The cascade section, in the words of pi's turn end. */
	findings?: string | undefined;
	/** Scope note when the only limit was a size cap, once per file per session (#6924 F2). */
	scopeNote?: string | undefined;
	/** Why the findings, or their absence, do not cover every dependent. */
	unchecked: string[];
}

const REPLY_CAP_PHASE = "reply_cascade_cap";

/** The dependents, within the reply's time; a late run is logged, never told. */
async function dependentsForReply(
	{ runtime, filePath, result, turnStateCwd, sessionId }: VerdictArgs,
	replyBy = Date.now(),
): Promise<DependentsReply> {
	// A kind without a graph has no dependents pi-lens knows of.
	if (!CASCADE_GRAPH_KINDS.has(detectFileKind(filePath) ?? ""))
		return { unchecked: [] };
	if (!result.cascadePromise)
		return { unchecked: ["language servers are turned off"] };
	const startedAt = Date.now();
	const run = await bounded(result.cascadePromise, {
		ms: Math.max(1, replyBy - startedAt),
		// The hook's socket carries no cancel.
		signal: undefined,
		hook: "tool_result_edit",
		label: "reply-dependents",
	});
	const tell = (from: CascadeRun, reason: string, told: boolean) =>
		logCascadeDelivery(from, reason, told ? "delivered" : "dropped", {
			elapsedMs: Date.now() - startedAt,
		});
	if (!run) {
		void result.cascadePromise.then((late) => tell(late, "reply-late", false));
		return { unchecked: ["they were still being checked at reply time"] };
	}
	if (!keepUnsuperseded(runtime, run)) {
		return { unchecked: ["a file was edited again during the check"] };
	}
	tell(run, "reply", true);
	const show = (file: string) =>
		showPath(toolBaseDir(turnStateCwd), file).toString();
	const { result: found, indeterminate, unconfirmed, skipReason } = run;
	const unanswered = found?.unansweredPrimaries;
	const unconfirmedPaths = new Set(
		(unconfirmed?.servers ?? []).flatMap((g) => g.paths.map(normalizeMapKey)),
	);
	// #6924 F6: with PI_LENS_TIER_AWARE_CASCADE=0, an inconclusive touch sets
	// neighbor.inconclusive without adding to run.unconfirmed. Keep the turn
	// end's formatted warning so the reply never goes silent on it.
	const hasUncoveredInconclusive = Boolean(
		found?.neighbors.some(
			(n) =>
				n.inconclusive && !unconfirmedPaths.has(normalizeMapKey(n.filePath)),
		),
	);
	const unchecked = [
		...(skipReason === "blockers"
			? [
					"the edited file has blocking errors; they are checked once it has none",
				]
			: []),
		// By design, not a gap (#1445); size caps are scope notes below (#6924 F2).
		...(indeterminate &&
		indeterminate.reason !== "excluded_by_role" &&
		indeterminate.reason !== "budget_truncated"
			? [cascadeIndeterminateDetail(indeterminate)]
			: []),
		...(unanswered?.notes ?? []).map(({ line }) => line.replace(/^⚠️ /u, "")),
		...(unconfirmed?.servers ?? []).map((group) =>
			unconfirmedGap(group, [show(filePath)], group.paths.map(show)),
		),
	];
	// #6924 F2: a size cap is a choice of scope, not a failed check. State what
	// was checked once per edited file per session when no real gap exists.
	const scopeNote =
		indeterminate?.reason === "budget_truncated" &&
		unchecked.length === 0 &&
		!hasUncoveredInconclusive &&
		claimPhaseOncePerSession(
			REPLY_CAP_PHASE,
			`${sessionId ?? ""}\0${normalizeMapKey(filePath)}`,
		)
			? cascadeCapScope(indeterminate)
			: undefined;
	return {
		findings:
			found &&
			(!cascadeSectionShowsNoFinding(found, found.neighbors) ||
				hasUncoveredInconclusive)
				? (unanswered?.formattedWithoutNotes ?? found.formatted)
				: undefined,
		...(scopeNote && { scopeNote }),
		unchecked,
	};
}

/**
 * Publish what the checks found. On a host whose turn end the agent does not
 * hear, `dependents` is what the reply has to say of them, by `replyBy` at the
 * latest; everything else is published before this returns.
 */
export function publishEditVerdict(
	args: VerdictArgs & {
		route: Readonly<EditRoute>;
		/** Whose turn state the cascade joins; the write's session when left out. */
		cascadeOwner?: Parameters<RuntimeCoordinator["appendCascadePromise"]>[4];
		/** When a host without a later turn end answers; `Date.now()` units. */
		replyBy?: number;
	},
): { dependents?: Promise<DependentsReply> } {
	const {
		route,
		runtime,
		filePath,
		result,
		writeSession,
		analysisRootMode,
		getFlag,
		sessionId,
	} = args;
	if (route.handOnCascade && route.canDeliverLater && result.cascadePromise) {
		runtime.appendCascadePromise(
			result.cascadePromise,
			writeSession,
			filePath,
			analysisRootMode,
			args.cascadeOwner,
		);
	}
	if (route.recordWarnings) {
		// #3568: per-turn maps the replacement's reset cleared.
		const { actionableWarnings, codeQualityWarnings } = result;
		if (actionableWarnings?.length) {
			// #3613: in the partition of the session whose turn this result is.
			writeSession.guardedWrite(filePath, () =>
				runtime.recordActionableWarnings(actionableWarnings, sessionId),
			);
		}
		if (codeQualityWarnings?.length) {
			writeSession.guardedWrite(filePath, () =>
				runtime.recordCodeQualityWarnings(codeQualityWarnings, sessionId),
			);
		}
	}
	// #484: opt-in per-turn summary collection. Same signals the pipeline
	// already computed (diagnostics, autofix count/tools, formatters used).
	if (route.summariseTurn) {
		recordTurnSummary({
			runtime,
			filePath,
			result,
			getFlag,
			resultLive: writeSession.guardedWrite(filePath, () => true) === true,
			analysisRootMode,
		});
	}
	publishInlineVerdict(args);
	return route.handOnCascade && !route.canDeliverLater
		? { dependents: dependentsForReply(args, args.replyBy) }
		: {};
}

export function recordTurnSummary(args: {
	runtime: RuntimeCoordinator;
	filePath: string;
	result: PipelineResult;
	getFlag: (name: string) => boolean | string | undefined;
	resultLive: boolean;
	analysisRootMode: AnalysisRootMode;
}): void {
	if (!args.resultLive) return;
	if (!canWriteAnalysisRoot(args.analysisRootMode)) return;
	if (!args.getFlag("lens-turn-summary")) return;
	if (args.result.diagnostics?.length) {
		for (const d of args.result.diagnostics) {
			args.runtime.turnSummary.recordDiagnostic(d.filePath || args.filePath, {
				tool: d.tool,
				ruleId: d.rule ?? d.code,
				severity: d.severity,
				line: d.line,
				description: d.message,
			});
		}
	}
	if (args.result.fixedCount && args.result.fixedCount > 0) {
		for (const label of args.result.autofixTools ?? []) {
			const [tool, countStr] = label.split(":");
			const count = Number.parseInt(countStr ?? "", 10);
			args.runtime.turnSummary.recordAutofix(args.filePath, {
				tool: tool || label,
				description:
					Number.isFinite(count) && count > 0
						? `${count} issue(s) fixed`
						: undefined,
			});
		}
	}
	if (args.result.formattersUsed?.length) {
		for (const tool of args.result.formattersUsed) {
			args.runtime.turnSummary.recordFormat(args.filePath, { tool });
		}
	}
}

type VerdictArgs = {
	runtime: RuntimeCoordinator;
	cacheManager: CacheManager;
	filePath: string;
	result: PipelineResult;
	/** #5834: this analysis's write claim; a newer write of the file detaches it. */
	cascadeWrite: CascadeWrite;
	writeSession: LineageHandle;
	writeIndex: number;
	writeOrderTurn: number;
	/** #4137: whether this run may retire a record about the bytes it read. */
	authored: boolean;
	getFlag: (name: string, filePath?: string) => boolean | string | undefined;
	turnStateCwd: string;
	analysisRootMode: AnalysisRootMode;
	/** #4921: the write's turn session, which owns the blocker it records. */
	sessionId: string | undefined;
};

/**
 * #4737 r2: publish one returned dispatch's inline verdict for `filePath` to the
 * commit gate's state: the inline-blocker map (record or clear, ordered by the
 * dispatch's token), the analysis anchor, the `--lens-guard` status and the
 * `turn-end-findings` record. Every route of {@link publishEditVerdict}
 * runs it on a result that did not crash; the observed write's blocker
 * otherwise gated a commit only from turn_end (#4732 sends every tool that is
 * not known read-only there). Every write goes through the
 * handler's captured `writeSession`.
 */
function publishInlineVerdict(args: VerdictArgs): void {
	const {
		runtime,
		cacheManager,
		filePath,
		result,
		cascadeWrite,
		writeSession,
		writeIndex,
		writeOrderTurn,
		authored,
		getFlag,
		turnStateCwd,
		analysisRootMode,
		sessionId,
	} = args;
	// #3596: a replaced session's handler latches nothing in the live session.
	const resultLive = writeSession.guardedWrite(filePath, () => true) === true;
	// #3507: both verbs are ordered by this dispatch's token, so an older
	// pipeline that settles after a newer one of the same file changes nothing.
	let inlineVerdictApplied: boolean;
	// #4733 r3 F15: this write's clear removed the file's own blocker entry.
	let ownBlockerRetired = false;
	const { inlineBlockerSummary } = result;
	// #4733 r1 F2: a clean verdict over the whole file, with no blocker left in
	// the observation; anything less observes nothing. #4733 r5 G3: a blocking
	// finding the seed called pre-existing is still reported, so it is not a
	// clean verdict for another session's section.
	const foundNothing =
		!result.isError &&
		!result.hasBlockers &&
		result.currentBlockerCount === 0 &&
		(result.preExistingBlockerCount ?? 0) === 0 &&
		result.fileVerdictComplete === true;
	if (inlineBlockerSummary) {
		// #1561: stamp the verdict with THIS dispatch's write token — the same
		// counter `lsp_diagnostics`' reconciliation seam draws from — so a later
		// confirmed-clean result can be ordered against it instead of racing it.
		inlineVerdictApplied =
			writeSession.guardedWrite(filePath, () =>
				runtime.blockers.recordInlineBlockers(
					filePath,
					inlineBlockerSummary,
					// #3506: the token of the bytes the pipeline analysed.
					result.writeIndex ?? writeIndex,
					result.inlineBlockerSources,
					result.inlineBlockerLines,
					result.inlineBlockerFileContent,
					// #3246: the structured blockers the summary was rendered from, so a
					// later `lens_diagnostic_mark` can be applied to this record at turn
					// end instead of replaying pre-mark text.
					result.inlineBlockerDiagnostics,
					// #3559: a re-token's own turn.
					result.orderTurn ?? writeOrderTurn,
					// #3503: the freshness baseline is the analysis read.
					result.analysisReadAtMs,
					sessionId,
					// G2 (PR #5909 verify): a record the disposition policy already
					// suppresses whole is recorded judged, as the turn end would.
					result.inlineBlockerPolicySuppressed,
				),
			) !== undefined;
	} else {
		// `clearInlineBlockers` applies with no entry too, so the entry is read
		// before it.
		// Optional: a runtime double without the accessor never retires.
		const hadOwnBlocker =
			runtime.blockers.hasInlineBlocker?.(filePath) ?? false;
		// #5834: a newer write of the file (one pi aborted before it analysed,
		// which reaches no blocker record) outdates this run's clean verdict, so
		// it retires nothing and the file keeps its blocker. The claim was taken
		// at this run's last read (a re-token re-reads, #3506), so only writes
		// after the bytes it analysed detach it.
		inlineVerdictApplied =
			writeSession.guardedWrite(
				filePath,
				() =>
					cascadeWrite.handle.guardedWrite(filePath, () =>
						runtime.blockers.clearInlineBlockers(
							filePath,
							result.writeIndex ?? writeIndex,
							result.orderTurn ?? writeOrderTurn,
							// #4137 round 3: a run without authorship does not retire a
							// record about the very bytes it read. The already-analysed
							// latch is a cost rule, not the record's guard.
							// #4484: and no run retires a record while its own observation
							// still holds a blocker.
							{
								authored,
								answered: result.verdictRunnerIds,
								wholeFile: foundNothing,
								sha256: result.inlineBlockerFileContent?.sha256,
								size: result.inlineBlockerFileContent?.size,
								blocking: result.currentBlockerCount ?? 0,
								readAtMs: result.analysisReadAtMs,
								observed: result.reobservedBlockerDiagnostics,
								anchor: result.analysisAnchor,
							},
						),
					) ?? false,
			) ?? false;
		// An errored run reached no observation, whatever it cleared.
		ownBlockerRetired =
			hadOwnBlocker && inlineVerdictApplied && !result.isError;
	}
	// #4484 round 3: the anchor follows the record, so it moves only with a
	// verdict that applied.
	if (inlineVerdictApplied)
		runtime.blockers.setAnalysisAnchor(filePath, result.analysisAnchor);

	// A superseded verdict must not latch the commit gate either (#3507).
	if (resultLive) {
		// #5804: an applied run a language server answered for reports whatever
		// error the file still holds, so it speaks for the file's pending
		// cascade errors; a run it did not answer for speaks for none.
		if (inlineVerdictApplied)
			cascadeWrite.answer(result.verdictSourceIds ?? []);
		// #5020: this write's clean verdict on `filePath` also speaks for the rows
		// OTHER files' records hold against it. A chart-wide runner reports
		// `other-b.yaml` while `deploy-a.yaml` is written, so the row sits in
		// `deploy-a.yaml`'s record, which no dispatch of `other-b.yaml` ever
		// clears. Only an authored, applied run whose raising runner answered and
		// holds no blocker of its own on this file may say so. There is no
		// `isError` term: `PipelineResult.isError` is `false` from
		// `analysePipeline`'s only return, so the branch could never be taken.
		if (inlineVerdictApplied && authored) {
			const verdict = new Set(result.verdictRunnerIds);
			const stillReported = new Set(
				(result.inlineBlockerDiagnostics ?? []).flatMap((d) =>
					d.runnerId !== undefined && !isCrossFileBlocker(d, filePath)
						? [d.runnerId]
						: [],
				),
			);
			for (const retired of runtime.blockers.retireForeignRows(
				"cited-file-clean",
				(row) =>
					!isCrossFileBlocker(row, filePath) &&
					row.runnerId !== undefined &&
					verdict.has(row.runnerId) &&
					!stillReported.has(row.runnerId),
				writeOrderToken(
					result.orderTurn ?? writeOrderTurn,
					result.writeIndex ?? writeIndex,
				),
			)) {
				resyncGitGuardAfterRetire({
					runtime,
					cacheManager,
					cwd: turnStateCwd,
					filePath: retired.filePath,
					owner: retired.owner,
					lensGuardEnabled: !!getFlag("lens-guard"),
					analysisRootMode,
					inCheckout: checkoutInScopeAt(turnStateCwd),
				});
			}
		}
		runtime.updateGitGuardStatus(
			inlineVerdictApplied && result.hasBlockers,
			result.output,
			filePath,
		);
		if (getFlag("lens-guard")) {
			const wholeFileClean = inlineVerdictApplied && foundNothing;
			syncGitGuardRecord(
				runtime,
				cacheManager,
				turnStateCwd,
				// #4733 r2 F11: a write speaks for its file's recorded sections only
				// with that verdict, whichever session wrote them. #4733 r3 F15: or,
				// for this session's own record, when it retired the file's own
				// blocker entry (the rule the sibling callers use); without
				// `wholeFileClean` another session's section stays. G2 (PR #5909
				// verify): or when this write recorded the file's own entry already
				// suppressed by the disposition policy, which the gate skips.
				wholeFileClean ||
					ownBlockerRetired ||
					(inlineVerdictApplied &&
						result.inlineBlockerPolicySuppressed === true)
					? filePath
					: undefined,
				analysisRootMode,
				wholeFileClean,
				sessionId,
				checkoutInScopeAt(turnStateCwd),
			);
		}
	}
}
