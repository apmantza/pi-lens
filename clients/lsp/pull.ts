/**
 * One server's pull requests (#6758): what was asked, how each ended, and
 * whether a reply is still about the bytes it was asked on. This module owns
 * the request and its end; `diagnostic-evidence.ts` owns the stored answer and
 * what it proves.
 */
import { emitBounded } from "../bounded-telemetry.js";
import { untilAborted, withDeadline } from "../deadline-utils.js";
import type { DegradationKind } from "../degradation-ledger.js";
import { MAX_TIMER_DELAY_MS, positiveIntEnv } from "../env-utils.js";
import { getProcessSingleton } from "../process-singletons.js";
import { raceToCompletion } from "./aggregation.js";
import type {
	LSPClientState,
	LSPDiagnostic,
	LSPPullFailure,
	RequestBound,
	RequestSettlement,
} from "./client.js";
import type { ReadonlyDiagnostic } from "./diagnostic-evidence.js";
import { normalizeMapKey } from "./path-utils.js";
import { diskPathForSyscall, diskPathOfUri } from "../path-types.js";
import {
	type ingestLspDiagnostics,
	recordMissingPositionContent,
} from "./position-encoding.js";
import { isCancellationError } from "./request-timeout-error.js";
import type { LspTimedOutPull } from "./server-traits.js";

// Per-request ceiling for pull diagnostics (textDocument/diagnostic), mirroring
// NAV_REQUEST_TIMEOUT_MS. safeSendRequest only settles on a reply or a *destroyed*
// stream, so a pull-mode server that is alive but hung (accepts the request, never
// replies) would await forever — hanging clientWaitForDiagnostics and, upstream,
// the diagnostics flush. On timeout the request is treated as `unavailable`, which
// (per #240) is NOT read as clean and falls through to the bounded push backstop.
const PULL_REQUEST_TIMEOUT_MS = positiveIntEnv(
	"PI_LENS_LSP_PULL_REQUEST_TIMEOUT_MS",
	10_000,
	MAX_TIMER_DELAY_MS,
	"max",
);
// #1773: the smallest budget this codebase treats as usable — dispatching
// BELOW it is not a real attempt. The old clamp (`Math.max(1, ...)`) let an
// exhausted `budgetMs` (0 or negative) through as a 1ms pull — sent, timed
// out by construction, and recorded as a genuine `lsp_pull_diagnostic_timeout`
// with a fabricated `effectiveBudgetMs: 1` (observed live: both pull-timeout
// records in the 2026-08-20 plegma dogfood session carried exactly that).
// 5ms sits below the smallest budget this codebase's own regression fixtures
// already treat as a real dispatch (`tests/clients/lsp/pull-diagnostic-
// timeout-telemetry.test.ts` exercises 20ms and 30ms as genuinely-attempted-
// then-timed-out) and above the 1-4ms band that is indistinguishable from
// "already exhausted" — a local stdio server round trip (write + compute +
// parse) needs more than a handful of milliseconds even on the fast path.
// `budgetMs === PULL_MIN_USABLE_BUDGET_MS` dispatches (the comparison below
// is strict `<`), so the name reads literally: this is the floor value that
// still gets a real attempt.
export const PULL_MIN_USABLE_BUDGET_MS = 5;
/** #6232: ServerCancelled (-32802) asks the pull again at most this many times. */
const MAX_SERVER_CANCELLED_RETRIGGERS = 1;

type ServerStatus = LSPClientState["serverStatus"];

/** What the client lends one request: its transport, its readiness and the
 *  evidence store's writes. */
export interface PullHost {
	readonly serverId: string;
	readonly root: string;
	/** A timed-out pull left open is cancelled after this long. */
	readonly lateCeilingMs: number;
	alive(): boolean;
	status(): ServerStatus;
	sources(): (string | undefined)[];
	retriggerAllowed(): boolean;
	send<T>(
		params: unknown,
		signal: AbortSignal,
		settlement: RequestSettlement,
		bound: RequestBound,
	): Promise<T | undefined>;
	uri(filePath: string, normalizedPath: string): string;
	/** Was the server ready for the whole of a request sent under `sentAt`? */
	settled(filePath: string, sentAt: ServerStatus): boolean;
	gate(filePath: string): void;
	/** The server refused the method: it is a push server from here on. */
	refuse(): void;
	readonly answers: {
		resultId(sourceKey: string): string | undefined;
		remember(sourceKey: string, resultId: string | undefined): void;
		requested(path: string): void;
		ingest(
			filePath: string,
			items: LSPDiagnostic[],
		): ReturnType<typeof ingestLspDiagnostics>;
		sourceCount(path: string, identifier: string | undefined): number;
		union(path: string): readonly ReadonlyDiagnostic[] | undefined;
		store(
			path: string,
			identifier: string | undefined,
			items: LSPDiagnostic[],
		): void;
		storeRelated(
			path: string,
			identifier: string | undefined,
			items: LSPDiagnostic[],
		): void;
		date(
			path: string,
			identifier: string | undefined,
			answeredAt: number,
			revision: number | undefined,
		): void;
		allCurrent(path: string): boolean;
		stamp(
			path: string,
			answer: readonly ReadonlyDiagnostic[],
			complete: boolean,
		): void;
		answered(): void;
		failed(): void;
		announce(path: string): void;
	};
}

/** One server's requests. Its records are private: callers get judged answers. */
export interface PullRequests {
	/** Pulls every registered source for a file. */
	request(
		host: PullHost,
		filePath: string,
		budgetMs: number | undefined,
		abortSignal: AbortSignal | undefined,
	): Promise<PullDiagnosticsOutcome>;
	/** The server was told of a change (a document's text, a closed or created
	 *  file), so an open pull may answer for older content (#6627). */
	serverTold(): void;
	/** The path's answers no longer describe its bytes: a reply in flight is
	 *  dropped (#1667). */
	contentReplaced(path: string): void;
	/** Cancel the pulls left open for one document, or all of them (#6162). */
	cancelOpen(path?: string): void;
	/** A diagnostic source was unregistered (#1667). */
	sourceRetired(identifier: string): void;
	/** A source's report for the path was accepted (#6162). */
	answered(path: string, identifier: string | undefined): void;
	/**
	 * Is a report sent at `sentSerial` too old for a path it did not ask about:
	 * the path was resynced or closed since. A `late` report, one past our limit,
	 * also yields to an answer the same source gave after the send; in time, the
	 * last answer wins. A push or another source never counts: their findings are
	 * stored beside this source's, not over them (#6162).
	 */
	movedSince(
		path: string,
		identifier: string | undefined,
		sentSerial: number,
		late: boolean,
	): boolean;
	/** Asks later whether the path's content was replaced since this call. */
	watchContent(path: string): () => boolean;
	/** Asks later whether a pull for the path went out since this call. */
	watchSends(path: string): () => boolean;
	failures(): LSPPullFailure[];
}

/** #6627: a pull nobody waits for any more that the server has not settled,
 *  and the {@link toldRevision} it was sent under. */
interface AbandonedPull {
	readonly told: number;
	readonly request: Promise<unknown>;
	/** #6162: set for a pull left open for its late reply, until its ceiling. */
	open?: OpenPull;
}

/** #6162: a timed-out pull that is not cancelled yet. Its `request` settles
 *  with what the reply stored, so a repeat ask can wait on it. */
interface OpenPull {
	/** The pull generation at the send: a later one discards the reply. */
	readonly generation: number;
	/** Sends `$/cancelRequest`. */
	readonly cancel: () => void;
	/** After this long it is cancelled and no longer holds a new ask back. */
	readonly ceilingMs: number;
}

interface Book {
	/** #6162: `LSPServerInfo.timedOutPull`. Absent leaves the pull open. */
	readonly timedOut: LspTimedOutPull | undefined;
	readonly generations: Map<string, number>;
	/** #1667: the newest request's sequence, by source key. */
	readonly sequences: Map<string, number>;
	lastSequence: number;
	/** #6162: when each source last answered for a path, by source key. */
	readonly answerSerials: Map<string, number>;
	readonly abandoned: Map<string, AbandonedPull[]>;
	told: number;
	readonly failures: LSPPullFailure[];
}

/** #1889: with this many abandoned pulls open, a source sends no more. A pull
 *  counts only once it is abandoned, so touches that overlap can each send one
 *  first and leave more open than this (5 seen with four at once). */
const MAX_ABANDONED_PULLS = 2;

// NUL is the one byte a filesystem path can never contain, so
// `path + SEP + identifier` is unambiguous: no path/identifier pair can
// produce the same key as a different pair, and the bare source's key (the
// plain path) can never collide with a named source's.
const PULL_SOURCE_KEY_SEPARATOR = "\u0000";
export const BARE_PULL_SOURCE = "";

export function pullSourceKey(
	normalizedPath: string,
	identifier: string | undefined,
): string {
	return identifier === undefined
		? normalizedPath
		: `${normalizedPath}${PULL_SOURCE_KEY_SEPARATOR}${identifier}`;
}

/** Is `sourceKey` one of this path's: the bare one or a named source's? */
export function isSourceKeyOf(
	sourceKey: string,
	normalizedPath: string,
): boolean {
	return (
		sourceKey === normalizedPath ||
		sourceKey.startsWith(`${normalizedPath}${PULL_SOURCE_KEY_SEPARATOR}`)
	);
}

/** #6162: one serial per answer in this process, so a restarted server's first
 *  answer is newer than its predecessor's last, whichever module copy took it. */
const answerSerials = getProcessSingleton<{ last: number }>(
	"lsp-diagnostic-answer-serial",
	1,
	() => ({ last: 0 }),
);

/** #6162: a place in the one order of sends, answers and resyncs. */
export function takeAnswerSerial(): number {
	return ++answerSerials.last;
}

function generationOf(book: Book, normalizedPath: string): number {
	return book.generations.get(normalizedPath) ?? 0;
}

/** Was the path's content replaced after `generation` was read? */
function replacedSince(
	book: Book,
	normalizedPath: string,
	generation: number,
): boolean {
	return generationOf(book, normalizedPath) !== generation;
}

/** #1667: claim the newest-request slot for a source. Claimed at REQUEST time;
 *  {@link superseded} re-checks it at WRITE time so a slow answer from an
 *  earlier fan-out cannot overwrite a newer one's. */
function claimSequence(book: Book, sourceKey: string): number {
	book.lastSequence += 1;
	book.sequences.set(sourceKey, book.lastSequence);
	return book.lastSequence;
}

function superseded(book: Book, sourceKey: string, sequence: number): boolean {
	return (book.sequences.get(sourceKey) ?? 0) !== sequence;
}

function movedSince(
	book: Book,
	normalizedPath: string,
	identifier: string | undefined,
	sentSerial: number,
	late: boolean,
): boolean {
	const answered = book.answerSerials.get(
		pullSourceKey(normalizedPath, identifier),
	);
	return (
		generationOf(book, normalizedPath) > sentSerial ||
		(late && (answered ?? 0) > sentSerial)
	);
}

/** #6627: what an answer given now would be about: everything the server was
 *  told, and the readiness it announced. */
function toldRevision(book: Book, host: PullHost): number {
	return book.told + (host.status()?.revision ?? 0);
}

/** `told` is the {@link toldRevision} read before the send. */
function trackAbandoned(
	book: Book,
	sourceKey: string,
	request: Promise<unknown>,
	told: number,
	kept?: OpenPull,
): void {
	const open = book.abandoned;
	const pull: AbandonedPull = { told, request, ...(kept && { open: kept }) };
	open.set(sourceKey, [...(open.get(sourceKey) ?? []), pull]);
	const release = () => {
		const left = (open.get(sourceKey) ?? []).filter((one) => one !== pull);
		if (left.length > 0) open.set(sourceKey, left);
		else open.delete(sourceKey);
	};
	// The ceiling only asks. A server that ends the request frees the slot; one
	// that never does stays counted, and nothing waits on it any more.
	const ceiling =
		kept &&
		setTimeout(() => {
			kept.cancel();
			delete pull.open;
		}, kept.ceilingMs);
	ceiling?.unref?.();
	const settled = () => {
		if (ceiling) clearTimeout(ceiling);
		release();
	};
	request.then(settled, settled);
}

/** #6162: the open pull a repeat of the same question may wait on. */
function openToJoin(
	book: Book,
	host: PullHost,
	sourceKey: string,
	normalizedPath: string,
): Promise<unknown> | undefined {
	const told = toldRevision(book, host);
	return book.abandoned
		.get(sourceKey)
		?.find(
			(pull) =>
				pull.told === told &&
				pull.open !== undefined &&
				!replacedSince(book, normalizedPath, pull.open.generation),
		)?.request;
}

/**
 * #1889/#6627: why a source may not be pulled now, or `undefined` when it may.
 * An abandoned pull blocks a repeat of the same question; it never blocks a
 * question about newer content until {@link MAX_ABANDONED_PULLS} are open.
 */
function blocks(
	book: Book,
	host: PullHost,
	sourceKey: string,
): "same-content" | "open-limit" | undefined {
	const open = book.abandoned.get(sourceKey) ?? [];
	if (open.length >= MAX_ABANDONED_PULLS) return "open-limit";
	return open.some(({ told }) => told === toldRevision(book, host))
		? "same-content"
		: undefined;
}

/**
 * Outcome of a pull-diagnostics request. Distinguishes an AFFIRMATIVE answer
 * (the server replied — either `found` with diagnostics or an authoritative
 * empty `clean`) from `unavailable` (dead client / no reply / thrown). #240: a
 * failed pull must NEVER be read as clean — only an authoritative empty report
 * is clean. A bare count conflated the two (0 = clean OR failed).
 */
export type PullDiagnosticsOutcome =
	| { status: "found"; count: number }
	| { status: "clean" }
	| UnavailablePull;

/** `unsent`: no request went out, so there is no answer to wait for (#6627). */
type UnavailablePull = { status: "unavailable"; unsent?: true };

/**
 * One diagnostic SOURCE's outcome. `primaryCount` is the part of `count` that
 * belongs to the REQUESTED file — `count` also includes `relatedDocuments`.
 * The fan-out races on `primaryCount` because "the answer arrived" means the
 * file the caller asked about has an answer, not that some other document did.
 */
type PullSourceOutcome =
	| { status: "found"; count: number; primaryCount: number }
	| { status: "clean" }
	| UnavailablePull;

/** Margin between each source's own request timeout and the race's backstop
 *  deadline, so the natural "all sources settled" path wins over the backstop
 *  and the race never reports `unavailable` for sources that did answer. */
const PULL_RACE_BACKSTOP_MARGIN_MS = 25;

/**
 * #1667: pull EVERY registered diagnostic source for a file, in parallel, and
 * answer as soon as the first source returns findings for that file.
 *
 * Roslyn, vtsls and some Java setups register `textDocument/diagnostic` once
 * per source (syntax, semantic, analyzers), each named by
 * `registerOptions.identifier`. One bare request asks only the server's default
 * source, so whole categories of findings were never requested. The fan-out
 * asks all of them plus the bare request.
 *
 * Timing is deliberate and load-bearing:
 *  - PARALLEL, never one source after another. Sequencing would add every
 *    slow source's latency to every touch.
 *  - The race resolves on the FIRST source with findings for the file, with no
 *    settle or debounce window after the match. A post-match wait is the exact
 *    latency shape #1112/#1407 already cost this codebase once.
 *  - Losing sources are NOT cancelled. Each source writes its own findings into
 *    the pull cache before it resolves, so a late answer merges in the
 *    background and the NEXT read of the file sees it. Late answers are not
 *    dropped, they are just not waited for.
 *
 * The race runs inside the existing `raceToCompletion` primitive rather than a
 * second first-wins helper.
 *
 * #5940 (F8): `abortSignal` is the caller's own, with no ambient default. A
 * wait that captured none would otherwise read the slot after a readiness
 * wait or a retry sleep, and take another hook's Escape as its own.
 */
async function requestAllSources(
	book: Book,
	host: PullHost,
	filePath: string,
	budgetMs: number = PULL_REQUEST_TIMEOUT_MS,
	abortSignal: AbortSignal | undefined,
): Promise<PullDiagnosticsOutcome> {
	if (!host.alive()) return { status: "unavailable" };
	const sources = host.sources();
	if (sources.length === 1) {
		// The overwhelmingly common case: no named sources registered. Skip the
		// race entirely so a single-source server pays nothing for this feature.
		return aggregatePullOutcomes(host, filePath, [
			await pullDiagnosticSource(
				book,
				host,
				filePath,
				budgetMs,
				undefined,
				abortSignal,
			),
		]);
	}

	// #6114: cached slices can outlive a failed request. Count only replies
	// accepted in this fan-out before stamping an empty answer.
	const round = { remaining: sources.length, full: false };
	const attempts = sources.map((identifier) =>
		pullDiagnosticSource(
			book,
			host,
			filePath,
			budgetMs,
			identifier,
			abortSignal,
			round,
		),
	);
	const settled = await raceToCompletion(
		attempts,
		(results) =>
			results.some((r) => r.status === "found" && r.primaryCount > 0),
		{
			// No graceMs: finalize the instant a source answers for this file.
			// The per-request `withDeadline` inside each attempt is the real bound;
			// this deadline is only a backstop, so it sits just past it.
			timeoutMs:
				Math.max(1, Math.min(PULL_REQUEST_TIMEOUT_MS, budgetMs)) +
				PULL_RACE_BACKSTOP_MARGIN_MS,
		},
	);
	return aggregatePullOutcomes(host, filePath, settled);
}

/**
 * Collapse the sources that answered into one outcome for the caller.
 * `found` beats `clean` beats `unavailable`: a source with findings is an
 * answer, an authoritative empty report is an answer, and only "nobody
 * answered" is unavailable (#240 — an empty result must distinguish clean
 * from errored).
 */
function aggregatePullOutcomes(
	host: PullHost,
	filePath: string,
	outcomes: PullSourceOutcome[],
): PullDiagnosticsOutcome {
	const found = outcomes.filter((o) => o.status === "found");
	if (found.length > 0) {
		const normalizedPath = normalizeMapKey(filePath);
		// The union for the requested file, which is what a caller reading the
		// cache will see. A source that only reported `relatedDocuments` findings
		// contributes nothing there, so fall back to its own count.
		const unionCount = host.answers.union(normalizedPath)?.length ?? 0;
		return {
			status: "found",
			count: Math.max(unionCount, ...found.map((o) => o.count)),
		};
	}
	// #240, applied across sources: `clean` is an authoritative "this file has no
	// findings", and one source saying so proves nothing about a source that
	// FAILED to answer. A fan-out where any source errored is therefore
	// unavailable, not clean - the caller falls through to the push-wait/timeout
	// backstop instead of recording a confirmed-clean touch it cannot support.
	// (`raceToCompletion` drops still-pending promises from its result array, so
	// "every source settled, none errored" is the only shape that reads clean.)
	if (outcomes.some((o) => o.status === "unavailable")) {
		return outcomes.every((o) => o.status === "unavailable" && o.unsent)
			? { status: "unavailable", unsent: true }
			: { status: "unavailable" };
	}
	return outcomes.some((o) => o.status === "clean")
		? { status: "clean" }
		: { status: "unavailable" };
}

type PullRound = { remaining: number; full: boolean };

/** A full finding stands alone. Only a complete fan-out with a full reply
 * confirms the union and any findings inherited from unchanged sources. */
function confirmPullAnswer(
	host: PullHost,
	normalizedPath: string,
	full: LSPDiagnostic[] | undefined,
	round: PullRound | undefined,
): void {
	if (round) {
		round.remaining--;
		round.full ||= full !== undefined;
	}
	const complete = round
		? round.remaining === 0 &&
			round.full &&
			host.answers.allCurrent(normalizedPath)
		: full?.length === 0;
	const answer = complete ? host.answers.union(normalizedPath) : full;
	if (!answer || (!complete && answer.length === 0)) return;

	host.answers.stamp(normalizedPath, answer, complete);
}

/** {@link pullDiagnosticSource}: the call's abort ended the wait for the reply. */
const PULL_ABORTED = Symbol("pull-aborted");

/** #6232: one pull request attempt, with the settlement the retrigger rule reads. */
interface PullAttempt<T> {
	requestPromise: Promise<T | undefined>;
	abort: AbortController;
	settlement: RequestSettlement;
	requestStartedAt: number;
	statusAtSend: ServerStatus;
	effectiveTimeoutMs: number;
}

type PullRequestOutcome<T> =
	| { status: "answered"; report: T; attempt: PullAttempt<T> }
	| { status: "aborted"; attempt: PullAttempt<T> }
	| {
			status: "cancelled";
			attempt: PullAttempt<T>;
			error: unknown;
			exhausted: boolean;
	  }
	| { status: "empty"; attempt: PullAttempt<T> }
	| { status: "failed"; attempt: PullAttempt<T>; error: unknown };

/**
 * #6232: sends a diagnostic pull and re-asks once on ServerCancelled (-32802)
 * when retriggerRequest is true or absent, within `deadlineAt` and capped by
 * the caller's request timeout. A server's declared
 * SERVER_CANCELLED_RETRIGGER deviation suppresses the re-ask.
 */
async function requestPullWithRetrigger<T>(args: {
	host: PullHost;
	params: unknown;
	budgetMs: number;
	deadlineAt: number;
	maxRequestTimeoutMs: number | undefined;
	abortSignal: AbortSignal | undefined;
	/** #6162: the caller stores a reply that passes the time limit. */
	keepOpenOnTimeout?: boolean;
}): Promise<PullRequestOutcome<T>> {
	const retriggerAllowed = args.host.retriggerAllowed();
	let retriggered = 0;
	for (;;) {
		// #1889: give the request a cancellation token. `withDeadline` only abandons
		// its await; aborting in the timeout branch below also sends `$/cancelRequest`
		// so repeated touches cannot leave an aging backlog inside the server.
		const requestStartedAt = Date.now();
		// #5487: the readiness the server had announced when this request left.
		const statusAtSend = args.host.status();
		// #6232: the first attempt keeps the caller's exact budget; only a re-ask
		// spends what is left before the deadline.
		const attemptBudgetMs =
			retriggered === 0 ? args.budgetMs : args.deadlineAt - Date.now();
		const effectiveTimeoutMs =
			args.maxRequestTimeoutMs === undefined
				? Math.max(1, attemptBudgetMs)
				: Math.max(1, Math.min(args.maxRequestTimeoutMs, attemptBudgetMs));
		const abort = new AbortController();
		const settlement: RequestSettlement = { cancelled: false };
		const requestPromise = args.host.send<T>(
			args.params,
			abort.signal,
			settlement,
			{ timeoutMs: effectiveTimeoutMs, cancel: !args.keepOpenOnTimeout },
		);
		const attempt: PullAttempt<T> = {
			requestPromise,
			abort,
			settlement,
			requestStartedAt,
			statusAtSend,
			effectiveTimeoutMs,
		};
		let report: T | undefined;
		try {
			// #6322: the sender's bound owns the deadline (and marks the inner
			// connection.sendRequest promise as timed-out); this race only ends the
			// wait early on the caller's own abort.
			const awaited = await untilAborted(
				requestPromise,
				args.abortSignal,
				PULL_ABORTED,
			);
			if (awaited === PULL_ABORTED) return { status: "aborted", attempt };
			report = awaited as T | undefined;
		} catch (error) {
			// none: the caller records the failed pull through `recordPullFailure`;
			// returning the error lets it read timeout telemetry and settlement.
			return { status: "failed", attempt, error };
		}
		if (report) return { status: "answered", report, attempt };
		const retrigger = serverCancelledRetrigger(settlement.error);
		if (retrigger === undefined) return { status: "empty", attempt };
		if (!retrigger || !retriggerAllowed) {
			return {
				status: "cancelled",
				attempt,
				error: settlement.error,
				exhausted: false,
			};
		}
		if (retriggered < MAX_SERVER_CANCELLED_RETRIGGERS) {
			if (args.deadlineAt - Date.now() < PULL_MIN_USABLE_BUDGET_MS) {
				return {
					status: "cancelled",
					attempt,
					error: settlement.error,
					exhausted: false,
				};
			}
			retriggered += 1;
			continue;
		}
		return {
			status: "cancelled",
			attempt,
			error: settlement.error,
			exhausted: true,
		};
	}
}

/** #6627: a pull held back by an open one leaves its record, once per source. */
function pullBlockedByOpenRequest(
	book: Book,
	host: PullHost,
	sourceKey: string,
	filePath: string,
): boolean {
	const cause = blocks(book, host, sourceKey);
	if (cause === undefined) return false;
	emitBounded(
		"lsp_pull_skipped_request_open",
		`${host.serverId}::${sourceKey}`,
		{
			type: "phase",
			filePath,
			durationMs: 0,
			metadata: { cause, server: host.serverId },
		},
		{
			ledgerKind: "lsp-pull-skipped-request-open",
			reason: `pull not sent on ${host.serverId}: an earlier one is still open (${cause})`,
			risingEdgePer: "identity",
		},
	);
	return true;
}

async function pullDiagnosticSource(
	book: Book,
	host: PullHost,
	filePath: string,
	budgetMs: number,
	identifier: string | undefined,
	abortSignal: AbortSignal | undefined,
	round?: PullRound,
): Promise<PullSourceOutcome> {
	if (!host.alive()) return { status: "unavailable" };
	// #5911: the request owner supplies its captured signal. Background refresh
	// callers capture their own scope in {@link PullRequests.request}. An abort
	// before the send claims and sends nothing.
	if (abortSignal?.aborted) return { status: "unavailable", unsent: true };
	const normalizedPath = normalizeMapKey(filePath);
	host.answers.requested(normalizedPath);
	// #1773: a budget at or below the usable floor cannot complete a real
	// round trip. Skip the dispatch entirely — no `safeSendRequest` call, no
	// generation/sequence claim — and say so with a distinct record, so
	// `lsp_pull_diagnostic_timeout` only ever means a pull was genuinely
	// attempted. The caller sees the same `unavailable` outcome a timeout
	// would have produced (#240: unavailable, never a false clean), so
	// nothing downstream of this call changes shape.
	if (budgetMs < PULL_MIN_USABLE_BUDGET_MS) {
		emitBounded(
			"lsp_pull_skipped_budget_exhausted",
			`${host.serverId}::${pullSourceKey(normalizedPath, identifier)}`,
			{
				type: "phase",
				filePath: normalizedPath,
				durationMs: 0,
				metadata: {
					identifier: identifier ?? "bare",
					remainingBudgetMs: budgetMs,
					server: host.serverId,
				},
			},
			{
				ledgerKind: "lsp-pull-skipped-budget-exhausted",
				reason: `pull skipped on ${host.serverId}: budget already exhausted (${budgetMs}ms remaining)`,
			},
		);
		return { status: "unavailable", unsent: true };
	}
	const uri = host.uri(filePath, normalizedPath);
	// #1104: echo the last resultId we hold for this document so a server that
	// hasn't changed its view can answer `kind: "unchanged"` instead of
	// recomputing — see the `kind === "unchanged"` branch below for how that's
	// honored (inherit, never treat an omitted `items` as clean).
	// #1667: read THIS source's id, never another source's. Result ids are
	// issued per source, so echoing a syntax id on a semantic request asks the
	// server to compare against a basis it never handed out.
	const sourceKey = pullSourceKey(normalizedPath, identifier);
	// #6162: the same question is still open, so wait on it and send nothing.
	const open = openToJoin(book, host, sourceKey, normalizedPath) as
		| Promise<PullSourceOutcome>
		| undefined;
	if (open) {
		const joined = await untilAborted(
			withDeadline(open, {
				ms: Math.min(PULL_REQUEST_TIMEOUT_MS, budgetMs),
				onTimeout: "undefined",
				onReject: "undefined",
			}),
			abortSignal,
			PULL_ABORTED,
		);
		// Still open (or the caller left): nothing was sent and nothing is
		// asked again. A request that ended without an answer is a failed one,
		// which the wait loop may ask anew.
		if (joined !== undefined && joined !== PULL_ABORTED) return joined;
		// #6627: the file still gets its "not sent" record.
		pullBlockedByOpenRequest(book, host, sourceKey, filePath);
		return { status: "unavailable", unsent: true };
	}
	if (pullBlockedByOpenRequest(book, host, sourceKey, normalizedPath)) {
		return { status: "unavailable", unsent: true };
	}
	const told = toldRevision(book, host);
	const previousResultId = host.answers.resultId(sourceKey);
	// #1667: the generation this pull was computed against. A resync landing
	// while the request is in flight bumps it, and every write below is dropped
	// rather than resurrecting state the resync cleared.
	const generation = generationOf(book, normalizedPath);
	const sentSerial = takeAnswerSerial();
	// #1667: claim the newest-request slot for THIS source. Two fan-outs can
	// overlap for the same file with no resync between them (`ensureWarmForSweep`
	// touches, then the real touch follows ~60ms later), so the generation check
	// alone would let a slow answer from the earlier round land on top of a newer
	// one. Re-checked at write time below.
	const requestSequence = claimSequence(book, sourceKey);
	// #6232: ServerCancelled asks once more within the caller's budget through
	// the shared pull retrigger rule.
	const pullDeadlineAt = Date.now() + Math.max(0, budgetMs);
	// #6162: the one decision on a timed-out pull; see `LspTimedOutPull`.
	const keepOpenOnTimeout = book.timedOut !== "cancel";
	const pullOutcome = await requestPullWithRetrigger<PullReport>({
		host,
		params: {
			textDocument: { uri },
			// #1667: name the source this request is for, so the server answers
			// from that source instead of its default one.
			...(identifier !== undefined && { identifier }),
			...(previousResultId !== undefined && { previousResultId }),
		},
		budgetMs,
		deadlineAt: pullDeadlineAt,
		maxRequestTimeoutMs: PULL_REQUEST_TIMEOUT_MS,
		abortSignal,
		keepOpenOnTimeout,
	});
	const asked: PullAsked = {
		filePath,
		normalizedPath,
		identifier,
		sourceKey,
		generation,
		sentSerial,
		requestSequence,
		round,
	};
	if (pullOutcome.status === "aborted") {
		// #5097: the abort is the timeout's transition without its record. The
		// request is cancelled on the wire and tracked as abandoned, so a repeat
		// touch of a server that ignores the cancel does not stack a second pull
		// behind it (#1889); an Esc is no degradation, so no timeout telemetry,
		// no late-answer watch and no failure-history row. `unavailable`, never
		// `clean`: nothing was stored (#240).
		trackAbandoned(
			book,
			sourceKey,
			pullOutcome.attempt.settlement.wirePromise ??
				pullOutcome.attempt.requestPromise,
			told,
		);
		pullOutcome.attempt.abort.abort();
		return { status: "unavailable" };
	}
	if (pullOutcome.status === "cancelled") {
		if (pullOutcome.exhausted) {
			recordPullFailure(
				book,
				host,
				"textDocument/diagnostic",
				pullOutcome.error ?? new Error("server cancelled pull"),
			);
		}
		return { status: "unavailable" };
	}
	if (pullOutcome.status === "empty") {
		recordPullFailure(
			book,
			host,
			"textDocument/diagnostic",
			new Error("empty response"),
		);
		return { status: "unavailable" };
	}
	if (pullOutcome.status === "failed") {
		const { attempt, error } = pullOutcome;
		if (isPullTimeoutError(error, attempt.effectiveTimeoutMs)) {
			// #6162: its document moved while it was on the wire, before there was
			// an open pull to cancel; its reply could not be stored.
			const keep =
				keepOpenOnTimeout && !replacedSince(book, normalizedPath, generation);
			if (keepOpenOnTimeout && !keep) attempt.settlement.cancelWire?.();
			trackAbandoned(
				book,
				sourceKey,
				storeLatePullReply(book, host, asked, attempt, keep),
				told,
				// A cancelled pull is nothing to wait on, only a backlog to count.
				keep
					? {
							generation,
							cancel: () => attempt.settlement.cancelWire?.(),
							// The anti-deadlock backstop of a server command: the existing
							// "a hung server must not hold this for good" bound.
							ceilingMs: host.lateCeilingMs,
						}
					: undefined,
			);
			recordPullTimeoutTelemetry({
				scope: normalizedPath,
				identifier,
				effectiveBudgetMs: attempt.effectiveTimeoutMs,
				hadPreviousResultId: previousResultId !== undefined,
				elapsedMs: Date.now() - attempt.requestStartedAt,
				server: host.serverId,
			});
		}
		recordPullFailure(book, host, "textDocument/diagnostic", error);
		return { status: "unavailable" };
	}
	return (
		storePullReport(
			book,
			host,
			asked,
			pullOutcome.report,
			pullOutcome.attempt.statusAtSend,
			false,
		) ?? { status: "unavailable" }
	);
}

type PullReport = {
	kind?: string;
	resultId?: string;
	items?: LSPDiagnostic[];
	relatedDocuments?: Record<
		string,
		{ kind?: string; resultId?: string; items?: LSPDiagnostic[] }
	>;
};

/** What one `textDocument/diagnostic` was asked about, read before the send. */
type PullAsked = {
	filePath: string;
	normalizedPath: string;
	identifier: string | undefined;
	sourceKey: string;
	generation: number;
	sentSerial: number;
	requestSequence: number;
	round: PullRound | undefined;
};

/**
 * #6162: the one store of a document pull's reply, in time or late. `undefined`
 * when the reply may not be stored: outdated, superseded, empty from a server
 * that was not ready, or malformed.
 */
function storePullReport(
	book: Book,
	host: PullHost,
	asked: PullAsked,
	report: PullReport,
	statusAtSend: ServerStatus,
	late: boolean,
): PullSourceOutcome | undefined {
	const {
		filePath,
		normalizedPath,
		identifier,
		sourceKey,
		generation,
		requestSequence,
		round,
	} = asked;
	try {
		const now = Date.now();
		// #6073: dates the answer this source holds for a path, by the readiness the
		// request left under. The only writer of the pull time: an `unchanged` report
		// is a fresh answer too, so `getAllDiagnostics()` must not read the entry as
		// aging because the server had nothing new to say. One about a file this
		// client holds no pulled answer for dates nothing.
		const dateAnswer = (answered: string): void =>
			host.answers.date(answered, identifier, now, statusAtSend?.revision);
		// #1667: two ways this answer can already be obsolete, and neither may
		// write. Report the round trip as unavailable - a superseded answer is not
		// evidence the file is clean (#240).
		//  - A resync landed while the request was in flight, so these findings
		//    describe content that no longer exists.
		//  - A LATER request for this same source has already been issued (an
		//    overlapping fan-out), so this answer is the stale loser and would
		//    clobber the newer result.
		if (
			replacedSince(book, normalizedPath, generation) ||
			superseded(book, sourceKey, requestSequence)
		) {
			return undefined;
		}
		// #5487: an EMPTY report from a server that was still loading (or whose
		// readiness changed while this request was in flight) describes a workspace
		// it had not finished reading, so it is no answer: nothing is stored, and
		// every pull consumer (the touch wait, the `workspace/diagnostic/refresh`
		// re-pull, the sweeps) sees `unavailable`, never a clean file. Findings in
		// the report are findings whatever the status. See
		// {@link pullDiagnosticsWhenReady} for the wait that asks again.
		if (reportCarriesNothing(report) && !host.settled(filePath, statusAtSend)) {
			host.gate(filePath);
			return undefined;
		}
		// #1104/#1667: unchanged inherits this source's slice, never an empty
		// replacement. Only a full report supplies a new array to date.
		const ingestedFull =
			report.kind === "unchanged"
				? undefined
				: host.answers.ingest(filePath, report.items ?? []);
		const full = ingestedFull?.diagnostics;

		// A malformed related report can still fail this source. Do not publish
		// its primary answer, resultId or completion until processing succeeds.
		// #1531: related files are stored without a per-path version bump.
		let relatedCount = 0;
		if (report.relatedDocuments) {
			for (const [relatedUri, related] of Object.entries(
				report.relatedDocuments,
			)) {
				const relatedPath = diskPathForSyscall(diskPathOfUri(relatedUri));
				const relatedNormalized = normalizeMapKey(relatedPath);
				// #6162: a report about another document than the asked one never
				// overwrites what that document got since the request was sent.
				if (
					movedSince(
						book,
						relatedNormalized,
						identifier,
						asked.sentSerial,
						late,
					)
				)
					continue;
				// #6104: the primary report's own rule. An empty report whose request
				// did not stay settled is no answer, so it replaces nothing: neither a
				// finding nor an answer given since (#6073).
				if (
					reportCarriesNothing(related ?? {}) &&
					!host.settled(relatedPath, statusAtSend)
				) {
					continue;
				}
				// #1667: a related document's report belongs to the SAME source as
				// the request that carried it, so it stores and inherits under that
				// source's key too.
				if (related?.kind === "unchanged") {
					relatedCount += host.answers.sourceCount(
						relatedNormalized,
						identifier,
					);
				} else {
					const ingestedRelated = host.answers.ingest(
						relatedPath,
						related?.items ?? [],
					);
					const relatedItems = ingestedRelated.diagnostics;
					// #1104: a related document's diagnostics were NOT computed against
					// content we independently sent/fingerprinted (we never requested
					// it directly) — its binding stays honestly "unknown" rather than
					// borrowing the primary document's hash.
					host.answers.storeRelated(
						relatedNormalized,
						identifier,
						relatedItems,
					);
					recordMissingPositionContent(ingestedRelated.missing);
					relatedCount += relatedItems.length;
				}
				dateAnswer(relatedNormalized);
				if (related?.resultId !== undefined) {
					host.answers.remember(
						pullSourceKey(relatedNormalized, identifier),
						related.resultId,
					);
				}
			}
		}

		if (full) {
			host.answers.store(normalizedPath, identifier, full);
			recordMissingPositionContent(ingestedFull?.missing ?? []);
		}
		const primaryCount =
			full?.length ?? host.answers.sourceCount(normalizedPath, identifier);
		dateAnswer(normalizedPath);
		host.answers.remember(sourceKey, report.resultId);

		confirmPullAnswer(host, normalizedPath, full, round);
		host.answers.answered();
		host.answers.announce(normalizedPath);
		const totalCount = primaryCount + relatedCount;
		return totalCount > 0
			? { status: "found", count: totalCount, primaryCount }
			: { status: "clean" };
	} catch (err) {
		recordPullFailure(book, host, "textDocument/diagnostic", err);
		return undefined;
	}
}

/** #6162: the reply to a pull that passed its time limit, and one record of
 *  what became of it. Settles with what a waiting repeat ask reads. */
function storeLatePullReply(
	book: Book,
	host: PullHost,
	asked: PullAsked,
	attempt: PullAttempt<PullReport>,
	/** A cancelled pull's reply is never stored: it may be the cached empty. */
	keep: boolean,
): Promise<PullSourceOutcome> {
	const none: PullSourceOutcome = { status: "unavailable" };
	const wire = attempt.settlement.wirePromise ?? attempt.requestPromise;
	return wire.then(
		(report) => {
			if (!report || !host.alive()) return none;
			const outcome = keep
				? storePullReport(
						book,
						host,
						asked,
						report as PullReport,
						attempt.statusAtSend,
						true,
					)
				: undefined;
			recordLatePullAnswer({
				stored: outcome !== undefined,
				server: host.serverId,
				scope: asked.normalizedPath,
				identifier: asked.identifier,
				subject: asked.sourceKey,
				elapsedMs: Date.now() - attempt.requestStartedAt,
			});
			return outcome ?? none;
		},
		(err: unknown) => {
			recordLatePullRejection(err, {
				scope: asked.normalizedPath,
				identifier: asked.identifier,
				subject: asked.sourceKey,
				requestStartedAt: attempt.requestStartedAt,
				server: host.serverId,
			});
			return none;
		},
	);
}

const PULL_FAILURE_HISTORY_LIMIT = 10;

function recordPullFailure(
	book: Book,
	host: PullHost,
	method: LSPPullFailure["method"],
	failure: unknown,
): void {
	const candidate = failure as { code?: unknown; message?: unknown };
	const message =
		typeof candidate.message === "string" ? candidate.message : "";
	const unsupportedMessage =
		/^(?:method not found|unknown method|unsupported method)(?::|$)/i;
	const refused =
		candidate.code === -32601 ||
		candidate.code === "-32601" ||
		unsupportedMessage.test(message.trim());
	// #6014: every failed pull is counted, with one record per server and
	// method per session. A refusal was dropped here without a trace, so four
	// servers read as pull servers while refusing every pull.
	emitBounded(
		"lsp_pull_failed",
		`${host.serverId}::${method}`,
		{
			type: "phase",
			filePath: host.root,
			durationMs: 0,
			metadata: {
				server: host.serverId,
				method,
				refused,
				...((typeof candidate.code === "number" ||
					typeof candidate.code === "string") && { code: candidate.code }),
				message: message || String(failure),
			},
		},
		{
			ledgerKind: "lsp-pull-failed",
			reason: `${method} ${refused ? "refused" : "failed"}: ${message || String(failure)}`,
			risingEdgePer: "identity",
		},
	);
	if (refused) {
		// #6014: a server that refuses the document pull is a push server for
		// this session, whatever it advertised: the wait stops re-pulling it and
		// takes its publishes. `applyDynamicCapabilities` sets pull again while
		// a dynamic pull registration stands.
		host.refuse();
		return;
	}
	host.answers.failed();
	book.failures.push({
		timestamp: Date.now(),
		method,
		...(typeof candidate.code === "number" || typeof candidate.code === "string"
			? { code: candidate.code }
			: {}),
		message:
			typeof candidate.message === "string"
				? candidate.message
				: String(failure),
	});
	if (book.failures.length > PULL_FAILURE_HISTORY_LIMIT) {
		book.failures.splice(0, book.failures.length - PULL_FAILURE_HISTORY_LIMIT);
	}
}

/**
 * #5487: a pull report with no finding for the requested document. Decided on
 * that document's `items` alone: a loading server's `relatedDocuments` entry
 * says nothing about the file asked about, and an `unchanged` report (no
 * `items`) from an unsettled server is no answer either, so both are refused
 * with the empty ones and asked again once the server is ready.
 */
function reportCarriesNothing(report: { items?: unknown[] }): boolean {
	return (report.items?.length ?? 0) === 0;
}

/**
 * #6232: a ServerCancelled (-32802) error's retriggerRequest, defaulting to
 * true when data is absent per the 3.18 specification. `undefined` for every
 * other error.
 */
function serverCancelledRetrigger(err: unknown): boolean | undefined {
	const candidate = err as { code?: unknown; data?: unknown } | null;
	if (candidate?.code !== -32802) return undefined;
	const data = candidate.data as { retriggerRequest?: unknown } | undefined;
	return data?.retriggerRequest !== false;
}

/** #1713/#6162: every late reply leaves one record, counted per source. */
function recordLatePullAnswer(args: {
	stored: boolean;
	server: string;
	scope: string;
	identifier: string | undefined;
	subject: string;
	elapsedMs: number;
}): void {
	const entry = {
		type: "phase" as const,
		filePath: args.scope,
		durationMs: args.elapsedMs,
		metadata: { server: args.server, identifier: args.identifier ?? "bare" },
	};
	const subject = `${args.server}::${args.subject}`;
	const ledger = (ledgerKind: DegradationKind, what: string) => ({
		ledgerKind,
		reason: `late pull answer ${what} after ${args.elapsedMs}ms`,
	});
	if (args.stored)
		emitBounded(
			"lsp_pull_late_answer_stored",
			subject,
			entry,
			ledger("lsp-pull-late-answer-stored", "stored"),
		);
	else
		emitBounded(
			"lsp_pull_late_answer_discarded",
			subject,
			entry,
			ledger("lsp-pull-late-answer", "discarded"),
		);
}

/**
 * #1713: `withDeadline` rejects with this EXACT message (`clients/deadline-utils.ts`)
 * only when its own timer wins the race — every other rejection is the request
 * itself failing (bad params, dead connection, thrown by the server). Only the
 * timer-won case is a "the answer might still be coming" situation worth a
 * late-answer watch; a request that already failed fast has nothing further to
 * observe.
 */
function isPullTimeoutError(err: unknown, timeoutMs: number): boolean {
	return err instanceof Error && err.message === `Timeout after ${timeoutMs}ms`;
}

/**
 * #1713: every pull timeout emits exactly one bounded latency.log record — the
 * observability gap the issue names (the timeout's throw previously skipped
 * ALL telemetry for this site). Never throws: telemetry must not perturb the
 * timeout path, which has already decided to return `unavailable` regardless.
 *
 * #1743: routed through `emitBounded`. This phase takes NO rising-edge gate
 * and NO per-turn cap, which is the pre-existing behavior kept exactly: a
 * pull timeout costs at least the full budget (seconds), so the call cadence
 * already bounds the volume, unlike `navRequest` below. The helper still
 * supplies the identity discipline and the registry membership the sweep
 * checks.
 */
function recordPullTimeoutTelemetry(args: {
	scope: string;
	identifier: string | undefined;
	effectiveBudgetMs: number;
	hadPreviousResultId: boolean;
	elapsedMs: number;
	server: string;
}): void {
	// #1771: this record is written on a genuine failure path (a dispatched
	// pull that never answered), so per the bounded-telemetry rule
	// (`clients/bounded-telemetry.ts`) it needs a `ledgerKind`, not just the
	// detailed latency.log record. Before this it counted nothing in the
	// degradation ledger — every occurrence wrote a detail line, but nothing
	// tallied. No `risingEdgePer`: timeouts repeat and every one should count,
	// matching the pre-existing "no rising-edge gate" behavior for the
	// detailed record itself.
	emitBounded(
		"lsp_pull_diagnostic_timeout",
		`${args.server}::${args.scope}::${args.identifier ?? "bare"}`,
		{
			type: "phase",
			filePath: args.scope,
			durationMs: args.elapsedMs,
			metadata: {
				identifier: args.identifier ?? "bare",
				effectiveBudgetMs: args.effectiveBudgetMs,
				hadPreviousResultId: args.hadPreviousResultId,
				server: args.server,
			},
		},
		{
			ledgerKind: "lsp-pull-diagnostic-timeout",
			reason: `pull timeout on ${args.server} after ${args.elapsedMs}ms (budget ${args.effectiveBudgetMs}ms)`,
		},
	);
}

/** #1774: an abandoned pull that is rejected rather than answered. */
function recordLatePullRejection(
	err: unknown,
	args: {
		scope: string;
		identifier: string | undefined;
		subject: string;
		requestStartedAt: number;
		server: string;
	},
): void {
	if (isCancellationError(err)) return;
	// #1774: the abandoned request eventually REJECTED rather than
	// answering. Behavior is unchanged — the rejection is still
	// swallowed here, exactly as before — but "timeout then silence"
	// and "timeout then server rejection (e.g. ContentModified)" were
	// previously indistinguishable: `recordPullFailure` at request
	// time reports the FIRST failure only, and this rejection happens
	// strictly after that request already timed out, so it needs its
	// own record. Bounded via the degradation ledger, same shape as
	// the late-answer branch above, so this rejection cannot outpace
	// the timeout count that gates it.
	try {
		const elapsedMs = Date.now() - args.requestStartedAt;
		const candidate = err as { code?: unknown; message?: unknown };
		const code =
			typeof candidate?.code === "number" || typeof candidate?.code === "string"
				? candidate.code
				: undefined;
		emitBounded(
			"lsp_pull_late_rejection",
			// #1774 review: prefix the server, same reason the timeout kind
			// does (#1771): without the server prefix, two servers' abandoned
			// pulls on one path would collapse into one ledger subject.
			`${args.server}::${args.subject}`,
			{
				type: "phase",
				filePath: args.scope,
				durationMs: elapsedMs,
				metadata: {
					identifier: args.identifier ?? "bare",
					server: args.server,
					...(code !== undefined && { code }),
				},
			},
			{
				ledgerKind: "lsp-pull-late-rejection",
				reason: `late pull rejection ${elapsedMs}ms after timeout${code !== undefined ? ` (code ${code})` : ""}`,
			},
		);
	} catch {
		// Telemetry must never break the observed path.
	}
}

export function createPullRequests(timedOut?: LspTimedOutPull): PullRequests {
	const book: Book = {
		timedOut,
		generations: new Map(),
		sequences: new Map(),
		lastSequence: 0,
		answerSerials: new Map(),
		abandoned: new Map(),
		told: 0,
		failures: [],
	};
	return {
		request: (host, filePath, budgetMs, abortSignal) =>
			requestAllSources(book, host, filePath, budgetMs, abortSignal),
		serverTold: () => {
			book.told += 1;
		},
		contentReplaced: (path) => {
			book.generations.set(path, takeAnswerSerial());
		},
		cancelOpen: (path) => {
			for (const [sourceKey, pulls] of book.abandoned) {
				if (path !== undefined && !isSourceKeyOf(sourceKey, path)) continue;
				for (const pull of pulls) pull.open?.cancel();
			}
		},
		sourceRetired: (identifier) => {
			const suffix = `${PULL_SOURCE_KEY_SEPARATOR}${identifier}`;
			for (const records of [book.sequences, book.answerSerials]) {
				for (const key of records.keys()) {
					if (key.endsWith(suffix)) records.delete(key);
				}
			}
		},
		answered: (path, identifier) => {
			book.answerSerials.set(
				pullSourceKey(path, identifier),
				takeAnswerSerial(),
			);
		},
		movedSince: (path, identifier, sentSerial, late) =>
			movedSince(book, path, identifier, sentSerial, late),
		watchContent: (path) => {
			const generation = generationOf(book, path);
			return () => !replacedSince(book, path, generation);
		},
		// #6162: read from the claims, because the outcome of a round that asked
		// twice names only the last.
		watchSends: (path) => {
			const since = book.lastSequence;
			return () =>
				[...book.sequences].some(
					([key, sequence]) => sequence > since && isSourceKeyOf(key, path),
				);
		},
		failures: () => book.failures.map((entry) => ({ ...entry })),
	};
}
