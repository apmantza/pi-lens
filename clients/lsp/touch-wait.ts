/**
 * #6758 slice 4: one question, one owner. "This file went to these servers:
 * what does each one say, and how sure is that?" The budgets, the wait per
 * server, first contact, the primaries' phase, the helper grace, the lapse and
 * its latch, the silence gate, the progress window and the merge.
 *
 * `LSPService.touchFile` keeps who is asked, the send, what is still owed, the
 * verdict and its rows. It hands over one {@link ServerTouch} record per server
 * and reads the answers off the records and the returned {@link AnswerOutcome}.
 */

import { logLatency } from "../latency-logger.js";
import {
	incrementDegradationCount,
	recordDegradationOnce,
} from "../degradation-ledger.js";
import { shouldPreferPullOnlyDiagnostics } from "../lsp-budget.js";
import { RUNTIME_CONFIG } from "../runtime-config.js";
import {
	bounded,
	combineAbortSignals,
	untilAborted,
	withDeadline,
} from "../deadline-utils.js";
import { HOOK_WALL_BUDGET_MS } from "../hook-budgets.js";
import { getAmbientAbortSignal } from "../safe-spawn.js";
import {
	type AnswerAtMerge,
	type AuxiliaryWaitEvidence,
	attributeDiagnostics,
	auxiliaryCoverageGap,
	auxiliaryPublicationEvidence,
	type AuxiliaryWaitOutcome,
	type StoredAuxiliaryAnswer,
	type StoredDiagnosticBinding,
} from "./diagnostic-binding.js";
import {
	captureAuxPublicationBacklog,
	markPendingAuxiliaryCoverage,
	markUnpublishedScan,
	napiFallbackCoveredSince,
} from "./pending-aux-coverage.js";
import type {
	LSPClientInfo,
	LSPDiagnostic,
	PushWaitOutcome,
} from "./client.js";
import type {
	LSPClientAcquisitionOutcome,
	SpawnedServer,
} from "./client-registry.js";
import type { DriftSweepOptions, DriftSweepResult } from "./document-drift.js";
import type {
	LSPDiagnosticsMode,
	LSPTouchClientScope,
	LSPTouchFileOptions,
} from "./index.js";
import { isAuxiliary } from "./server-traits.js";
import { auxWaitBudgetMs, readEnvAuxGraceMs } from "./auxiliary-lifecycle.js";
import { serverReportsNoDiagnostics } from "./wait-policy/no-diagnostics.js";
import { readEnvDiagnosticsWaitMs } from "./wait-policy/server-wait.js";
import { confirmSilence } from "./wait-policy/silence-gate.js";
import {
	classifyServerWaitTier,
	getStrategy,
	measuredQuietWindowMs,
	type LSPCapabilitySnapshot,
	type SilentServer,
} from "./wait-policy/index.js";
import { classifyCascadeWaitTier as classifyCascadeLaneTier } from "./cascade-tier.js";
import { publicationLeavesErrorsOpen } from "./diagnostic-evidence.js";
import {
	attemptTsserverSyncDiagnostics,
	TSSERVER_REQUEST_COMMAND,
	canAskTsserver,
	type TsserverHeldSend,
} from "./tsserver-sync.js";
import { getSuccessfulLspSpawnDurationMs } from "./spawn-history.js";

/**
 * #6597: which connections last replied `null` to the tsserver ask. vtsls 0.3.0
 * advertises the command and replies so to every ask, so its publication is all
 * there will be. Written by {@link tsserverSyncChannel} only, which carries the
 * asks of a touch and of {@link LSPService.confirmCachedAnswer}. The ask of
 * `lsp_diagnostics` goes through {@link LSPService.executeCommand} and is not
 * recorded. An ask with no reply says nothing and leaves it. Keyed by the client, so a restart or a
 * reconnect starts with none.
 */
const nullReplies = new WeakMap<LSPClientInfo, boolean>();

/** #6597: did this connection last reply `null` to the tsserver ask? */
export function repliedNullToAsk(client: LSPClientInfo): boolean {
	return nullReplies.get(client) === true;
}

/**
 * #3501: the #707 tsserver sync confirm, asked of ONE client instance: the one
 * the touch wrote to. Routed through the service, the question went to whatever
 * client the registry held for the file by then; after a mid-wait crash that was
 * a replacement never sent this touch's content, answering from the file on
 * disk. A dead client does not execute (`runReadOnlyServerCommand`), so the
 * confirm then finds no answer and the touch stays inconclusive.
 *
 * #6015: the read-only channel. The confirm runs on every default-path TS
 * edit, and the mutation channel opened the `workspace/applyEdit` window for
 * it and held it on a 30 s backstop with no abort. Each request ends at the
 * touch's `deadlineAt` (the read-only probe ceiling when undefined) or on its
 * abort, is cancelled on the wire, and none goes out once the deadline passed.
 *
 * #6015 r3 (CodeRabbit CMzPW): the channel names the settings this client
 * sent, so the sync answer leaves out what the operator excluded, as the
 * publication it replaces did (#6043: the seam applies them).
 *
 * #6549: and the send this client holds, so the seam refuses an answer for
 * another text.
 */
export function tsserverSyncChannel(
	client: LSPClientInfo,
	deadlineAt: number | undefined,
	abortSignal: AbortSignal | undefined,
) {
	return {
		getAdvertisedCommands: async () => client.getAdvertisedCommands(),
		executeCommand: async (
			_filePath: string | undefined,
			command: string,
			args?: unknown[],
		) => {
			const timeoutMs =
				deadlineAt === undefined ? undefined : deadlineAt - Date.now();
			if (timeoutMs !== undefined && timeoutMs <= 0) {
				return { executed: false, reason: "touch deadline passed" };
			}
			const reply = await client.executeReadOnlyCommand(command, args, {
				timeoutMs,
				abortSignal,
			});
			if (reply.result !== undefined)
				nullReplies.set(client, reply.result === null);
			return reply;
		},
		getSentSettings: () => client.getSentSettings?.(),
		noteAnswer: (filePath: string, rows: LSPDiagnostic[]) =>
			client.noteAnswer?.(filePath, rows),
		getDocumentUri: (filePath: string) => client.getDocumentUri?.(filePath),
		getHeldSend: (filePath: string) => heldSendOn(client, filePath),
	};
}

/**
 * #6549: the send whose text `client`'s server holds for the file. The ordinal
 * moves before the write and the hash after it, so the two name one send only
 * while none is in flight; `undefined` then, and from a client that cannot say.
 */
export function heldSendOn(
	client: LSPClientInfo | undefined,
	filePath: string,
): TsserverHeldSend | undefined {
	const hash = client?.getSentContent?.(filePath)?.hash;
	const ordinal = client?.getPublicationCountsForPath?.(filePath).sent;
	return hash !== undefined &&
		ordinal !== undefined &&
		client?.hasNotifyInFlight?.(filePath) === false
		? { hash, ordinal }
		: undefined;
}
/**
 * #6758: what one `touchFile` call knows about one server. The touch builds one
 * record per ready server, in server order, right before it sends, and every
 * later step reads and writes that record. It lives as long as the call.
 */
export interface ServerTouch extends SpawnedServer {
	readonly auxiliary: boolean;
	readonly acquired: LSPClientAcquisitionOutcome | undefined;
	/** The client was live when the touch began. */
	readonly inherited: boolean;
	/** A send of this file was already running when the touch decided its own. */
	readonly sendUnderWay: boolean;
	/**
	 * What became of this touch's bytes. `skipped`: a recent touch landed them, so
	 * nothing was sent. `deferred`: an earlier write still held the auxiliary's slot
	 * (#1459). `superseded`: the queue sent something else, or nothing (#3481).
	 * `timedOut`: no landing inside the write budget, or the write was rejected.
	 */
	send:
		| "pending"
		| "skipped"
		| "landed"
		| "deferred"
		| "superseded"
		| "timedOut";
	/** #3405: its id, when a skipped server was owed a save and got it alone. */
	readonly saved: string | undefined;
	/** #1531: this file's publication stamp before the send. */
	readonly baseline: number | undefined;
	/** #6041: the answers an auxiliary owed for earlier sends. */
	readonly owedAtEntry: number | undefined;
	/** #1493: an auxiliary's stored publication described these bytes already. */
	readonly boundBeforeSend: boolean;
	/** #1458: the findings of that publication, which the send would clear. */
	readonly carried:
		| { diags: LSPDiagnostic[]; binding: StoredDiagnosticBinding | undefined }
		| undefined;
	/** The server's own deadline for this file. 0 until the waits arm, as below. */
	budgetMs: number;
	/** What its wait is armed with: `budgetMs`, longer for a cold auxiliary. */
	waitMs: number;
	/** How long the touch waits for an auxiliary once the primaries decided. */
	graceMs: number;
	/** Ends the wait once another answer decided it (#5895 r6). */
	cancel: AbortController | undefined;
	wait: Promise<unknown>;
	/** #6175: it declares that it reports no diagnostics, and nothing says else. */
	noDiagnostics: boolean;
	/**
	 * Every way its waits ended. One touch can wait on a server twice, for the
	 * shared first-contact probe and then for this file, and each end counts, so
	 * a later end never hides an earlier one.
	 */
	readonly ends: Set<WaitEnd>;
	/** What an auxiliary said once its wait was over, on a collecting touch. */
	waitRow: AuxiliaryWaitEvidence | undefined;
	/** #2810: a turn-end drain can still deliver this auxiliary's findings. */
	late: boolean;
	/**
	 * The wait lapsed and the server had said nothing: `unanswered`. `readClean`
	 * once a gate certified a primary's silence as its answer (#1549). Its late
	 * answer is still collected (#6094).
	 */
	silence: "unanswered" | "readClean" | undefined;
	/** The merge's facts, all read in its own tick (#1586). `covered`: its
	 * publication describes exactly these bytes. `unbound`: the publication may
	 * answer an earlier send (#6041). `dropped`: the merge withholds it. */
	covered: boolean;
	unbound: boolean;
	dropped: boolean;
	/** What the merge took from it. */
	answer: AnswerAtMerge | undefined;
}

/**
 * How a wait ended: the client's own outcome, or one the touch adds.
 * `no-diagnostics`: there was nothing to wait for. `cut-off`: the hook's
 * deadline came first. `unmeasured`, `errored`: the first-contact probe ended
 * without measuring the server (#5895 r10), or threw. `load-failed`: the
 * workspace failed to load. The last two say what an unanswered primary
 * announced about its loading when its wait ended (#5487).
 */
export type WaitEnd =
	| PushWaitOutcome
	| "no-diagnostics"
	| "cut-off"
	| "unmeasured"
	| "errored"
	| "load-failed"
	| "unanswered-loading"
	| "unanswered-load-failed";

/**
 * #5306, #5895 r9: a primary whose wait ended without an answer. Fails closed:
 * an end that is not named here reads as unanswered. An auxiliary's is a named
 * coverage gap (#1549), never the touch's timeout.
 */
const endedUnanswered = ({ auxiliary, ends }: ServerTouch): boolean =>
	!auxiliary &&
	[...ends].some(
		(end) => end !== "answered" && end !== "cancelled" && end !== "load-failed",
	);

/**
 * #5895 r9: a wait that ended before its budget lapsed (the client died, the
 * caller aborted it, a race cancelled it), so no timeout is recorded for it.
 */
const endedBeforeLapse = ({ auxiliary, ends }: ServerTouch): boolean =>
	ends.has("cancelled") ||
	ends.has("aborted") ||
	ends.has("client-died") ||
	ends.has("not-covered") ||
	ends.has("load-failed") ||
	ends.has("errored") ||
	(!auxiliary &&
		(ends.has("no-diagnostics") ||
			ends.has("cut-off") ||
			ends.has("unmeasured")));

export const serverIdsOf = (entries: readonly SpawnedServer[]): string[] =>
	entries.map((entry) => entry.info.id);

export const isColdStart = (outcome: LSPClientAcquisitionOutcome | undefined) =>
	outcome === "cold-spawn" || outcome === "cold-spawn-joined";
// #1531: the pre-notify diagnostics baseline for THIS file on each client.
// It used to be `client.diagnosticsVersion`, a client-GLOBAL counter that also
// advances for files this touch never mentions — which let a sibling file's
// publication both end this file's wait early and read as an answer for it.
// `getDiagnosticsVersionForPath` returns that same counter's value as of this
// file's last publication, so every comparison downstream stays on one axis
// while ignoring sibling paths. Captured here because the notify below clears
// each client's cache for the file.
//
// The accessor is REQUIRED on `LSPClient`, so a real client always answers
// with a number. The optional call is only so a hand-written test double that
// predates it fails CLOSED — `undefined` keeps the existing "no usable
// baseline" branch below and can never satisfy the evidence check — instead of
// quietly reverting to the global counter, which is the defect itself.
export function readPathVersion(
	filePath: string,
	client: LSPClientInfo,
): number | undefined {
	return client.getDiagnosticsVersionForPath?.(filePath);
}

// #6041: a version-less publication names no send, and opengrep answers
// out of order, so the client attributes each one when it stores it
// (`answerBacklogForPath`): it is no answer for this touch's bytes when a
// send of other bytes was still owed. Read live by the evidence
// predicate and the merge, which then drops the cached findings unless
// a content binding covers them. `owedSends` is the backlog at this
// touch's entry, for the outcome rows.
export function auxAnswerBacklog(
	filePath: string,
	{ client, info }: SpawnedServer,
) {
	return isAuxiliary(info)
		? client.getAnswerBacklogForPath?.(filePath)
		: undefined;
}

// #1586: THE content-match atom. Every content-bound question in this touch
// — the carry-over below, #1493's pre-notify snapshot, and the merge-time
// coverage predicate — asks it here and nowhere else, so a door cannot
// acquire a rule of its own by writing the comparison inline. A binding with
// no `contentHash` (version-less publish) fails closed: `undefined` never
// equals a hash.
export function bindingMatches(
	binding: StoredDiagnosticBinding | undefined,
	contentHash: string,
): boolean {
	return binding?.contentHash === contentHash;
}

export function mergeLspDiagnostics(
	diagnostics: import("./client.js").LSPDiagnostic[],
): import("./client.js").LSPDiagnostic[] {
	const merged: import("./client.js").LSPDiagnostic[] = [];
	const seen = new Set<string>();
	for (const diagnostic of diagnostics) {
		const key = [
			diagnostic.range.start.line,
			diagnostic.range.start.character,
			diagnostic.message,
		].join(":");
		if (seen.has(key)) continue;
		seen.add(key);
		merged.push(diagnostic);
	}
	return merged;
}

/** What the wait needs from its service, and nothing else. */
export interface AnswerWaitHost {
	getCapabilitySnapshots(filePath: string): Promise<LSPCapabilitySnapshot[]>;
	sweepDocumentDrift(
		options: DriftSweepOptions,
	): Promise<DriftSweepResult | undefined>;
	/** #6294: when another file's save last asked `client` to check again. */
	otherFileSavedAt(client: LSPClientInfo, filePath: string): number;
	readonly shutdownSignal: AbortSignal;
}

/** The facts of one touch that the send already fixed. */
export interface SentTouch {
	readonly filePath: string;
	readonly normalizedPath: string;
	readonly contentHash: string;
	readonly options: LSPTouchFileOptions;
	readonly source: string;
	readonly clientScope: LSPTouchClientScope;
	readonly diagnosticsMode: LSPDiagnosticsMode;
	readonly startedAt: number;
	readonly hookDeadlineAt: number | undefined;
	readonly syncDeadlineAt: number | undefined;
	/** The caller's abort as the touch received it. */
	readonly abortSignal: AbortSignal | undefined;
}

/** The answers that belong to the touch as a whole; the rest is on the records. */
export interface AnswerOutcome {
	/** The merged findings of a collecting touch. */
	readonly collected: LSPDiagnostic[] | undefined;
	/** `collected` holds a tsserver command's answer, never a cached publish. */
	readonly syncConfirmed: boolean;
	/** A primary's wait lapsed and no gate read its silence as clean. */
	readonly timedOut: boolean;
	/** Custom servers without diagnostics. */
	readonly unsupported: ReadonlySet<ServerTouch>;
	/** #5487: the first message of a primary whose workspace failed to load. */
	readonly loadFailureDetail: string | undefined;
}

type FirstContactProbe = {
	result: Promise<"answered" | "silent" | "errored" | "unmeasured">;
	controller: AbortController;
	readers: number;
};
type WaitCancel = { cancelSignal?: AbortSignal; abortSignal?: AbortSignal };
type ServerWait = (
	cancel?: WaitCancel,
	timeoutMs?: number,
) => ReturnType<LSPClientInfo["waitForDiagnostics"]>;
type AuxGraceOutcome = AuxiliaryWaitEvidence & {
	budgetMs: number;
	elapsedMs: number;
	elapsedSinceNotifyMs: number;
};

/** What one service generation has learned about its servers' first answers. */
class Latches {
	/** Server ids that have published diagnostics. */
	readonly published = new Set<string>();
	/** Custom servers silent through their first bounded contact (#5128). */
	readonly unsupported = new Set<string>();
	/**
	 * One first-contact diagnostic wait per custom server. Concurrent touches
	 * share the probe; a hook cutoff never arms the latch, so the next touch can
	 * try again.
	 */
	readonly probes = new Map<string, FirstContactProbe>();

	/**
	 * Latch a custom push-only server diagnostics-unsupported after silence
	 * through its first-contact wait. The one writer of the latch, so `published`
	 * implies `!unsupported` holds at the add as well as at the publish (#5128):
	 * a publish for another file that landed during this file's wait proves the
	 * server pushes, so the silence is a timeout and no latch is set. Returns
	 * whether the server is now latched.
	 */
	latchUnsupported(serverId: string): boolean {
		if (this.published.has(serverId)) return false;
		this.unsupported.add(serverId);
		recordDegradationOnce({
			kind: "lsp-diagnostics-unsupported",
			subject: serverId,
			reason:
				"custom server has no pull provider and no publish evidence after first contact wait",
		});
		return true;
	}
}

/** The owner of the wait and of the latches it writes; one per service. */
export class AnswerWaits {
	private readonly latches = new Latches();

	constructor(private readonly host: AnswerWaitHost) {}

	/** Fills in `records` and merges what the servers said. */
	awaitAnswers(
		touch: SentTouch,
		records: readonly ServerTouch[],
	): Promise<AnswerOutcome> {
		return new TouchWait(this.latches, this.host, touch, records).run();
	}

	notePublished(serverId: string): void {
		this.latches.published.add(serverId);
		// #5128: a server that publishes is not diagnostics-unsupported, so a
		// publish after the first-contact latch retires it. `published` implies
		// `!unsupported`, which keeps every reader of either set agreeing without
		// a second check at each.
		this.latches.unsupported.delete(serverId);
	}

	/** A new process of this server: first contact again. */
	rearm(serverId: string): void {
		this.latches.published.delete(serverId);
		this.latches.unsupported.delete(serverId);
		this.latches.probes.delete(serverId);
	}

	dropProbes(): void {
		this.latches.probes.clear();
	}

	hasPublished(serverId: string): boolean {
		return this.latches.published.has(serverId);
	}

	isUnsupported(serverId: string): boolean {
		return this.latches.unsupported.has(serverId);
	}
}

/** One call of {@link AnswerWaits.awaitAnswers}. */
class TouchWait {
	private readonly primaries: ServerTouch[];
	private readonly auxiliaries: ServerTouch[];
	private timedOut = false;
	private loadFailureDetail: string | undefined;
	/** #707: the full gate for asking the primary through tsserver's commands. */
	private syncEligible = false;
	/** #6581: the raced ask got vtsls's `null`; not asked again. */
	private unreadableReply = false;
	/** The commands' answer, when the racing confirm won the wait. */
	private syncAnswer: AnswerAtMerge | undefined;
	/**
	 * #6547: the race asked the primary and got no answer. What the server
	 * published, or did not, is then no proof of a clean file.
	 */
	private askUnanswered = false;
	/**
	 * The custom servers without diagnostics, in the order they were found out:
	 * by their capabilities before the wait, then by their silence (#5895).
	 */
	private unsupported = new Set<ServerTouch>();
	private pressureSnapshots: LSPCapabilitySnapshot[] = [];
	private heldDocumentsSynced: Promise<boolean> | undefined;
	private waitStartedAt = 0;
	private waitArmedAt = 0;
	private collected: LSPDiagnostic[] | undefined;
	/** #1095: `collected` came from a sync confirm, not the publish cache. */
	private syncConfirmed = false;

	constructor(
		private readonly latches: Latches,
		private readonly host: AnswerWaitHost,
		private readonly touch: SentTouch,
		private readonly records: readonly ServerTouch[],
	) {
		// #1549: the honesty verdict is decided from the PRIMARY population only.
		this.primaries = records.filter((entry) => !entry.auxiliary);
		this.auxiliaries = records.filter((entry) => entry.auxiliary);
	}

	async run(): Promise<AnswerOutcome> {
		const { options, diagnosticsMode } = this.touch;
		if (diagnosticsMode !== "none") await this.waitForAnswers();
		if (
			options.explicitQuery === true ||
			options.waitOutProgressBeginWindow === true
		)
			await this.waitOutProgressWindow();
		this.freezeAndRead();
		await this.readCollected();
		return {
			collected: this.collected,
			syncConfirmed: this.syncConfirmed,
			timedOut: this.timedOut,
			unsupported: this.unsupported,
			loadFailureDetail: this.loadFailureDetail,
		};
	}

	private async waitForAnswers(): Promise<void> {
		const { options, clientScope } = this.touch;
		this.markDeclaredNoDiagnostics();
		const timeoutMs = this.setBudgets();
		this.askSyncEligibility();
		this.waitStartedAt = Date.now();
		if (this.records.some((entry) => entry.info.custom === true))
			await this.findCustomUnsupported();
		if (shouldPreferPullOnlyDiagnostics()) await this.readPressureSnapshots();
		this.setGraceAndCancel();
		// Primary confirmation deadlines start when the waits arm.
		this.waitArmedAt = Date.now();
		for (const entry of this.records) entry.wait = this.armWait(entry);
		await this.awaitAll(this.decidePrimaries());
		const waitedMs = Date.now() - this.waitStartedAt;
		this.latchSilentCustomServers();
		if (!this.hasTouchAuxiliaries && options.collectDiagnostics === true)
			this.recordAggregateAuxRows(waitedMs);
		this.judgeLapse(waitedMs, timeoutMs);
		// #1549: an auxiliary that never reported is a coverage gap, so only the
		// primaries are asked for. The `primary` scope asks after the last
		// tsserver request (`readCollected`).
		if (clientScope !== "primary") await this.silenceReadsClean();
	}

	/** #1639/#3187: `ensureWarmForSweep`'s readiness probe, single-server and non-collecting. */
	private get isWarmupTouch(): boolean {
		return this.touch.source === "lsp_sweep_warmup";
	}

	private get writeTimedOut(): boolean {
		return this.records.some(({ send }) => send === "timedOut");
	}

	private get primaryWriteTimedOut(): boolean {
		return this.primaries.some(({ send }) => send === "timedOut");
	}

	// R8 (#714): on the with-auxiliary path, apply a bounded aux grace so a
	// slow auxiliary no longer holds the push wait to its own deadline.
	// Primary waits resolve on their own per-server budget; once ALL primaries
	// have settled the auxiliaries get at most auxGraceMs before we proceed.
	// The "all" and "primary" scopes have no grace: they await every wait.
	//
	// "Primary" here = a server whose LSPServerInfo.role is not "auxiliary".
	// In the with-auxiliary spawn list, `getClientForFile` returns the
	// language-primary entry first and `getAuxiliaryClientsForFile` appends
	// the rest — but we use info.role rather than position so the logic is
	// correct even if ordering shifts in the future.
	//
	// #6015: the #707 tsserver sync confirm decides the primaries' phase
	// (`primaryDecided` below); this grace starts once that phase is
	// decided, by the confirm or, when it failed, the primaries' waits.
	// #1458 S4: also gated on `collectDiagnostics` — a non-collecting
	// with-auxiliary touch has nothing to carry the aux wait's result
	// INTO (its diagnostics are discarded either way), so paying up to
	// `auxCeilingMs` of extra latency for it buys nothing. Both current
	// callers (`getDiagnostics`'s with-auxiliary path and the cascade's
	// collecting touch) already pass `collectDiagnostics: true`, so this
	// is latent-today defense, not a behavior change — but a future
	// non-collecting with-auxiliary caller must not silently inherit the
	// full aux-grace cost for diagnostics it's about to throw away.
	private get hasTouchAuxiliaries(): boolean {
		const { clientScope, options } = this.touch;
		return (
			clientScope === "with-auxiliary" &&
			options.collectDiagnostics === true &&
			this.auxiliaries.length > 0
		);
	}

	private waitsOf(entries: readonly ServerTouch[]): Promise<unknown[]> {
		return Promise.all(entries.map((entry) => entry.wait));
	}

	/** The signals a server's own wait listens to. */
	private cancelOptions(entry: ServerTouch): WaitCancel | undefined {
		const { abortSignal: touchAbortSignal } = this.touch;
		const waitCancelSignal = entry.cancel?.signal;
		// #5911: the caller's abort as this touch captured it at entry, handed to
		// the wait so a hook that cleared the ambient slot before the arm cannot
		// leave it on its full deadline.
		return waitCancelSignal || touchAbortSignal
			? {
					...(waitCancelSignal && { cancelSignal: waitCancelSignal }),
					...(touchAbortSignal && { abortSignal: touchAbortSignal }),
				}
			: undefined;
	}

	private readonly auxEarlierSendMayAnswer = (entry: ServerTouch): boolean => {
		return auxAnswerBacklog(this.touch.filePath, entry)?.unattributed === true;
	};

	// #6294: a skipped server's stored answer may predate the re-check that
	// another file's save starts (replayed at once, it kept the finding a
	// header's restore had removed), so it waits for its next answer until
	// its budget, counted from that save (`otherFileSavedAt`), runs out.
	// Read when an answer is judged due, not before the send: a save that
	// lands during this touch counts (#6495).
	private readonly lastSaveAt = (entry: ServerTouch): number => {
		const { filePath } = this.touch;
		return entry.send === "skipped"
			? this.host.otherFileSavedAt(entry.client, filePath)
			: 0;
	};

	// #1549/#1586: does this auxiliary's publication describe exactly the bytes
	// this touch carries? THE coverage predicate — every door reads it, so a
	// scanner can never be named uncovered while its findings ride along in
	// `.diags`, or the reverse.
	//
	// It UNIONS two content-bound reads rather than replacing one with the other,
	// because they answer different questions:
	//
	//   - `boundBeforeSend` was captured BEFORE the notify (#1493), because
	//     a landed write clears the cache and would erase the evidence that the
	//     scanner had already reported on these bytes.
	//   - the read below is LIVE, and it catches the opposite race — #1459's own
	//     documented signature: a write charged as timed out, or one the fan-out
	//     gate deferred behind, that LANDS LATE, after which the scanner publishes
	//     for this touch's content. Judging that auxiliary on the pre-notify
	//     snapshot alone drops its CURRENT findings and names it uncovered — an
	//     underclaim about a scanner that answered.
	//
	// Either match means covered; both are content-bound, so neither can pass off
	// another revision's findings as this touch's answer.
	//
	// WHEN it is asked is part of the rule. The live half moves over the life of
	// a touch, so two doors that ask at two instants can disagree — and the merge
	// ACTS on its answer by dropping findings, which a later answer cannot undo.
	// Every door that shares the merge's consequences therefore reads ONE frozen
	// evaluation (`covered`, below), taken immediately before the merge
	// and never re-asked afterwards. The only callers of this function are that
	// freeze and the two aux wait-outcome producers, whose rows describe their own
	// instant and are reconciled against the freeze before anything is claimed.
	//
	// Everything it cannot speak for fails CLOSED — an id that never reached
	// `spawned` (a breaker-skipped scanner, which never attached) and any
	// primary-role server, whose findings are governed by #570's
	// timeout-preserves-last-known semantics rather than by this exemption.
	// #6495: a server this touch sent nothing has no new answer to give, so
	// its stored answer is asked about instead (and nothing waits for it).
	private readonly storedAuxAnswer = (
		entry: ServerTouch,
	): StoredAuxiliaryAnswer | undefined => {
		const { filePath, contentHash } = this.touch;
		if (entry.send !== "skipped") return undefined;
		const backlog = auxAnswerBacklog(this.touch.filePath, entry);
		const sent = entry.client.getSentContent?.(filePath);
		return {
			sentContentHash: sent?.hash,
			contentHash,
			currentAnswer: backlog?.currentAnswer === true,
			owedSends: backlog?.owedSends,
			rulesModifiedAt: entry.info.rulesModifiedAt?.(
				entry.client.root,
				entry.client.initialization,
			),
			serverStartedAt: sent?.clientStartedAtMs,
		};
	};

	private readonly auxCoversThisContent = (entry: ServerTouch): boolean => {
		const { filePath, contentHash } = this.touch;
		return (
			entry.auxiliary &&
			(entry.boundBeforeSend ||
				bindingMatches(
					entry.client.getDiagnosticBinding?.(filePath),
					contentHash,
				) ||
				auxiliaryPublicationEvidence({
					bindingMatchesContent: false,
					baseline: undefined,
					currentPathVersion: undefined,
					stored: this.storedAuxAnswer(entry),
				}))
		);
	};

	// #4763: how many diagnostics an auxiliary's publication for this touch
	// holds, recorded on `lsp_aux_wait_outcome` so a field query can tell an
	// auxiliary that answered "clean" (0) from one that answered with findings
	// (n) and from one that published nothing (also 0, but outcome `silent`).
	// `published` is the caller's own evidence verdict (the stamp, the binding
	// or both), so a cache entry left by an earlier revision never counts.
	private readonly auxPublishedCount = (
		client: LSPClientInfo,
		published: boolean,
	): number => {
		const { filePath } = this.touch;
		return published ? (client.getDiagnostics?.(filePath)?.length ?? 0) : 0;
	};

	// #1549: a gate that certifies silence AS the answer (the tsserver sync
	// confirm, either silent-clean gate) retracts the primary attribution with it —
	// those servers answered, in the only way their capabilities allow, so they
	// stay eligible for `demonstratedReady` exactly as before this change.
	// Auxiliary members are left in place: nothing certified them, and they are
	// what the coverage gap reports.
	private readonly retractPrimaryTimeoutAttribution = (): void => {
		for (const entry of this.primaries)
			if (entry.silence === "unanswered") entry.silence = "readClean";
	};

	// #6055: the facts `judgeSilence` reads for one outstanding primary.
	// `confirmSilence` decides only the tier.
	private readonly silentServerOf = (
		entry: ServerTouch,
		tier3Silent: boolean,
		capabilities: LSPCapabilitySnapshot | undefined,
	): SilentServer => {
		const {
			filePath,
			options,
			clientScope,
			abortSignal: touchAbortSignal,
		} = this.touch;
		return {
			tier3Silent,
			// #6161: a joined spawn (started by an earlier touch, joined by
			// this one) also counts as held — but only on a strategy row with
			// a MEASURED quiet window, whose post-initialize publish latency
			// is the warm one. A spawn this touch started itself does not.
			heldBeforeTouch:
				entry.inherited ||
				options.collectDiagnostics !== true ||
				(entry.acquired === "cold-spawn-joined" &&
					measuredQuietWindowMs(
						getStrategy(
							entry.client.serverId,
							entry.client.getLaunchVariant?.(),
						),
					) !== undefined),
			// #5775 review F8: with no probeable method the probe answers from
			// process state alone (#1969), which is not proof.
			probeable:
				capabilities?.operationSupport?.workspaceSymbol === true ||
				capabilities?.operationSupport?.documentSymbol === true ||
				capabilities?.operationSupport?.hover === true,
			// #5775 review F1: the CLIENT's own wire record, not the service's
			// last-known cache, which skips every partial touch.
			unwithdrawn: () => entry.client.hasUnwithdrawnPushFindings?.(filePath),
			ping: async () => {
				try {
					// A client with no probe is unknown, and unknown is never clean.
					return (
						(await entry.client.pingLiveness?.(undefined, touchAbortSignal)) ??
						false
					);
				} catch (livenessError) {
					// A probe that THREW is a wedged server: the verdict is a dead
					// server's, and the record says the probe itself failed.
					incrementDegradationCount({
						kind: "lsp-liveness-probe-failed",
						subject: entry.info.id,
						reason: `liveness probe threw: ${livenessError instanceof Error ? livenessError.message : String(livenessError)}`,
					});
					return false;
				}
			},
			// #6061 r2 F3: which check refused, counted per server and check, so
			// the cost of each refusal is visible without instrumenting the build.
			refused: (check) => {
				incrementDegradationCount({
					kind: "lsp-silence-refused",
					subject: `${entry.info.id}:${check}`,
					reason: `silence not read clean: the ${check} check refused (${clientScope} scope)`,
				});
			},
		};
	};

	/** #6547: the primary was asked, did not answer, and published no error. */
	private readonly onlyAskSettles = (entry: ServerTouch): boolean => {
		const { filePath } = this.touch;
		return (
			this.askUnanswered &&
			entry === this.primaries[0] &&
			publicationLeavesErrorsOpen(entry.client.getDiagnostics(filePath))
		);
	};

	// The one silent-clean confirm of this touch. `confirmSilence` decides; no
	// macrotask sits between its last read and the commit here, so no publish
	// can land in between.
	private readonly silenceReadsClean = async (): Promise<boolean> => {
		const {
			filePath,
			normalizedPath,
			source,
			clientScope,
			diagnosticsMode,
			startedAt,
		} = this.touch;
		if (!this.timedOut || this.primaryWriteTimedOut) return false;
		const serverIds = await confirmSilence({
			clientScope,
			filePath,
			primaries: this.primaries,
			answered: (entry) => entry.client.getAllDiagnostics().has(normalizedPath),
			superseded: (entry) => entry.send === "superseded",
			onlyAskSettles: this.onlyAskSettles,
			snapshots: () => this.host.getCapabilitySnapshots(filePath),
			cascadeTier: (snapshots) =>
				classifyCascadeLaneTier(this.host, filePath, snapshots),
			silentServerOf: this.silentServerOf,
		});
		if (!serverIds) return false;
		this.timedOut = false;
		this.retractPrimaryTimeoutAttribution();
		logLatency({
			type: "phase",
			phase: "lsp_silent_clean_confirm",
			filePath: normalizedPath,
			durationMs: Date.now() - startedAt,
			metadata: {
				source,
				clientScope,
				diagnosticsMode,
				...(clientScope === "primary"
					? { serverId: serverIds[0] }
					: { aggregate: true, serverIds }),
			},
		});
		return true;
	};

	private markDeclaredNoDiagnostics(): void {
		// #6175: ask each server's declaration once, after its negotiated
		// capabilities: a pull provider or an observed publish keeps the wait.
		for (const entry of this.records) {
			try {
				entry.noDiagnostics = serverReportsNoDiagnostics(entry.info, {
					workspaceDiagnosticsSupport:
						entry.client.getWorkspaceDiagnosticsSupport(),
					diagnosticsPublished: this.latches.published.has(entry.info.id),
					rawCapabilityKeys: entry.client.getRawCapabilityKeys?.() ?? [],
				});
			} catch {
				// none: capability uncertainty keeps the ordinary wait.
			}
		}
	}

	// #645: resolve each spawned server's "is this the first same-sweep
	// touch for it" verdict EXACTLY ONCE: `SweepIndexGate.consumeFirstTouch`
	// marks the server seen, so `perServerTimeout` runs once per server and
	// its answer is kept in `budgetMs`. A second read would find the server
	// already warm and shortchange the touch that was to get the full budget.
	// #832: workspace-indexing servers that are classified as silent on
	// clean do not benefit from the generic cold-indexing floor. Their
	// configured strategy already gives the first sweep touch a bounded
	// workspace-index budget (marksman: 1500ms), while the capability
	// classification proves that a clean push has no affirmative signal to
	// wait for. Keep this restricted to the workspace-indexing strategy:
	// TypeScript is also a silent-on-clean push server, but its cold project
	// load still needs the longer 20s floor.
	//
	// Build this from the live spawned client's capabilities rather than
	// server id alone. Missing/throwing capability data fails closed, so a
	// new or ambiguous server keeps the existing generous warm-up budget.
	private readonly isSilentOnCleanServer = (entry: ServerTouch): boolean => {
		try {
			const snapshot: LSPCapabilitySnapshot = {
				serverId: entry.client.serverId,
				root: entry.client.root,
				operationSupport: entry.client.getOperationSupport(),
				workspaceDiagnosticsSupport:
					entry.client.getWorkspaceDiagnosticsSupport(),
				customServer: entry.info.custom,
				diagnosticsPublished: this.latches.published.has(entry.info.id),
				diagnosticsUnsupported: this.latches.unsupported.has(entry.info.id),
				advertisedCommands: entry.client.getAdvertisedCommands(),
				rawCapabilityKeys: entry.client.getRawCapabilityKeys?.() ?? [],
				launchVariant: entry.client.getLaunchVariant?.(),
			};
			return (
				classifyServerWaitTier(entry.client.serverId, snapshot) ===
				"tier3-silent"
			);
		} catch {
			// none: capability uncertainty fails closed to "not silent-on-clean":
			// the warm-up keeps its cold floor and an expired wait stays a
			// timeout, which `lsp_diagnostics_timeout` records.
			return false;
		}
	};

	// Each server gets its OWN deadline, bounded by the caller cap as a
	// CEILING (never a floor) — so a clean push-silent primary (typescript
	// ~1s) can't hold the whole touch to a slow auxiliary's budget, and a
	// slow aux (opengrep) can't override the per-edit cap. Resolves as soon
	// as a server publishes; this is just its individual deadline. (#242)
	private readonly perServerTimeout = (entry: ServerTouch): number => {
		const { options, clientScope, diagnosticsMode } = this.touch;
		// Resolution: env wins so users can tune the cap without rebuilding.
		// Otherwise, on the single-server hot path (primary scope), use that
		// server's own strategy budget (wait-policy/strategies.ts) so a fast server
		// (TypeScript ~1s) isn't held to a flat multi-second wait while a slow
		// one (rust-analyzer 3s) gets the time it needs — bounded by any caller
		// ceiling that exists to protect the per-edit pipeline budget (#203).
		// #573: clientScope "all" (lsp_diagnostics, lens_diagnostics_full) now
		// gets the same per-server treatment as "with-auxiliary" — each spawned
		// server (primary + any auxiliaries) is bounded by ITS OWN strategy
		// budget instead of one flat number shared by every server. This was
		// never a deliberate "all means wait for the group ceiling" semantic:
		// #203 introduced perServerTimeout only for the single-server primary
		// path and left "full"/"all" on the pre-existing flat resolution
		// ("full/cascade path unchanged"); #242 later added "with-auxiliary"
		// without revisiting "all". The one property "all" genuinely needs —
		// the touch's overall detection deadline is the SLOWEST spawned
		// server's budget, not the fastest — is unaffected: `timeoutMs` below
		// is always `Math.max(...)` over the budgets, so a slow auxiliary still gets to run to its
		// own budget before the touch is logged as timed out. What changes is
		// only that a fast server's *individual* `waitForDiagnostics` call
		// (further below) now resolves/times out against its own budget
		// instead of blocking to the flat multi-server number.
		const envWait = readEnvDiagnosticsWaitMs();
		const callerCap = options.maxDiagnosticsWaitMs ?? options.maxClientWaitMs;
		const modeFloor = diagnosticsMode === "full" ? 3000 : 1200;
		const { client } = entry;
		const strategy = getStrategy(client.serverId, client.getLaunchVariant?.());
		const isFirstTouch = strategy.workspaceIndexing
			? options.sweepIndexGate?.consumeFirstTouch(client.serverId)
			: undefined;
		// Env override is a single flat cap so users can tune without rebuilding.
		if (envWait !== undefined) return envWait;
		// Fail-safe for any future clientScope this branch hasn't been
		// taught about yet — keep the old flat resolution rather than
		// silently mis-budgeting an unrecognized scope.
		if (
			this.records.length !== 1 &&
			clientScope !== "with-auxiliary" &&
			clientScope !== "all"
		)
			return callerCap ?? modeFloor;
		let strategyWait = strategy.aggregateWaitMs;
		// #645: a `workspaceIndexing` server (marksman) only needs the
		// full budget for the FIRST same-sweep touch to it — every
		// subsequent touch in this sweep uses the much shorter warm-wait
		// instead, since the one-time index build only needs to finish
		// once. A per-edit touch (no gate) or an unmarked server has no
		// first-touch verdict and is completely unaffected.
		if (isFirstTouch === false) {
			strategyWait =
				strategy.workspaceIndexingWarmWaitMs ?? Math.min(300, strategyWait);
		}
		// #6161 bullet 1: a silent-on-clean server with a MEASURED
		// quiet window (`silentQuietWindowMs` in its strategy row)
		// ends a warm touch's wait at that window instead of the
		// full aggregate: on an inherited client (or one whose
		// spawn this touch joined, bullet 2) a publish that exists
		// lands inside the window for the measured population
		// (MEASUREMENT.md) — and silence past it is read by
		// `judgeSilence` rather than paid for at full budget. A
		// client this touch started itself keeps the full
		// aggregate: its silence is not yet evidence.
		const quietWindowMs = measuredQuietWindowMs(strategy);
		if (
			quietWindowMs !== undefined &&
			(entry.inherited ||
				(!entry.auxiliary && entry.acquired === "cold-spawn-joined"))
		) {
			strategyWait = Math.min(strategyWait, quietWindowMs);
		}
		if (callerCap !== undefined) {
			if (options.explicitQuery) {
				return Math.min(
					Math.max(callerCap, strategyWait, 0),
					RUNTIME_CONFIG.pipeline.lspExplicitQueryMaxWaitMs,
				);
			}
			// #669: `ensureWarmForSweep`'s cold-server warm-up wants its cap
			// to act as a FLOOR (give it at least this much, possibly more
			// if the strategy already wants more) rather than the normal
			// ceiling — see `warmupOverride` doc on `LSPTouchFileOptions`.
			// #799: only the FIRST warm-up attempt for a cold server gets the
			// floor — see the `warmupAttempt` doc on `LSPTouchFileOptions`.
			// #832: a workspace-indexing server already classified as
			// silent-on-clean uses its strategy's bounded wait on the first
			// attempt; the generic cold floor is for servers whose cold work
			// can eventually produce a push answer (notably TypeScript).
			if (
				options.warmupOverride &&
				(options.warmupAttempt ?? 1) <= 1 &&
				!(strategy.workspaceIndexing && this.isSilentOnCleanServer(entry))
			)
				return Math.max(callerCap, strategyWait, 0);
			return Math.min(callerCap, strategyWait > 0 ? strategyWait : callerCap);
		}
		return strategyWait > 0 ? strategyWait : modeFloor;
	};

	private setBudgets(): number {
		for (const entry of this.records)
			entry.budgetMs = this.perServerTimeout(entry);
		// Detection deadline = the slowest individual server's budget.
		// #1459: computed over the servers actually WAITED ON. A deferred server
		// contributes no wait, so including its (typically longest) scanner budget
		// here would raise the aggregate threshold above anything that can elapse
		// and mask a real timeout on the servers that did wait.
		return Math.max(
			0,
			...this.records
				.filter((e) => e.send !== "deferred")
				.map((e) => e.budgetMs),
		);
	}

	private askSyncEligibility(): void {
		const { options, clientScope } = this.touch;
		// #707: evaluate the tsserver sync clean-confirm gate BEFORE the wait
		// starts. Cheap synchronous gates first (notify succeeded, collecting,
		// primary scope), then `canAskTsserver` (#6581: the advertised command,
		// never the server id, so a custom or overridden launch is asked too;
		// native TS7 is not) and the push-only mode, since a pull primary
		// answers this version through its pull. Every other server fails this
		// gate and pays nothing.
		// #3187: the warm-up touch is eligible too, though it collects
		// nothing. `collectDiagnostics` is here because a touch that discards
		// its diagnostics has nothing to carry a confirm INTO — but the warm-up
		// is not after diagnostics at all, it is after a VERDICT, and the sync
		// commands are the only thing that can hand a tier3-silent server one
		// before its whole cold-start budget lapses (measured: 6,972 ms of a
		// 20,000 ms warm-up budget, then the sweep touched the same file again
		// in 113 ms). It stays non-collecting on purpose: a collecting warm-up
		// would write this file's `lastKnownDiagnostics` from primary-scope-only
		// evidence — and an empty confirm would DELETE a previously confirmed
		// record — which is the #1470/#1493 prime hazard from a new direction.
		// #6015: the with-auxiliary scope races too. The dispatch runner uses
		// it whenever an auxiliary is enabled, which is the default, so a clean
		// edit read 1000 ms of silence as its confirm. The confirm answers for
		// the touch's one primary (`primaryEntries[0]`); the auxiliaries keep
		// their own waits and grace. #6547: so does the "all" scope, the full
		// sweep's: it read each clean file from 1000 ms of silence, which made
		// a sweep of 597 files take 435 s. Its auxiliaries are still awaited
		// in full (`pushWait` below).
		try {
			if (
				!this.writeTimedOut &&
				(options.collectDiagnostics === true || this.isWarmupTouch) &&
				(clientScope === "primary"
					? this.records.length === 1
					: clientScope === "with-auxiliary" || clientScope === "all") &&
				this.primaries.length === 1 &&
				canAskTsserver(
					this.primaries[0].client.getAdvertisedCommands?.(),
					this.primaries[0].client.getLaunchVariant?.(),
				) &&
				this.primaries[0].client.getWorkspaceDiagnosticsSupport().mode ===
					"push-only"
			) {
				this.syncEligible = true;
			}
		} catch {
			// A client whose capability read throws is not asked: the touch stays
			// unconfirmed, as before the question existed.
		}
	}

	private async findCustomUnsupported(): Promise<void> {
		const { filePath, options, hookDeadlineAt } = this.touch;
		if (this.records.some((entry) => entry.info.custom === true)) {
			try {
				const snapshotHook = options.hook ?? "tool_result_edit";
				const snapshotBudget =
					hookDeadlineAt === undefined
						? HOOK_WALL_BUDGET_MS.tool_result_edit
						: Math.max(0, hookDeadlineAt - Date.now());
				const snapshots = await bounded(
					this.host.getCapabilitySnapshots(filePath),
					{
						ms: snapshotBudget,
						signal: getAmbientAbortSignal(),
						shutdownSignal: this.host.shutdownSignal,
						hook: snapshotHook,
						label: `getCapabilitySnapshots:${filePath}`,
					},
				);
				if (snapshots !== undefined) {
					this.unsupported = new Set(
						this.records.filter(
							(entry) =>
								classifyServerWaitTier(
									entry.info.id,
									snapshots.find((s) => s.serverId === entry.info.id),
								) === "diagnostics-unsupported",
						),
					);
				}
			} catch {
				// Capability uncertainty fails closed and retains the wait.
			}
		}
	}

	private async readPressureSnapshots(): Promise<void> {
		const { filePath } = this.touch;
		if (shouldPreferPullOnlyDiagnostics()) {
			try {
				this.pressureSnapshots =
					await this.host.getCapabilitySnapshots(filePath);
			} catch {
				// Fail-open: missing capability state keeps today's push fallback.
			}
		}
	}

	private setGraceAndCancel(): void {
		const configuredAuxCeilingMs = readEnvAuxGraceMs();
		for (const entry of this.records) {
			const { serverId } = entry.client;
			const graced = this.hasTouchAuxiliaries && entry.auxiliary;
			const cold = isColdStart(entry.acquired);
			entry.graceMs = graced
				? auxWaitBudgetMs(
						serverId,
						cold,
						configuredAuxCeilingMs,
						entry.budgetMs,
					)
				: entry.budgetMs;
			entry.waitMs =
				graced &&
				cold &&
				(configuredAuxCeilingMs !== undefined ||
					(getSuccessfulLspSpawnDurationMs(serverId) ?? 0) > 0)
					? entry.graceMs
					: entry.budgetMs;
			// #5895 r6: a race's loser keeps its deadline timer (and listeners)
			// armed for up to 24.8 days, so the winner cancels it. The #707 sync
			// confirm ends the raced primary's wait (#6015: only
			// `primaryEntries[0]`); the R8 grace ends an auxiliary's it cut off.
			// A settled wait takes the abort as a no-op.
			if (graced || (this.syncEligible && entry === this.primaries[0]))
				entry.cancel = new AbortController();
		}
	}

	private readonly answeredForThisTouch = (entry: ServerTouch): boolean => {
		const { normalizedPath } = this.touch;
		if (this.onlyAskSettles(entry)) return false;
		// #6015: the sync confirm answered for the primary it raced, which
		// published nothing.
		if (this.syncAnswer !== undefined && entry === this.primaries[0])
			return true;
		const { baseline } = entry;
		const currentPathVersion = readPathVersion(
			this.touch.filePath,
			entry.client,
		);
		if (
			auxiliaryPublicationEvidence({
				bindingMatchesContent: false,
				baseline,
				currentPathVersion,
			})
		) {
			return true;
		}
		try {
			return entry.client.getAllDiagnostics?.().has(normalizedPath) === true;
		} catch {
			return false;
		}
	};

	/**
	 * The one answer to "what did this auxiliary say about these bytes?"
	 * once its wait is over (#6512 V1). The grace row, the aggregate row and
	 * the lapse below all read it; each used to decide for itself, and they
	 * disagreed about a file the scanner skips. `raced` is false when our
	 * grace timer ended the wait.
	 */
	private readonly auxWaitRow = (entry: ServerTouch, raced = true) => {
		const { client, info } = entry;
		const serverId = info.id;
		const stampEvidence = {
			bindingMatchesContent: false,
			baseline: entry.baseline,
			currentPathVersion: readPathVersion(this.touch.filePath, client),
			raced,
		};
		const covers = this.auxCoversThisContent(entry);
		const published = auxiliaryPublicationEvidence({
			...stampEvidence,
			earlierSendMayAnswer: this.auxEarlierSendMayAnswer(entry),
			stored: this.storedAuxAnswer(entry),
		});
		const outcome = (): AuxiliaryWaitOutcome => {
			// #1459: never sent these bytes and not waited on, so not "silent".
			if (entry.send === "deferred") return "deferred";
			if (!raced) return "cut_off";
			if (published) return "answered";
			// #6041: the stamp moved while an earlier send was still owed, so it
			// may be that send's late answer. Only a content binding then ties
			// the publication to this send.
			if (auxiliaryPublicationEvidence(stampEvidence))
				return covers ? "answered" : "unbound";
			if (entry.ends.has("client-died")) return "died";
			if (entry.ends.has("aborted")) return "aborted";
			if (entry.ends.has("not-covered")) return "not_covered";
			return "silent";
		};
		return {
			serverId,
			outcome: outcome(),
			// #1493, #2914: binding only. The stamp already decided the outcome
			// and must not re-admit the row here.
			publishedThisContent: covers,
			publishedCount: this.auxPublishedCount(client, published || covers),
			// #6060 review F3: the backlog at the send, so a path whose backlog
			// stays is told from one that drains.
			owedSends: entry.owedAtEntry,
		};
	};

	// #6508: one look at the held documents for all of this touch's waits.
	// The full pass, not the one this touch started: that one reads 64
	// documents, sends 4 changes, and runs at most every 10 s.
	private readonly syncHeldDocuments = (): Promise<boolean> => {
		return (this.heldDocumentsSynced ??= this.host
			.sweepDocumentDrift({
				force: true,
				full: true,
			})
			.then(
				(pass) => pass?.failed === 0,
				// none: the wait keeps its whole budget, as before #6508.
				() => false,
			));
	};

	private readonly armWait = (entry: ServerTouch): Promise<unknown> => {
		if (
			this.latches.unsupported.has(entry.info.id) ||
			this.unsupported.has(entry)
		) {
			return Promise.resolve(undefined);
		}
		// #6175: a declared no-diagnostics primary is not waited on, and its
		// outcome is the one a timed-out primary produces on master, without
		// recording a timeout it did not have.
		if (entry.noDiagnostics) {
			entry.ends.add("no-diagnostics");
			return Promise.resolve(undefined);
		}
		// #1459: a DEFERRED server never received this content, so its version
		// can never advance past the baseline — waiting on it burns its whole
		// budget and would flip the touch to `inconclusive`, discarding a
		// primary answer that IS trustworthy. It contributes no wait; the
		// coverage gap below is what reports its absence.
		if (entry.send === "deferred") {
			return Promise.resolve(undefined);
		}
		const waitOnce: ServerWait = (cancelOptions, timeoutMs) =>
			this.waitOnce(entry, cancelOptions, timeoutMs);
		const firstContact =
			entry.info.custom === true &&
			!this.latches.published.has(entry.info.id) &&
			!this.latches.unsupported.has(entry.info.id) &&
			entry.client.getWorkspaceDiagnosticsSupport().mode !== "pull";
		if (!firstContact) return waitOnce().catch(() => undefined);
		return this.readFirstContact(entry, waitOnce);
	};

	private waitOnce(
		entry: ServerTouch,
		cancel: WaitCancel | undefined,
		timeoutMs = entry.waitMs,
	): ReturnType<typeof entry.client.waitForDiagnostics> {
		const { filePath, abortSignal: touchAbortSignal } = this.touch;
		// #1531: a per-path baseline. `clientWaitForDiagnostics` compares it
		// against this path's own publication stamp, so a sibling file's
		// publication on a shared client can no longer end this wait before the
		// server's own budget lapses — which is what kept the outcome labels
		// honest (`cut_off` means our grace won, `silent` means the server's own
		// budget lapsed with nothing published).
		const { baseline } = entry;
		const waitCancelOptions = this.cancelOptions(entry);
		// #1639: `ensureWarmForSweep`'s readiness probe (`source:
		// "lsp_sweep_warmup"`, `collectDiagnostics: false`) runs a real pull
		// round trip on this same file, then the sweep's real touch follows
		// immediately after — two legitimate settle observations for one
		// file, not a duplicate. Tag the warm-up one distinctly so a
		// consumer can tell them apart instead of double-counting. Omitted
		// (rather than passed as "pull") on the common path — the client
		// already defaults to "pull", and existing tests assert the exact
		// argument list `waitForDiagnostics` is called with. #3187: derived
		// once above, next to the sync-confirm gate that reads the same fact.
		// #743: per-server — a server we DID push to still gets the
		// version-baseline wait even when a sibling was debounced away.
		const pullOnly =
			classifyServerWaitTier(
				entry.client.serverId,
				this.pressureSnapshots.find(
					(snapshot) => snapshot.serverId === entry.client.serverId,
				),
			) === "pull-capable";
		const cancelOptions = cancel ?? waitCancelOptions;
		// #5940 F12/F13: every wait names the touch's own abort,
		// undefined included, so the client never falls back to the
		// ambient slot another hook may have set since entry. A probe's
		// own `abortSignal` in `cancelOptions` still wins.
		const signalOptions = {
			abortSignal: touchAbortSignal,
			...(entry.send === "skipped" && {
				syncHeldDocuments: this.syncHeldDocuments,
			}),
			...cancelOptions,
		};
		// #6627: a server that is asked owes its answer from the ask, not
		// from that save, so it keeps the whole budget.
		const asked = entry.client.getWorkspaceDiagnosticsSupport().mode === "pull";
		const answerDueMs =
			timeoutMs === undefined
				? 0
				: Math.min(timeoutMs, this.lastSaveAt(entry) + timeoutMs - Date.now());
		// #6495: a helper whose stored answer covers these bytes, and
		// which was sent nothing, has nothing to wait for, unless a
		// later save of another file may still change it (#6294).
		return (
			entry.send === "skipped" &&
			answerDueMs <= 0 &&
			this.auxCoversThisContent(entry)
				? Promise.resolve(undefined)
				: (entry.send !== "skipped" || answerDueMs > 0) &&
					  Number.isFinite(baseline)
					? entry.client.waitForDiagnostics(
							filePath,
							answerDueMs > 0 && !asked ? answerDueMs : timeoutMs,
							{
								minVersion: baseline,
								...(pullOnly && { pullOnly: true }),
								...(this.isWarmupTouch && {
									pullSettleSource: "pull-warmup",
								}),
								...signalOptions,
							},
						)
					: pullOnly
						? entry.client.waitForDiagnostics(filePath, timeoutMs, {
								pullOnly: true,
								...(this.isWarmupTouch && {
									pullSettleSource: "pull-warmup",
								}),
								...signalOptions,
							})
						: this.isWarmupTouch
							? entry.client.waitForDiagnostics(filePath, timeoutMs, {
									pullSettleSource: "pull-warmup",
									...signalOptions,
								})
							: // #5940 F13: a debounced push-only touch lands here
								// too, so it names the touch's abort like every branch.
								entry.client.waitForDiagnostics(
									filePath,
									timeoutMs,
									signalOptions,
								)
		).then((outcome) => {
			// #5895 r9: fail closed. Only an answer and a race loser's
			// "cancelled" (another answer won) skip the mark; a void from a
			// client that reports no outcome keeps the elapsed-time verdict
			// below. "client-died" and any value not listed here read as
			// unanswered; only a lapse can be a silent-on-clean answer.
			const unanswered =
				outcome !== undefined &&
				outcome !== "answered" &&
				outcome !== "cancelled";
			// #5911 r3 (G4): a wait the grace cancelled, or the caller's
			// abort ended, never lapsed, so it writes no timeout count. Its
			// coverage gap is unchanged: the auxiliary outcome row is decided
			// from evidence, not from here.
			if (outcome) entry.ends.add(outcome);
			if (entry.client.readinessBlock?.()?.reason === "server-load-failed") {
				entry.ends.add("load-failed");
			}
			// #6055: a silent-on-clean primary's lapse is recorded like any
			// other. Whether its silence is clean is `judgeSilence`'s question,
			// asked by the clean-confirm gates; skipping the record here (#5306)
			// read an edit that kept its error clean whenever an auxiliary's
			// budget outlasted the primary's.
			if (unanswered && !entry.auxiliary) {
				// #5487: it lapsed while the server still announced it was
				// loading, so the verdict names that, not a silent server.
				const block = entry.client.readinessBlock?.(filePath);
				if (block?.reason === "server-loading") {
					entry.ends.add("unanswered-loading");
				} else if (block?.reason === "server-load-failed") {
					entry.ends.add("unanswered-load-failed");
					this.loadFailureDetail ??= block.detail;
				}
			}
			return outcome;
		});
	}

	private sharedProbe(
		entry: ServerTouch,
		waitOnce: ServerWait,
	): FirstContactProbe {
		const { normalizedPath } = this.touch;
		let shared = this.latches.probes.get(entry.info.id);
		if (!shared) {
			const controller = new AbortController();
			// Both inputs are present: combineAbortSignals returns a signal.
			const probeSignal = combineAbortSignals(
				controller.signal,
				this.host.shutdownSignal,
			) as AbortSignal;
			const probe = {
				controller,
				readers: 0,
				// The shared wait never reads its creator's Escape or hook race.
				result: withDeadline(
					untilAborted(
						waitOnce({
							abortSignal: probeSignal,
						}),
						probeSignal,
						"aborted" as const,
					),
					{ ms: entry.waitMs, onTimeout: "undefined" },
				)
					.then((outcome) => {
						logLatency({
							type: "phase",
							phase: "lsp_first_contact_probe_end",
							filePath: normalizedPath,
							durationMs: 0,
							metadata: {
								serverId: entry.info.id,
								outcome:
									outcome ??
									(this.answeredForThisTouch(entry)
										? "answered"
										: "deadline-expired"),
							},
						});
						if (
							outcome !== undefined &&
							outcome !== "answered" &&
							outcome !== "deadline-expired"
						)
							return "unmeasured" as const;
						if (this.answeredForThisTouch(entry)) return "answered" as const;
						// #5940 (F16): a failed workspace load measured nothing about
						// publishing, so it latches nothing.
						if (
							entry.client.readinessBlock?.()?.reason === "server-load-failed"
						)
							return "unmeasured" as const;
						// #6073: a server that registered its pull during the probe has
						// a pull provider. Its lapse is a slow pull, not a server
						// without diagnostics.
						if (entry.client.getWorkspaceDiagnosticsSupport().mode === "pull")
							return "unmeasured" as const;
						// #5940 (F10): a replacement process re-armed first contact
						// while this probe ran. Its silence measured the process it
						// replaced, so it latches nothing for the new one.
						if (this.latches.probes.get(entry.info.id) !== probe)
							return "unmeasured" as const;
						// #5940 (F18): a declined latch means the server publishes
						// (another file's publication), so the probe answers for the
						// server and each reader runs its own per-file check.
						return this.latches.latchUnsupported(entry.info.id)
							? ("silent" as const)
							: ("answered" as const);
					})
					.catch(() => {
						logLatency({
							type: "phase",
							phase: "lsp_first_contact_probe_end",
							filePath: normalizedPath,
							durationMs: 0,
							metadata: { serverId: entry.info.id, outcome: "errored" },
						});
						return "errored" as const;
					})
					.finally(() => {
						if (this.latches.probes.get(entry.info.id) === probe)
							this.latches.probes.delete(entry.info.id);
					}),
			};
			shared = probe;
			this.latches.probes.set(entry.info.id, probe);
		}
		return shared;
	}

	private readFirstContact(
		entry: ServerTouch,
		waitOnce: ServerWait,
	): Promise<unknown> {
		const { hookDeadlineAt, abortSignal: touchAbortSignal } = this.touch;
		const waitCancelSignal = entry.cancel?.signal;
		const waitCancelOptions = this.cancelOptions(entry);
		const shared = this.sharedProbe(entry, waitOnce);
		shared.readers++;
		const reader = shared;
		const callerDone = new AbortController();
		const readStartedAt = Date.now();
		const reading = untilAborted(
			reader.result,
			combineAbortSignals(
				touchAbortSignal,
				waitCancelSignal,
				callerDone.signal,
			),
			"unmeasured" as const,
		).then((outcome) =>
			// #5940 (F6): the probe answers whether the server publishes at
			// all, never whether this file is clean. A sharer whose own file
			// has no publication yet waits for it on its own wait, for the
			// rest of its budget, and the per-file evidence decides.
			outcome === "answered" && !this.answeredForThisTouch(entry)
				? waitOnce(
						{
							...waitCancelOptions,
							// Both inputs are present: a signal comes back.
							cancelSignal: combineAbortSignals(
								waitCancelSignal,
								callerDone.signal,
							) as AbortSignal,
						},
						Math.max(0, entry.waitMs - (Date.now() - readStartedAt)),
					).then(
						() => outcome,
						() => {
							// none: read as errored, the touch names this server
							// unanswered and stays inconclusive, with no timeout row.
							return "errored" as const;
						},
					)
				: outcome,
		);
		const callerWait =
			hookDeadlineAt === undefined
				? reading
				: withDeadline(reading, {
						ms: Math.max(0, hookDeadlineAt - Date.now()),
						onTimeout: "undefined",
					});
		return callerWait
			.then((outcome) => {
				// Every touch sharing the probe reads its end as the touch that
				// started it does.
				if (outcome !== "answered" && outcome !== "silent")
					entry.ends.add(outcome ?? "cut-off");
				return undefined;
			})
			.finally(() => {
				callerDone.abort();
				if (--reader.readers === 0) {
					if (this.latches.probes.get(entry.info.id) === reader)
						this.latches.probes.delete(entry.info.id);
					reader.controller.abort();
				}
			});
	}

	private async raceSyncConfirm(primaryPhase: Promise<void>): Promise<void> {
		const {
			filePath,
			normalizedPath,
			contentHash,
			source,
			clientScope,
			diagnosticsMode,
			syncDeadlineAt,
			abortSignal: touchAbortSignal,
		} = this.touch;

		// #707: a silent-on-clean server never answers a clean file, so
		// rather than burning the push wait's whole budget, the raced
		// primary is asked through tsserver's sync commands. They return
		// the file's real syntactic and semantic state, so a dirty answer
		// is surfaced, never discarded.
		//
		// #6015 r2, the identity rule: the sync's answer is the raced
		// primary's whenever the sync answers, and the push decides only
		// after the sync failed. The request is sent after this touch's
		// didChange on the one ordered channel, and the seam refuses the
		// answer once another text was sent (#6549). A publish carries
		// no version, and tsserver's publish for an earlier edit can
		// land after this touch's didChange (the sync answered that
		// edit and cancelled its wait, so nothing consumed it): it
		// settled this push wait as the answer, a dirty edit read clean and a clean edit read the old
		// error. So the push no longer wins a race.
		//
		// #6175: so the request goes out at once, right behind the
		// didChange. The push wait runs beside it and decides only if
		// the sync fails.
		const primaryClient = this.primaries[0].client;
		try {
			// Bounded by the raced primary's own budget (the touch takes no
			// longer than it would have waited) and the hook's or the
			// caller's reply deadline. #6172: when THIS touch spawned the
			// primary, a cold tsserver program build cannot answer inside
			// that push budget (field: 1,000 ms timeout, then the
			// end-of-wait retry confirmed at 1.6-3.7 s), so the race runs
			// to its measured bound (the typescript row's
			// `coldSpawnSyncConfirmMs`); the push wait still lapses at its
			// own budget. Warm and joined touches keep the
			// budget-to-budget bound above.
			const coldSyncBoundMs =
				this.primaries[0].acquired === "cold-spawn"
					? getStrategy(
							primaryClient.serverId,
							primaryClient.getLaunchVariant?.(),
						).coldSpawnSyncConfirmMs
					: undefined;
			const primaryDeadlineAt =
				this.waitArmedAt +
				Math.max(this.primaries[0].waitMs, coldSyncBoundMs ?? 0);
			const answer =
				touchAbortSignal?.aborted === true
					? undefined
					: await attemptTsserverSyncDiagnostics(
							filePath,
							tsserverSyncChannel(
								primaryClient,
								syncDeadlineAt === undefined
									? primaryDeadlineAt
									: Math.min(primaryDeadlineAt, syncDeadlineAt),
								touchAbortSignal,
							),
							contentHash,
							() => {
								this.unreadableReply = true;
							},
						);
			if (answer === undefined) {
				// Unavailable, failed, cut at the deadline or aborted. A server
				// that cannot be asked is decided by the push wait on its own
				// budget. For one that can (#6547), the push wait ends, and
				// without a published error the end-of-wait fallback below asks
				// once more. #6581: a reply this module cannot read (vtsls)
				// is a server that cannot be asked.
				this.askUnanswered =
					!this.unreadableReply &&
					primaryClient
						.getAdvertisedCommands()
						.includes(TSSERVER_REQUEST_COMMAND);
				await primaryPhase;
				return;
			}
			this.syncAnswer = {
				diags: answer,
				publishedAt: Date.now(),
			};
			// #707: a definitive answer well under the push-wait budget.
			// Not a timeout, not inconclusive. #6015: written when it
			// answers, before any auxiliary grace, against the raced
			// primary's own budget.
			const syncWaitedMs = Date.now() - this.waitStartedAt;
			const syncBudgetMs = this.primaries[0].budgetMs;
			logLatency({
				type: "phase",
				phase: "lsp_tsserver_sync_confirm",
				filePath: normalizedPath,
				durationMs: syncWaitedMs,
				metadata: {
					source,
					serverId: primaryClient.serverId,
					clientScope,
					diagnosticsMode,
					mode: "race",
					confirmedDiagnosticCount: answer.length,
					budgetMs: syncBudgetMs,
					savedVsBudgetMs: Math.max(0, syncBudgetMs - syncWaitedMs),
				},
			});
		} finally {
			// #5895 r6: the primary's wait is cancelled once the confirm
			// decided, so its deadline timer and listeners go with it. After
			// a failed sync it has settled already; the wait's own listener
			// removal makes the abort a no-op on a settled wait.
			this.primaries[0].cancel?.abort();
		}
	}

	// #6015: the primaries' phase: every non-auxiliary wait. The #707 sync
	// confirm decides it on every scope, and the auxiliary grace starts
	// once it is decided.
	private decidePrimaries(): Promise<void> {
		const primaryPhase: Promise<void> = this.waitsOf(this.primaries).then(
			() => {},
		);
		return this.syncEligible
			? this.raceSyncConfirm(primaryPhase)
			: primaryPhase;
	}

	private async graceAuxiliary(
		entry: ServerTouch,
		auxWaitStartedAt: number,
	): Promise<AuxGraceOutcome> {
		const budgetMs = entry.graceMs;
		let timer: ReturnType<typeof setTimeout> | undefined;
		const timeout = new Promise<false>((resolve) => {
			timer = setTimeout(() => resolve(false), budgetMs);
			if (typeof timer === "object" && "unref" in timer) {
				timer.unref?.();
			}
		});
		const raced = await Promise.race([
			entry.wait.then(() => true as const),
			timeout,
		]);
		if (timer) clearTimeout(timer);
		// #5895 r6: when the grace cut this aux off, its own wait is
		// the race's loser — cancelled like the #707 sync loser. A
		// settled wait takes the abort as a no-op.
		if (!raced) entry.cancel?.abort();
		// #1458 S1: `waitForDiagnostics` RESOLVES on its own timeout
		// (client.ts) — it never rejects, and a silent scanner that
		// published nothing looks identical, promise-wise, to one
		// that answered. `raced === true` only means "the promise
		// settled before our timer fired"; it is not proof anything
		// was published. `auxWaitRow` decides from evidence instead:
		// did this aux's `diagnosticsVersion` advance past the
		// pre-notify baseline captured before the wait started?
		//   - raced === false            → "cut_off" (our timer won;
		//     the aux's own wait never got to answer for itself).
		//   - raced === true, no evidence → "silent" (the aux's own
		//     wait gave up within its budget with nothing to report —
		//     NOT the same as having answered).
		//   - raced === true, evidence   → "answered" (a fresh
		//     publication actually landed for this touch).
		//
		// #1531: the evidence is read PER PATH. The global
		// `diagnosticsVersion` advances for every file this client
		// publishes, so a concurrent touch of an unrelated file used to
		// hand this one an unearned "answered" row. The per-path stamp
		// carries the global counter's value at store time, so the
		// comparison stays monotonic across cache evictions while
		// ignoring sibling paths.
		const elapsedMs = Date.now() - auxWaitStartedAt;

		const row = this.auxWaitRow(entry, raced);
		entry.waitRow = row;
		return {
			...row,
			budgetMs,
			elapsedMs,
			// #1458 S3: elapsed measured from BEFORE the primary wait
			// (waitStartedAt), not just from auxWaitStartedAt — this is
			// what lets a latency row validate the ~1.3s warm-scanner
			// figure the 2000ms ceiling was set from; `elapsedMs` alone
			// only covers the POST-primary aux phase.
			elapsedSinceNotifyMs: Date.now() - this.waitStartedAt,
		};
	}

	private markLatePublications(outcomes: readonly AuxGraceOutcome[]): void {
		const { filePath, options, startedAt } = this.touch;
		// #2001/#2002 collect-later: an auxiliary with NO publication
		// evidence for this content (`cut_off` — our grace timer won; or
		// `silent` — its own budget lapsed with nothing published) may still
		// publish into its client cache seconds later. Mark the pair so the
		// NEXT turn_end can probe the cache and deliver the late findings
		// instead of dropping them on the floor. Exclusions mirror the
		// coverage-gap policy: `answered` already rode along, a #1493-exempt
		// scanner's stored findings are bound to exactly these bytes (its
		// answer is already carried), and DEFERRED servers never received
		// this content at all (#1459) — their cache describes the PREVIOUS
		// revision and probing it would replay stale findings.
		for (const [index, entry] of this.auxiliaries.entries()) {
			const { serverId, outcome, publishedThisContent } = outcomes[index];
			entry.late =
				!publishedThisContent &&
				(outcome === "cut_off" ||
					outcome === "silent" ||
					// #5911 r2: was labelled silent, and keeps its mark.
					outcome === "died" ||
					// #5911 r3: labelled aborted, and keeps the silent mark.
					outcome === "aborted") &&
				// #2324 R2-A/R3-A: ast-grep's napi fallback is a
				// SECOND producer of coverage for this exact pair,
				// dispatched CONCURRENTLY with this whole touch
				// (dispatcher.ts's Promise.all groups) — not just
				// concurrently with this wait. On a COLD touch,
				// getClientsForFile's spawn+handshake (above, before
				// waitStartedAt is ever captured) can itself take
				// long enough that napi's near-instant Gate-B check
				// records coverage BEFORE waitStartedAt — the
				// issue's own 68ms race shape. Baseline on startedAt
				// instead: stamped at touchFile's own entry, before
				// ANY spawn work, so it is the earliest instant this
				// touch's own napi run could possibly predate. Still
				// excludes a stale record from an EARLIER touch,
				// which is all the staleness guard needs.
				!(
					serverId === "ast-grep" &&
					napiFallbackCoveredSince(filePath, startedAt)
				);
			if (!entry.late) continue;
			// #3482: the baseline is this touch's entry, before any
			// spawn or notify, not the end of this wait (an edit
			// inside the wait would predate it); the scanner was
			// sent `content`, so any later disk edit is stale. Each
			// pair is also bound to the backlog its scanner still
			// had to publish.
			markPendingAuxiliaryCoverage(
				filePath,
				[serverId],
				startedAt,
				undefined,
				undefined,
				captureAuxPublicationBacklog(entry.client, filePath),
				undefined,
				options.sessionId,
			);
		}
	}

	private recordAuxOutcomes(
		outcomes: readonly AuxGraceOutcome[],
		auxWaitStartedAt: number,
	): void {
		const { filePath, normalizedPath, options, clientScope, startedAt } =
			this.touch;
		for (const { serverId, outcome } of outcomes) {
			if (outcome === "not_covered")
				markUnpublishedScan(filePath, serverId, startedAt, options.sessionId);
		}
		logLatency({
			type: "phase",
			phase: "lsp_aux_wait_outcome",
			filePath: normalizedPath,
			durationMs: Date.now() - auxWaitStartedAt,
			// #1533: `waitShape` names the producer, because the aggregate
			// path emits the same row with the same outcome vocabulary
			// minus `cut_off`. A field query that sees only `silent` rows
			// must be able to tell "our ceiling was in play" from "the
			// auxiliary's own full budget lapsed".
			metadata: { clientScope, waitShape: "aux_grace", outcomes },
		});
	}

	// The push wait — same per-server budget composition as before #707.
	private awaitAll(primaryDecided: Promise<void>): Promise<void> {
		return this.hasTouchAuxiliaries
			? (() => {
					// After all primaries settle, use the same per-auxiliary budget
					// that bounded its own diagnostic wait. Warm acquisitions retain
					// the 2000ms ceiling; cold acquisitions include observed startup.
					// Late aux results are dropped from this wait. A later unchanged-
					// content read may carry a SHA-256-bound cache publication before its
					// resync clears the cache; changed or unknown content never replays.
					// Aux servers that answer within the grace are included automatically since
					// their waitForDiagnostics already resolved. The cut-off server ids
					// are logged in the latency metadata (lsp_touch_file phase, field
					// `auxCutOffServerIds`).
					return primaryDecided.then(async () => {
						const auxWaitStartedAt = Date.now();
						const outcomes = await Promise.all(
							this.auxiliaries.map((entry) =>
								this.graceAuxiliary(entry, auxWaitStartedAt),
							),
						);
						this.markLatePublications(outcomes);
						this.recordAuxOutcomes(outcomes, auxWaitStartedAt);
					});
				})()
			: // #6547: no grace on this scope: the auxiliaries run to their own
				// budgets, beside or after the primaries' phase.
				primaryDecided.then(async () => {
					await this.waitsOf(this.auxiliaries);
				});
	}

	private latchSilentCustomServers(): void {
		// #5895 r10: a probe that ended without measuring the server's silence
		// latches nothing. A cut first-contact AUXILIARY's probe can end after
		// this loop, so that one is still latched (#5911 state table row 9).
		const customEntries = this.records.filter(
			({ info }) => info.custom === true,
		);
		for (const entry of customEntries) {
			if (
				!this.latches.published.has(entry.info.id) &&
				!this.latches.unsupported.has(entry.info.id) &&
				!entry.ends.has("cut-off") &&
				!entry.ends.has("errored") &&
				!entry.ends.has("unmeasured") &&
				entry.client.getWorkspaceDiagnosticsSupport().mode !== "pull" &&
				!this.answeredForThisTouch(entry) &&
				this.latches.latchUnsupported(entry.info.id)
			)
				this.unsupported.add(entry);
		}
		for (const entry of customEntries)
			if (this.latches.unsupported.has(entry.info.id))
				this.unsupported.add(entry);
	}

	private recordAggregateAuxRows(waitedMs: number): void {
		const { normalizedPath, options, clientScope } = this.touch;
		// #1533: the same auxiliary coverage evidence for a collecting touch that
		// did NOT enter the aux-grace wait — in practice `clientScope: "all"`, the
		// batch/directory scan surface. Auxiliaries ARE spawned on that scope
		// (`getClientsForFile` returns every matching server, #573) and each one is
		// waited on inside `waitsOf(auxiliaryEntries)` on its own per-server
		// budget, but `hasTouchAuxiliaries` is `with-auxiliary`-only, so no evidence
		// was ever derived and a silent scanner aggregated as an unqualified
		// `"confirmed"` — the #1493 false clean surviving on a different scope.
		//
		// NO SECOND WAIT. Every aux promise here has already settled (the
		// `Promise.all` above awaited it), so this reads post-wait state only. That
		// is deliberate: #1459's resync gate exists to ABSORB the aux fan-out of an
		// "all"-scope sweep into deferrals, and entering a per-neighbour aux grace
		// here would pay back the latency that gate just recovered. The evidence is
		// free; only the verdict changes.
		//
		// WHICH verdicts change, stated without overreach. Where the auxiliary's
		// budget is the MAX over waited servers (`perServerTimeout` is
		// `min(callerCap, strategyWait)` per server, `timeoutMs` is the max across
		// them), a silent auxiliary already tripped `diagnosticsTimedOut` and the
		// touch was already `inconclusive` — which is decided BEFORE the coverage
		// gap, so those results are unchanged. That covers opengrep on every current
		// per-edit path, whose 3500 exceeds either cap. But a FASTER auxiliary beside
		// a slower primary (typos 1500 or ast-grep 1800 next to rust-analyzer 3000
		// under a 2000 cap) settles inside `timeoutMs`, so nothing timed out and this
		// block genuinely narrows a result that used to read `confirmed`. That is the
		// fix working: the scanner said nothing about these bytes. It is fail-safe —
		// the primary's findings still ride along and only the coverage claim is
		// withdrawn — and the cost is a skipped cache seed for that file. Both cases
		// are pinned in `tests/clients/lsp/service-aux-grace.test.ts`.
		//
		// `cut_off` cannot arise on this path — there is no grace timer to end a
		// wait early — so the shapes are `answered` / `silent` / `died` / `deferred`, decided
		// by exactly the rules the grace path uses (#1458 S1: a settled promise is
		// not proof of a publication; only a `diagnosticsVersion` advance past the
		// pre-notify baseline is). `waitShape` distinguishes the two producers in
		// field data, since a `silent` row here means the auxiliary's own full
		// per-server budget lapsed rather than our ceiling cutting it short.
		//
		// A server the caller EXCLUDED (`WORKSPACE_SWEEP_EXCLUDED_SERVER_IDS`, #584)
		// never reaches `spawned`, so it cannot be reported here — an excluded-by-
		// design scanner is a routing decision, not a coverage gap, exactly as
		// `brokenSkippedAuxiliaryServerIds` already treats it.
		//
		// Written as `!hasTouchAuxiliaries` rather than `clientScope === "all"` so a
		// future scope that spawns auxiliaries without entering the grace wait fails
		// closed here by default instead of needing to be remembered. #6015: an
		// answered #707 tsserver sync confirm cancels the raced primary's wait,
		// and every other wait has settled by here: the confirm only decides
		// the primaries' phase that `pushWait` awaits.
		//
		// `elapsedMs` and `elapsedSinceNotifyMs` are equal by construction here:
		// there is no separate post-primary aux phase to measure, so both describe
		// the one aggregate wait. Both fields are kept so a query can read either
		// producer's rows without special-casing the schema.
		//
		// The evidence is read PER PATH, through the same `readPathVersion` accessor
		// the grace path uses (#1531, landed on master while this was in review).
		// This is NOT interchangeable with `client.diagnosticsVersion`: that global
		// counter also advances for files this touch never mentions, so two
		// CONCURRENT touches sharing one auxiliary client cross-satisfy — a
		// publication for a.ts hands b.ts an unearned `answered`. That matters
		// especially here, because the highest-frequency `"all"` caller (the cascade
		// neighbour fan-out in `clients/dispatch/integration.ts`) is a
		// `Promise.allSettled` and its touches are always concurrent. Reading the
		// per-path stamp keeps this comparison on the SAME axis `baseline` was
		// captured on, and `undefined` from a double that predates the accessor fails
		// CLOSED rather than silently reverting to the global counter.
		if (!this.hasTouchAuxiliaries && options.collectDiagnostics === true) {
			if (this.auxiliaries.length > 0) {
				const outcomes = this.auxiliaries.map((entry) => ({
					...(entry.waitRow = this.auxWaitRow(entry)),
					budgetMs: entry.budgetMs,
					elapsedMs: waitedMs,
					elapsedSinceNotifyMs: waitedMs,
				}));
				logLatency({
					type: "phase",
					phase: "lsp_aux_wait_outcome",
					filePath: normalizedPath,
					durationMs: waitedMs,
					metadata: { clientScope, waitShape: "aggregate", outcomes },
				});
			}
		}
	}

	private judgeLapse(waitedMs: number, timeoutMs: number): void {
		const {
			normalizedPath,
			source,
			clientScope,
			diagnosticsMode,
			abortSignal: touchAbortSignal,
		} = this.touch;
		// #6015: a won sync confirm (its row is written in the race) does not
		// skip this. On the with-auxiliary scope an auxiliary can still lapse
		// beside it; its timeout is recorded as before, and the confirmed
		// primary reads answered (`answeredForThisTouch`).
		if (
			waitedMs + 20 >= timeoutMs ||
			this.records.some(({ ends }) => ends.has("errored")) ||
			this.records.some(endedUnanswered) ||
			this.primaries.some(this.onlyAskSettles)
		) {
			// #5895 r9: something lapsed besides a dead client's wait. Only
			// then are the timeout records below true.
			const lapsed =
				waitedMs + 20 >= timeoutMs ||
				this.records.some(
					(entry) => endedUnanswered(entry) && !endedBeforeLapse(entry),
				);
			// Within ~20 ms of the configured budget we treat it as a timeout;
			// the LSP didn't beat the cap. Diagnostics that arrive late still
			// land in the client's cache and surface on the next edit.
			//
			// #5306: a primary's client wait that RETURNED "deadline-expired" is
			// a lapsed wait whatever the clock says (`endedUnanswered`, which
			// excludes auxiliaries; #6055 dropped its silent-on-clean exclusion). Elapsed time
			// alone read it as a confirmed clean whenever another server's budget
			// was larger. Whether the server still answered is decided below from
			// evidence, as for any other lapse.
			//
			// #1549: WHOSE budget lapsed decides the verdict. `timeoutMs` is the MAX
			// over the servers waited on, so a slow auxiliary (opengrep declares
			// 3500ms) sets the aggregate deadline for the whole touch — and a
			// touch-wide `diagnosticsTimedOut = true` then discarded a primary answer
			// that landed in 100ms. Attribute the lapse per server instead: the
			// touch is inconclusive only when a PRIMARY produced no evidence; an
			// auxiliary that produced none becomes a named coverage gap below.
			//
			// Evidence, not promise settlement (#1458 S1): `waitForDiagnostics`
			// resolves on its own timeout, so a settled wait proves nothing. The
			// per-path publication stamp advancing past this touch's pre-notify
			// baseline (#1531) is the primary signal; a present per-file cache entry
			// is the second, because the notify this touch just sent cleared that
			// entry (`clearDiagnosticsForPath`), so a present one can only be a fresh
			// answer — the same signal #814's aggregate gate already trusts.
			//
			// Every unknown fails CLOSED: a client that exposes neither accessor
			// reads as unanswered, which for a primary is exactly the pre-#1549
			// verdict. This block can therefore only ever NARROW an inconclusive
			// touch, never create one.
			// A deferred server was never sent this content and is not waited on, so
			// it cannot have "timed out" — it is already reported as a coverage gap.
			const waited = this.records.filter(
				(entry) => entry.send !== "deferred" && !this.unsupported.has(entry),
			);
			const unanswered = waited.filter((entry) =>
				entry.auxiliary
					? auxiliaryCoverageGap([this.auxWaitRow(entry)]).length > 0
					: !this.answeredForThisTouch(entry),
			);
			for (const entry of unanswered) entry.silence = "unanswered";
			// Fail-safe: a touch with no waited-on primary has no primary answer to
			// preserve, so it keeps the pre-#1549 touch-wide verdict rather than
			// absolving itself on an auxiliary's evidence.
			const hasWaitedPrimary = waited.some((entry) => !entry.auxiliary);
			const hasUnsupportedPrimary = this.primaries.some((entry) =>
				this.unsupported.has(entry),
			);
			this.timedOut =
				(!hasWaitedPrimary && !hasUnsupportedPrimary) ||
				unanswered.some((entry) => !entry.auxiliary);
			// #5097: a wait the caller's Esc ended is no budget that lapsed. The
			// verdict above stays what it is (no answer, so inconclusive), and
			// the budget rows below are for lapses only: written for an abort
			// they would charge the server a timeout it never had. #5895 r9: the
			// same holds for a wait its client's death ended. #5911: so a touch
			// whose only unanswered servers died writes no row at all, even
			// when a death inside the last 20 ms made the clock read a lapse.
			const anyUnansweredLapsed = unanswered.some(
				(entry) => !endedBeforeLapse(entry),
			);
			if (touchAbortSignal?.aborted !== true && lapsed && anyUnansweredLapsed) {
				for (const entry of unanswered) {
					if (endedBeforeLapse(entry)) continue;
					incrementDegradationCount({
						kind: "lsp-diagnostics-timeout",
						// `info.id` is the authoritative server identity carried by
						// every spawned entry. The client test doubles (and some
						// lightweight clients) need not expose a serverId property;
						// ledger recording must never abort the touch or alter #570's
						// timeout-preserves-last-known-diagnostics semantics.
						subject: entry.info.id,
						reason: "diagnostics wait timed out",
					});
				}
				logLatency({
					type: "phase",
					phase: "lsp_diagnostics_timeout",
					filePath: normalizedPath,
					durationMs: waitedMs,
					metadata: {
						source,
						// #1444: WHICH server(s) burned the budget — without this the
						// ~221/day timeout rows can't be attributed to a server at all.
						// `info.id` (not `client.serverId`) for the same reason the
						// degradation ledger above uses it: test doubles and lightweight
						// clients need not expose `serverId`.
						serverIds: serverIdsOf(this.records),
						clientScope,
						diagnosticsMode,
						timeoutMs,
						// #1549: which of those servers actually produced no evidence, and
						// whether the lapse is attributable to a primary (the touch is
						// inconclusive) or only to auxiliaries (a named coverage gap, with
						// the primary's findings intact). Without these two fields a
						// forensic sweep cannot tell the two apart at all.
						unansweredServerIds: serverIdsOf(unanswered),
						attributedToPrimary: this.timedOut,
					},
				});
			}
		}
	}

	private async waitOutProgressWindow(): Promise<void> {
		const {
			filePath,
			options,
			startedAt,
			abortSignal: touchAbortSignal,
		} = this.touch;
		// #6094 r4/r5: a diagnostic query (`explicitQuery`, or
		// `waitOutProgressBeginWindow` on a route that must not take the
		// #5306 floor) asked for an answer inside the caller's own wait
		// budget, so it waits out the remainder of a trait primary's
		// progress-begin window (bounded by what is left of that budget)
		// before the merge below reads the caches. The pipeline touch keeps
		// the no-inline-wait rule.
		// #6094 r13 (R13-WIN): the wait sits HERE, before the one-tick
		// merge snapshot (#1586, #5040, #6015), and ends on the first
		// stored finding, so a check that publishes inside the window is
		// the touch's answer. It slept blind after the merge before, and
		// the tool printed "confirmed clean" with the error stored. An
		// empty publication does not end it (the r3 grace rule reads an
		// empty answer inside the window as unsettled); progress begun in
		// the window reads inconclusive through the active-token arm of the
		// verdict, a receipt still in the quiet window at the exit through
		// its pending-publication arm, and an expired window settles clean
		// instead of timing the query out.
		if (
			options.explicitQuery === true ||
			options.waitOutProgressBeginWindow === true
		) {
			// #6174 CR FS: the caller's budget runs from the touch start, so
			// the window wait gets only what the pull and the earlier waits
			// left of it. One deadline for every primary, never a fresh
			// `maxClientWaitMs` per wait.
			const budgetEndsAt =
				options.maxClientWaitMs !== undefined
					? startedAt + options.maxClientWaitMs
					: Infinity;
			for (const entry of this.records) {
				if (entry.auxiliary) continue;
				const strategy = getStrategy(
					entry.info.id,
					entry.client.getLaunchVariant?.(),
				);
				const grace = strategy.progressBeginGraceMs;
				if (grace === undefined || strategy.workDoneProgress !== true) continue;
				const changedAtMs =
					entry.client.getDocumentChangedAtMs?.(filePath) ??
					entry.client.getSentContent?.(filePath)?.changedAtMs;
				if (changedAtMs === undefined) continue;
				const stored = entry.client.waitForStoredFindings?.(
					filePath,
					Math.min(changedAtMs + grace, budgetEndsAt),
				);
				// CR fW: Escape ends this wait, not the window expiry
				// (`untilAborted`, the file's abort-aware race). The primitive
				// returns at once when the cache already holds a finding or
				// the deadline has passed.
				if (stored) await untilAborted(stored, touchAbortSignal);
				if (touchAbortSignal?.aborted === true) break;
			}
		}
	}

	private freezeAndRead(): void {
		const { filePath, options } = this.touch;

		// #1586: THE coverage evaluation, taken ONCE, here — the last statement before
		// the merge, with no `await` between it and the drop it authorizes. Everything
		// that shares the merge's consequences reads this frozen set and never asks
		// the live predicate again.
		//
		// The review round on this change proved why the freeze has to be the unit.
		// `touchFile` awaits after the merge — `brokenSkippedAuxiliaryServerIds` on
		// every collecting touch, the tsserver sync and liveness gates on theirs — and
		// a publication landing in that window flips the live predicate. Re-asking it
		// when the coverage gap was named then un-named a scanner whose findings the
		// merge had ALREADY dropped: `.diags` missing the scanner's answer while the
		// touch claimed `confirmed`, which unblocks the `lastKnownDiagnostics` prime
		// and the `demonstratedReady` mark that `coverageGap` exists to hold shut.
		// That is #1459's blackout reading as scanned-clean — the overclaim direction,
		// and the worse one. A drop is an action; a later answer cannot undo it, so
		// the naming must be settled from the same instant that authorized it.
		// An AUXILIARY whose notify write never landed still holds the previous
		// content's findings — nothing cleared its cache — and before this change that
		// touch was blanket `inconclusive`, so no consumer read the merged array. Now
		// the primary's answer flows, which means the auxiliary's stale findings would
		// flow with it and be reported (with the previous revision's line numbers) as
		// this touch's answer. Drop them; the write failure is reported as a coverage
		// gap instead.
		// Auxiliaries only. A PRIMARY keeps #570's deliberate
		// timeout-preserves-last-known-diagnostics semantics, and its write failure
		// makes the touch inconclusive anyway, so no consumer reads the array as
		// current.
		// #1586: `dropped` is every contribution this merge withholds. The merged
		// BINDING reads it too (#1459's door, which filtered the raw deferral set and
		// so excluded the fingerprint of a deferred-but-covered scanner whose findings
		// the merge had just kept) — a dropped contributor must lose its findings and
		// its binding together, or the merged `boundToCurrentDisk` describes bytes the
		// result no longer contains.
		// #6041: an auxiliary whose stored publication the client could not
		// attribute (a send of other bytes was owed when it landed) holds findings
		// no version ties to these bytes. It loses them here, this touch and every
		// later one that reads the same stored publication (#6060 review F8).
		// #5040: the version and publish stamp of each contributor, read in the
		// SAME tick as the cache snapshot below. `reusedAnswer` describes what
		// `collected` holds, so it must be decided from these, never from a read
		// after the awaits that follow (the readiness key, the auxiliary skip
		// scan): a server that publishes in one of those moves its version past
		// the baseline while `collected` still carries the older array, and the
		// later read would call that array the touch's own answer.
		// #6015 (WK): the diagnostics are read here once too. The end-of-wait
		// retry below merges again after its sync await; re-reading the caches
		// then let an auxiliary that published meanwhile into a result whose
		// coverage was decided without it. #6094: the late-pair mark reads this
		// record as well, so a finding counts as told only if the caller got it.
		for (const entry of this.records) {
			const { auxiliary, send } = entry;
			entry.covered = this.auxCoversThisContent(entry);
			entry.unbound = !entry.covered && this.auxEarlierSendMayAnswer(entry);
			entry.dropped =
				entry.unbound ||
				(!entry.covered &&
					(send === "deferred" || (auxiliary && send === "timedOut")));
		}
		// Every drop is decided before the first answer is read.
		if (options.collectDiagnostics)
			for (const entry of this.records) {
				const { client } = entry;
				entry.answer = {
					diags: client.getDiagnostics(filePath),
					pathVersion: readPathVersion(this.touch.filePath, client),
					publishedAt: client.getDiagnosticsPublishedAt?.(filePath),
					heldEmptyMs: client.getAnswerBacklogForPath?.(filePath)?.heldEmptyMs,
				};
			}
	}

	// #707: when the racing sync confirm won the wait, its answer IS the raced
	// primary's contribution: the file's real syntactic + semantic state
	// straight from tsserver (clean = [], dirty = real findings that a
	// silentOnClean server had computed but never published). #6015: every
	// other contributor (the auxiliaries of a with-auxiliary touch) merges
	// from its cache as always.
	private readonly mergeCollected = (syncAnswer: AnswerAtMerge | undefined) => {
		if (syncAnswer && this.primaries[0]) this.primaries[0].answer = syncAnswer;
		return mergeLspDiagnostics([
			// #1459: a DEFERRED server's cache still holds the PREVIOUS
			// content's findings — the resync that would have cleared it never
			// ran. Merging them would report another revision's findings (and
			// its line numbers) as this touch's answer, the one hazard the
			// gate itself creates. Drop them; the gap is reported instead.
			// #1586: unless the scanner has since published for exactly these
			// bytes — `dropped` is the one frozen answer the
			// coverage naming and the merged binding read too.
			...this.records.flatMap(({ info, dropped, answer }) =>
				dropped ? [] : attributeDiagnostics(info.id, answer!.diags),
			),
			...this.records.flatMap(({ info, carried }) =>
				carried ? attributeDiagnostics(info.id, carried.diags) : [],
			),
		]);
	};

	private async askSyncAtEndOfWait(): Promise<void> {
		const {
			filePath,
			normalizedPath,
			contentHash,
			source,
			clientScope,
			diagnosticsMode,
			startedAt,
			syncDeadlineAt,
			abortSignal: touchAbortSignal,
		} = this.touch;
		// #707 end-of-wait fallback: when the racing confirm did NOT decide the
		// wait (sync unavailable/failed mid-race, or push resolved as a bare
		// timeout) and the wait timed out with an empty result on an eligible
		// touch, give the sync clean-confirm one last shot before reporting
		// inconclusive. `tsserverSyncEligible` already encodes every gate (notify
		// succeeded, collecting, one primary, push-only, `canAskTsserver`). If the sync call
		// answers (even with an empty body, which is a confirmed clean), we use
		// those diagnostics as the confirmed result and clear the
		// `diagnosticsTimedOut` flag so the touch is no longer treated as
		// inconclusive. Sync diagnostics on a dirty file are surfaced, not
		// discarded. If the sync call fails or is unavailable, we fall through to
		// today's behavior: `inconclusive` = true, `collected` unchanged. This
		// turns "unconfirmed after ~1000ms" into "confirmed at ~wait+sync-RTT"
		// even when the race path couldn't answer.
		const syncClient = this.primaries[0]?.client;
		if (
			this.timedOut &&
			this.syncEligible &&
			!this.unreadableReply &&
			// #5895 r11 (Greptile ALH-f): after the caller's abort no new wait
			// starts on this touch: an Escape must not buy a second wait. A
			// death still asks: the dead client refuses at once.
			// r12: the touch's own captured signal, never the ambient slot, which
			// the tool_result hook clears once the Escape resolves.
			touchAbortSignal?.aborted !== true &&
			syncClient !== undefined &&
			this.collected !== undefined &&
			// #6015: the primary said nothing of an error; an auxiliary's findings
			// beside it do not answer for the primary.
			publicationLeavesErrorsOpen(syncClient.getDiagnostics(filePath))
		) {
			try {
				// #6015 (WQ): ends at the hook's deadline or the caller's reply
				// deadline (r3), the read-only probe ceiling when neither is
				// set, or on the touch's own abort.
				const syncResult = await attemptTsserverSyncDiagnostics(
					filePath,
					tsserverSyncChannel(syncClient, syncDeadlineAt, touchAbortSignal),
					contentHash,
				);
				if (syncResult !== undefined) {
					// #6094: the command answered; nothing later is owed.
					this.primaries[0].silence = undefined;
					// Sync answered — confirmed result (clean or with diagnostics).
					// Clear the timed-out flag so the touch is no longer inconclusive.
					this.timedOut = false;
					this.retractPrimaryTimeoutAttribution(); // #1549
					this.syncConfirmed = true;
					// #6015: the auxiliaries' findings stay in the result.
					this.collected = this.mergeCollected({
						diags: syncResult,
						publishedAt: Date.now(),
					});
					logLatency({
						type: "phase",
						phase: "lsp_tsserver_sync_confirm",
						filePath: normalizedPath,
						durationMs: Date.now() - startedAt,
						metadata: {
							source,
							clientScope,
							diagnosticsMode,
							mode: "end-of-wait",
							confirmedDiagnosticCount: syncResult.length,
						},
					});
				}
			} catch {
				// Any failure here falls through to today's inconclusive behavior.
			}
		}
	}

	private async readCollected(): Promise<void> {
		const { options, clientScope } = this.touch;
		this.collected = options.collectDiagnostics
			? this.mergeCollected(this.syncAnswer)
			: undefined;
		// #1095 (P3-b): whether `collected` came from a tsserver sync confirm
		// (`tsserverSyncRequest`) rather than the publish cache. A sync-confirmed
		// result is authoritative for the CURRENT buffer but is NOT tied to the
		// publish-path content binding (`diagnosticBindings`, set on publish), so
		// composing that binding here could let a STALE publish fingerprint demote a
		// genuinely-fresh sync answer to `false`. The end-of-wait fallback below can
		// also set this. When true, the binding is surfaced as "unknown" (honest,
		// non-demoting) rather than the stale publish binding.
		this.syncConfirmed = this.syncAnswer !== undefined;

		await this.askSyncAtEndOfWait();
		// #799: a server with no request to answer has only its silence. One
		// that was asked and failed above stays inconclusive (#707); the warm-up
		// collects nothing, so it was never asked again and keeps this fallback
		// (#3187). The confirmed answer is empty whatever the merge took.
		if (
			clientScope === "primary" &&
			(!this.syncEligible || this.isWarmupTouch) &&
			(await this.silenceReadsClean()) &&
			this.collected !== undefined
		)
			this.collected = mergeLspDiagnostics([]);
	}
}
