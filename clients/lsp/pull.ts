/**
 * One server's pull requests (#6758): what was asked, how each ended, and
 * whether a reply is still about the bytes it was asked on. This module owns
 * the request and its end; `diagnostic-evidence.ts` owns the stored answer and
 * what it proves.
 */
import { emitBounded } from "../bounded-telemetry.js";
import type { DegradationKind } from "../degradation-ledger.js";
import { isCancellationError } from "./request-timeout-error.js";

/** #1713/#6162: every late reply leaves one record, counted per source. */
export function recordLatePullAnswer(args: {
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
export function isPullTimeoutError(err: unknown, timeoutMs: number): boolean {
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
export function recordPullTimeoutTelemetry(args: {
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
export function recordLatePullRejection(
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
