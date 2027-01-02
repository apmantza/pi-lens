/**
 * #6758: one file's answer from its language servers, as data. It holds no
 * sentence of its own: a caller hands in {@link CollectionWords}.
 */
import * as fs from "node:fs";
import { getLSPService } from "./capabilities.js";
import { primaryServerId } from "./config.js";
import {
	applyAuxiliarySuppressions,
	enabledDefaultAuxiliaryServerIds,
	dropExcludedServers,
} from "../dispatch/auxiliary-lsp.js";
import { recordDegradationOnce } from "../degradation-ledger.js";
import { testGateRole } from "../file-role.js";
import type { LSPDiagnostic } from "./client.js";
import {
	touchPrimaryAnswered,
	touchCoverageGap,
	warmAnswerBinding,
	type DiagnosticBinding,
	type PrimaryUnavailableCause,
	type TouchFileResult,
} from "./diagnostic-binding.js";
import { type TsserverProjectIdentity } from "./tsserver-sync.js";
import { isWarmAttached, tryWarmAttachedDiagnostics } from "../warm-attach.js";
import {
	exceedsExplicitQueryLimits,
	exceedsLspSyncLimits,
} from "./content-limits.js";

/** The two sentences a collected answer carries, worded by the caller. */
export interface CollectionWords {
	tooLarge: (why: string | undefined) => string;
	primaryUnavailable: (
		touched: TouchFileResult | undefined,
		fallbackHealth: LspHealthLike | undefined,
		filePath?: string,
	) => { text: string; cause: PrimaryUnavailableCause } | undefined;
}

export type LspHealthLike = {
	health?: string;
	serverCountAttempted?: number;
	serverCountReady?: number;
	candidateServerIds?: string[];
	mergedCount?: number;
	unavailablePrimaryServerIds?: readonly string[];
	disabledPrimaryServerIds?: readonly string[];
	primaryUnavailableCause?: PrimaryUnavailableCause;
};

/**
 * #5487: why a primary that announced its readiness gave no verdict, from the
 * touch's own reason (`TouchFileResult.inconclusiveReason`) and, for a failed
 * load, the server's message.
 */
export type ServerNotReady = {
	reason: "server-loading" | "server-load-failed" | "missing-module";
	detail?: string;
};

function serverNotReadyOf(
	touched: TouchFileResult | undefined,
): ServerNotReady | undefined {
	// Only an inconclusive touch carries a reason.
	const reason = touched?.inconclusiveReason;
	if (
		reason !== "server-loading" &&
		reason !== "server-load-failed" &&
		reason !== "missing-module"
	) {
		return undefined;
	}
	return {
		reason,
		...(touched?.inconclusiveDetail !== undefined && {
			detail: touched.inconclusiveDetail,
		}),
	};
}

function touchWaitLapsed(touched: TouchFileResult | undefined): boolean {
	const reason = touched?.inconclusiveReason;
	return (
		reason === "diagnostics-wait" ||
		reason === "notify-write" ||
		reason === "mixed"
	);
}

/**
 * #5258: the evidence a collection carries that a server answered for this
 * file's current content.
 *   - `none`: no recognized confirmation kind (the `getDiagnostics` fallback,
 *     an incumbent answer without one, or a kind this build does not know).
 *     Nothing answered, so nothing here is clean.
 *   - `trusted`: a recognized kind that speaks for the primary: a
 *     primary-scope touch (it runs the primary's own confirmation, TypeScript's
 *     sync request included), a touch whose primary is not TypeScript, or the
 *     warm incumbent's answer (its `with-auxiliary` touch confirms TypeScript
 *     on a publication, on the judged silence the per-edit path accepts, or
 *     on a lapsed wait its gate does not retire, which #6026 owns).
 *   - `aggregate`: a recognized kind from a local all-scope TypeScript touch.
 *     The aggregate gate can settle on silence plus a liveness ping, so the
 *     primary's own answer is a row it published, a capability tier that is
 *     not silent-on-clean, or the tsserver sync request.
 */
type PrimaryAnswer = "none" | "trusted" | "aggregate";

export type DiagnosticsCollectionResult = {
	diagnostics: LSPDiagnostic[];
	tooLargeReason?: string;
	skipReason?: "outside-project-root";
	/**
	 * #570: true when the priming `touchFile` call could not confirm its
	 * result (notify write and/or diagnostics wait timed out) before the
	 * follow-up `getDiagnostics` read below. An empty result in that case is
	 * NOT a confirmed clean answer — treat it the same as the existing
	 * "unconfirmed" (silent-on-clean server) bucket rather than reporting a
	 * bare 0.
	 */
	timedOut: boolean;
	/** #6592: `timedOut` is a deadline that passed, not a server still at work. */
	waitLapsed?: boolean;
	/** #5487: see {@link FileDiagnosticResult.serverNotReady}. */
	serverNotReady?: ServerNotReady;
	/**
	 * #5258: what answered for this content, read by `resolvePrimaryVerdict`
	 * and nothing else. Distinct from merely receiving an empty array.
	 */
	answer: PrimaryAnswer;
	/**
	 * #1470/#1493: server ids the touch carries no evidence for — an auxiliary whose
	 * push wait was cut off by the aux grace timer (#1470), or one that stayed silent
	 * with no stored publication for this content (#1493). Empty when every spawned
	 * server got to answer. The touch's `answer` stays a confirmation in that case: the primary's
	 * own confirmation is untouched, and conflating the two would report a hung or
	 * silent opengrep as "typescript could not confirm clean", a different lie. The caller
	 * demotes the FILE-level verdict to "unconfirmed" while keeping the primary line
	 * honest.
	 */
	unconfirmedServerIds: readonly string[];
	/** #6175: every primary declares it reports no diagnostics (wording only). */
	primaryNoDiagnostics: boolean;
	/** #6175: auxiliaries whose answer stands beside a no-diagnostics primary. */
	answeredServerIds: readonly string[];
	/**
	 * #6083: did the primary answer this read? The touch's own shared
	 * verdict (`touchPrimaryAnswered`), carried here so no verdict below
	 * re-reads `diagnosticsUnsupportedServerIds` or `confirmation`.
	 */
	primaryAnswered: boolean;
	/**
	 * A custom server with no pull provider has not published (unconfirmed,
	 * #5128) — the CAUSE label for the one rendering sentence and the
	 * verdict's `unanswered: false` distinction, derived once at collect
	 * from the touch's ids. Verdicts read `primaryAnswered`.
	 */
	primaryDiagnosticsUnsupported: boolean;
	/**
	 * #4322: the file has a language server, but the touch acquired only
	 * auxiliaries (`inconclusiveReason: "primary-unavailable"`). Whatever the
	 * result holds came from auxiliaries, so it is never a clean verdict for
	 * the file.
	 */
	primaryUnavailable?: string;
	/** #4403: why, so a count over many files can say it too. */
	primaryUnavailableCause?: PrimaryUnavailableCause;
	/**
	 * #4322: this read acquired no client at all: the touch resolved none and
	 * the `getDiagnostics` fallback's own health record says `no_clients`.
	 * Whatever the result holds is the last known answer, from any server.
	 * Read from this call's fallback, never from an earlier call's record.
	 */
	noClientAnswered?: true;
	/**
	 * #692: the file content read while collecting (undefined only when the
	 * read itself failed) — reused by the widget-reconcile caller so it can
	 * derive `fileRole` for `retagAuxiliaryDiagnostics`'s `skipTestFiles` gate
	 * without a second disk read.
	 */
	content?: string;
	/**
	 * #1095: content binding of the collected result — whether these diagnostics
	 * were computed against current disk. `boundToCurrentDisk === false` means the
	 * server's view diverged from disk; the caller demotes such a result to
	 * "unconfirmed" so a stale-but-fresh-looking result never re-cements the
	 * widget (#1092). Undefined when no touch produced one (the getDiagnostics
	 * fallback) → treated as "unknown" (no demotion). A warm-attach answer always
	 * carries one (#5030).
	 */
	binding?: DiagnosticBinding;
	/**
	 * #4645: the warm incumbent's membership answer for this file. This process
	 * has no live client to ask, so the demotion pipeline takes it in place of
	 * its own probe; absent on every local read and from an older incumbent.
	 */
	projectIdentity?: TsserverProjectIdentity;
};

export async function collectDiagnosticsForFile(
	absPath: string,
	lspService: NonNullable<ReturnType<typeof getLSPService>>,
	/**
	 * #3041: project root the per-rule `ignores` globs (#965) are resolved
	 * against. ast-grep's LSP publishes per-document diagnostics without
	 * applying them, so this standalone `source=lsp` query has to — the same
	 * carve-out the NAPI runner applies on the same file. Positioned before the
	 * optional parameters so it is structurally REQUIRED: an optional
	 * `string | undefined` would silently disable the carve-out for whichever
	 * caller forgot to pass it.
	 */
	scanRoot: string,
	words: CollectionWords,
	waitMs?: number,
	serverScope: "primary" | "all" = "all",
	// #4323: auxiliaries the operator's configuration turns off. Both the touch
	// and the clientless fallback below leave them unacquired.
	excludeServerIds?: ReadonlySet<string>,
	/**
	 * #5306: true only for the explicit single-file query (`runFileDiagnostics`).
	 * It takes the global `lsp.queryMaxFileLines` line limit and lets an explicit
	 * `waitMs` exceed the per-server aggregate wait. Batch, directory and sweep
	 * callers leave it unset and keep the shared 5000-line bound and budgets.
	 * It names the conversation that gets the answer (#6094) and the tool that
	 * asked.
	 */
	explicitQuery?: { sessionId: string | undefined; source: string },
): Promise<DiagnosticsCollectionResult> {
	let timedOut = false;
	let serverNotReady: ServerNotReady | undefined;
	let content: string | undefined;
	// `touchFile` is the authoritative collection boundary for every scope: it
	// preserves per-touch timeout, content-binding, and silent-clean confirmation
	// metadata while returning diagnostics from only the requested clients. The
	// getDiagnostics fallback below remains for the two states a REAL service
	// still reaches: the file read threw (no content to touch with), or the
	// touch resolved no clients and returned `undefined` (clients/lsp/index.ts
	// `touchFile`'s `no_clients`/`destroyed` returns). #2598 deleted the third
	// reason — "an older/mock service without touchFile" — because the real
	// `LSPService` has always defined the method unconditionally, so that arm
	// was reachable only from a partial test double (AGENTS.md shape 7).
	// #1179: the result is an explicit wrapper so side-channel fields survive
	// array copies; confirmation was added when Marksman's lower-level clean verdict
	// proved that a successful empty collection also needs explicit provenance.
	let touched: TouchFileResult | undefined;
	try {
		content = fs.readFileSync(absPath, "utf-8");
		const contentLimit = explicitQuery
			? exceedsExplicitQueryLimits(content)
			: exceedsLspSyncLimits(content);
		if (contentLimit.tooLarge) {
			const reason = words.tooLarge(contentLimit.reason);
			recordDegradationOnce({
				kind: "lsp-diagnostics-file-too-large",
				subject: absPath,
				reason,
			});
			return {
				diagnostics: [],
				timedOut: false,
				answer: "none",
				unconfirmedServerIds: [],
				primaryNoDiagnostics: false,
				answeredServerIds: [],
				primaryAnswered: false,
				primaryDiagnosticsUnsupported: false,
				content,
				tooLargeReason: reason,
			};
		}
		if (isWarmAttached()) {
			// The local sweep's default service wait is bounded to the same
			// 15-second per-file envelope used by the workspace sweep. An explicit
			// waitMs remains the tighter caller-selected cap.
			const attachedBudgetMs = waitMs ?? 15_000;
			const attached = await tryWarmAttachedDiagnostics(
				absPath,
				content,
				attachedBudgetMs,
				"sweep",
				serverScope === "all"
					? enabledDefaultAuxiliaryServerIds(excludeServerIds)
					: [],
				undefined,
				// #6433: the local touch below is a saved touch, so the warm request
				// carries the same declaration.
				true,
			);
			if (attached?.available) {
				// #4944: the incumbent answers every auxiliary; a switched-off one's
				// rows and coverage-gap name are not this check's answer.
				const answer = dropExcludedServers(attached.response, excludeServerIds);
				const scopedDiagnostics =
					serverScope === "primary"
						? answer.diagnostics.filter(
								(item) => item.serverId === primaryServerId(absPath),
							)
						: answer.diagnostics;
				const filtered = applyAuxiliarySuppressions(
					scopedDiagnostics,
					content,
					{
						fileRole: testGateRole(absPath),
						filePath: absPath,
						scanRoot,
					},
				);
				return {
					diagnostics: filtered,
					timedOut: false,
					// #1253: the incumbent's touch carries the same confirmation
					// provenance a local touch does (an `available: true` answer is
					// already gated on `fresh && !inconclusive`, but that is NOT
					// evidence a silent-on-clean server was confirmed — only the
					// explicit flag is). #1470: `"partial"` counts, for the same
					// reason the local touch branch below accepts it — the
					// incumbent's primary confirmed; only a named auxiliary did not.
					// #5258 (#5658 review F1): this process has no local client, so
					// the incumbent's kind is the whole answer. TypeScript used to
					// fall through to a local classification that found no snapshot
					// and read clean whatever the incumbent sent; an answer with no
					// recognized kind now reads unconfirmed. The incumbent touches
					// `with-auxiliary`, never the all-scope liveness gate; it
					// confirms TypeScript on a publication, on the cascade class's
					// judged silence, or on a lapsed wait its gate does not retire
					// (#6026 owns that last path), so a confirmed kind is the
					// incumbent's word, not proof of a publication.
					answer: touchPrimaryAnswered(attached.response) ? "trusted" : "none",
					// #1470: the incumbent's narrowed verdict, carried as an explicit DTO
					// field across the socket. An older incumbent omits it → empty → the
					// pre-#1470 handling, unchanged.
					unconfirmedServerIds: answer.unconfirmedServerIds ?? [],
					primaryNoDiagnostics: answer.primaryNoDiagnostics === true,
					answeredServerIds: answer.answeredServerIds ?? [],
					// #6083: the incumbent's verdict crosses the socket;
					// ids never do, so the cause label derives from the
					// verdict field as the local branch does (F3).
					primaryAnswered: touchPrimaryAnswered(answer),
					primaryDiagnosticsUnsupported:
						answer.primaryAnswered === false && answer.inconclusive !== true,
					...(answer.skipReason !== undefined && {
						skipReason: answer.skipReason,
					}),
					content,
					...(attached.response.projectIdentity !== undefined && {
						projectIdentity: attached.response.projectIdentity,
					}),
					// #5030: the incumbent's content binding, so a stale-bound answer
					// is demoted to unconfirmed (`boundMismatch`) like a local one. An
					// incumbent that sends none reads as not current.
					binding: warmAnswerBinding(answer),
				};
			}
		}
		touched = await lspService.touchFile(absPath, content, {
			diagnostics: "document",
			collectDiagnostics: true,
			maxClientWaitMs: waitMs,
			...(explicitQuery && {
				explicitQuery: true,
				sessionId: explicitQuery.sessionId,
			}),
			// #6094 r5: every route waits out a trait primary's
			// progress-begin window inside its wait budget (#6094 r4);
			// the #5306 `explicitQuery` wait floor above stays
			// single-file only, so a batch `waitMs` never widens its touch.
			waitOutProgressBeginWindow: true,
			source: explicitQuery?.source ?? "lsp_diagnostics",
			clientScope: serverScope,
			excludeServerIds,
			// #3405: the caller asked whether THIS file is clean right now, and the
			// content above was just read from disk — so it is the file's saved
			// state. Without the save a save-triggered server answers zero
			// diagnostics for every file in the query, which this path would report
			// as clean.
			saved: true,
		});
		// #4322: a missing language server is not a deadline; it is reported
		// through `primaryUnavailable` below, with its own wording.
		timedOut =
			touched?.inconclusive === true &&
			touched.inconclusiveReason !== "primary-unavailable";
		serverNotReady = serverNotReadyOf(touched);
	} catch {
		// Non-fatal: getDiagnostics may still have stale/health information.
	}

	// Only fall through to the unscoped getDiagnostics() read when the touch
	// produced nothing to read — it threw, the file read threw before it ran, or
	// it resolved no clients at all. When touched IS defined it's already the
	// answer — reusing it is what makes serverScope:"primary" actually skip
	// auxiliary scanners and drops the common case back to a single LSP round
	// trip instead of two.
	const diagnostics =
		touched !== undefined
			? touched.diags
			: await lspService.getDiagnostics(
					absPath,
					waitMs !== undefined ? "document" : "full",
					excludeServerIds,
				);
	// #4322: the fallback writes a health record on every path past root
	// admission (touchFile declines an outside-root file before this runs), so
	// this is the record of the answer just read.
	const fallbackHealth =
		touched === undefined
			? (lspService.getDiagnosticsHealth?.(absPath) as
					| LspHealthLike
					| undefined)
			: undefined;
	// #586: honor each auxiliary profile's native inline-suppression comment
	// (e.g. opengrep's `// nosemgrep`, #441) the same way the per-edit dispatch
	// runner does — previously this standalone query path ignored it entirely.
	// #692: also honor a profile's `skipTestFiles` gate (e.g. ast-grep, #687) —
	// this standalone-query path had no test-file gating of its own, so an
	// `lsp_diagnostics` check on a test file surfaced ast-grep findings the
	// per-edit dispatch runner would have suppressed. `content` is only unset
	// if the read itself failed above; fail-open (no filtering) rather than
	// lose diagnostics over an unrelated read error.
	const filtered =
		content !== undefined
			? applyAuxiliarySuppressions(diagnostics, content, {
					fileRole: testGateRole(absPath),
					filePath: absPath,
					scanRoot,
				})
			: diagnostics;
	// #1095: surface the touch's content binding (only a touch that resolved
	// clients carries one; the getDiagnostics fallback leaves it undefined →
	// "unknown", no demotion).
	const binding = touched?.binding;
	// #1470: `"partial"` counts here. The answer is about the PRIMARY's own
	// verdict — and a partial touch is one whose primary confirmed while an
	// auxiliary was cut off. Excluding it would render "Primary LSP:
	// unconfirmed" for a primary that did confirm. The coverage gap is carried
	// separately, below. A primary-scope touch runs the primary's own
	// confirmation path (TypeScript's sync fallback included); an all-scope
	// TypeScript touch can settle on the aggregate silent-clean gate without
	// it, so its primary is checked again (`resolvePrimaryVerdict`).
	const answer: PrimaryAnswer = !touchPrimaryAnswered(touched)
		? "none"
		: serverScope === "primary" || primaryServerId(absPath) !== "typescript"
			? "trusted"
			: "aggregate";
	const primaryUnavailable = words.primaryUnavailable(
		touched,
		fallbackHealth,
		absPath,
	);
	const noClientAnswered =
		fallbackHealth !== undefined &&
		String(fallbackHealth.health ?? "").startsWith("no_clients");
	return {
		diagnostics: filtered,
		timedOut,
		...(timedOut && { waitLapsed: touchWaitLapsed(touched) }),
		...(serverNotReady !== undefined && { serverNotReady }),
		skipReason: touched?.skipReason,
		answer,
		...(noClientAnswered && { noClientAnswered: true as const }),
		...(primaryUnavailable !== undefined && {
			primaryUnavailable: primaryUnavailable.text,
			primaryUnavailableCause: primaryUnavailable.cause,
		}),
		// #1470: only a touch that resolved clients contributes a coverage gap;
		// the getDiagnostics fallback never reports one, which is honest — that
		// path claims no confirmation at all.
		unconfirmedServerIds: touchCoverageGap(touched),
		primaryNoDiagnostics: touched?.primaryNoDiagnostics === true,
		answeredServerIds: touched?.answeredServerIds ?? [],
		primaryAnswered: touchPrimaryAnswered(touched),
		// #6083: the cause label. The producer's unsupported ids, or its
		// explicit `primaryAnswered: false` on a completed (non-inconclusive)
		// touch — the warm-shaped touch whose ids never crossed. A touch
		// that merely carries no confirmation is no-cause: it stays the
		// `unanswered` read below, whose rows write no footer row.
		primaryDiagnosticsUnsupported:
			touched?.primaryAnswered === false && touched.inconclusive !== true
				? true
				: touched?.primaryAnswered === undefined &&
					(touched?.diagnosticsUnsupportedServerIds ?? []).length > 0,
		content,
		binding,
	};
}
