/**
 * #6560, below the host: which recorded rows an import change questions, what
 * it may cost, and which answer may retire them.
 * `tests/index-6560-import-recheck.test.ts` drives the whole path with a
 * linter process. Here the runner is the bundled `tree-sitter` one, in this
 * process, over real files; the coordinator, pending store and ledger are real.
 */
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
	IMPORT_RECHECK_WAIT_MS,
	MAX_IMPORT_RECHECK_RUNS,
	recheckBlockersOfChangedImports,
} from "../../clients/blocker-recheck.js";
import {
	getDegradationSummary,
	resetDegradationLedger,
} from "../../clients/degradation-ledger.js";
import {
	judgeDeferredRunnerFindings,
	retireSettledRunnerBlockers,
} from "../../clients/deferred-runner-blockers.js";
import {
	deferRunnerFindings,
	drainPendingRunnerFindings,
	resetPendingRunnerFindings,
} from "../../clients/dispatch/pending-runner-findings.js";
import type { Diagnostic, PiAgentAPI } from "../../clients/dispatch/types.js";
import { createGenerationSource } from "../../clients/generation-guard.js";
import { HOOK_WALL_BUDGET_MS } from "../../clients/hook-budgets.js";
import { RuntimeCoordinator } from "../../clients/runtime-coordinator.js";
import {
	getTmpRootRegistry,
	registerTmpRoot,
} from "../support/tmp-root-registry.js";
import { setupTestEnvironment } from "./test-utils.js";

const SESSION = "s1";
const generation = createGenerationSource("6560");
let env: ReturnType<typeof setupTestEnvironment>;
let runtime: RuntimeCoordinator;
let sessionId: string;

beforeEach(() => {
	resetPendingRunnerFindings();
	resetDegradationLedger();
	sessionId = SESSION;
	env = setupTestEnvironment("pi-lens-6560-");
	runtime = new RuntimeCoordinator();
	runtime.projectRoot = env.tmpDir;
	runtime.setTelemetryIdentity({ sessionId: SESSION });
	fs.writeFileSync(path.join(env.tmpDir, "package.json"), "{}\n");
	touchImport();
});
afterEach(() => {
	resetPendingRunnerFindings();
	env.cleanup();
});

const WITH_DEBUGGER = 'import { a } from "./a.ts";\ndebugger;\na();\n';
const WITHOUT = 'import { a } from "./a.ts";\n\na();\n';

/** Change `a.ts`, `agoMs` before now (records are ten minutes old). */
function touchImport(agoMs = 60_000): void {
	const file = path.join(env.tmpDir, "a.ts");
	fs.writeFileSync(file, "export const a = () => {};\n");
	const at = new Date(Date.now() - agoMs);
	fs.utimesSync(file, at, at);
}

/** A row as the dispatcher records it for the bundled `debugger` rule. */
const debuggerRow = (extra: Partial<Diagnostic> = {}): Diagnostic => ({
	id: "tree-sitter:debugger-statement:2",
	message: "Debugger statement — remove before committing",
	filePath: "",
	line: 2,
	severity: "error",
	semantic: "blocking",
	tool: "tree-sitter",
	runnerId: "tree-sitter",
	rule: "debugger-statement",
	...extra,
});

/** Record `rows` against `content`, read ten minutes ago. */
function record(
	name: string,
	content: string,
	rows: Diagnostic[],
	dir = env.tmpDir,
): string {
	const file = path.join(dir, name);
	fs.writeFileSync(file, content);
	const readAt = Date.now() - 600_000;
	fs.utimesSync(file, new Date(readAt), new Date(readAt));
	runtime.blockers.recordInlineBlockers(
		file,
		"🔴 STOP",
		runtime.nextWriteIndex(),
		undefined,
		[2],
		{
			size: Buffer.byteLength(content),
			sha256: createHash("sha256").update(content).digest("hex"),
		},
		rows.map((d) => ({ ...d, filePath: file })),
		undefined,
		readAt,
		SESSION,
	);
	return file;
}

const recheck = (pi: PiAgentAPI = { getFlag: () => false }) =>
	recheckBlockersOfChangedImports(runtime, env.tmpDir, {
		pi,
		sessionId,
		deliverySessionId: SESSION,
		sessionGeneration: generation.capture(),
	});

/** Settle the answers as turn end does; the runs it drained. */
async function settle(): Promise<string[]> {
	const drained = await drainPendingRunnerFindings(
		0,
		generation.capture(),
		SESSION,
	);
	for (const pending of drained) {
		if (!pending.result) continue;
		retireSettledRunnerBlockers(
			runtime,
			pending,
			judgeDeferredRunnerFindings(pending, env.tmpDir),
		);
	}
	return drained.map((p) => path.basename(p.filePath));
}

const rowsOf = (file: string) =>
	runtime.blockers.getInlineBlockerDiagnostics(file) ?? [];
const marks = (file: string) =>
	rowsOf(file).map((d) => [d.rule, d.unconfirmedBy, d.recheckRunning]);

describe("import re-check (#6560)", () => {
	it("retires a row its runner no longer reports, once", async () => {
		const file = record("b.ts", WITHOUT, [debuggerRow()]);
		await recheck();
		expect(runtime.blockers.hasInlineBlocker(file)).toBe(true);
		expect(await settle()).toEqual(["b.ts"]);
		expect(runtime.blockers.hasInlineBlocker(file)).toBe(false);
	});

	it("asks once per import change about a rule that reads its own file", async () => {
		// The record cannot say which rule reads imports, so `debugger` is asked
		// too: one run, and the row stands and reads as checked.
		const file = record("b.ts", WITH_DEBUGGER, [debuggerRow()]);
		await recheck();
		expect(marks(file)).toEqual([["debugger-statement", "tree-sitter", true]]);
		expect(await settle()).toEqual(["b.ts"]);
		expect(marks(file)).toEqual([["debugger-statement", undefined, undefined]]);
		await recheck();
		expect(await settle()).toEqual([]);
		touchImport(-60_000);
		await recheck();
		expect(await settle()).toEqual(["b.ts"]);
	});

	it("keeps asking about the row a partly clean answer left", async () => {
		// Recurrence: the row that stands is the answer's copy, which named no
		// runner, so no later import change could ask about it.
		const file = record("b.ts", WITH_DEBUGGER, [
			debuggerRow(),
			debuggerRow({ rule: "gone-rule", message: "Gone", line: 1 }),
		]);
		await recheck();
		expect(await settle()).toEqual(["b.ts"]);
		expect(marks(file)).toEqual([["debugger-statement", undefined, undefined]]);
		expect(rowsOf(file)[0].lineHash).toBeDefined();
		touchImport(-60_000);
		await recheck();
		expect(await settle()).toEqual(["b.ts"]);
	});

	it("keeps asking about the row a write's own late answer left", async () => {
		// The same recurrence for the answer of a slow linter's write, whose copy
		// comes from the runner itself.
		const file = record("b.ts", WITH_DEBUGGER, [
			debuggerRow(),
			debuggerRow({ rule: "gone-rule", message: "Gone", line: 1 }),
		]);
		deferRunnerFindings({
			filePath: file,
			cwd: env.tmpDir,
			projectRoot: env.tmpDir,
			runnerId: "tree-sitter",
			markedAtMs: Date.now() - 300_000,
			writeIndex: 1,
			promise: Promise.resolve({
				status: "failed",
				failureKind: "blocking_diagnostics",
				semantic: "blocking",
				diagnostics: [debuggerRow({ filePath: file, runnerId: undefined })],
			}),
			session: generation.capture(),
			sessionId: SESSION,
		});
		expect(await settle()).toEqual(["b.ts"]);
		expect(marks(file)).toEqual([["debugger-statement", undefined, undefined]]);
		await recheck();
		expect(await settle()).toEqual(["b.ts"]);
	});

	it("clears the mark of the rows the answer spoke for, not a server's", async () => {
		const file = record("b.ts", WITH_DEBUGGER, [
			debuggerRow(),
			debuggerRow({
				rule: "2304",
				tool: "lsp",
				runnerId: "lsp",
				serverId: "typescript",
			}),
		]);
		await recheck();
		await settle();
		expect(marks(file)).toEqual([
			["debugger-statement", undefined, undefined],
			["2304", "typescript", undefined],
		]);
	});

	it("runs nothing when no import changed", async () => {
		touchImport(3_600_000);
		const file = record("b.ts", WITHOUT, [debuggerRow()]);
		await recheck();
		expect(await settle()).toEqual([]);
		expect(marks(file)).toEqual([["debugger-statement", undefined, undefined]]);
	});

	it("leaves a file whose own bytes changed to its own rules", async () => {
		const file = record("b.ts", WITHOUT, [debuggerRow()]);
		fs.writeFileSync(file, `${WITHOUT}// more\n`);
		await recheck();
		expect(await settle()).toEqual([]);
	});

	it("judges a mixed record row by row", async () => {
		const file = record("b.ts", WITHOUT, [
			debuggerRow(),
			debuggerRow({
				rule: "2304",
				tool: "lsp",
				runnerId: "lsp",
				serverId: "typescript",
			}),
			// An auxiliary server's late row reads its own file and names the server
			// as its runner; nobody owns the last.
			debuggerRow({
				rule: "secret",
				tool: "opengrep",
				runnerId: "opengrep",
				serverId: "opengrep",
			}),
			debuggerRow({ rule: "orphan", tool: "x", runnerId: undefined }),
		]);
		await recheck();
		expect(marks(file)).toEqual([
			["debugger-statement", "tree-sitter", true],
			["2304", "typescript", undefined],
			["secret", undefined, undefined],
			["orphan", undefined, undefined],
		]);
		await settle();
		expect(marks(file)).toEqual([
			["2304", "typescript", undefined],
			["secret", undefined, undefined],
			["orphan", undefined, undefined],
		]);
	});

	it("keeps the row, not checked, when its runner cannot start", async () => {
		const file = record("b.ts", WITHOUT, [
			debuggerRow({ runnerId: "no-such-runner", tool: "no-such-runner" }),
		]);
		await recheck();
		expect(marks(file)).toEqual([
			["debugger-statement", "no-such-runner", undefined],
		]);
	});

	it("starts no refused runner on a file outside the project", async () => {
		// An adopted root admits a short list of runners; tree-sitter is not on it.
		// Under the checkout: pi-lens refuses its own temp dirs outright (#4867).
		fs.mkdirSync(path.join(process.cwd(), ".probe-home"), { recursive: true });
		const other = fs.mkdtempSync(
			path.join(process.cwd(), ".probe-home", "pi-lens-6560-adopted-"),
		);
		registerTmpRoot(getTmpRootRegistry(), other, "registered");
		try {
			fs.mkdirSync(path.join(other, ".git"));
			fs.writeFileSync(path.join(other, "go.mod"), "module x\n\ngo 1.22\n");
			// A Go file reads its package peers, so no import is needed.
			fs.writeFileSync(path.join(other, "a.go"), "package x\n");
			const file = record(
				"b.go",
				"package x\n\nvar B = 1\n",
				[debuggerRow()],
				other,
			);
			runtime.recordProjectMutation({
				filePath: path.join(other, "a.go"),
				source: "agent-edit",
			});
			await recheck();
			expect(marks(file)).toEqual([
				["debugger-statement", "tree-sitter", undefined],
			]);
		} finally {
			fs.rmSync(other, { recursive: true, force: true });
		}
	});

	it("caps the runs of one turn end and asks the longest unchecked first", async () => {
		const names = Array.from(
			{ length: MAX_IMPORT_RECHECK_RUNS + 2 },
			(_, i) => `b${i}.ts`,
		);
		const files = names.map((name) =>
			record(name, WITH_DEBUGGER, [debuggerRow()]),
		);
		await recheck();
		const first = await settle();
		expect(first).toHaveLength(MAX_IMPORT_RECHECK_RUNS);
		const waiting = names.filter((name) => !first.includes(name));
		for (const name of waiting)
			expect(marks(files[names.indexOf(name)])[0][1]).toBe("tree-sitter");
		// Every import moved again: the two that waited are not passed over.
		touchImport(-60_000);
		await recheck();
		expect(await settle()).toEqual(expect.arrayContaining(waiting));
	});

	it("says so when the check cannot be started", async () => {
		const file = record("b.ts", WITHOUT, [debuggerRow()]);
		await recheck({
			getFlag: () => {
				throw new Error("no flags");
			},
		});
		expect(marks(file)).toEqual([
			["debugger-statement", "tree-sitter", undefined],
		]);
		expect(
			getDegradationSummary().filter(
				(row) => row.kind === "blocker-import-recheck-failed",
			),
		).toHaveLength(1);
	});

	it.each([
		[
			"demoted",
			(file: string) => {
				runtime.blockers.markInlineBlockerStale(file);
			},
		],
		[
			"suppressed by a mark",
			(file: string) => {
				const [found] = runtime.blockers.getInlineBlockersSnapshot();
				(found as { policySuppressed?: boolean }).policySuppressed = true;
				expect(found.filePath).toBe(file);
			},
		],
		[
			"another session's",
			() => {
				sessionId = "s2";
			},
		],
	])("spends no run on a record that is %s", async (_name, change) => {
		change(record("b.ts", WITHOUT, [debuggerRow()]));
		await recheck();
		expect(await settle()).toEqual([]);
	});

	it("ignores an answer older than the import change", async () => {
		const file = record("b.ts", WITHOUT, [debuggerRow()]);
		const retire = (markedAtMs: number) =>
			runtime.blockers.retireUnobservedRunnerBlockers(file, {
				runnerId: "tree-sitter",
				observed: [],
				markedAtMs,
				sha256: createHash("sha256").update(WITHOUT).digest("hex"),
			});
		runtime.blockers.markImportsChanged(file, {
			running: new Set(["tree-sitter"]),
			checkedAtMs: 5_000_000_000_000,
		});
		expect(retire(4_999_999_999_999)).toBe(0);
		expect(retire(5_000_000_000_000)).toBe(1);
	});

	it("waits less than the turn end's own budget", () => {
		expect(IMPORT_RECHECK_WAIT_MS).toBeLessThan(HOOK_WALL_BUDGET_MS.turn_end);
	});
});
