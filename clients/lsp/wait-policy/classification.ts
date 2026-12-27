/**
 * Incumbent LSP wait-tier policy for attached sessions (#822).
 *
 * This policy is applied by the incumbent process on behalf of attached
 * sessions. Keep it free of session-local state: no imports from
 * runtime-session, runtime-turn, or warm-attach.
 */

import { getServersForFileWithConfig } from "../config.js";
import { isAuxiliary } from "../server-traits.js";
import type { LSPService } from "../index.js";
import { getStrategy } from "./strategies.js";
import type { LSPCapabilitySnapshot } from "./capability-snapshot.js";
import {
	noDiagnosticsDeclarationFor,
	type DeviationBearer,
} from "../spec-contract.js";

export type CascadeWaitTier =
	| "pull-capable"
	| "tier3-silent"
	| "diagnostics-unsupported"
	| "waits";

/** The one read of a server definition's measured no-diagnostics declaration (#6175). */
export function declaresNoDiagnostics(
	server: DeviationBearer | undefined,
): boolean {
	return noDiagnosticsDeclarationFor(server) !== undefined;
}

type NegotiatedDiagnostics = {
	workspaceDiagnosticsSupport?: { mode?: string } | undefined;
	diagnosticsPublished?: boolean | undefined;
	rawCapabilityKeys?: readonly string[] | undefined;
};

/**
 * #6175: does this server report no diagnostics? Negotiated capability first
 * (a pull provider or any observed publish means it does report), the measured
 * server-definition declaration second. A user's own server entry for the same
 * id carries no declaration, and one that negotiates pull or publishes is kept.
 */
export function serverReportsNoDiagnostics(
	server: DeviationBearer | undefined,
	capabilities: NegotiatedDiagnostics | undefined,
): boolean {
	if (!declaresNoDiagnostics(server)) return false;
	if (!capabilities) return false;
	if (capabilities.workspaceDiagnosticsSupport?.mode === "pull") return false;
	if (capabilities.rawCapabilityKeys?.includes("diagnosticProvider") === true)
		return false;
	if (capabilities.diagnosticsPublished === true) return false;
	return true;
}

/**
 * Classify a SINGLE server (by id, given its live capability snapshot — or
 * `undefined` when none exists yet) as cascade-lane Tier-3 (push-only,
 * silent-on-clean) or not. This is the per-server primitive both
 * `classifyCascadeWaitTier` (file's PRIMARY server only, the cascade lane's
 * original use) and #814's capability-aware AGGREGATE wait (`touchFile`'s
 * `clientScope: "all"` path, `clients/lsp/index.ts`) share — one
 * classification rule, not two copies that could drift. Ambiguous or missing
 * capability data is always `"waits"` (today's behavior) — this function must
 * never be the reason a real answer gets missed.
 */
export function classifyServerWaitTier(
	serverId: string,
	snapshot: LSPCapabilitySnapshot | undefined,
): CascadeWaitTier {
	if (!snapshot) return "waits"; // no live snapshot yet — fail-safe
	const {
		workspaceDiagnosticsSupport,
		customServer,
		diagnosticsUnsupported,
		diagnosticsPublished,
		noDiagnosticsDeclared,
		rawCapabilityKeys,
		launchVariant,
	} = snapshot;

	const mode = workspaceDiagnosticsSupport?.mode;
	if (mode === "pull") return "pull-capable";
	if (
		customServer === true &&
		mode === "push-only" &&
		diagnosticsUnsupported === true &&
		diagnosticsPublished !== true
	) {
		return "diagnostics-unsupported";
	}
	if (mode !== "push-only") return "waits";
	if (
		noDiagnosticsDeclared === true &&
		diagnosticsPublished !== true &&
		rawCapabilityKeys?.includes("diagnosticProvider") !== true
	) {
		return "diagnostics-unsupported";
	}

	const strategy = getStrategy(serverId, launchVariant);
	if (strategy.silentOnClean !== true) return "waits"; // 2*/unknown push-only

	// #524/#529/#541/#558/#5348: `silentOnClean` on a server-id-keyed strategy is
	// only proven against the variant it was actually measured against.
	// "typescript" today means either classic typescript-language-server
	// (confirmed silent-on-clean) or TS7's native `tsc --lsp --stdio`. A
	// native-ts7 snapshot must NOT inherit the classic verdict: fall through to
	// "waits", the same ambiguous/fail-safe path an unmarked or non-push-only
	// server already takes. (Native TS7 7.0.2 is a pull server and returned at
	// the mode check above; this guard covers a push-only build, see
	// `silentOnClean` in strategies.ts.) `launchVariant === "classic"` or
	// absent (older snapshots that predate the marker) keeps today's tier-3
	// behavior exactly.
	if (launchVariant === "native-ts7") return "waits";

	return "tier3-silent";
}

/**
 * Resolve `filePath`'s PRIMARY (non-auxiliary) server id and its live
 * capability snapshot, or `undefined` when the file has no primary server
 * configured. The single place that decides what "this file's server" means
 * for wait-policy purposes — shared by {@link classifyCascadeWaitTier} and the
 * cascade-lane wrapper in `clients/lsp/cascade-tier.ts`, which needs the same
 * id/snapshot pair to apply its one cascade-only override.
 */
export function resolvePrimaryServerForWaitPolicy(
	filePath: string,
	snapshots: Awaited<ReturnType<LSPService["getCapabilitySnapshots"]>>,
):
	| { serverId: string; snapshot: LSPCapabilitySnapshot | undefined }
	| undefined {
	const servers = getServersForFileWithConfig(filePath).filter(
		(s) => !isAuxiliary(s),
	);
	const primary = servers[0];
	if (!primary) return undefined;
	return {
		serverId: primary.id,
		snapshot: snapshots.find((s) => s.serverId === primary.id),
	};
}

/**
 * Classify whether `filePath`'s PRIMARY language server is a cascade-lane
 * Tier-3 (push-only, silent-on-clean) server. Ambiguous or missing capability
 * data is always `"waits"` (today's behavior) — this function must never be
 * the reason a real answer gets missed. Thin wrapper over
 * `classifyServerWaitTier` — resolves the file's primary server id/snapshot,
 * then defers to the shared per-server rule.
 */
export function classifyCascadeWaitTier(
	lspService: Pick<LSPService, "getCapabilitySnapshots">,
	filePath: string,
	snapshots: Awaited<ReturnType<LSPService["getCapabilitySnapshots"]>>,
): CascadeWaitTier {
	void lspService; // kept in the signature for call-site clarity/typing only
	const primary = resolvePrimaryServerForWaitPolicy(filePath, snapshots);
	if (!primary) return "waits";
	return classifyServerWaitTier(primary.serverId, primary.snapshot);
}

/** One still-outstanding primary whose wait lapsed with no publish. */
export interface SilentServer {
	/** Its gate classified it `tier3-silent` for this touch (push-only, `silentOnClean`). */
	tier3Silent: boolean;
	/**
	 * The client was running before this touch, or the touch collects no
	 * diagnostics. A client the touch started pays its handshake before it reads
	 * the document (cold spawn then didOpen: p50 2.07 s, 8 of 8 over a 1500 ms
	 * budget), so its silence may be a finding queued behind `initialize`. A
	 * touch that collects nothing reads no file clean; its verdict proves only
	 * that the server answers. #6161: a client whose spawn an earlier touch
	 * started and this touch joined also counts as held, but only on a
	 * strategy row carrying a measured `silentQuietWindowMs` — its
	 * post-initialize publish latency is the measured warm one, so the cold
	 * start is not charged to this touch's silence.
	 */
	heldBeforeTouch: boolean;
	/** Its capability snapshot offers a method the liveness probe can send. */
	probeable: boolean;
	/**
	 * The client's own record (`LSPClient.hasUnwithdrawnPushFindings`). Only
	 * `false` is "nothing to withdraw"; `true` or unknown refuses.
	 */
	unwithdrawn: () => boolean | undefined;
	/** One bounded liveness round trip; `false` for a wedged or probe-less server. */
	ping: () => Promise<boolean>;
	/** Records the check that refused this server's silence (#6061 r2 F3). */
	refused: (check: SilenceCheck) => void;
}

/** The check that kept a server's silence from reading clean. */
export type SilenceCheck =
	| "tier"
	| "held"
	| "unwithdrawn"
	| "liveness"
	| "probeable";

/**
 * True when the silence of these still-outstanding primaries may read clean.
 * The one answer for every clean-confirm gate in `LSPService.touchFile` (#799
 * primary, #814 all, #5775 with-auxiliary); each gate passes a non-empty set.
 *
 * A silent-on-clean server (marksman, lua-language-server) publishes only when
 * a document's diagnostic set CHANGES, the dirty set included (measured, #6055),
 * so its silence means "unchanged". It reads clean only when the client's own
 * record holds no finding the server has not withdrawn, the client was running
 * before the touch, and the server answers a round trip after the window. The
 * record is read again after the probe: the probe's await is a window in which
 * the server can publish the finding the record would then name.
 *
 * Each refused server reports the first check it failed through `refused`.
 */
export async function judgeSilence(
	servers: readonly SilentServer[],
): Promise<boolean> {
	const refuse = (checks: readonly (SilenceCheck | undefined)[]): boolean => {
		checks.forEach((check, index) => {
			if (check !== undefined) servers[index]?.refused(check);
		});
		return checks.some((check) => check !== undefined);
	};
	const beforeProbe = servers.map((server): SilenceCheck | undefined => {
		if (!server.tier3Silent) return "tier";
		if (!server.heldBeforeTouch) return "held";
		return server.unwithdrawn() === false ? undefined : "unwithdrawn";
	});
	if (refuse(beforeProbe)) return false;
	// The probe runs even for an unprobeable server, so the client's own
	// `lsp-liveness-probe-unsupported` record is still written.
	const liveness = await Promise.all(servers.map((server) => server.ping()));
	const afterProbe = servers.map((server, index): SilenceCheck | undefined => {
		if (!liveness[index]) return "liveness";
		if (!server.probeable) return "probeable";
		return server.unwithdrawn() === false ? undefined : "unwithdrawn";
	});
	return !refuse(afterProbe);
}
