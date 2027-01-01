/**
 * Why a file has no confirmed language-server answer, in words. Both
 * diagnostics tools name the cause through this module, so one cause reads the
 * same on each surface (refs #6758).
 */

import type { LSPWorkspaceUnconfirmedReason } from "../clients/lsp/capabilities.js";
import {
	PRIMARY_UNAVAILABLE_CAUSE,
	serverLacksNode,
} from "../clients/lsp/diagnostic-binding.js";
import {
	describeRootFallback,
	type LspRootFallback,
} from "../clients/lsp/server.js";
import { getLspLaunchNotFound } from "../clients/lsp/server-launch.js";

/** #4535: the reason a file `lookBeforeAnswer` could not vouch for names. */
export const STALE_RISK_REASON =
	"a file it reads may have been changed by another program, and the project is too large to check for that (or the check failed)";

/** The fields of a workspace result that say why it is unconfirmed. */
type UnconfirmedResult = {
	error?: string;
	rootFallback?: LspRootFallback;
	unconfirmedReason?: LSPWorkspaceUnconfirmedReason;
	primaryNoDiagnostics?: true;
};

// #1618: sentence form used when exactly one reason accounts for every
// unconfirmed file — mirrors the pre-#1618 two-case ternary's phrasing so
// existing single-reason callers see unchanged text.
type UnconfirmedDisplayReason =
	| Exclude<LSPWorkspaceUnconfirmedReason, "no_project_root">
	| "no-diagnostics";

const UNCONFIRMED_REASON_SENTENCE: Record<UnconfirmedDisplayReason, string> = {
	budget: "check didn't complete within budget",
	inconclusive:
		"check was inconclusive (notify-write or diagnostics wait timed out)",
	coverage_gap: "an auxiliary scanner coverage gap",
	service_destroyed: "the LSP service was reset mid-sweep",
	error: "check errored",
	// #1618 review round 2: the LSP layer considered this touch CONFIRMED —
	// the file's content changed under it (stale binding), which is a
	// completely different failure from a timeout. Must never collapse into
	// "within budget", the exact string this PR exists to stop misrendering.
	binding_mismatch: "the file changed on disk since this result was computed",
	// #6637: same wording as lsp_diagnostics' own mayBeStale answer.
	stale_risk: STALE_RISK_REASON,
	// #2052: no server was asked. Say WHY and say it is permanent for this
	// path, so the reader does not read an empty result as "clean" or retry it.
	outside_project_root:
		"the file is outside every initialized session project root, so no language server was asked",
	// #4403: the per-file note's wording, one sentence per cause.
	primary_unavailable: `no primary language server answered (${PRIMARY_UNAVAILABLE_CAUSE.unstarted})`,
	primary_no_node: `no primary language server answered (${PRIMARY_UNAVAILABLE_CAUSE.noNode})`,
	primary_trust_refused: `no primary language server answered (${PRIMARY_UNAVAILABLE_CAUSE.trustRefused})`,
	primary_trust_mixed: `no primary language server answered (${PRIMARY_UNAVAILABLE_CAUSE.eitherTrust})`,
	primary_disabled: `no primary language server answered (${PRIMARY_UNAVAILABLE_CAUSE.disabled})`,
	primary_disabled_fallback: `no primary language server answered (${PRIMARY_UNAVAILABLE_CAUSE.disabledFallback})`,
	// #6083: the touch completed, but the primary published no diagnostics
	// for this file — a custom server with no pull provider that has not
	// published yet. Not a timeout, and not a clean result.
	primary_no_diagnostics:
		"the primary language server has not published diagnostics for this file (a custom server with no pull provider publishes none yet, or it gives no diagnostics)",
	// #6175: the server declares it reports no diagnostics. Permanent for this
	// file, so the note must not advise a rerun.
	"no-diagnostics":
		"no server checks this file (the server reports no diagnostics)",
};

// Short per-reason label used only when MORE than one reason is present, so
// the note can still say "N timed out, M errored" instead of collapsing to
// one sentence that can't carry two counts.
const UNCONFIRMED_REASON_COUNT_LABEL: Record<UnconfirmedDisplayReason, string> =
	{
		budget: "timed out",
		inconclusive: "inconclusive",
		coverage_gap: "coverage gap",
		service_destroyed: "service reset mid-sweep",
		error: "errored",
		binding_mismatch: "stale binding",
		stale_risk: "incomplete look for another program's changes",
		outside_project_root: "outside project root",
		primary_unavailable: "no primary started",
		primary_no_node: "no primary, Node.js missing",
		primary_trust_refused: "primary refused, project not trusted",
		primary_trust_mixed: "primary refused (project not trusted) or not started",
		primary_disabled: "primary disabled in config",
		primary_disabled_fallback: "primary disabled, fallback did not answer",
		primary_no_diagnostics: "primary published no diagnostics",
		"no-diagnostics": "no server checks the file",
	};

/**
 * #1618: a result predating the `unconfirmedReason` field (a legacy/test
 * double, or `LSPWorkspaceDiagnosticResult`'s own pre-#1618 shape) is
 * classified from its OTHER fields exactly the way the dead
 * `unconfirmedErrored = length - unconfirmedTimedOut` subtraction meant to,
 * before that subtraction was structurally always 0 (the sweep's catch
 * block sets both `error` and `timedOut`, so `unconfirmedErrored` never had
 * a way to become nonzero). An explicit `result.error` now wins even when
 * `unconfirmedReason` is absent, so an errored file is never rendered as
 * "within budget".
 *
 * #1618 review round 2: `mismatched` MUST be checked first. A binding
 * mismatch is discovered HERE, after the sweep already returned the result
 * as confirmed (`!timedOut`, no `.error`, no `.unconfirmedReason`) — the
 * `?? "budget"` fallback below would otherwise silently claim a
 * stale-binding file as "within budget", the exact string this PR exists to
 * stop misrendering.
 */
function classifyUnconfirmedReason(
	result: UnconfirmedResult,
	mismatched: WeakSet<UnconfirmedResult>,
): UnconfirmedDisplayReason {
	if (mismatched.has(result)) return "binding_mismatch";
	if (result.primaryNoDiagnostics === true) return "no-diagnostics";
	// `no_project_root` always carries `rootFallback`, read by the caller.
	return (
		(result.unconfirmedReason as UnconfirmedDisplayReason | undefined) ??
		(result.error ? "error" : "budget")
	);
}

/**
 * #1618: replaces the `unconfirmedTimedOut`/`unconfirmedErrored` dead
 * subtraction with a real per-reason tally read off each result's own
 * `unconfirmedReason` (falling back to `classifyUnconfirmedReason` for a
 * legacy result that predates the field). `mismatched` is threaded through
 * so a stale-binding file is never counted under a fallback reason it
 * doesn't have (review round 2).
 */
export function tallyUnconfirmedReasons(
	results: readonly UnconfirmedResult[],
	mismatched: WeakSet<UnconfirmedResult>,
): Map<string, number> {
	const tally = new Map<string, number>();
	for (const result of results) {
		// The root verdict is worded per server, by lsp_diagnostics' own sentence.
		const reason = result.rootFallback
			? describeRootFallback(result.rootFallback)
			: classifyUnconfirmedReason(result, mismatched);
		tally.set(reason, (tally.get(reason) ?? 0) + 1);
	}
	return tally;
}

/** Render `tallyUnconfirmedReasons`' output as the clause inside the
 *  "unconfirmed (...)" note — a single sentence when one reason accounts for
 *  everything, else a comma-joined "N label" breakdown. */
export function formatUnconfirmedReasonClause(
	tally: Map<string, number>,
): string {
	// A key that is no reason code is already its own sentence.
	const words = (
		table: Record<UnconfirmedDisplayReason, string>,
		key: string,
	) => table[key as UnconfirmedDisplayReason] ?? key;
	const entries = [...tally.entries()].filter(([, count]) => count > 0);
	if (entries.length === 0) return "";
	if (entries.length === 1) {
		return words(UNCONFIRMED_REASON_SENTENCE, entries[0][0]);
	}
	return entries
		.map(
			([reason, count]) =>
				`${count} ${words(UNCONFIRMED_REASON_COUNT_LABEL, reason)}`,
		)
		.join(", ");
}

/** What to do about the unconfirmed files of a `mode=full` sweep. */
export function retryAdvice(
	results: readonly (UnconfirmedResult & {
		unconfirmedServerIds?: string[];
	})[],
	tally: Map<string, number>,
): string {
	// #6758: a re-run cannot give a server a project, unless the lookup itself failed.
	if (
		results.every(
			({ rootFallback }) => rootFallback && rootFallback.cause !== "failed",
		)
	)
		return "; check these files from inside their project";
	// #4403 round 4 (N3): a retry cannot change a denial, so a sweep whose
	// every unconfirmed file is a disabled primary does not suggest one.
	// #6098: nor can it change a project-trust refusal.
	// #6175: an unconfirmed auxiliary beside a no-diagnostics primary can still
	// answer on a retry, so its gap keeps the rerun advice.
	const needsAuxiliaryRerun = results.some(
		(result) =>
			result.primaryNoDiagnostics === true &&
			(result.unconfirmedServerIds?.length ?? 0) > 0,
	);
	return !needsAuxiliaryRerun &&
		[...tally.keys()].every(
			(reason) =>
				reason === "primary_disabled" ||
				reason === "primary_trust_refused" ||
				reason === "no-diagnostics",
		)
		? ""
		: "; re-run mode=full to retry them";
}

/**
 * #6051: the launch outcome of a primary whose every candidate path came back
 * `tool-not-found`. The binary is what is missing, so no sentence about a
 * project root may stand in for it.
 */
function describeLaunchNotFound(
	serverId: string | undefined,
): string | undefined {
	const outcome =
		serverId === undefined ? undefined : getLspLaunchNotFound(serverId);
	// Without Node the binary is beside the point: the cause says Node.
	return outcome === undefined || serverLacksNode(serverId as string)
		? undefined
		: `${outcome.serverName} was not found at any launch path (tried: ${outcome.tried.join(", ")}); install it or put it on PATH`;
}

/**
 * #4806, #6051: the durable cause named beside "no primary answered". A launch
 * that found no binary wins over the root verdict: the root sentence stays for
 * a server that never ran at all (declined at a project-less root, #4806).
 */
export function describeUnavailableReason(
	serverId: string | undefined,
	rootFallback: LspRootFallback | undefined,
): string | undefined {
	return (
		describeLaunchNotFound(serverId) ??
		(rootFallback && describeRootFallback(rootFallback, false))
	);
}
