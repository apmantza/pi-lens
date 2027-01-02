/**
 * Generic mutation-recording bridge for pi-lens (#2423).
 *
 * ## Trust model — explicitly advisory
 *
 * Sibling of `clients/read-bridge.ts` and it inherits that module's trust
 * model verbatim: any code sharing this Node.js process already has full access
 * to pi-lens's internal state, so the bridge is not a security boundary. What
 * it provides is a stable API surface, one place for flag and scope checks, and
 * defensive validation that catches integration bugs early.
 *
 * ## What it is for
 *
 * `clients/mutating-tool.ts` classifies mutations pi-lens SEES as tool events.
 * A producer that writes a file some other way — a co-process extension with
 * its own registered tool, or pi-lens's own `ast_grep_replace` running
 * `--update-all` — is invisible to that path. It records the mutation here
 * instead, and the same downstream bookkeeping runs: read-guard staleness
 * stamp, turn-state modified ranges, an attributed change-log receipt, and a
 * DEFERRED autofix and format pass at `agent_settled`.
 *
 * Deferred, not immediate, is deliberate: a bulk rewrite usually touches many
 * files, and formatting each one as it lands fights the producer that is still
 * writing.
 *
 * Protocol (producer side)
 * ────────────────────────
 *
 *   const bridge = (globalThis as any)[Symbol.for("pi-lens:mutation-bridge")];
 *   bridge?.recordMutation({
 *     filePath,      // absolute path
 *     kind,          // "write" (whole file authored) or "edit" (part changed)
 *     touchedLines,  // optional [start, end], 1-based inclusive
 *     editRanges,    // optional [start, end][] for a scattered multi-range edit
 *     consumer,      // optional identifier, e.g. "my-extension"
 *   });
 *
 * Check `bridge.version` before calling. A bridge whose version you do not
 * recognize is unsupported. Calling before pi-lens is loaded, or when the guard
 * is disabled, is safe: the bridge is absent or the call is dropped.
 *
 * `recordMutation` returns `true` when pi-lens took the record and `false` when
 * it dropped it (malformed payload, out-of-scope path, or a bookkeeping error),
 * so a producer can count its own drops.
 *
 * Protocol (registration side, internal to pi-lens)
 * ──────────────────────────────────────────────────
 * `registerMutationBridge` is called once from the extension factory, next to
 * `registerReadBridge`, behind a module-level singleton guard so factory
 * re-activations do not mount a second bridge. Every dep is a GETTER resolved
 * at call time, so a replaced runtime or cache manager is picked up without
 * re-registration — the same live-getter discipline the read bridge uses.
 */
import * as nodeFs from "node:fs";
import {
	type AnalysisRootMode,
	canWriteAnalysisRoot,
} from "./analysis-root.js";
import type {
	CacheManager,
	ModifiedRange,
	TurnStateOwner,
} from "./cache-manager.js";
import { recordDegradationOnce } from "./degradation-ledger.js";
import { readFileContent } from "./dispatch/runners/utils.js";
import { logLatency } from "./latency-logger.js";
import {
	classifyBridgeMutation,
	isValidRange,
	type BridgeMutationEntry,
	type MutatingToolClassification,
	type MutationKind,
} from "./mutating-tool.js";
import {
	expectationFromToolInput,
	noteAgentMutation,
} from "./fix-run-restore.js";
import { noteMutationHandled } from "./observed-mutation.js";
import type { ProjectChangeSource } from "./project-changes.js";
import {
	type BridgeActivation,
	getProcessBridge,
	rebindableProcessBridgeDeps,
	registerProcessBridge,
} from "./process-bridge.js";
import type { RuntimeCoordinator } from "./runtime-coordinator.js";
import { type LineageHandle, recordDroppedRead } from "./session-scope.js";
import { publishFormatQueued } from "./format-events-publish.js";

/** How the agent's own write/edit moves the read guard (#3524, #3525). */
export type OwnWriteStamp = {
	preWriteBinding?: import("./read-guard.js").ReadContentBinding | undefined;
	stampFileTime: boolean;
	writtenContent?: string;
	authoredRanges?: Array<[number, number]>;
	authorship?: "partial" | "whole-file" | "unknown";
	/** The write's transcript entry: its authorship survives a move to a branch that shows it (#3603). */
	toolCallId?: string;
	/** sha256 of the bytes this handler already read after the write (#2499). */
	contentHash?: string;
	/** `false` for a write no pre-write check guarded (a provider replay, #5160). */
	advanceAuthorship?: false;
};

/**
 * #5551: the steps of the classified chain's record that happen at their own
 * time, apart from the receipt ({@link recordToolResultWrite}). The chain calls
 * each one where it stands; each supplies only the facts it has there, and the
 * predicates live here. In-process only: no bridge forwards a producer's input
 * to this form.
 */
export type ToolResultPhase =
	/**
	 * #3598: a whole-package fixer (clippy --fix, dart fix) may be running over
	 * this file. Reads its bytes now, so the chain calls it before its first
	 * await and the fixer's later write cannot pass for the agent's content.
	 */
	| {
			phase: "capture";
			filePath: string | undefined;
			mutation: MutatingToolClassification | undefined;
			input: unknown;
			hostFailed: boolean;
	  }
	/** #2430: the file is accounted for, so the settled sweep re-baselines it. */
	| { phase: "handled"; filePath: string }
	/** The read-guard stamp of the call's own write. */
	| {
			phase: "stamp";
			readGuard:
				| Pick<RuntimeCoordinator["readGuard"], "recordWritten">
				| undefined;
			filePath: string;
			kind: MutationKind;
			authoredRanges: Array<[number, number]> | undefined;
			stamp: OwnWriteStamp;
			contentHash: string;
			bytesAuthored: boolean;
			/**
			 * Set for the second stamp, after the dispatch claim's await: skipped
			 * under `--no-read-guard`, and dropped with a record once the session
			 * was replaced. The first stamp's pre-image is spent by then.
			 */
			afterClaim?: {
				noReadGuard: boolean;
				sessionLive: boolean;
				session: LineageHandle;
			};
	  }
	/**
	 * The deferred autofix and format of a finished pipeline, and the
	 * `pilens:format:queued` publish. Nothing for a replaced session, a failed
	 * pipeline, bytes the agent did not author, a root the session may not
	 * write, or a file that is gone.
	 */
	| {
			phase: "after-analysis";
			runtime: RuntimeCoordinator;
			result: { isError?: boolean };
			sessionLive: boolean;
			bytesAuthored: boolean;
			analysisRootMode: AnalysisRootMode;
			autofixMode: "immediate" | "deferred";
			filePath: string;
			dispatchCwd: string;
			turnStateCwd: string;
			toolName: string;
			kind: MutationKind;
			sessionId: string | undefined;
			resolutionBasis: string;
			getFlag: (name: string, filePath?: string) => unknown;
			dbg: (msg: string) => void;
	  };

/** Stable Symbol key — identical across module reloads in the same process. */
export const MUTATION_BRIDGE_KEY: unique symbol = Symbol.for(
	"pi-lens:mutation-bridge",
);

/** Payload a producer passes when recording a mutation. */
export type MutationBridgeEntry = BridgeMutationEntry;

/** The object mounted at `globalThis[MUTATION_BRIDGE_KEY]`. */
export interface MutationBridge {
	/**
	 * Bridge API version. Check this before calling `recordMutation` — if the
	 * version is not one you recognize, treat the bridge as unsupported.
	 */
	readonly version: 1;
	/** `true` when pi-lens recorded the mutation, `false` when it dropped it. */
	recordMutation(entry: MutationBridgeEntry): boolean;
}

/** The bookkeeping surfaces the bridge drives. Every one is optional-tolerant. */
export interface MutationBridgeDeps {
	onUnavailable?: () => void;
	getRuntime(): {
		turnIndex: number;
		telemetrySessionId?: string;
		/**
		 * The live read guard. Required: the real `RuntimeCoordinator` always
		 * exposes it (a lazily-built getter), and #3677's bound needs its
		 * `currentBranchEpoch` on every call.
		 */
		readGuard: {
			/** #3677: the live epoch a forwarded epoch is validated against. */
			currentBranchEpoch: number;
			recordWritten?: (
				filePath: string,
				opts?: {
					branchEpoch?: number;
					stampFileTime?: boolean;
					advanceAuthorship?: boolean;
					toolCallId?: string;
					authoredRanges?: Array<[number, number]>;
					authorship?: "partial" | "whole-file" | "unknown";
					allowFirstAuthorship?: boolean;
				},
			) => void;
		};
		recordProjectMutation?: (args: {
			filePath: string;
			source: ProjectChangeSource;
			cwd?: string;
			changedRange?: { start: number; end: number };
			sessionId?: string | undefined;
			onAppendError?: (err: unknown) => void;
		}) => unknown;
		deferMutation?: (
			filePath: string,
			cwd: string,
			toolName: string,
			turnStateCwd: string,
			kind: "autofix" | "format",
			ownerSessionId?: string,
			originCwd?: string,
			readGuardBranchEpoch?: number,
		) => boolean;
		/**
		 * #5551: the per-call written set (`RuntimeCoordinator.noteCallWrite`).
		 * A recorded entry that names its call lands here, so the call's
		 * `tool_result` dispatches it.
		 */
		noteCallWrite?: (toolCallId: string, filePath: string) => void;
	};
	getCacheManager(): {
		addModifiedRange?: (
			filePath: string,
			range: { start: number; end: number },
			importsChanged: boolean,
			cwd: string,
			sessionId?: string | null,
			ownerKind?: TurnStateOwner["kind"],
		) => unknown;
	};
	/** Who holds the worklist entry; without it the writing pi session does. */
	turnOwner?: Pick<TurnStateOwner, "kind" | "id">;
	/** The folder that checks `filePath`: its turn-state and change-log root. */
	getProjectRoot(filePath: string): string;
	/** Formatter/language root for this file — the deferred pass's cwd. */
	getDispatchCwd(filePath: string): string;
	/** Line count used when a `write` records no explicit range. */
	countFileLines(filePath: string): number;
	/**
	 * Return `true` when the entry should be recorded. Called on EVERY
	 * `recordMutation` invocation so flag and project-root changes take effect
	 * immediately without re-registration.
	 *
	 * Path-scope ONLY (ignored/vendor/#project-root) — deliberately does not
	 * consult `no-read-guard` (#2465). That flag decides whether the
	 * read-guard staleness stamp fires (`shouldStampReadGuard` below), not
	 * whether the write happened at all; folding it in here used to drop
	 * turn-state and the change-log receipt along with the stamp, the same
	 * conflation `clients/runtime-tool-result.ts` avoids by gating
	 * `readGuard.recordWritten` alone.
	 */
	isRecordable(filePath: string): boolean;
	/**
	 * Whether the read-guard staleness stamp (`runtime.readGuard.recordWritten`)
	 * should fire for this call. Optional — omitted (e.g. in tests that don't
	 * care) defaults to `true`, preserving the stamp-always behavior every
	 * existing caller had before #2465. `no-read-guard` is the ONLY thing that
	 * should make this `false`; it must never also affect `isRecordable`
	 * above, or turn-state/the receipt silently drop with it.
	 */
	shouldStampReadGuard?(): boolean;
	/**
	 * #3598: protect the write from a running whole-package fixer. Defaults to
	 * `noteAgentMutation`. The direct LSP branch passes a no-op: it never
	 * called it before #5551 folded it onto this body, and reaching it is the
	 * writer table's G6 cell (`clients/writers.ts`), a maintainer decision.
	 */
	noteAgentMutation?: (filePath: string) => void;
	dbg?: (msg: string) => void;
	/** Test seam for the deferred-format event; defaults to the real publisher. */
	publishFormatQueued?: typeof publishFormatQueued;
}

/**
 * Validate a raw entry from an untrusted caller. Deliberately lightweight, for
 * the same reason `read-bridge.ts` gives: this is an advisory protocol between
 * same-process extensions, so the goal is catching typos and bad numbers rather
 * than enforcing a boundary. Returns the first problem, or `undefined` when the
 * entry is valid. This is the one mutation-entry validator: the v2 bridge
 * translates its facet into this shape and reports the same detail (#3654).
 */
function mutationEntryProblem(entry: unknown): string | undefined {
	if (typeof entry !== "object" || entry === null)
		return "entry must be an object";
	const e = entry as Record<string, unknown>;

	if (typeof e["filePath"] !== "string" || e["filePath"] === "")
		return "filePath must be a non-empty string";

	const kind = e["kind"];
	if (kind !== "write" && kind !== "edit")
		return 'kind must be "edit" or "write"';

	if (e["touchedLines"] !== undefined && !isValidRange(e["touchedLines"]))
		return "touchedLines must be 1-indexed [start, end]";

	const editRanges = e["editRanges"];
	if (editRanges !== undefined) {
		if (!Array.isArray(editRanges) || editRanges.length === 0)
			return "edit ranges must be a non-empty array";
		if (!editRanges.every(isValidRange))
			return "edit ranges must be 1-indexed [start, end] with start <= end";
	}

	if (e["consumer"] !== undefined && typeof e["consumer"] !== "string")
		return "consumer must be a string";

	if (
		e["importsChanged"] !== undefined &&
		typeof e["importsChanged"] !== "boolean"
	)
		return "importsChanged must be a boolean";

	if (e["deferAutofix"] !== undefined && typeof e["deferAutofix"] !== "boolean")
		return "deferAutofix must be a boolean";

	// #2430: only the observational net's two values are accepted. An unknown
	// string is rejected rather than silently downgraded, so a producer that
	// invents a provenance learns about it instead of publishing a wrong one.
	const provenance = e["provenance"];
	if (
		provenance !== undefined &&
		provenance !== "observed" &&
		provenance !== "settled-sweep"
	)
		return 'provenance must be "observed" or "settled-sweep"';

	// #4187 R4-1: the call id licenses an authorship advance, so a producer that
	// invents a non-string one must be told rather than silently downgraded to
	// "no call" (which would end an authorship the call did license).
	if (e["toolCallId"] !== undefined && typeof e["toolCallId"] !== "string")
		return "toolCallId must be a string";

	return undefined;
}

export function isValidMutationEntry(
	entry: unknown,
): entry is MutationBridgeEntry {
	return mutationEntryProblem(entry) === undefined;
}

/**
 * #3677: a foreign producer may pass the read guard's branch epoch it captured
 * before it awaited. Resolve it into the epoch the bridge forwards to both
 * consumers: `ReadGuard.recordWritten` (a concrete epoch makes the guard
 * refuse to credit a write that landed on a different branch, #3521) and
 * `RuntimeCoordinator.deferMutation`, whose `Math.max` merge a foreign value
 * must never reach (#3677's poison).
 *
 * Only an integer from 0 to the live guard's `currentBranchEpoch` is a
 * capture this scope can hold: `branchEpoch` only counts up within a scope.
 * Anything else is ignored for BOTH consumers, with one bounded degradation
 * record per session, the same fail-open-to-current treatment a producer that
 * omits the field gets. That includes a well-formed epoch ABOVE the live one
 * (#3763 item 5). #3677 round 3 read such a value as a dead session's capture
 * (a new `ReadGuard` restarts at 0 after `resetForSession`) and skipped the
 * stamp and the deferral, silently under `no-read-guard`. Session currency is
 * the entry's lineage since S3 (#3759): the one in-process producer that
 * sends an epoch, the settled sweep, sends the lineage it captured with it,
 * and the fence in {@link recordMutationThroughSeam} drops a dead session's
 * replay before this runs. A producer without a lineage cannot learn an epoch
 * at all (the bridge exposes none), so a value above the live one is
 * invented. Recorded once per session: the count is not the signal, the
 * producer bug is.
 */
function resolveReadGuardBranchEpoch(
	value: unknown,
	currentEpoch: number,
): number | undefined {
	if (value === undefined) return undefined;
	const wellFormed =
		typeof value === "number" && Number.isInteger(value) && value >= 0;
	if (wellFormed && value <= currentEpoch) return value;
	recordDegradationOnce({
		kind: "mutation-bridge-invalid-branch-epoch",
		subject: "readGuardBranchEpoch",
		// #3677 review round 1 F3: `typeof`, never `String(value)` — a
		// null-proto object has no `toString`, and the throw dropped the whole
		// record (turn state, receipt, deferral) out of the bridge's try.
		reason: wellFormed
			? `ignored a readGuardBranchEpoch above the live epoch (${value} > ${currentEpoch})`
			: `ignored a foreign readGuardBranchEpoch (typeof ${typeof value}) (current ${currentEpoch})`,
	});
	return undefined;
}

/**
 * The one range a producer's entry records, in turn state and the change
 * log. A multi-range edit records its bounding box: the change log carries one
 * range per entry. The classified chain states its hunks instead
 * ({@link recordedRanges}).
 */
function resolveChangedRange(
	classification: MutatingToolClassification,
	deps: MutationBridgeDeps,
	filePath: string,
): { start: number; end: number } {
	if (classification.touchedLines) {
		const [start, end] = classification.touchedLines;
		return { start, end };
	}
	if (classification.editRanges && classification.editRanges.length > 0) {
		const starts = classification.editRanges.map(([start]) => start);
		const ends = classification.editRanges.map(([, end]) => end);
		return { start: Math.min(...starts), end: Math.max(...ends) };
	}
	// No range stated. A write replaced the whole file, and an edit whose ranges
	// the producer could not name is treated the same way: the safe
	// over-approximation is the entire file, never an empty set.
	return { start: 1, end: Math.max(1, deps.countFileLines(filePath)) };
}

function resolveAuthorshipRanges(
	classification: MutatingToolClassification,
): Array<[number, number]> | undefined {
	if (classification.authorshipUnknown === true) return undefined;
	if (classification.editRanges && classification.editRanges.length > 0)
		return classification.editRanges;
	if (classification.touchedLines) return [classification.touchedLines];
	return undefined;
}

/** Why a mutation record was not credited to live session state (#3654). */
export type MutationRecordReason =
	| "malformed"
	| "out-of-scope"
	| "stale-lineage"
	| "bookkeeping-error";

/** The full answer {@link recordMutationOutcome} gives (#3654). */
export interface MutationRecordOutcome {
	/** v1 `recordMutation()`'s boolean: the receipt/bookkeeping was taken. */
	recorded: boolean;
	/**
	 * v2 live-state acceptance. False only for a drop, or for a retired lineage
	 * when the caller asked to reject one (`rejectStaleLineage`).
	 */
	accepted: boolean;
	/** Present when `accepted` is false. */
	reason?: MutationRecordReason;
	/** The validator's problem (or the out-of-scope path) for a drop. */
	detail?: string;
	/**
	 * Deferred kinds this call newly enqueued (a same-kind re-touch is silent),
	 * the exact population published as `pilens:format:queued` on `pi.events`.
	 */
	queued: ReadonlyArray<"autofix" | "format">;
}

/** The two drop answers that carry no bookkeeping. */
function rejectedOutcome(
	reason: "malformed" | "out-of-scope",
	detail: string,
): MutationRecordOutcome {
	return { recorded: false, accepted: false, reason, detail, queued: [] };
}

/**
 * Who wrote the bytes, and the answers that follow from it (#5551, the writer
 * table in `clients/writers.ts`).
 *
 * - `agent` (the default): a producer's own call wrote them. The receipt and
 *   the handled mark are facts about the bytes, so they land even after the
 *   session was replaced; authorship advances by the entry's provenance; a
 *   running whole-package fixer must not erase them (#3598).
 * - `drain`: pi-lens's own agent_end drain rewrote a file the session queued.
 *   It belongs to that session (#3528), so every record, the receipt and the
 *   handled mark included, lands only while it lives. It carries an
 *   authorship forward, because the drain retired a changed one immediately
 *   before writing (`retireChangedAuthorshipBeforeDrain`, #4131). Its bytes
 *   are pi-lens's, not the agent's, so a fix run never captures them: its own
 *   fixer's restore is still running when the drain records what it changed.
 * - `pipeline`: the in-band pipeline that a write's `tool_result` dispatched
 *   rewrote another file (format, autofix, a whole-package fixer). The bytes
 *   landed whatever session reads them next, so the receipt and the handled
 *   mark land as an agent's do. They are pi-lens's, so no fix-run capture.
 *   No read-guard stamp: the dispatch that wrote them re-stamps its changed
 *   files under its own authority (`dispatchPipelineAnalysis`). No deferred
 *   pass: the pipeline was the pass.
 * - `tool-result`: the classified chain's record of its own call's write
 *   (`handleToolResult`, the writer table's `tool-result` routes). It states
 *   one range per changed hunk (`hunks`). The receipt lands whatever the
 *   session, as an agent's does; turn state only while it lives. The fix-run
 *   capture and the handled mark before its first await, its own-write stamp,
 *   and the deferral after its pipeline are separate steps the chain takes at
 *   those times ({@link ToolResultPhase}). Its pipeline's rewrite of the same
 *   file records here with no hunks. The mark must not be taken again here: a
 *   settle that ran while the chain waited for its clients retired the first
 *   one, and a second mark after the wait would hide the next foreign write
 *   to the file from the sweep (#5551 r2).
 */
export type MutationWriter = "agent" | "drain" | "pipeline" | "tool-result";

/**
 * The stages each writer takes from this body ({@link MutationWriter}). No
 * writer but an agent's queues a deferred pass: their deps offer no
 * `deferMutation` (`coordinatorDeps`).
 */
const WRITER_STAGES: Record<
	MutationWriter,
	{ capture: boolean; stamp: boolean; handled: boolean }
> = {
	agent: { capture: true, stamp: true, handled: true },
	drain: { capture: false, stamp: true, handled: true },
	pipeline: { capture: false, stamp: false, handled: true },
	"tool-result": { capture: false, stamp: false, handled: false },
};

export type MutationRecordOptions = {
	/**
	 * v2 reports a retired lineage as `accepted:false` (see
	 * {@link recordMutationOutcome}).
	 */
	rejectStaleLineage?: boolean;
	/** The change-log row's label. Defaults to `agent-tool:<consumer>`. */
	source?: ProjectChangeSource;
} & (
	| { writer?: "agent" | "drain" | "pipeline"; hunks?: never }
	| {
			writer: "tool-result";
			/**
			 * One range per changed hunk, possibly none (an edit whose ranges
			 * nothing names). Turn state records each one, never their bounding
			 * box, which would widen the turn-end scope to lines the write never
			 * touched (maintainer decision on #5551, 2026-12-15). `uncounted` is a
			 * whole file nobody could read: turn state takes every line of it, and
			 * the row, which would state a length, takes no range.
			 */
			hunks: readonly ModifiedRange[] | "uncounted";
	  }
);

/** Everything the bookkeeping stages share once an entry is admitted. */
interface MutationBookkeepingContext {
	entry: MutationBridgeEntry;
	classification: ReturnType<typeof classifyBridgeMutation>;
	deps: MutationBridgeDeps;
	writer: MutationWriter;
	/** The `tool-result` writer's hunks ({@link MutationRecordOptions}). */
	hunks: readonly ModifiedRange[] | "uncounted" | undefined;
	source: ProjectChangeSource;
	runtime: ReturnType<MutationBridgeDeps["getRuntime"]>;
	filePath: string;
	projectRoot: string;
	dispatchCwd: string;
}

/**
 * The live-state decision plus the read-guard staleness stamp (#3620/#3709,
 * #2465, #3525). Returns whether the producer's session is still live and the
 * resolved branch epoch the deferred queue should carry (#3677).
 */
function stampLiveMutation(
	ctx: MutationBookkeepingContext,
	stampReadGuard: boolean,
): { sessionLive: boolean; stamp: number | undefined } {
	const { entry, classification, runtime, filePath } = ctx;
	const lineage = entry.lineage;
	let sessionLive = true;
	if (
		lineage !== undefined &&
		lineage.guardedWrite(filePath, () => true) !== true
	) {
		sessionLive = false;
		// The write's own queue-time epoch is the entry's, when it has one.
		if (stampReadGuard) {
			recordDroppedRead(
				lineage,
				entry.provenance ?? classification.toolName,
				entry.readGuardBranchEpoch ?? lineage.branchEpoch,
			);
		}
	}
	// #3677: resolve the foreign epoch BEFORE either consumer sees it, so the
	// `Math.max` merge of the deferred queue never gets a value this scope
	// cannot hold. A dead session's replay was dropped above, unresolved. A
	// writer that stamps nothing feeds neither consumer, so it reads no guard.
	const stamp =
		sessionLive && WRITER_STAGES[ctx.writer].stamp
			? resolveReadGuardBranchEpoch(
					entry.readGuardBranchEpoch,
					runtime.readGuard.currentBranchEpoch,
				)
			: undefined;
	// 1. Staleness stamp: the file changed under pi-lens, so a later edit is
	//    judged by read coverage rather than by this write.
	if (sessionLive && stampReadGuard)
		runStage(ctx, "stamp", () => stampReadGuardWrite(ctx, stamp));
	return { sessionLive, stamp };
}

function stampReadGuardWrite(
	ctx: MutationBookkeepingContext,
	stamp: number | undefined,
): void {
	const { entry, classification, runtime, filePath } = ctx;
	{
		const authoredRanges = resolveAuthorshipRanges(classification);
		runtime.readGuard.recordWritten?.(filePath, {
			...(stamp !== undefined && { branchEpoch: stamp }),
			// A process bridge reports a mutation, not the bytes delivered to the
			// conversation. Credit authorship, but leave FileTime at its last
			// conversation-backed observation (#3865).
			stampFileTime: false,
			// Nor may it re-baseline an existing authorship over bytes it wrote
			// around (#4131, #4187 R2-4): only the observed replay had a
			// pre-write check, its tool_call's retire. The rest (a co-process
			// producer, ast_grep_replace or an LSP edit) may create a first
			// authorship; settled-sweep drift never does (#4210). A drain retired
			// a changed authorship just before it wrote: the pre-write check
			// `recordWritten` reads from an omitted flag.
			...(ctx.writer !== "drain" && {
				advanceAuthorship: entry.provenance === "observed",
			}),
			// A first bridge credit is limited to the producer's reported range;
			// settled-sweep drift has no producer evidence and may not create one.
			...(authoredRanges !== undefined && { authoredRanges }),
			authorship:
				authoredRanges !== undefined
					? "partial"
					: entry.kind === "write"
						? "whole-file"
						: "unknown",
			allowFirstAuthorship: entry.provenance !== "settled-sweep",
			// #4187 R4-1: and an observed replay advances only a path its OWN
			// call licensed at tool_call (`ReadGuard.noteCheckedPaths`), since a
			// tool writes a set wider than the one it named. An entry with no
			// call (a co-process producer, a server-initiated edit) names none.
			...(entry.toolCallId !== undefined && { toolCallId: entry.toolCallId }),
		});
	}
}

/** The bookkeeping stages a dependency can throw from (#5592 review r1 F1). */
type MutationStage = "stamp" | "turn-state" | "deferral";

/**
 * Run one stage so its throw does not cost the others: a turn-state write
 * that cannot create its directory must still leave the receipt and the
 * handled mark (#2465), as the direct LSP branch did before #5551 folded it
 * here. One record per stage per session; the path and error go in the
 * reason. Returns false when the stage threw.
 */
function runStage(
	ctx: MutationBookkeepingContext,
	stage: MutationStage,
	run: () => void,
): boolean {
	try {
		run();
		return true;
	} catch (err) {
		ctx.deps.dbg?.(
			`mutation_bridge: ${stage} failed for ${ctx.filePath}: ${err}`,
		);
		recordDegradationOnce({
			kind: "mutation-bridge-stage-failed",
			subject: stage,
			reason: `the ${stage} stage of a mutation record threw for ${ctx.filePath}; the other stages still ran: ${err}`,
		});
		return false;
	}
}

/**
 * The turn-state ranges and the change-log row's range. A producer's entry
 * gives one ({@link resolveChangedRange}). The classified chain gives its
 * hunks: each is a turn range, and its row keeps a range only when there is
 * exactly one, as the chain's row always did; several hunks have no one range
 * that is not wider than the write.
 */
function recordedRanges(ctx: MutationBookkeepingContext): {
	turn: readonly ModifiedRange[];
	receipt: ModifiedRange | undefined;
} {
	if (ctx.hunks === undefined) {
		const range = resolveChangedRange(
			ctx.classification,
			ctx.deps,
			ctx.filePath,
		);
		return { turn: [range], receipt: range };
	}
	if (ctx.hunks === "uncounted")
		return {
			turn: [{ start: 1, end: Number.MAX_SAFE_INTEGER }],
			receipt: undefined,
		};
	return {
		turn: ctx.hunks,
		receipt: ctx.hunks.length === 1 ? ctx.hunks[0] : undefined,
	};
}

/** Turn state (2) and the attributed change-log receipt (3), then the handled mark. */
function applyTurnAndChangeLog(
	ctx: MutationBookkeepingContext,
	sessionLive: boolean,
): void {
	const { entry, deps, runtime, filePath, projectRoot } = ctx;
	const ranges = recordedRanges(ctx);
	if (sessionLive) {
		runStage(ctx, "turn-state", () => {
			const cacheManager = deps.getCacheManager();
			for (const range of ranges.turn)
				cacheManager.addModifiedRange?.(
					filePath,
					range,
					entry.importsChanged ?? false,
					projectRoot,
					deps.turnOwner?.id ?? entry.sessionId ?? runtime.telemetrySessionId,
					...(deps.turnOwner ? [deps.turnOwner.kind] : []),
				);
		});
	}
	// A drain's receipt is its session's (#3528): a replaced one gets none.
	if (!sessionLive && ctx.writer === "drain") return;
	// The receipt is not a stage: when it throws the record was not taken, so
	// the rest is skipped, the handled mark included, and the settled sweep
	// still sees the bytes as drift to replay.
	runtime.recordProjectMutation?.({
		filePath,
		source: ctx.source,
		cwd: projectRoot,
		changedRange: ranges.receipt,
		// #4943: the writing session's change-log row (the turn-state range above
		// reads the same entry field).
		sessionId: entry.sessionId,
		onAppendError: (err) =>
			deps.dbg?.(`mutation_bridge: change log append failed: ${err}`),
	});
	// #2430: this file is now accounted for this run, so the `agent_settled`
	// sweep re-baselines it instead of reporting the same bytes as drift no tool
	// call explains. It sits OUTSIDE the `deferAutofix` guard below and must stay
	// there (#2465): "pi-lens accounted for this write" and "pi-lens will also
	// format this file later" are different questions. The classified chain
	// marked its file before its first await, and a second mark after its waits
	// would outlive a settle that retired the first.
	if (WRITER_STAGES[ctx.writer].handled) noteMutationHandled(filePath);
}

/**
 * 4. Deferred autofix and format at `agent_settled` — never immediate. Pushes
 * into the caller's array so a throw mid-loop keeps the kinds already queued.
 */
function queueDeferredMutation(
	ctx: MutationBookkeepingContext,
	sessionLive: boolean,
	stamp: number | undefined,
	queued: Array<"autofix" | "format">,
): void {
	const { entry, classification, runtime, filePath, projectRoot, dispatchCwd } =
		ctx;
	if (!sessionLive || entry.deferAutofix === false) return;
	for (const kind of ["autofix", "format"] as const) {
		const landed = runtime.deferMutation?.(
			filePath,
			dispatchCwd,
			classification.toolName,
			projectRoot,
			kind,
			// #4943: the writing session owns the record, so its own settle drains
			// it (the same owner the turn-state range above reads).
			entry.sessionId ?? runtime.telemetrySessionId,
			projectRoot,
			// #3521: the settled sweep's epoch, so a record it queues after
			// a /tree is not credited to the new branch. #3677: a value this
			// scope cannot hold is dropped (undefined), so the merge uses the
			// current epoch.
			stamp,
		);
		if (landed) queued.push(kind);
	}
}

/**
 * The liveness decision, then the stages: stamp, turn state and deferral
 * each under `runStage`, and the change-log receipt in the producer's try.
 * A liveness, changed-range or receipt throw still ends the record.
 */
function runMutationBookkeeping(
	ctx: MutationBookkeepingContext,
	queued: Array<"autofix" | "format">,
): boolean {
	// A `pipeline` writer's dispatch, and the classified chain, stamp their
	// own files.
	const stampReadGuard =
		WRITER_STAGES[ctx.writer].stamp &&
		(ctx.deps.shouldStampReadGuard?.() ?? true);
	const { sessionLive, stamp } = stampLiveMutation(ctx, stampReadGuard);
	applyTurnAndChangeLog(ctx, sessionLive);
	runStage(ctx, "deferral", () =>
		queueDeferredMutation(ctx, sessionLive, stamp, queued),
	);
	return sessionLive;
}

/**
 * The mutation-recording body, exported so tests drive it against a real
 * `RuntimeCoordinator` and `CacheManager` without mounting the global
 * singleton.
 *
 * Returns the richer outcome (#3654) the unified bridge needs: the v1 boolean
 * the frozen shim still returns, the v2 live-state acceptance, and the kinds
 * this call newly enqueued for the deferred pass.
 *
 * `rejectStaleLineage` changes only the answer. A retired lineage still runs
 * the same bookkeeping (receipt, handled mark, deferral skip) either way; v2
 * reports it as `accepted:false, reason:"stale-lineage"` while the frozen v1
 * shim keeps the historical `recorded:true` it has always returned.
 *
 * #5551: the in-process recorders fold here. `source` names their change-log
 * row, and `writer` (see {@link MutationWriter}) is the one discriminator the
 * agent_end drain differs on. The bridges never pass either, so a producer
 * cannot choose its own label or a drain's liveness rule.
 *
 * Called with a {@link ToolResultPhase} alone, it runs that one step. Every
 * bridge passes deps, so a producer's entry never takes that form.
 */
export function recordMutationOutcome(step: ToolResultPhase): void;
export function recordMutationOutcome(
	entry: unknown,
	deps: MutationBridgeDeps,
	opts?: MutationRecordOptions,
): MutationRecordOutcome;
export function recordMutationOutcome(
	entry: unknown,
	deps?: MutationBridgeDeps,
	opts?: MutationRecordOptions,
): MutationRecordOutcome | void {
	if (deps === undefined) return runToolResultPhase(entry as ToolResultPhase);
	const problem = mutationEntryProblem(entry);
	if (problem !== undefined) {
		deps.dbg?.(`mutation_bridge: dropped malformed entry: ${problem}`);
		return rejectedOutcome("malformed", problem);
	}
	const valid = entry as MutationBridgeEntry;
	if (!deps.isRecordable(valid.filePath)) {
		deps.dbg?.(`mutation_bridge: out of scope ${valid.filePath}`);
		return rejectedOutcome("out-of-scope", valid.filePath);
	}
	const outcome = runAdmittedMutation(valid, deps, opts);
	if (outcome.queued.length > 0) publishQueued(valid, deps, outcome.queued);
	return outcome;
}

function runToolResultPhase(step: ToolResultPhase): void {
	switch (step.phase) {
		case "capture":
			if (step.mutation && step.filePath && !step.hostFailed)
				noteAgentMutation(
					step.filePath,
					expectationFromToolInput(step.input, step.mutation.kind),
				);
			return;
		case "handled":
			noteMutationHandled(step.filePath);
			return;
		case "stamp":
			stampToolResultWrite(step);
			return;
		case "after-analysis":
			queueAfterAnalysis(step);
	}
}

function stampToolResultWrite(
	step: Extract<ToolResultPhase, { phase: "stamp" }>,
): void {
	const { afterClaim, authoredRanges, filePath } = step;
	if (!step.bytesAuthored || afterClaim?.noReadGuard) return;
	if (afterClaim && !afterClaim.sessionLive) {
		recordDroppedRead(
			afterClaim.session,
			"tool-result",
			afterClaim.session.branchEpoch,
		);
		return;
	}
	step.readGuard?.recordWritten?.(filePath, {
		authorship:
			step.kind === "write"
				? "whole-file"
				: authoredRanges !== undefined
					? "partial"
					: "unknown",
		...(authoredRanges !== undefined && { authoredRanges }),
		...step.stamp,
		// No second write occurred during bootstrap; its pre-image is spent.
		...(afterClaim && { preWriteBinding: undefined }),
		contentHash: step.contentHash,
	});
}

function queueAfterAnalysis(
	step: Extract<ToolResultPhase, { phase: "after-analysis" }>,
): void {
	const {
		runtime,
		result,
		autofixMode,
		filePath,
		dispatchCwd,
		turnStateCwd,
		toolName,
		sessionId,
		resolutionBasis,
		analysisRootMode,
		getFlag,
		dbg,
	} = step;
	// #4689 item 9: `deferMutation` refuses a root the session may not write
	// (an adopted project) and queues nothing, so no queue claim (the phase
	// row, the debug lines, `formatQueued`) is made for a root it refuses. One
	// predicate serves both blocks.
	const mayDefer = canWriteAnalysisRoot(analysisRootMode);
	let autofixNewlyQueued = false;
	if (
		step.sessionLive &&
		!result.isError &&
		step.bytesAuthored &&
		mayDefer &&
		autofixMode === "deferred" &&
		nodeFs.existsSync(filePath)
	) {
		autofixNewlyQueued =
			(runtime as Partial<RuntimeCoordinator>).deferMutation?.call(
				runtime,
				filePath,
				dispatchCwd,
				toolName,
				turnStateCwd,
				"autofix",
				sessionId,
				resolutionBasis,
				undefined,
				analysisRootMode,
			) ?? false;
		dbg(`tool_result: queued deferred autofix for ${filePath}`);
	}
	let formatQueued = false;

	if (
		step.sessionLive &&
		!result.isError &&
		step.bytesAuthored &&
		mayDefer &&
		!getFlag("no-autoformat", filePath) &&
		(autofixMode === "deferred" || !getFlag("immediate-format")) &&
		nodeFs.existsSync(filePath)
	) {
		const isNewlyQueued = runtime.deferFormat(
			filePath,
			dispatchCwd,
			toolName,
			turnStateCwd,
			sessionId,
			resolutionBasis,
			analysisRootMode,
		);
		formatQueued = true;
		dbg(`tool_result: queued deferred format for ${filePath}`);
		logLatency({
			type: "phase",
			toolName,
			filePath,
			phase: "deferred_format_queued",
			durationMs: 0,
			metadata: { cwd: dispatchCwd },
		});
		// Publish a file's first queue entry and each newly added kind. A same-kind
		// re-touch before agent_end carries no new information and stays silent.
		if (isNewlyQueued || autofixNewlyQueued) {
			publishDeferredQueue(
				step,
				autofixMode === "deferred" ? ["autofix", "format"] : ["format"],
			);
		}
	}
	if (autofixNewlyQueued && !formatQueued) {
		publishDeferredQueue(step, ["autofix"]);
	}
}

/** One `pilens:format:queued` publish with the queued record's identity. */
function publishDeferredQueue(
	step: Extract<ToolResultPhase, { phase: "after-analysis" }>,
	kinds: Array<"autofix" | "format">,
): void {
	const identity = step.runtime.deferredFormatIdentity?.(step.filePath);
	publishFormatQueued({
		filePath: step.filePath,
		cwd: step.dispatchCwd,
		// The v1 `pilens:format:queued` payload declares
		// `tool: "write" | "edit"`, so a third-party tool publishes under
		// its KIND rather than its name. Widening the published field is a
		// public-API decision tracked in #2421; until then the kind is the
		// honest projection.
		tool: step.kind,
		dbg: step.dbg,
		kinds,
		...(identity === undefined
			? {}
			: {
					...(identity.ownerSessionId === undefined
						? {}
						: { ownerSessionId: identity.ownerSessionId }),
					turnIndex: identity.turnIndex,
					batchId: identity.batchId,
				}),
	});
}

/**
 * #3654: announce the files this call newly queued for the deferred pass
 * (`pilens:format:queued`, the v1 event drop #3650), for every producer:
 * the v1 shim and the v2 bridge both reach this one body. Fire-and-forget.
 */
function publishQueued(
	entry: MutationBridgeEntry,
	deps: MutationBridgeDeps,
	queued: ReadonlyArray<"autofix" | "format">,
): void {
	const publish = deps.publishFormatQueued ?? publishFormatQueued;
	try {
		publish({
			filePath: entry.filePath,
			cwd: deps.getDispatchCwd(entry.filePath),
			tool: entry.kind,
			kinds: [...queued],
			...(deps.dbg !== undefined && { dbg: deps.dbg }),
		});
	} catch (err) {
		deps.dbg?.(
			`mutation_bridge: format-queued publish failed for ${entry.filePath}: ${err}`,
		);
	}
}

/** The bookkeeping for a valid, in-scope entry. */
function runAdmittedMutation(
	entry: MutationBridgeEntry,
	deps: MutationBridgeDeps,
	opts: MutationRecordOptions | undefined,
): MutationRecordOutcome {
	const writer = opts?.writer ?? "agent";
	// #3598: an observed or bridged producer's write is an agent mutation a
	// running whole-package fixer must not erase. Read it before the bookkeeping.
	if (WRITER_STAGES[writer].capture)
		(deps.noteAgentMutation ?? noteAgentMutation)(entry.filePath);

	const classification = classifyBridgeMutation(entry);
	const ctx: MutationBookkeepingContext = {
		entry,
		classification,
		deps,
		writer,
		hunks: opts?.hunks,
		source: opts?.source ?? `agent-tool:${classification.toolName}`,
		runtime: deps.getRuntime(),
		filePath: entry.filePath,
		projectRoot: deps.getProjectRoot(entry.filePath),
		dispatchCwd: deps.getDispatchCwd(entry.filePath),
	};
	const queued: Array<"autofix" | "format"> = [];
	let sessionLive = true;
	try {
		sessionLive = runMutationBookkeeping(ctx, queued);
	} catch (err) {
		// Bookkeeping must never break a producer's own write path.
		deps.dbg?.(`mutation_bridge: recording failed for ${ctx.filePath}: ${err}`);
		return {
			recorded: false,
			accepted: false,
			reason: "bookkeeping-error",
			detail: `${err}`,
			queued,
		};
	}
	// #5551: the receipt was taken, so the call that wrote this file learns of
	// it at its `tool_result`, the one channel every producer's write reaches.
	if (entry.toolCallId !== undefined)
		ctx.runtime.noteCallWrite?.(entry.toolCallId, ctx.filePath);
	const accepted = sessionLive || opts?.rejectStaleLineage !== true;
	return accepted
		? { recorded: true, accepted: true, queued }
		: { recorded: true, accepted: false, reason: "stale-lineage", queued };
}

/** What a coordinator-side writer names to build its deps. */
export interface CoordinatorWrite {
	runtime: RuntimeCoordinator;
	cacheManager: CacheManager;
	session: LineageHandle;
	filePath: string;
	/** The turn-state cwd, which the change-log row is appended in. */
	turnStateCwd: string;
	source: ProjectChangeSource;
	/** #4943: the session that owns the records. */
	sessionId: string | undefined;
	/** The worklist's owner, for a host that is not a pi session (#6776). */
	turnOwner?: Pick<TurnStateOwner, "kind" | "id">;
	getFlag: (name: string, filePath?: string) => unknown;
	dbg: (msg: string) => void;
}

/**
 * #5551: the deps a writer inside this process records through, built from
 * the coordinator and the cache, so no caller copies them. Every row lands in
 * `turnStateCwd`. The runtime view has no `deferMutation` and no
 * `noteCallWrite`: none of these writers queues a further pass or names a
 * call whose written set is still open.
 */
function coordinatorDeps(
	args: CoordinatorWrite,
	countFileLines: () => number,
): MutationBridgeDeps {
	const { runtime } = args;
	return {
		getRuntime: () => ({
			turnIndex: runtime.turnIndex,
			telemetrySessionId: runtime.telemetrySessionId,
			// Read only once the seam found the session live: a replaced
			// session's guard must not be created for it (#3528).
			get readGuard() {
				return runtime.readGuardFor(args.sessionId);
			},
			recordProjectMutation: (mutation) =>
				(runtime as Partial<RuntimeCoordinator>).recordProjectMutation?.call(
					runtime,
					mutation,
				),
		}),
		getCacheManager: () => args.cacheManager,
		...(args.turnOwner && { turnOwner: args.turnOwner }),
		getProjectRoot: () => args.turnStateCwd,
		getDispatchCwd: () => args.turnStateCwd,
		countFileLines,
		// Each caller records only a file its own scope admitted: the chain
		// past its root and ignore checks, a drain or the pipeline a file a
		// recorded write dispatched or queued. An adopted root runs neither.
		isRecordable: () => true,
		shouldStampReadGuard: () => !args.getFlag("no-read-guard"),
		dbg: args.dbg,
	};
}

/**
 * #5551: the classified chain's record of its own call's write, as the
 * `tool-result` writer ({@link MutationWriter}): one turn range per hunk while
 * the session lives, and the change-log row whatever the session. The chain
 * reads the hunks and the import change from the call (a host diff, an
 * adapter's ranges, or the whole file) before it calls this. It names no
 * call id: the chain claimed the call's written set before this runs. A root
 * the session may not write (an adopted project) records nothing.
 */
export function recordToolResultWrite(
	args: CoordinatorWrite & {
		kind: "write" | "edit";
		hunks: readonly ModifiedRange[] | "uncounted";
		importsChanged: boolean;
		analysisRootMode: AnalysisRootMode;
	},
): MutationRecordOutcome {
	if (!canWriteAnalysisRoot(args.analysisRootMode))
		return rejectedOutcome("out-of-scope", args.filePath);
	return recordMutationOutcome(
		{
			filePath: args.filePath,
			kind: args.kind,
			importsChanged: args.importsChanged,
			// No producer name: `source` labels the row, and the stages that
			// read the name (the stamp, the deferral) are the chain's own.
			lineage: args.session,
			...(args.sessionId !== undefined && { sessionId: args.sessionId }),
		},
		// Never read: the hunks are the range.
		coordinatorDeps(args, () => 1),
		{ writer: "tool-result", source: args.source, hunks: args.hunks },
	);
}

/**
 * #5551: a file pi-lens itself rewrote, recorded through the one body. The
 * agent_end drain records as the `drain` writer and the in-band pipeline as
 * the `pipeline` writer ({@link MutationWriter}).
 *
 * The whole file is the range, read once here: an unreadable file counts
 * one line and reports no import change.
 */
export function recordPiLensWrite(
	args: CoordinatorWrite & {
		writer: "drain" | "pipeline";
		/** A drain's record: the epoch its write was queued at (#3521). */
		queuedAt?: { readGuardBranchEpoch: number };
	},
): MutationRecordOutcome {
	const { filePath } = args;
	const content = readFileContent(filePath);
	return recordMutationOutcome(
		{
			filePath,
			kind: "write",
			importsChanged: content !== undefined && /^import\s/m.test(content),
			// The producer name a drain's dropped credit is counted under
			// (`deferred-<source>`, #3611 F1).
			consumer:
				args.writer === "drain" ? `deferred-${args.source}` : args.source,
			lineage: args.session,
			...args.queuedAt,
			...(args.sessionId !== undefined && { sessionId: args.sessionId }),
		},
		coordinatorDeps(args, () =>
			content === undefined ? 1 : content.split("\n").length,
		),
		{ writer: args.writer, source: args.source },
	);
}

/**
 * The v1 `recordMutation()` boolean answer, over the same one body. A v1
 * caller sees only that boolean, so an out-of-scope drop is recorded here,
 * once per producer, with the path (#4140); the v2 io-bridge records its own
 * `io-bridge-mutate-dropped` for the same outcome and must not get a second
 * row (#4185 round 1, F5).
 */
export function recordMutationThroughSeam(
	entry: unknown,
	deps: MutationBridgeDeps,
): boolean {
	const outcome = recordMutationOutcome(entry, deps);
	if (outcome.reason === "out-of-scope") {
		// The entry's producer name, read the way the validator above reads it.
		const producer = (entry as Record<string, unknown> | null)?.["consumer"];
		recordDegradationOnce({
			kind: "mutation-bridge-out-of-scope",
			subject: `${typeof producer === "string" ? producer : "unknown"}:out-of-scope`,
			reason: `${outcome.detail ?? "<unknown path>"}: the producer's path is outside the project or unresolvable; bridge bookkeeping was not admitted`,
		});
	}
	return outcome.recorded;
}

/**
 * Identity for a direct registration that does not name the activation its
 * deps were built for (unit tests). A real activation passes the live
 * `RuntimeCoordinator` (`deps.getRuntime()`), so a fresh module graph rebinds
 * the shared deps cell (`rebindableProcessBridgeDeps`, #4169).
 */
const DEFAULT_ACTIVATION = Symbol("pi-lens:mutation-bridge-activation");

/**
 * Mount the bridge singleton. Call once from inside the extension factory,
 * protected by the caller's module-level flag. Subsequent calls are no-ops
 * (first-wins, `clients/process-bridge.ts` owns the mount body — see that
 * module's header, #2437).
 *
 * `activation` is the identity the `deps` were built for. A call carrying a
 * new one rebinds the shared deps cell, so a `/reload` that re-evaluates the
 * module graph keeps the mounted bridge pointed at the live runtime (#4169).
 */
export function registerMutationBridge(
	deps: MutationBridgeDeps,
	activation: BridgeActivation = DEFAULT_ACTIVATION,
): void {
	const currentDeps = rebindableProcessBridgeDeps(
		"mutation-bridge-deps",
		1,
		activation,
		deps,
	);
	registerProcessBridge(MUTATION_BRIDGE_KEY, (): MutationBridge => ({
		version: 1 as const,
		recordMutation(entry: MutationBridgeEntry): boolean {
			// #3654: the v1 shim calls the one bookkeeping body the v2 bridge
			// also calls, so it gains the `pilens:format:queued` publish with no
			// translation through v2. A retired lineage keeps the v1 answer
			// (`true`: the receipt was taken).
			const liveDeps = currentDeps();
			if (!liveDeps) {
				deps.onUnavailable?.();
				return false;
			}
			return recordMutationThroughSeam(entry, liveDeps);
		},
	}));
}

/**
 * The mounted bridge, or `undefined` when pi-lens has not registered one (or
 * a differently-versioned bridge is mounted, or the mounted value is missing
 * `recordMutation`).
 *
 * In-repo producers use this instead of reaching for `globalThis` themselves,
 * so there is one spelling of the key and one version check.
 */
export function getMutationBridge(): MutationBridge | undefined {
	const candidate = getProcessBridge<MutationBridge>(MUTATION_BRIDGE_KEY, 1);
	return typeof candidate?.recordMutation === "function"
		? candidate
		: undefined;
}
