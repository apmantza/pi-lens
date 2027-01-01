/**
 * Every part of one turn-end message, with what each part speaks for, the
 * holds and the late finding rows (#6758).
 *
 * The composer adds parts and reads them back; the lists are private.
 */

import type { BlockerSection } from "../open-blockers.js";
import type { TranscriptView } from "../transcript-delivery.js";
import type { DeliveryHold } from "./delivery-holds.js";
import { createLateRows, type LateRows } from "./late-answers.js";

/** The message's tiers: resolution lines, blockers, demoted, advisories. */
export type TurnEndTier = "resolved" | "blocker" | "stale-secret" | "advisory";

/** A hold as its producer states it: the part it rides on is the message's. */
export type TurnEndHold = Omit<DeliveryHold, "part">;

/** How this message says a replayed inline blocker now (#6599). */
export type BlockerSaid = BlockerSection & { filePath: string };

/**
 * One part of the message. `speaksFor` is what the provenance stamp binds it to
 * (#4617): the files its text reports (a section with an "and N more" line
 * reports all N), or no file it could be stale against, with evidence captured
 * this turn or carried from an earlier one. It is required, so a part the stamp
 * cannot speak for does not compile. An empty `cites` reads as unaccounted, so
 * the stamp fails closed.
 */
export interface TurnEndPart {
	text: string;
	speaksFor: { cites: readonly string[] } | { noFile: "this-turn" | "carried" };
	/** The skip cause this note renders, committed once it is read (#6368 T6). */
	skipKey?: string | undefined;
	/**
	 * #5790: the part reports no finding (a cascade section holding only its
	 * impact header and coverage notes), so the commit gate's record leaves it
	 * out. The agent is still told.
	 */
	noFinding?: boolean;
	/** One-shot state held until the cap has said what the message kept. */
	hold?: TurnEndHold | undefined;
	replay?: BlockerSaid;
}

type Entry = Omit<TurnEndPart, "hold"> & { tier: TurnEndTier };

export class TurnEndMessage {
	readonly rows: LateRows;
	#parts: Entry[] = [];
	/** In push order, and kept when a replaced replay part leaves. */
	readonly #holds: DeliveryHold[] = [];

	constructor(cwd: string, transcript: TranscriptView | undefined) {
		this.rows = createLateRows(cwd, transcript);
	}

	/** The live list: a turn end that throws puts back what it holds by then. */
	get holds(): readonly DeliveryHold[] {
		return this.#holds;
	}

	/** Adds one part, at `at` among its tier's parts or behind them. */
	addPart(tier: TurnEndTier, part: TurnEndPart, at?: number): void {
		const { hold, ...rest } = part;
		const before =
			at === undefined
				? undefined
				: this.#parts.filter((p) => p.tier === tier)[at];
		const index = before ? this.#parts.indexOf(before) : this.#parts.length;
		this.#parts.splice(index, 0, { ...rest, tier });
		if (hold) this.#holds.push({ ...hold, part: part.text });
	}

	texts(tier: TurnEndTier): string[] {
		return this.#parts.filter((p) => p.tier === tier).map((p) => p.text);
	}

	/** The replayed blockers by their text. */
	replays(): Map<string, BlockerSaid> {
		return new Map(
			this.#parts.flatMap((p) =>
				p.replay ? [[p.text, p.replay] as const] : [],
			),
		);
	}

	/** Takes out the blocker replay `isFile` names; its place among the blockers, or -1. */
	removeBlockerReplay(isFile: (filePath: string) => boolean): number {
		const blockers = this.#parts.filter((p) => p.tier === "blocker");
		const at = blockers.findIndex(
			(p) => p.replay !== undefined && isFile(p.replay.filePath),
		);
		if (at >= 0) this.#parts.splice(this.#parts.indexOf(blockers[at]!), 1);
		return at;
	}

	/**
	 * #6623: a late part with no never-told listed row waits behind the late
	 * parts that have one, so a row told at an earlier write cannot starve
	 * another server's never-told rows.
	 */
	rankLateParts(): void {
		const untold = (p: Entry): boolean => {
			const split = this.rows.parts.get(p.text)?.split;
			return (
				split !== undefined &&
				split.listed.some((one) => !split.toldBefore.has(one))
			);
		};
		const isLate = (p: Entry): boolean =>
			p.tier === "advisory" && this.rows.parts.has(p.text);
		const ranked = this.#parts
			.filter(isLate)
			.sort((a, b) => Number(untold(b)) - Number(untold(a)));
		this.#parts = this.#parts.map((p) => (isLate(p) ? ranked.shift()! : p));
	}

	/**
	 * What the stamp speaks for when the message carries `text`. Equal texts are
	 * one to the reader: the later citation stands, and carried evidence wins
	 * over this turn's (#4617 review F3).
	 */
	speaksFor(text: string): {
		cites: readonly string[];
		noFile: "this-turn" | "carried" | undefined;
	} {
		let cites: readonly string[] = [];
		let noFile: "this-turn" | "carried" | undefined;
		for (const { speaksFor, ...p } of this.#parts) {
			if (p.text !== text) continue;
			if ("cites" in speaksFor) cites = speaksFor.cites;
			else if (noFile !== "carried") noFile = speaksFor.noFile;
		}
		return { cites, noFile };
	}

	skipKey(text: string): string | undefined {
		return this.#parts
			.filter((p) => p.text === text && p.skipKey !== undefined)
			.at(-1)?.skipKey;
	}

	/** False for a text any part marks as reporting no finding (#5790). */
	reportsFinding(text: string): boolean {
		return !this.#parts.some((p) => p.text === text && p.noFinding);
	}
}
