/**
 * Two pi sessions in one process: whose blocker is it, and who is told?
 *
 * One file, because a file's first case pays 1 to 2 s to load the built
 * extension and a later one does not (#6553). Each case still starts its own
 * sessions in its own project, so the cases run in any order.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import { beforeAll, describe, expect, it } from "vitest";
import { CacheManager } from "../clients/cache-manager.js";
import { Type } from "../clients/deps/typebox.js";
import { getProjectDataDir } from "../clients/file-utils.js";
import {
	_resetMcpSessionContext,
	_resetTurnEndChain,
	acknowledgeTurnEnd,
	runTurnEnd,
	runTurnEndForIpc,
} from "../clients/mcp/session.js";
import { normalizeLoggedPath, toDisplayPath } from "../clients/path-utils.js";
import { RuntimeCoordinator } from "../clients/runtime-coordinator.js";
import {
	_resetTestRunnerDeliveryForTests,
	deliverTestRunnerFindings,
	stageTestRunnerDelivery,
} from "../clients/test-runner-delivery.js";
import { readDeliverySlot } from "../clients/turn-end-deliveries.js";
import {
	activateMarkTool,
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
	stripToolTexts,
	textBlocks,
	toolResults,
	warmGuardedSession,
	writeTarget,
} from "./support/pi-session-commit-gate.js";
import { findingEntries } from "./support/pi-session-findings.js";
import {
	fauxAssistantMessage,
	fauxText,
	fauxToolCall,
	type PiFauxReply,
	type PiSession,
	piSessionFixture,
	startPiSession,
} from "./support/pi-session.js";

const fixture = piSessionFixture();

/** Two or more real pi sessions a case: a cold first run took 5.1 s (#4733 r1 F8). */
const TWO_SESSION_TIMEOUT_MS = 60_000;

/**
 * #4738: the `turn-end-findings` record holds every session's blocker
 * sections, each with its owner, and a session's own new evidence replaces
 * only its own sections.
 *
 * The defect: the record was one slot with one owner. A second session's
 * blocker write (`syncGitGuardRecord`'s entries branch at `tool_result`, then
 * the turn-end composer) replaced the first session's blocker sections with
 * its own, without re-checking the files they name. Once the second session
 * fixed its own blocker, its record emptied and `git commit` under
 * `--lens-guard` ran with the first session's blocker never re-checked.
 *
 * Tier 2 (#4632): the BUILT extension in a real pi `AgentSession`, the model
 * scripted at the provider boundary, and the second session made by pi's own
 * `newSession` (`PiSession.restart({ reason: "new" })`, a new session id).
 * The first session's blocker is raised by the first session's own write of
 * a file whose bundled rule blocks; no record is seeded.
 *
 * The writers this drives, each red when its carry is cut (PR mutation
 * table): the second session's blocking write (`syncGitGuardRecord`, entries
 * branch), its fix (the same function, no entries), and its fix turn's
 * turn-end composer write. The composer's repeated-findings rewrite and its
 * read of a day-old record are not reached here: no turn of the second
 * session repeats its findings or meets a day-old record. (Before #4751 none
 * of its turns composed anything: its writes went to a partition its turn end
 * never read.) They are pinned with the real `handleTurnEnd` in
 * `tests/clients/turn-end-cap-consumed-state.test.ts`.
 *
 * Lane: ubuntu Unit tests.
 */
describe("#4738 blocker session owner", () => {
	function lastBash(handle: PiSession): Received {
		const results = toolResults(
			(handle.requests.at(-1) ?? []) as Parameters<typeof toolResults>[0],
			"bash",
		);
		return results.at(-1) ?? { text: "(no bash result)", isError: false };
	}

	/**
	 * Session A raises a blocker in `src/target.ts` and ends its turn; session B
	 * (pi's `newSession`) raises its own blocker in `src/other.ts`, fixes it, and
	 * commits.
	 */
	async function secondSessionFixesOnlyItsOwn(
		name: string,
	): Promise<{ verdict: Received; second: PiSession }> {
		const { proj, target } = seed(fixture.root, name, BLOCKING_FILE);
		const other = path.join(proj, "src", "other.ts");
		const first = await openGuardedSession(fixture.root, proj, raise(target));
		await first.prompt("raise the blocker");

		const second = await first.restart({ reason: "new" }, [
			step(writeTarget(other, BLOCKING_FILE), "raising mine"),
			endTurn("raised"),
			step(writeTarget(other, CLEAN_FILE), "fixing mine"),
			endTurn("fixed"),
			step(commitAttempt(), "committing"),
			endTurn("done"),
		]);
		await second.prompt("raise my own blocker");
		await second.prompt("fix my own blocker");
		await second.prompt("commit it");
		return { verdict: lastBash(second), second };
	}

	describe("#4738: a second session's blocker write keeps the first session's blocker", () => {
		it(
			"refuses the commit on the first session's blocker after the second session fixes only its own",
			async () => {
				// RECURRENCE GUARDED: #4738 (PR #4733's p2 residual). The second
				// session's own blocker write replaced the first session's section, so
				// fixing its own blocker emptied the record and the commit ran.
				const { verdict, second } = await secondSessionFixesOnlyItsOwn("fresh");
				expect(verdict.text).toContain(GATE_BLOCK);
				expect(verdict.text).not.toContain(RAN_MARKER);
				expect(verdict.isError).toBe(true);
				// The refusal names the first session's file, the one nothing re-checked.
				expect(verdict.text).toContain(path.join("src", "target.ts"));
				expect(second.errors).toEqual([]);
			},
			TWO_SESSION_TIMEOUT_MS,
		);
	});
});

/**
 * #4751: a session pi starts with `newSession` owns its own turn-end scope.
 *
 * The defect: the turn-state worklist (`turn-state.json`) has two readers of
 * one identity. `handleTurnEnd` classifies its session by the LIVE role (the
 * successor is the primary, so it reads the top-level envelope), while the
 * writer (`CacheManager.addModifiedRange` → `resolveTurnStatePartition`)
 * classifies by the PERSISTED envelope owner. A departing primary keeps that
 * envelope for successor replay, so after `newSession` its owner still named
 * the first session, the successor's write was filed under a secondary's
 * partition, and every turn end of the successor logged "no modified files":
 * its writes composed no turn-end findings and no turn-end blocker section.
 *
 * Tier 2 (#4632): the BUILT extension in a real pi `AgentSession`, the model
 * scripted at the provider boundary, the second session made by pi's own
 * `newSession` (`PiSession.restart({ reason: "new" })`, a new session id).
 * Each session raises its blocker by its own write; nothing is seeded.
 *
 * The second case is the claim's other direction: an in-process subagent in
 * the same project is its own activation (#4704), classified secondary, and
 * its turn_start must not take the envelope from the live primary. It runs
 * the way a subagent tool runs one: inside a primary tool call, before the
 * primary's write in the same turn (`executionMode: "sequential"` keeps pi's
 * order).
 *
 * Lane: ubuntu Unit tests.
 */
describe("#4751 newsession turn end scope", () => {
	interface BlockerSection {
		sessionId: string;
		blockerContent: string;
		blockingFiles: string[];
	}

	interface GuardRecord {
		sessionId?: string;
		blockerContent?: string;
		blockingFiles?: string[];
		carriedBlockers?: BlockerSection[];
	}

	function readRecord(proj: string): GuardRecord {
		const file = path.join(
			getProjectDataDir(proj),
			"cache",
			"turn-end-findings.json",
		);
		return JSON.parse(fs.readFileSync(file, "utf8")) as GuardRecord;
	}

	/**
	 * Every `user`-role text the model received in any request, prompts included.
	 * A turn-end finding rides the one request that follows its turn, and pi does
	 * not carry it into the next. This read the LAST request only, so it saw a
	 * finding only when a later duplicate turn end delivered it a second time
	 * (#4921); it reads them all.
	 */
	function userTexts(handle: PiSession): string[] {
		return handle.requests.flatMap((request) =>
			request
				.filter((message) => message.role === "user")
				.flatMap((message) => textBlocks(message)),
		);
	}

	/**
	 * A subagent tool: its call runs one prompt of the subagent session the case
	 * started, as an in-process subagent extension does. Sequential, so pi runs
	 * the assistant message's next tool call only after it returns.
	 */
	function subagentTool(subagent: () => PiSession | undefined): ToolDefinition {
		return {
			name: "run_subagent",
			label: "Run subagent",
			description: "Run one subagent turn.",
			parameters: Type.Object({}),
			executionMode: "sequential",
			async execute() {
				const handle = subagent();
				if (handle === undefined) throw new Error("no subagent started");
				await handle.prompt("look around");
				return {
					content: [{ type: "text", text: "subagent done" }],
					details: undefined,
				};
			},
		};
	}

	/**
	 * Session A raises a blocker in `src/target.ts`; session B (pi's
	 * `newSession`) writes a blocking `src/other.ts`, ends that turn, and runs one
	 * more turn, whose request carries whatever B's first turn end composed.
	 */
	async function newSessionWritesABlocker(name: string): Promise<{
		proj: string;
		first: string;
		second: PiSession;
	}> {
		const { proj, target } = seed(fixture.root, name, BLOCKING_FILE);
		const other = path.join(proj, "src", "other.ts");
		const firstSession = await openGuardedSession(
			fixture.root,
			proj,
			raise(target),
			[stripToolTexts(fixture.root)],
		);
		await firstSession.prompt("raise the blocker");
		const first = firstSession.session.sessionManager.getSessionId();
		const second = await firstSession.restart({ reason: "new" }, [
			step(writeTarget(other, BLOCKING_FILE), "raising mine"),
			endTurn("raised"),
			endTurn("listening"),
		]);
		await second.prompt("raise my own blocker");
		await second.prompt("anything else?");
		return { proj, first, second };
	}

	describe("#4751: a session pi starts with newSession owns its own turn-end scope", () => {
		it(
			"delivers the new session's turn-end findings for its own write and records its section under its id",
			{
				timeout: TWO_SESSION_TIMEOUT_MS,
			},
			async () => {
				// RECURRENCE GUARDED: #4751. After newSession the successor's write
				// went to a secondary's partition, so its turn end saw no modified
				// file: the model got no turn-end findings for src/other.ts and the
				// record held only the tool_result copy of B's blocker.
				const { proj, first, second } =
					await newSessionWritesABlocker("new-session");
				const secondId = second.session.sessionManager.getSessionId();
				expect(secondId).not.toBe(first);

				// The model's next request carries B's turn-end findings, naming the
				// file B wrote. Only the turn-end composer writes this header.
				const delivered = userTexts(second).join("\n");
				expect(delivered).toContain(
					`Unresolved from this turn — ${path.join("src", "other.ts")}`,
				);
				expect(delivered).toContain("Debugger statement");

				// The record's lead section is B's, written by B's turn end; A's
				// section is carried unchanged (#4749).
				const record = readRecord(proj);
				expect(record.sessionId).toBe(secondId);
				expect(record.blockerContent).toContain(
					`Unresolved from this turn — ${path.join("src", "other.ts")}`,
				);
				expect(record.carriedBlockers).toEqual([
					expect.objectContaining({
						sessionId: first,
						blockingFiles: [path.join(proj, "src", "target.ts")],
					}),
				]);
				expect(record.carriedBlockers?.[0]?.blockerContent).toContain(
					`Unresolved from this turn — ${path.join("src", "target.ts")}`,
				);

				// One claim row per session, never one per turn: A took the fresh
				// project's empty worklist, then B took it from A. The log is the
				// file's, so the rows are this case's project's.
				const { rows } = await second.latencyRows();
				const claims = rows.filter(
					(row) =>
						row.phase === "session_handoff_turn_state" &&
						row.filePath === normalizeLoggedPath(proj),
				);
				expect(claims).toEqual([
					expect.objectContaining({
						metadata: { arm: "empty", filesKept: 0, to: first },
					}),
					expect.objectContaining({
						metadata: expect.objectContaining({
							from: first,
							to: secondId,
							arm: "predecessor",
							filesKept: 0,
						}),
					}),
				]);
				expect(second.errors).toEqual([]);
			},
		);

		it(
			"keeps the primary's worklist when a subagent runs a turn inside the primary's writing turn",
			{
				timeout: TWO_SESSION_TIMEOUT_MS,
			},
			async () => {
				// RECURRENCE GUARDED: the claim is the primary's alone. A subagent's
				// turn_start claim would take the envelope from the live primary (a pi
				// owner of this process with another id), and the primary's write later
				// in the same turn would be filed under a partition: #4751's shape the
				// other way round.
				const { proj } = seed(fixture.root, "subagent", CLEAN_FILE);
				const mine = path.join(proj, "src", "mine.ts");
				let subagent: PiSession | undefined;
				const primary = await startPiSession({
					root: fixture.root,
					extraExtensions: { after: [stripToolTexts(fixture.root)] },
					cwd: proj,
					flags: new Map(GUARDED_FLAGS),
					customTools: [subagentTool(() => subagent)],
					responses: [
						endTurn("ready"),
						// One turn: the subagent runs, then the primary writes.
						fauxAssistantMessage([
							fauxText("delegating, then writing"),
							fauxToolCall("run_subagent", {}),
							writeTarget(mine, BLOCKING_FILE),
						]),
						endTurn("written"),
						endTurn("listening"),
					],
				});
				await primary.prompt("get ready");
				const primaryId = primary.session.sessionManager.getSessionId();
				// Started while the primary is live: a concurrent secondary (#4704).
				subagent = await startPiSession({
					root: fixture.root,
					cwd: proj,
					flags: new Map(GUARDED_FLAGS),
					responses: [endTurn("looked")],
				});
				await primary.prompt("delegate and write");
				await primary.prompt("anything else?");

				expect(subagent.requests).toHaveLength(1);
				expect(userTexts(primary).join("\n")).toContain(
					`Unresolved from this turn — ${path.join("src", "mine.ts")}`,
				);
				expect(readRecord(proj).sessionId).toBe(primaryId);
				// Only the primary claimed, once: the subagent's turn wrote no row.
				const { rows } = await primary.latencyRows();
				expect(
					rows
						.filter(
							(row) =>
								row.phase === "session_handoff_turn_state" &&
								row.filePath === normalizeLoggedPath(proj),
						)
						.map((row) => row.metadata),
				).toEqual([{ arm: "empty", filesKept: 0, to: primaryId }]);
				expect(primary.errors).toEqual([]);
				expect(subagent.errors).toEqual([]);
			},
		);
	});
});

/**
 * #4921: an inline blocker belongs to the session whose write recorded it.
 *
 * The defect: two sessions in one pi process (an in-process subagent, #473)
 * share the module-scope `RuntimeCoordinator`, whose inline-blocker map
 * carried no owner. A concurrent secondary's turn end read the whole map, so
 * a subagent that wrote only clean files was told "Unresolved from this turn"
 * about the primary's file, swept the primary's records against its own cwd,
 * persisted the PRIMARY's session sidecar into its own project's data dir,
 * and stamped its project's last-delivery record with the primary's
 * id (the reporter's two artifacts).
 *
 * Tier 2 (#4632): the BUILT extension in real pi `AgentSession`s, the model
 * scripted at the provider boundary. The second session starts while the
 * first is live, so `session_start` classifies it a concurrent secondary
 * (#4704). Each session raises what it raises by its own write; nothing is
 * seeded into a store. The same-root case is the one a cwd filter would
 * pass: both sessions work in one project.
 *
 * Lane: ubuntu Unit tests.
 */
describe("#4921 session owned blockers", () => {
	/** Every `user`-role text the model received, prompts and injections. */
	function userTexts(handle: PiSession): string {
		return handle.requests
			.flatMap((request) =>
				request
					.filter((message) => message.role === "user")
					.flatMap((message) => textBlocks(message)),
			)
			.join("\n");
	}

	/** One turn: write `target` with `content`, then end the turn. */
	function writeTurn(target: string, content: string): PiFauxReply[] {
		return [step(writeTarget(target, content), "writing"), endTurn("written")];
	}

	function project(name: string): string {
		const proj = path.join(fixture.root, name, "proj");
		fs.mkdirSync(path.join(proj, "src"), { recursive: true });
		fs.writeFileSync(path.join(proj, "src", "seed.ts"), CLEAN_FILE);
		return proj;
	}

	function cacheRecord(proj: string, name: string): { sessionId?: string } {
		const file = path.join(getProjectDataDir(proj), "cache", `${name}.json`);
		if (!fs.existsSync(file)) return {};
		const body = JSON.parse(fs.readFileSync(file, "utf8")) as {
			data?: { sessionId?: string };
			sessionId?: string;
		};
		return body.data ?? body;
	}

	/** Every session's delivery slot in the project (#5999 S1). */
	function deliverySlots(
		proj: string,
	): Record<string, { last?: { sessionId: string } }> {
		const file = path.join(
			getProjectDataDir(proj),
			"cache",
			"turn-end-deliveries.json",
		);
		if (!fs.existsSync(file)) return {};
		return (
			JSON.parse(fs.readFileSync(file, "utf8")) as {
				slots: Record<string, { last?: { sessionId: string } }>;
			}
		).slots;
	}

	interface GuardRecord {
		sessionId?: string;
		blockerContent?: string;
		carriedBlockers?: Array<{ sessionId: string; blockerContent: string }>;
	}

	describe("#4921: a concurrent session's turn end admits only its own inline blockers", () => {
		it(
			"keeps the primary's blocker, sidecar and dedupe stamp out of a secondary in another root",
			{
				timeout: TWO_SESSION_TIMEOUT_MS,
			},
			async () => {
				// RECURRENCE GUARDED: #4921 (probe X of the investigation). The
				// subagent in A wrote only clean files, yet its model read the
				// primary's B/src/bbad.ts blocker, A's data dir got the primary's
				// sidecar, and A's dedupe record carried the primary's id.
				const projA = project("xa");
				const projB = project("xb");
				const bad = path.join(projB, "src", "bbad.ts");
				const primary = await startPiSession({
					root: fixture.root,
					extraExtensions: { after: [stripToolTexts(fixture.root)] },
					cwd: projB,
					responses: [
						...writeTurn(bad, BLOCKING_FILE),
						endTurn("primary idle"),
					],
				});
				const secondary = await startPiSession({
					root: fixture.root,
					extraExtensions: { after: [stripToolTexts(fixture.root)] },
					cwd: projA,
					responses: [
						...writeTurn(path.join(projA, "src", "a1.ts"), CLEAN_FILE),
						...writeTurn(path.join(projA, "src", "a2.ts"), CLEAN_FILE),
						endTurn("secondary idle"),
					],
				});
				const primaryId = primary.session.sessionManager.getSessionId();
				const secondaryId = secondary.session.sessionManager.getSessionId();
				expect(secondaryId).not.toBe(primaryId);

				await primary.prompt("raise a blocker in B");
				for (const turn of ["a1", "a2", "idle"]) await secondary.prompt(turn);

				// The primary still gets its own blocker; the secondary never does.
				expect(userTexts(primary)).toContain(
					`Unresolved from this turn — ${path.join("src", "bbad.ts")}`,
				);
				expect(userTexts(secondary)).not.toContain("bbad.ts");

				// The secondary's turn ends swept none of the primary's records.
				const { rows } = await secondary.latencyRows();
				const sweeps = rows.filter(
					(row) =>
						row.filePath === normalizeLoggedPath(projA) &&
						(row.phase === "blocker_past_eof_sweep" ||
							row.phase === "blocker_freshness_sweep"),
				);
				expect(sweeps.length).toBeGreaterThan(0);
				expect(
					sweeps.map((row) => (row.metadata as { total?: number }).total),
				).toEqual(sweeps.map(() => 0));

				// No record of the primary's lands in A's project data dir.
				expect(
					fs.existsSync(
						path.join(
							getProjectDataDir(projA),
							"sessions",
							`${primaryId}.json`,
						),
					),
				).toBe(false);
				expect(deliverySlots(projA)).not.toHaveProperty(primaryId);
				expect(deliverySlots(projB)).toHaveProperty(primaryId);
				// The primary's own sidecar stays where its session lives.
				expect(
					fs.existsSync(
						path.join(
							getProjectDataDir(projB),
							"sessions",
							`${primaryId}.json`,
						),
					),
				).toBe(true);
				expect(primary.errors).toEqual([]);
				expect(secondary.errors).toEqual([]);
				await secondary.dispose();
				await primary.dispose();
			},
		);

		it(
			"keeps the primary's blocker out of a secondary in the same project, and its guard section under its own id",
			{
				timeout: TWO_SESSION_TIMEOUT_MS,
			},
			async () => {
				// RECURRENCE GUARDED: #4921's same-root shape, which a cwd filter
				// passes: a subagent in the primary's own project was handed the
				// primary's blocker beside its own. Under --lens-guard its turn end
				// must also file each blocker section under the session that owns it
				// (#4738's partitions), not label its own section with the primary's
				// id and drop the primary's.
				const proj = project("same");
				const mine = path.join(proj, "src", "mine.ts");
				const theirs = path.join(proj, "src", "theirs.ts");
				const primary = await startPiSession({
					root: fixture.root,
					extraExtensions: { after: [stripToolTexts(fixture.root)] },
					cwd: proj,
					flags: new Map(GUARDED_FLAGS),
					responses: [...writeTurn(mine, BLOCKING_FILE), endTurn("idle")],
				});
				const secondary = await startPiSession({
					root: fixture.root,
					extraExtensions: { after: [stripToolTexts(fixture.root)] },
					cwd: proj,
					flags: new Map(GUARDED_FLAGS),
					responses: [
						...writeTurn(theirs, BLOCKING_FILE),
						// The same bytes again: the same findings, deduplicated (#4925).
						...writeTurn(theirs, BLOCKING_FILE),
						endTurn("secondary idle"),
					],
				});
				const primaryId = primary.session.sessionManager.getSessionId();
				const secondaryId = secondary.session.sessionManager.getSessionId();

				await primary.prompt("raise a blocker");
				await secondary.prompt("raise another");
				await secondary.prompt("write it again");
				await secondary.prompt("anything else?");

				expect(userTexts(primary)).toContain(
					`Unresolved from this turn — ${path.join("src", "mine.ts")}`,
				);
				// The secondary is told about its own blocker once, and only that one:
				// its last delivery is its own slot's (#5999 S1), so its
				// unchanged second turn is not delivered again.
				const theirsHeader = `Unresolved from this turn — ${path.join("src", "theirs.ts")}`;
				expect(
					findingEntries(secondary).filter(({ content }) =>
						content.includes(theirsHeader),
					),
				).toHaveLength(1);
				expect(userTexts(secondary)).not.toContain("mine.ts");
				const slots = deliverySlots(proj);
				expect(slots[secondaryId]?.last?.sessionId).toBe(secondaryId);
				expect(slots[primaryId]?.last?.sessionId).toBe(primaryId);

				// Each session's section sits under its own id in the gate record.
				const record = cacheRecord(proj, "turn-end-findings") as GuardRecord;
				const sections = [
					{
						sessionId: record.sessionId,
						blockerContent: record.blockerContent,
					},
					...(record.carriedBlockers ?? []),
				];
				const sectionOf = (id: string) =>
					sections.find((section) => section.sessionId === id)?.blockerContent;
				expect(sectionOf(primaryId)).toContain("mine.ts");
				expect(sectionOf(primaryId)).not.toContain("theirs.ts");
				expect(sectionOf(secondaryId)).toContain("theirs.ts");
				expect(sectionOf(secondaryId)).not.toContain("mine.ts");
				expect(primary.errors).toEqual([]);
				expect(secondary.errors).toEqual([]);
				await secondary.dispose();
				await primary.dispose();
			},
		);
	});
});

/**
 * #4943 R1: the project's one turn-end delivery slot answers to the session
 * that staged it.
 *
 * The defect: a turn end stages its message in the per-project
 * `turn-end-findings` record, and the `context` hook of the NEXT request
 * consumes it (`consumeTurnEndFindings`, `clients/runtime-context.ts`). Two
 * sessions in one pi process (an in-process subagent, #473) share that slot,
 * and the hook took whatever was staged, whoever staged it: the primary's
 * next request received the subagent's blocker, marked it consumed, and the
 * subagent's own next request received nothing.
 *
 * Tier 2 (#4632): the BUILT extension in real pi `AgentSession`s, the model
 * scripted at the provider boundary. The second session starts while the
 * first is live, so `session_start` classifies it a concurrent secondary
 * (#4704). A session's LAST turn end (the reply with no tool call) stages its
 * blocker for the session's next request, which only the next prompt makes,
 * so the other session's request runs in between.
 *
 * The sibling slot, `test-runner-findings`, is addressed the same way: the
 * runner's delivery is made eligible for the session whose turn end ran it,
 * and the request hook must read it as that session (#4961 review F1).
 *
 * A blocker its tool result still shows makes no turn-end message (#6599), so
 * the sessions here lose those texts (`stripToolTexts`).
 *
 * Lane: ubuntu Unit tests.
 */
describe("#4943 turn end delivery slot", () => {
	/** The heading the turn end gives a blocker its own turn wrote. */
	const UNRESOLVED = "Unresolved from this turn";
	const MINE = path.join("src", "mine.ts");
	const THEIRS = path.join("src", "theirs.ts");

	function project(name: string): string {
		const proj = path.join(fixture.root, name, "proj");
		fs.mkdirSync(path.join(proj, "src"), { recursive: true });
		fs.writeFileSync(path.join(proj, "src", "seed.ts"), CLEAN_FILE);
		return proj;
	}

	/** The `user`-role text of the requests from index `from` on. */
	function userTextsFrom(handle: PiSession, from: number): string {
		return handle.requests
			.slice(from)
			.flatMap((request) =>
				request
					.filter((message) => message.role === "user")
					.flatMap((message) => textBlocks(message)),
			)
			.join("\n");
	}

	/**
	 * The `degradation_ledger` rows the copy wrote when a request left the slot's
	 * message for `subject`, the session it is addressed to (#4961 review F4).
	 */
	async function addressedElsewhereRows(
		handle: PiSession,
		subject: string,
	): Promise<unknown[]> {
		const { rows, skipped } = await handle.latencyRows();
		expect(skipped).toBe(0);
		return (
			rows as Array<{
				phase?: string;
				metadata?: { kind?: string; subject?: string };
			}>
		).filter(
			(row) =>
				row.phase === "degradation_ledger" &&
				row.metadata?.kind === "turn-end-delivery-addressed-elsewhere" &&
				row.metadata?.subject === subject,
		);
	}

	/** The default flag set: `GUARDED_FLAGS` with the commit gate off. */
	const UNGUARDED_FLAGS = GUARDED_FLAGS.filter(
		([name]) => name !== "lens-guard",
	);

	/**
	 * The primary and a subagent in `proj`. The subagent writes a blocking
	 * `src/theirs.ts`; while its next reply is pending the primary runs a whole
	 * prompt that writes a blocking `src/mine.ts`, as two concurrent sessions
	 * do. The primary's turn end lands between the subagent's two, so the
	 * subagent's last turn end is not a repeat of its first. The subagent runs
	 * with context injection off, so its blocker stays staged (#5905: with it on,
	 * the turn end hands the blocker to pi at once); `readsNow` switches it on.
	 */
	async function stageSubagentBlocker(
		proj: string,
		flags: ReadonlyArray<[string, boolean]>,
		primaryReplies: readonly PiFauxReply[],
		secondaryReplies: readonly PiFauxReply[],
	): Promise<{ primary: PiSession; secondary: PiSession }> {
		const mine = path.join(proj, "src", "mine.ts");
		const theirs = path.join(proj, "src", "theirs.ts");
		const primary = await startPiSession({
			root: fixture.root,
			extraExtensions: { after: [stripToolTexts(fixture.root)] },
			cwd: proj,
			flags: new Map(flags),
			responses: [
				step(writeTarget(mine, BLOCKING_FILE), "writing"),
				endTurn("primary wrote"),
				...primaryReplies,
			],
		});
		const secondary = await startPiSession({
			root: fixture.root,
			extraExtensions: { after: [stripToolTexts(fixture.root)] },
			cwd: proj,
			flags: new Map([...flags, ["no-lens-context", true]]),
			responses: [
				step(writeTarget(theirs, BLOCKING_FILE), "writing"),
				async () => {
					await primary.prompt("write mine");
					return fauxAssistantMessage(fauxText("secondary wrote"));
				},
				...secondaryReplies,
			],
		});
		await secondary.prompt("write theirs");
		// The primary's own blocker reached the primary.
		expect(userTextsFrom(primary, 0)).toContain(`${UNRESOLVED} — ${MINE}`);
		return { primary, secondary };
	}

	/** Switches the subagent's context injection on: its next prompt reads. */
	const readsNow = (secondary: PiSession): Promise<void> =>
		secondary.prompt("/lens-context-toggle");

	describe("#4943 R1: a staged turn-end message reaches only the session that staged it", () => {
		for (const [mode, flags] of [
			["--lens-guard", GUARDED_FLAGS],
			["default flags", UNGUARDED_FLAGS],
		] as const) {
			it(
				`keeps a subagent's staged blocker from the primary's request and hands it to the subagent's (${mode})`,
				{
					timeout: TWO_SESSION_TIMEOUT_MS,
				},
				async () => {
					// RECURRENCE GUARDED: #4943 R1 (the #4953 review F1). The primary's
					// request consumed the subagent's staged blocker from the shared
					// per-project slot, and the subagent's next request got nothing.
					const { primary, secondary } = await stageSubagentBlocker(
						project(mode === "--lens-guard" ? "guarded" : "default"),
						flags,
						[
							endTurn("primary looks again"),
							endTurn("primary looks once more"),
						],
						[endTurn("secondary reads its own")],
					);
					const primaryBefore = primary.requests.length;
					await primary.prompt("anything new?");
					await primary.prompt("and now?");
					expect(userTextsFrom(primary, primaryBefore)).not.toContain(
						"theirs.ts",
					);
					// RECURRENCE GUARDED: #4961 review F4. The primary's requests
					// skipped the subagent's message and left no record, so a skip
					// read the same as an empty slot. One row per addressee, not one
					// per skipping request: both prompts above skip it.
					expect(
						await addressedElsewhereRows(
							primary,
							secondary.session.sessionManager.getSessionId(),
						),
					).toHaveLength(1);

					await readsNow(secondary);
					const secondaryBefore = secondary.requests.length;
					await secondary.prompt("anything new?");
					const secondaryNext = userTextsFrom(secondary, secondaryBefore);
					expect(secondaryNext).toContain(`${UNRESOLVED} — ${THEIRS}`);
					expect(secondaryNext).not.toContain("mine.ts");

					expect(primary.errors).toEqual([]);
					expect(secondary.errors).toEqual([]);
					await secondary.dispose();
					await primary.dispose();
				},
			);
		}

		it(
			"keeps a subagent's staged blocker from the MCP host's Stop pass and lens_turn_end, and hands it to the subagent",
			{
				timeout: TWO_SESSION_TIMEOUT_MS,
			},
			async () => {
				// RECURRENCE GUARDED: #4943 R2 (the #4961 remainder). The MCP host
				// read the project's slot with no reader identity, so a Stop pass in
				// the same project rendered a pi session's staged blocker to the MCP
				// client as a historical finding, its acknowledge consumed it, and
				// the pi session's next request got nothing. The MCP server here is
				// this test process's own copy, beside the pi sessions' loaded one:
				// the two share only the project cache, as two processes do.
				const proj = project("mcp");
				const { primary, secondary } = await stageSubagentBlocker(
					proj,
					UNGUARDED_FLAGS,
					[],
					[
						step(
							writeTarget(path.join(proj, "src", "theirs2.ts"), BLOCKING_FILE),
							"writing again",
						),
						endTurn("secondary wrote again"),
						endTurn("secondary reads its own"),
					],
				);
				// The shared record now holds the subagent's message, not the primary's.
				await secondary.prompt("write theirs2");
				const record = path.join(
					getProjectDataDir(proj),
					"cache",
					"turn-end-findings.json",
				);
				const staged = fs.readFileSync(record, "utf8");
				expect(JSON.parse(staged)).toMatchObject({
					deliverTo: secondary.session.sessionManager.getSessionId(),
				});
				expect(JSON.parse(staged)).not.toHaveProperty("consumed", true);
				_resetMcpSessionContext();
				_resetTurnEndChain();
				try {
					const stop = await runTurnEndForIpc(proj);
					expect(stop.outcome.turnEnd ?? "").not.toContain("theirs.ts");
					if (stop.deliveryId !== undefined)
						expect(acknowledgeTurnEnd(proj, stop.deliveryId)).toBe(true);
					const tool = await runTurnEnd(proj);
					expect(tool.turnEnd ?? "").not.toContain("theirs.ts");
					expect(fs.readFileSync(record, "utf8")).toBe(staged);
				} finally {
					_resetTurnEndChain();
					_resetMcpSessionContext();
				}

				await readsNow(secondary);
				const secondaryBefore = secondary.requests.length;
				await secondary.prompt("anything new?");
				expect(userTextsFrom(secondary, secondaryBefore)).toContain(
					`${UNRESOLVED} — ${THEIRS}`,
				);
				expect(primary.errors).toEqual([]);
				expect(secondary.errors).toEqual([]);
				await secondary.dispose();
				await primary.dispose();
			},
		);

		it(
			"hands the subagent its blocker when the primary's turn end writes over the staged one first",
			{
				timeout: TWO_SESSION_TIMEOUT_MS,
			},
			async () => {
				// In flight: the subagent's blocker is staged, then the primary's next
				// turn end writes its own message over the project's record before the
				// subagent asks. The subagent's next request finds the primary's
				// message there and leaves it, and takes its own from its slot (#5999
				// S1), as does the prompt after that. The primary never does.
				const proj = project("overwrite");
				const { primary, secondary } = await stageSubagentBlocker(
					proj,
					GUARDED_FLAGS,
					[
						step(
							writeTarget(path.join(proj, "src", "mine2.ts"), BLOCKING_FILE),
							"writing again",
						),
						endTurn("primary wrote again"),
					],
					[endTurn("secondary looks"), endTurn("secondary looks again")],
				);
				const primaryBefore = primary.requests.length;
				await primary.prompt("write mine2");
				expect(userTextsFrom(primary, primaryBefore)).toContain(
					`${UNRESOLVED} — ${path.join("src", "mine2.ts")}`,
				);
				expect(userTextsFrom(primary, 0)).not.toContain("theirs.ts");

				await readsNow(secondary);
				for (const prompt of ["anything new?", "and again?"]) {
					const secondaryBefore = secondary.requests.length;
					await secondary.prompt(prompt);
					const secondaryNext = userTextsFrom(secondary, secondaryBefore);
					expect(secondaryNext, prompt).toContain(`${UNRESOLVED} — ${THEIRS}`);
					expect(secondaryNext, prompt).not.toContain("mine");
				}

				expect(primary.errors).toEqual([]);
				expect(secondary.errors).toEqual([]);
				await secondary.dispose();
				await primary.dispose();
			},
		);

		it(
			"keeps the subagent's staged blocker for the subagent across the primary's /new",
			{
				timeout: TWO_SESSION_TIMEOUT_MS,
			},
			async () => {
				// In flight: the subagent's blocker is staged, then the primary is
				// replaced (pi's newSession: a session_shutdown and a new
				// session_start in the process). The new primary's first request is
				// not the subagent's, and the subagent's next request still is.
				const { primary, secondary } = await stageSubagentBlocker(
					project("replaced"),
					GUARDED_FLAGS,
					[],
					[endTurn("secondary reads its own")],
				);
				const successor = await primary.restart({ reason: "new" }, [
					endTurn("fresh start"),
				]);
				await successor.prompt("hello");
				expect(userTextsFrom(successor, 0)).not.toContain("theirs.ts");

				await readsNow(secondary);
				const secondaryBefore = secondary.requests.length;
				await secondary.prompt("anything new?");
				expect(userTextsFrom(secondary, secondaryBefore)).toContain(
					`${UNRESOLVED} — ${THEIRS}`,
				);

				expect(successor.errors).toEqual([]);
				expect(secondary.errors).toEqual([]);
				await secondary.dispose();
				await successor.dispose();
			},
		);

		it(
			"hands a subagent the test-runner findings its own turn end made eligible, not the primary",
			{
				timeout: TWO_SESSION_TIMEOUT_MS,
			},
			async () => {
				// RECURRENCE GUARDED: #4961 review F1. The request hook read the
				// sibling `test-runner-findings` slot as `runtime.telemetrySessionId`,
				// which a concurrent secondary never pins, so the subagent's own
				// eligible delivery read as another session's and reached no one.
				const proj = project("test-runner");
				const primary = await startPiSession({
					root: fixture.root,
					extraExtensions: { after: [stripToolTexts(fixture.root)] },
					cwd: proj,
					flags: new Map(GUARDED_FLAGS),
					responses: [endTurn("primary looks")],
				});
				const secondary = await startPiSession({
					root: fixture.root,
					extraExtensions: { after: [stripToolTexts(fixture.root)] },
					cwd: proj,
					flags: new Map(GUARDED_FLAGS),
					responses: [endTurn("secondary reads its own")],
				});
				const secondaryId = secondary.session.sessionManager.getSessionId();
				// The subagent's turn end ran the suite and its idle boundary made
				// the result eligible: the runner's record, then the real
				// staging and eligibility writers, keyed to the subagent's session.
				const cacheManager = new CacheManager(false);
				const runtime = new RuntimeCoordinator();
				const failure = "FAIL src/theirs.test.ts > adds";
				cacheManager.writeCache(
					"test-runner-findings",
					{ content: failure, testRunGeneration: 3 },
					proj,
				);
				stageTestRunnerDelivery({
					cwd: proj,
					sessionId: secondaryId,
					generation: 3,
					targetCount: 1,
					hasFindings: true,
				});
				deliverTestRunnerFindings({
					ctx: { cwd: proj, isIdle: () => true },
					cacheManager,
					runtime,
					sessionId: secondaryId,
				});
				_resetTestRunnerDeliveryForTests();
				expect(
					cacheManager.readCache<{ deliveryEligible?: { sessionId?: string } }>(
						"test-runner-findings",
						proj,
					)?.data?.deliveryEligible?.sessionId,
				).toBe(secondaryId);

				await primary.prompt("anything new?");
				expect(userTextsFrom(primary, 0)).not.toContain(failure);

				await secondary.prompt("anything new?");
				expect(userTextsFrom(secondary, 0)).toContain(failure);

				expect(primary.errors).toEqual([]);
				expect(secondary.errors).toEqual([]);
				await secondary.dispose();
				await primary.dispose();
			},
		);
	});
});

/**
 * #5987: a pi session beside a live process that holds the project worklist
 * still gets its own turn end.
 *
 * The defect: `turn-state.json` had one live owner. With an MCP server mid-turn
 * holding it, pi's write was refused from the worklist and pi's turn end
 * returned before any work, so the next request carried no `Unresolved from
 * this turn` section for the blocker pi had just written (the lifecycle
 * audit's probe ran a real `mcp/server.js` as the holder). The holder here is
 * that server's record: an `mcp` owner whose pid is a real live process other
 * than this one (`process.ppid`), so the liveness probe answers through the
 * real `process.kill(pid, 0)` and no server is spawned.
 *
 * Tier 2 (#4632): the BUILT extension in a real pi `AgentSession`, the model
 * scripted at the provider boundary.
 *
 * Lane: ubuntu Unit tests.
 */
describe("#5987 foreign owner turn end", () => {
	/** One real pi session; the sibling one-session files budget 60 s. */
	const SESSION_TIMEOUT_MS = 60_000;

	function holdWorklist(proj: string, held: string): void {
		const now = new Date().toISOString();
		const dir = getProjectDataDir(proj);
		fs.mkdirSync(dir, { recursive: true });
		fs.writeFileSync(
			path.join(dir, "turn-state.json"),
			JSON.stringify({
				files: {
					[path.relative(proj, held)]: {
						modifiedRanges: [{ start: 1, end: 5 }],
						importsChanged: true,
						lastEdit: now,
					},
				},
				turnCycles: 0,
				maxCycles: 3,
				lastUpdated: now,
				sessionId: `mcp-${process.ppid}`,
				owner: {
					kind: "mcp",
					id: `mcp-${process.ppid}`,
					pid: process.ppid,
					lastSeen: now,
				},
			}),
		);
	}

	describe("#5987: pi's turn end beside a live worklist holder", () => {
		// RECURRENCE GUARDED: #5987. pi's turn end returned early beside a live
		// MCP holder, and the blocker it had just written reached no turn end.
		it(
			"delivers its own turn-end blocker and leaves the holder's worklist",
			async () => {
				const { proj, target } = seed(fixture.root, "held", CLEAN_FILE);
				const held = path.join(proj, "src", "held.ts");
				fs.writeFileSync(held, CLEAN_FILE);
				const pi = await startPiSession({
					root: fixture.root,
					extraExtensions: { after: [stripToolTexts(fixture.root)] },
					cwd: proj,
					flags: new Map(GUARDED_FLAGS),
					responses: [
						step(writeTarget(target, BLOCKING_FILE), "writing"),
						endTurn("written"),
						endTurn("listening"),
					],
				});
				holdWorklist(proj, held);

				await pi.prompt("write the blocker");
				await pi.prompt("anything else?");

				const next = (pi.requests.at(-1) ?? [])
					.filter((message) => message.role === "user")
					.flatMap((message) => textBlocks(message))
					.join("\n");
				expect(next).toContain("Unresolved from this turn");
				const state = JSON.parse(
					fs.readFileSync(
						path.join(getProjectDataDir(proj), "turn-state.json"),
						"utf8",
					),
				) as { files: Record<string, unknown>; owner?: { id: string } };
				expect(Object.keys(state.files)).toEqual([path.relative(proj, held)]);
				expect(state.owner?.id).toBe(`mcp-${process.ppid}`);
				expect(pi.errors).toEqual([]);
			},
			SESSION_TIMEOUT_MS,
		);
	});

	describe("#5987: a primary's pending partition passes to its newSession successor", () => {
		// RECURRENCE GUARDED: #5994 Greptile PRRT_kwDORt8rec7B93vF. A primary that
		// wrote beside a live MCP holder kept its files in its own partition. It
		// left with them pending (a turn cut before its turn end), and its
		// successor's claim checked only the envelope, so they were never replayed.
		it(
			"hands the departed primary's partition to the successor's claim",
			async () => {
				const { proj } = seed(fixture.root, "handoff", CLEAN_FILE);
				const held = path.join(proj, "src", "held.ts");
				const pending = path.join(proj, "src", "pending.ts");
				fs.writeFileSync(held, CLEAN_FILE);
				fs.writeFileSync(pending, CLEAN_FILE);
				const first = await startPiSession({
					root: fixture.root,
					cwd: proj,
					flags: new Map(GUARDED_FLAGS),
					responses: [],
				});
				const firstId = first.session.sessionManager.getSessionId();
				holdWorklist(proj, held);
				const statePath = path.join(getProjectDataDir(proj), "turn-state.json");
				const state = JSON.parse(fs.readFileSync(statePath, "utf8"));
				const now = new Date().toISOString();
				state.sessions = {
					[firstId]: {
						files: {
							"src/pending.ts": {
								modifiedRanges: [{ start: 1, end: 1 }],
								importsChanged: false,
								lastEdit: now,
							},
						},
						turnCycles: 0,
						maxCycles: 3,
						lastUpdated: now,
						sessionId: firstId,
						owner: { kind: "pi", id: firstId, pid: process.pid, lastSeen: now },
					},
				};
				fs.writeFileSync(statePath, JSON.stringify(state));

				const second = await first.restart({ reason: "new" }, [
					endTurn("nothing to do"),
				]);
				await second.prompt("carry on");

				const secondId = second.session.sessionManager.getSessionId();
				const { rows } = await second.latencyRows();
				const claims = rows.filter(
					(row) =>
						row.phase === "session_handoff_turn_state" &&
						row.filePath === normalizeLoggedPath(proj),
				);
				expect(claims).toContainEqual(
					expect.objectContaining({
						metadata: {
							from: firstId,
							arm: "partition",
							filesKept: 1,
							to: secondId,
						},
					}),
				);
				const after = JSON.parse(fs.readFileSync(statePath, "utf8")) as {
					files: Record<string, unknown>;
					sessions?: Record<string, unknown>;
				};
				expect(after.sessions?.[firstId]).toBeUndefined();
				expect(Object.keys(after.files)).toEqual([path.relative(proj, held)]);
				expect(second.errors).toEqual([]);
			},
			SESSION_TIMEOUT_MS,
		);
	});
});

/**
 * #5999 S1 (blocker audit N3): a turn-end message waits for its own session,
 * whatever another session in the same project stages meanwhile.
 *
 * The defect: the project held ONE turn-end message and ONE last-delivery
 * signature. A second session's turn end replaced both, so the first session's
 * next request carried nothing, and its read-only turn ends returned early
 * because the signature named the other session: the blocker was never
 * composed again.
 *
 * Tier 2 (#4632): the BUILT extension in two real pi `AgentSession`s in one
 * project, the model scripted at the provider boundary.
 *
 * Lane: ubuntu Unit tests.
 */
describe("#5999 addressee slots", () => {
	beforeAll(() => warmGuardedSession(fixture.root));

	const P_FILE = path.join("src", "mine.ts");
	const S_FILE = path.join("src", "theirs.ts");
	const HEADER = (file: string): string =>
		`Unresolved from this turn — ${file}`;

	/** The default flag set: `GUARDED_FLAGS` with the commit gate off. */
	const UNGUARDED_FLAGS = GUARDED_FLAGS.filter(
		([name]) => name !== "lens-guard",
	);

	function project(name: string): string {
		const proj = path.join(fixture.root, name, "proj");
		fs.mkdirSync(path.join(proj, "src"), { recursive: true });
		fs.writeFileSync(path.join(proj, "src", "seed.ts"), CLEAN_FILE);
		return proj;
	}

	function open(
		proj: string,
		flags: ReadonlyArray<[string, boolean]>,
		responses: readonly PiFauxReply[],
	): Promise<PiSession> {
		return startPiSession({
			root: fixture.root,
			extraExtensions: { after: [stripToolTexts(fixture.root)] },
			cwd: proj,
			flags: new Map(flags),
			responses,
		});
	}

	/** One prompt, and the `user`-role text of every request it made. */
	async function ask(handle: PiSession, prompt: string): Promise<string> {
		const before = handle.requests.length;
		await handle.prompt(prompt);
		return handle.requests
			.slice(before)
			.flatMap((request) =>
				request
					.filter((message) => message.role === "user")
					.flatMap((message) => textBlocks(message)),
			)
			.join("\n");
	}

	const raise = (proj: string, file: string): PiFauxReply[] => [
		step(writeTarget(path.join(proj, file), BLOCKING_FILE), "writing"),
		endTurn("wrote"),
	];

	describe("#5999 S1: a replaced turn-end message still reaches its own session", () => {
		for (const [mode, flags] of [
			["--lens-guard", GUARDED_FLAGS],
			["default flags", UNGUARDED_FLAGS],
		] as const) {
			it(
				`P's next prompts carry P's blocker after S's turn end took the record (${mode})`,
				{
					timeout: TWO_SESSION_TIMEOUT_MS,
				},
				async () => {
					// RECURRENCE GUARDED: #5999 N3. S's turn end replaced the one staged
					// message and the one last-delivery signature, so P's next request
					// carried nothing (first prompt) and P's read-only turn end composed
					// nothing for the one after (second prompt).
					const proj = project(mode === "--lens-guard" ? "guarded" : "default");
					const p = await open(proj, flags, [
						...raise(proj, P_FILE),
						endTurn("looks"),
						endTurn("looks again"),
					]);
					const s = await open(proj, flags, [
						...raise(proj, S_FILE),
						endTurn("s looks"),
					]);
					expect(await ask(p, "raise")).toContain(
						HEADER(toDisplayPath(P_FILE)),
					);
					expect(await ask(s, "raise another")).toContain(
						HEADER(toDisplayPath(S_FILE)),
					);

					const first = await ask(p, "anything new?");
					const second = await ask(p, "and now?");
					const theirs = await ask(s, "anything new?");
					expect({
						first: first.includes(HEADER(toDisplayPath(P_FILE))),
						second: second.includes(HEADER(toDisplayPath(P_FILE))),
						theirs: theirs.includes(HEADER(toDisplayPath(S_FILE))),
					}).toEqual({ first: true, second: true, theirs: true });
					// Each session still reads only its own.
					expect(first + second).not.toContain("theirs.ts");
					expect(theirs).not.toContain("mine.ts");

					expect(p.errors).toEqual([]);
					expect(s.errors).toEqual([]);
					await s.dispose();
					await p.dispose();
				},
			);
		}

		it(
			"an ended subagent gives up its slot, and the primary's survives its own reload",
			{
				timeout: TWO_SESSION_TIMEOUT_MS,
			},
			async () => {
				// RECURRENCE GUARDED: #5999 S1. A subagent's last turn end stages a
				// message no request will take; left behind, sixteen of them push an
				// idle session's waiting message past the store's cap. A reload keeps
				// the session id, so that session is still owed its message.
				const proj = project("ends");
				const p = await open(proj, GUARDED_FLAGS, raise(proj, P_FILE));
				const s = await open(proj, GUARDED_FLAGS, raise(proj, S_FILE));
				// With injection off the message waits (#5905: on, pi's transcript takes
				// it at the turn end).
				for (const [session, prompt] of [
					[p, "raise"],
					[s, "raise another"],
				] as const) {
					await session.prompt("/lens-context-toggle");
					await session.prompt(prompt);
				}
				const pId = p.session.sessionManager.getSessionId();
				const sId = s.session.sessionManager.getSessionId();
				expect(readDeliverySlot(proj, pId).staged?.content).toContain(
					toDisplayPath(P_FILE),
				);
				expect(readDeliverySlot(proj, sId).staged?.content).toContain(
					toDisplayPath(S_FILE),
				);

				await s.dispose();
				expect(readDeliverySlot(proj, sId)).toEqual({});

				const reloaded = await p.restart({ reason: "reload" }, [
					endTurn("back"),
				]);
				expect(readDeliverySlot(proj, pId).staged?.content).toContain(
					toDisplayPath(P_FILE),
				);
				expect(reloaded.errors).toEqual([]);
				await reloaded.dispose();
			},
		);
	});

	describe("#5999 S1: a blocker that is gone leaves its session's waiting message", () => {
		it(
			"P's next prompt names only its live blocker after S fixed the other and took the record",
			{
				timeout: TWO_SESSION_TIMEOUT_MS,
			},
			async () => {
				// RECURRENCE GUARDED: PR #6075 round 4. S's clean write took the fixed
				// file's section out of the record and left P's slot, so P's next
				// prompt reported a blocker that no longer existed.
				const proj = project("fixed-by-s");
				const fixed = path.join("src", "fixed.ts");
				const p = await open(proj, GUARDED_FLAGS, [
					step(writeTarget(path.join(proj, fixed), BLOCKING_FILE), "one"),
					step(writeTarget(path.join(proj, P_FILE), BLOCKING_FILE), "two"),
					endTurn("wrote"),
					endTurn("looks"),
				]);
				const s = await open(proj, GUARDED_FLAGS, [
					step(readTarget(path.join(proj, fixed)), "reading"),
					step(writeTarget(path.join(proj, fixed), CLEAN_FILE), "fixing"),
					step(writeTarget(path.join(proj, S_FILE), BLOCKING_FILE), "own"),
					endTurn("s wrote"),
				]);
				// With injection off the message waits; on, pi's transcript has it.
				await p.prompt("/lens-context-toggle");
				await p.prompt("raise two");
				const waiting = readDeliverySlot(
					proj,
					p.session.sessionManager.getSessionId(),
				).staged?.content;
				expect(waiting).toContain(HEADER(toDisplayPath(fixed)));
				expect(waiting).toContain(HEADER(toDisplayPath(P_FILE)));
				await ask(s, "fix one, raise another");
				await p.prompt("/lens-context-toggle");

				const next = await ask(p, "anything new?");
				expect({
					live: next.includes(HEADER(toDisplayPath(P_FILE))),
					fixed: next.includes(HEADER(toDisplayPath(fixed))),
					theirs: next.includes("theirs.ts"),
				}).toEqual({ live: true, fixed: false, theirs: false });
				expect(p.errors).toEqual([]);
				expect(s.errors).toEqual([]);
				await s.dispose();
				await p.dispose();
			},
		);

		it(
			"a blocker marked false-positive before any request took its message is not told after",
			{
				timeout: TWO_SESSION_TIMEOUT_MS,
			},
			async () => {
				// RECURRENCE GUARDED: PR #6075 round 4. The read-only turn end after the
				// mark retired the record and left the slot, so the first request with
				// injection back on told the agent about the marked blocker.
				const proj = project("marked");
				const target = path.join(proj, P_FILE);
				const p = await open(proj, GUARDED_FLAGS, [
					step(writeTarget(target, MARKED_FILE), "writing"),
					endTurn("wrote"),
					step(activateMarkTool(), "activating"),
					step(markFalsePositive(target), "marking"),
					endTurn("marked"),
					endTurn("looks"),
				]);
				// With injection off a staged message waits, as it does for a session
				// that is idle: no request takes it before the mark.
				await p.prompt("/lens-context-toggle");
				await p.prompt("raise");
				const pId = p.session.sessionManager.getSessionId();
				expect(readDeliverySlot(proj, pId).staged?.content).toContain(
					HEADER(toDisplayPath(P_FILE)),
				);
				await p.prompt("mark it");
				await p.prompt("/lens-context-toggle");

				expect(await ask(p, "anything new?")).not.toContain("mine.ts");
				expect(p.errors).toEqual([]);
				await p.dispose();
			},
		);
	});
});
