/** What a host hands the turn end (`handleTurnEnd`). */

import type { CacheManager, TurnStateOwner } from "../cache-manager.js";
import type { DeadCodeClient } from "../dead-code-client.js";
import type { DependencyChecker } from "../dependency-checker.js";
import type { KnipClient } from "../knip-client.js";
import type { RuntimeCoordinator } from "../runtime-coordinator.js";
import type { SessionScope } from "../session-scope.js";
import type { TestRunnerClient } from "../test-runner-client.js";
import type { LensToolHost } from "../tool-config.js";
import type { TranscriptView } from "../transcript-delivery.js";
import type { TestRunTurn } from "./test-runs.js";

export interface TurnEndDeps {
	ctxCwd?: string;
	getFlag: (name: string, filePath?: string) => boolean | string | undefined;
	dbg: (msg: string) => void;
	runtime: RuntimeCoordinator;
	cacheManager: CacheManager;
	knipClient: KnipClient;
	deadCodeClients: DeadCodeClient[];
	depChecker: DependencyChecker;
	testRunnerClient: TestRunnerClient;
	/** Explicit owner for MCP Stop-hook calls; pi calls use runtime identity. */
	owner?: TurnStateOwner;
	resetLSPService: () => void;
	resetFormatService: () => void;
	/** Stage completed test results for the post-agent non-context surface. */
	onTestRunnerComplete?: TestRunTurn["onTestRunnerComplete"];
	/** Stable session identity from the event ctx that fired this turn_end. */
	sessionId?: string;
	/**
	 * #4154: the session scope of the activation whose turn this is: the
	 * coordinator's for the primary, its own for a concurrent secondary (which
	 * shares the coordinator). A late dead-code scan belongs to it. Absent on
	 * the MCP route and in harnesses: the coordinator's scope.
	 */
	sessionScope?: SessionScope;
	/** Abort signal from the event ctx that fired this turn_end. */
	signal?: AbortSignal;
	/** Delivery adapter whose tool names appear in agent-facing advisories. */
	host?: LensToolHost;
	/**
	 * #4943: the address the staged message is delivered to (`deliverTo`).
	 * Absent, the turn's session. The MCP host passes one constant address for
	 * every server process, so a restarted server still reads what the last one
	 * staged, while its owner id is reassigned at each session start.
	 */
	deliveryAddress?: string;
	/**
	 * #5905: what the session's transcript shows the agent. The pi host passes
	 * it: a finding is told while the transcript replays it. Absent (the MCP
	 * host, whose reply is no transcript entry), told means the last message had
	 * the same content.
	 */
	transcript?: TranscriptView;
}
