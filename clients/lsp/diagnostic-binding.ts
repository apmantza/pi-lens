import { BoundedSet } from "../bounded-cache.js";
import * as fs from "node:fs";
import { hashContentBytes } from "../content-stamp.js";
import { PathKeyedMap } from "../path-keyed-map.js";
import { normalizeEphemeralMapKey } from "../path-utils.js";

/**
 * #1095: bind LSP diagnostics to the document CONTENT they were computed
 * against, instead of inferring staleness purely from mtime/TTL proxies.
 *
 * A `publishDiagnostics` notification carries an optional `version` (the
 * document version the diagnostics apply to). pi-lens already owns the
 * didOpen/didChange version counter and the exact text it sent at each
 * version, so at SEND time it can fingerprint that text and, when the server
 * echoes a `version`, bind the stored diagnostics to that fingerprint. A
 * consumer can then ask "were these diagnostics computed against what's on
 * disk NOW?" by comparing the fingerprint to the current file bytes — a real
 * content check rather than an mtime proxy.
 */

/**
 * true  → the diagnostics' fingerprint matches the current disk bytes.
 * false → it demonstrably does NOT (the server's view diverged from disk).
 * "unknown" → cannot be determined (server never reported a version, so no
 *   fingerprint was captured; or the file could not be stat'd/read). "unknown"
 *   is the honest #533 fallback — never rendered as false-clean OR false-live —
 *   and preserves EXACTLY the pre-#1095 behavior for servers that never bind.
 */
export type BoundToCurrentDisk = boolean | "unknown";

/**
 * The stored half of a binding: what a per-file diagnostics entry was computed
 * against. Captured at publish time on the owning client (see
 * `DiagnosticEvidence.diagnosticBindings`). Both fields are absent for a version-
 * less publish; `contentHash` is present only when a server-reported version
 * matched the client's last-sent version for that document.
 */
export interface StoredDiagnosticBinding {
	/** The `publishDiagnostics.version` the diagnostics were computed against. */
	version?: number;
	/** sha256 of the EXACT didOpen/didChange payload text for that version. */
	contentHash?: string;
}

/**
 * The read-time binding surfaced to consumers: the stored half plus the lazily
 * computed disk verdict.
 *
 * SIDE-CHANNEL CARRIAGE CONTRACT (#1108 shape-5 — copy-loss risk). Two producers
 * on `clients/lsp/index.ts` surface a binding:
 *   - `touchFile` returns a `TouchFileResult` WRAPPER (`{ diags, confirmation,
 *     inconclusive, binding }`, below) — the #1179 structural fix. These flags are
 *     EXPLICIT ENUMERABLE fields on that wrapper, so a `[...]`/`.map`/`.filter`/
 *     `structuredClone`/`JSON` copy of the DIAGNOSTICS (`.diags`) can no longer
 *     drop them: the copy operates on `.diags`, the flags stay on the wrapper.
 *   - `getAllDiagnostics` still attaches `binding` as a lazy, disk-verifying
 *     NON-enumerable getter on each Map entry — deliberately NOT migrated to an
 *     enumerable field, because enumerable would make an incidental spread/serialize
 *     eagerly trigger the per-entry disk stat+hash (a stat storm the cascade's
 *     TTL-gated read exists to avoid). That getter therefore KEEPS the read-off-
 *     original contract:
 *       - READ IT OFF THE ORIGINAL producer entry, never off a derived copy. Any
 *         `{...entry}` / `structuredClone` / `JSON.parse(JSON.stringify(...))`
 *         between the producer and the read SILENTLY DROPS the getter — the consumer
 *         then reads `undefined` (indistinguishable from "unknown") and skips the
 *         #1092 staleness demotion. This is the class that bit as #1094
 *         (`inconclusive`) and #1096 (`binding`); the cascade reads the binding off
 *         the original `entry` BEFORE any copy for exactly this reason
 *         (`readBoundToCurrentDisk`, below).
 *   - IF A FLAG MUST CROSS A SERIALIZATION BOUNDARY (the warm-attach IPC socket, a
 *     JSON round-trip), re-surface it as an EXPLICIT enumerable field on the
 *     transport DTO — no side-channel (enumerable or not) survives `JSON.stringify`
 *     of a `.diags` array. See `clients/warm-attach.ts`/`clients/mcp/ipc.ts`, which
 *     carry `inconclusive` as an enumerable response field for exactly this reason.
 */
export interface DiagnosticBinding extends StoredDiagnosticBinding {
	boundToCurrentDisk: BoundToCurrentDisk;
}

/**
 * #1179 (shape-5 structural fix): the confirmed shape a diagnostics-collecting
 * `touchFile` resolves to. The diagnostics array plus the two former
 * NON-enumerable side-channel flags (`inconclusive` #570/#1093, `binding` #1095)
 * promoted to EXPLICIT ENUMERABLE fields on a wrapper, so the copy-loss class of
 * #1094/#1096 is impossible BY CONSTRUCTION: a copy of the diagnostics operates on
 * `.diags` and never touches the flags on the wrapper.
 *
 * `diags` is always present (empty array when nothing was collected). `inconclusive`
 * is present-and-true only for a genuinely unconfirmed collect (the notify write
 * and/or diagnostics wait lapsed its deadline). `confirmation` is present only when
 * this touch completed its configured diagnostics/confirmation policy — `"confirmed"`
 * for every spawned server, or `"partial"` when an auxiliary contributed no evidence —
 * cut off by the aux grace timer (#1470), or silent with no stored publication for this
 * content (#1493) — and `unconfirmedServerIds` names it. A partial touch
 * is deliberately NOT `inconclusive`: the primary answered and its findings stand;
 * only the claim of full coverage is withdrawn.
 *
 * #1549 makes that separation total: an auxiliary can NEVER make a touch
 * `inconclusive`, whichever deadline it missed. Only a primary can, and
 * `inconclusiveServerIds`/`inconclusiveReason` name which one and why. See
 * {@link resolveTouchVerdict}, which owns the rule.
 *
 * `confirmation` is required
 * before treating an empty result from a known silent-on-clean server as clean, but is
 * not a substitute for a consumer's stricter scope-specific fallback — notably, an
 * all-scope classic TypeScript touch still needs the tool's synchronous tsserver check.
 * `binding` is present only for a collecting touch that composed one (absent →
 * "unknown", the honest #533 fall-through).
 *
 * A touch that SHORT-CIRCUITS resolves to `{ diags: [] }` with no confirmation
 * metadata — that is `shouldSkipTouch`, which requires `waitForDiagnostics ===
 * false`, i.e. a non-collecting (`diagnostics: "none"`) touch whose content every
 * spawned server already has. A debounced COLLECTING touch is a different thing
 * and does NOT short-circuit: the notify is skipped for the servers that already
 * hold the content, but the diagnostics wait still runs and the touch can resolve
 * `confirmation: "confirmed"` on its own evidence. That is sound because the
 * debounce entry is per-server and recorded only when that server's write
 * actually landed (#1253/#743) — a skipped notify therefore means "this server
 * demonstrably has this content", which is exactly the premise the silent-clean
 * gates need.
 */
export interface TouchFileResult {
	diags: import("./client.js").LSPDiagnostic[];
	/** Primary/custom servers with no pull or observed push diagnostics. */
	diagnosticsUnsupportedServerIds?: string[];
	/**
	 * #6083: the ONE shared answer to "did the primary answer this touch?",
	 * set by the producer on every COLLECTING touch. True exactly when the
	 * touch completed its confirmation policy (Partials included: the primary
	 * answered, an auxiliary did not) and no primary is diagnostics-
	 * unsupported; false when the touch was inconclusive, a primary was
	 * unavailable, or a custom primary has published nothing. A file kind
	 * with no primary keeps its behaviour: an aux-only touch that confirms
	 * reads true (vacuously — there was no primary to answer). Absent on a
	 * non-collecting touch. Consumers read it through
	 * {@link touchPrimaryAnswered} and never re-derive it from
	 * `diagnosticsUnsupportedServerIds` or `confirmation` themselves, so a
	 * new consumer cannot forget the unsupported-primary case.
	 */
	primaryAnswered?: boolean;
	/** The file was declined because its nearest root is outside the session. */
	skipReason?: "outside-project-root";
	/**
	 * #6175: every primary server for this file declares it reports no
	 * diagnostics (`deviations.noDiagnostics`). Wording-only extra field: the
	 * touch's outcome is the same one a timed-out primary produces on master
	 * (`inconclusive`, `inconclusiveReason: "diagnostics-wait"`), and readers
	 * use this field only to say why. Read it through {@link noDiagnosticsStatus}.
	 */
	primaryNoDiagnostics?: true;
	confirmation?: "confirmed" | "partial";
	inconclusive?: boolean;
	/**
	 * #1549: WHICH servers made this touch inconclusive. Present only alongside
	 * `inconclusive: true`, and only ever naming PRIMARY-role servers — an
	 * auxiliary that never reported narrows the verdict to `"partial"` via
	 * {@link touchCoverageGap} instead, so it can never appear here. Empty/absent
	 * on an inconclusive touch means the attribution could not be derived (a
	 * client without the per-path publication stamp), which fails closed to the
	 * pre-#1549 "the touch is inconclusive, cause unattributed" state.
	 */
	inconclusiveServerIds?: string[];
	/**
	 * #5727: on a collecting touch, the auxiliaries whose answer is bound to
	 * these bytes (published for them, or a binding that matches them). Each
	 * is that server's verdict on the file, whether or not the primary gave
	 * one (#5812 r5). An auxiliary that did not answer is not here; an
	 * inconclusive touch names no coverage gap, so an id missing from both
	 * lists is not one that answered. Absent on a non-collecting touch.
	 */
	answeredServerIds?: string[];
	/**
	 * #1549: which deadline produced the verdict — the notify write that never
	 * landed, the diagnostics wait that lapsed, or both. Named so a forensic sweep
	 * of `latency.log`/`cascade.log` reads the cause instead of inferring it from
	 * duration histograms.
	 */
	inconclusiveReason?: TouchInconclusiveReason;
	/**
	 * #5487: the server's own message for a failed workspace load, present only
	 * on a `"server-load-failed"` touch whose server sent one.
	 */
	inconclusiveDetail?: string;
	/**
	 * #4403: the subset of {@link inconclusiveServerIds} the operator turned off
	 * in config, present only on a `"primary-unavailable"` touch. The rest could not be started, or were still starting.
	 */
	disabledPrimaryServerIds?: string[];
	/**
	 * #4403: why no primary answered, present only on a `"primary-unavailable"`
	 * touch whose caller computed it (`unansweredPrimaries` in
	 * clients/lsp/index.ts). Readers render it; they never recompute it.
	 */
	primaryUnavailableCause?: PrimaryUnavailableCause;
	/**
	 * #1470/#1493: server ids this touch carries NO evidence for. Populated (and
	 * `confirmation` narrowed to `"partial"`) for every auxiliary that never
	 * reported — its push wait cut off by the aux grace timer (R8/#714's
	 * `auxCutOffServerIds`) or settled with nothing published — and that has no
	 * stored publication for this touch's content either. See
	 * {@link auxiliaryCoverageGap}, which owns the rule. Absent when every spawned
	 * server answered for itself.
	 *
	 * #1533 extends the same evidence to `clientScope: "all"` — the batch/directory
	 * scan surface, where auxiliaries are spawned but the grace wait is never
	 * entered. It derives the outcomes from post-wait state instead of waiting a
	 * second time, so an `"all"`-scope sweep reports a silent scanner without
	 * paying back the fan-out latency #1459's resync gate recovered.
	 *
	 * #1459 adds the two doors that open BEFORE any wait: a scanner whose circuit
	 * breaker was open (so it never attached at all) and one whose `didOpen` resync
	 * the fan-out gate deferred (so it never received this content). Neither used
	 * to mark the result, which is how a 15 s opengrep cooldown read as a clean
	 * security verdict for every file a cascade sweep touched inside it. A deferred
	 * auxiliary reaches {@link auxiliaryCoverageGap} as outcome `"deferred"`, so a
	 * stored publication whose content hash matches these exact bytes still keeps
	 * it covered — the same exemption `cut_off` and `silent` get.
	 */
	unconfirmedServerIds?: string[];
	/**
	 * #2810: the subset of {@link TouchDiagnosticsResult.unconfirmedServerIds}
	 * this touch handed to the collect-later store, i.e. the only scanners a
	 * turn-end drain can still deliver findings for (`cut_off`, `silent`, `died`
	 * or `aborted`, each with no publication for these bytes). Deliberately NOT the
	 * #1459 resync deferrals: those never received the content, are never marked
	 * collect-later, and nothing arrives for them — they stay in the silent half
	 * of the coverage notice, which is what says the result is incomplete.
	 */
	deferredServerIds?: string[];
	/**
	 * #3528 r2: servers whose notify queue did not send this touch's content (a
	 * later read was sent instead, the path was closing or renamed away, or the
	 * client was dead): the same set as the `lsp_touch_file` row's
	 * `supersededServerIds`. Absent when every server got it.
	 */
	supersededServerIds?: string[];
	/**
	 * #5040: the answer this touch reports WITHOUT having refreshed it — a
	 * primary server's cache entry that stood unchanged through the touch (its
	 * notify was skipped because the server already held these bytes, and
	 * nothing was published for the path while the touch waited). `publishedAt`
	 * is that entry's publish stamp, so a caller that must know whether the
	 * answer describes the state after its OWN change can compare it against its
	 * own edit clock; the cascade does, through `isPostEditObservation`.
	 *
	 * Present only for a REUSE: absent when the touch produced its own answer (a
	 * publish or a pull inside the touch, the #707 sync confirm) and absent when
	 * no server had a cached answer at all (the #799 silence-clean conclusion,
	 * which is about silence rather than a reused observation). Auxiliary
	 * contributors never appear: their answers are file-local, so an edit to
	 * another file cannot invalidate them (#1720).
	 *
	 * `rechecks` (#5675): the server is declared to check unchanged bytes again
	 * and publish for them (`resendRecheck: "rechecks"`, #4782), so sending the
	 * document once more is a request it answers. Absent for every other server:
	 * a re-send there would empty this very answer with none coming.
	 */
	reusedAnswer?: { serverId: string; publishedAt: number; rechecks?: true };
	/**
	 * #6704: this primary said "no findings", but earlier sends overlapped, so
	 * the answer counts only in `forMs` more, past this touch's budget. No send
	 * is owed an answer, so sending the document once more (`resendUnchanged`)
	 * makes the next answer count at once. Absent for a server not declared to
	 * re-check unchanged bytes: a re-send there would bring no answer.
	 */
	heldEmptyAnswer?: { serverId: string; forMs: number };
	/**
	 * Primary-role servers whose client acquisition for this touch was cold
	 * (`cold-spawn` or `cold-spawn-joined`): no warm client served the root
	 * when the touch began, so the wait includes the spawn and handshake.
	 * Present only on a collecting touch while the tier-aware cascade switch
	 * is on.
	 */
	coldSpawnServerIds?: string[];
	binding?: DiagnosticBinding;
}

/**
 * Name the server on diagnostics read from its client: a client's own list does
 * not. Every read that leaves the client goes through here, or no later answer
 * of that server can end the rows it became (#6745).
 */
export function attributeDiagnostics(
	serverId: string,
	diagnostics: readonly import("./client.js").LSPDiagnostic[],
): import("./client.js").LSPDiagnostic[] {
	return diagnostics.map((diagnostic) => ({ ...diagnostic, serverId }));
}

/**
 * #1549: which deadline made a touch inconclusive. `"mixed"` means both a
 * primary's notify write and the diagnostics wait lapsed on this touch.
 * #4322: `"primary-unavailable"` means no language server was acquired for a
 * file that has one, so only auxiliaries (if any) answered.
 * #5487: `"server-loading"` means the diagnostics wait lapsed on a primary that
 * had announced it was still loading its workspace (rust-analyzer's
 * `experimental/serverStatus`), so no answer it gave was a verdict;
 * `"server-load-failed"` is the same for a workspace that failed to load
 * (`health: "error"`), which no wait fixes.
 */
export type TouchInconclusiveReason =
	| "notify-write"
	| "diagnostics-wait"
	| "server-loading"
	| "server-load-failed"
	| "mixed"
	| "primary-unavailable"
	// #6094: the primary answered empty while server-announced checking
	// work (`$/progress` under a `workDoneProgress` strategy trait) was
	// still running, so the empty answer is a progress report, not a
	// verdict: the file reads not-finished, never clean.
	| "server-progress"
	// #6541: the primary answered empty while its project declares a module
	// whose file was deleted; the compiler leaves out the errors that follow
	// from it (`missing-modules.ts`).
	| "missing-module";

/** Human-facing cause for an inconclusive touch, owned with its touch taxonomy. */
export const TOUCH_INCONCLUSIVE_REASON_PHRASE: Record<
	TouchInconclusiveReason,
	string
> = {
	"notify-write": "the document write did not finish within its budget",
	"diagnostics-wait": "no document diagnostics arrived within the wait budget",
	"server-loading": "the language server is still loading",
	"server-load-failed": "the language server failed to load",
	mixed: "the document write and diagnostics wait did not both finish",
	"primary-unavailable": "no primary language server answered",
	"server-progress": "the language server is still checking",
	"missing-module":
		"a deleted module is still declared, and the compiler leaves out the errors that follow from it",
};

/** The inputs {@link resolveTouchVerdict} decides a touch's honesty verdict from. */
export interface TouchVerdictInput {
	/**
	 * #4322: PRIMARY-role servers that resolved a root for this file but were
	 * not acquired by the touch (spawn failed, breaker open, or still starting
	 * when the client wait ended), while no other primary was acquired either.
	 * An auxiliary's answer does not speak for the language server, so the
	 * touch is inconclusive. Empty when a primary was acquired, or when the file
	 * has no rootable primary at all.
	 */
	unavailablePrimaryServerIds?: readonly string[];
	/**
	 * #4403: the subset of `unavailablePrimaryServerIds` the operator disabled.
	 */
	disabledPrimaryServerIds?: readonly string[];
	/** #4403: why those primaries did not answer, carried to the verdict. */
	primaryUnavailableCause?: PrimaryUnavailableCause;
	/**
	 * PRIMARY-role servers whose `didOpen`/`didChange` write did not land inside
	 * the notify budget (timed out or rejected). Auxiliary write failures are
	 * deliberately NOT passed here — they are coverage gaps.
	 */
	primaryNotifyWriteTimedOutServerIds: readonly string[];
	/** Did the diagnostics wait lapse in a way attributable to a primary? */
	diagnosticsTimedOut: boolean;
	/**
	 * PRIMARY-role servers that produced no publication evidence for this touch
	 * when the wait lapsed. May be empty when the attribution is unknowable
	 * (a client with no per-path publication stamp) — the verdict then still
	 * stands on `diagnosticsTimedOut`, just unattributed.
	 */
	diagnosticsUnansweredServerIds: readonly string[];
	/**
	 * #5487: PRIMARY-role servers whose diagnostics wait lapsed while they still
	 * announced they were loading. Names the cause only; whether the touch is
	 * inconclusive stays decided by `diagnosticsTimedOut` and the unanswered ids.
	 */
	loadingServerIds?: readonly string[];
	/**
	 * #5487: the subset whose workspace failed to load (`health: "error"`), and
	 * the first server message among them.
	 */
	loadFailedServerIds?: readonly string[];
	loadFailureDetail?: string;
	/**
	 * #6094: PRIMARY-role servers whose empty answer was given while
	 * server-announced checking work was still active. The caller passes
	 * only servers with no finding in the collected answer; an active
	 * token beside a finding changes nothing (a finding stands).
	 */
	progressServerIds?: readonly string[];
	/**
	 * #6541: PRIMARY-role servers whose empty answer leaves out what follows
	 * from a missing module. Same rule: a finding stands.
	 */
	missingModuleServerIds?: readonly string[];
	/** The deleted path they still declare. */
	missingModulePath?: string | undefined;
}

/** The verdict fields {@link resolveTouchVerdict} produces. */
export interface TouchVerdict {
	inconclusive: boolean;
	inconclusiveServerIds?: string[];
	inconclusiveReason?: TouchInconclusiveReason;
	inconclusiveDetail?: string;
	disabledPrimaryServerIds?: string[];
	primaryUnavailableCause?: PrimaryUnavailableCause;
}

/**
 * #1549: the ONE rule that decides whether a touch is inconclusive, and who is
 * responsible.
 *
 * The rule this replaced was `notifyWriteTimedOut || diagnosticsTimedOut` with
 * both flags TOUCH-WIDE over every spawned server, so one slow auxiliary
 * discarded every good answer in the touch: a clean typescript reply beside an
 * opengrep scan that needed 2s read as "nothing is known about this file". Over
 * 6,079 cascade neighbour sweeps that produced a 97.6% inconclusive rate
 * (ordinary edit-time touches in the same window: 15%).
 *
 * The verdict is therefore decided from the PRIMARY population only. An
 * auxiliary that never reported is a named COVERAGE GAP — `confirmation:
 * "partial"` plus {@link touchCoverageGap} — which withdraws the claim of full
 * coverage while the primary's findings still flow. That is the #533 honesty
 * doctrine cutting both ways: overclaiming ("confirmed" while a scanner was
 * silent) and underclaiming ("inconclusive" while the language server answered)
 * are both dishonest.
 *
 * Keep this a pure function: it is the single place a consumer's reading of
 * `inconclusive` can be audited against, and it is unit-tested directly.
 */
export function resolveTouchVerdict(input: TouchVerdictInput): TouchVerdict {
	// #4322: with no language server acquired, the deadlines below can only
	// describe auxiliaries, so the missing primary is the whole verdict.
	const unavailableIds = [...new Set(input.unavailablePrimaryServerIds ?? [])];
	if (unavailableIds.length > 0) {
		const disabledIds = [...new Set(input.disabledPrimaryServerIds ?? [])];
		return {
			inconclusive: true,
			inconclusiveServerIds: unavailableIds,
			inconclusiveReason: "primary-unavailable",
			...(disabledIds.length > 0 && { disabledPrimaryServerIds: disabledIds }),
			...(input.primaryUnavailableCause !== undefined && {
				primaryUnavailableCause: input.primaryUnavailableCause,
			}),
		};
	}
	const progressIds = [...new Set(input.progressServerIds ?? [])];
	if (progressIds.length > 0) {
		return {
			inconclusive: true,
			inconclusiveServerIds: progressIds,
			inconclusiveReason: "server-progress",
		};
	}
	const notifyIds = [...new Set(input.primaryNotifyWriteTimedOutServerIds)];
	const waitIds = input.diagnosticsTimedOut
		? [...new Set(input.diagnosticsUnansweredServerIds)]
		: [];
	if (notifyIds.length === 0 && !input.diagnosticsTimedOut) {
		const missingIds = [...new Set(input.missingModuleServerIds ?? [])];
		return missingIds.length > 0
			? {
					inconclusive: true,
					inconclusiveServerIds: missingIds,
					inconclusiveReason: "missing-module",
					...(input.missingModulePath !== undefined && {
						inconclusiveDetail: input.missingModulePath,
					}),
				}
			: { inconclusive: false };
	}
	const serverIds = [...new Set([...notifyIds, ...waitIds])];
	const loadingIds = new Set(input.loadingServerIds ?? []);
	const failedIds = new Set(input.loadFailedServerIds ?? []);
	const lapsedNotReady =
		waitIds.length > 0 &&
		waitIds.every((id) => loadingIds.has(id) || failedIds.has(id));
	const lapsedLoadFailed =
		lapsedNotReady && waitIds.some((id) => failedIds.has(id));
	const reason: TouchInconclusiveReason =
		notifyIds.length > 0 && input.diagnosticsTimedOut
			? "mixed"
			: notifyIds.length > 0
				? "notify-write"
				: lapsedLoadFailed
					? "server-load-failed"
					: lapsedNotReady
						? "server-loading"
						: "diagnostics-wait";
	return {
		inconclusive: true,
		...(serverIds.length > 0 && { inconclusiveServerIds: serverIds }),
		inconclusiveReason: reason,
		...(reason === "server-load-failed" &&
			input.loadFailureDetail !== undefined && {
				inconclusiveDetail: input.loadFailureDetail,
			}),
	};
}

/**
 * Which setting turned a server off, in the one wording every notice uses
 * (#2372). It names both settings that can: no caller knows which one did.
 */
export const SERVER_TURNED_OFF_BY =
	"disabled in config by lsp.disabledServers or lsp.servers.<id>.enabled";

/**
 * #4403: why no primary answered, in the one wording every route renders: the
 * per-file note, the batch tally, the `mode=full` sweep, and the write-time
 * status line. `disabledFallback` is a disabled primary whose `fallbackFor`
 * alternate did not answer either (round 4, N1). `either` is a mix: some
 * primaries could not start, and the operator disabled the others.
 * #6098: `trustRefused` is a start the registry refused because pi has not
 * trusted the project; `eitherTrust` is a mix in which at least one primary was
 * refused for that reason and another did not answer for another one.
 */
export const PRIMARY_UNAVAILABLE_CAUSE = {
	unstarted: "it could not be started, or was still starting",
	noNode:
		"it needs Node.js, and none was found: install Node.js, put `node` on PATH, then restart pi",
	trustRefused: "it was refused because the project is not trusted",
	disabled: `it is ${SERVER_TURNED_OFF_BY}`,
	disabledFallback: `it is ${SERVER_TURNED_OFF_BY}, and its fallback could not be started, or was still starting`,
	either: `it could not be started, was still starting, or is ${SERVER_TURNED_OFF_BY}`,
	eitherTrust: `it was refused because the project is not trusted, could not be started, was still starting, or is ${SERVER_TURNED_OFF_BY}`,
} as const;

export type PrimaryUnavailableCause = keyof typeof PRIMARY_UNAVAILABLE_CAUSE;

/** Language server ids whose latest start failed for want of Node. */
const serversLackingNode = new BoundedSet<string>(128);

/** Clear the failed-start memory at a primary session start. */
export function resetServerLacksNodeState(): void {
	serversLackingNode.clear();
}

/** The client registry's word on each start (`startNotingNode`). */
export function noteServerLacksNode(serverId: string, lacked: boolean): void {
	if (lacked) serversLackingNode.add(serverId);
	else serversLackingNode.delete(serverId);
}

export function serverLacksNode(serverId: string): boolean {
	return serversLackingNode.has(serverId);
}

/**
 * #4403: the cause for primaries that did not answer, from the ids that did
 * not, the subset the operator disabled, and the enabled alternates standing
 * in for a disabled owner (`disabledPrimaries` in clients/lsp/session-roots.ts).
 * An empty id list (a touch that found no client and could not say which) is
 * `unstarted`.
 *
 * #6098: `trustRefusedServerIds` are the ids whose start the registry itself
 * reported as refused by project trust (the `trust-refused` acquisition
 * outcome), never an id inferred from the trust state: a primary that failed
 * for another reason in an untrusted project is not named here. Every id
 * refused is `trustRefused`; a refusal beside any other id is `eitherTrust`.
 */
export function primaryUnavailableCause(
	serverIds: readonly string[],
	disabledServerIds: readonly string[],
	fallbackServerIds: readonly string[] = [],
	trustRefusedServerIds: ReadonlySet<string> = new Set(),
): PrimaryUnavailableCause {
	const wasRefused = (id: string) => trustRefusedServerIds.has(id);
	if (serverIds.some(wasRefused))
		return serverIds.every(wasRefused) ? "trustRefused" : "eitherTrust";
	const disabled = new Set(disabledServerIds);
	if (disabled.size === 0)
		// `some`: a `fallbackFor` alternate (deno for typescript) is listed too.
		return serverIds.some(serverLacksNode) ? "noNode" : "unstarted";
	if (serverIds.every((id) => disabled.has(id))) return "disabled";
	const fallback = new Set(fallbackServerIds);
	return serverIds.every((id) => disabled.has(id) || fallback.has(id))
		? "disabledFallback"
		: "either";
}

/**
 * #4403: the combined cause of several files' or runners' causes. #6098: a mix
 * that holds a trust refusal keeps naming it.
 */
export function combinePrimaryUnavailableCauses(
	causes: Iterable<PrimaryUnavailableCause>,
): PrimaryUnavailableCause | undefined {
	const distinct = new Set(causes);
	if (distinct.size === 0) return undefined;
	if (distinct.size === 1) return [...distinct][0];
	return distinct.has("trustRefused") || distinct.has("eitherTrust")
		? "eitherTrust"
		: "either";
}

/**
 * #1470: the single source of truth for "which servers did this touch NOT hear
 * from". Read this instead of comparing `confirmation` to a string literal — a
 * consumer that tests `confirmation === "confirmed"` is correct only by accident
 * (it happens to fail closed for `"partial"`), and one that tests `!inconclusive`
 * is outright wrong, because a partially-confirmed touch is deliberately NOT
 * inconclusive: the primary's answer is still trustworthy and must survive.
 */
export function touchCoverageGap(
	result: TouchFileResult | undefined,
): readonly string[] {
	return result?.unconfirmedServerIds ?? [];
}

/**
 * #6175: the wording fields carried beside a primary that reports no
 * diagnostics. `answeredServerIds` are auxiliaries whose answer stands beside
 * the primary fact; `unconfirmedServerIds`/`deferredServerIds` are the
 * auxiliary gap, when one was carried. The fact never makes the result clean,
 * confirmed, or cached: its outcome is master's timed-out primary outcome.
 */
export interface NoDiagnosticsStatus {
	answeredServerIds: readonly string[];
	unconfirmedServerIds: readonly string[];
	deferredServerIds: readonly string[];
}

/**
 * #6175: the one reading of the wording-only `primaryNoDiagnostics` field.
 * Surfaces call this and render the fields; verdicts never read it.
 */
export function noDiagnosticsStatus(
	input:
		| {
				readonly primaryNoDiagnostics?: boolean | undefined;
				readonly answeredServerIds?: readonly string[] | undefined;
				readonly unconfirmedServerIds?: readonly string[] | undefined;
				readonly deferredServerIds?: readonly string[] | undefined;
		  }
		| undefined,
): NoDiagnosticsStatus | undefined {
	if (input?.primaryNoDiagnostics !== true) return undefined;
	return {
		answeredServerIds: input.answeredServerIds ?? [],
		unconfirmedServerIds: input.unconfirmedServerIds ?? [],
		deferredServerIds: input.deferredServerIds ?? [],
	};
}

/**
 * #1470: did this touch complete its configured confirmation policy at all —
 * `"confirmed"` (for every spawned server) or `"partial"` (for every server
 * except the named cut-off auxiliaries)?
 *
 * This is deliberately NOT `confirmation === "confirmed"`. A consumer asking
 * "did the PRIMARY confirm?" must answer yes for a partial touch: `partial`
 * implies neither the notify write nor the diagnostics wait lapsed, so the
 * silent-clean gates ran to completion exactly as they do for a full
 * confirmation. Reading `=== "confirmed"` there looks safely fail-closed but
 * reports "the language server could not confirm clean" when the truth is "the
 * language server confirmed clean and a scanner never reported" — the same overclaim
 * pointing the other way. Pair this with {@link touchCoverageGap}, which names
 * what the touch does not speak for.
 *
 * #5258: the two kinds are admitted by name and anything else is no
 * confirmation. The warm incumbent's answer reaches a reader as parsed JSON,
 * so a kind this build does not know (a newer peer's value) must not read as
 * an answer the way `!== undefined` let it.
 */
export function touchCompletedConfirmationPolicy(
	result: { readonly confirmation?: string } | undefined,
): boolean {
	return (
		result?.confirmation === "confirmed" || result?.confirmation === "partial"
	);
}

/**
 * #6083: did the PRIMARY answer this touch? The ONE reader behind every
 * consumer's verdict (the mode=full sweep's timed-out/cache gate, the
 * cascade's confirmed-touch predicate, the LSP runner's primary verdict,
 * `lsp_diagnostics`' primary verdict, persistent reverify). Reads the
 * producer's own `primaryAnswered` field; a result built before the field
 * existed (an older warm incumbent's DTO, a legacy double) falls back to
 * the confirmation policy — `confirmed`/`partial` both mean the primary
 * answered — and anything else reads false, never as an answer. The
 * unsupported-primary case needs no ids here: the producer already folded
 * it into the field (and into suppressing `confirmation`).
 */
export function touchPrimaryAnswered(
	result:
		| {
				readonly primaryAnswered?: boolean;
				readonly confirmation?: string;
				/** Accepted so a full `TouchFileResult` fits; the fallback below
does not read it — the producer's field already folded it in. */
				readonly diagnosticsUnsupportedServerIds?: readonly string[];
		  }
		| undefined,
): boolean {
	if (typeof result?.primaryAnswered === "boolean")
		return result.primaryAnswered;
	return touchCompletedConfirmationPolicy(result);
}

/**
 * #1458: how an auxiliary's push wait ended for one touch, decided from
 * EVIDENCE (did a publication land) rather than from how the raced promise
 * settled. Recorded per auxiliary per touch on `lsp_aux_wait_outcome`.
 *   - `answered` → a fresh publication landed for this touch. An EMPTY
 *     publication counts: a scanner that ran and found nothing still bumps
 *     `diagnosticsVersion`, which is what makes "clean" distinguishable from
 *     "never spoke".
 *   - `silent`   → the wait settled with nothing published for this touch. The
 *     usual cause is the auxiliary's own budget lapsing, but not the only one: a
 *     debounce-skipped notify (#743/#1253) leaves the auxiliary nothing new to
 *     answer, and a wait satisfied by a stored answer (non-empty, or versioned
 *     for the sent document version since #6013) can settle at ~0ms, so
 *     `silent` does NOT imply the auxiliary spent its budget. It means only
 *     that no publication landed during this wait — which is why the coverage
 *     policy below pairs it with `publishedThisContent`.
 *   - `cut_off`  → the aux grace timer won; the auxiliary's own wait never got
 *     to answer for itself. Only the `with-auxiliary` grace wait can produce
 *     this. The `"all"`-scope aggregate path (#1533) arms no ceiling of its own,
 *     so it emits every shape but this one — see the `waitShape` field on
 *     `lsp_aux_wait_outcome`, which names the producer.
 *   - `died` (#5911 r2) → the auxiliary's own wait settled `client-died` with
 *     nothing published for this touch. Was `silent`, which is reserved for a
 *     scanner that HAD the content and said nothing; every consumer still
 *     treats it as `silent` (a coverage gap, a collect-later mark).
 *   - `aborted` (#5911 r3) → the caller's abort (the turn's Escape, a tool call's
 *     cancel) ended the auxiliary's own wait before its budget lapsed, with
 *     nothing published. Was `silent`, which is reserved for a server whose own
 *     budget lapsed; every consumer still treats it as `silent` (a coverage gap,
 *     a collect-later mark).
 *   - `deferred` (#1459) → the fan-out gate deferred this auxiliary's `didOpen`
 *     resync, so it was never sent these bytes and is not waited on at all. Kept
 *     distinct from `silent` deliberately: `silent` is the reserved signal for a
 *     scanner that HAD the content and published nothing, which is the whole
 *     subject of #1493 — recording a deferral there would corrupt it.
 *   - `unbound` (#6041) → a publication without a version landed while the
 *     auxiliary still owed an answer for a send of other bytes, so it may be
 *     that send's answer (opengrep answers out of order). Not an answer and no
 *     collect-later mark: the stored publication stays unattributed until the
 *     next one is stored, so the drain could not deliver it either.
 */
export type AuxiliaryWaitOutcome =
	/** #6506: the server has nothing to say about these bytes (ignored, or
	 *  targeted by no rule). Not a gap: {@link auxiliaryCoverageGap}. */
	| "not_covered"
	| "answered"
	| "silent"
	| "died"
	| "cut_off"
	| "deferred"
	| "aborted"
	| "unbound";

/** One auxiliary's contribution to a touch, as {@link auxiliaryCoverageGap} reads it. */
export interface AuxiliaryWaitEvidence {
	serverId: string;
	outcome: AuxiliaryWaitOutcome;
	/**
	 * #1493/#2810: evidence this auxiliary already published for this touch —
	 * either a stored binding whose `contentHash` equals the touch's content
	 * hash, or (version-less publishers) a per-path publication stamp that
	 * advanced past the touch's pre-notify baseline. The stamp form cannot prove
	 * the bytes matched (a late publication of the previous revision also
	 * advances it); coverage rows retain binding-only semantics.
	 * Absent/false → this touch has no publication of its own to point at.
	 */
	publishedThisContent?: boolean;
}

/**
 * #2878: one publication-evidence predicate for auxiliary coverage. A
 * content-hash binding proves that the stored publication describes these
 * bytes. For a version-less publisher, an advanced per-path publication stamp
 * proves that the auxiliary published after this touch's pre-notify baseline;
 * the stamp alone cannot prove that the bytes matched. The pre-notify boolean
 * passed as `bindingMatchesContent` preserves a binding that the notify
 * cleared, while the live stamp covers a publication that landed after the
 * wait began. This predicate is the union. Coverage rows compute `publishedThisContent` from `auxCoversThisContent`
 * directly (#2914), while their `outcome` field still reads the stamp through
 * this predicate. Absent evidence fails closed.
 *
 * #6041: the stamp proves a publication landed, not which send it answers. A
 * late answer to an earlier send of other bytes moves it just the same.
 * `earlierSendMayAnswer` is the client's verdict on the stored publication
 * (`answerBacklogForPath`: a send of other bytes was owed when it was stored);
 * undefined means the client cannot say (a double that predates the
 * accessor) and keeps the stamp rule.
 */
/** #6495: what a touch that sent a helper nothing knows about its stored
 * answer. */
export interface StoredAuxiliaryAnswer {
	/** The hash of the client's last send, and of this touch's text. */
	sentContentHash: string | undefined;
	contentHash: string;
	/** {@link AnswerBacklog.currentAnswer}. */
	currentAnswer: boolean;
	owedSends: number | undefined;
	/** The change time of a rule file the server reads only at start, if it has
	 *  one. */
	rulesModifiedAt: number | undefined;
	serverStartedAt: number | undefined;
}

/** #6495: nothing was sent, so nothing new is owed: a stored answer covers the
 * text when the client holds it, no send is owed, and no rule file changed
 * since the server started. */
function storedAnswerCovers(stored: StoredAuxiliaryAnswer): boolean {
	const { rulesModifiedAt, serverStartedAt } = stored;
	return (
		stored.sentContentHash === stored.contentHash &&
		stored.currentAnswer &&
		stored.owedSends === 0 &&
		(rulesModifiedAt === undefined ||
			(serverStartedAt !== undefined && rulesModifiedAt <= serverStartedAt))
	);
}

export function auxiliaryPublicationEvidence({
	bindingMatchesContent,
	baseline,
	currentPathVersion,
	raced = true,
	earlierSendMayAnswer,
	stored,
}: {
	bindingMatchesContent: boolean;
	baseline: number | undefined;
	currentPathVersion: number | undefined;
	/** Whether the raced wait established the stamp evidence for this row. */
	raced?: boolean;
	earlierSendMayAnswer?: boolean | undefined;
	/** #6495: present only when this touch skipped the send. */
	stored?: StoredAuxiliaryAnswer | undefined;
}): boolean {
	return (
		bindingMatchesContent ||
		(stored !== undefined && storedAnswerCovers(stored)) ||
		(earlierSendMayAnswer !== true &&
			raced &&
			Number.isFinite(baseline) &&
			currentPathVersion !== undefined &&
			currentPathVersion > (baseline as number))
	);
}

/**
 * #1493: the single policy deciding which auxiliaries a touch carries NO
 * evidence from. Both no-answer shapes belong here, because they are the same
 * fact about coverage:
 *   - `cut_off` (#1470) — our grace timer ended the wait.
 *   - `silent` — the auxiliary's own budget lapsed with nothing published.
 *   - `deferred` (#1459) — the fan-out gate never sent it these bytes.
 * The rule excludes only `answered` and `not_covered` (#6506: the scanner does
 * not cover the file, so no answer is missing), so a new no-answer shape fails
 * closed by default instead of needing to be remembered here — which is how
 * `deferred` joined without touching this filter.
 * An auxiliary that never reported has told us nothing about the file, and
 * whether a SIBLING answered fast enough for the wait to settle early is
 * irrelevant to that. Before this policy, a silent auxiliary was a gap only by
 * accident: it burned the whole touch deadline when it was the only one, which
 * tripped `diagnosticsTimedOut`. With a fast sibling the wait settled early and
 * the silence went unrecorded, so the touch claimed an unqualified
 * `"confirmed"` for a scanner that said nothing (#1493, the #1470 shape on the
 * sibling outcome).
 *
 * NOT an overcorrection into demoting every clean file: `answered` is decided
 * by a publication landing, not by findings existing, so an auxiliary that ran
 * to budget and published an empty set is covered and its touch stays
 * `"confirmed"`. `publishedThisContent` covers the second honest case — an
 * auxiliary whose publication for these exact bytes is already stored (the
 * touch's notify was debounce-skipped, or its late publication was carried in),
 * which has reported even though nothing new landed during this wait.
 *
 * The `publishedThisContent` exemption applies to BOTH no-answer shapes, for the
 * same reason it applies to either: the question is whether this auxiliary has
 * reported on these exact bytes, and how a wait we abandoned would have ended is
 * irrelevant once a verified publication for them exists. Exempting `silent` but
 * not `cut_off` on identical evidence would report the same coverage two ways
 * depending on which timer happened to win. This stays fail-closed — it
 * un-narrows only against publication evidence (content-hash match, or an
 * advanced per-path publication stamp for version-less publishers), never
 * against a timer.
 */
export function auxiliaryCoverageGap(
	evidence: readonly AuxiliaryWaitEvidence[],
): string[] {
	return evidence
		.filter(
			(aux) =>
				aux.outcome !== "answered" &&
				aux.outcome !== "not_covered" &&
				aux.publishedThisContent !== true,
		)
		.map((aux) => aux.serverId);
}

/**
 * Fingerprint the EXACT text handed to didOpen/didChange. sha256 over the raw
 * string — no normalization — so the disk comparison (which reads the file with
 * the SAME raw `utf-8` transform pi-lens builds LSP payloads with) round-trips
 * CRLF and BOM bytes identically. See `createDiskBindingCache`.
 */
export function hashDiagnosticContent(content: string): string {
	return hashContentBytes(Buffer.from(content, "utf8"));
}

/**
 * Compose the merged `boundToCurrentDisk` across every client contributing to a
 * merged diagnostics result (primary + auxiliaries). The merged set is only as
 * trustworthy as its least-bound contributor:
 *   - ANY contributor demonstrably mismatches disk        → false
 *   - otherwise, all contributors are "unknown" (or none) → "unknown"
 *   - otherwise (≥1 bound, none mismatched)               → true
 * Unknowns never block a `true`: a version-less auxiliary alongside a bound
 * primary must not erase the primary's binding, only a real mismatch does.
 */
export function composeBoundToCurrentDisk(
	values: readonly BoundToCurrentDisk[],
): BoundToCurrentDisk {
	if (values.some((v) => v === false)) return false;
	if (values.every((v) => v === "unknown")) {
		return "unknown";
	}
	return true;
}

/**
 * #5030: the binding a reader takes from a warm-attach incumbent's answer. The
 * answer crosses a process boundary between sessions that may run different
 * builds, so the field is read as untrusted input and the gate admits only the
 * three known verdicts: an absent field (an incumbent built before the field
 * existed), a malformed one, or any other value reads as `false`, never as
 * current. `contentHash` rides along only when it is a string; the sweep
 * records that fingerprint so a later cache replay is disk-gated like a local
 * touch's. `version` is informational and no reader asks for it, so it stays
 * off the reader's side.
 */
export function warmAnswerBinding(answer: {
	readonly binding?: unknown;
}): DiagnosticBinding {
	const wire = answer.binding;
	const fields =
		typeof wire === "object" && wire !== null
			? (wire as Record<string, unknown>)
			: {};
	const verdict = fields.boundToCurrentDisk;
	return {
		...(typeof fields.contentHash === "string" && {
			contentHash: fields.contentHash,
		}),
		boundToCurrentDisk:
			verdict === true || verdict === false || verdict === "unknown"
				? verdict
				: false,
	};
}

/** One-word summary of a binding verdict for latency/observability logs. */
export function bindingStateLabel(
	value: BoundToCurrentDisk,
): "bound" | "mismatch" | "unknown" {
	if (value === true) return "bound";
	if (value === false) return "mismatch";
	return "unknown";
}

/**
 * Read the content `binding` verdict off a diagnostics result (#1095).
 *
 * `touchFile` carries `binding` as an EXPLICIT enumerable field on its
 * `TouchFileResult` wrapper (#1179), so it survives any copy of `.diags`.
 * `getAllDiagnostics` still attaches `binding` as a lazy, disk-verifying
 * NON-enumerable getter on each Map entry — reading it directly off the
 * producer's own entry (never a spread/clone, which drops non-enumerables)
 * triggers the disk verify exactly once (memoized per entry). Accepts either
 * shape; returns `undefined` when no binding was attached at all (a partially-
 * mocked client, a non-collecting touch) — indistinguishable from "unknown" at
 * every call site, which is the intended pre-#1095 fall-through.
 *
 * #5051: the ONE reader behind every "is this answer for other bytes than disk"
 * decision on a touch result — the cascade's confirmed-touch display
 * (`clients/dispatch/integration.ts`) and the LSP runner's `primaryAnswerStale`
 * (`clients/dispatch/runners/lsp.ts`) both ask `readBoundToCurrentDisk(touch)
 * === false`, so the two lanes cannot disagree about the same touch.
 */
export function readBoundToCurrentDisk(
	rawDiags: unknown,
): BoundToCurrentDisk | undefined {
	return (rawDiags as { binding?: { boundToCurrentDisk?: BoundToCurrentDisk } })
		?.binding?.boundToCurrentDisk;
}

/**
 * Lazily verify a stored binding against current disk, memoizing the disk
 * fingerprint per (file, mtime) so repeated reads within a sweep don't re-hash
 * unchanged files. Cheapness contract (#1095): stat the file first and only
 * read+hash when the mtime differs from the memoized entry.
 *
 * READ-TRANSFORM SYMMETRY (the CRLF/BOM invariant): pi-lens builds every LSP
 * didOpen/didChange payload from `fs.readFile(path, "utf-8")` (raw UTF-8 — no
 * BOM strip, no EOL normalization). This verifier reads disk with the identical
 * `readFileSync(path, "utf-8")` so a Windows CRLF(+BOM) file whose bytes are
 * unchanged fingerprints identically and binds `true`. Any divergence here
 * would make every Windows file spuriously mismatch.
 */
export interface DiskBindingCache {
	boundToCurrentDisk(
		filePath: string,
		stored: StoredDiagnosticBinding,
	): BoundToCurrentDisk;
}

/**
 * Bound on the per-(file,mtime) disk-fingerprint memo. The memo grows by one
 * entry per distinct tracked file; a full clear on overflow (rather than an LRU)
 * is fine because each entry is a pure, cheaply-recomputed derivation of disk
 * bytes — the worst case after a clear is one extra re-hash per file. Keeps the
 * map from growing unbounded across a long-lived session.
 */
const DISK_BINDING_MEMO_MAX = 4096;

export function createDiskBindingCache(): DiskBindingCache {
	// #1025: key through PathKeyedMap + normalizeEphemeralMapKey so two forms of
	// the same path (`SUB\a.ts` vs `sub/a.ts`) can't produce a duplicate memo or a
	// false miss. Ephemeral (slash-fold + win32-lowercase, no realpath I/O) — the
	// keys are file paths this process is already stat'ing on the hot read path.
	// #2300: the memo guards a CONTENT HASH recompute, so a stale memo serves a
	// stale hash — `size` is the cheap second axis alongside `mtimeMs`, from the
	// SAME stat call, so a same-mtime-bucket external rewrite is not masked.
	const diskHashByPath = new PathKeyedMap<{
		mtimeMs: number;
		size: number;
		hash: string;
	}>(normalizeEphemeralMapKey);
	return {
		boundToCurrentDisk(filePath, stored) {
			// No fingerprint captured (version-less server) → unknown, never false.
			if (stored.contentHash === undefined) return "unknown";
			let stat: fs.Stats;
			try {
				stat = fs.statSync(filePath);
			} catch {
				// Can't stat (deleted/unreadable): can't disprove the binding either,
				// so stay honest — "unknown", never a manufactured false.
				return "unknown";
			}
			let cached = diskHashByPath.get(filePath);
			if (
				!cached ||
				cached.mtimeMs !== stat.mtimeMs ||
				cached.size !== stat.size
			) {
				let diskHash: string;
				try {
					diskHash = hashDiagnosticContent(fs.readFileSync(filePath, "utf-8"));
				} catch {
					return "unknown";
				}
				cached = { mtimeMs: stat.mtimeMs, size: stat.size, hash: diskHash };
				if (diskHashByPath.size >= DISK_BINDING_MEMO_MAX) {
					diskHashByPath.clear();
				}
				diskHashByPath.set(filePath, cached);
			}
			return cached.hash === stored.contentHash;
		},
	};
}

/**
 * One contributor's answer, as the touch returns it: frozen in the merge tick,
 * or the tsserver confirm's answer in its place.
 */
export interface AnswerAtMerge {
	readonly diags: import("./client.js").LSPDiagnostic[];
	readonly pathVersion?: number | undefined;
	/** When the client stored it, or when the confirm answered. */
	readonly publishedAt?: number | undefined;
	/** `AnswerBacklog.heldEmptyMs` (#6704). */
	readonly heldEmptyMs?: number | undefined;
}

/**
 * #5040, #6704: the answers a merge reports that the servers did not renew
 * inside the touch. A push-only server that already holds these bytes gets no
 * send, so its stored answer may predate the caller's own change. The oldest
 * one is named, and the caller, who alone knows what changed, judges it. A
 * publication past the pre-touch version is the touch's own answer. Callers
 * leave auxiliaries out: their findings are local to the file (#1720).
 */
export function answersNotRenewed(
	contributors: readonly {
		readonly serverId: string;
		/** The server re-checks a document sent again with the same bytes. */
		readonly rechecks: boolean;
		readonly versionBeforeTouch: number | undefined;
		readonly merged: AnswerAtMerge | undefined;
	}[],
): Pick<TouchFileResult, "reusedAnswer" | "heldEmptyAnswer"> {
	const found: Pick<TouchFileResult, "reusedAnswer" | "heldEmptyAnswer"> = {};
	for (const {
		serverId,
		rechecks,
		versionBeforeTouch,
		merged,
	} of contributors) {
		if (rechecks && merged?.heldEmptyMs !== undefined)
			found.heldEmptyAnswer = { serverId, forMs: merged.heldEmptyMs };
		if (
			versionBeforeTouch !== undefined &&
			merged?.pathVersion !== undefined &&
			merged.pathVersion > versionBeforeTouch
		)
			continue;
		const publishedAt = merged?.publishedAt;
		if (publishedAt === undefined) continue;
		if (found.reusedAnswer && found.reusedAnswer.publishedAt <= publishedAt)
			continue;
		found.reusedAnswer = {
			serverId,
			publishedAt,
			...(rechecks && { rechecks: true as const }),
		};
	}
	return found;
}
