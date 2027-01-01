/**
 * #6175: a server's own wait. Process-neutral like its neighbours (#822).
 */

import { MAX_TIMER_DELAY_MS, positiveIntEnv } from "../../env-utils.js";
import type { LspLaunchVariant } from "../server-traits.js";
import { getStrategy } from "./strategies.js";

/**
 * The user's `PI_LENS_LSP_DIAGNOSTICS_MAX_WAIT_MS` override, read at call time
 * so a changed environment stays live. Undefined when unset or not positive.
 */
export function readEnvDiagnosticsWaitMs(): number | undefined {
	return positiveIntEnv(
		"PI_LENS_LSP_DIAGNOSTICS_MAX_WAIT_MS",
		undefined,
		MAX_TIMER_DELAY_MS,
	);
}

/**
 * #6175: what is left of a server's own wait since it was last told something:
 * the user's override, else the server's row, never more than the caller's
 * limit. How late a server publishes is a fact about it, not about who asks.
 * `toldAtMs` undefined counts from now; `Infinity` (a write not landed) leaves
 * the whole limit.
 */
export function serverWaitLeftMs(
	server: {
		readonly serverId: string;
		readonly launchVariant?: LspLaunchVariant | undefined;
	},
	toldAtMs: number | undefined,
	limitMs: number,
): number {
	const ownMs = Math.min(
		limitMs,
		readEnvDiagnosticsWaitMs() ??
			getStrategy(server.serverId, server.launchVariant).aggregateWaitMs,
	);
	const now = Date.now();
	return Math.min(limitMs, Math.max(0, (toldAtMs ?? now) + ownMs - now));
}
