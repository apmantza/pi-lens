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
import * as fs from "node:fs";
import * as path from "node:path";
import { describe, expect, it } from "vitest";
import { getProjectDataDir } from "../clients/file-utils.js";
import { normalizeLoggedPath } from "../clients/path-utils.js";
import {} from "./support/pi-session-findings.js";
import {
	BLOCKING_FILE,
	CLEAN_FILE,
	GUARDED_FLAGS,
	endTurn,
	seed,
	step,
	textBlocks,
	writeTarget,
	stripToolTexts,
} from "./support/pi-session-commit-gate.js";
import { piSessionFixture, startPiSession } from "./support/pi-session.js";

const fixture = piSessionFixture();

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
				cwd: proj,
				flags: new Map(GUARDED_FLAGS),
				extraExtensions: { after: [stripToolTexts(fixture.root)] },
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
