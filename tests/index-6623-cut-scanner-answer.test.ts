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
			source: "ast-grep",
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
						? [["ast-grep", { diags: answer(now.rows), publishedAt }]]
						: [],
				),
		});
		markPendingAuxiliaryCoverage(
			file,
			["ast-grep"],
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
				...String(entry.content).matchAll(/scanned\.ts:(\d+):1 \[/g),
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
