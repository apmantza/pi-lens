import { MAX_TIMER_DELAY_MS, positiveIntEnv } from "../../env-utils.js";
import type { LspLaunchVariant } from "../server-traits.js";
import { getStrategy } from "./strategies.js";

/** The user's wait override, read per call. */
export function readEnvDiagnosticsWaitMs(): number | undefined {
	return positiveIntEnv(
		"PI_LENS_LSP_DIAGNOSTICS_MAX_WAIT_MS",
		undefined,
		MAX_TIMER_DELAY_MS,
	);
}

/**
 * #6175: what is left of a server's own wait (override, else its row) since it
 * was last told something, never over the caller's limit. `Infinity` (a write
 * not landed) leaves the whole limit.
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
