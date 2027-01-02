// flake-shape: service-double — one edit must be answered, the next missed, and the publication must arrive late; no real scanner does that on demand
/**
 * #6626: a scanner that answers after its wait reached the agent but never the
 * panel or `lens_diagnostics`, and the write that missed it dropped its earlier
 * rows. A new file because no existing one drives the real `runPipeline` and
 * then the real `handleTurnEnd` over one widget record. Doubled only at the
 * language-server boundary.
 */
import { wireBus } from "../../clients/live-bus-emitter.js";
import * as fs from "node:fs";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CacheManager } from "../../clients/cache-manager.js";
import { hashContentBytes } from "../../clients/content-stamp.js";
import { _resetDiagnosticsPublishForTests } from "../../clients/diagnostics-publish.js";
import { convertLspDiagnostics } from "../../clients/dispatch/utils/lsp-diagnostics.js";
import { FormatService } from "../../clients/format-service.js";
import {
	judgeLateAnswer,
	type LateAnswerEntry,
	reconcileLateAnswer,
	recordLateAnswerGap,
} from "../../clients/late-answer-drain.js";
import type { LSPDiagnostic } from "../../clients/lsp/client.js";
import {
	MAX_LATE_AUX_REARMS,
	markPendingAuxiliaryCoverage,
	markPendingLatePrimaryCoverage,
	resetPendingAuxiliaryCoverage,
} from "../../clients/lsp/pending-aux-coverage.js";
import { runPipeline } from "../../clients/pipeline.js";
import { RuntimeCoordinator } from "../../clients/runtime-coordinator.js";
import {
	cancelLSPIdleReset,
	handleTurnEnd,
} from "../../clients/runtime-turn.js";
import {
	clearWidgetChangeCallback,
	clearWidgetState,
	getFileDiagnosticSummaries,
	getFileDiagnostics,
	getWidgetSummary,
	reconcileCorrelatedScanDiagnostics,
	reconcileScanDiagnostics,
	recordDeferredRunnerOutcome,
	recordDiagnostics,
	settleOwedServer,
	setWidgetChangeCallback,
} from "../../clients/widget-state.js";
import { createLensDiagnosticsTool } from "../../tools/lens-diagnostics.js";
import { installLspServiceDouble } from "../support/lsp-service-seam.js";
import { setupTestEnvironment } from "./test-utils.js";

const SESSION = "late-widget-6626";

let env: ReturnType<typeof setupTestEnvironment>;
let file: string;
let runtime: RuntimeCoordinator;
let cacheManager: CacheManager;
/** What the scanner does on the next send, and what it publishes late. */
let touch: "answers" | "misses" | "primary silent" | "misses both";
/** The late reader's answer from the real server's shape (typescript 5.x). */
let lateTypescript: LateAnswerEntry | undefined;
/** What the server says when a reader asks it to confirm; it may say nothing. */
let confirmed: { diags: LSPDiagnostic[]; aboutHash: string } | undefined;
/** Whether the late answer can say it is about the bytes on disk. */
let lateAbout: "disk" | "unnamed" | "other bytes";
/** Runs while a late reader waits on the client cache. */
let duringRead: (() => void | Promise<void>) | undefined;
/** The scanner published once, before the send it still owes. */
let spokeBefore: boolean;
let primaryError: boolean;
/** What pi hands the write as the file's recorded blockers. */
let recorded: unknown[];
/** The scanner's client no longer exists. */
let gone: boolean;
let late: LSPDiagnostic[] | undefined;
let notCovered: boolean;

const row = (message: string, line = 0): LSPDiagnostic => ({
	range: {
		start: { line, character: 0 },
		end: { line, character: 5 },
	},
	severity: 2,
	code: "rule-late",
	source: "opengrep",
	serverId: "opengrep",
	message,
});

beforeEach(async () => {
	env = setupTestEnvironment("pi-lens-6626-late-widget-");
	file = path.join(env.tmpDir, "hooks.ts");
	fs.writeFileSync(file, "export const hooks = 1;\n");
	const past = new Date(Date.now() - 60_000);
	fs.utimesSync(file, past, past);
	runtime = new RuntimeCoordinator();
	runtime.projectRoot = env.tmpDir;
	runtime.setTelemetryIdentity({ sessionId: SESSION });
	cacheManager = new CacheManager(false);
	touch = "answers";
	lateTypescript = undefined;
	confirmed = undefined;
	lateAbout = "disk";
	duringRead = undefined;
	spokeBefore = false;
	primaryError = false;
	recorded = [];
	gone = false;
	late = undefined;
	notCovered = false;
	clearWidgetState();
	resetPendingAuxiliaryCoverage();
	await installLspServiceDouble({
		supportsLSP: () => true,
		touchFile: async () => {
			if (touch === "answers")
				return {
					diags: primaryError
						? [{ ...typed, severity: 1 }]
						: [row("earlier row")],
					fileContent: undefined,
				};
			if (touch === "primary silent") {
				markPendingLatePrimaryCoverage(
					file,
					["typescript"],
					Date.now(),
					undefined,
					SESSION,
				);
				return { diags: [], unconfirmedServerIds: ["typescript"] };
			}
			markPendingAuxiliaryCoverage(
				file,
				["opengrep"],
				Date.now(),
				undefined,
				undefined,
				undefined,
				undefined,
				SESSION,
			);
			if (touch === "misses both")
				return {
					diags: [],
					unconfirmedServerIds: ["typescript", "opengrep"],
					deferredServerIds: ["opengrep"],
				};
			return {
				diags: [typed],
				unconfirmedServerIds: ["opengrep"],
				deferredServerIds: ["opengrep"],
			};
		},
		readCachedDiagnosticsForServers: async () => {
			await duringRead?.();
			if (gone) return new Map();
			if (lateTypescript) return new Map([["typescript", lateTypescript]]);
			const entry =
				late === undefined
					? { diags: [], ...(spokeBefore && { publishedAt: 1 }) }
					: {
							diags: late,
							publishedAt: Date.now() + 1,
							notCovered,
							aboutHash:
								lateAbout === "disk"
									? diskHash()
									: lateAbout === "unnamed"
										? undefined
										: lateAbout,
						};
			return new Map([["opengrep", entry]]);
		},
		confirmCachedAnswer: async () => confirmed,
	} as never);
});

afterEach(() => {
	cancelLSPIdleReset();
	resetPendingAuxiliaryCoverage();
	clearWidgetState();
	env.cleanup();
});

const diskHash = () => hashContentBytes(fs.readFileSync(file));

async function edit(): Promise<void> {
	await runPipeline(
		{
			filePath: file,
			cwd: env.tmpDir,
			toolName: "write",
			priorInlineBlockers: () => recorded,
			getFlag: (name: string) =>
				name === "no-autoformat" || name === "no-autofix",
			dbg: () => {},
		} as never,
		{
			biomeClient: {},
			ruffClient: {},
			testRunnerClient: {},
			metricsClient: {},
			getFormatService: () => new FormatService(SESSION),
			fixedThisTurn: new Set<string>(),
		} as never,
	);
}

async function turnEnd(): Promise<void> {
	runtime.beginTurn();
	cacheManager.addModifiedRange(
		file,
		{ start: 1, end: 1 },
		false,
		env.tmpDir,
		SESSION,
	);
	await handleTurnEnd({
		ctxCwd: env.tmpDir,
		getFlag: () => false,
		dbg: () => {},
		runtime,
		cacheManager,
		knipClient: { ensureAvailable: async () => false },
		deadCodeClients: [],
		depChecker: { ensureAvailable: async () => false },
		testRunnerClient: { getTestRunTarget: () => null },
		resetLSPService: () => {},
		resetFormatService: () => {},
	} as never);
}

async function turnEndAfter(ms: number): Promise<void> {
	vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + ms });
	try {
		await turnEnd();
	} finally {
		vi.useRealTimers();
	}
}

const messages = () =>
	(getFileDiagnostics(file) ?? []).map((d) => d.message).sort();

async function listed(): Promise<string> {
	const tool = createLensDiagnosticsTool(
		cacheManager,
		() => env.tmpDir,
		undefined,
		undefined,
		undefined,
		() => runtime,
	);
	const result = await tool.execute(
		"call",
		{ mode: "all" },
		new AbortController().signal,
		undefined,
		{ cwd: env.tmpDir },
	);
	return result.content.map((c) => ("text" in c ? c.text : "")).join("\n");
}

/** The primary's row, which no late scanner answer may touch. */
const typed: LSPDiagnostic = {
	...row("typed row", 0),
	code: "2305",
	source: "ts",
	serverId: "typescript",
};

/** A first write the scanner answers, then one it misses. */
async function missedOnce(): Promise<void> {
	await edit();
	expect(messages()).toContain("earlier row");
	touch = "misses";
	await edit();
}

describe("a late scanner answer and the widget record (#6626)", () => {
	it("keeps an unanswered server's rows, once", async () => {
		await missedOnce();
		expect(messages()).toEqual(["earlier row", "typed row"]);
	});

	it("marks a kept row not rechecked once the file changed", async () => {
		await edit();
		const future = new Date(Date.now() + 60_000);
		fs.utimesSync(file, future, future);
		touch = "misses";
		await edit();
		expect(
			getFileDiagnostics(file)?.find((d) => d.message === "earlier row")
				?.staleReason,
		).toBe("changed");
	});

	it("lists once a row the write itself still carries", async () => {
		// The silent primary's blocker is carried into the next write, which also
		// keeps that server's rows.
		primaryError = true;
		await edit();
		recorded = (getFileDiagnostics(file) ?? []).map((d) => ({
			...d,
			id: d.rule,
			filePath: file,
			column: d.col,
		}));
		touch = "primary silent";
		await edit();
		expect(messages()).toEqual(["typed row"]);
	});

	it("leaves the record on a scan that says it covered nothing", async () => {
		await missedOnce();
		late = [];
		notCovered = true;
		await turnEnd();
		expect(messages()).toEqual(["earlier row", "typed row"]);
		// The turn end consumed the pair, so "deferred" would promise nothing.
		expect(note()).toBe(
			"opengrep's late answer is not confirmed for the current file (diagnostics are incomplete)",
		);
	});

	it("replaces that server's rows with the late answer", async () => {
		await missedOnce();
		late = [row("late row")];
		await turnEnd();
		expect(messages()).toEqual(["late row", "typed row"]);
		// #6680: the mode=all listing presents the auxiliary row through the
		// default summary; the ×1 count on the replacement's rule key is the
		// listing-side proof the earlier row is gone (the record itself is
		// pinned exactly by `messages()` above).
		const listedText = await listed();
		expect(listedText).toContain(
			"Auxiliary summary (1 remaining \u2014 1 warning across 1 file):",
		);
		expect(listedText).toContain("- opengrep:rule-late [warning] \u00d71");
		expect(listedText).not.toContain("earlier row");
		// The footer counts the same record.
		expect(getWidgetSummary().totalWarnings).toBe(2);
	});

	it("retires that server's rows on a late clean answer", async () => {
		await missedOnce();
		late = [];
		await turnEnd();
		expect(messages()).toEqual(["typed row"]);
	});

	// F2: a late clean answer that cannot say which bytes it read emptied the
	// record while the blocker ledger kept its row.
	it("removes no row on an answer about unnamed bytes", async () => {
		await missedOnce();
		runtime.blockers.recordInlineBlockers(
			file,
			"blocking row",
			undefined,
			undefined,
			undefined,
			undefined,
			[
				{
					id: "b",
					message: "blocking row",
					filePath: file,
					line: 1,
					severity: "error",
					semantic: "blocking",
					tool: "opengrep",
					serverId: "opengrep",
				},
			],
		);
		late = [];
		lateAbout = "unnamed";
		await turnEnd();
		expect(messages()).toEqual(["earlier row", "typed row"]);
		expect(note()).toBe(
			"opengrep's late answer is not confirmed for the current file (diagnostics are incomplete)",
		);
		expect(await listed()).not.toContain("No issues");
	});

	it("never says No issues while the ledger holds a blocker", async () => {
		await edit();
		recordDiagnostics(file, []);
		runtime.blockers.recordInlineBlockers(file, "blocking row");
		expect(await listed()).not.toContain("No issues");
	});

	it("adds the findings of an answer about unnamed bytes", async () => {
		await missedOnce();
		late = [row("late row", 3)];
		lateAbout = "unnamed";
		await turnEnd();
		expect(messages()).toEqual(["earlier row", "late row", "typed row"]);
	});

	// F6: the session was replaced while the turn end waited on the read.
	it("writes nothing into the session that replaced its own", async () => {
		await missedOnce();
		late = [row("old session row")];
		duringRead = () => {
			runtime.resetForSession();
			clearWidgetState();
		};
		await turnEnd();
		expect(getFileDiagnosticSummaries()).toEqual([]);
	});

	it("leaves the new session's note when the old one's client is gone", async () => {
		await missedOnce();
		gone = true;
		const reason = "opengrep deferred (diagnostics are incomplete)";
		duringRead = () => {
			runtime.resetForSession();
			clearWidgetState();
			recordDiagnostics(
				file,
				[],
				undefined,
				undefined,
				{ reason, scanners: { silentServerIds: [] } },
				new Set(["opengrep"]),
			);
		};
		await turnEnd();
		expect(note()).toBe(reason);
	});

	// A file nobody can read proves nothing about an unnamed answer.
	it("removes no row of a file it cannot read", async () => {
		await missedOnce();
		fs.rmSync(file);
		judgeLateAnswer({
			pair: {
				filePath: file,
				serverId: "opengrep",
				role: "auxiliary",
				markedAtMs: Date.now(),
			},
			entry: { diags: [], publishedAt: Date.now() + 1_000 },
			cwd: env.tmpDir,
			readContent: () => undefined,
		});
		expect(messages()).toContain("earlier row");
	});

	it("starts no record for a clean answer about a file it has none of", async () => {
		await missedOnce();
		clearWidgetState();
		late = [];
		await turnEnd();
		expect(getFileDiagnosticSummaries()).toEqual([]);
	});

	it("leaves the record when the file changed after the read", async () => {
		await missedOnce();
		late = [];
		const future = new Date(Date.now() + 60_000);
		fs.utimesSync(file, future, future);
		await turnEnd();
		expect(messages()).toEqual(["earlier row", "typed row"]);
	});
});

/** A request to `serverId` after the last write. */
const sent = (serverId: string) => ({
	filePath: file,
	serverId,
	markedAtMs: Date.now(),
});

const note = () => getFileDiagnosticSummaries()[0]?.uncheckedReason;

describe("the deferred note of a late scanner (#6626)", () => {
	beforeEach(async () => {
		await missedOnce();
		expect(note()).toBe("opengrep deferred (diagnostics are incomplete)");
	});

	it.each([
		["with findings", [row("late row")]],
		["clean", []],
	])("clears when the answer arrives %s", async (_name, answer) => {
		late = answer;
		await turnEnd();
		expect(note()).toBeUndefined();
		expect(await listed()).not.toContain("deferred");
	});

	it("says the server did not answer once its client is gone", async () => {
		gone = true;
		await turnEnd();
		expect(note()).toBe("opengrep did not answer (diagnostics are incomplete)");
		expect(messages()).toEqual(["earlier row", "typed row"]);
	});

	it("says so once the pair is past its re-arm bound", async () => {
		await turnEndAfter(60 * 60_000);
		expect(note()).toBe("opengrep did not answer (diagnostics are incomplete)");
	});

	// F1: the settle bound gives up, then a later turn end takes the answer.
	it("clears when the answer arrives after the bound", async () => {
		recordLateAnswerGap({
			pair: { ...sent("opengrep"), role: "auxiliary" },
			reason: "late-auxiliary-no-current-answer-at-settle-bound",
			turnIndex: 1,
			sessionId: SESSION,
		});
		late = [row("late row")];
		await turnEnd();
		expect(note()).toBeUndefined();
	});

	it("says so once the pair is at its re-arm ceiling", async () => {
		spokeBefore = true;
		for (let i = 0; i <= MAX_LATE_AUX_REARMS; i++) await turnEnd();
		expect(note()).toBe("opengrep did not answer (diagnostics are incomplete)");
	});

	// F4: a server nothing will answer for must not be renamed "deferred".
	it("keeps a silent server's wording when another answers", async () => {
		resetPendingAuxiliaryCoverage();
		touch = "misses both";
		await edit();
		expect(note()).toBe(
			"opengrep deferred, typescript silent (diagnostics are incomplete)",
		);
		late = [];
		await turnEnd();
		expect(note()).toBe(
			"typescript did not answer (diagnostics are incomplete)",
		);
	});

	// F5: a later clean write must forget the note, or a same-worded reason of
	// another writer is lifted by an old server's answer.
	it("forgets the note on a write that was checked", () => {
		const reason = "a deferred (diagnostics are incomplete)";
		recordDiagnostics(
			file,
			[],
			undefined,
			undefined,
			{ reason, scanners: { silentServerIds: [] } },
			new Set(["a"]),
		);
		recordDiagnostics(file, []);
		recordDeferredRunnerOutcome(file, "eslint", [], undefined, { reason });
		settleOwedServer(sent("a"), "answered");
		expect(note()).toBe(reason);
	});

	it("says so when settle gives the server up", async () => {
		recordLateAnswerGap({
			pair: { ...sent("opengrep"), role: "auxiliary" },
			reason: "late-auxiliary-no-current-answer-at-settle-bound",
			turnIndex: 1,
			sessionId: SESSION,
		});
		expect(note()).toBe("opengrep did not answer (diagnostics are incomplete)");
	});

	it("keeps the other server while one answers, then names one given up", () => {
		recordDiagnostics(
			file,
			[],
			undefined,
			undefined,
			{
				reason: "a, b deferred (diagnostics are incomplete)",
				scanners: { silentServerIds: [] },
			},
			new Set(["a", "b"]),
		);
		settleOwedServer(sent("other"), "gave up");
		expect(note()).toBe("a, b deferred (diagnostics are incomplete)");
		settleOwedServer(sent("a"), "answered");
		expect(note()).toBe("b deferred (diagnostics are incomplete)");
		settleOwedServer(sent("b"), "gave up");
		expect(note()).toBe("b did not answer (diagnostics are incomplete)");
	});

	it("leaves another writer's reason alone", () => {
		recordDeferredRunnerOutcome(file, "eslint", [], undefined, {
			reason: "eslint deferred (diagnostics are incomplete)",
		});
		settleOwedServer(sent("opengrep"), "answered");
		expect(note()).toBe("eslint deferred (diagnostics are incomplete)");
	});

	it("waits on no server for a verdict that is not a partial one", () => {
		recordDiagnostics(
			file,
			[],
			undefined,
			undefined,
			{ reason: "no primary checker" },
			new Set(["opengrep"]),
		);
		settleOwedServer(sent("opengrep"), "answered");
		expect(note()).toBe("no primary checker");
	});
});

/** A recorded blocker of typescript, from the edit `writeIndex` names. */
const holdBlocker = (writeIndex?: number) =>
	runtime.blockers.recordInlineBlockers(
		file,
		"old ts",
		writeIndex,
		undefined,
		undefined,
		{ size: fs.statSync(file).size, sha256: diskHash() },
		[
			{
				id: "b",
				message: "old ts",
				filePath: file,
				line: 1,
				severity: "error",
				semantic: "blocking",
				tool: "ts",
				serverId: "typescript",
				runnerId: "lsp",
			},
		],
		undefined,
		Date.now() - 2_000,
		SESSION,
	);

// F7: a real typescript-language-server names no bytes for its answer but can be
// asked, so its late findings stood beside "typescript did not answer".
describe("a late typescript answer nothing proves current (#6626)", () => {
	const unconfirmedNote =
		"typescript's late answer is not confirmed for the current file (diagnostics are incomplete)";
	const lateTs: LSPDiagnostic = {
		...typed,
		message: "late ts",
		range: { start: { line: 3, character: 0 }, end: { line: 3, character: 5 } },
	};
	const answers = (
		diags: LSPDiagnostic[],
		more: Partial<LateAnswerEntry> = {},
	) => {
		lateTypescript = {
			diags,
			publishedAt: Date.now() + 1,
			confirmable: true,
			aboutHash: undefined,
			...more,
		};
	};

	/** A write typescript answers with a warning, then one it misses. */
	beforeEach(async () => {
		recordDiagnostics(file, [
			{ ...typed, tool: "ts", line: 1, message: "old ts" } as never,
			{ tool: "opengrep", serverId: "opengrep", line: 2, message: "scan row" },
		]);
		touch = "primary silent";
		await edit();
		expect(note()).toBe("typescript silent (diagnostics are incomplete)");
	});

	it("does not say it did not answer beside the rows it delivered", async () => {
		answers([lateTs]);
		await turnEnd();
		expect(messages()).toEqual(["late ts", "old ts"]);
		expect(note()).toBe(unconfirmedNote);
		expect(await listed()).toContain("not confirmed for the current file");
	});

	// The commit gate's read records an error first, so turn end asks for a proof.
	it("replaces the rows once the server confirms a late error", async () => {
		const error = { ...lateTs, severity: 1 as const };
		answers([error]);
		confirmed = { diags: [error], aboutHash: diskHash() };
		await turnEnd();
		expect(messages()).toEqual(["late ts"]);
		expect(note()).toBeUndefined();
	});

	// F8: the empty answer was dropped, and the note called the server silent.
	it("says a clean answer is not confirmed and keeps the row", async () => {
		answers([]);
		await turnEnd();
		expect(messages()).toEqual(["old ts"]);
		expect(note()).toBe(unconfirmedNote);
	});

	it.each([
		["its pair expires", () => turnEndAfter(60 * 60_000)],
		[
			"its client goes away",
			() => {
				gone = true;
				return turnEnd();
			},
		],
	])("keeps saying so after %s", async (_name, end) => {
		// The pair stays for a newer answer.
		answers([]);
		await turnEnd();
		expect(note()).toBe(unconfirmedNote);
		await end();
		expect(note()).toBe(unconfirmedNote);
	});

	it("removes no row on an answer about other bytes", async () => {
		answers([], { aboutHash: "older bytes" });
		await turnEnd();
		expect(messages()).toEqual(["old ts"]);
		expect(note()).toBe(unconfirmedNote);
	});

	it.each([
		["findings", [lateTs]],
		["nothing", []],
	])("says so on %s about a file that changed since", async (_name, diags) => {
		answers(diags, { aboutHash: diskHash() });
		const future = new Date(Date.now() + 60_000);
		fs.utimesSync(file, future, future);
		await turnEnd();
		expect(messages()).toEqual(["old ts"]);
		expect(note()).toBe(unconfirmedNote);
	});

	it("removes no row on findings that name no line", async () => {
		answers([{ ...lateTs, range: undefined } as never], {
			aboutHash: diskHash(),
		});
		await turnEnd();
		expect(messages()).toEqual(["old ts"]);
		expect(note()).toBe(unconfirmedNote);
	});

	// The commit gate's read consumes a proven clean answer before turn end does.
	it("retires the row on a proven clean answer", async () => {
		answers([], { confirmable: false, aboutHash: diskHash() });
		await turnEnd();
		expect(messages()).toEqual([]);
		expect(note()).toBeUndefined();
	});

	it("clears once an answer is proven to be about the file", async () => {
		answers([]);
		await turnEnd();
		expect(note()).toBe(unconfirmedNote);
		answers([], { aboutHash: diskHash(), publishedAt: Date.now() + 2 });
		await turnEnd();
		expect(messages()).toEqual([]);
		expect(note()).toBeUndefined();
	});

	// Recurrence (#6534, again in #6626): an older edit's answer dropped the row
	// a scan had found since.
	describe("beside a row a scan found after the edit", () => {
		const scan = (...found: string[]) =>
			reconcileScanDiagnostics(
				file,
				convertLspDiagnostics(
					found.map((message) => ({ ...typed, message })),
					file,
				),
				true,
				undefined,
				Date.now() + 5,
			);

		it.each([
			["nothing", [], ["scan ts"]],
			["findings", [lateTs], ["late ts", "scan ts"]],
			["the same finding", [{ ...typed, message: "scan ts" }], ["scan ts"]],
		])("keeps it on a proven answer with %s", async (_name, diags, left) => {
			scan("scan ts");
			answers(diags, { aboutHash: diskHash() });
			await turnEnd();
			expect(messages()).toEqual(left);
		});

		it("keeps its time when an unproven answer repeats it", async () => {
			scan("scan ts");
			answers([{ ...typed, message: "scan ts" }]);
			await turnEnd();
			answers([], { aboutHash: diskHash(), publishedAt: Date.now() + 2 });
			await turnEnd();
			expect(messages()).toEqual(["scan ts"]);
		});
	});

	it("clears on the next write the server answers", async () => {
		answers([lateTs]);
		await turnEnd();
		touch = "answers";
		await edit();
		expect(note() ?? "").not.toContain("typescript");
		expect(messages()).toEqual(["earlier row"]);
	});

	it.each([
		["findings", [lateTs]],
		["nothing", []],
	])(
		"says so when the server does not confirm %s over a held blocker",
		async (_name, diags) => {
			holdBlocker();
			answers(diags);
			await turnEnd();
			expect(messages()).toContain("old ts");
			expect(note()).toBe(unconfirmedNote);
		},
	);
});

// The reader-shared judgement: what it records per verdict.
describe("judgeLateAnswer and the widget record (#6626)", () => {
	const judge = (
		entry: Partial<LateAnswerEntry>,
		args: {
			quiet?: boolean;
			carried?: boolean;
			aux?: boolean;
			content?: string;
		} = {},
	) =>
		judgeLateAnswer({
			pair: {
				filePath: file,
				serverId: args.aux ? "opengrep" : "typescript",
				role: args.aux ? "auxiliary" : "primary",
				markedAtMs: Date.now() - 1_000,
				...(args.carried && {
					noAnswerDue: true,
					carried: [row("carried row")],
				}),
			},
			entry: { diags: [], aboutHash: diskHash(), ...entry },
			cwd: env.tmpDir,
			readContent: () => args.content ?? "export const hooks = 1;\n",
			final: true,
			...(args.quiet && { quiet: true }),
		});
	const published = (diags: LSPDiagnostic[]) => ({
		diags,
		publishedAt: Date.now(),
	});

	beforeEach(async () => {
		await edit();
	});

	it("adds a running check's findings and removes none", () => {
		judge(published([row("first")]));
		judge({ ...published([row("second", 1)]), progressActive: true });
		expect(messages()).toContain("first");
		expect(messages()).toContain("second");
	});

	// A kept pair is judged again with the same mark, so a late row must not
	// read as newer than the answer that follows it.
	it("retires an unproven answer's row on the proven one after it", () => {
		judge({ ...published([row("first")]), aboutHash: undefined });
		expect(messages()).toContain("first");
		judge(published([]));
		expect(messages()).not.toContain("first");
	});

	it("retires the row of an answer that dropped a blocker", () => {
		holdBlocker(runtime.nextWriteIndex());
		const pair = {
			filePath: file,
			serverId: "typescript",
			role: "primary" as const,
			markedAtMs: Date.now() - 1_000,
		};
		const kept = convertLspDiagnostics([{ ...typed, message: "left" }], file);
		expect(
			reconcileLateAnswer(
				runtime,
				pair,
				{ kept, partial: false, aboutHash: diskHash() },
				SESSION,
			).retired,
		).toBe(1);
		expect(messages()).toContain("left");
		judge(published([]));
		expect(messages()).not.toContain("left");
	});

	it("retires rows the late answer only repeats under a suppression", () => {
		judge(published([row("first")]), { aux: true });
		expect(messages()).toContain("first");
		judge(published([row("first")]), {
			aux: true,
			content: "export const hooks = 1; // nosemgrep\n",
		});
		expect(messages()).not.toContain("first");
	});

	it("leaves the record on findings it cannot place", () => {
		judge(published([row("first")]), { aux: true });
		judge(published([{ ...row("second"), range: undefined } as never]), {
			aux: true,
		});
		expect(messages()).toContain("first");
	});

	it("keeps a linter's rows that only share the server's name", () => {
		recordDeferredRunnerOutcome(file, "lint", [
			{ tool: "typescript", rule: "r", line: 3, message: "linter row" },
		]);
		judge(published([]));
		expect(messages()).toContain("linter row");
	});

	it("records nothing for a reader that only peeks", () => {
		judge(published([row("peeked")]), { quiet: true });
		expect(messages()).not.toContain("peeked");
	});

	it("records nothing from findings an edit carried", () => {
		judge(published([row("first")]));
		judge({}, { carried: true });
		expect(messages()).toContain("first");
		expect(messages()).not.toContain("carried row");
	});
});

// Round 5: an older request changed the note of a newer write, the panel kept
// the old note, and subscribers of the bus got fewer rows than the panel.
describe("the note belongs to the write that made it (#6626)", () => {
	const deferred = "opengrep deferred (diagnostics are incomplete)";
	/** Another write while the turn end waits; the scanner misses it too. */
	const writeMeanwhile = (newSession: boolean) => async () => {
		duringRead = undefined;
		if (newSession) {
			runtime.resetForSession();
			clearWidgetState();
		}
		await edit();
		expect(note()).toBe(deferred);
	};

	it.each([
		["answers", false, () => turnEnd()],
		["loses its client", false, () => turnEnd()],
		["expires", false, () => turnEndAfter(60 * 60_000)],
		["expires", true, () => turnEndAfter(60 * 60_000)],
		["loses its client", true, () => turnEnd()],
	])(
		"keeps it when an older request %s (session replaced: %s)",
		async (how, newSession, end) => {
			await missedOnce();
			if (how === "answers") {
				late = [];
				lateAbout = "unnamed";
			}
			gone = how === "loses its client";
			// The turn end reads twice: the gate's absorb, then its drain (#3897).
			// The write lands while the drain, which holds the older pair, waits.
			const write = writeMeanwhile(newSession);
			duringRead = () => {
				duringRead = write;
			};
			await end();
			expect(note()).toBe(deferred);
		},
	);

	it("adds no row of an answer about another text", async () => {
		await missedOnce();
		late = [row("late row", 3)];
		lateAbout = "other bytes";
		await turnEnd();
		expect(messages()).toEqual(["earlier row", "typed row"]);
		expect(note()).toBe(
			"opengrep's late answer is not confirmed for the current file (diagnostics are incomplete)",
		);
	});
});

describe("listeners of the widget record (#6626)", () => {
	let drawn: { note: string | undefined; rows: string[] }[];
	const listener = () => {
		drawn.push({ note: note(), rows: messages() });
	};

	beforeEach(async () => {
		await missedOnce();
		drawn = [];
		setWidgetChangeCallback(listener);
	});
	afterEach(() => clearWidgetChangeCallback(listener));

	it.each([
		["the server is given up on", () => (gone = true)],
		[
			"a clean answer proves nothing",
			() => ((late = []), (lateAbout = "unnamed")),
		],
		[
			"the file changed since",
			() => {
				late = [];
				const future = new Date(Date.now() + 60_000);
				fs.utimesSync(file, future, future);
			},
		],
	])("draws the new note when %s", async (_name, arrange) => {
		arrange();
		await turnEnd();
		expect(note()).not.toContain("deferred");
		expect(drawn.map((d) => d.note)).toContain(note());
	});

	it("never draws the file clean before the late row is in", async () => {
		late = [row("late row")];
		await turnEnd();
		const clean = drawn.filter((d) => d.note === undefined);
		expect(clean.length).toBeGreaterThan(0);
		for (const d of clean) expect(d.rows).toEqual(["late row", "typed row"]);
	});
});

describe("pilens:diagnostics after an unanswered write (#6626)", () => {
	let sent: string[][];

	beforeEach(() => {
		sent = [];
		wireBus(() => (_event, payload) => {
			const { files } = payload as {
				files: { diagnostics: { message: string }[] }[];
			};
			for (const f of files)
				sent.push(f.diagnostics.map((d) => d.message).sort());
		});
	});
	afterEach(() => _resetDiagnosticsPublishForTests());

	it("sends the rows the panel shows, kept ones too", async () => {
		await edit();
		// A real edit moves the file's time, so the kept row is not rechecked.
		const later = new Date(Date.now() + 60_000);
		fs.utimesSync(file, later, later);
		touch = "misses";
		await edit();
		expect(messages()).toEqual(["earlier row", "typed row"]);
		expect(sent.at(-1)).toEqual(["earlier row", "typed row"]);
	});

	// Recurrence: the record also holds rows the user marked, which the event
	// never carried.
	it("sends no row that was marked", async () => {
		await edit();
		const [marked] = getFileDiagnostics(file) ?? [];
		reconcileCorrelatedScanDiagnostics(file, [
			{ ...marked!, disposition: "suppress" },
		]);
		touch = "misses";
		await edit();
		expect(messages()).toEqual(["earlier row", "typed row"]);
		expect(sent.at(-1)).toEqual(["typed row"]);
	});
});
