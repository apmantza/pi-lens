/**
 * Delivery holds for the turn-end composer (#3813).
 *
 * A producer that marks something delivered (a latch, a drained queue, a
 * "retired after this delivery" record, a delivery counter) must not do it for
 * text `capTurnEndMessage` cuts. `handleTurnEnd` composes first and caps
 * last, so the producer cannot know at compose time; it registers a hold on
 * the part it produced, and the composer settles every hold once, after the
 * cap, against what the message actually kept.
 *
 * A hold carries one of three shapes, never all needed:
 *
 * - peek-then-commit: the producer left its state alone at compose time and
 *   `onDelivered` commits it (the past-EOF retirement, the dependency-drift
 *   count). A cut part commits nothing, so the state is still pending.
 * - drain-then-restore: the producer's state is already drained (a cascade
 *   run, a settled runner result, an auxiliary pair) and `onHeld` puts it
 *   back for the next turn.
 *
 * - park-then-recheck: the producer has no queue (knip, dead-code and
 *   call-graph impact derive their items from a scan baseline or the edited
 *   files, both gone by the next turn). `onHeld` parks the items the part
 *   showed on the coordinator; the lane's next successful run takes them and
 *   offers each once more, only while that run still reports it
 *   (`stillReportedParked`, #3901). `canHold`/`onDropped` end the chain: a part
 *   showing only re-offers is not held again.
 *
 * Reach rule, per part: the part is reached when it lies whole inside the kept
 * prefix, or when it LEADS the message and could not fit the cap even alone
 * (holding it would pin it forever, so its first delivery from the start is
 * its delivery). Anything else is held: a part the cap cut away, one that fits
 * alone yet was cut part-way, and an oversized part trailing others, of which
 * a sliver may show (#3813 review r1 F2).
 */

export interface DeliveryHold {
	/** The tier-array entry the hold rides on, as pushed (before any label). */
	part: string;
	/** The whole part reached the message: commit the producer's state. */
	onDelivered?: () => void;
	/** The cap cut the part: put the producer's state back. */
	onHeld?: () => void;
	/**
	 * False when the producer cannot keep the part for the next turn (a
	 * part showing only re-offers). Asked once, before the message is final, so a
	 * dropped part is neither promised in the marker nor counted as held.
	 */
	canHold?: () => boolean;
	/** The cap cut the part and `canHold` said no: record the loss. */
	onDropped?: () => void;
	/**
	 * A counter that only advances on a message the agent actually receives:
	 * not committed when the signature dedupe suppresses the turn (#1950 F1).
	 */
	skipOnSuppressed?: boolean;
	/**
	 * #6296 r6: the `onHeld` restore fences itself on its own captured
	 * turn-scope cell (through `writeCascadeCell` or the captured turn-state
	 * cell), so `settle` must not skip it when the coordinator's session was
	 * replaced. Only the self-fenced turn-end holds set this; every other
	 * callback keeps the session fence.
	 */
	onHeldSelfFenced?: boolean;
}

/** One entry of the composed message: `raw` is what a hold names. */
export interface ComposedPart {
	raw: string;
	text: string;
	/** The heading `text` opens with before `raw`; "" for none. */
	label?: string;
}

export interface DeliveryHoldPlan {
	/** Cut parts that will stay pending, known before the message is final. */
	heldCount: number;
	/**
	 * The parts the message delivers under the reach rule, held or not: the
	 * stamp binds only what these show (#4954 F5).
	 */
	reachedParts: readonly ComposedPart[];
	/**
	 * Run each hold's callback once. `suppressed` is true when the message is
	 * not sent because it is identical to the last one delivered: its parts are
	 * text the agent already holds, so they settle as delivered.
	 */
	settle(options: {
		suppressed: boolean;
		isCurrentSession: () => boolean;
		onFault: (cause: unknown) => void;
	}): { delivered: number; held: number; dropped: number };
}

export function planDeliveryHolds(args: {
	holds: readonly DeliveryHold[];
	parts: readonly ComposedPart[];
	/** Chars of the `\n\n`-joined message the cap kept. */
	keptChars: number;
	separatorLength: number;
}): DeliveryHoldPlan {
	const byPart = new Map<string, DeliveryHold[]>();
	for (const hold of args.holds) {
		const queue = byPart.get(hold.part);
		if (queue) queue.push(hold);
		else byPart.set(hold.part, [hold]);
	}
	const settled: Array<{
		hold: DeliveryHold;
		reached: boolean;
		keeps: boolean;
	}> = [];
	const reachedParts: ComposedPart[] = [];
	let start = 0;
	for (const part of args.parts) {
		const end = start + part.text.length;
		const whole = end <= args.keptChars;
		// A part at offset 0 that the cap did not keep whole was cut by the cap
		// alone, so it could never fit: this delivery is its delivery.
		const leadsOversized = start === 0;
		const reached = whole || leadsOversized;
		if (reached) reachedParts.push(part);
		const hold = byPart.get(part.raw)?.shift();
		if (hold) {
			settled.push({
				hold,
				reached,
				keeps: reached || (hold.canHold?.() ?? true),
			});
		}
		start = end + args.separatorLength;
	}
	return {
		reachedParts,
		heldCount: settled.reduce(
			(n, entry) => n + (entry.reached || !entry.keeps ? 0 : 1),
			0,
		),
		settle: ({ suppressed, isCurrentSession, onFault }) => {
			let delivered = 0;
			let held = 0;
			let dropped = 0;
			const live = isCurrentSession();
			for (const { hold, reached, keeps } of settled) {
				if (reached) delivered += 1;
				else if (keeps) held += 1;
				else dropped += 1;
				let run: (() => void) | undefined;
				if (reached)
					run =
						suppressed && hold.skipOnSuppressed ? undefined : hold.onDelivered;
				else if (keeps) run = hold.onHeld;
				else run = hold.onDropped;
				runHold(hold, run, live, onFault);
			}
			return { delivered, held, dropped };
		},
	};
}

/**
 * A session replaced mid-turn owns none of the held state any more. Two
 * callbacks are not owned state: an `onHeld` restore that carries its own
 * captured-cell fence, and an `onDropped` loss record, which is process
 * observability and must still be written.
 */
function runHold(
	hold: DeliveryHold,
	run: (() => void) | undefined,
	live: boolean,
	onFault: (cause: unknown) => void,
): void {
	if (
		!live &&
		run !== hold.onDropped &&
		!(run === hold.onHeld && hold.onHeldSelfFenced)
	)
		return;
	try {
		run?.();
	} catch (cause) {
		onFault(cause);
	}
}

/**
 * #6225: the turn end threw before its message was final, so none of its parts
 * was told: every hold is held, or dropped when it cannot be kept or its
 * session is gone.
 */
export function putBackDeliveryHolds(
	holds: readonly DeliveryHold[],
	live: boolean,
	onFault: (cause: unknown) => void,
): { held: number; dropped: number } {
	let held = 0;
	for (const hold of holds) {
		const keeps = hold.canHold?.() ?? true;
		if (keeps && (live || hold.onHeldSelfFenced)) held += 1;
		runHold(hold, keeps ? hold.onHeld : hold.onDropped, live, onFault);
	}
	return { held, dropped: holds.length - held };
}

/**
 * The items a lane parked on a cut turn that its fresh run still reports
 * (#3901), as that run's own records, minus those it already offers as new.
 * A parked item the run no longer reports was fixed in between and is not
 * re-announced; one it does report bypasses the baseline and the edited-file
 * gate that the cut turn overwrote or retired.
 */
export function stillReportedParked<T>(
	parked: readonly T[],
	current: readonly T[],
	keyOf: (item: T) => string,
	offeredKeys: ReadonlySet<string>,
): T[] {
	const parkedKeys = new Set(parked.map(keyOf));
	return current.filter(
		(item) => parkedKeys.has(keyOf(item)) && !offeredKeys.has(keyOf(item)),
	);
}
