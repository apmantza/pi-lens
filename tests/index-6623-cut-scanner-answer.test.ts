/**
 * #6623: a late scanner answer with more rows than one message holds reaches
 * the agent in full, each row once, errors first.
 *
 * Tier 2 (#4632), in inline-factory mode: the test marks the pending scanner
 * pair and answers for the language service, so the extension has to share this
 * file's modules. pi's `AgentSession`, its hooks and its transcript are real.
 *
 * Lane: ubuntu Unit tests.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
	markPendingAuxiliaryCoverage,
	resetPendingAuxiliaryCoverage,
} from "../clients/lsp/pending-aux-coverage.js";
import { LATE_FINDINGS_CUSTOM_TYPE } from "../clients/transcript-delivery.js";
import { installLspServiceDouble } from "./support/lsp-service-seam.js";
import {
	CLEAN_FILE,
	endTurn,
	GUARDED_FLAGS,
	seed,
	step,
	writeTarget,
} from "./support/pi-session-commit-gate.js";
import {
	type PiFauxReply,
	type PiFauxReplyFactory,
	type PiSession,
	piSessionFixture,
	startPiSession,
} from "./support/pi-session.js";

const fixture = piSessionFixture();
const CASE_TIMEOUT_MS = 120_000;
afterEach(resetPendingAuxiliaryCoverage);

/** One prompt that writes a file, then answers. */
const write = (proj: string, name: string, content: string): PiFauxReply[] => [
	step(writeTarget(path.join(proj, "src", name), content), "writing"),
	endTurn("turn done"),
];

describe("#6623: a scanner answer too long for one message loses no row", () => {
	// The server is one whose errors are advisories with no project config: a
	// late blocker is told by the blocker replay, not by this part (#3897).
	// RECURRENCE GUARDED: #6623. The answer led the message, so the message
	// counted as told whole, and the rows that the size limit cut were lost.
	const ROWS = 12;
	const ERRORS = new Set([4, 11]);
	const FILE = "scanned.ts";
	/** Each row's line is its number, and its message names it. */
	const answer = (rows: readonly number[]) =>
		rows.map((row) => ({
			range: {
				start: { line: row - 1, character: 0 },
				end: { line: row - 1, character: 4 },
			},
			severity: ERRORS.has(row) ? 1 : 2,
			code: "scan-rule",
			source: "opengrep",
			message: `row ${row} ${"q".repeat(100)}`,
		}));
	const all = Array.from({ length: ROWS }, (_, index) => index + 1);

	/** A session whose scanner answered for `scanned.ts` before the first prompt. */
	async function scanned(
		name: string,
		build: (proj: string, now: { rows: readonly number[] }) => PiFauxReply[],
	) {
		const now = { rows: all as readonly number[] };
		const { proj } = seed(fixture.root, name, CLEAN_FILE);
		const handle = await startPiSession({
			root: fixture.root,
			cwd: proj,
			flags: new Map(GUARDED_FLAGS),
			responses: build(proj, now),
			inlineFactory: async () => (await import("../index.js")).default,
		});
		const file = path.join(proj, "src", FILE);
		fs.writeFileSync(file, "const a = 1;\n".repeat(ROWS));
		const past = new Date(Date.now() - 10_000);
		fs.utimesSync(file, past, past);
		const publishedAt = Date.now();
		await installLspServiceDouble({
			readCachedDiagnosticsForServers: async (asked: string) =>
				new Map(
					path.basename(asked) === FILE
						? [["opengrep", { diags: answer(now.rows), publishedAt }]]
						: [],
				),
		});
		markPendingAuxiliaryCoverage(
			file,
			["opengrep"],
			publishedAt - 2_000,
			undefined,
			undefined,
			undefined,
			undefined,
			handle.session.sessionManager.getSessionId(),
		);
		return { handle, file };
	}

	/** The rows each entry of the branch prints, in order, and who sent it. */
	const messages = (handle: PiSession) =>
		handle.session.sessionManager.getBranch().flatMap((entry) => {
			if (entry.type !== "custom_message") return [];
			const rows = [
				...String(entry.content).matchAll(
					/scanned\.ts:(\d+):1 \[[^\]]+\] row \1 q{100}/g,
				),
			].map((match) => Number(match[1]));
			return rows.length === 0
				? []
				: [{ idle: entry.customType === LATE_FINDINGS_CUSTOM_TYPE, rows }];
		});
	const errorsFirst = [4, 11, ...all.filter((row) => !ERRORS.has(row))];

	it(
		"the next turn end tells the rest, and then nothing repeats",
		{
			timeout: CASE_TIMEOUT_MS,
		},
		async () => {
			const { handle } = await scanned("cut-turn-end", (root) => [
				...write(root, "a.ts", CLEAN_FILE).slice(0, 1),
				...write(root, "b.ts", CLEAN_FILE),
				...write(root, "c.ts", CLEAN_FILE),
			]);
			await handle.prompt("p1");
			const told = messages(handle);
			expect(told.map(({ idle }) => idle)).toEqual([false, false]);
			expect(told.flatMap(({ rows }) => rows)).toEqual(errorsFirst);
			// No request beyond the script's own three, then two.
			expect(handle.requests).toHaveLength(3);
			await handle.prompt("p2");
			expect(messages(handle)).toEqual(told);
			expect(handle.requests).toHaveLength(5);
			expect(handle.errors).toEqual([]);
		},
	);

	it(
		"the idle message tells the rest with one request, and then nothing repeats",
		{
			timeout: CASE_TIMEOUT_MS,
		},
		async () => {
			const { handle } = await scanned("cut-idle", (root) => [
				...write(root, "a.ts", CLEAN_FILE),
				endTurn("listening"),
				...write(root, "c.ts", CLEAN_FILE),
			]);
			await handle.prompt("p1");
			const told = messages(handle);
			expect(told.map(({ idle }) => idle)).toEqual([false, true]);
			expect(told.flatMap(({ rows }) => rows)).toEqual(errorsFirst);
			expect(handle.requests).toHaveLength(3);
			await handle.prompt("p2");
			expect(messages(handle)).toEqual(told);
			expect(handle.requests).toHaveLength(5);
			expect(handle.errors).toEqual([]);
		},
	);

	it(
		"a cut row that was fixed since is not told",
		{
			timeout: CASE_TIMEOUT_MS,
		},
		async () => {
			const { handle } = await scanned("cut-fixed", (root, now) => [
				...write(root, "a.ts", CLEAN_FILE).slice(0, 1),
				() => {
					now.rows = all.filter((row) => row !== 12);
					return write(
						root,
						"b.ts",
						CLEAN_FILE,
					)[0] as ReturnType<PiFauxReplyFactory>;
				},
				endTurn("turn done"),
			]);
			await handle.prompt("p1");
			expect(messages(handle).flatMap(({ rows }) => rows)).toEqual(
				errorsFirst.filter((row) => row !== 12),
			);
			expect(handle.errors).toEqual([]);
		},
	);

	it(
		"cut rows of a file that changed outside pi are not told",
		{
			timeout: CASE_TIMEOUT_MS,
		},
		async () => {
			let target = "";
			const { handle, file } = await scanned("cut-outdated", (root) => [
				...write(root, "a.ts", CLEAN_FILE).slice(0, 1),
				() => {
					fs.writeFileSync(target, "const b = 2;\n".repeat(ROWS));
					return write(
						root,
						"b.ts",
						CLEAN_FILE,
					)[0] as ReturnType<PiFauxReplyFactory>;
				},
				endTurn("turn done"),
			]);
			target = file;
			await handle.prompt("p1");
			expect(messages(handle)).toHaveLength(1);
			expect(handle.errors).toEqual([]);
		},
	);
});

describe("#6623: a write to the file ends what was told about it", () => {
	// RECURRENCE GUARDED: #6623 review F1. A row the transcript showed counted as
	// told for good, so after a fix that failed the agent heard nothing and
	// could only believe that the finding was gone.
	const ROW = { line: 3, severity: 1, message: "bad call" };
	type Row = typeof ROW;

	/** A session with a scanner that answers `rows` for `scanned.ts` on demand. */
	async function session(
		name: string,
		build: (of: {
			scan: (rows: readonly Row[]) => void;
			target: string;
			src: (file: string) => string;
		}) => PiFauxReply[],
	) {
		const { proj } = seed(fixture.root, name, CLEAN_FILE);
		const src = (file: string) => path.join(proj, "src", file);
		const target = src("scanned.ts");
		let rows: readonly Row[] = [];
		let publishedAt = 0;
		let sessionId = "";
		// The mark of a touch, and the publication that answers it. The file's own
		// time is left alone: only a write moves it.
		const scan = (answer: readonly Row[]) => {
			rows = answer;
			const now = Date.now();
			publishedAt = now + 1;
			markPendingAuxiliaryCoverage(
				target,
				["opengrep"],
				now,
				undefined,
				undefined,
				undefined,
				undefined,
				sessionId,
			);
		};
		const handle = await startPiSession({
			root: fixture.root,
			cwd: proj,
			flags: new Map(GUARDED_FLAGS),
			responses: build({ scan, target, src }),
			inlineFactory: async () => (await import("../index.js")).default,
		});
		sessionId = handle.session.sessionManager.getSessionId();
		fs.writeFileSync(target, body(0));
		await installLspServiceDouble({
			readCachedDiagnosticsForServers: async (asked: string) =>
				new Map(
					path.basename(asked) === "scanned.ts"
						? [
								[
									"opengrep",
									{
										publishedAt,
										diags: rows.map(({ line, severity, message }) => ({
											range: {
												start: { line: line - 1, character: 0 },
												end: { line: line - 1, character: 4 },
											},
											severity,
											code: "scan-rule",
											source: "opengrep",
											message,
										})),
									},
								],
							]
						: [],
				),
		});
		const told = () =>
			handle.session.sessionManager
				.getBranch()
				.flatMap((entry) =>
					entry.type === "custom_message" &&
					String(entry.content).includes("[opengrep:scan-rule] bad call")
						? [entry.customType === LATE_FINDINGS_CUSTOM_TYPE ? "idle" : "turn"]
						: [],
				);
		return { handle, scan, told, target };
	}
	const body = (version: number) =>
		Array.from(
			{ length: 6 },
			(_, line) => `export const v${version}x${line} = 1;\n`,
		).join("");
	/** A reply made when the request comes, after `run`. */
	const then =
		(run: () => void, reply: PiFauxReply): PiFauxReplyFactory =>
		() => {
			run();
			return reply as ReturnType<PiFauxReplyFactory>;
		};
	/** Later than any write before it, whatever the clock's grain. */
	const pause = () => {
		const until = Date.now() + 20;
		while (Date.now() < until);
	};

	it.each([
		{ how: "no edit: silent", edit: "none", told: ["idle"] },
		{ how: "an edit of another file: silent", edit: "other", told: ["idle"] },
		{ how: "the agent's edit: told", edit: "agent", told: ["idle", "idle"] },
		{ how: "a write by a program: told", edit: "bash", told: ["idle", "idle"] },
	])(
		"a row reported again after $how",
		{ timeout: CASE_TIMEOUT_MS },
		async ({ edit, told: expected }) => {
			const { handle, told } = await session(`again-${edit}`, (of) => [
				then(() => of.scan([ROW]), endTurn("one")),
				endTurn("ack"),
				...(edit === "agent"
					? [step(writeTarget(of.target, body(1)), "fixing")]
					: edit === "other"
						? [step(writeTarget(of.src("b.ts"), CLEAN_FILE), "other")]
						: []),
				then(() => {
					pause();
					if (edit === "bash") fs.writeFileSync(of.target, body(2));
					pause();
					of.scan([ROW]);
				}, endTurn("fixed it")),
				endTurn("ack"),
			]);
			await handle.prompt("p1");
			await handle.prompt("fix it");
			expect(told()).toEqual(expected);
			expect(handle.errors).toEqual([]);
		},
	);

	it(
		"a row the scanner published twice is told once",
		{ timeout: CASE_TIMEOUT_MS },
		async () => {
			const { handle } = await session("twice", (of) => [
				then(() => of.scan([ROW, ROW]), endTurn("one")),
				endTurn("ack"),
			]);
			await handle.prompt("p1");
			const texts = handle.session.sessionManager
				.getBranch()
				.flatMap((entry) =>
					entry.type === "custom_message" ? [String(entry.content)] : [],
				)
				.join("\n");
			expect(texts.split("] bad call")).toHaveLength(2);
			// #6625: the heading has the severity the scanner reported.
			expect(texts).toContain("opengrep found 1 error:");
		},
	);

	it(
		"a row that was fixed and came back is told again",
		{ timeout: CASE_TIMEOUT_MS },
		async () => {
			const { handle, told } = await session("came-back", (of) => [
				then(() => of.scan([ROW]), endTurn("one")),
				endTurn("ack"),
				step(writeTarget(of.target, body(1)), "fixing"),
				then(() => of.scan([]), endTurn("two")),
				step(writeTarget(of.target, body(0)), "reverting"),
				then(() => of.scan([ROW]), endTurn("three")),
				endTurn("ack"),
			]);
			await handle.prompt("p1");
			await handle.prompt("fix it");
			await handle.prompt("revert");
			expect(told()).toEqual(["idle", "idle"]);
			expect(handle.errors).toEqual([]);
		},
	);

	it(
		"a resumed session tells it again only when the file was written since",
		{ timeout: CASE_TIMEOUT_MS },
		async () => {
			const first = await session("resumed", (of) => [
				then(() => of.scan([ROW]), endTurn("one")),
				endTurn("ack"),
			]);
			await first.handle.prompt("p1");
			const again = await first.handle.resume([
				then(() => first.scan([ROW]), endTurn("two")),
				then(() => {
					pause();
					fs.writeFileSync(first.target, body(1));
					pause();
					first.scan([ROW]);
				}, endTurn("three")),
				endTurn("ack"),
			]);
			const told = () =>
				again.session.sessionManager
					.getBranch()
					.filter(
						(entry) =>
							entry.type === "custom_message" &&
							String(entry.content).includes("] bad call"),
					).length;
			await again.prompt("p2");
			expect(told()).toBe(1);
			await again.prompt("p3");
			expect(told()).toBe(2);
			expect(again.errors).toEqual([]);
		},
	);

	it(
		"a fix that fails every time ends after one idle request",
		{ timeout: CASE_TIMEOUT_MS },
		async () => {
			// RECURRENCE GUARDED: the other half of F1. With no limit, each failed fix
			// starts a request, the request a new fix, and the run never ends. The
			// row's place moves with each fix, and it is still the same error.
			const LOOPS = 4;
			const { handle, told } = await session("loop", (of) => {
				const loops = Array.from({ length: LOOPS }, (_, loop) => [
					step(writeTarget(of.target, body(loop + 1)), "fixing"),
					then(
						() => of.scan([{ ...ROW, line: loop + 4 }]),
						endTurn("fixed it"),
					),
				]).flat();
				return [
					then(() => of.scan([ROW]), endTurn("done")),
					...loops.slice(0, 2),
					// A sibling-file write gives the next prompt's turn end a turn to
					// deliver the waiting row while `scanned.ts` still matches its scan.
					// Without it the row is delivered only after the next fix writes
					// `scanned.ts`, and a prompt slower than the 50 ms freshness window
					// drops the row as stale.
					step(writeTarget(of.src("other.ts"), CLEAN_FILE), "touching"),
					...loops.slice(2),
					endTurn("end of script"),
				];
			});
			await handle.prompt("p1");
			// One idle request, whose fix failed too; nothing starts another.
			expect(told()).toEqual(["idle"]);
			expect(handle.requests).toHaveLength(3);
			// The next prompt tells the row that waited, and may start one more.
			await handle.prompt("p2");
			expect(told()).toEqual(["idle", "turn", "idle"]);
			expect(handle.errors).toEqual([]);
		},
	);

	it.each([
		{ how: "waits for the next prompt", next: false, idle: 1, after: 2 },
		{ how: "comes with a new finding", next: true, idle: 2, after: 2 },
	])(
		"a row that may start no more requests $how",
		{ timeout: CASE_TIMEOUT_MS },
		async ({ next, idle, after }) => {
			const news = { line: 5, severity: 2, message: "bad call too" };
			const { handle, told } = await session("waits-" + next, (of) => [
				then(() => of.scan([ROW]), endTurn("done")),
				step(writeTarget(of.target, body(1)), "fixing"),
				then(() => of.scan(next ? [ROW, news] : [ROW]), endTurn("fixed it")),
				...(next ? [endTurn("ack")] : []),
				endTurn("hello"),
				endTurn("ack"),
			]);
			await handle.prompt("p1");
			expect(told()).toHaveLength(idle);
			await handle.prompt("p2");
			expect(told()).toHaveLength(after);
			expect(handle.errors).toEqual([]);
		},
	);
});
