/**
 * Tier-aware cascade-lane wait policy (#458, re-scope №2; #4485).
 *
 * The cascade lane (`computeCascadeForFile`'s neighbor-touch fan-out in
 * `clients/dispatch/integration.ts`) opens each neighbor against its LSP
 * client and needs an answer for it: its errors, or a confirmed clean. How it
 * gets one depends on the server's diagnostics model, read from the live
 * capability snapshot (`workspaceDiagnosticsSupport.mode`, cached at
 * `initialize`) and the `silentOnClean` marker on the server's
 * `DiagnosticStrategy` (`wait-policy/strategies.ts`), never from a hardcoded
 * server list. A server with no live snapshot yet, or whose mode is not
 * `push-only`, or that is not marked `silentOnClean`, keeps the full in-lane
 * wait. Fail-safe is always "wait like before".
 *
 * - `command-pull` (#4485): a `silentOnClean` push-only server can still be
 *   asked. A server that `canAskTsserver` admits advertises
 *   `typescript.tsserverRequest`, and the in-lane touch's #707 sync confirm
 *   (`clients/lsp/index.ts`) uses it to get tsserver's verdict in ~320 ms.
 *   The cascade sends these neighbors down the normal waiting touch.
 * - `tier3-silent` without the command (marksman, a classic TS build that
 *   does not advertise it) and `collect-later` (native TS7 on a push-only
 *   snapshot): the cascade touches without collecting and waits up to
 *   `SILENT_PUSH_WAIT_MS` for a publish newer than the touch
 *   (integration.ts). A publish answers the neighbor; silence leaves it
 *   unconfirmed, which the run carries and turn_end names. Silence is never
 *   read as clean (the #240 doctrine).
 *
 * The answer of every neighbor the cascade could not confirm stays owed in the
 * one late-answer store (`pending-aux-coverage.ts`, `oweDependentAnswer`,
 * #6745), whatever the tier.
 *
 * Native TS7 is the cascade-only exception. Its publication does not settle
 * inside the cold-snapshot budget, so the cascade classifies it as
 * `collect-later`, and the shared server policy remains `waits`, so
 * main-lane behavior does not change. It is never `tier3-silent`: for that
 * tier `touchFile`'s silent-confirm gate reads a lapsed wait as clean (the
 * cascade lane itself leaves silence unconfirmed), and nothing shows that a
 * push-only TS7 build publishes a file's errors inside the budget. Native TS7
 * 7.0.2 is a pull server (#5348), so this path serves a push-only snapshot
 * only. `scripts/probe-clean-signal.mjs` reports a silent native launch as a
 * drift finding for a human to decide.
 */

import { incrementDegradationCount } from "../degradation-ledger.js";
import type { LSPService } from "./index.js";
import {
	answersUnchangedResend,
	isTsgoLaunchVariant,
	serverTraits,
} from "./server-traits.js";
import { canAskTsserver } from "./tsserver-sync.js";

import {
	classifyCascadeWaitTier as classifySharedCascadeWaitTier,
	classifyServerWaitTier,
	resolvePrimaryServerForWaitPolicy,
	type CascadeWaitTier as SharedCascadeWaitTier,
} from "./wait-policy/classification.js";

export { classifyServerWaitTier };
// The observed-latency half of the collect-later policy is shared with CLI
// runners. Keep this module as the LSP-facing export seam without duplicating
// the state machine in the cascade classifier.
export {
	classifyObservedRunner,
	observeRunnerLatency,
	resetObservedRunnerLatency,
	type CollectLaterTier,
} from "../dispatch/collect-later-tier.js";

/** Cascade-only extension of the shared wait policy. Native TS7 keeps the
 * shared `waits` policy everywhere else, but cascade waits for its publish
 * on the silent-push path. `command-pull` is a `tier3-silent` server the
 * cascade can still ask (#4485). */
export type CascadeWaitTier =
	| SharedCascadeWaitTier
	| "collect-later"
	| "command-pull";

/**
 * The cascade lane's wait tier for `filePath`. DELEGATES to the shared
 * `wait-policy/classification.ts` rule — this wrapper adds two cascade-only
 * overrides on top of it (native TS7's push-only snapshot → `collect-later`;
 * a `tier3-silent` server that `canAskTsserver` admits →
 * `command-pull`, #4485) and never re-implements the classification itself.
 *
 * #1444 coverage tradeoff: the silent-push touch these tiers select is
 * `clientScope: "primary"`, and the tier itself is decided from the serving
 * language server alone, so an auxiliary server configured for those
 * files is not touched in-lane for them (its findings arrive via the next
 * per-edit dispatch). `command-pull` takes the waiting touch, which is
 * `clientScope: "primary"` as well (#1720).
 */
export function classifyCascadeWaitTier(
	lspService: Pick<LSPService, "getCapabilitySnapshots">,
	filePath: string,
	snapshots: Awaited<ReturnType<LSPService["getCapabilitySnapshots"]>>,
): CascadeWaitTier {
	const primary = resolvePrimaryServerForWaitPolicy(filePath, snapshots);
	if (
		primary?.serverId === "typescript" &&
		isTsgoLaunchVariant(primary.snapshot?.launchVariant) &&
		primary.snapshot?.workspaceDiagnosticsSupport?.mode === "push-only"
	) {
		return "collect-later";
	}
	const shared = classifySharedCascadeWaitTier(lspService, filePath, snapshots);
	// #4485: the #707 sync confirm's own question (`canAskTsserver`).
	const facts = primary?.snapshot;
	if (
		shared === "tier3-silent" &&
		canAskTsserver(facts?.advertisedCommands, facts?.launchVariant)
	) {
		return "command-pull";
	}
	return shared;
}

/**
 * #6708: can the language server serving `filePath` be asked again about it?
 * Its id when it can, by its declared `resendRecheck` (the same bytes sent
 * again get an answer), a diagnostic pull, or the tsserver command pull. Never
 * by server name. A capability read that fails reads as "cannot", which keeps
 * the #6500 rule, and is counted.
 */
export async function serverCanBeAskedAgain(
	lspService: Pick<LSPService, "getCapabilitySnapshots">,
	filePath: string,
): Promise<string | undefined> {
	try {
		const snapshots = await lspService.getCapabilitySnapshots(filePath);
		const serving = resolvePrimaryServerForWaitPolicy(filePath, snapshots);
		if (!serving) return undefined;
		const facts = serving.snapshot;
		const mode = facts?.workspaceDiagnosticsSupport?.mode;
		return answersUnchangedResend(serverTraits(serving.server).resendRecheck) ||
			mode === "pull" ||
			(mode === "push-only" &&
				canAskTsserver(facts?.advertisedCommands, facts?.launchVariant))
			? serving.serverId
			: undefined;
	} catch (err) {
		const first = resolvePrimaryServerForWaitPolicy(filePath, []);
		incrementDegradationCount({
			kind: "cascade-pre-edit-answer",
			subject: `${first?.serverId ?? "no-language-server"}:capability-read`,
			reason: `capability read failed, so the server was taken as one that cannot be asked again: ${err}`,
		});
		return undefined;
	}
}

// --- Kill switch (lazy, memoized — house style per clients/runtime-config.ts /
// clients/quiet-window.ts's isQuietWindowEnabled) ---

let _enabledCache: boolean | undefined;

/** `PI_LENS_TIER_AWARE_CASCADE=0` disables the whole feature: every cascade
 * touch waits in-lane exactly as it did before #458. */
export function isTierAwareCascadeEnabled(): boolean {
	if (_enabledCache !== undefined) return _enabledCache;
	_enabledCache = process.env.PI_LENS_TIER_AWARE_CASCADE !== "0";
	return _enabledCache;
}

/** Test-only: clear the memoized kill-switch read. */
export function _resetTierAwareCascadeEnabledForTests(): void {
	_enabledCache = undefined;
}
