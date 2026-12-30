/**
 * The one owner of what a turn end cleans up (#6225).
 *
 * `handleTurnEnd` has four ways out, and each used to carry its own
 * hand-written cleanup list. The composer now returns the exit it took and the
 * facts that exit is judged on; which step runs, and in what order, is decided
 * here. An exit cannot forget its cleanup: a `return` without a `TurnExit` does
 * not compile.
 */

import type { CacheManager, TurnStateOwner } from "../cache-manager.js";
import { settleCascadeWrites } from "../cascade-format.js";
import { retireSettledGitGuardRecord } from "../git-guard.js";
import type { RuntimeCoordinator } from "../runtime-coordinator.js";
import type { SessionScope } from "../session-scope.js";
import { updateDeliverySlot } from "../turn-end-deliveries.js";

/** The turn's edited files, and the turn-state partition that lists them. */
export interface TurnWorklist {
	cwd: string;
	/** Absolute paths. */
	files: readonly string[];
	owner: TurnStateOwner;
	sessionId: string | undefined;
}

/** How a turn end left the composer. */
export type TurnExit =
	/** No edit and nothing to tell. */
	| { kind: "read-only" }
	/** The cycle cap: the worklist is dropped without being read. */
	| { kind: "max-cycles"; worklist: TurnWorklist }
	/** The agent was told all of this message already. */
	| { kind: "duplicate"; worklist: TurnWorklist; repeatsLast: boolean }
	| {
			kind: "end";
			worklist: TurnWorklist;
			/** The message holds a blocker. */
			blockers: boolean;
			/** It holds an advisory, a stale secret or a resolved file. */
			otherSections: boolean;
			/** A demoted finding was retired this turn. */
			findingsRetired: boolean;
			deliveryAddress: string;
	  };

/** What `settleTurn` needs of the turn end's dependencies. */
interface SettledTurn {
	runtime: RuntimeCoordinator;
	cacheManager: CacheManager;
	getFlag: (name: string) => boolean | string | undefined;
	dbg: (message: string) => void;
	sessionId?: string;
	sessionScope?: SessionScope;
	resetFormatService: () => void;
}

/** Run one turn end and clean up after the exit it took. */
export async function settleTurn<Turn extends SettledTurn>(
	turn: Turn,
	compose: (turn: Turn) => Promise<TurnExit>,
): Promise<void> {
	const { runtime, sessionScope } = turn;
	const turnIndex = runtime.turnIndex;
	const exit = await compose(turn);
	settleExit(turn, turnIndex, exit);
	if (exit.kind !== "read-only") {
		// #6226: this turn's own session's fixed marks. One coordinator serves
		// concurrent sessions, and a secondary's turn end used to drop the
		// primary's marks, so its next edit of the same file re-ran the autofix.
		// A turn end with no session scope (the MCP route) clears every mark.
		if (sessionScope) runtime.fixedThisTurn.clear(sessionScope.scopeId);
		else runtime.fixedThisTurn.clearAll();
	}
	turn.resetFormatService();
}

function settleExit(
	turn: SettledTurn,
	turnIndex: number,
	exit: TurnExit,
): void {
	const { runtime, cacheManager, sessionId } = turn;
	if (exit.kind === "read-only") return;
	const { worklist } = exit;

	// The other exits that drop the worklist settled its writes when they
	// merged the cascade runs; the cycle cap leaves before that.
	if (exit.kind === "max-cycles")
		settleCascadeWrites(worklist.files, Date.now());

	// A live blocker keeps the worklist, so the cycle cap can count the turns
	// spent on it. A repeat of the same message has nothing new to count.
	if (exit.kind !== "end" || !exit.blockers) {
		if (runtime.turnIndex === turnIndex)
			cacheManager.clearTurnState(
				worklist.cwd,
				worklist.owner,
				worklist.sessionId,
			);
		else
			turn.dbg(
				`turn_end: retaining newer turn state (dispatch=${turnIndex}, current=${runtime.turnIndex})`,
			);
	}

	// Any other section is worth delivering, or (a stale secret, #1622 review
	// M2) is the only surviving trace of a finding, so it keeps the record. The
	// reader clears it after delivery because `hasBlockers` is false.
	if (
		exit.kind === "end" &&
		!exit.blockers &&
		!exit.otherSections &&
		turn.getFlag("lens-guard") &&
		!runtime.gitGuardHasBlockers
	)
		retireSettledGitGuardRecord(runtime, cacheManager, worklist.cwd, sessionId);

	// A told warning is dropped; the cycle cap told nothing. #3613: only this
	// turn's session's records; a concurrent session drains its own.
	if (exit.kind === "end" || (exit.kind === "duplicate" && !exit.repeatsLast)) {
		runtime.clearActionableWarnings(sessionId);
		runtime.clearCodeQualityWarnings(sessionId);
	}

	// #1944: a retired finding must not survive as a suppression key. The slot's
	// `last` holds the signature that silences a repeat, so it could silence a
	// genuinely new report of content the store no longer holds.
	if (exit.kind === "end" && exit.findingsRetired)
		updateDeliverySlot(worklist.cwd, exit.deliveryAddress, {
			last: undefined,
		});
}
