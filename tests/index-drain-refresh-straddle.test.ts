/**
 * #3576: `agent_settled`'s post-drain observed-ledger refresh belongs to the
 * session its drain started in.
 *
 * `refreshObservedLedgerSafely` runs after the deferred drain and re-baselines
 * the files the drain handed the observed-mutation net, with the read guard of
 * whichever session is current. `/new`, fork or resume can run while the drain
 * awaits its formatter; a refresh after that walks the next session's
 * `handled` set with the next session's read guard. This file prevents that
 * recurrence: the refresh of a drain whose session was replaced is dropped
 * with one generation-guard ledger row, and a drain that stays in its session
 * still refreshes (shape 54).
 *
 * Production chain: the real extension activation and `agent_settled`
 * handler (`index.ts`), the real module-level `RuntimeCoordinator` handed to
 * the drain, and the real `refreshObservedMutationLedger` (wrapped, not
 * replaced). The drain itself is doubled: it only replaces the session, the
 * way `/new` lands while the real drain awaits its formatter.
 */
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const drain = vi.hoisted(() => ({
	replaceSession: false,
	/** A successor session start mid-drain (R11-F1): reset the net and mark a file. */
	successor: undefined as
		| ((runtime: { resetForSession: () => void }) => void)
		| undefined,
	/** #5108 F8: a loss notice the doubled drain queues, as the real one does. */
	lossNotice: undefined as string | undefined,
	/** The runtime the doubled drain received, so a probe can start a successor during refresh I/O. */
	runtime: undefined as { resetForSession: () => void } | undefined,
}));
const refresh = vi.hoisted(() => ({ calls: 0 }));
const refreshTiming = vi.hoisted(() => ({
	afterResolve: undefined as (() => void) | undefined,
}));

vi.mock("../clients/bootstrap.js", async () => {
	const { bootstrapSeamMock } = await import("./support/bootstrap-mock.js");
	return bootstrapSeamMock(async () => ({}));
});
vi.mock("../clients/runtime-session.js", () => ({
	handleSessionStart: async (deps: {
		runtime: { projectRoot: string; resetForSession: () => void };
		ctxCwd?: string;
	}) => {
		// #5146 F1: the real start begins a fresh scope before its first await
		// (runtime-session.ts). Without it an earlier case's shutdown leaves the
		// scope retired, a handle captured on it reads current, and the replaced
		// drain's refresh is not dropped (seed 202: "expected 1 to be +0").
		deps.runtime.resetForSession();
		if (deps.ctxCwd) deps.runtime.projectRoot = deps.ctxCwd;
	},
}));
// #5108 F8: the double queues its loss notice the way the real drain's
// `queueAgentAdvisory(text, advisoryScope ?? session)` does. The real path
// needs a whole-package fixer that overwrites an agent edit mid-drain (the
// `tests/clients/fix-run-restore.test.ts` clippy fixture), which this file's
// drain double replaces; that file pins the real drain, this one pins the
// scope `index.ts` hands it.
vi.mock("../clients/runtime-agent-end.js", async () => {
	const { queueAgentAdvisory } = await import("../clients/agent-nudge.js");
	return {
		handleAgentEnd: vi.fn(
			async (deps: {
				runtime: {
					resetForSession: () => void;
					captureSessionGeneration: () => unknown;
				};
				advisoryScope?: unknown;
			}) => {
				drain.runtime = deps.runtime;
				if (drain.replaceSession) deps.runtime.resetForSession();
				drain.successor?.(deps.runtime);
				if (drain.lossNotice !== undefined)
					queueAgentAdvisory(
						drain.lossNotice,
						(deps.advisoryScope ??
							deps.runtime.captureSessionGeneration()) as never,
					);
				return undefined;
			},
		),
	};
});
vi.mock("../clients/observed-mutation.js", async (importOriginal) => {
	const actual =
		await importOriginal<typeof import("../clients/observed-mutation.js")>();
	return {
		...actual,
		prepareObservedMutationLedgerRefresh: (
			...args: Parameters<typeof actual.prepareObservedMutationLedgerRefresh>
		): ReturnType<typeof actual.prepareObservedMutationLedgerRefresh> => {
			const prepared = actual
				.prepareObservedMutationLedgerRefresh(...args)
				.then((value) => ({
					...value,
					commit: () => {
						refresh.calls += 1;
						value.commit();
					},
				}));
			const after = refreshTiming.afterResolve;
			if (after === undefined) return prepared;
			refreshTiming.afterResolve = undefined;
			return {
				then(
					onFulfilled: (value: unknown) => unknown,
					onRejected: (reason: unknown) => unknown,
				) {
					prepared.then((value) => {
						onFulfilled(value);
						// Two hops: the thenable resolution reaches
						// `refreshObservedLedgerSafely`'s own async return first, then
						// the index.ts continuation that runs the sync check+commit.
						void Promise.resolve().then(() => Promise.resolve().then(after));
					}, onRejected);
				},
			} as unknown as ReturnType<
				typeof actual.prepareObservedMutationLedgerRefresh
			>;
		},
	};
});

import {
	getDegradationSummary,
	resetDegradationLedger,
} from "../clients/degradation-ledger.js";
import { _resetAgentNudgeForTests } from "../clients/agent-nudge.js";
import {
	_observedMutationStateForTests,
	noteMutationHandled,
	resetObservedMutationNet,
	runObservedSettledSweep,
} from "../clients/observed-mutation.js";
import { normalizeMapKey } from "../clients/path-utils.js";
import { _resetSessionLifecycleForTests } from "../clients/session-lifecycle.js";
import extension from "../index.js";
import { makeContextWithSystemEvent } from "./support/host-event-factory.js";
import { drainRegisteredBackgroundWritesForTests } from "./support/background-write-drains.js";
import { endMockSessions } from "./support/mock-session-teardown.js";
import { createPiMock, makeCtx } from "./support/pi-mock.js";
import { removeTempDirSync } from "./clients/test-utils.js";

describe("#3576: the post-drain ledger refresh stays in the drain's session", () => {
	let tmp: string;
	let prevDataDir: string | undefined;

	beforeEach(() => {
		tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pi-lens-3576-refresh-"));
		prevDataDir = process.env.PILENS_DATA_DIR;
		process.env.PILENS_DATA_DIR = path.join(tmp, "data");
		refresh.calls = 0;
		refreshTiming.afterResolve = undefined;
		drain.successor = undefined;
		drain.runtime = undefined;
		resetDegradationLedger();
	});

	afterEach(async () => {
		refreshTiming.afterResolve = undefined;
		drain.successor = undefined;
		drain.runtime = undefined;
		// #5146: end the session before the data dir and the root go.
		await endMockSessions();
		// A shutdown leaves an NDJSON flush queued; join it before the root goes,
		// or the flush recreates the removed root after this hook.
		await new Promise<void>((resolve) => setImmediate(resolve));
		await drainRegisteredBackgroundWritesForTests();
		if (prevDataDir === undefined) delete process.env.PILENS_DATA_DIR;
		else process.env.PILENS_DATA_DIR = prevDataDir;
		removeTempDirSync(tmp);
	});

	async function settle(replaceSession: boolean): Promise<void> {
		drain.replaceSession = replaceSession;
		const pi = createPiMock();
		extension(pi.asExtensionAPI());
		const ctx = makeCtx({ cwd: tmp, sessionId: "s-3576-refresh" });
		await pi.emit("session_start", { reason: "startup" }, ctx);
		await pi.emit("agent_settled", {}, ctx);
	}

	it("a drain whose session was replaced does not refresh the next session's ledger", async () => {
		await settle(true);
		expect(refresh.calls).toBe(0);
		expect(
			getDegradationSummary()
				.filter((group) => group.kind === "generation-guard-stale-write")
				.flatMap((group) => group.latestReasons.map((r) => r.subject)),
		).toEqual([`runtime-session:observed-ledger-refresh:${tmp}`]);
	});

	it("no-drop (shape 54): a drain that stays in its session refreshes the ledger", async () => {
		await settle(false);
		expect(refresh.calls).toBe(1);
	});

	it("a settle whose scope was already retired before entry still refreshes its ledger", async () => {
		drain.replaceSession = false;
		const pi = createPiMock();
		extension(pi.asExtensionAPI());
		const ctx = makeCtx({ cwd: tmp, sessionId: "s-3576-refresh" });
		await pi.emit("session_start", { reason: "startup" }, ctx);
		await pi.emit("session_shutdown", { reason: "reload" }, ctx);
		await pi.emit("agent_settled", {}, ctx);
		expect(refresh.calls).toBe(1);
	});

	it("drops the refresh when a successor session starts while a retired-entry settle drains (R11-F1)", async () => {
		const successorFile = path.join(tmp, "successor.ts");
		fs.writeFileSync(successorFile, "export const successor = 1;\n");
		drain.replaceSession = false;
		drain.successor = (runtime) => {
			runtime.resetForSession();
			resetObservedMutationNet();
			noteMutationHandled(successorFile);
		};
		const pi = createPiMock();
		extension(pi.asExtensionAPI());
		const ctx = makeCtx({ cwd: tmp, sessionId: "s-3576-refresh" });
		await pi.emit("session_start", { reason: "startup" }, ctx);
		await pi.emit("session_shutdown", { reason: "reload" }, ctx);
		await pi.emit("agent_settled", {}, ctx);
		expect(refresh.calls).toBe(0);
		expect(_observedMutationStateForTests().handled).toContain(
			normalizeMapKey(path.resolve(successorFile)),
		);
		expect(
			getDegradationSummary()
				.filter((group) => group.kind === "generation-guard-stale-write")
				.flatMap((group) => group.latestReasons.map((r) => r.subject)),
		).toEqual([`runtime-session:observed-ledger-refresh:${tmp}`]);
	});

	function staleRefreshSubjects(): string[] {
		return getDegradationSummary()
			.filter((group) => group.kind === "generation-guard-stale-write")
			.flatMap((group) => group.latestReasons.map((r) => r.subject));
	}

	async function startSettleWithNet(files: string[]): Promise<{
		pi: ReturnType<typeof createPiMock>;
		ctx: ReturnType<typeof makeCtx>;
	}> {
		const pi = createPiMock();
		extension(pi.asExtensionAPI());
		const ctx = makeCtx({ cwd: tmp, sessionId: "s-3576-refresh" });
		await pi.emit("session_start", { reason: "startup" }, ctx);
		resetObservedMutationNet();
		for (const filePath of files) noteMutationHandled(filePath);
		return { pi, ctx };
	}

	it("keeps a successor's handled mark when it starts during the refresh stat (R12-F1 overlap)", async () => {
		const sharedFile = path.join(tmp, "shared.ts");
		fs.writeFileSync(sharedFile, "export const shared = 1;\n");
		const { pi, ctx } = await startSettleWithNet([sharedFile]);
		const realStat = fs.promises.stat.bind(fs.promises);
		const wanted = path.resolve(sharedFile);
		let fired = false;
		const statSpy = vi.spyOn(fs.promises, "stat").mockImplementation(((
			...args: Parameters<typeof realStat>
		) => {
			if (!fired && path.resolve(String(args[0])) === wanted) {
				fired = true;
				drain.runtime!.resetForSession();
				resetObservedMutationNet();
				noteMutationHandled(sharedFile);
			}
			return realStat(...args);
		}) as typeof fs.promises.stat);
		try {
			await pi.emit("agent_settled", {}, ctx);
		} finally {
			statSpy.mockRestore();
		}
		expect(fired).toBe(true);
		expect(_observedMutationStateForTests().handled).toContain(
			normalizeMapKey(path.resolve(sharedFile)),
		);
		expect(staleRefreshSubjects()).toEqual([
			`runtime-session:observed-ledger-refresh:${tmp}`,
		]);
	});

	it("keeps a successor's mark and pre-successor bytes off its ledger when it starts during the refresh read (R12-F1 after-read)", async () => {
		const sharedFile = path.join(tmp, "shared-after-read.ts");
		fs.writeFileSync(sharedFile, "export const shared = 1;\n");
		const { pi, ctx } = await startSettleWithNet([sharedFile]);
		const realRead = fs.promises.readFile.bind(fs.promises);
		const wanted = path.resolve(sharedFile);
		let fired = false;
		const readSpy = vi
			.spyOn(fs.promises, "readFile")
			.mockImplementation((async (...args: Parameters<typeof realRead>) => {
				const content = await realRead(...args);
				if (!fired && path.resolve(String(args[0])) === wanted) {
					fired = true;
					drain.runtime!.resetForSession();
					resetObservedMutationNet();
					fs.writeFileSync(sharedFile, "export const shared = 1234;\n");
					noteMutationHandled(sharedFile);
				}
				return content;
			}) as typeof fs.promises.readFile);
		try {
			await pi.emit("agent_settled", {}, ctx);
		} finally {
			readSpy.mockRestore();
		}
		expect(fired).toBe(true);
		expect(_observedMutationStateForTests().handled).toContain(
			normalizeMapKey(path.resolve(sharedFile)),
		);
		expect(_observedMutationStateForTests().ledger).not.toContain(
			normalizeMapKey(path.resolve(sharedFile)),
		);
		expect(staleRefreshSubjects()).toEqual([
			`runtime-session:observed-ledger-refresh:${tmp}`,
		]);
		const swept = await runObservedSettledSweep({
			projectRoot: tmp,
			turnIndex: 1,
			getTrackedPaths: () => [sharedFile],
			record: () => true,
		});
		expect(swept.drifted).not.toContain(
			normalizeMapKey(path.resolve(sharedFile)),
		);
	});

	it("does not write the old scope's ledger into a successor's net (R12-F1 disjoint)", async () => {
		const oldFile = path.join(tmp, "old-handled.ts");
		const successorFile = path.join(tmp, "successor-only.ts");
		fs.writeFileSync(oldFile, "export const old = 1;\n");
		fs.writeFileSync(successorFile, "export const successor = 1;\n");
		const { pi, ctx } = await startSettleWithNet([oldFile]);
		const realRead = fs.promises.readFile.bind(fs.promises);
		const wanted = path.resolve(oldFile);
		let fired = false;
		const readSpy = vi
			.spyOn(fs.promises, "readFile")
			.mockImplementation((async (...args: Parameters<typeof realRead>) => {
				const content = await realRead(...args);
				if (!fired && path.resolve(String(args[0])) === wanted) {
					fired = true;
					drain.runtime!.resetForSession();
					resetObservedMutationNet();
					noteMutationHandled(successorFile);
				}
				return content;
			}) as typeof fs.promises.readFile);
		try {
			await pi.emit("agent_settled", {}, ctx);
		} finally {
			readSpy.mockRestore();
		}
		expect(fired).toBe(true);
		expect(_observedMutationStateForTests().handled).toContain(
			normalizeMapKey(path.resolve(successorFile)),
		);
		expect(_observedMutationStateForTests().ledger).not.toContain(
			normalizeMapKey(path.resolve(oldFile)),
		);
		expect(staleRefreshSubjects()).toEqual([
			`runtime-session:observed-ledger-refresh:${tmp}`,
		]);
	});

	it("commits the staged refresh before a successor scheduled right after the reads (R12-F1 write barrier)", async () => {
		const sharedFile = path.join(tmp, "successor-next-microtask.ts");
		fs.writeFileSync(sharedFile, "export const shared = 1;\n");
		const { pi, ctx } = await startSettleWithNet([sharedFile]);
		let fired = false;
		refreshTiming.afterResolve = () => {
			fired = true;
			drain.runtime!.resetForSession();
			resetObservedMutationNet();
			noteMutationHandled(sharedFile);
		};
		await pi.emit("agent_settled", {}, ctx);
		expect(fired).toBe(true);
		expect(_observedMutationStateForTests().handled).toContain(
			normalizeMapKey(path.resolve(sharedFile)),
		);
		expect(_observedMutationStateForTests().ledger).not.toContain(
			normalizeMapKey(path.resolve(sharedFile)),
		);
	});
});

/**
 * #5108 F8: `index.ts` hands the agent_settled drain the scope of the session
 * that settled, resolved as that session's `context` drain resolves it.
 * Recurrence prevented: the F5 shape at the index.ts call (#5114 verify r3,
 * m11): the drain's loss notice for a concurrent secondary (#473) queued under
 * the coordinator's scope, the primary's, so the secondary's own context never
 * carried it.
 */
describe("#5108 F8: the agent_settled drain's advisory reaches the session that settled", () => {
	let primaryRoot: string;
	let secondaryRoot: string;

	beforeEach(() => {
		_resetSessionLifecycleForTests();
		_resetAgentNudgeForTests();
		primaryRoot = fs.mkdtempSync(path.join(os.tmpdir(), "pi-lens-5108-p-"));
		secondaryRoot = fs.mkdtempSync(path.join(os.tmpdir(), "pi-lens-5108-s-"));
	});

	afterEach(async () => {
		// #5146: end both sessions before their roots go.
		await endMockSessions();
		drain.lossNotice = undefined;
		removeTempDirSync(primaryRoot);
		removeTempDirSync(secondaryRoot);
	});

	it("queues a secondary's drain notice for the secondary's own context", async () => {
		drain.lossNotice = "lost edit in drain.rs";
		const pi = createPiMock();
		extension(pi.asExtensionAPI());
		const primary = () =>
			makeCtx({ cwd: primaryRoot, sessionId: "pi-5108-f8-p" });
		const secondary = () =>
			makeCtx({ cwd: secondaryRoot, sessionId: "pi-5108-f8-s" });
		await pi.emit("session_start", { reason: "startup" }, primary());
		// A different root: declined as a concurrent secondary with its own scope.
		await pi.emit("session_start", { reason: "startup" }, secondary());
		await pi.emit("agent_settled", {}, secondary());

		const textOf = async (ctx: ReturnType<typeof makeCtx>) => {
			const injected = (await pi.emit(
				"context_with_system",
				makeContextWithSystemEvent([{ role: "user", content: "go" }]),
				ctx,
			)) as { messages?: Array<{ content: unknown }> } | undefined;
			return JSON.stringify((injected?.messages ?? []).map((m) => m.content));
		};
		expect(await textOf(secondary())).toContain("drain.rs");
		expect(await textOf(primary())).not.toContain("drain.rs");
	});
});
