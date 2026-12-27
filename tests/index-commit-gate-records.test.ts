/**
 * The `--lens-guard` commit gate and the `turn-end-findings` record it reads.
 *
 * One file, because a file's first case pays 1 to 2 s to load the built
 * extension and a later one does not (#6553). Each case still starts its own
 * sessions in its own project, so the cases run in any order.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { CacheManager } from "../clients/cache-manager.js";
import { getProjectDataDir } from "../clients/file-utils.js";
import { normalizeLoggedPath } from "../clients/path-utils.js";
import {
	activateMarkTool,
	BLOCKER,
	BLOCKING_FILE,
	CLEAN_FILE,
	commitAttempt,
	endTurn,
	GATE_BLOCK,
	GUARDED_FLAGS,
	MARKED_FILE,
	markFalsePositive,
	openGuardedSession,
	raise,
	RAN_MARKER,
	readTarget,
	type Received,
	seed,
	step,
	toolResults,
	warmGuardedSession,
	writeTarget,
} from "./support/pi-session-commit-gate.js";
import {
	type PiFauxReply,
	type PiSession,
	piSessionFixture,
	startPiSession,
} from "./support/pi-session.js";

const fixture = piSessionFixture();

/** Two or more real pi sessions a case: a cold first run took 5.1 s (#4733 r1 F8). */
const TWO_SESSION_TIMEOUT_MS = 60_000;

/**
 * #4698: a turn whose ONLY action is `lens_diagnostic_mark` must clear the
 * `--lens-guard` commit gate for the blocker it marked.
 *
 * The defect: turn end re-derives the commit-gate latch from the turn-end
 * disposition policy (`resyncGitGuardAfterInlinePolicy`, #3248) at the point
 * where a file's post-policy survivor set is final. A turn that writes no file
 * returns from `handleTurnEnd` long before that pass (`clients/runtime-turn.ts`,
 * the `files.length === 0` early return), so the mark took and the next prompt
 * showed no blocker, while the latch still counted the marked record and
 * `--lens-guard` named it back at the commit. Two surfaces judged one
 * disposition, and only one of them saw the mark.
 *
 * Tier 2 (#4632): the BUILT extension inside a real pi `AgentSession`, with the
 * host's own `fauxProvider` scripted at the provider boundary. Nothing here is
 * mocked — the blocker is a bundled rule's answer on a real file, the mark is
 * the real `lens_diagnostic_mark` tool, and the commit is a real `bash` call
 * whose gate answer is asserted from the tool result the MODEL received. The
 * turn-script pieces (one tool call per reply, the `echo` marker, the
 * `lens_diagnostic_mark` identity, the transcript readers) are shared with
 * `tests/index-4632-s4-tool-call-verdict.test.ts` through
 * `tests/support/pi-session-commit-gate.ts`; only the turn grouping is local.
 *
 * The commit verb carries a marker (`echo`) after a `;`: a blocked call never
 * reaches the shell, so the marker's ABSENCE is the observable that the tool
 * did not execute and its presence is the observable that it did. That keeps
 * the assertion true whether git refuses the commit or creates one, so the
 * case does not depend on the checkout it runs in.
 */
describe("#4698 mark only turn gate", () => {
	// #5731: the file's first case paid the worker's cold first-session cost (1.9 s
	// against 0.4 s for its sibling, 87% of its 5 s cap on CI). The shared warm-up
	// (#5061) pays it in a hook, so no case carries it.
	beforeAll(() => warmGuardedSession(fixture.root));

	/** Turn 2 of both cases: a turn that writes no file at all. */
	function noWriteTurn(...calls: Record<string, unknown>[]): PiFauxReply[] {
		return [...calls.map((call) => step(call)), endTurn("turn 2 done")];
	}

	describe("#4698: a mark-only turn clears the commit gate it marked", () => {
		it("lets the commit through on the turn AFTER a mark that wrote no file", async () => {
			const { proj, target } = seed(fixture.root, "mark-only", CLEAN_FILE);
			const handle = await openGuardedSession(fixture.root, proj, [
				...raise(target, MARKED_FILE),
				// Turn 2: the model's whole action is the mark. Nothing is written,
				// so this is the turn shape that used to return before the policy pass.
				...noWriteTurn(activateMarkTool(), markFalsePositive(target)),
				// Turn 3: the commit the mark should now unblock.
				step(commitAttempt(), "committing"),
				endTurn("turn 3 done"),
			]);
			await handle.prompt("write the file");
			await handle.prompt("mark the blocker false-positive");
			await handle.prompt("commit it");

			const [marked] = toolResults(
				handle.requests.at(-1) ?? [],
				"lens_diagnostic_mark",
			);
			const [commit] = toolResults(handle.requests.at(-1) ?? [], "bash");
			// The mark itself was accepted, so a later failure is the gate's, not the
			// mark's.
			expect(marked?.isError).toBe(false);
			expect(marked?.text).toContain("marked false-positive");
			// The gate the model reads: allowed, and the command really ran.
			expect(commit?.text).not.toContain(GATE_BLOCK);
			expect(commit?.text).toContain(RAN_MARKER);
			expect(handle.errors).toEqual([]);
		});

		it("still refuses the commit when a no-write turn marks nothing", async () => {
			// The other direction of the same rule, so the fix cannot become "a turn
			// that wrote no file opens the gate": the record's blocker is still
			// unmarked, the bytes it describes are still on disk, and the gate must
			// keep refusing.
			const { proj, target } = seed(
				fixture.root,
				"mark-only-control",
				CLEAN_FILE,
			);
			const handle = await openGuardedSession(fixture.root, proj, [
				...raise(target, MARKED_FILE),
				// Turn 2: a read-only turn that marks nothing.
				...noWriteTurn(readTarget(target)),
				step(commitAttempt(), "committing"),
				endTurn("turn 3 done"),
			]);
			await handle.prompt("write the file");
			await handle.prompt("re-read the file");
			await handle.prompt("commit it");

			const [commit] = toolResults(handle.requests.at(-1) ?? [], "bash");
			expect(commit?.text).toContain(GATE_BLOCK);
			// The latch's own list, naming the blocker the turn never marked.
			expect(commit?.text).toContain(BLOCKER.message);
			expect(commit?.text).not.toContain(RAN_MARKER);
			expect(commit?.isError).toBe(true);
			expect(handle.errors).toEqual([]);
		});
	});
});

/**
 * #4725: a `turn-end-findings` record that an earlier session left behind, or
 * that is older than the cache's freshness window, must not refuse every
 * `--lens-guard` commit for good.
 *
 * The defect: the gate answers a record it cannot judge as `unknown`, and
 * `unknown` blocks. Every writer that could have retired the record read it
 * through `readCache`, which hides a record past its freshness window
 * (`clients/cache-manager.ts`), so a clean write latched `cache_stale`
 * (`syncGitGuardRecord`) and the turn end's clean-up never saw the record
 * (`clients/runtime-turn.ts`). The refusal then told the model to "start a
 * fresh session", and a fresh session reads the same record.
 *
 * Tier 2 (#4632): the BUILT extension in a real pi `AgentSession`, the model
 * scripted at the provider boundary, and each next session made by pi's own
 * `newSession` (`PiSession.restart`). The record is seeded on disk the way an
 * earlier pi-lens session leaves it, after the first session started and
 * before its first prompt: `session_start` never reads it (only the gate, the
 * turn end and the write path do), so the order is the one a new session
 * meets. Its meta timestamp is set a day back, the age the #4712 verify r5
 * probe used.
 *
 * Lane: ubuntu Unit tests.
 */
describe("#4725 stale gate record", () => {
	const DAY_MS = 86_400_000;
	/** The id an earlier pi session wrote the record under: never this one's. */
	const EARLIER_SESSION = "an-earlier-pi-session";

	function recordFile(proj: string): string {
		return path.join(
			getProjectDataDir(proj),
			"cache",
			"turn-end-findings.json",
		);
	}

	/** Write `data` as the record and move its timestamp back by `ageMs`. */
	function seedRecord(proj: string, data: unknown, ageMs = DAY_MS): void {
		new CacheManager(false).writeCache("turn-end-findings", data, proj);
		const metaPath = path.join(
			getProjectDataDir(proj),
			"cache",
			"turn-end-findings.meta.json",
		);
		fs.writeFileSync(
			metaPath,
			JSON.stringify({ timestamp: new Date(Date.now() - ageMs).toISOString() }),
		);
	}

	/**
	 * A record that carries a blocker in `target`, as `syncGitGuardRecord` writes
	 * one (`<path>: <summary>` with the rendered body indented under it), under
	 * an earlier session's id. The bytes it describes are on disk, so the blocker
	 * is live.
	 */
	function liveBlockerRecord(target: string): Record<string, unknown> {
		return {
			content: `${target}: 🔴 STOP — 1 issue(s) must be fixed:\n  L3: Debugger statement`,
			blockerContent: `${target}: 🔴 STOP — 1 issue(s) must be fixed:\n  L3: Debugger statement`,
			blockingFiles: [target],
			hasBlockers: true,
			affectedFiles: [target],
			sessionId: EARLIER_SESSION,
			projectSeqStart: 0,
			projectSeqEnd: 1,
			fileSeqByPath: {},
			fileContentHashes: {},
			consumed: true,
		};
	}

	function commitThenEnd(): PiFauxReply[] {
		return [step(commitAttempt(), "committing"), endTurn("done")];
	}

	function lastBash(requests: readonly (readonly unknown[])[]): Received {
		const results = toolResults(
			(requests.at(-1) ?? []) as Parameters<typeof toolResults>[0],
			"bash",
		);
		return results.at(-1) ?? { text: "(no bash result)", isError: false };
	}

	/**
	 * The `record_retired` rows the loaded copy wrote for `proj`, as
	 * `{ by, basis }` (one row per retired record, `clients/git-guard.ts`).
	 */
	async function retiredRows(
		handle: PiSession,
		proj: string,
	): Promise<Array<{ by: unknown; basis: unknown }>> {
		const read = await handle.latencyRows();
		expect(read.skipped).toBe(0);
		return read.rows.flatMap((row) => {
			const typed = row as {
				phase?: string;
				filePath?: string;
				metadata?: { by?: unknown; basis?: unknown };
			};
			return typed.phase === "record_retired" &&
				typed.filePath === normalizeLoggedPath(proj)
				? [{ by: typed.metadata?.by, basis: typed.metadata?.basis }]
				: [];
		});
	}

	function expectRan(verdict: Received): void {
		expect(verdict.text).not.toContain(GATE_BLOCK);
		expect(verdict.text).toContain(RAN_MARKER);
	}

	describe("#4725: a record an earlier session left does not refuse every later commit", () => {
		it(
			"retires a day-old record that claims no blocker at the first session's clean turn, and the next session commits",
			async () => {
				// RECURRENCE GUARDED: #4725 (the #4712 verify r5 probe): the record
				// outlived both sessions and both commits answered `cache_stale`.
				const { proj } = seed(fixture.root, "no-blocker", CLEAN_FILE);
				const first = await openGuardedSession(fixture.root, proj, [
					step(writeTarget(path.join(proj, "src", "clean.ts"), CLEAN_FILE)),
					endTurn("turn 1 done"),
				]);
				// The record the probe seeded: an explicit no-blocker claim, a day old.
				seedRecord(proj, { content: "old", hasBlockers: false });
				await first.prompt("write a clean file");
				expect(fs.existsSync(recordFile(proj))).toBe(false);
				// The clean write retired it, and said so once.
				expect(await retiredRows(first, proj)).toEqual([
					{ by: "write", basis: "no_blocker" },
				]);

				const second = await first.restart({ reason: "new" }, commitThenEnd());
				await second.prompt("commit it");
				expectRan(lastBash(second.requests));
				expect(second.errors).toEqual([]);
			},
			TWO_SESSION_TIMEOUT_MS,
		);

		it(
			"lets the first commit of a session through when the only record is a day-old no-blocker claim",
			async () => {
				// RECURRENCE GUARDED: #4725: the gate answered `cache_stale` for a record
				// that says it carries nothing, before any write or turn end could retire it.
				const { proj } = seed(fixture.root, "commit-first", CLEAN_FILE);
				const handle = await openGuardedSession(
					fixture.root,
					proj,
					commitThenEnd(),
				);
				seedRecord(proj, { content: "old", hasBlockers: false });
				await handle.prompt("commit it");
				expectRan(lastBash(handle.requests));
				// The turn wrote no file, so its own end retired the record.
				expect(fs.existsSync(recordFile(proj))).toBe(false);
				expect(await retiredRows(handle, proj)).toEqual([
					{ by: "turn_end", basis: "no_blocker" },
				]);
				expect(handle.errors).toEqual([]);
			},
			TWO_SESSION_TIMEOUT_MS,
		);

		it(
			"still refuses a day-old record whose blocker is live, after a clean turn elsewhere, and names the file to fix",
			async () => {
				// The control (#4725 brief): the fix must not become "an old record
				// stops counting". The blocker's bytes are still on disk and nothing in
				// either session re-checked them.
				const { proj, target } = seed(
					fixture.root,
					"live-blocker",
					BLOCKING_FILE,
				);
				const first = await openGuardedSession(fixture.root, proj, [
					step(writeTarget(path.join(proj, "src", "other.ts"), CLEAN_FILE)),
					endTurn("turn 1 done"),
				]);
				seedRecord(proj, liveBlockerRecord(target));
				await first.prompt("write another file");
				expect(fs.existsSync(recordFile(proj))).toBe(true);

				const second = await first.restart({ reason: "new" }, commitThenEnd());
				await second.prompt("commit it");
				const verdict = lastBash(second.requests);
				expect(verdict.text).toContain(GATE_BLOCK);
				expect(verdict.text).not.toContain(RAN_MARKER);
				expect(verdict.isError).toBe(true);
				// The refusal names the file and an action that clears it (the next
				// case performs that action), never "start a fresh session".
				expect(verdict.text).toContain(path.join("src", "target.ts"));
				expect(verdict.text).toContain("write each file again");
				expect(verdict.text).not.toContain("fresh session");
				expect(second.errors).toEqual([]);
			},
			TWO_SESSION_TIMEOUT_MS,
		);

		it(
			"clears a day-old live-blocker record once the session fixes the file it names, and the next session commits",
			async () => {
				// RECURRENCE GUARDED: #4725: the action the refusal names must clear the
				// record. On master a clean write of the named file latched
				// `session_mismatch`/`cache_stale`, and the record refused every commit
				// in every later session.
				const { proj, target } = seed(fixture.root, "fix-it", BLOCKING_FILE);
				const first = await openGuardedSession(fixture.root, proj, [
					step(readTarget(target), "reading"),
					step(writeTarget(target, CLEAN_FILE), "fixing"),
					endTurn("turn 1 done"),
				]);
				seedRecord(proj, liveBlockerRecord(target));
				await first.prompt("fix the blocker");
				expect(fs.existsSync(recordFile(proj))).toBe(false);
				expect(await retiredRows(first, proj)).toEqual([
					{ by: "write", basis: "rechecked" },
				]);

				const second = await first.restart({ reason: "new" }, commitThenEnd());
				await second.prompt("commit it");
				expectRan(lastBash(second.requests));
				expect(second.errors).toEqual([]);
			},
			TWO_SESSION_TIMEOUT_MS,
		);

		it(
			"clears a day-old record the --lens-guard-off writer left at the first clean turn end, and the next turn commits",
			async () => {
				// RECURRENCE GUARDED: #4733 r1 F3. The `--lens-guard`-off writer's
				// record makes no claim; past the delivery window nothing consumed it,
				// a clean write latched `cache_stale`, the turn end kept it, and every
				// guarded commit in every session was refused.
				const { proj } = seed(fixture.root, "guard-off", CLEAN_FILE);
				const handle = await openGuardedSession(fixture.root, proj, [
					step(writeTarget(path.join(proj, "src", "clean.ts"), CLEAN_FILE)),
					endTurn("turn 1 done"),
					...commitThenEnd(),
				]);
				seedRecord(
					proj,
					JSON.parse(
						fs.readFileSync(
							path.join(
								import.meta.dirname,
								"fixtures/git-guard-records/4.4.4-guard-off-turn-end-findings.json",
							),
							"utf-8",
						),
					),
				);
				await handle.prompt("write a clean file");
				expect(fs.existsSync(recordFile(proj))).toBe(false);
				expect(await retiredRows(handle, proj)).toEqual([
					{ by: "turn_end", basis: "no_claim" },
				]);

				await handle.prompt("commit it");
				expectRan(lastBash(handle.requests));
				expect(handle.errors).toEqual([]);
			},
			TWO_SESSION_TIMEOUT_MS,
		);
	});
});

/**
 * #4941: the commit gate judges the repository being committed, not the
 * process.
 *
 * The defect: `--lens-guard`'s blocker latch lived once per process, so an
 * in-process subagent (#473) committing in repository B was refused for a
 * blocker its primary wrote in repository A, and the refusal named A's file.
 * The gate reads every session's records because the tree is shared (#4921,
 * `docs/invariants/git-guard-host.md`); the missing key was the tree, not the
 * session.
 *
 * Tier 2 (#4632): the BUILT extension in real pi `AgentSession`s, the model
 * scripted at the provider boundary. The second session starts while the
 * first is live, so `session_start` classifies it a concurrent secondary
 * (#4704). The primary raises its blocker by its own write; nothing is seeded.
 * Each project is a git checkout by the marker the gate resolves (`.git/HEAD`).
 *
 * Lane: ubuntu Unit tests.
 */
describe("#4941 commit gate by repo", () => {
	/** A git checkout holding one clean source file. */
	function repo(name: string): string {
		const dir = path.join(fixture.root, name, "proj");
		fs.mkdirSync(path.join(dir, "src"), { recursive: true });
		fs.writeFileSync(path.join(dir, "src", "seed.ts"), CLEAN_FILE);
		// The marker `resolveGitCheckout` reads; the gate spawns no git.
		fs.mkdirSync(path.join(dir, ".git"));
		fs.writeFileSync(path.join(dir, ".git", "HEAD"), "ref: refs/heads/main\n");
		return dir;
	}

	function lastBash(requests: readonly (readonly unknown[])[]): Received {
		const results = toolResults(
			(requests.at(-1) ?? []) as Parameters<typeof toolResults>[0],
			"bash",
		);
		return results.at(-1) ?? { text: "(no bash result)", isError: false };
	}

	/** The primary writes a blocker in `proj`; a secondary in `other` commits. */
	async function commitFromSecondary(
		proj: string,
		other: string,
		blocker: string | undefined,
	): Promise<Received> {
		const primary = await startPiSession({
			root: fixture.root,
			cwd: proj,
			flags: new Map(GUARDED_FLAGS),
			responses: [
				step(
					writeTarget(path.join(proj, "src", "bad.ts"), blocker ?? CLEAN_FILE),
					"writing",
				),
				endTurn("written"),
			],
		});
		const secondary = await startPiSession({
			root: fixture.root,
			cwd: other,
			flags: new Map(GUARDED_FLAGS),
			responses: [step(commitAttempt(), "committing"), endTurn("done")],
		});
		await primary.prompt("write the file");
		await secondary.prompt("commit it");
		const verdict = lastBash(secondary.requests);
		expect(primary.errors).toEqual([]);
		expect(secondary.errors).toEqual([]);
		await secondary.dispose();
		await primary.dispose();
		return verdict;
	}

	describe("#4941: a commit is gated by the blockers in its own repository", () => {
		it(
			"lets a secondary commit in repository B past the primary's blocker in repository A",
			{
				timeout: TWO_SESSION_TIMEOUT_MS,
			},
			async () => {
				// RECURRENCE GUARDED: #4941 (census C3): the secondary's `git commit`
				// in another repository came back `COMMIT BLOCKED` with the primary's
				// debugger blocker, and the marker never ran.
				const verdict = await commitFromSecondary(
					repo("a-other"),
					repo("b-other"),
					BLOCKING_FILE,
				);
				expect(verdict.text).not.toContain(GATE_BLOCK);
				expect(verdict.text).toContain(RAN_MARKER);
			},
		);

		it(
			"still refuses a secondary committing in the repository that holds the primary's blocker",
			{
				timeout: TWO_SESSION_TIMEOUT_MS,
			},
			async () => {
				// RECURRENCE GUARDED: #4941's other direction: the key is the tree, not
				// the session, so a subagent cannot commit over the primary's blocker
				// in the same repository (the gate reads every record, #4921).
				const proj = repo("same");
				const verdict = await commitFromSecondary(proj, proj, BLOCKING_FILE);
				expect(verdict.text).toContain(GATE_BLOCK);
				expect(verdict.text).toContain("Debugger statement");
				expect(verdict.text).not.toContain(RAN_MARKER);
			},
		);

		it(
			"commits in another repository when the primary is clean (the control)",
			{
				timeout: TWO_SESSION_TIMEOUT_MS,
			},
			async () => {
				const verdict = await commitFromSecondary(
					repo("a-clean"),
					repo("b-clean"),
					undefined,
				);
				expect(verdict.text).not.toContain(GATE_BLOCK);
				expect(verdict.text).toContain(RAN_MARKER);
			},
		);
	});
});

/**
 * #5997: a damaged `turn-end-findings` record refuses every `--lens-guard`
 * commit, and the remedy it printed ("write the affected files again") could
 * not clear it.
 *
 * The defect: `syncGitGuardRecord` latched `cache_malformed` and returned
 * whenever the session held no blocker and the stored record did not parse, so
 * no clean write ever replaced it (only a newly born blocker did). A record
 * with the mode bits 000 was read as `cache_malformed` too, so the
 * `cache_unreadable` label was unreachable.
 *
 * Tier 2 (#4632): the BUILT extension in a real pi `AgentSession`, the model
 * scripted at the provider boundary, the gate reached through the `tool_call`
 * hook on a bash `git commit` and the write through `tool_result`. The record
 * is seeded on disk after the session started and before its first prompt, the
 * order a new session meets one.
 *
 * Lane: ubuntu Unit tests.
 */
describe("#5997 damaged gate record", () => {
	/** One session with up to three round trips, each a real pi turn. */
	const CELL_TIMEOUT_MS = 60_000;
	const EARLIER_SESSION = "an-earlier-pi-session";
	const canChmod = process.platform !== "win32" && process.getuid?.() !== 0;

	function cacheFile(proj: string, name: string): string {
		return path.join(getProjectDataDir(proj), "cache", name);
	}
	const recordFile = (proj: string) =>
		cacheFile(proj, "turn-end-findings.json");
	const metaFile = (proj: string) =>
		cacheFile(proj, "turn-end-findings.meta.json");

	/** A record that carries a live blocker in `target` for another session. */
	function liveBlockerRecord(target: string): Record<string, unknown> {
		const blocker = `${target}: 🔴 STOP — 1 issue(s) must be fixed:\n  L3: Debugger statement`;
		return {
			content: blocker,
			blockerContent: blocker,
			blockingFiles: [target],
			hasBlockers: true,
			affectedFiles: [target],
			sessionId: EARLIER_SESSION,
			projectSeqStart: 0,
			projectSeqEnd: 1,
			fileSeqByPath: {},
			fileContentHashes: {},
			consumed: true,
		};
	}

	/** Write `data` as the record (fresh meta), then replace its bytes. */
	function seedRecord(proj: string, target: string, bytes?: string): string {
		new CacheManager(false).writeCache(
			"turn-end-findings",
			liveBlockerRecord(target),
			proj,
		);
		if (bytes !== undefined) fs.writeFileSync(recordFile(proj), bytes);
		return fs.readFileSync(recordFile(proj), "utf-8");
	}

	/** Every bash result the model received, in order. */
	function bashResults(handle: PiSession): Received[] {
		return toolResults(
			(handle.requests.at(-1) ?? []) as Parameters<typeof toolResults>[0],
			"bash",
		);
	}

	/** The `record_retired` rows the loaded copy wrote for `proj`. */
	async function retiredRows(
		handle: PiSession,
		proj: string,
	): Promise<Array<{ by: unknown; basis: unknown }>> {
		const read = await handle.latencyRows();
		expect(read.skipped).toBe(0);
		return read.rows.flatMap((row) => {
			const typed = row as {
				phase?: string;
				filePath?: string;
				metadata?: { by?: unknown; basis?: unknown };
			};
			return typed.phase === "record_retired" &&
				typed.filePath === normalizeLoggedPath(proj)
				? [{ by: typed.metadata?.by, basis: typed.metadata?.basis }]
				: [];
		});
	}

	/**
	 * Every `own-store-unreadable` row the loaded copy wrote, as its `fault`. A
	 * row's subject is bounded, so a long fixture path cannot name the cell; the
	 * cell counts the rows added since it started (`run`).
	 */
	async function allFaultRows(handle: PiSession): Promise<unknown[]> {
		const read = await handle.latencyRows();
		expect(read.skipped).toBe(0);
		return read.rows.flatMap((row) => {
			const typed = row as {
				phase?: string;
				metadata?: { kind?: string; fault?: string };
			};
			return typed.phase === "degradation_ledger" &&
				typed.metadata?.kind === "own-store-unreadable"
				? [typed.metadata?.fault]
				: [];
		});
	}

	/**
	 * The cell: a commit while the record is damaged (refused, across a turn
	 * end), then a clean write of a file and a second commit.
	 */
	async function run(
		name: string,
		damage: (proj: string, target: string) => void,
	): Promise<{
		handle: PiSession;
		proj: string;
		first: Received;
		last: Received;
		/** The `own-store-unreadable` faults this cell added. */
		faults: () => Promise<unknown[]>;
	}> {
		const { proj, target } = seed(fixture.root, name, BLOCKING_FILE);
		const handle = await openGuardedSession(fixture.root, proj, [
			step(commitAttempt(), "committing"),
			endTurn("turn 1 done"),
			step(writeTarget(path.join(proj, "src", "clean.ts"), CLEAN_FILE)),
			step(commitAttempt(), "committing again"),
			endTurn("turn 2 done"),
		]);
		const baseline = (await allFaultRows(handle)).length;
		damage(proj, target);
		await handle.prompt("commit it");
		const first = bashResults(handle).at(-1) ?? { text: "", isError: false };
		await handle.prompt("write a clean file, then commit");
		expect(handle.errors).toEqual([]);
		const last = bashResults(handle).at(-1) ?? { text: "", isError: false };
		return {
			handle,
			proj,
			first,
			last,
			faults: async () => (await allFaultRows(handle)).slice(baseline),
		};
	}

	const restores: Array<() => void> = [];
	afterEach(() => {
		for (const restore of restores.splice(0)) restore();
	});

	describe("#5997: a damaged turn-end-findings record has an exit", () => {
		// RECURRENCE GUARDED: #5997. The refusal latched `cache_malformed` on every
		// write and told the model to write files again, which changed nothing.
		it.each([
			["truncated", '{"content":"x","hasBlockers":tr', "unparseable"],
			["garbage", "not json \u0000\u0001 {{{", "unparseable"],
			["no content", "", "unparseable"],
		])(
			"%s: refuses, then a clean write replaces it once and the commit runs",
			async (label, bytes, fault) => {
				const { handle, proj, first, last, faults } = await run(
					"replace-" + label.replace(/\W/g, "-"),
					(p, target) => {
						seedRecord(p, target, bytes);
					},
				);
				expect(first.text).toContain(GATE_BLOCK);
				expect(first.text).toContain("(cache_malformed)");
				expect(first.text).not.toContain(RAN_MARKER);
				// The remedy names the exit that works, not "write the affected files".
				expect(first.text).toContain("holds nothing pi-lens can read");
				// The exit: the clean write took the record away, and the commit ran.
				expect(last.text).not.toContain(GATE_BLOCK);
				expect(last.text).toContain(RAN_MARKER);
				expect(fs.existsSync(recordFile(proj))).toBe(false);
				// One row for the damaged file this session, whatever the reads.
				expect(await faults()).toEqual([fault]);
				expect(await retiredRows(handle, proj)).toEqual([
					{ by: "write", basis: "damaged" },
				]);
			},
			CELL_TIMEOUT_MS,
		);

		it.skipIf(!canChmod)(
			"EACCES: reads as cache_unreadable and stays refused, bytes kept",
			async () => {
				let before = "";
				const { proj, first, last, faults } = await run(
					"unreadable",
					(p, target) => {
						before = seedRecord(p, target);
						fs.chmodSync(recordFile(p), 0o000);
						restores.push(() => fs.chmodSync(recordFile(p), 0o600));
					},
				);
				fs.chmodSync(recordFile(proj), 0o600);
				expect(first.text).toContain("(cache_unreadable)");
				expect(first.text).not.toContain("(cache_malformed)");
				// Nothing read it, so nothing replaces it: still refused, file intact.
				expect(last.text).toContain(GATE_BLOCK);
				expect(last.text).toContain("(cache_unreadable)");
				expect(last.text).not.toContain(RAN_MARKER);
				expect(fs.readFileSync(recordFile(proj), "utf-8")).toBe(before);
				expect(await faults()).toEqual(["unreadable"]);
			},
			CELL_TIMEOUT_MS,
		);

		it.each([
			[
				"an object with a wrong-typed field",
				(target: string) =>
					JSON.stringify({ ...liveBlockerRecord(target), sessionId: 7 }),
			],
			["an array", () => "[1,2]"],
			["a number", () => "42"],
		])(
			"wrong shape (%s): parsed, so it may hold a blocker: refused before and after, bytes kept",
			async (label, bytes) => {
				// RECURRENCE GUARDED: #4725 keeps a parsed non-record refused; the exit
				// must not widen to it ("a record that may hold a blocker keeps refusing").
				let before = "";
				const { proj, first, last, faults } = await run(
					"wrong-shape-" + label.replace(/\W/g, "-"),
					(p, target) => {
						before = seedRecord(p, target, bytes(target));
					},
				);
				for (const verdict of [first, last]) {
					expect(verdict.text).toContain(GATE_BLOCK);
					expect(verdict.text).not.toContain(RAN_MARKER);
				}
				expect(first.text).toContain("(cache_malformed)");
				expect(fs.readFileSync(recordFile(proj), "utf-8")).toBe(before);
				// It reads as JSON, so it is not a read fault.
				expect(await faults()).toEqual([]);
			},
			CELL_TIMEOUT_MS,
		);

		it(
			"a readable record that holds a live blocker is not replaced when only its meta does not parse",
			async () => {
				// The control (#5997 brief): the exit is for a record nothing can read,
				// never for one that says it holds a blocker.
				let before = "";
				const { proj, last } = await run("meta-damaged", (p, target) => {
					before = seedRecord(p, target);
					fs.writeFileSync(metaFile(p), '{"timestamp":"2026-');
				});
				expect(last.text).toContain(GATE_BLOCK);
				expect(last.text).not.toContain(RAN_MARKER);
				expect(fs.readFileSync(recordFile(proj), "utf-8")).toBe(before);
			},
			CELL_TIMEOUT_MS,
		);

		it(
			"a bad stamp beside truncated data: refuses, then a clean write replaces it once and the commit runs",
			async () => {
				// RECURRENCE GUARDED: #5997 review r1. The exit reads the data file alone.
				// A rule that required a valid meta would leave a record damaged in both
				// files with no exit.
				const { handle, proj, first, last, faults } = await run(
					"replace-bad-stamp",
					(p, target) => {
						seedRecord(p, target, '{"content":"x","hasBlockers":tr');
						fs.writeFileSync(metaFile(p), '{"timestamp":"not a date"}');
					},
				);
				expect(first.text).toContain(GATE_BLOCK);
				expect(first.text).toContain("(cache_malformed)");
				expect(first.text).not.toContain(RAN_MARKER);
				// The exit: the clean write took the record away, and the commit ran.
				expect(last.text).not.toContain(GATE_BLOCK);
				expect(last.text).toContain(RAN_MARKER);
				expect(fs.existsSync(recordFile(proj))).toBe(false);
				expect(await faults()).toEqual(["unparseable"]);
				expect(await retiredRows(handle, proj)).toEqual([
					{ by: "write", basis: "damaged" },
				]);
			},
			CELL_TIMEOUT_MS,
		);
	});
});
