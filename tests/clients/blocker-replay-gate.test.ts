/**
 * #5784: the delivery gate's replay decision (`admitBlockerReplay`) and its
 * wording (`unconfirmedBlockerNote`), at the edges the write-path witness
 * (`tests/index-4484-unfixed-blocker-witness.test.ts`) does not reach: the
 * session reset, the file bound, the commit-only latch, the turn-end caps and
 * a mixed server and runner set.
 *
 * It also reads back the `blocker-replay-suppressed` record a held-back line
 * leaves, so a hold that nothing observes cannot ship silently.
 *
 * Recurrences prevented: a latch that outlives its session would hide the
 * first line a new session owes the agent, and a module-level map with no
 * bound grows with every file a long session touches (AGENTS.md shape 46).
 * #5788 review: a latch written at render hid a line the agent never got
 * (F4), the turn-end caps were decided outside the gate (F3), and a mixed set
 * promised the LSP probe for a runner's blocker (C2).
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
	getDegradationSummary,
	resetDegradationLedger,
} from "../../clients/degradation-ledger.js";
import type { Diagnostic } from "../../clients/dispatch/types.js";
import { judgeLateAnswer } from "../../clients/late-answer-drain.js";
import {
	markPendingLatePrimaryCoverage,
	peekPendingLatePrimaryCoverage,
	resetPendingAuxiliaryCoverage,
} from "../../clients/lsp/pending-aux-coverage.js";
import { normalizeMapKey } from "../../clients/path-utils.js";
import { setupTestEnvironment } from "./test-utils.js";
import {
	admitBlockerReplay,
	commitBlockerReplay,
	DEPENDENCY_DRIFT_MAX_DELIVERIES,
	resetBlockerReplayState,
	SELF_DRIFT_MAX_DELIVERIES,
	unconfirmedBlockerNote,
} from "../../clients/finding-delivery-gate.js";
import { resetSessionScopedState } from "../../clients/runtime-session.js";

/** A blocker a carry kept because its server gave no verdict. */
function unconfirmed(filePath: string, line = 2): Diagnostic {
	return {
		id: `ts:${line}`,
		message: "Cannot find name 'BAD_CALL'.",
		filePath,
		line,
		severity: "error",
		semantic: "blocking",
		tool: "lsp",
		rule: "ts:2304",
		unconfirmedBy: "typescript",
	};
}

const decide = (filePath: string) =>
	admitBlockerReplay({
		surface: "withheld-line",
		filePath,
		blockers: [unconfirmed(filePath)],
	});

/** A per-write decision whose line reached the agent: committed. */
const replay = (filePath: string) => {
	const decision = decide(filePath);
	if (decision.commit !== undefined) commitBlockerReplay(decision.commit);
	return decision.shown;
};

afterEach(() => {
	resetBlockerReplayState();
	resetDegradationLedger();
});

describe("admitBlockerReplay lifecycle (#5784)", () => {
	it("records every held-back replay under one counted row per surface and file", () => {
		const file = "/project/src/counted.ts";
		expect(replay(file)).toBe("deliver");
		expect(replay(file)).toBe("suppress");
		expect(replay(file)).toBe("suppress");
		const row = getDegradationSummary().find(
			(group) => group.kind === "blocker-replay-suppressed",
		);
		expect(row?.count).toBe(2);
		expect(row?.latestReasons).toEqual([
			expect.objectContaining({
				subject: expect.stringContaining("withheld-line:"),
			}),
		]);
	});

	it("reads one blocker set as one replay key whatever order it arrives in (#6253)", () => {
		// Recurrence: the key sorted with a bare `.sort()`; SonarCloud S2871 asked
		// for a comparator, and one that did not sort (or compared by locale, which
		// ties strings that differ) would split one set into several keys.
		const file = "/repo/src/a.ts";
		const first = admitBlockerReplay({
			surface: "withheld-line",
			filePath: file,
			blockers: [unconfirmed(file, 9), unconfirmed(file, 2)],
		});
		expect(first.shown).toBe("deliver");
		commitBlockerReplay(first.commit!);
		expect(
			admitBlockerReplay({
				surface: "withheld-line",
				filePath: file,
				blockers: [unconfirmed(file, 2), unconfirmed(file, 9)],
			}).shown,
		).toBe("suppress");
	});

	it("delivers an unconfirmed line again in a new session", () => {
		const file = "/project/src/reset.ts";
		expect(replay(file)).toBe("deliver");
		expect(replay(file)).toBe("suppress");
		// The production session reset, not the gate's own test seam.
		resetSessionScopedState();
		expect(replay(file)).toBe("deliver");
	});

	it("lets the oldest file's identical replay through once its entry is evicted", () => {
		const first = "/project/src/file-0.ts";
		expect(replay(first)).toBe("deliver");
		expect(replay(first)).toBe("suppress");
		for (let i = 1; i <= 1_000; i += 1) replay(`/project/src/file-${i}.ts`);
		// Evicted: delivered once more, never held back forever by a lost key.
		expect(replay(first)).toBe("deliver");
	});
});

describe("late-answer blocker path identity in replay (#6122)", () => {
	it("suppresses a replay when the late producer normalizes an alternate spelling", () => {
		const env = setupTestEnvironment("pi-lens-replay-path-");
		try {
			const canonical = path.join(env.tmpDir, "src", "a.ts");
			fs.mkdirSync(path.dirname(canonical), { recursive: true });
			fs.writeFileSync(canonical, "const a = 1;\n");
			const past = new Date(Date.now() - 10_000);
			fs.utimesSync(canonical, past, past);
			const nested = path.join(env.tmpDir, "nested");
			fs.mkdirSync(nested, { recursive: true });
			const spelling = `${env.tmpDir}${path.sep}nested${path.sep}..${path.sep}src${path.sep}a.ts`;
			resetPendingAuxiliaryCoverage();
			markPendingLatePrimaryCoverage(spelling, ["rust"], Date.now() - 2_000);
			const pair = peekPendingLatePrimaryCoverage()[0]!;
			const verdict = judgeLateAnswer({
				pair,
				entry: {
					diags: [
						{
							range: {
								start: { line: 0, character: 0 },
								end: { line: 0, character: 5 },
							},
							severity: 1,
							code: "E1",
							source: "rustc",
							message: "REPLAY-DUP",
						},
					],
					publishedAt: Date.now(),
					answerRecoveryOwed: false,
				},
				cwd: env.tmpDir,
				readContent: () => fs.readFileSync(canonical, "utf8"),
				quiet: true,
			});
			resetPendingAuxiliaryCoverage();
			expect(verdict.kind).toBe("answered");
			const kept = verdict.kind === "answered" ? verdict.kept : [];
			const lateRow = { ...kept[0]!, unconfirmedBy: "rust" };
			const canonicalRow = {
				...lateRow,
				filePath: normalizeMapKey(canonical),
			};
			const first = admitBlockerReplay({
				surface: "withheld-line",
				filePath: canonical,
				blockers: [canonicalRow],
			});
			expect(first.shown).toBe("deliver");
			commitBlockerReplay(first.commit!);
			const second = admitBlockerReplay({
				surface: "withheld-line",
				filePath: canonical,
				blockers: [lateRow],
			});
			expect(second.shown).toBe("suppress");
		} finally {
			resetPendingAuxiliaryCoverage();
			env.cleanup();
		}
	});
});

describe("admitBlockerReplay commits only on delivery (#5788 review F4)", () => {
	it("delivers again when the first line was rendered but never delivered", () => {
		const file = "/project/src/abandoned.ts";
		expect(decide(file).shown).toBe("deliver");
		expect(decide(file).shown).toBe("deliver");
		expect(replay(file)).toBe("deliver");
		expect(replay(file)).toBe("suppress");
	});

	it("re-arms the file on a verdict once that write is delivered", () => {
		const file = "/project/src/verdict.ts";
		expect(replay(file)).toBe("deliver");
		const verdict = admitBlockerReplay({
			surface: "withheld-line",
			filePath: file,
			blockers: [{ ...unconfirmed(file), unconfirmedBy: undefined }],
		});
		expect(verdict.shown).toBe("deliver");
		commitBlockerReplay(verdict.commit!);
		expect(replay(file)).toBe("deliver");
	});
});

describe("admitBlockerReplay turn-end caps (#5788 review F3)", () => {
	it("adds the retirement note on the delivery that reaches each drift cap", () => {
		const at = (
			axis: "dependency-drift" | "self-drift",
			staleDeliveries: number,
		) =>
			admitBlockerReplay({
				surface: "turn-end-demoted",
				axis,
				staleDeliveries,
			}).shown;
		expect(at("dependency-drift", DEPENDENCY_DRIFT_MAX_DELIVERIES - 2)).toBe(
			"deliver",
		);
		expect(at("dependency-drift", DEPENDENCY_DRIFT_MAX_DELIVERIES - 1)).toBe(
			"retire-note",
		);
		expect(at("self-drift", SELF_DRIFT_MAX_DELIVERIES - 2)).toBe("deliver");
		expect(at("self-drift", SELF_DRIFT_MAX_DELIVERIES - 1)).toBe("retire-note");
	});
});

describe("unconfirmedBlockerNote settle paths (#5788 review C2, F2)", () => {
	const server: Diagnostic = {
		...unconfirmed("/p/a.ts"),
		serverId: "typescript",
	};
	const runner: Diagnostic = {
		...unconfirmed("/p/a.ts", 4),
		tool: "ast-grep",
		runnerId: "ast-grep-napi",
		unconfirmedBy: "ast-grep-napi",
	};

	it("names the LSP probe for the server's blocker and a write for the runner's", () => {
		const note = unconfirmedBlockerNote([server, runner], "a.ts");
		expect(note).toContain("source=lsp path=a.ts");
		expect(note).toContain("only a later write its check answers");
		expect(note).toMatch(/settles it\b/);
	});

	it("never offers the LSP probe for a runner-only set", () => {
		const note = unconfirmedBlockerNote([runner], "a.ts");
		expect(note).toContain("only a later write its check answers");
		expect(note).not.toContain("source=lsp");
	});

	it("says a re-check is running, never that fixing cannot retire it", () => {
		const note = unconfirmedBlockerNote(
			[{ ...runner, recheckRunning: true }],
			"a.ts",
		);
		expect(note).toContain("re-check is still running");
		expect(note).not.toContain("cannot retire");
	});
});

// #6815: a line nothing shows any more (compaction mid-run, a cut delivery)
// and a line of a written file are owed; only the untouched, shown one is not.
describe("admitBlockerReplay at the turn end (#6815)", () => {
	afterEach(() => resetDegradationLedger());

	it.each([
		[false, true, "suppress"],
		[false, false, "deliver"],
		[true, true, "deliver"],
		[true, false, "deliver"],
	] as const)("written %s, known %s: %s", (written, known, shown) => {
		expect(
			admitBlockerReplay({
				surface: "turn-end",
				filePath: path.resolve("a.ts"),
				written,
				known,
			}),
		).toEqual({ shown });
	});
});
