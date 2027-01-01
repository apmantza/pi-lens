import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	_resetAgentNudgeForTests,
	claimMissingAnswerLine,
	freezeTouchedNudge,
	notePlacedNudges,
	noteAuthoritativeContentAttachment,
	queueAgentAdvisory,
	queueMissingAnswerLine,
	recordCrossProcessTouches,
	settleAgentNudge,
	waitingAgentNudges,
	wireAgentNudgeSubscriber,
} from "../../clients/agent-nudge.js";
import { takeAgentNudge } from "../support/agent-nudges.js";
import { isAgentNudgeEnabled } from "../../clients/env-utils.js";
import { createReadGuard, type ReadRecord } from "../../clients/read-guard.js";
import { beginScope } from "../../clients/session-scope.js";
import { logReadGuardEvent } from "../../clients/read-guard-logger.js";

// Suppress log writes — tests care about nudge behavior, not read-guard log output.
vi.mock("../../clients/read-guard-logger.js", () => ({
	logReadGuardEvent: vi.fn(),
	getReadGuardLogPath: vi.fn(() => "/dev/null"),
}));

const logLatency = vi.fn();
vi.mock("../../clients/latency-logger.js", async (importOriginal) => ({
	...(await importOriginal()),
	logLatency: (...args: unknown[]) => logLatency(...args),
}));

vi.mock("../../clients/file-time.js", () => ({
	createFileTime: (_sessionId: string) => ({
		read: vi.fn(),
		hasChanged: vi.fn(() => false),
		assert: vi.fn(),
		get: vi.fn(),
	}),
	FileTimeError: class FileTimeError extends Error {
		constructor(
			message: string,
			readonly filePath: string,
			readonly reason: "not-read" | "modified",
		) {
			super(message);
		}
	},
}));

const NUDGE_SCOPE = beginScope({ role: "primary" });

function createReadRecord(
	filePath: string,
	overrides: Partial<ReadRecord> = {},
): ReadRecord {
	return {
		filePath,
		requestedOffset: 1,
		requestedLimit: 100,
		effectiveOffset: 1,
		effectiveLimit: 100,
		expandedByLsp: false,
		turnIndex: 1,
		writeIndex: 1,
		timestamp: Date.now(),
		...overrides,
	};
}

function makeBus() {
	const handlers: Array<(data: unknown) => void> = [];
	return {
		on: vi.fn((_channel: string, handler: (data: unknown) => void) => {
			handlers.push(handler);
			return () => {
				const idx = handlers.indexOf(handler);
				if (idx >= 0) handlers.splice(idx, 1);
			};
		}),
		emit(data: unknown) {
			for (const h of handlers) h(data);
		},
	};
}

function touchedPayload(overrides: Partial<Record<string, unknown>> = {}) {
	return {
		v: 1,
		source: "pi-lens",
		reason: "autofix",
		paths: ["/repo/src/a.ts"],
		cwd: "/repo",
		...overrides,
	};
}

describe("agent-nudge — inline context nudge for out-of-view mutations (#485)", () => {
	const originalEnv = process.env.PI_LENS_AGENT_NUDGE;

	beforeEach(() => {
		_resetAgentNudgeForTests();
		vi.mocked(logReadGuardEvent).mockClear();
	});

	afterEach(() => {
		_resetAgentNudgeForTests();
		if (originalEnv === undefined) {
			delete process.env.PI_LENS_AGENT_NUDGE;
		} else {
			process.env.PI_LENS_AGENT_NUDGE = originalEnv;
		}
	});

	it("is enabled by default (no env var set)", () => {
		delete process.env.PI_LENS_AGENT_NUDGE;
		_resetAgentNudgeForTests();
		expect(isAgentNudgeEnabled()).toBe(true);
	});

	it("empty accumulator means no waiting nudge", () => {
		expect(takeAgentNudge(NUDGE_SCOPE)).toBeUndefined();
	});

	it("relevance filter: nudges for a file the session has READ", () => {
		const guard = createReadGuard("s1");
		guard.recordRead(createReadRecord("/repo/src/a.ts"));

		const bus = makeBus();
		wireAgentNudgeSubscriber({
			events: bus,
			getReaders: () => [{ scope: NUDGE_SCOPE.capture(), readGuard: guard }],
		});

		bus.emit(touchedPayload({ paths: ["/repo/src/a.ts"] }));

		const result = takeAgentNudge(NUDGE_SCOPE);
		expect(result).toBeDefined();
		expect(result?.messages[0].content).toContain("a.ts");
		expect(result?.messages[0].content).toContain("re-read before editing");
	});

	it("relevance filter: silently drops a file the session never read or edited", () => {
		const guard = createReadGuard("s1"); // never reads/edits anything

		const bus = makeBus();
		wireAgentNudgeSubscriber({
			events: bus,
			getReaders: () => [{ scope: NUDGE_SCOPE.capture(), readGuard: guard }],
		});

		bus.emit(touchedPayload({ paths: ["/repo/src/unseen.ts"] }));

		expect(takeAgentNudge(NUDGE_SCOPE)).toBeUndefined();
	});

	it("agent_nudge phase reports filesFiltered = relevance drops, not display overflow", () => {
		logLatency.mockClear();
		const guard = createReadGuard("s1");
		guard.recordRead(createReadRecord("/repo/src/seen.ts"));

		const bus = makeBus();
		wireAgentNudgeSubscriber({
			events: bus,
			getReaders: () => [{ scope: NUDGE_SCOPE.capture(), readGuard: guard }],
		});

		// One relevant file + two never-seen files in the same payload.
		bus.emit(
			touchedPayload({
				paths: ["/repo/src/seen.ts", "/repo/src/x.ts", "/repo/src/y.ts"],
			}),
		);

		expect(takeAgentNudge(NUDGE_SCOPE)).toBeDefined();
		const phase = logLatency.mock.calls
			.map(
				(c) => c[0] as { phase?: string; metadata?: Record<string, unknown> },
			)
			.find((e) => e.phase === "agent_nudge");
		expect(phase?.metadata).toMatchObject({
			filesTotal: 1,
			filesShown: 1,
			filesFiltered: 2,
		});

		// The filter counter drains with the consume — a second consume must
		// not re-report the same drops.
		logLatency.mockClear();
		guard.recordRead(createReadRecord("/repo/src/z.ts"));
		bus.emit(touchedPayload({ paths: ["/repo/src/z.ts"] }));
		expect(takeAgentNudge(NUDGE_SCOPE)).toBeDefined();
		const phase2 = logLatency.mock.calls
			.map(
				(c) => c[0] as { phase?: string; metadata?: Record<string, unknown> },
			)
			.find((e) => e.phase === "agent_nudge");
		expect(phase2?.metadata).toMatchObject({ filesFiltered: 0 });
	});

	it("relevance filter honors cross-form paths: read recorded with backslashes, bus event uses forward slashes", () => {
		const guard = createReadGuard("s1");
		// Read recorded in Windows-native backslash form (as the Read tool gives).
		guard.recordRead(createReadRecord("C:\\repo\\src\\b.ts"));

		const bus = makeBus();
		wireAgentNudgeSubscriber({
			events: bus,
			getReaders: () => [{ scope: NUDGE_SCOPE.capture(), readGuard: guard }],
		});

		// Bus payload arrives slash-normalized (bus-publish.ts normalizes via
		// normalizeFilePath before emitting) for the SAME file.
		bus.emit(touchedPayload({ paths: ["C:/repo/src/b.ts"] }));

		const result = takeAgentNudge(NUDGE_SCOPE);
		expect(result).toBeDefined();
		expect(result?.messages[0].content).toContain("b.ts");
	});

	it("relevance filter: nudges for a file the session EDITED (not just read)", () => {
		const guard = createReadGuard("s1");
		guard.recordRead(createReadRecord("/repo/src/edited.ts"));
		guard.checkEdit("/repo/src/edited.ts", [1, 1]);

		const bus = makeBus();
		wireAgentNudgeSubscriber({
			events: bus,
			getReaders: () => [{ scope: NUDGE_SCOPE.capture(), readGuard: guard }],
		});

		bus.emit(touchedPayload({ paths: ["/repo/src/edited.ts"] }));

		const result = takeAgentNudge(NUDGE_SCOPE);
		expect(result).toBeDefined();
	});

	it("dedupes repeated events for the same path across the turn-gap", () => {
		const guard = createReadGuard("s1");
		guard.recordRead(createReadRecord("/repo/src/a.ts"));

		const bus = makeBus();
		wireAgentNudgeSubscriber({
			events: bus,
			getReaders: () => [{ scope: NUDGE_SCOPE.capture(), readGuard: guard }],
		});

		bus.emit(touchedPayload({ paths: ["/repo/src/a.ts"], reason: "autofix" }));
		bus.emit(touchedPayload({ paths: ["/repo/src/a.ts"], reason: "format" }));
		bus.emit(touchedPayload({ paths: ["/repo/src/a.ts"], reason: "autofix" }));

		const result = takeAgentNudge(NUDGE_SCOPE);
		expect(result).toBeDefined();
		// Exactly one file counted despite three events.
		expect(result?.messages[0].content).toMatch(
			/^\[pi-lens context, not a user request\] pi-lens: 1 file/,
		);
	});

	it("caps the visible name list at 5 and summarizes the rest as 'and N more'", () => {
		const guard = createReadGuard("s1");
		const paths = Array.from({ length: 8 }, (_, i) => `/repo/src/f${i}.ts`);
		for (const p of paths) guard.recordRead(createReadRecord(p));

		const bus = makeBus();
		wireAgentNudgeSubscriber({
			events: bus,
			getReaders: () => [{ scope: NUDGE_SCOPE.capture(), readGuard: guard }],
		});
		bus.emit(touchedPayload({ paths }));

		const result = takeAgentNudge(NUDGE_SCOPE);
		expect(result).toBeDefined();
		const content = result?.messages[0].content ?? "";
		expect(content).toContain("8 file(s)");
		expect(content).toContain("and 3 more");
		// Only 5 concrete names should appear before the "and N more" tail.
		const nameCount = paths.filter((p) =>
			content.includes(p.split("/").pop() as string),
		).length;
		expect(nameCount).toBe(5);
	});

	it("kill switch: PI_LENS_AGENT_NUDGE=0 disables both accumulation and injection", () => {
		process.env.PI_LENS_AGENT_NUDGE = "0";
		_resetAgentNudgeForTests();

		const guard = createReadGuard("s1");
		guard.recordRead(createReadRecord("/repo/src/a.ts"));

		const bus = makeBus();
		wireAgentNudgeSubscriber({
			events: bus,
			getReaders: () => [{ scope: NUDGE_SCOPE.capture(), readGuard: guard }],
		});
		bus.emit(touchedPayload({ paths: ["/repo/src/a.ts"] }));

		expect(takeAgentNudge(NUDGE_SCOPE)).toBeUndefined();
	});

	it("ignores malformed / mismatched-version payloads without throwing", () => {
		const guard = createReadGuard("s1");
		guard.recordRead(createReadRecord("/repo/src/a.ts"));

		const bus = makeBus();
		wireAgentNudgeSubscriber({
			events: bus,
			getReaders: () => [{ scope: NUDGE_SCOPE.capture(), readGuard: guard }],
		});

		expect(() => bus.emit(null)).not.toThrow();
		expect(() =>
			bus.emit({
				v: 2,
				source: "pi-lens",
				reason: "autofix",
				paths: ["/repo/src/a.ts"],
			}),
		).not.toThrow();
		expect(() =>
			bus.emit({
				v: 1,
				source: "someone-else",
				reason: "autofix",
				paths: ["/repo/src/a.ts"],
			}),
		).not.toThrow();

		expect(takeAgentNudge(NUDGE_SCOPE)).toBeUndefined();
	});

	it("a settled nudge clears the accumulator (one message max per turn-gap)", () => {
		const guard = createReadGuard("s1");
		guard.recordRead(createReadRecord("/repo/src/a.ts"));

		const bus = makeBus();
		wireAgentNudgeSubscriber({
			events: bus,
			getReaders: () => [{ scope: NUDGE_SCOPE.capture(), readGuard: guard }],
		});
		bus.emit(touchedPayload({ paths: ["/repo/src/a.ts"] }));

		expect(takeAgentNudge(NUDGE_SCOPE)).toBeDefined();
		// Second consume in the same "next turn" sees nothing new.
		expect(takeAgentNudge(NUDGE_SCOPE)).toBeUndefined();
	});

	it("holds one touched line at a time: a later touch waits for its own (#5905)", () => {
		// RECURRENCE GUARDED: a refused draft offers the same line again. A line
		// per turn end would pile up behind it, and other advisories fall to the cap.
		const touch = (file: string) =>
			recordCrossProcessTouches(
				[{ path: file, reason: "format", sessionId: "other" }],
				NUDGE_SCOPE.capture(),
			);
		touch("/repo/src/a.ts");
		freezeTouchedNudge(NUDGE_SCOPE);
		touch("/repo/src/b.ts");
		freezeTouchedNudge(NUDGE_SCOPE);
		const held = waitingAgentNudges(NUDGE_SCOPE);
		expect(held).toHaveLength(1);
		expect(held[0]?.content).not.toContain("b.ts");
		settleAgentNudge(NUDGE_SCOPE, held[0]?.id ?? "");
		expect(takeAgentNudge(NUDGE_SCOPE)?.messages[0]?.content).toContain("b.ts");
	});

	/** Eight advisories fill the queue; the ninth falls to the cap. */
	const fill = (upTo: number) => {
		for (let index = 0; index < upTo; index += 1)
			queueAgentAdvisory(`advisory ${index}`, NUDGE_SCOPE.capture());
	};
	const texts = () =>
		waitingAgentNudges(NUDGE_SCOPE).map(({ content }) => content);

	it("the touched line takes no place of the eight an advisory can have (#5905)", () => {
		// RECURRENCE GUARDED: PR #6577 F3. An advisory says that an edit may be
		// gone; a line about a reformatted file must not push it out.
		recordCrossProcessTouches(
			[{ path: "/repo/src/a.ts", reason: "format", sessionId: "other" }],
			NUDGE_SCOPE.capture(),
		);
		freezeTouchedNudge(NUDGE_SCOPE);
		fill(9);
		expect(texts()).toHaveLength(9);
		expect(texts().at(-1)).toContain("advisory 7");
	});

	it("placed advisories take no place either, until /tree leaves their entry (#5905)", () => {
		// RECURRENCE GUARDED: PR #6577 F1. They wait only for the first answer. A
		// run's end can queue more, and those must not fall to the cap.
		fill(8);
		notePlacedNudges(NUDGE_SCOPE, () => true);
		queueAgentAdvisory("after the run", NUDGE_SCOPE.capture());
		expect(texts().at(-1)).toContain("after the run");
		notePlacedNudges(NUDGE_SCOPE, () => false);
		queueAgentAdvisory("one too many", NUDGE_SCOPE.capture());
		expect(texts()).toHaveLength(9);
	});

	it("a server a placed line names is not named again (#5905)", () => {
		// RECURRENCE GUARDED: PR #6577 F1. The run's last turn end told the line
		// and no request followed; the late answers of the same run asked next.
		queueMissingAnswerLine(NUDGE_SCOPE, ["opengrep"]);
		notePlacedNudges(NUDGE_SCOPE, () => true);
		expect(claimMissingAnswerLine(NUDGE_SCOPE, ["opengrep"])).toBeUndefined();
		queueMissingAnswerLine(NUDGE_SCOPE, ["opengrep", "typos"]);
		expect(texts()).toHaveLength(2);
		expect(texts()[1]).toContain("from typos:");
		// Off the branch again, the first line is still there to be told.
		notePlacedNudges(NUDGE_SCOPE, () => false);
		expect(texts()[0]).toContain("from opengrep:");
	});

	it("survives across a run boundary: accumulated at run A's turn_end, injected at run B's first turn_start-equivalent context call", () => {
		// The bus event lands after run A's LAST turn_end (a deferred-cascade
		// autofix settling post-tool-result). Nothing calls takeAgentNudge
		// before agent_end/agent_settled fire for run A — this module has no
		// listener on either event, by design (#485 cross-run requirement: only
		// takeAgentNudge(NUDGE_SCOPE) itself may clear the accumulator).
		const guard = createReadGuard("s1");
		guard.recordRead(createReadRecord("/repo/src/a.ts"));

		const bus = makeBus();
		wireAgentNudgeSubscriber({
			events: bus,
			getReaders: () => [{ scope: NUDGE_SCOPE.capture(), readGuard: guard }],
		});
		bus.emit(touchedPayload({ paths: ["/repo/src/a.ts"], reason: "autofix" }));

		// Simulate run A ending: agent_end / agent_settled fire in the real
		// host, but neither has a handler that touches the accumulator, so
		// nothing here clears it — that's the point being tested.

		// Run B starts; its first LLM call fires `context` (transformContext
		// runs on every provider call, including the first one of a fresh
		// agent_start — see clients/agent-nudge.ts header). The nudge must
		// still be there and attribute the change to pi-lens so a `git status`
		// at the top of run B gets an answer instead of triggering investigation.
		const result = takeAgentNudge(NUDGE_SCOPE);
		expect(result).toBeDefined();
		expect(result?.messages[0].content).toContain("pi-lens");
		expect(result?.messages[0].content).toContain("a.ts");
		expect(result?.messages[0].content).toContain(
			"working-tree changes to these are expected",
		);
	});

	it("never publishes back to the bus (read-only subscriber)", () => {
		const guard = createReadGuard("s1");
		guard.recordRead(createReadRecord("/repo/src/a.ts"));

		const bus = makeBus();
		const emitSpy = vi.fn();
		wireAgentNudgeSubscriber({
			events: { on: bus.on, emit: emitSpy } as unknown as {
				on: typeof bus.on;
			},
			getReaders: () => [{ scope: NUDGE_SCOPE.capture(), readGuard: guard }],
		});
		bus.emit(touchedPayload({ paths: ["/repo/src/a.ts"] }));
		takeAgentNudge(NUDGE_SCOPE);

		expect(emitSpy).not.toHaveBeenCalled();
	});

	describe("#492: cross-process origin merge + framing", () => {
		it("a pure cross-process batch names the automatic run, not the process", () => {
			recordCrossProcessTouches(
				[{ path: "/repo/src/child.ts", reason: "autofix" }],
				NUDGE_SCOPE.capture(),
			);

			const result = takeAgentNudge(NUDGE_SCOPE);
			expect(result).toBeDefined();
			expect(result?.messages[0].content).toContain(
				"by an automatic run outside your turn",
			);
			expect(result?.messages[0].content).not.toContain("after your last turn");
		});

		it("a pure local batch keeps the original #485 wording unchanged", () => {
			const guard = createReadGuard("s1");
			guard.recordRead(createReadRecord("/repo/src/a.ts"));
			const bus = makeBus();
			wireAgentNudgeSubscriber({
				events: bus,
				getReaders: () => [{ scope: NUDGE_SCOPE.capture(), readGuard: guard }],
			});
			bus.emit(touchedPayload({ paths: ["/repo/src/a.ts"] }));

			const result = takeAgentNudge(NUDGE_SCOPE);
			expect(result?.messages[0].content).toContain("after your last turn");
			expect(result?.messages[0].content).not.toContain("outside your turn");
		});

		it("a mixed batch (local + cross-process) produces ONE message that never assigns local files to another instance", () => {
			const guard = createReadGuard("s1");
			guard.recordRead(createReadRecord("/repo/src/a.ts"));
			const bus = makeBus();
			wireAgentNudgeSubscriber({
				events: bus,
				getReaders: () => [{ scope: NUDGE_SCOPE.capture(), readGuard: guard }],
			});
			bus.emit(touchedPayload({ paths: ["/repo/src/a.ts"] }));
			recordCrossProcessTouches(
				[{ path: "/repo/src/child.ts", reason: "autofix" }],
				NUDGE_SCOPE.capture(),
			);

			const result = takeAgentNudge(NUDGE_SCOPE);
			expect(result?.messages).toHaveLength(1);
			expect(result?.messages[0].content).toContain("2 file(s)");
			// Mixed framing: local base wording + exact cross-process count. The
			// whole-batch "were autofixed by an automatic run" clause must
			// NOT be used here — that would misattribute the local file too.
			expect(result?.messages[0].content).toContain(
				"after your last turn (1 of them by an automatic run outside it)",
			);
			expect(result?.messages[0].content).not.toContain(
				"autofixed by an automatic run",
			);
		});

		it("mixed-batch attribution counts the cross-process portion exactly (2 of 3)", () => {
			const guard = createReadGuard("s1");
			guard.recordRead(createReadRecord("/repo/src/a.ts"));
			const bus = makeBus();
			wireAgentNudgeSubscriber({
				events: bus,
				getReaders: () => [{ scope: NUDGE_SCOPE.capture(), readGuard: guard }],
			});
			bus.emit(touchedPayload({ paths: ["/repo/src/a.ts"] }));
			recordCrossProcessTouches(
				[
					{ path: "/repo/src/child1.ts", reason: "autofix" },
					{ path: "/repo/src/child2.ts", reason: "autofix" },
				],
				NUDGE_SCOPE.capture(),
			);

			const result = takeAgentNudge(NUDGE_SCOPE);
			expect(result?.messages[0].content).toContain("3 file(s)");
			expect(result?.messages[0].content).toContain(
				"after your last turn (2 of them by an automatic run outside it)",
			);
		});

		it("local+cross-process merge rule: a file seen via BOTH channels reads as local (sticky), never split", () => {
			recordCrossProcessTouches(
				[{ path: "/repo/src/shared.ts", reason: "autofix" }],
				NUDGE_SCOPE.capture(),
			);
			const guard = createReadGuard("s1");
			guard.recordRead(createReadRecord("/repo/src/shared.ts"));
			const bus = makeBus();
			wireAgentNudgeSubscriber({
				events: bus,
				getReaders: () => [{ scope: NUDGE_SCOPE.capture(), readGuard: guard }],
			});
			bus.emit(touchedPayload({ paths: ["/repo/src/shared.ts"] }));

			const result = takeAgentNudge(NUDGE_SCOPE);
			// Only one file total (merged, not duplicated) and — because the SAME
			// file is now also known locally — the batch reads as pure local, not
			// cross-process (the "local is sticky" rule).
			expect(result?.messages[0].content).toContain("1 file(s)");
			expect(result?.messages[0].content).toContain("after your last turn");
			expect(result?.messages[0].content).not.toContain("outside your turn");
		});

		it("the reverse order (local first, then the SAME file arrives via cross-process) still reads as local", () => {
			const guard = createReadGuard("s1");
			guard.recordRead(createReadRecord("/repo/src/shared.ts"));
			const bus = makeBus();
			wireAgentNudgeSubscriber({
				events: bus,
				getReaders: () => [{ scope: NUDGE_SCOPE.capture(), readGuard: guard }],
			});
			bus.emit(touchedPayload({ paths: ["/repo/src/shared.ts"] }));
			recordCrossProcessTouches(
				[{ path: "/repo/src/shared.ts", reason: "format" }],
				NUDGE_SCOPE.capture(),
			);

			const result = takeAgentNudge(NUDGE_SCOPE);
			expect(result?.messages[0].content).toContain("1 file(s)");
			expect(result?.messages[0].content).not.toContain("outside your turn");
		});

		it("agent_nudge phase metadata reports the local/cross-process origin mix", () => {
			logLatency.mockClear();
			const guard = createReadGuard("s1");
			guard.recordRead(createReadRecord("/repo/src/a.ts"));
			const bus = makeBus();
			wireAgentNudgeSubscriber({
				events: bus,
				getReaders: () => [{ scope: NUDGE_SCOPE.capture(), readGuard: guard }],
			});
			bus.emit(touchedPayload({ paths: ["/repo/src/a.ts"] }));
			recordCrossProcessTouches(
				[
					{ path: "/repo/src/child1.ts", reason: "autofix" },
					{ path: "/repo/src/child2.ts", reason: "format" },
				],
				NUDGE_SCOPE.capture(),
			);

			expect(takeAgentNudge(NUDGE_SCOPE)).toBeDefined();
			const phase = logLatency.mock.calls
				.map(
					(c) => c[0] as { phase?: string; metadata?: Record<string, unknown> },
				)
				.find((e) => e.phase === "agent_nudge");
			expect(phase?.metadata).toMatchObject({
				originLocal: 1,
				originCrossProcess: 2,
			});
		});

		it("cross-process entries bypass the read-guard relevance filter (recordCrossProcessTouches has no guard dependency)", () => {
			// No read-guard subscription wired at all — recordCrossProcessTouches
			// is called directly, as the index.ts turn_start/session_start
			// consumers do after their OWN upstream relevance decision.
			recordCrossProcessTouches(
				[{ path: "/repo/src/never-read.ts", reason: "autofix" }],
				NUDGE_SCOPE.capture(),
			);

			const result = takeAgentNudge(NUDGE_SCOPE);
			expect(result).toBeDefined();
			expect(result?.messages[0].content).toContain("never-read.ts");
		});

		it("kill switch: PI_LENS_AGENT_NUDGE=0 disables recordCrossProcessTouches too", () => {
			process.env.PI_LENS_AGENT_NUDGE = "0";
			_resetAgentNudgeForTests();

			recordCrossProcessTouches(
				[{ path: "/repo/src/child.ts", reason: "autofix" }],
				NUDGE_SCOPE.capture(),
			);

			expect(takeAgentNudge(NUDGE_SCOPE)).toBeUndefined();
		});
	});

	describe("#1464: a write that already handed the agent its post-fix bytes", () => {
		function seedLocalTouch(paths: string[], reason = "autofix") {
			const guard = createReadGuard("s1");
			for (const p of paths) guard.recordRead(createReadRecord(p));
			const bus = makeBus();
			wireAgentNudgeSubscriber({
				events: bus,
				getReaders: () => [{ scope: NUDGE_SCOPE.capture(), readGuard: guard }],
			});
			bus.emit(touchedPayload({ paths, reason }));
			return bus;
		}

		it("suppresses the nudge for a path whose content was attached", () => {
			seedLocalTouch(["/repo/src/a.ts"]);
			noteAuthoritativeContentAttachment("/repo/src/a.ts", true, NUDGE_SCOPE);

			expect(takeAgentNudge(NUDGE_SCOPE)).toBeUndefined();
		});

		it("still nudges when the attachment was size-capped or budget-degraded", () => {
			seedLocalTouch(["/repo/src/a.ts"]);
			// The write path saw a postMutation but did NOT attach it (over the
			// per-file cap, or the bash aggregate budget overrode the per-file
			// "attached"). The agent holds only a re-read warning, so the nudge
			// is the signal — this is the inversion guard against over-suppressing.
			noteAuthoritativeContentAttachment("/repo/src/a.ts", false, NUDGE_SCOPE);

			const result = takeAgentNudge(NUDGE_SCOPE);
			expect(result).toBeDefined();
			expect(result?.messages[0].content).toContain("a.ts");
		});

		it("re-arms a suppressed path when the aggregate budget overrides the per-file decision", () => {
			seedLocalTouch(["/repo/src/a.ts"]);
			// Inner per-file call attached; the outer bash aggregate-budget loop
			// degraded the same path afterwards. Last decision wins.
			noteAuthoritativeContentAttachment("/repo/src/a.ts", true, NUDGE_SCOPE);
			noteAuthoritativeContentAttachment("/repo/src/a.ts", false, NUDGE_SCOPE);

			expect(takeAgentNudge(NUDGE_SCOPE)).toBeDefined();
		});

		it("drops only the delivered path from a batch, never its side-effect siblings", () => {
			// One autofix run changed the write target AND a side-effect file;
			// only the target's bytes ride along in the tool result.
			seedLocalTouch(["/repo/src/a.ts", "/repo/src/side.ts"]);
			noteAuthoritativeContentAttachment("/repo/src/a.ts", true, NUDGE_SCOPE);

			const result = takeAgentNudge(NUDGE_SCOPE);
			expect(result).toBeDefined();
			expect(result?.messages[0].content).toContain("1 file(s)");
			expect(result?.messages[0].content).toContain("side.ts");
			expect(result?.messages[0].content).not.toContain("a.ts");
		});

		it("a later touch of the same path re-arms the nudge (deferred format at agent_end)", () => {
			const bus = seedLocalTouch(["/repo/src/a.ts"]);
			noteAuthoritativeContentAttachment("/repo/src/a.ts", true, NUDGE_SCOPE);
			// Format is deferred to agent_end by default, so the file changes
			// again AFTER those authoritative bytes went out — they are stale.
			bus.emit(touchedPayload({ paths: ["/repo/src/a.ts"], reason: "format" }));

			const result = takeAgentNudge(NUDGE_SCOPE);
			expect(result).toBeDefined();
			expect(result?.messages[0].content).toContain("reformatted");
		});

		it("a cross-process touch of the same path re-arms the nudge", () => {
			seedLocalTouch(["/repo/src/a.ts"]);
			noteAuthoritativeContentAttachment("/repo/src/a.ts", true, NUDGE_SCOPE);
			recordCrossProcessTouches(
				[{ path: "/repo/src/a.ts", reason: "autofix" }],
				NUDGE_SCOPE.capture(),
			);

			expect(takeAgentNudge(NUDGE_SCOPE)).toBeDefined();
		});

		it("matches the accumulator key across separator forms", () => {
			const guard = createReadGuard("s1");
			guard.recordRead(createReadRecord("C:\\repo\\src\\b.ts"));
			const bus = makeBus();
			wireAgentNudgeSubscriber({
				events: bus,
				getReaders: () => [{ scope: NUDGE_SCOPE.capture(), readGuard: guard }],
			});
			// bus-publish normalizes to forward slashes; the write path hands the
			// attachment decision its own `path.resolve` form.
			bus.emit(touchedPayload({ paths: ["C:/repo/src/b.ts"] }));
			noteAuthoritativeContentAttachment(
				"C:\\repo\\src\\b.ts",
				true,
				NUDGE_SCOPE,
			);

			expect(takeAgentNudge(NUDGE_SCOPE)).toBeUndefined();
		});

		it("is a no-op for a path the accumulator never admitted", () => {
			expect(() =>
				noteAuthoritativeContentAttachment(
					"/repo/src/never-seen.ts",
					true,
					NUDGE_SCOPE,
				),
			).not.toThrow();
			expect(takeAgentNudge(NUDGE_SCOPE)).toBeUndefined();
		});

		it("counts content-delivered drops separately from relevance-filter drops", () => {
			logLatency.mockClear();
			const guard = createReadGuard("s1");
			guard.recordRead(createReadRecord("/repo/src/a.ts"));
			guard.recordRead(createReadRecord("/repo/src/side.ts"));
			const bus = makeBus();
			wireAgentNudgeSubscriber({
				events: bus,
				getReaders: () => [{ scope: NUDGE_SCOPE.capture(), readGuard: guard }],
			});
			bus.emit(
				touchedPayload({
					paths: ["/repo/src/a.ts", "/repo/src/side.ts", "/repo/src/unread.ts"],
				}),
			);
			noteAuthoritativeContentAttachment("/repo/src/a.ts", true, NUDGE_SCOPE);

			expect(takeAgentNudge(NUDGE_SCOPE)).toBeDefined();
			const phase = logLatency.mock.calls
				.map(
					(c) => c[0] as { phase?: string; metadata?: Record<string, unknown> },
				)
				.find((e) => e.phase === "agent_nudge");
			expect(phase?.metadata).toMatchObject({
				filesTotal: 1,
				filesFiltered: 1,
				filesContentDelivered: 1,
			});
		});

		it("records the suppression even when the whole batch is delivered", () => {
			logLatency.mockClear();
			seedLocalTouch(["/repo/src/a.ts"]);
			noteAuthoritativeContentAttachment("/repo/src/a.ts", true, NUDGE_SCOPE);

			expect(takeAgentNudge(NUDGE_SCOPE)).toBeUndefined();
			const phase = logLatency.mock.calls
				.map(
					(c) => c[0] as { phase?: string; metadata?: Record<string, unknown> },
				)
				.find((e) => e.phase === "agent_nudge");
			expect(phase?.metadata).toMatchObject({
				filesTotal: 0,
				filesContentDelivered: 1,
			});
		});

		it("clears the delivered mark with the accumulator, so the next turn starts fresh", () => {
			seedLocalTouch(["/repo/src/a.ts"]);
			noteAuthoritativeContentAttachment("/repo/src/a.ts", true, NUDGE_SCOPE);
			expect(takeAgentNudge(NUDGE_SCOPE)).toBeUndefined();

			// Next turn-gap: a deferred autofix touches the same file with no
			// attachment behind it. The stale suppression must not carry over.
			seedLocalTouch(["/repo/src/a.ts"]);
			expect(takeAgentNudge(NUDGE_SCOPE)).toBeDefined();
		});
	});
});
