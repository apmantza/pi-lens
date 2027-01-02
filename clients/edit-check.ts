/**
 * The checks of one edit that landed (#6776): `runPipeline` over what the
 * session already knows of the file. A host brings the edit, its session and
 * what only it has (a transcript, an abort signal); the rest comes from the
 * coordinator. What the result means for the session is
 * `publishEditVerdict`'s (`edit-verdict.ts`).
 */
import type { AnalysisRootMode } from "./analysis-root.js";
import { type CascadeWrite, noteCascadeWrite } from "./cascade-format.js";
import { getFormatService } from "./format-service.js";
import { holdBlockersOverOwnWrite } from "./own-write-blockers.js";
import {
	type PipelineContext,
	type PipelineDeps,
	type PipelineResult,
	runPipeline,
} from "./pipeline.js";
import { runInFileProject } from "./project-code-admission.js";
import type { RuntimeCoordinator } from "./runtime-coordinator.js";
import {
	type LineageHandle,
	sessionFencedFixedThisTurn,
} from "./session-scope.js";
import { scheduleWordIndexPersist } from "./word-index.js";

export type EditToCheck = Pick<
	PipelineContext,
	| "signal"
	| "inlineDeliveryAvailable"
	| "filePath"
	| "toolName"
	| "autofixMode"
	| "allowAutonomousWriters"
	| "bytesAuthored"
	| "withheldEvidence"
	| "modifiedRanges"
	| "transcript"
	| "getFlag"
	| "getFlagSource"
	| "dbg"
	| "cascadeOwner"
	| "checkDependents"
	| "onFixRunLoss"
> &
	Required<Pick<PipelineContext, "canDeliverLater">>;

export interface EditChecker {
	runtime: RuntimeCoordinator;
	/** The language or tool root of the file. */
	dispatchCwd: string;
	turnStateCwd: string;
	analysisRootMode: AnalysisRootMode;
	writeIndex: number;
	/** #3540 r2: the order turn `writeIndex` was drawn in. */
	writeOrderTurn: number;
	/** #3512: captured by the host before its first await. */
	session: LineageHandle;
	/**
	 * #6226: whose autofix mark it is, which can be another scope than
	 * `session` (the coordinator's, the primary's): that one is only the fence.
	 */
	markScopeId: number;
	/** #4943: the writing session; the coordinator's when left out. */
	sessionId: string | undefined;
	clients: Pick<PipelineDeps, "biomeClient" | "ruffClient">;
}

/**
 * Start the checks. Synchronous, so a host can register the run before
 * anything else sees the file. Read `write` after `run` settled: it is the
 * claim on the bytes the checks read last.
 */
export function checkEdit(
	edit: EditToCheck,
	checker: EditChecker,
): { run: Promise<PipelineResult>; write: () => CascadeWrite } {
	const { runtime, dispatchCwd, turnStateCwd, writeIndex, session } = checker;
	const { filePath } = edit;
	// #3763 r2: `runAutofix` marks the file fixed after its fixer awaits; a
	// replaced session's mark would skip the next session's own autofix of
	// that file (the #3576 facade of the agent_end drain, for this caller).
	const fixedThisTurn = sessionFencedFixedThisTurn(
		runtime.fixedThisTurn,
		session,
		checker.markScopeId,
	);
	// #5804: the write has no verdict until a run publishes one a language
	// server answered for, so a crash, timeout or abort leaves the file's
	// pending cascade errors standing at turn end.
	let write = noteCascadeWrite(filePath, []);
	const run = runInFileProject(filePath, turnStateCwd, () =>
		runPipeline(
			{
				...edit,
				cwd: dispatchCwd,
				projectRoot: turnStateCwd,
				analysisRootMode: checker.analysisRootMode,
				// #4484 r2: read when the dispatch returns, so a collect-later answer
				// absorbed meanwhile is part of what the run carries forward.
				priorInlineBlockers: () =>
					runtime.blockers.getInlineBlockerDiagnostics(filePath),
				// #4484 round 3: what those blockers' lines refer to.
				priorAnalysisAnchor: () => runtime.blockers.getAnalysisAnchor(filePath),
				ownWrite: holdBlockersOverOwnWrite(runtime),
				telemetry: {
					model: runtime.telemetryModel,
					// #4943: the writing session, which the log rows and a collect-later
					// answer (`PendingRunnerFindings.sessionId`) are keyed by.
					sessionId: checker.sessionId ?? runtime.telemetrySessionId,
					turnIndex: runtime.turnIndex,
					writeIndex,
					orderTurn: checker.writeOrderTurn,
					modelId: runtime.telemetryModelId,
					provider: runtime.telemetryProviderId,
				},
				// #451: hand the deferred cascade live sequence accessors so the
				// review-graph builder can skip its per-build O(project) sweep when
				// only pi-observed edits happened. projectSeq is a function because the
				// cascade runs after this returns (#450) — read current, not captured.
				seqState: {
					projectSeq: () => runtime.projectSeq,
					getFilesChangedSince: (seq: number) =>
						runtime.getFilesChangedSince(seq),
				},
				// The settle clock is live because the deferred cascade may reach its
				// budget derivation before or after turn_end starts waiting.
				turnEndCascadeSettleStart: () => runtime.getTurnEndCascadeSettleStart(),
				// #348 phase 2: live reference so the deferred cascade can update the
				// warm word index in place at the same seam as the graph rebuild.
				// `runPipeline` hands it to the cascade before it returns.
				wordIndex: runtime.wordIndex,
				onWordIndexUpdated: (index) => {
					scheduleWordIndexPersist(dispatchCwd, index, edit.dbg);
				},
				sessionGeneration: session,
				// #3559: the re-token's turn, read when it is drawn.
				nextWriteIndex: () => {
					// #5834 r3: the claim follows the token to the re-read bytes, so a
					// write after the re-read detaches it and one before it does not.
					write = write.reread();
					return {
						turnIndex: runtime.turnIndex,
						orderTurn: runtime.writeOrderTurn,
						writeIndex: runtime.nextWriteIndex(),
					};
				},
			},
			{ ...checker.clients, getFormatService, fixedThisTurn },
		),
	);
	return { run, write: () => write };
}
