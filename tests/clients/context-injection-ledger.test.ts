/**
 * #4743: the retained-injection ledger's own contract, through its public
 * seam and the real degradation ledger. The host-level witness (what the
 * provider receives) is `tests/clients/context-injection-tail-stability.test.ts`;
 * these cells pin the states a scripted session cannot reach cheaply: the
 * bounds, the declines and their once-per-session records, a prefix changed in
 * place before an anchor, partitions, and an unhashable transcript.
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
	createInjectionLedger,
	type LedgerMessage,
	DEFAULT_RETAIN_LIMITS,
	MAX_RETAINED_BYTES,
	MAX_RETAINED_ENTRIES,
	MAX_RETAINED_SESSIONS,
	retainLimitsFromConfig,
} from "../../clients/context-injection-ledger.js";
import {
	getDegradationSummary,
	resetDegradationLedger,
} from "../../clients/degradation-ledger.js";
import {
	resetUserNotifier,
	type UserNotifyLevel,
	wireUserNotifier,
} from "../../clients/user-notify.js";

/** The placement rule index.ts passes in: append text to a user prompt. */
const append = (content: string | unknown[], text: string) =>
	typeof content === "string"
		? `${content}\n\n${text}`
		: [...content, { type: "text", text }];

const system: LedgerMessage = { role: "system", content: "head" };
const user = (text: string): LedgerMessage => ({ role: "user", content: text });
const assistant = (text: string): LedgerMessage => ({
	role: "assistant",
	content: text,
});

function declines(): Array<{ subject: string; reason: string }> {
	return (
		getDegradationSummary().find(
			(group) => group.kind === "context-injection-retain-declined",
		)?.latestReasons ?? []
	);
}

function declineCount(): number {
	return (
		getDegradationSummary().find(
			(group) => group.kind === "context-injection-retain-declined",
		)?.count ?? 0
	);
}

beforeEach(() => {
	resetDegradationLedger();
	resetUserNotifier();
});

afterEach(() => {
	resetUserNotifier();
});

describe("context-injection ledger (#4743)", () => {
	it("hands pi's own list back when nothing is retained", () => {
		const ledger = createInjectionLedger();
		const raw = [system, user("question")];
		// Identity, not equality: index.ts returns `undefined` (pi keeps its
		// list) only when the rebuild is pi's own array.
		expect(ledger.rebuild("s1", raw, append).messages).toBe(raw);
	});

	it("re-sends a user-text entry on the prompt it extended, and an after entry after its anchor", () => {
		const ledger = createInjectionLedger();
		const first = [system, user("question")];
		expect(
			ledger.rebuild("s1", first, append).retain({
				kind: "user-text",
				text: "FINDING-A",
			}),
		).toBeUndefined();
		const second = [...first, assistant("calls a tool"), user("tool output")];
		const rebuilt = ledger.rebuild("s1", second, append);
		expect(rebuilt.messages[1]).toEqual(user("question\n\nFINDING-A"));
		expect(rebuilt.retainedPositions).toEqual([1]);
		expect(
			rebuilt.retain({ kind: "after", messages: [user("FINDING-B")] }),
		).toBeUndefined();

		const third = [...second, assistant("answer")];
		const again = ledger.rebuild("s1", third, append);
		expect(again.messages.map((message) => message.content)).toEqual([
			"head",
			"question\n\nFINDING-A",
			"calls a tool",
			"tool output",
			"FINDING-B",
			"answer",
		]);
		expect(again.retainedPositions).toEqual([1, 4]);
		expect(again.reemitted).toBe(2);
	});

	it("never mutates pi's transcript", () => {
		const ledger = createInjectionLedger();
		const first = Object.freeze([
			Object.freeze(system),
			Object.freeze(user("question")),
		]);
		ledger
			.rebuild("s1", first, append)
			.retain({ kind: "user-text", text: "FINDING" });
		const rebuilt = ledger.rebuild("s1", first, append);
		expect(rebuilt.messages[1]?.content).toBe("question\n\nFINDING");
		expect(first[1]?.content).toBe("question");
	});

	it("drops an entry for good once the transcript before its anchor changes, even when the anchor message itself is unchanged", () => {
		const ledger = createInjectionLedger();
		const raw = [
			system,
			user("old"),
			assistant("old answer"),
			user("question"),
		];
		ledger
			.rebuild("s1", raw, append)
			.retain({ kind: "user-text", text: "FINDING" });
		// A one-for-one compaction: index 1 becomes the summary, the anchor keeps
		// its index and its own bytes. An anchor-only check would re-send here.
		const compacted = [system, user("summary"), raw[2], raw[3]];
		const rebuilt = ledger.rebuild("s1", compacted, append);
		expect(rebuilt.messages).toBe(compacted);
		expect(rebuilt.pruned).toBe(1);
		expect(ledger.size("s1")).toBe(0);
		// Deleted, not hidden: the original transcript no longer brings it back.
		expect(ledger.rebuild("s1", raw, append).messages).toBe(raw);
	});

	it("keeps sessions apart: one session's entry never lands in another's identical transcript", () => {
		const ledger = createInjectionLedger();
		const raw = [system, user("question")];
		ledger
			.rebuild("primary", raw, append)
			.retain({ kind: "user-text", text: "PRIMARY-ONLY" });
		expect(ledger.rebuild("secondary", raw, append).messages).toBe(raw);
		expect(ledger.size("primary")).toBe(1);
	});

	it("declines past the entry cap, delivers once, and records one row per session", () => {
		const ledger = createInjectionLedger();
		let raw: LedgerMessage[] = [system];
		for (let index = 0; index < MAX_RETAINED_ENTRIES; index++) {
			raw = [...raw, user(`q${index}`)];
			expect(
				ledger
					.rebuild("s1", raw, append)
					.retain({ kind: "after", messages: [user(`f${index}`)] }),
			).toBeUndefined();
		}
		for (const extra of ["x", "y"]) {
			raw = [...raw, user(extra)];
			expect(
				ledger
					.rebuild("s1", raw, append)
					.retain({ kind: "after", messages: [user(extra)] }),
			).toBe("entry-cap");
		}
		expect(ledger.size("s1")).toBe(MAX_RETAINED_ENTRIES);
		expect(declineCount()).toBe(1);
		expect(declines()[0]?.subject).toBe("entry-cap:s1");
	});

	it("declines an injection that would pass the byte cap", () => {
		const ledger = createInjectionLedger();
		const raw = [system, user("question")];
		const rebuilt = ledger.rebuild("s1", raw, append);
		expect(
			rebuilt.retain({
				kind: "user-text",
				text: "x".repeat(MAX_RETAINED_BYTES + 1),
			}),
		).toBe("byte-cap");
		expect(ledger.size("s1")).toBe(0);
		expect(declines()[0]?.subject).toBe("byte-cap:s1");
	});

	it("retainLimitsFromConfig keeps a default for an unset key and reads 0 as no cap (#5770)", () => {
		expect(retainLimitsFromConfig(undefined)).toEqual(DEFAULT_RETAIN_LIMITS);
		expect(retainLimitsFromConfig({})).toEqual(DEFAULT_RETAIN_LIMITS);
		expect(
			retainLimitsFromConfig({
				retainMaxEntries: 0,
				retainMaxBytes: 1000,
			}),
		).toEqual({
			maxEntries: Number.POSITIVE_INFINITY,
			maxBytes: 1000,
			maxSessions: MAX_RETAINED_SESSIONS,
		});
		expect(retainLimitsFromConfig({ retainMaxSessions: 0 }).maxSessions).toBe(
			Number.POSITIVE_INFINITY,
		);
	});

	it("declines at a configured entry cap and keeps going without one (#5770)", () => {
		const small = createInjectionLedger({
			...DEFAULT_RETAIN_LIMITS,
			maxEntries: 2,
		});
		const uncapped = createInjectionLedger(
			retainLimitsFromConfig({ retainMaxEntries: 0 }),
		);
		let raw: LedgerMessage[] = [system];
		const outcomes: Array<[string | undefined, string | undefined]> = [];
		for (let index = 0; index < MAX_RETAINED_ENTRIES + 2; index++) {
			raw = [...raw, user(`q${index}`)];
			const injection = {
				kind: "after" as const,
				messages: [user(`f${index}`)],
			};
			outcomes.push([
				small.rebuild("s1", raw, append).retain(injection),
				uncapped.rebuild("s1", raw, append).retain(injection),
			]);
		}
		expect(outcomes.slice(0, 2).map(([capped]) => capped)).toEqual([
			undefined,
			undefined,
		]);
		expect(outcomes[2]?.[0]).toBe("entry-cap");
		expect(small.size("s1")).toBe(2);
		expect(outcomes.every(([, free]) => free === undefined)).toBe(true);
		expect(uncapped.size("s1")).toBe(MAX_RETAINED_ENTRIES + 2);
	});

	it("declines at a configured byte cap and accepts any size without one (#5770)", () => {
		const raw = [system, user("question")];
		const tight = createInjectionLedger({
			...DEFAULT_RETAIN_LIMITS,
			maxBytes: 10,
		});
		expect(
			tight
				.rebuild("s1", raw, append)
				.retain({ kind: "user-text", text: "x".repeat(11) }),
		).toBe("byte-cap");
		const uncapped = createInjectionLedger(
			retainLimitsFromConfig({ retainMaxBytes: 0 }),
		);
		expect(
			uncapped.rebuild("s1", raw, append).retain({
				kind: "user-text",
				text: "x".repeat(MAX_RETAINED_BYTES + 1),
			}),
		).toBeUndefined();
	});

	it("holds a configured number of sessions, and all of them without a cap (#5770)", () => {
		const raw = [system, user("question")];
		const one = createInjectionLedger({
			...DEFAULT_RETAIN_LIMITS,
			maxSessions: 1,
		});
		const many = createInjectionLedger(
			retainLimitsFromConfig({ retainMaxSessions: 0 }),
		);
		for (let index = 0; index <= MAX_RETAINED_SESSIONS; index++) {
			for (const ledger of [one, many])
				ledger
					.rebuild(`s${index}`, raw, append)
					.retain({ kind: "user-text", text: `T${index}` });
		}
		expect(one.size("s0")).toBe(0);
		expect(one.size(`s${MAX_RETAINED_SESSIONS}`)).toBe(1);
		expect(many.size("s0")).toBe(1);
	});

	it("retains nothing without a session id", () => {
		const ledger = createInjectionLedger();
		const raw = [system, user("question")];
		const rebuilt = ledger.rebuild(undefined, raw, append);
		expect(rebuilt.messages).toBe(raw);
		expect(rebuilt.retain({ kind: "user-text", text: "FINDING" })).toBe(
			"no-session-id",
		);
		expect(declines()[0]?.subject).toBe("no-session-id:<no-session>");
	});

	it("re-sends nothing and clears the session when the transcript cannot be hashed", () => {
		const ledger = createInjectionLedger();
		const raw = [system, user("question")];
		ledger
			.rebuild("s1", raw, append)
			.retain({ kind: "user-text", text: "FINDING" });
		const cyclic: Record<string, unknown> = { role: "user" };
		cyclic.content = cyclic;
		const rebuilt = ledger.rebuild(
			"s1",
			[...raw, cyclic as LedgerMessage],
			append,
		);
		expect(rebuilt.reemitted).toBe(0);
		expect(rebuilt.declined).toBe("transcript-not-hashable");
		expect(ledger.size("s1")).toBe(0);
		expect(declines()[0]?.subject).toBe("transcript-not-hashable:s1");
	});

	it("holds at most MAX_RETAINED_SESSIONS sessions, evicting the least recently used", () => {
		const ledger = createInjectionLedger();
		const raw = [system, user("question")];
		for (let index = 0; index <= MAX_RETAINED_SESSIONS; index++)
			ledger
				.rebuild(`s${index}`, raw, append)
				.retain({ kind: "user-text", text: "FINDING" });
		expect(ledger.size("s0")).toBe(0);
		expect(ledger.size(`s${MAX_RETAINED_SESSIONS}`)).toBe(1);
	});

	it("clearSession forgets one session only", () => {
		const ledger = createInjectionLedger();
		const raw = [system, user("question")];
		for (const id of ["a", "b"])
			ledger.rebuild(id, raw, append).retain({ kind: "user-text", text: id });
		ledger.clearSession("a");
		expect(ledger.size("a")).toBe(0);
		expect(ledger.size("b")).toBe(1);
	});

	it("holds() sees text a valid entry carries and nothing a pruned or foreign entry carried (#5240)", () => {
		// RECURRENCE GUARDED: #5240. A per-prompt repeat of an already retained
		// blocker was retained as a new entry each prompt, until the 64-entry cap.
		const ledger = createInjectionLedger();
		const first = [system, user("question")];
		const rebuild = ledger.rebuild("s1", first, append);
		expect(rebuild.holds("BLOCKER-TEXT")).toBe(false);
		rebuild.retain({
			kind: "user-text",
			text: "head\n\nBLOCKER-TEXT\nmore lines",
		});
		const second = [...first, assistant("answer"), user("next prompt")];
		const next = ledger.rebuild("s1", second, append);
		expect(next.holds("BLOCKER-TEXT\nmore lines")).toBe(true);
		expect(next.holds("OTHER-TEXT")).toBe(false);
		expect(ledger.rebuild("other", second, append).holds("BLOCKER-TEXT")).toBe(
			false,
		);
		next.retain({
			kind: "after",
			messages: [user("AFTER-BLOCKER")],
		});
		expect(
			ledger
				.rebuild("s1", [...second, assistant("a2")], append)
				.holds("AFTER-BLOCKER"),
		).toBe(true);
		// A compaction rewrites the prefix: the entry is pruned, so it holds nothing.
		const compacted = ledger.rebuild(
			"s1",
			[system, user("summary of the conversation")],
			append,
		);
		expect(compacted.holds("BLOCKER-TEXT")).toBe(false);
		expect(compacted.holds("AFTER-BLOCKER")).toBe(false);
	});

	it("warns the operator once per session across decline reasons while keeping per-reason degradation rows (#5935)", () => {
		const notices: Array<{ message: string; level?: UserNotifyLevel }> = [];
		wireUserNotifier(() => (message, level) => {
			notices.push({ message, level });
		});

		const ledger = createInjectionLedger({
			maxEntries: 1,
			maxBytes: 100,
			maxSessions: 4,
		});
		const first = [system, user("q0")];
		expect(
			ledger.rebuild("s1", first, append).retain({
				kind: "user-text",
				text: "ok",
			}),
		).toBeUndefined();
		expect(notices).toHaveLength(0);

		// First decline (entry-cap): emits one warning naming reason, setting, and prefix loss.
		const second = [...first, assistant("a0"), user("q1")];
		expect(
			ledger.rebuild("s1", second, append).retain({
				kind: "user-text",
				text: "over-entry",
			}),
		).toBe("entry-cap");
		expect(notices).toHaveLength(1);
		expect(notices[0]?.level).toBe("warning");
		expect(notices[0]?.message).toContain("entry-cap");
		expect(notices[0]?.message).toContain("contextInjection.retainMaxEntries");
		expect(notices[0]?.message).toMatch(/cached prefix/i);

		// Second decline in the same session (same reason): no new warning.
		const third = [...second, assistant("a1"), user("q2")];
		expect(
			ledger.rebuild("s1", third, append).retain({
				kind: "user-text",
				text: "over-entry-again",
			}),
		).toBe("entry-cap");
		expect(notices).toHaveLength(1);

		// Different decline reason in the same session (transcript-not-hashable):
		// still no second warning, while the degradation ledger keeps its per-reason row.
		const cyclic: Record<string, unknown> = { role: "user" };
		cyclic.content = cyclic;
		expect(
			ledger.rebuild("s1", [...third, cyclic as LedgerMessage], append)
				.declined,
		).toBe("transcript-not-hashable");
		expect(notices).toHaveLength(1);
		expect(declineCount()).toBe(2);
		expect(declines().map((entry) => entry.subject)).toEqual([
			"entry-cap:s1",
			"transcript-not-hashable:s1",
		]);

		// A distinct session warns again, naming contextInjection.retainMaxBytes for byte-cap.
		expect(
			ledger.rebuild("s2", first, append).retain({
				kind: "user-text",
				text: "x".repeat(101),
			}),
		).toBe("byte-cap");
		expect(notices).toHaveLength(2);
		expect(notices[1]?.level).toBe("warning");
		expect(notices[1]?.message).toContain("byte-cap");
		expect(notices[1]?.message).toContain("contextInjection.retainMaxBytes");
		expect(notices[1]?.message).toMatch(/cached prefix/i);

		// Missing session id and unhashable transcript also warn once for their session key.
		expect(
			ledger
				.rebuild(undefined, first, append)
				.retain({ kind: "user-text", text: "no-sid" }),
		).toBe("no-session-id");
		expect(notices).toHaveLength(3);
		expect(notices[2]?.message).toContain("no-session-id");
		expect(notices[2]?.message).toMatch(/cached prefix/i);
	});

	it("clearSession resets the warning latch for that session only (#5935)", () => {
		const notices: Array<{ message: string; level?: UserNotifyLevel }> = [];
		wireUserNotifier(() => (message, level) => {
			notices.push({ message, level });
		});

		const ledger = createInjectionLedger({
			maxEntries: 1,
			maxBytes: 1024,
			maxSessions: 4,
		});
		const first = [system, user("q0")];
		const second = [...first, assistant("a0"), user("q1")];
		const third = [...second, assistant("a1"), user("q2")];

		// Both s1 and s2 fill cap=1 and decline once -> 1 warning each.
		for (const id of ["s1", "s2"]) {
			expect(
				ledger.rebuild(id, first, append).retain({
					kind: "user-text",
					text: `ok-${id}`,
				}),
			).toBeUndefined();
			expect(
				ledger.rebuild(id, second, append).retain({
					kind: "user-text",
					text: `over-${id}`,
				}),
			).toBe("entry-cap");
		}
		expect(notices).toHaveLength(2);

		// Clearing s1 resets s1's latch (and entries) while leaving s2 latched.
		ledger.clearSession("s1");
		expect(ledger.size("s1")).toBe(0);
		expect(ledger.size("s2")).toBe(1);

		// s2 declining again still emits no second warning.
		expect(
			ledger.rebuild("s2", third, append).retain({
				kind: "user-text",
				text: "over-s2-again",
			}),
		).toBe("entry-cap");
		expect(notices).toHaveLength(2);

		// s1 filling cap=1 and declining again warns a second time.
		expect(
			ledger.rebuild("s1", first, append).retain({
				kind: "user-text",
				text: "ok-s1-fresh",
			}),
		).toBeUndefined();
		expect(
			ledger.rebuild("s1", second, append).retain({
				kind: "user-text",
				text: "over-s1-fresh",
			}),
		).toBe("entry-cap");
		expect(notices).toHaveLength(3);
		expect(notices[2]?.message).toContain("entry-cap");
	});
});
