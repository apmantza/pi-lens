/** Does the cascade ask an importer again, and why? One owner for every extra
 *  send of a neighbour's unchanged document. */
import type { TouchFileResult } from "../lsp/diagnostic-binding.js";
import { touchPrimaryAnswered } from "../lsp/diagnostic-binding.js";

/**
 * - `pre-edit` (#5675): the only answer predates the edit. A push-only server
 *   republishes a dependent when its own model changes, never because it was
 *   asked, and the touch sent nothing for unchanged bytes.
 * - `held-empty` (#6704): the server said "no findings", but earlier sends
 *   overlapped, so the client cannot count that answer yet. The next send's
 *   answer counts at once.
 * - `no-answer` (#6708): a burst of re-sends can make a server drop checks it
 *   had pending (jdtls 1.63.0), so one that ran out is sent once more.
 */
export type ReaskReason = "pre-edit" | "held-empty" | "no-answer";

/** The shortest wait a second ask is worth sending for: the cold budget. */
const SECOND_ASK_FLOOR_MS = 1000;
/** Per neighbour and run, whatever the reasons. */
const MAX_ASKS = 2;

interface Neighbour {
	/** Sends the document again and waits for the answer. */
	resend: (maxWaitMs?: number) => Promise<TouchFileResult | undefined>;
	/** The answer this touch reused, when it predates the edit. */
	preEditAnswer: (
		touch: TouchFileResult,
	) => Promise<{ serverId: string; rechecks: boolean } | undefined>;
	/** Settles once every neighbour of the run finished its first round. */
	endOfFirstRound: () => Promise<void>;
	/** What is left of turn_end's settle window; 0 when the run must send no
	 *  more (a replaced session or a newer exporter write owns its own run). */
	timeLeftMs: () => number;
	budgetMs: number;
	/** Servers that answered a re-send in this run. */
	answeredResend: Set<string>;
}

export interface Reasked {
	touch: TouchFileResult | undefined;
	reasons: ReaskReason[];
	serverId?: string;
	/** How much longer the held answer would have waited (`cascade.log`). */
	heldMs?: number | undefined;
	/** The last touch is an answer about the state after the edit. */
	answered: boolean;
}

/**
 * Only a server declared to re-check unchanged bytes is asked (`rechecks`, and
 * the touch names a held answer for no other): one that publishes nothing for
 * them would lose the answer it gave with none coming.
 */
export async function askUntilAnswered(
	first: TouchFileResult | undefined,
	neighbour: Neighbour,
): Promise<Reasked> {
	const reasked: Reasked = { touch: first, reasons: [], answered: false };
	while (reasked.touch && reasked.reasons.length < MAX_ASKS) {
		const next = await reasonToAsk(reasked, reasked.touch, neighbour);
		if (!next) break;
		reasked.reasons.push(next.reason);
		reasked.serverId = next.serverId;
		reasked.heldMs = next.heldMs;
		const again = await neighbour.resend(next.maxWaitMs);
		reasked.answered =
			again !== undefined &&
			touchPrimaryAnswered(again) &&
			!(await neighbour.preEditAnswer(again));
		if (reasked.answered) neighbour.answeredResend.add(next.serverId);
		reasked.touch = again ?? first;
		if (reasked.answered || !again) break;
	}
	return reasked;
}

async function reasonToAsk(
	{ reasons, serverId }: Reasked,
	touch: TouchFileResult,
	neighbour: Neighbour,
): Promise<
	| {
			reason: ReaskReason;
			serverId: string;
			maxWaitMs?: number;
			heldMs?: number | undefined;
	  }
	| undefined
> {
	const cause = touch.inconclusiveReason ?? "diagnostics-wait";
	// Beside an unavailable primary the answer is an alternate's: a send to the
	// missing one asks no one.
	if (reasons.length === 0 && cause !== "primary-unavailable") {
		const old = await neighbour.preEditAnswer(touch);
		if (old)
			return old.rechecks
				? { reason: "pre-edit", serverId: old.serverId }
				: undefined;
	}
	// Only a wait that ran out: a stalled write asked nothing.
	if (cause !== "diagnostics-wait" || reasons.includes("held-empty"))
		return undefined;
	if (reasons.length > 0) await neighbour.endOfFirstRound();

	const leftMs = neighbour.timeLeftMs();
	if (leftMs < SECOND_ASK_FLOOR_MS) return undefined;
	const maxWaitMs = Math.min(neighbour.budgetMs, leftMs);
	const held = touchPrimaryAnswered(touch) ? undefined : touch.heldEmptyAnswer;
	if (held)
		return {
			reason: "held-empty",
			serverId: held.serverId,
			maxWaitMs,
			heldMs: held.forMs,
		};
	// A server that answered no re-send at all is silent or hung, and another
	// round would only spend the budget.
	return serverId !== undefined && neighbour.answeredResend.has(serverId)
		? { reason: "no-answer", serverId, maxWaitMs }
		: undefined;
}
