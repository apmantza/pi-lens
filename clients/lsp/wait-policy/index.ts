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
	classifyCascadeWaitTier,
	judgeSilence,
} from "./classification.js";
export type { SilentServer } from "./classification.js";
export {
	resolveAstGrepNativeExe,
	measuredQuietWindowMs,
	getStrategy,
} from "./strategies.js";
