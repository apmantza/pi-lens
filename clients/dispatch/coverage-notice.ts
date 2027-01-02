/**
 * What the agent hears about a linter or server that did not check this file
 * (#6475, #6758): the coverage notice, the unchecked verdict that goes with it
 * and the once-per-session record of what was already said.
 */
import * as path from "node:path";
import { primaryGroupFor } from "./primary-group.js";
import { normalizeEphemeralMapKey } from "../path-utils.js";
import {
	isOptInAuxiliaryServerId,
	skippedAuxiliaryScanners,
} from "./auxiliary-lsp.js";
import { getToolPlan } from "./plan.js";
import { DISABLED_BY_CONFIG_SKIP_REASON } from "./disabled-runners.js";
import {
	checkedVerdict,
	hasUsableResult,
	IN_FLIGHT_REASON,
	isNotApplicableSkipReason,
	NO_ANALYZER_REASON,
	NO_SERVER_REASON,
	noPrimaryCheckerReason,
	SKIP_REASON_PHRASE,
	unchecked,
} from "./types.js";
import type {
	Diagnostic,
	DispatchContext,
	DispatchResult,
	RejectedConfig,
	RejectedConfigNotice,
	RunnerResult,
	RunnerSkipReason,
	UnansweredScanners,
} from "./types.js";
import { primaryServerId } from "../lsp/config.js";
import {
	combinePrimaryUnavailableCauses,
	noDiagnosticsStatus,
	PRIMARY_UNAVAILABLE_CAUSE,
	SERVER_TURNED_OFF_BY,
	TOUCH_INCONCLUSIVE_REASON_PHRASE,
} from "../lsp/diagnostic-binding.js";
import type { RunnerLatency } from "./types.js";

const coverageNoticeSeen = new Set<string>();

/** Forget what was already said, for a new session. */
export function resetCoverageNotices(): void {
	coverageNoticeSeen.clear();
}

export const RETRY_PENDING_NOTE =
	"Timed out; one background retry is pending. This file is not checked.";

type CoverageNotice = Pick<DispatchResult, "verdict" | "coverage"> & {
	notice?: Diagnostic;
	/** Set when the answer is about scanners; it names no refused primary check. */
	scanners?: UnansweredScanners;
};

/** How a coverage message names a file: its kind, else its extension. */
function coverageLabel(ctx: DispatchContext): string {
	return (
		ctx.kind ??
		(path.extname(ctx.filePath).toLowerCase() || path.basename(ctx.filePath))
	);
}

/**
 * What a coverage once-only key identifies a file by (#6711 F2). The label
 * alone can equal a kind id: a kindless file named `json` (a user server
 * claims that basename) is labelled `json`, as `a.json`'s kind is. A kindless
 * file's identity therefore carries a `file:` prefix no kind id has. Every
 * once-only key of a coverage notice goes through this helper; the label stays
 * the display text.
 */
function coverageIdentity(ctx: DispatchContext): string {
	return ctx.kind ?? `file:${coverageLabel(ctx)}`;
}

/**
 * Build the synthetic coverage notice for this dispatch, or `undefined` when
 * the runners covered the file. #4403: with it, the verdict, `unchecked`
 * whenever the primary group gave no usable result for the file even when the
 * latch withholds the notice, so the caller never renders that write clean.
 * #5258: the verdict is REQUIRED on every return, built `checked` only from
 * the rows of runners that completed (`checkedVerdict`).
 *
 * `dedupe` is the push/pull axis, always supplied by the sole caller
 * (`dispatchForFile`). `true` is the pi push surface, where the session-scoped
 * `coverageNoticeSeen` latch keeps a per-edit notice from repeating on every
 * keystroke. A pull surface (`pilens_analyze`) passes `false`: each call is an
 * independent question, so the notice must come back every time, and the latch
 * is left untouched so a later push still gets its once-per-session notice
 * (refs #3791).
 */
function primaryCoverageNotice(
	ctx: DispatchContext,
	runnerLatencies: RunnerLatency[],
	dedupe: boolean,
	refusedKey: string,
): CoverageNotice {
	const lspEnabled = !ctx.pi.getFlag("no-lsp");
	const primary = primaryGroupFor(ctx.filePath, ctx.kind, lspEnabled);
	if (!ctx.kind && !primary)
		return { verdict: unchecked(NO_ANALYZER_REASON, { inapplicable: true }) };
	// #6368 round 2 (C1): coverage dedupe is per dispatch session. A stable
	// session id keeps a concurrent secondary's first explanation its own, while
	// a dispatch without one keeps the process bucket it always had.
	// A refused check is part of the cause, so a new set of them is told once.
	const sessionKey = `${ctx.sessionId ?? ""}\0${refusedKey}`;
	if (!primary || primary.runnerIds.length === 0)
		return {
			verdict: unchecked(noPrimaryCheckerReason(lspEnabled)),
			coverage: "unconfigured",
		};

	const relevant = runnerLatencies.filter((r) =>
		primary.runnerIds.includes(r.runnerId),
	);
	// #5258: the kind has a primary group and no row of it exists, so no
	// primary runner ran for these bytes. This used to return `{}`, which the
	// all-clear line read as clean.
	if (relevant.length === 0)
		return {
			verdict: unchecked("no primary runner ran for this file"),
		};

	// #1867 catalog shape 4: this is correlation, not classification. The LSP
	// touch already decided which scanner publications were absent for these
	// bytes; the runner and latency assembly only preserve that exact set.
	// #6175: the file's language server declares it reports no diagnostics. The
	// fact is about the primary only; an auxiliary that answered is named beside
	// it, and an unconfirmed/deferred auxiliary stays the ordinary partial gap.
	// The primary's own id rides in unconfirmedServerIds (master's timed-out
	// shape), so the wording filters it out of the scanner gap.
	const rawUnconfirmedServerIds = [
		...new Set(relevant.flatMap((r) => r.unconfirmedServerIds ?? [])),
	];
	const noDiag = relevant.every((r) => r.runnerId === "lsp")
		? noDiagnosticsStatus({
				primaryNoDiagnostics: relevant.some(
					(r) => r.primaryNoDiagnostics === true,
				),
				answeredServerIds: relevant.flatMap((r) => r.answeredServerIds ?? []),
				unconfirmedServerIds: rawUnconfirmedServerIds,
				deferredServerIds: relevant.flatMap((r) => r.deferredServerIds ?? []),
			})
		: undefined;
	const noDiagPrimaryId = noDiag ? primaryServerId(ctx.filePath) : undefined;
	const noDiagAnswered = noDiag ? [...new Set(noDiag.answeredServerIds)] : [];
	const noDiagAttribution = noDiag
		? `no server checks this file (the server reports no diagnostics)${
				noDiagAnswered.length > 0
					? `; ${noDiagAnswered.join(", ")} answered`
					: ""
			}`
		: "";
	const unconfirmedServerIds = noDiag
		? rawUnconfirmedServerIds.filter((id) => id !== noDiagPrimaryId)
		: rawUnconfirmedServerIds;
	const noDiagAuxUnconfirmed = unconfirmedServerIds;
	const noDiagAuxDeferred = noDiag
		? noDiag.deferredServerIds.filter((id) => id !== noDiagPrimaryId)
		: [];
	const inconclusiveDetails = noDiag
		? []
		: [
				...new Set(
					relevant.flatMap((r) => {
						if (
							r.inconclusiveReason === undefined ||
							r.inconclusiveReason === "primary-unavailable"
						)
							return [];
						const ids = r.unconfirmedServerIds ?? [];
						const subject = ids.length > 0 ? `${ids.join(", ")}: ` : "";
						const cause =
							TOUCH_INCONCLUSIVE_REASON_PHRASE[r.inconclusiveReason];
						return [`${subject}${cause}`];
					}),
				),
			];
	if (unconfirmedServerIds.length > 0) {
		const deferredIds = new Set(
			relevant
				.flatMap((r) => r.deferredServerIds ?? [])
				.filter((id) => id !== noDiagPrimaryId),
		);
		const markerFor = (ids: readonly string[]) => {
			const shown = ids.slice(0, 4);
			const remainder = ids.length - shown.length;
			return `${shown.join(", ")}${remainder > 0 ? ` +${remainder}` : ""}`;
		};
		const deferredServerIds = unconfirmedServerIds.filter((id) =>
			deferredIds.has(id),
		);
		const silentServerIds = unconfirmedServerIds.filter(
			(id) => !deferredIds.has(id),
		);
		// The marker describes this exact scanner set. A scanner can recover
		// while another goes dark on the same file, so the set belongs in the
		// session dedupe identity rather than only kind and path.
		// #2016: these are SCANNER IDS, not filesystem paths. `normalizeMapKey`
		// would realpath each one; on Windows that fails, falls through to
		// `resolveNonExisting`, and resolves the id against the CURRENT process
		// cwd, so the dedupe key differed by platform and by cwd (the #2219
		// non-path-sentinel class). The cheap syntactic fold is what this
		// session-scoped dedupe key actually needs. Code-unit comparator: the
		// sorted set is a KEY, so ordering must be deterministic across locales
		// — localeCompare is not.
		const dedupeSet = (ids: readonly string[]) =>
			[...new Set(ids)]
				.map(normalizeEphemeralMapKey)
				.sort((a, b) => Number(a > b) - Number(a < b))
				.join(",");
		// #2810 round 4: the PARTITION is part of the identity, not just the
		// scanner set. The same scanner can be silent on one edit and marked for
		// late delivery on the next; keying on the unconfirmed set alone showed
		// the session whichever message came first and suppressed the other, so a
		// scanner that recovered a delivery path (or lost one) kept the stale
		// wording for the rest of the session.
		// #6145: the long scanner-partial notice is keyed by kind and CAUSE (the
		// silent/deferred server sets and the touch's inconclusive reason), not
		// by file. Each cause is explained once per session; later files of the
		// same cause carry only the short per-edit verdict below.
		const inconclusiveKey = [...new Set(inconclusiveDetails)]
			.sort((a, b) => Number(a > b) - Number(a < b))
			.join("; ");
		const onceKey = `${sessionKey}${coverageIdentity(ctx)}:partial:${dedupeSet(silentServerIds)}|${dedupeSet(deferredServerIds)}|${inconclusiveKey}`;
		// #5008 review r2 (F1): the latch suppresses the NOTICE, never the CLAIM.
		// This block is one of the rule's "found no full coverage" answers, so it
		// carries the unchecked verdict on BOTH returns exactly as the no-coverage
		// paths below do. Without it, write 2..N on the same file with the same
		// silent scanner hit the dedupe key and `buildAllClearOutput` rendered
		// `\u2713 <lang> clean` — the reporter's 133-write session claimed a clean
		// security lane on every edit after the first. On the notice return the
		// verdict is redundant TODAY (the notice is output, so the all-clear line is
		// unreachable there) and it is spelled anyway, so the rule's answer never
		// depends on which write paid the latch.
		const statusParts: string[] = [];
		if (deferredServerIds.length > 0)
			statusParts.push(`${markerFor(deferredServerIds)} deferred`);
		if (silentServerIds.length > 0)
			statusParts.push(`${markerFor(silentServerIds)} silent`);
		const verdict = unchecked(
			`${statusParts.join(", ")} (diagnostics are incomplete)${
				noDiag ? `; ${noDiagAttribution}` : ""
			}`,
		);
		if (dedupe) {
			if (coverageNoticeSeen.has(onceKey))
				return { verdict, scanners: { silentServerIds } };
			coverageNoticeSeen.add(onceKey);
		}
		const coverageParts: string[] = [];
		if (deferredServerIds.length > 0) {
			coverageParts.push(
				`coverage: ${markerFor(deferredServerIds)} deferred — diagnostics are incomplete; findings arrive at turn end if the scan lands.`,
			);
		}
		if (silentServerIds.length > 0) {
			coverageParts.push(
				`coverage: ${markerFor(silentServerIds)} silent — diagnostics are incomplete (not a clean result).`,
			);
		}
		if (inconclusiveDetails.length > 0) {
			coverageParts.push(`cause: ${inconclusiveDetails.join("; ")}.`);
		}
		if (noDiag) {
			coverageParts.push(`primary: ${noDiagAttribution}.`);
		}
		return {
			notice: {
				id: `coverage-partial:${coverageLabel(ctx)}:${path.basename(ctx.filePath)}`,
				message: coverageParts.join("\n"),
				filePath: ctx.filePath,
				severity: "warning",
				semantic: "warning",
				tool: "pi-lens",
			},
			verdict,
			scanners: { silentServerIds },
		};
	}

	// A runner covers the file when it reached a verdict about these bytes:
	// `succeeded`, or `failed` whose own findings failed the check
	// (`failureKind: "blocking_diagnostics"`). A timed-out or spawn-failed
	// primary produced no usable result and must not suppress the notice
	// (#3867). `hasUsableResult` owns that rule in dispatch/types.ts.
	// #4734 r3: the one return where a language server checked these bytes, so
	// the only one whose verdict can hold `lsp`. A CLI primary (pyright under
	// --no-lsp) or a fallback linter is coverage, not an answer from a language
	// server.
	const primaryChecked = checkedVerdict("primary", relevant);
	if (primaryChecked) return { verdict: primaryChecked, coverage: "primary" };

	// A primary still in flight (collect-later) may deliver findings at turn
	// end, so it withholds the notice. A skipped or broken primary produced
	// nothing for these bytes, so it falls through to the fallback check.
	const primaryStillInFlight = relevant.some(
		(r) => r.status === "pending" || r.status === "deferred",
	);
	// #5258: nothing of the primary group has completed yet, so the line says
	// so; the commit gate still counts the file covered (`coverage`).
	if (primaryStillInFlight) {
		// #5258 r2: a slow primary reads the same on every write until its answer
		// lands, so the line prints once per file per session (push surface only).
		// The key is never deleted: a file that is slow again later stays quiet.
		const inFlightKey = `${sessionKey}in-flight:${coverageIdentity(ctx)}:${ctx.filePath}`;
		const repeat = dedupe && coverageNoticeSeen.has(inFlightKey);
		if (dedupe) coverageNoticeSeen.add(inFlightKey);
		return {
			verdict: unchecked(IN_FLIGHT_REASON, repeat ? { repeat: true } : {}),
			coverage: "in_flight",
		};
	}

	const plan = ctx.kind ? getToolPlan(ctx.kind) : undefined;
	const fallbackRunnerIds = new Set(
		(plan?.groups ?? [])
			.filter(
				(group) =>
					!group.runnerIds.every((runnerId) =>
						primary.runnerIds.includes(runnerId),
					),
			)
			.flatMap((group) => group.runnerIds)
			.filter((runnerId) => !primary.runnerIds.includes(runnerId)),
	);

	// Structural-only runners (tree-sitter, ast-grep) are not substitutes
	// for real linters — don't suppress the notice if only they ran.
	const STRUCTURAL_RUNNERS = new Set([
		"tree-sitter",
		"ast-grep-napi",
		"spellcheck",
		"fact-rules",
		"opengrep",
	]);

	// These fallback runners provide type coverage when the primary group is
	// unavailable. Keep this explicit until runner metadata owns this capability.
	const TYPE_CAPABLE_FALLBACK_RUNNERS = new Set(["mypy", "phpstan"]);
	const fallbackChecked = checkedVerdict(
		"fallback",
		runnerLatencies.filter(
			(r) =>
				fallbackRunnerIds.has(r.runnerId) &&
				!STRUCTURAL_RUNNERS.has(r.runnerId) &&
				(!plan?.capabilities.includes("types") ||
					TYPE_CAPABLE_FALLBACK_RUNNERS.has(r.runnerId)),
		),
	);
	if (fallbackChecked)
		return { verdict: fallbackChecked, coverage: "fallback" };

	// #5238 F1: the primary group is the language server alone, and it stated it
	// has nothing to check for this file (no server's matcher selects it, see
	// the lsp runner). No tool is missing and none failed, so the "unavailable"
	// notice does not apply. The file is still unchecked, so it carries an
	// unchecked verdict (#5238 N1): the all-clear line reads "not analyzed",
	// never "clean". Keyed on the lsp runner, not on the bare reason:
	// `no-files-matched` also states "a config ignored this file" (oxlint), which
	// IS an unchecked file. A denial (`disabled-by-config`) or any other skip
	// reason falls through to the notices below.
	if (
		relevant.every(
			(r) => r.runnerId === "lsp" && r.skipReason === "no-files-matched",
		)
	)
		return {
			verdict: unchecked(`not analyzed (${NO_SERVER_REASON})`),
		};
	if (
		noDiag &&
		noDiagAuxUnconfirmed.length === 0 &&
		noDiagAuxDeferred.length === 0
	) {
		return {
			verdict: unchecked(
				noDiagAnswered.length > 0
					? `not analyzed (no server checks this file); ${noDiagAnswered.join(", ")} answered`
					: "not analyzed (no server checks this file)",
			),
		};
	}

	// #6733: the user's own ignore settings excluded the file from every primary
	// that ran; the status line says so and there is no message to send.
	if (
		relevant.every(
			(r) => r.runnerId !== "lsp" && r.skipReason === "no-files-matched",
		)
	)
		return {
			verdict: unchecked(
				`not checked (${[...new Set(relevant.map((r) => `${r.runnerId}: ${SKIP_REASON_PHRASE["no-files-matched"]}`))].join("; ")})`,
			),
		};

	// #4403: no primary checked this file. When the runner knows why, the
	// status line says it; otherwise it says what the notice says.
	const cause = combinePrimaryUnavailableCauses(
		relevant.flatMap((r) => r.primaryUnavailableCause ?? []),
	);
	// `dispatch.disabledRunners` denials are skipped by the dispatch loop with
	// a stated reason; they name their own key, not the LSP's.
	const deniedRunnerIds = relevant
		.filter((r) => r.skipReason === DISABLED_BY_CONFIG_SKIP_REASON)
		.map((r) => r.runnerId);
	const deniedNote = `${deniedRunnerIds.join(", ")} disabled in config by dispatch.disabledRunners`;
	// A row that is not a tool failure: one the operator switched off (a runner
	// denial, or a primary LSP `lsp.disabledServers` turned off, with or without
	// its fallback), or one that skipped with a stated not-applicable reason
	// (nothing for it to check). The config-only wording holds only when every
	// row is one; any other row is a tool that is missing, timed out, or failed
	// (a skip that states no listed reason included), and the notice must still
	// say so rather than let the denial hide it.
	const onlySwitchedOff = relevant.every(
		(r) =>
			r.skipReason === DISABLED_BY_CONFIG_SKIP_REASON ||
			isNotApplicableSkipReason(r.skipReason) ||
			r.primaryUnavailableCause === "disabled" ||
			r.primaryUnavailableCause === "disabledFallback",
	);
	// #5258: the cause each primary runner stated when it skipped. A file whose
	// every primary row states one reads "not checked (<runner>: <cause>)"; a
	// mix with a bare skip, a timeout or a failure keeps the generic sentence
	// and adds the stated causes beside it.
	const statedRows = relevant.filter(
		(r) => r.status === "skipped" && r.skipReason !== undefined,
	);
	// One cause per runner and reason: a runner in two of the kind's groups
	// (rubocop is ruby's primary and its fallback) skips once per group.
	const causesOf = (rows: typeof relevant): string[] => [
		...new Set(
			rows.map(
				(r) =>
					`${r.runnerId}: ${SKIP_REASON_PHRASE[r.skipReason as RunnerSkipReason]}`,
			),
		),
	];
	const statedCauses = causesOf(statedRows);
	// The status line says the trust reason once, then the names.
	const lineCauses = (rows: typeof relevant): string[] => {
		const refused = rows.filter((r) => r.skipReason === "trust-refused");
		const names = [...new Set(refused.map((r) => r.runnerId))];
		if (names.length < 2) return causesOf(rows);
		return [
			...causesOf(rows.filter((r) => r.skipReason !== "trust-refused")),
			`not run for trust: ${names.join(", ")}`,
		];
	};
	const everyRowStated = statedRows.length === relevant.length;
	// Beside a bare skip the notice adds only the causes that explain the gap: a
	// runner that had nothing to check (an opt-in left off, no config) is not
	// why the file went unchecked, and listing it grew every edit's status line.
	const unexplainedCauses = causesOf(
		statedRows.filter((r) => !isNotApplicableSkipReason(r.skipReason)),
	);
	const carriedInconclusiveReason =
		inconclusiveDetails.length > 0 ? `; ${inconclusiveDetails.join("; ")}` : "";
	const unavailableReason = cause
		? `no primary language server answered (${PRIMARY_UNAVAILABLE_CAUSE[cause]})${deniedRunnerIds.length > 0 ? `; ${deniedNote}` : ""}`
		: deniedRunnerIds.length > 0
			? onlySwitchedOff
				? `not checked (${deniedNote})`
				: `not fully checked (a language tool is missing, timed out, or failed to run; ${deniedNote})`
			: everyRowStated
				? `not checked (${lineCauses(statedRows).join("; ")})`
				: `not fully checked (a language tool is missing, timed out, or failed to run${unexplainedCauses.length > 0 ? `; ${lineCauses(statedRows.filter((r) => !isNotApplicableSkipReason(r.skipReason))).join("; ")}` : ""}${carriedInconclusiveReason})`;

	const verdict = unchecked(unavailableReason);
	// #5469: no checker answered this adopted edit; keep its unanswered status
	// visible on every edit instead of hiding it behind a deduplicated notice.
	if (ctx.analysisRootMode === "adopted") {
		return { verdict: unchecked(`not analyzed (${unavailableReason})`) };
	}

	if (
		onlySwitchedOff &&
		(cause === "disabled" ||
			cause === "disabledFallback" ||
			(cause === undefined && deniedRunnerIds.length > 0))
	) {
		// #4403: the operator turned the primary off on purpose. That is not a
		// tool that is missing or failed, and it holds for every file the
		// server serves, so it gets one note per server per session, then the
		// status line alone. Round 4 (N1): the same when the primary's
		// `fallbackFor` alternate stands in and does not answer either.
		const disabledIds = [
			...new Set(relevant.flatMap((r) => r.disabledPrimaryServerIds ?? [])),
		].sort((a, b) => Number(a > b) - Number(a < b));
		const onceKeys = [
			...disabledIds.map((id) => `${sessionKey}disabled-primary:${id}`),
			...deniedRunnerIds.map((id) => `${sessionKey}disabled-runner:${id}`),
		];
		if (dedupe) {
			if (onceKeys.every((key) => coverageNoticeSeen.has(key)))
				return { verdict };
			for (const key of onceKeys) coverageNoticeSeen.add(key);
		}
		return {
			notice: {
				id: `coverage-disabled:${coverageLabel(ctx)}:${[...disabledIds, ...deniedRunnerIds].join(",")}`,
				message:
					disabledIds.length === 0
						? `Pi-lens ${coverageLabel(ctx)} analysis unconfirmed — Runner (${deniedRunnerIds.join(", ")}) is disabled in config by dispatch.disabledRunners, so no runner checks these files this session (not a clean result).`
						: deniedRunnerIds.length > 0
							? `Pi-lens ${coverageLabel(ctx)} analysis unconfirmed — Primary LSP (${disabledIds.join(", ")}) is ${SERVER_TURNED_OFF_BY} and runner (${deniedRunnerIds.join(", ")}) by dispatch.disabledRunners, so nothing checks these files this session (not a clean result).`
							: cause === "disabled"
								? `Pi-lens ${coverageLabel(ctx)} analysis unconfirmed — Primary LSP (${disabledIds.join(", ")}) is ${SERVER_TURNED_OFF_BY}, so no language server checks these files this session (not a clean result).`
								: `Pi-lens ${coverageLabel(ctx)} analysis unconfirmed — Primary LSP (${disabledIds.join(", ")}) is ${SERVER_TURNED_OFF_BY}, and its fallback did not answer, so no language server checked these files (not a clean result).`,
				filePath: ctx.filePath,
				severity: "warning",
				semantic: "warning",
				tool: "pi-lens",
			},
			verdict,
		};
	}

	// #6145: the long unavailable notice is keyed by kind and CAUSE (each
	// primary runner's id, status and stated reason, the primary cause and the
	// denied runner ids), not by file. A missing tool explains itself once per
	// session; a changed cause (another runner, another reason) is a new row.
	const causeKey = [
		cause ?? "",
		...relevant
			.map((r) =>
				[
					r.runnerId,
					r.status,
					r.skipReason ?? "",
					r.failureKind ?? "",
					r.primaryUnavailableCause ?? "",
					r.inconclusiveReason ?? "",
				].join(":"),
			)
			.sort((a, b) => Number(a > b) - Number(a < b)),
		...[...new Set(deniedRunnerIds)].sort(
			(a, b) => Number(a > b) - Number(a < b),
		),
	].join("|");
	const onceKey = `${sessionKey}${coverageIdentity(ctx)}:unavailable:${causeKey}`;
	if (dedupe) {
		if (coverageNoticeSeen.has(onceKey)) return { verdict };
		coverageNoticeSeen.add(onceKey);
	}

	return {
		notice: {
			id: `coverage-unavailable:${coverageLabel(ctx)}:${path.basename(ctx.filePath)}`,
			message:
				everyRowStated && deniedRunnerIds.length === 0
					? `Pi-lens ${coverageLabel(ctx)} analysis unavailable — ${statedCauses.join("; ")}, so this file was not checked (not a clean result).`
					: `Pi-lens ${coverageLabel(ctx)} analysis unavailable — a language tool is missing, timed out, or failed to run, or the LSP server isn't ready yet, so this file was not fully checked (not a clean result).${unexplainedCauses.length > 0 ? ` Stated: ${unexplainedCauses.join("; ")}.` : ""}${inconclusiveDetails.length > 0 ? ` Stated: ${inconclusiveDetails.join("; ")}.` : ""}${deniedRunnerIds.length > 0 ? ` Runner (${deniedRunnerIds.join(", ")}) is also disabled in config by dispatch.disabledRunners.` : ""}`,
			filePath: ctx.filePath,
			severity: "warning",
			semantic: "warning",
			tool: "pi-lens",
		},
		verdict,
	};
}

/**
 * The one wording and once-per-session latch for a refused config (#6735),
 * for an inline run and for a collect-later answer at turn end.
 */
function rejectedConfigNotice(
	sessionId: string | undefined,
	runnerId: string,
	status: string,
	rejected: RejectedConfig,
): RejectedConfigNotice {
	const key = `${sessionId ?? ""}\0config:${runnerId}:${rejected.key}`;
	const effect =
		status === "skipped"
			? "It did not check this file (not a clean result)."
			: "It ran on its default settings.";
	return {
		key,
		line: `${runnerId} rejected ${rejected.file ?? "its config"}: "${rejected.detail}". ${effect}`,
		said: () => coverageNoticeSeen.has(key),
	};
}

/** #6735: a deferred answer carries its notice to turn end. */
export function withRejectedNotice(
	ctx: DispatchContext,
	runnerId: string,
	answer: RunnerResult,
): RunnerResult {
	if (!answer.rejectedConfig) return answer;
	return {
		...answer,
		rejectedNotice: rejectedConfigNotice(
			ctx.sessionId,
			runnerId,
			answer.status,
			answer.rejectedConfig,
		),
	};
}

/** The skips said to the agent whichever other checker answered. */
const UNSAID_SKIP_REASONS = [
	"not-compiled",
	"not-tried",
	"runtime-missing",
] as const;

/** What the notice says of a runner cut off at its own time limit. */
const CUT_SHORT = "it did not finish in time";

/**
 * #6895: a scanner this session leaves out leaves the file unconfirmed on every
 * write, and is said once per session and reason.
 */
export function buildCoverageNotice(
	ctx: DispatchContext,
	runnerLatencies: RunnerLatency[],
	dedupe: boolean,
): CoverageNotice {
	const result = buildLinterCoverageNotice(ctx, runnerLatencies, dedupe);
	// No scanner runs in any session where the lsp runner did not.
	if (
		ctx.pi.getFlag("no-lsp") ||
		!runnerLatencies.some((r) => r.runnerId === "lsp")
	)
		return result;
	const skipped = skippedAuxiliaryScanners(
		(flag, filePath) => ctx.pi.getFlag(flag, filePath),
		ctx.filePath,
		ctx.fileRole,
		new Set(runnerLatencies.filter(hasUsableResult).map((r) => r.runnerId)),
	);
	if (!skipped) return result;
	const stated = `${skipped.serverIds.join(", ")} not run (${skipped.reason})`;
	const { verdict } = result;
	// widget-state reads the in-flight reason whole and a deferred one by its
	// end, so the scanners go in front and an in-flight reason stays as it is.
	let judged = result;
	if (verdict.checked) judged = { ...result, verdict: unchecked(stated) };
	else if (verdict.reason !== IN_FLIGHT_REASON)
		judged = {
			...result,
			verdict: { ...verdict, reason: `${stated}; ${verdict.reason}` },
		};
	const key = `${ctx.sessionId ?? ""}\0light:${skipped.reason}`;
	if (dedupe && coverageNoticeSeen.has(key)) return judged;
	if (dedupe) coverageNoticeSeen.add(key);
	// An explicit source=lsp check asks every scanner but an opt-in one.
	const askable = skipped.serverIds.filter(
		(id) => !isOptInAuxiliaryServerId(id),
	);
	const hint =
		askable.length > 0
			? ` To ask ${askable.join(", ")}, run the diagnostics tool once with source=lsp and this file as path.`
			: "";
	const line = `${stated}, so this file was not fully checked (not a clean result).${hint}`;
	return {
		...judged,
		notice: judged.notice
			? { ...judged.notice, message: `${judged.notice.message} ${line}` }
			: {
					id: `coverage-light:${coverageLabel(ctx)}:${path.basename(ctx.filePath)}`,
					message: `Pi-lens ${coverageLabel(ctx)} analysis unconfirmed — ${line}`,
					filePath: ctx.filePath,
					severity: "warning",
					semantic: "warning",
					tool: "pi-lens",
				},
	};
}

/**
 * #6733: a linter that did not check the file for a reason only the agent can
 * act on, whichever other checker answered. A timed-out, cut-off or paused linter is
 * said once per session and linter; a file no target compiles, or a linter with
 * no time left, once per file, and a linter whose runtime is missing once per
 * session. Any of them leaves the file unconfirmed on every write.
 */
function buildLinterCoverageNotice(
	ctx: DispatchContext,
	runnerLatencies: RunnerLatency[],
	dedupe: boolean,
): CoverageNotice {
	const result = buildRefusedCoverageNotice(ctx, runnerLatencies, dedupe);
	const unsaid: string[] = [];
	const unanswered: string[] = [];
	for (const row of runnerLatencies) {
		const timedOut =
			row.spawnTimedOut || row.skipReason === "paused-after-timeout";
		// The runner's own time ran out before its child's did, so nothing is
		// paused: a late answer may still land.
		const cutShort = !timedOut && row.failureKind === "timeout";
		const reason = timedOut
			? "paused-after-timeout"
			: cutShort
				? CUT_SHORT
				: UNSAID_SKIP_REASONS.find((r) => r === row.skipReason);
		if (!reason) continue;
		const stated = `${row.runnerId}: ${reason === CUT_SHORT ? reason : SKIP_REASON_PHRASE[reason]}`;
		unanswered.push(stated);
		// Its own notice already says the retry is pending, not that it is paused.
		if (row.withheldNotice === `${row.runnerId}: ${RETRY_PENDING_NOTE}`)
			continue;
		const perRunner = timedOut || cutShort || reason === "runtime-missing";
		const key = `${ctx.sessionId ?? ""}\0${reason}:${perRunner ? row.runnerId : ctx.filePath}`;
		if (dedupe && coverageNoticeSeen.has(key)) continue;
		if (dedupe) coverageNoticeSeen.add(key);
		// The primary notice may already state it for this runner.
		if (!result.notice?.message.includes(stated)) unsaid.push(stated);
	}
	const lines =
		unsaid.length > 0
			? [
					`${unsaid.join("; ")}. It did not check this file (not a clean result).`,
				]
			: [];
	for (const row of runnerLatencies) {
		const rejected = row.rejectedConfig;
		if (!rejected) continue;
		const notice = rejectedConfigNotice(
			ctx.sessionId,
			row.runnerId,
			row.status,
			rejected,
		);
		if (dedupe && notice.said()) continue;
		if (dedupe) coverageNoticeSeen.add(notice.key);
		lines.push(notice.line);
	}
	// Whoever else answered, the file is not clean while one of these has not
	// checked it, on the writes where the notice is no longer repeated too.
	const judged =
		unanswered.length > 0 && result.verdict.checked
			? {
					...result,
					verdict: unchecked(
						`not checked (${[...new Set(unanswered)].join("; ")})`,
					),
				}
			: result;
	if (lines.length === 0) return judged;
	const line = lines.join(" ");
	return {
		...judged,
		notice: result.notice
			? { ...result.notice, message: `${result.notice.message} ${line}` }
			: {
					id: `coverage-skipped:${coverageLabel(ctx)}:${path.basename(ctx.filePath)}`,
					message: `Pi-lens ${coverageLabel(ctx)} analysis — ${line}`,
					filePath: ctx.filePath,
					severity: "warning",
					semantic: "warning",
					tool: "pi-lens",
				},
	};
}

/**
 * A check pi-lens did not start because the project is not trusted leaves the
 * file unconfirmed, whichever other checker answered it, and the notice names
 * that check. A tool that is only missing is not one.
 */
function buildRefusedCoverageNotice(
	ctx: DispatchContext,
	runnerLatencies: RunnerLatency[],
	dedupe: boolean,
): CoverageNotice {
	const refused = runnerLatencies.filter(
		(r) => r.skipReason === "trust-refused",
	);
	const primaryIds =
		primaryGroupFor(ctx.filePath, ctx.kind, !ctx.pi.getFlag("no-lsp"))
			?.runnerIds ?? [];
	const namesOf = (rows: RunnerLatency[]) =>
		[...new Set(rows.map((r) => r.runnerId))]
			.map((id) => `${id}: ${SKIP_REASON_PHRASE["trust-refused"]}`)
			.join("; ");
	const lineFor = (rows: RunnerLatency[]) =>
		`not run for trust: ${[...new Set(rows.map((r) => r.runnerId))].join(", ")}`;
	const result = primaryCoverageNotice(
		ctx,
		runnerLatencies,
		dedupe,
		namesOf(refused),
	);
	if (refused.length === 0) return result;
	const { verdict } = result;
	// widget-state reads the in-flight reason whole, so it takes the notice.
	if (!verdict.checked && verdict.reason !== IN_FLIGHT_REASON) {
		// A refused primary runner is already among the primary group's causes,
		// unless the answer names only the scanners that were silent.
		const rest = refused.filter(
			(r) => result.scanners || !primaryIds.includes(r.runnerId),
		);
		const others = namesOf(rest);
		if (!others) return result;
		return {
			...result,
			verdict: { ...verdict, reason: `${verdict.reason}; ${lineFor(rest)}` },
			...(result.scanners && {
				scanners: { ...result.scanners, otherReason: lineFor(rest) },
			}),
			...(result.notice && {
				notice: {
					...result.notice,
					message: `${result.notice.message} Not run: ${others}.`,
				},
			}),
		};
	}
	const names = namesOf(refused);
	const partial = verdict.checked
		? { ...result, verdict: unchecked(lineFor(refused)) }
		: result;
	const onceKey = `${ctx.sessionId ?? ""}\0${coverageIdentity(ctx)}:refused:${names}`;
	if (dedupe) {
		if (coverageNoticeSeen.has(onceKey)) return partial;
		coverageNoticeSeen.add(onceKey);
	}
	return {
		...partial,
		notice: {
			id: `coverage-refused:${coverageLabel(ctx)}:${path.basename(ctx.filePath)}`,
			message: `Pi-lens ${coverageLabel(ctx)} analysis unconfirmed — ${names}, so this file was not fully checked (not a clean result).`,
			filePath: ctx.filePath,
			severity: "warning",
			semantic: "warning",
			tool: "pi-lens",
		},
	};
}
