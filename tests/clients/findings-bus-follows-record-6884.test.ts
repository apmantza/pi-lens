import * as fs from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
	getDegradationSummary,
	resetDegradationLedger,
} from "../../clients/degradation-ledger.js";
import {
	_resetDiagnosticsPublishForTests,
	BUS_DIAGNOSTICS_EVENT,
	type PilensDiagnosticsPayload,
	wireDiagnosticsBusEmitter,
} from "../../clients/diagnostics-publish.js";
import {
	beginScope,
	nextOrderTurn,
	retireScope,
} from "../../clients/session-scope.js";
import {
	announceWidgetFindings,
	clearWidgetState,
	exportWidgetState,
	getFileDiagnostics,
	markWidgetFileBlockersStale,
	markWidgetFileDependencyGone,
	recordDiagnostics,
	recordFormatter,
	recordLateServerAnswer,
	recordRunner,
	reconcileCascadeNeighborLspErrors,
	reconcileScanDiagnostics,
	reconcileStaleWidgetFiles,
	settleOwedServer,
	syncWidgetHeldRows,
	widgetStore,
} from "../../clients/widget-state.js";
import { writeOrderToken } from "../../clients/write-ordering-guard.js";
import { setupTestEnvironment } from "./test-utils.js";

// Recurrence (#6884): the findings record changed in about twenty places and
// two of them told `pilens:diagnostics`. A listener kept a deleted file's
// error, a finished session's errors, and read a file nobody checked as clean.

let env: ReturnType<typeof setupTestEnvironment>;
let scope: ReturnType<typeof beginScope>;
let sent: PilensDiagnosticsPayload[];

const wire = () =>
	wireDiagnosticsBusEmitter((name, payload) => {
		if (name === BUS_DIAGNOSTICS_EVENT)
			sent.push(payload as PilensDiagnosticsPayload);
	});
const flushed = () => Promise.resolve();
const row = (
	message: string,
	extra: { line?: number; tool?: string; serverId?: string | undefined } = {},
) => ({
	tool: "lsp",
	serverId: "typescript",
	severity: "error",
	semantic: "blocking" as const,
	message,
	line: 1,
	...extra,
});
/** `path: messages` of each file entry, `path? reason` of each unchecked one. */
const said = () =>
	sent.map((m) => [
		...m.files.map(
			(f) => `${base(f.path)}: ${f.diagnostics.map((d) => d.message).join()}`,
		),
		...(m.unchecked ?? []).map((u) => `${base(u.path)}? ${u.reason}`),
	]);
const base = (p: string) => p.slice(p.lastIndexOf("/") + 1);

beforeEach(() => {
	env = setupTestEnvironment("pi-lens-bus-record-");
	scope = beginScope({ role: "primary" });
	sent = [];
	wire();
});
afterEach(() => {
	retireScope(scope, "shutdown");
	clearWidgetState();
	_resetDiagnosticsPublishForTests();
	env.cleanup();
});

function file(name: string): string {
	const filePath = join(env.tmpDir, name);
	fs.writeFileSync(filePath, "export const a = 1;\nexport const b = 2;\n");
	return filePath;
}
const age = (filePath: string) =>
	fs.utimesSync(filePath, new Date(1_000_000), new Date(1_000_000));
const touch = (filePath: string) => {
	const later = new Date(Date.now() + 60_000);
	fs.utimesSync(filePath, later, later);
};

describe("pilens:diagnostics follows the findings record (#6884)", () => {
	it("sends the answer a server gave after the edit", async () => {
		const a = file("a.ts");
		recordDiagnostics(a, [], undefined, undefined, {
			reason: "typescript did not answer in time",
		});
		await flushed();
		recordLateServerAnswer(a, "typescript", [row("late")], {
			readAtMs: Date.now() + 1000,
			proven: true,
		});
		await flushed();
		expect(said()[0]).toEqual(["a.ts? typescript did not answer in time"]);
		expect(said().at(-1)?.[0]).toBe("a.ts: late");
	});

	it("sends what an on-demand scan found, and what it cleared", async () => {
		const a = file("a.ts");
		reconcileScanDiagnostics(a, [row("found")], true, Date.now());
		await flushed();
		reconcileScanDiagnostics(a, [], true, Date.now());
		await flushed();
		expect(said()).toEqual([["a.ts: found"], ["a.ts: "]]);
	});

	it("sends the error that an edit caused in another file", async () => {
		const other = file("other.ts");
		reconcileCascadeNeighborLspErrors(other, [row("broken by a.ts")]);
		await flushed();
		expect(said()).toEqual([["other.ts: broken by a.ts"]]);
	});

	it("sends an empty list for a deleted file, and nothing for a clean one", async () => {
		const gone = file("gone.ts");
		const clean = file("clean.ts");
		recordDiagnostics(gone, [row("boom")]);
		recordDiagnostics(clean, []);
		await flushed();
		sent.length = 0;
		fs.rmSync(gone);
		fs.rmSync(clean);
		await reconcileStaleWidgetFiles();
		await flushed();
		expect(said()).toEqual([["gone.ts: "]]);
	});

	it("sends nothing of an answer that settles after its file was deleted", async () => {
		const gone = file("gone.ts");
		recordDiagnostics(gone, [row("boom")]);
		await flushed();
		const held = Date.now();
		resetDegradationLedger();
		fs.rmSync(gone);
		await reconcileStaleWidgetFiles();
		await flushed();
		sent.length = 0;
		// Every way into the store, each with an answer read before the delete.
		const admitted = recordDiagnostics(gone, [row("boom")]);
		reconcileScanDiagnostics(gone, [row("boom")], true, held);
		reconcileCascadeNeighborLspErrors(gone, [row("boom")]);
		recordLateServerAnswer(gone, "typescript", [row("boom")], {
			readAtMs: held,
			proven: true,
		});
		recordRunner(gone, "tsc", "running", 0);
		recordFormatter(gone, "biome", false, false);
		await flushed();
		expect(said()).toEqual([]);
		expect(admitted).toBe(false);
		expect(exportWidgetState().files).toEqual([]);
		// Six refused writes, one record of it.
		expect(
			getDegradationSummary().find(
				(d) => d.kind === "widget-write-for-deleted-file",
			)?.count,
		).toBe(1);

		// Written again, it is a file like any other.
		file("gone.ts");
		expect(recordDiagnostics(gone, [row("again")])).toBe(true);
		await flushed();
		expect(said()).toEqual([["gone.ts: again"]]);
	});

	it("sends an empty list when an unchecked file is deleted", async () => {
		const a = file("a.ts");
		recordDiagnostics(a, [], undefined, undefined, { reason: "silent" });
		await flushed();
		sent.length = 0;
		fs.rmSync(a);
		await reconcileStaleWidgetFiles();
		await flushed();
		expect(said()).toEqual([["a.ts: "]]);
	});

	// Recurrence (#6889 r3): the failed message took the proof of the delete with
	// it, and the listener kept the file as unchecked for good.
	it.each([
		[
			"deleted",
			async (a: string) => {
				fs.rmSync(a);
				await reconcileStaleWidgetFiles();
			},
			["a.ts: ", "b.ts: later"],
		],
		[
			"found clean",
			async (a: string) => {
				recordDiagnostics(a, []);
			},
			["a.ts: ", "b.ts: later"],
		],
		[
			"found clean, then dropped from the record",
			async (a: string) => {
				recordDiagnostics(a, []);
				await flushed();
				clearWidgetState();
			},
			["a.ts: ", "b.ts: later"],
		],
		[
			"still unchecked, then dropped from the record",
			async (a: string) => {
				recordDiagnostics(a, [], undefined, undefined, { reason: "other" });
				await flushed();
				clearWidgetState();
			},
			["b.ts: later"],
		],
		[
			"dropped from the record with no proof",
			async () => clearWidgetState(),
			["b.ts: later"],
		],
	] as const)(
		"after a failed send, an unchecked file that was %s",
		async (_how, change, expected) => {
			const a = file("a.ts");
			recordDiagnostics(a, [], undefined, undefined, { reason: "silent" });
			await flushed();
			sent.length = 0;
			wireDiagnosticsBusEmitter(() => {
				throw new Error("the listener's host is gone");
			});
			await change(a);
			await flushed();
			wire();
			recordDiagnostics(file("b.ts"), [row("later")]);
			await flushed();
			expect(said().flat().sort()).toEqual(expected);
		},
	);

	describe("a change that only its own writer knows", () => {
		const owed = async () => {
			const a = file("a.ts");
			const readAtMs = Date.now() + 1000;
			recordDiagnostics(
				a,
				[],
				undefined,
				readAtMs,
				{
					reason: "typescript deferred (diagnostics are incomplete)",
					scanners: { silentServerIds: [], otherReason: undefined },
				},
				new Set(["typescript"]),
			);
			await flushed();
			sent.length = 0;
			return { a, readAtMs };
		};
		const unproven =
			"a.ts? typescript's late answer is not confirmed for the current file (diagnostics are incomplete)";

		it("sends the new note when an unproven answer found nothing", async () => {
			const { a, readAtMs } = await owed();
			recordLateServerAnswer(a, "typescript", [], { readAtMs, proven: false });
			await flushed();
			expect(said()).toEqual([[unproven]]);
		});

		it("sends the new note when the file changed before the answer", async () => {
			const { a, readAtMs } = await owed();
			touch(a);
			recordLateServerAnswer(a, "typescript", [row("old")], {
				readAtMs,
				proven: true,
			});
			await flushed();
			expect(said()).toEqual([[unproven]]);
		});

		it("sends the new note when the server gave up", async () => {
			const { a, readAtMs } = await owed();
			settleOwedServer(
				{ filePath: a, serverId: "typescript", markedAtMs: readAtMs },
				"gave up",
			);
			await flushed();
			expect(said()).toEqual([
				["a.ts? typescript did not answer (diagnostics are incomplete)"],
			]);
		});

		it("sends a file as pending when a file it needs is deleted", async () => {
			const a = file("a.ts");
			recordDiagnostics(a, [row("warn", { tool: "eslint" })]);
			await flushed();
			sent.length = 0;
			markWidgetFileDependencyGone(a, false);
			await flushed();
			expect(said()).toEqual([["a.ts: warn", "a.ts? pending"]]);
		});

		it("sends the rows left when the commit gate drops one", async () => {
			const a = file("a.ts");
			const dropped = { ...row("dropped"), heldBy: [{ serverId: "eslint" }] };
			recordDiagnostics(a, [row("stays"), dropped]);
			await flushed();
			sent.length = 0;
			syncWidgetHeldRows(a, []);
			await flushed();
			expect(said()).toEqual([["a.ts: stays"]]);
		});
	});

	// Folder permissions stop neither root nor Windows.
	it.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
		"never sends an unchecked file that cannot be read now as clean",
		async () => {
			fs.mkdirSync(join(env.tmpDir, "shut"));
			const a = file("shut/a.ts");
			recordDiagnostics(a, [], undefined, undefined, { reason: "silent" });
			await flushed();
			sent.length = 0;
			fs.chmodSync(join(env.tmpDir, "shut"), 0o000);
			try {
				expect(await reconcileStaleWidgetFiles()).toBe(1);
				await flushed();
				expect(said()).toEqual([]);
			} finally {
				fs.chmodSync(join(env.tmpDir, "shut"), 0o755);
			}
		},
	);

	it("never sends a changed file nobody rechecked as clean", async () => {
		const a = file("a.ts");
		recordDiagnostics(a, [row("old", { serverId: undefined, tool: "tsc" })]);
		await flushed();
		sent.length = 0;
		touch(a);
		await reconcileStaleWidgetFiles();
		await flushed();
		expect(sent).toHaveLength(1);
		expect(sent[0]?.files).toEqual([]);
		expect(said()).toEqual([["a.ts? pending"]]);
	});

	it("says a blocker demoted by a dependency is not known, not clean", async () => {
		const a = file("a.ts");
		recordDiagnostics(a, [row("maybe")]);
		await flushed();
		sent.length = 0;
		markWidgetFileBlockersStale(a, "dependency-drift");
		await flushed();
		expect(said()).toEqual([
			["a.ts: maybe", "a.ts? a file it depends on changed"],
		]);
	});

	it("sends known rows beside the server that stayed silent", async () => {
		const a = file("a.ts");
		recordDiagnostics(a, [row("known")], undefined, undefined, {
			reason: "eslint did not answer",
		});
		await flushed();
		expect(said()).toEqual([["a.ts: known", "a.ts? eslint did not answer"]]);
		expect(sent[0]?.v).toBe(1);
	});

	it("sends a row a reader found past the end of the file", async () => {
		const a = file("a.ts");
		fs.writeFileSync(a, "x\n".repeat(9));
		recordDiagnostics(a, [row("tail", { line: 9 })]);
		await flushed();
		sent.length = 0;
		fs.writeFileSync(a, "x\n");
		touch(a);
		getFileDiagnostics(a);
		await flushed();
		await flushed();
		expect(said()).toEqual([["a.ts? pending"]]);
	});

	it("batches one step into one message and skips what did not change", async () => {
		const a = file("a.ts");
		const b = file("b.ts");
		recordDiagnostics(a, [row("first")]);
		recordDiagnostics(b, [row("b")]);
		recordDiagnostics(a, [row("second")]);
		await flushed();
		recordDiagnostics(b, [row("b")]);
		await flushed();
		recordRunner(b, "tsc", "running", 0);
		await flushed();
		expect(said()).toEqual([["a.ts: second", "b.ts: b"]]);
		expect(sent.map((m) => m.seq)).toEqual([1]);
	});

	it("catches up after a stretch with no live listener target", async () => {
		const a = file("a.ts");
		const b = file("b.ts");
		recordDiagnostics(a, [row("a")]);
		await flushed();
		wireDiagnosticsBusEmitter(undefined);
		recordDiagnostics(a, []);
		await flushed();
		sent.length = 0;
		wire();
		recordDiagnostics(b, [row("b")]);
		await flushed();
		expect(said()).toEqual([["a.ts: ", "b.ts: b"]]);
	});
});

describe("session replacement (#6884)", () => {
	const ctx = () => ({
		reason: "new" as const,
		source: "none" as const,
		sessionManager: undefined,
		cwd: env.tmpDir,
	});
	const start = async () => {
		announceWidgetFindings();
		await flushed();
	};

	it("/new retracts what was sent, and calls no unchecked file clean", async () => {
		const a = file("a.ts");
		const unknown = file("unknown.ts");
		recordDiagnostics(a, [row("old session")]);
		recordDiagnostics(unknown, [], undefined, undefined, { reason: "silent" });
		await flushed();
		sent.length = 0;
		widgetStore.reset?.(scope);
		await start();
		expect(said()).toEqual([["a.ts: "]]);
	});

	it("/new retracts findings whose file became unchecked meanwhile", async () => {
		const a = file("a.ts");
		recordDiagnostics(a, [row("old session")]);
		await flushed();
		recordDiagnostics(a, [], undefined, undefined, { reason: "silent" });
		await flushed();
		sent.length = 0;
		widgetStore.reset?.(scope);
		await start();
		expect(said()).toEqual([["a.ts: "]]);
	});

	it("/fork and /reload send the kept record again: their listeners start empty", async () => {
		const a = file("a.ts");
		recordDiagnostics(a, [row("kept")]);
		await flushed();
		sent.length = 0;
		await start();
		expect(said()).toEqual([["a.ts: kept"]]);
	});

	it.each(["reset", "restore"] as const)(
		"refuses a pipeline of the replaced session that ends after the %s",
		async (how) => {
			const a = file("a.ts");
			age(a);
			const oldToken = writeOrderToken(nextOrderTurn(), 7);
			const saved = exportWidgetState();
			if (how === "reset") widgetStore.reset?.(scope);
			else
				await widgetStore.restore(scope, saved, {
					...ctx(),
					reason: "resume",
					source: "own-sidecar",
					savedAt: Date.now(),
				});
			await start();
			recordRunner(a, "tsc", "running", 0, undefined, oldToken);
			recordDiagnostics(a, [row("replaced")], oldToken);
			await flushed();
			expect(said()).toEqual([]);
			expect(exportWidgetState().files).toEqual([]);

			recordDiagnostics(a, [row("live")], writeOrderToken(nextOrderTurn(), 1));
			await flushed();
			expect(said()).toEqual([["a.ts: live"]]);
		},
	);
});
