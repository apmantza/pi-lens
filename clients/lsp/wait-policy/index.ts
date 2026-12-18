/**
 * Incumbent-owned LSP wait policy and capability inventory boundary (#822).
 *
 * The incumbent applies this policy when it serves attached sessions. Keep
 * this boundary process-neutral and free of session-local state: do not import
 * runtime-session, runtime-turn, or warm-attach here.
 */

export type { LSPCapabilitySnapshot } from "./capability-snapshot.js";
export {
	classifyServerWaitTier,
	resolvePrimaryServerForWaitPolicy,
	classifyCascadeWaitTier,
	judgeSilence,
} from "./classification.js";
export type {
	CascadeWaitTier,
	SilentServer,
	SilenceCheck,
} from "./classification.js";
export {
	resolveAstGrepNativeExe,
	SERVER_DIAGNOSTIC_STRATEGIES,
	OVERRIDE_STRATEGY_FIELDS,
	measuredQuietWindowMs,
	getStrategy,
} from "./strategies.js";
export type { DiagnosticStrategy } from "./strategies.js";
