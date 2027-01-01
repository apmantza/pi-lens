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
 * #6175: what is left of a wait since the server was last told something, never
 * over the caller's limit. Only a server whose first publish is complete
 * (`seedFirstPush`) has its own wait (override, else its row); any other may
 * publish the findings after an empty set, so it keeps the caller's limit.
 * `Infinity` (a write not landed) leaves the whole limit.
 */
export function serverWaitLeftMs(
	server: {
		readonly serverId: string;
		readonly launchVariant?: LspLaunchVariant | undefined;
	},
	toldAtMs: number | undefined,
	limitMs: number,
): number {
	const strategy = getStrategy(server.serverId, server.launchVariant);
	const ownMs = strategy.seedFirstPush
		? Math.min(limitMs, readEnvDiagnosticsWaitMs() ?? strategy.aggregateWaitMs)
		: limitMs;
	const now = Date.now();
	return Math.min(limitMs, Math.max(0, (toldAtMs ?? now) + ownMs - now));
}
