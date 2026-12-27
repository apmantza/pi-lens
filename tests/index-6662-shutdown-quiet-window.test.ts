// flake-shape: in-process-mock — the real pi session is held across quiet-window task start so the unawaited teardown race is deterministic; the extension, session, service singleton and logs are real
/**
 * #6662: a quiet window that outlived its session must not rebuild the LSP
 * service or write a row into the ended session's logs.
 *
 * Tier 2, inline-factory mode (#4937 L6): the real `agent_settled` and
 * `session_shutdown` handlers run over THIS test graph's modules, so the test
 * can hold the quiet window inside its first task while the session ends and
 * then await the same promise the handler kicked off unawaited. The gate makes
 * "agent_settled before session_shutdown, task after" deterministic.
 */
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { flushAllNdjsonWriters } from "../clients/ndjson-logger.js";
import { readNdjsonRows } from "./support/ndjson-rows.js";
import {
	fauxAssistantMessage,
	fauxText,
	piSessionFixture,
	startPiSession,
	type PiSession,
} from "./support/pi-session.js";

const fixture = piSessionFixture();

interface QuietGate {
	readonly promise: Promise<void>;
	readonly entered: Promise<void>;
	release: () => void;
	markEntered: () => void;
}

function makeGate(): QuietGate {
	let release!: () => void;
	let markEntered!: () => void;
	return {
		promise: new Promise<void>((resolve) => {
			release = resolve;
		}),
		entered: new Promise<void>((resolve) => {
			markEntered = resolve;
		}),
		release: () => release(),
		markEntered: () => markEntered(),
	};
}

const quiet = vi.hoisted(() => ({
	gate: null as QuietGate | null,
	runs: [] as Promise<void>[],
}));

vi.mock("../clients/quiet-window.js", async (importOriginal) => {
	const actual =
		await importOriginal<typeof import("../clients/quiet-window.js")>();
	return {
		...actual,
		registerQuietWindowTask: (
			name: string,
			fn: Parameters<typeof actual.registerQuietWindowTask>[1],
		) => {
			actual.registerQuietWindowTask(name, async (context) => {
				if (name === "cascade_tier3_reconcile" && quiet.gate) {
					quiet.gate.markEntered();
					await quiet.gate.promise;
				}
				return fn(context);
			});
		},
		runQuietWindow: (deps: Parameters<typeof actual.runQuietWindow>[0]) => {
			const run = actual.runQuietWindow(deps);
			quiet.runs.push(run);
			return run;
		},
	};
});

beforeEach(() => {
	quiet.gate = null;
	quiet.runs.length = 0;
});

afterEach(() => {
	quiet.gate?.release();
	quiet.gate = null;
});

async function startInlineSession(
	cwdName: string,
	responses: readonly ReturnType<typeof fauxAssistantMessage>[],
): Promise<PiSession> {
	return startPiSession({
		root: fixture.root,
		cwd: path.join(fixture.root, cwdName),
		responses,
		inlineFactory: async () => (await import("../index.js")).default,
	});
}

interface LogMark {
	latencyRows: number;
	cascadeRows: number;
}

async function markLogs(session: PiSession): Promise<LogMark> {
	await flushAllNdjsonWriters();
	return {
		latencyRows: (await session.latencyRows()).rows.length,
		cascadeRows: readNdjsonRows(path.join(fixture.root, "home", "cascade.log"))
			.rows.length,
	};
}

async function rowsSince(session: PiSession, mark: LogMark) {
	await flushAllNdjsonWriters();
	const latency = await session.latencyRows();
	const cascade = readNdjsonRows(
		path.join(fixture.root, "home", "cascade.log"),
	);
	return {
		latency: latency.rows.slice(mark.latencyRows),
		cascade: cascade.rows.slice(mark.cascadeRows),
	};
}

describe("#6662 a late quiet window after session_shutdown", () => {
	it("creates no LSP service and writes no ended-session row", async () => {
		const session = await startInlineSession("shutdown", [
			fauxAssistantMessage(fauxText("ok")),
		]);
		expect(session.errors).toEqual([]);
		const { peekOwnedLspService } =
			await import("../clients/lsp/service-singleton.js");
		const {
			_getOutstandingCascadeTouchesForTests,
			recordOutstandingCascadeTouch,
		} = await import("../clients/lsp/cascade-tier.js");
		const mark = await markLogs(session);
		recordOutstandingCascadeTouch({
			filePath: path.join(session.cwd, "neighbor.ts"),
			serverId: "typescript",
			touchedAt: Date.now() - 100,
		});
		const gate = makeGate();
		quiet.gate = gate;

		await session.prompt("hi");
		await gate.entered;
		const run = quiet.runs.at(-1);
		expect(run).toBeDefined();

		await session.dispose();
		gate.release();
		quiet.gate = null;
		await run;

		const rows = await rowsSince(session, mark);
		expect(peekOwnedLspService()).toBeUndefined();
		expect(rows.latency.filter((row) => row.phase === "quiet_window")).toEqual(
			[],
		);
		expect(
			rows.cascade.filter((row) => row.phase === "cascade_tier3_reconcile"),
		).toEqual([]);
		expect(_getOutstandingCascadeTouchesForTests()).toEqual([]);
	}, 60_000);

	it("does not create an LSP service for a live session's quiet window", async () => {
		const session = await startInlineSession("live-no-service", [
			fauxAssistantMessage(fauxText("ok")),
		]);
		expect(session.errors).toEqual([]);
		const { resetLSPService } = await import("../clients/lsp/capabilities.js");
		const { peekOwnedLspService } =
			await import("../clients/lsp/service-singleton.js");
		resetLSPService({ reason: "idle" });
		expect(peekOwnedLspService()).toBeUndefined();
		const mark = await markLogs(session);
		const gate = makeGate();
		quiet.gate = gate;

		const { runQuietWindow } = await import("../clients/quiet-window.js");
		const { RuntimeCoordinator } =
			await import("../clients/runtime-coordinator.js");
		const runtime = new RuntimeCoordinator();
		runtime.resetForSession();
		const run = runQuietWindow({
			runtime,
			dbg: () => {},
			cwd: session.cwd,
		});
		await gate.entered;
		gate.release();
		quiet.gate = null;
		await run;

		const rows = await rowsSince(session, mark);
		expect(peekOwnedLspService()).toBeUndefined();
		expect(
			rows.cascade.filter((row) => row.phase === "cascade_tier3_reconcile"),
		).toEqual([]);
	}, 60_000);

	it("plain status and open-doc readers do not create an LSP service", async () => {
		const session = await startInlineSession("plain-readers", []);
		expect(session.errors).toEqual([]);
		const { resetLSPService } = await import("../clients/lsp/capabilities.js");
		const { peekOwnedLspService } =
			await import("../clients/lsp/service-singleton.js");
		const { lspStatus } = await import("../clients/lens-engine.js");
		const { collectTrackedPaths } =
			await import("../clients/observed-mutation-sources.js");
		resetLSPService({ reason: "idle" });
		expect(peekOwnedLspService()).toBeUndefined();

		expect(lspStatus()).toEqual({
			aliveClients: 0,
			servers: [],
			brokenServers: [],
		});
		expect(collectTrackedPaths({ cwd: session.cwd, limit: 10 })).toEqual([]);
		expect(peekOwnedLspService()).toBeUndefined();
	}, 60_000);

	it.each([
		["reload", { reason: "reload" } as const],
		["new session", { reason: "new" } as const],
	])(
		"writes no quiet_window row for the ended session after %s",
		async (_name, replacement) => {
			const session = await startInlineSession(`switch-${replacement.reason}`, [
				fauxAssistantMessage(fauxText("ok")),
			]);
			expect(session.errors).toEqual([]);
			const mark = await markLogs(session);
			const gate = makeGate();
			quiet.gate = gate;

			await session.prompt("hi");
			await gate.entered;
			const run = quiet.runs.at(-1);
			expect(run).toBeDefined();

			await session.restart(replacement, [
				fauxAssistantMessage(fauxText("after")),
			]);
			gate.release();
			quiet.gate = null;
			await run;

			const rows = await rowsSince(session, mark);
			expect(
				rows.latency.filter((row) => row.phase === "quiet_window"),
			).toEqual([]);
		},
		60_000,
	);
});
