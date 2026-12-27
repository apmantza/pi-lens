/**
 * The #5950 blocker lifecycle grid's shared kit (slice S0 of #5999): the
 * scripted turns, the three readers a cell compares, and the known-defect
 * form. Rows live in `tests/index-5950-grid-*.test.ts`; each row file owns its
 * cells and its fixture root.
 *
 * One blocker has several readers that must say the same thing about one file:
 * the commit gate, `lens_diagnostics source=session`, and the footer status
 * `pi-lens-issues` (the persisted record is read beside them). The audit
 * behind #5999 found six cells where they disagree, each fixed (or about to be)
 * at one reader. A cell here drives the production path (the BUILT extension in
 * a real pi `AgentSession`, tier 2 of `./pi-session.ts`, the model scripted at
 * the provider boundary) and asserts the readers agree, so a retire that skips
 * a reader fails its own cell instead of waiting for the next audit.
 *
 * Nothing here asserts. A cell file owns every expectation; this module is
 * test input (turn scripts), transcript access (the readers) and the one
 * wrapper that keeps a known defect honest ({@link knownDefect}).
 */
import { execFileSync } from "node:child_process";
import { chai, expect, it } from "vitest";
import { waitFor } from "../clients/interleaving-kit.js";
import { CacheManager } from "../../clients/cache-manager.js";
import {
	GATE_BLOCK,
	GUARDED_FLAGS,
	RAN_MARKER,
	type Received,
	BLOCKING_FILE,
	CLEAN_FILE,
	commitAttempt,
	endTurn,
	raise,
	seed,
	step,
	toolResults,
} from "./pi-session-commit-gate.js";
import {
	type PiFauxReply,
	type PiMessage,
	type PiSession,
	fauxToolCall,
	startPiSession,
} from "./pi-session.js";

/** One real pi session or two; the sibling tier-2 files budget 60 s. */
export const GRID_TIMEOUT_MS = 60_000;

/** The guarded flag set plus the footer, which is the third reader. */
export const GRID_FLAGS: ReadonlyMap<string, boolean> = new Map([
	...GUARDED_FLAGS,
	["lens-issues-status", true],
]);

/**
 * What one reader says about the file the cell raised a blocker in. `unverified`
 * is a reader that names no blocker AND says it holds no clean verdict (the
 * session read's "not a clean verdict", the footer's "unchecked"): it does not
 * claim a blocker, and it does not claim the file is clean.
 */
export type Verdict = "blocking" | "clear" | "unverified";

/** The persisted gate record's owner and flag, as the production reader sees it. */
export interface GateRecordView {
	readonly sessionId: string | undefined;
	readonly hasBlockers: boolean;
}

/** Every reader's answer at one quiescent point (a turn the cell scripted). */
export interface Readout {
	readonly gate: Verdict;
	readonly gateText: string;
	readonly session: Verdict;
	readonly sessionText: string;
	readonly footer: Verdict;
	readonly footerText: string;
	readonly record: GateRecordView | null;
}

/** `git init` in the project, so an allowed commit lands in the fixture. */
export function gridProject(
	root: string,
	name: string,
	content: string,
): { proj: string; target: string } {
	const made = seed(root, name, content);
	execFileSync("git", ["init", "-q"], { cwd: made.proj });
	return made;
}

/** One guarded session with the footer captured. */
export function openGridSession(
	root: string,
	proj: string,
	responses: readonly PiFauxReply[],
): Promise<PiSession> {
	return startPiSession({
		root,
		cwd: proj,
		flags: new Map(GRID_FLAGS),
		responses,
		captureUi: true,
	});
}

/**
 * The grid's starting state: a git project, a session that read and wrote a
 * blocking file (turn 1, ended), and `after(target)` scripted for the turns the cell
 * drives next. The raise is asserted ({@link expectRaised}) so a cell never
 * starts from a blocker that was not there.
 */
export async function raisedSession(
	root: string,
	name: string,
	after: (target: string) => readonly PiFauxReply[],
	blocking: string = BLOCKING_FILE,
): Promise<{ proj: string; target: string; handle: PiSession }> {
	const { proj, target } = gridProject(root, name, CLEAN_FILE);
	const handle = await openGridSession(root, proj, [
		...raise(target, blocking),
		...after(target),
	]);
	await handle.prompt("raise a blocker");
	await expectRaised(handle, proj);
	return { proj, target, handle };
}

export function bash(command: string): Record<string, unknown> {
	return fauxToolCall("bash", { command });
}

/** `lens_diagnostics source=session mode=all`: the session read. */
export function sessionRead(): Record<string, unknown> {
	return fauxToolCall("lens_diagnostics", { source: "session", mode: "all" });
}

/** `lens_diagnostic_mark` with the fields a form spells (the tool is activated first). */
export function markCall(
	target: string,
	fields: Record<string, unknown>,
): Record<string, unknown> {
	return fauxToolCall("lens_diagnostic_mark", {
		filePath: target,
		disposition: "false-positive",
		...fields,
	});
}

/** Gate first: the commit attempt, then the session read, then the turn ends. */
export function gateThenRead(note: string): PiFauxReply[] {
	return [step(commitAttempt()), step(sessionRead()), endTurn(note)];
}

/** Read first: the session read, then the commit attempt, then the turn ends. */
export function readThenGate(note: string): PiFauxReply[] {
	return [step(sessionRead()), step(commitAttempt()), endTurn(note)];
}

function lastRequest(handle: PiSession): PiMessage[] {
	return (handle.requests.at(-1) ?? []) as PiMessage[];
}

/** The last result of one tool in the last provider request, if any. */
export function lastResult(
	handle: PiSession,
	tool: string,
): Received | undefined {
	return toolResults(lastRequest(handle), tool).at(-1);
}

/** The text of the footer status the copy last set (`undefined` once cleared). */
export function footerText(handle: PiSession): string | undefined {
	return handle.statuses.filter((s) => s.key === "pi-lens-issues").at(-1)?.text;
}

/** The persisted gate record through the production reader (no path of its own). */
export function gateRecord(proj: string): GateRecordView | null {
	const data = new CacheManager(false).readCache<{
		sessionId?: string;
		hasBlockers?: boolean;
	}>("turn-end-findings", proj)?.data;
	return data === undefined
		? null
		: { sessionId: data.sessionId, hasBlockers: data.hasBlockers === true };
}

/** A commit refused by the gate (its prefix), against one the shell ran. */
export function gateVerdict(result: Received | undefined): Verdict {
	const text = result?.text ?? "";
	if (text.includes(GATE_BLOCK)) return "blocking";
	// A result with neither the gate's prefix nor the shell marker is a harness
	// fault (the tool never answered), never a clean verdict.
	expect(text).toContain(RAN_MARKER);
	return "clear";
}

/** The session read counts a blocker through its `N blocking` header or its held-record line. */
export function sessionVerdict(result: Received | undefined): Verdict {
	const text = result?.text ?? "";
	expect(text).not.toBe("");
	if (/🔴 \d+ blocking|still holds a recorded blocker/.test(text))
		return "blocking";
	return /not a clean (?:verdict|result)/.test(text) ? "unverified" : "clear";
}

/** The footer counts a blocker as `●NE`; `⚠ N unchecked` claims neither a blocker nor a clean file. */
export function footerVerdict(text: string | undefined): Verdict {
	if (/●\d+E/.test(text ?? "")) return "blocking";
	return /unchecked/.test(text ?? "") ? "unverified" : "clear";
}

const oneLine = (text: string | undefined, max = 1500): string =>
	(text ?? "(none)").replace(/\s+/g, " ").slice(0, max);

/**
 * Every reader after a turn that ran a commit attempt and a session read (in
 * either order): the gate from the commit's tool result, the session read from
 * its tool result, the footer from the last status the copy set, the record
 * from the production cache reader.
 */
export function readout(handle: PiSession, proj: string): Readout {
	const commit = lastResult(handle, "bash");
	const read = lastResult(handle, "lens_diagnostics");
	const footer = footerText(handle);
	return {
		gate: gateVerdict(commit),
		gateText: oneLine(commit?.text),
		session: sessionVerdict(read),
		sessionText: oneLine(read?.text),
		footer: footerVerdict(footer),
		footerText: oneLine(footer),
		record: gateRecord(proj),
	};
}

/** The three readers' texts, as the failure message of an assertion on them. */
function readersMessage(out: Readout): string {
	return `readers (gate: ${out.gateText} | session: ${out.sessionText} | footer: ${out.footerText})`;
}

/**
 * The agreement a cell asserts: either every reader claims a blocker
 * (`blocking`) or none does (`clear`; `unverified` claims no blocker). Failing,
 * the diff names the reader that disagrees (`gate`, `session` or `footer`) and
 * the message carries the texts, so the red reads as the defect.
 */
export function expectAgreement(
	out: Readout,
	expected: "blocking" | "clear",
	label = "",
): void {
	const claims = (v: Verdict): boolean => v === "blocking";
	const want = expected === "blocking";
	expect(
		{
			gate: claims(out.gate),
			session: claims(out.session),
			footer: claims(out.footer),
		},
		label + readersMessage(out),
	).toEqual({ gate: want, session: want, footer: want });
}

/**
 * The cell's starting state, asserted after the raise turn: the footer shows
 * the blocker and the persisted record names this session as its owner. A cell
 * whose raise silently failed would otherwise pass for the wrong reason (a
 * clear reader after a blocker that never existed).
 */
export async function expectRaised(
	handle: PiSession,
	proj: string,
): Promise<void> {
	const owner = handle.session.sessionManager.getSessionId();
	// The footer projection and the persisted record are published from the
	// loaded copy; a loaded shard can settle them just after prompt resolves, so
	// read the observable state rather than racing its delivery.
	await waitFor(
		() => ({
			footer: footerText(handle),
			record: gateRecord(proj),
		}),
		(seen) =>
			footerVerdict(seen.footer) === "blocking" &&
			seen.record?.sessionId === owner &&
			seen.record.hasBlockers === true,
	);
	expect(footerVerdict(footerText(handle))).toBe("blocking");
	expect(gateRecord(proj)).toEqual({
		sessionId: owner,
		hasBlockers: true,
	});
}

/**
 * A known defect, with its setup kept honest on BOTH halves.
 *
 * The scenario runs ONCE and feeds two plain tests. `holds` asserts the facts
 * that are true today and stay true after the fix (the blocker was raised, the
 * file really changed, the readers' non-defective answers). `agrees` asserts
 * the outcome the maintainer decided, which fails today: the defect twin
 * requires it to throw an assertion failure (a chai `AssertionError`, what
 * `expect` raises) and reds on anything else. `it.fails` would pass on any
 * throw, so a typo in an `agrees` body read as "defect still open". It reds
 * three ways: `run` rejects (its own error, not read as the defect), `agrees`
 * throws a non-assertion error (rethrown), and `agrees` passes (the defect is
 * fixed; the slice replaces `knownDefect` with a plain `it`, one edit per cell
 * forced by CI).
 *
 * RECURRENCE GUARDED: a blocker reader that skips an exit (#5967 mark, #5998
 * outside edit, #5968 other session) stays red against the decided outcome
 * instead of being re-pinned as today's behaviour; and an `agrees` fault
 * (#6068 review F1) can no longer pass as that defect.
 */
export function knownDefect<T>(spec: {
	/** The cell id, `<exit>: <what happens>`. */
	readonly cell: string;
	/** The issue that owns the defect, e.g. `#5998`. */
	readonly issue: string;
	/** The BlockerLedger slice that flips the cell, e.g. `S4`. */
	readonly slice: string;
	/** A host that cannot run the cell (a permission cell as root, or on Windows). */
	readonly skip?: boolean;
	readonly run: () => Promise<T>;
	readonly holds: (out: T) => void;
	readonly agrees: (out: T) => void;
}): void {
	let scenario: Promise<T> | undefined;
	const once = (): Promise<T> => {
		scenario ??= spec.run();
		return scenario;
	};
	it.skipIf(spec.skip === true)(
		`${spec.cell}: setup holds (${spec.issue})`,
		async () => spec.holds(await once()),
		GRID_TIMEOUT_MS,
	);
	it.skipIf(spec.skip === true)(
		`${spec.cell}: readers agree (${spec.issue}; ${spec.slice} flips this to it)`,
		async () => {
			const out = await once();
			try {
				spec.agrees(out);
			} catch (err) {
				if (err instanceof chai.AssertionError) return;
				throw err;
			}
			throw new Error(
				`defect fixed: ${spec.cell} now agrees; replace knownDefect with it (${spec.slice})`,
			);
		},
		GRID_TIMEOUT_MS,
	);
}
