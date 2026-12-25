/**
 * The actions and rules of the late-answer stateful test (#6094 slice 3),
 * over a {@link LateAnswerDriver}. CI drives them with a simulated language
 * server (`tests/clients/late-answer-stateful.test.ts`); the local nightly
 * can drive them with real servers. A driver observes; only this module
 * judges.
 *
 * Rules, checked after each action:
 *  1. no file reads clean while an error the server found in its current text
 *     stands;
 *  2. each finding published for the current text reaches the agent, and no
 *     late part tells it twice, or after the touch returned it;
 *  3. a commit is blocked while an error published after the touch stands;
 *  4. each missed wait leaves a pair or a gap record;
 *  5. once the server answered for the current text, no finding it does not
 *     hold is told, and none blocks;
 *  6. a finding nobody was told about when the next edit went out reaches the
 *     agent, once, unless the server publishes something newer.
 */
import * as fc from "fast-check";

export type Finding = "none" | "warning" | "error";
/** `keep`: a new edit that leaves the same findings in the file. */
/**
 * `now`: publishes on receipt. `late`: holds until `publish`. `never`.
 * `between`: publishes after the touch froze its answer and before it returns,
 * where the server is asked something then; else as `late`.
 * `command`: a server with a direct diagnostics command answers that, and holds
 * its publication until `publish`; else as `now`.
 * `overdue`: the answer the server still held for the text before arrives in
 * this edit's wait, and this text's own is held until `publish`.
 */
export type Reply =
	| "now"
	| "late"
	| "never"
	| "between"
	| "command"
	| "overdue";

/** One finding of the current text, by its unique message. */
export interface CurrentFinding {
	message: string;
	severity: "warning" | "error";
}

export interface EditObservation {
	/** Messages the touch itself returned to the agent. */
	inline: string[];
	/** The touch read the file clean: confirmed, with no finding. */
	readClean: boolean;
	/** The server published nothing before the touch returned. */
	missedWait: boolean;
	/** A pending pair or a gap record names this file and server. */
	pairOrGap: boolean;
}

export interface LateAnswerDriver {
	edit(finding: Finding | "keep", reply: Reply): Promise<EditObservation>;
	/** Publish the held answer, if any. */
	publish(): Promise<void>;
	/** Publish what stands again, adding one new finding when asked. */
	republish(more: Finding): Promise<void>;
	/** A finding for the text before the last one arrives, versioned so. */
	publishOld(): Promise<void>;
	/** A touch that names no session, on the same text or on a changed one. */
	sessionless(change: boolean, reply: Reply): Promise<void>;
	/**
	 * #6524: the server checked some other file and clears this one, though its
	 * error stands; then the unchanged file is checked again. Does nothing when
	 * no finding stands.
	 */
	siblingClear(): Promise<{ readClean: boolean }>;
	crash(): Promise<void>;
	turnEnd(): Promise<string>;
	settle(): Promise<string>;
	commit(): Promise<{ blocked: boolean }>;
	/** What the server has published for the current text. */
	published(): readonly CurrentFinding[];
	/** The server published something, findings or none, for the current text. */
	answered(): boolean;
	/**
	 * What the server is known to find in the current text: also a set it left
	 * unsaid because it did not change, or holds behind an overdue answer.
	 */
	stillFound(): readonly CurrentFinding[];
	alive(): boolean;
}

/** What the agent has been told, over one sequence. */
export class LateAnswerModel {
	/** The message was returned by the touch that found it. */
	readonly inline = new Set<string>();
	/** Late-answer parts that named the message. */
	readonly late = new Map<string, number>();
	/** The message reached the agent by any channel. */
	readonly reached = new Set<string>();
	/** The message reached the agent for the current text. */
	readonly current = new Set<string>();
	/** Published for an earlier text and told to nobody. */
	private readonly untold = new Set<string>();

	/** A new text: what it holds may be told once more. */
	edited(driver: LateAnswerDriver): void {
		// An answer for this text replaces what was owed from an earlier one.
		if (driver.answered()) this.untold.clear();
		for (const { message } of driver.published())
			if (!this.reached.has(message)) this.untold.add(message);
		this.inline.clear();
		this.current.clear();
		this.late.clear();
	}

	/** Rule 6: an untold finding of an earlier text that nothing replaced. */
	stillUntold(driver: LateAnswerDriver): string | undefined {
		if (driver.answered()) return undefined;
		return [...this.untold].find((message) => !this.reached.has(message));
	}

	told(output: string, driver: LateAnswerDriver): void {
		const held = new Set(driver.published().map((f) => f.message));
		for (const part of output.split("\n\n")) {
			const late = part.includes("Late primary diagnostics");
			for (const message of new Set(part.match(/finding-\d+/g))) {
				if (part.includes("before your last edit") && this.reached.has(message))
					throw new Error(`rule 6: ${message} told again after an edit`);
				this.reached.add(message);
				this.current.add(message);
				if (driver.alive() && driver.answered() && !held.has(message))
					throw new Error(`rule 5: ${message} told after it was fixed`);
				if (late && this.inline.has(message))
					throw new Error(`rule 2: ${message} told late after the touch`);
				if (late) this.late.set(message, (this.late.get(message) ?? 0) + 1);
			}
		}
		for (const [message, count] of this.late) {
			if (count > 1)
				throw new Error(`rule 2: ${message} told late ${count} times`);
		}
	}
}

export type LateAnswerCommand = fc.AsyncCommand<
	LateAnswerModel,
	LateAnswerDriver
>;

const standingError = (driver: LateAnswerDriver) =>
	driver.published().find((f) => f.severity === "error");

function command(
	name: string,
	run: (model: LateAnswerModel, driver: LateAnswerDriver) => Promise<void>,
): LateAnswerCommand {
	return {
		check: () => true,
		run,
		toString: () => name,
	};
}

export const edit = (
	finding: Finding | "keep",
	reply: Reply,
): LateAnswerCommand =>
	command(`edit(${finding},${reply})`, async (model, driver) => {
		model.edited(driver);
		const seen = await driver.edit(finding, reply);
		for (const message of seen.inline) {
			model.inline.add(message);
			model.reached.add(message);
			model.current.add(message);
		}
		const error = driver.stillFound().find((f) => f.severity === "error");
		if (seen.readClean && error)
			throw new Error(`rule 1: read clean while ${error.message} stands`);
		if (seen.missedWait && driver.alive() && !seen.pairOrGap)
			throw new Error("rule 4: a missed wait left no pair and no gap record");
	});

export const publish = (): LateAnswerCommand =>
	command("publish", async (_model, driver) => driver.publish());

export const republish = (more: Finding): LateAnswerCommand =>
	command(`republish(${more})`, async (_model, driver) => {
		await driver.republish(more);
	});

export const publishOld = (): LateAnswerCommand =>
	command("publishOld", async (_model, driver) => driver.publishOld());

export const sessionless = (
	change: boolean,
	reply: Reply = "never",
): LateAnswerCommand =>
	command(`sessionless(${change},${reply})`, async (model, driver) => {
		if (change) model.edited(driver);
		await driver.sessionless(change, reply);
	});

/** Only for a server that clears files nobody sent (#6524). */
export const siblingClear = (): LateAnswerCommand =>
	command("siblingClear", async (_model, driver) => {
		const error = standingError(driver);
		const { readClean } = await driver.siblingClear();
		if (readClean && driver.alive() && error)
			throw new Error("rule 1: a sibling's check cleared " + error.message);
	});

export const crash = (): LateAnswerCommand =>
	command("crash", async (_model, driver) => driver.crash());

export const turnEnd = (): LateAnswerCommand =>
	command("turnEnd", async (model, driver) => {
		model.told(await driver.turnEnd(), driver);
	});

export const settle = (): LateAnswerCommand =>
	command("settle", async (model, driver) => {
		model.told(await driver.settle(), driver);
	});

export const commit = (): LateAnswerCommand =>
	command("commit", async (_model, driver) => {
		const { blocked } = await driver.commit();
		const error = standingError(driver);
		if (driver.alive() && error && !blocked)
			throw new Error(`rule 3: commit allowed while ${error.message} stands`);
		if (driver.alive() && driver.answered() && !error && blocked)
			throw new Error("rule 5: commit blocked with no error standing");
	});

/**
 * Rule 2's other half: once the run ends, the finding has arrived. pi ends a
 * run with a turn end, which returns early when the turn wrote no file, and
 * then settles.
 */
export async function assertDelivered(
	model: LateAnswerModel,
	driver: LateAnswerDriver,
): Promise<void> {
	const published = driver.published();
	model.told(await driver.turnEnd(), driver);
	model.told(await driver.settle(), driver);
	const missing = published.find((f) => !model.current.has(f.message));
	if (driver.alive() && missing)
		throw new Error(`rule 2: ${missing.message} never reached the agent`);
	const lost = model.stillUntold(driver);
	if (driver.alive() && lost)
		throw new Error(`rule 6: ${lost} was lost when the next edit went out`);
}

const findingArb = fc.constantFrom<Finding>("none", "warning", "error");
const replyArb = fc.constantFrom<Reply>(
	"now",
	"late",
	"never",
	"between",
	"command",
	"overdue",
);

const inOrder = (...steps: readonly LateAnswerCommand[]): LateAnswerCommand =>
	command(steps.join("+"), async (model, driver) => {
		for (const step of steps) await step.run(model, driver);
	});

export const lateAnswerCommands = [
	fc.tuple(findingArb, replyArb).map(([f, r]) => edit(f, r)),
	fc.tuple(findingArb, fc.constant<Reply>("late")).map(([f, r]) => edit(f, r)),
	fc.constant(publish()),
	findingArb.map(republish),
	replyArb.map((reply) => edit("keep", reply)),
	fc.constant(turnEnd()),
	fc.constant(settle()),
	fc.constant(commit()),
	fc.constant(crash()),
	fc.constant(publishOld()),
	// Weighted (#6549): the answer to one edit arrives in the wait of the next.
	fc
		.tuple(findingArb, fc.constantFrom<Finding>("warning", "error"))
		.map(([before, f]) =>
			inOrder(edit(before, "late"), edit(f, "overdue"), commit(), publish()),
		),
	// Weighted (#6528 V1): 300 free runs never drew touches with no session on
	// both sides of a publication nobody was told.
	fc
		.tuple(
			fc.constantFrom<Finding>("warning", "error"),
			fc.constantFrom<Reply>("now", "late"),
		)
		.map(([f, r]) =>
			inOrder(
				edit(f, "late"),
				sessionless(true, r),
				publish(),
				sessionless(false),
			),
		),
	fc.constantFrom(
		sessionless(false),
		sessionless(true, "now"),
		sessionless(true, "late"),
	),
];
