/**
 * #6603 round 2: a recorded blocker whose own tool went silent waits for the
 * server or runner that can report the same problem and still owes its answer.
 *
 * Recurrence it prevents: ESLint silenced on a line while the language server
 * was late: the row cleared, the commit went through, and the server's answer
 * came after it.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CacheManager } from "../../clients/cache-manager.js";
import { getDegradationSummary } from "../../clients/degradation-ledger.js";
import { hashContentBytes } from "../../clients/content-stamp.js";
import {
	mayRestate,
	reportsSameProblem,
} from "../../clients/dispatch/rule-id-normalize.js";
import type {
	BlockerHolder,
	Diagnostic,
} from "../../clients/dispatch/types.js";
import { evaluateGitGuard } from "../../clients/git-guard.js";
import {
	absorbLatePrimaryBlockers,
	holdsRecordedRow,
} from "../../clients/late-answer-drain.js";
import {
	keepSettledPrimaryPair,
	markPendingLatePrimaryCoverage,
	peekLatePrimaryPairsToSettle,
	readLateAuxRearmTtlMs,
	resetPendingAuxiliaryCoverage,
} from "../../clients/lsp/pending-aux-coverage.js";
import { getOwnedLspService } from "../../clients/lsp/service-singleton.js";
import { owedRestaters } from "../../clients/owed-restatement.js";
import { normalizeMapKey } from "../../clients/path-utils.js";
import { RuntimeCoordinator } from "../../clients/runtime-coordinator.js";
import {
	getFileDiagnostics,
	recordDiagnostics,
	renderWidget,
} from "../../clients/widget-state.js";
import { installLspServiceDouble } from "../support/lsp-service-seam.js";
import { setupTestEnvironment } from "./test-utils.js";

/** A wait for the runner that asks every language server. */
const LSP: BlockerHolder = { runnerId: "lsp", owes: true };

const row = (over: Partial<Diagnostic>): Diagnostic => ({
	id: "r",
	message: "a problem",
	filePath: "/p/a",
	line: 1,
	column: 1,
	severity: "error",
	semantic: "blocking",
	tool: "eslint",
	runnerId: "eslint",
	rule: "no-unreachable",
	...over,
});

describe("mayRestate: who could report a row's problem", () => {
	const server = (serverId: string, rule: string) =>
		row({ tool: "lsp", runnerId: "lsp", serverId, rule });
	const runner = (runnerId: string, tool: string, rule: string) =>
		row({ tool, runnerId, rule });
	const pairs: [string, Diagnostic, Diagnostic][] = [
		[
			"eslint and typescript",
			runner("eslint", "eslint", "no-unreachable"),
			server("typescript", "typescript:7027"),
		],
		[
			"oxlint and deno",
			runner("oxlint", "oxlint", "no-unused-vars"),
			server("deno", "deno-ts:6133"),
		],
		[
			"biome and vue",
			runner("biome-check-json", "biome", "lint/correctness/noConstAssign"),
			server("vue", "ts:2588"),
		],
		[
			"ruff and the pyright server",
			runner("ruff-lint", "ruff", "F841"),
			server("python", "Pyright:reportUnusedVariable"),
		],
		[
			"ruff and mypy",
			runner("ruff-lint", "ruff", "F821"),
			runner("mypy", "mypy", "name-defined"),
		],
		[
			"shellcheck",
			runner("shellcheck", "shellcheck", "SC1072"),
			server("bash", "shellcheck:SC1072"),
		],
		[
			"rubocop",
			runner("rubocop", "rubocop", "Lint/Void"),
			server("ruby", "RuboCop:Lint/Void"),
		],
		[
			"clippy",
			runner("rust-clippy", "rust-clippy", "clippy::unwrap_used"),
			server("rust", "clippy:unwrap_used"),
		],
		[
			"rustc",
			runner("rust-clippy", "rust-clippy", "dead_code"),
			server("rust", "rustc:dead_code"),
		],
		[
			"hadolint and trivy",
			runner("hadolint", "hadolint", "DL3002"),
			runner("trivy-config", "trivy-config", "DS002"),
		],
	];
	it.each(pairs)("%s: each can restate the other", (_name, a, b) => {
		expect(reportsSameProblem(a, b)).toBe(true);
		expect(reportsSameProblem(b, a)).toBe(true);
		const id = (d: Diagnostic) => d.serverId ?? d.runnerId ?? "";
		expect(mayRestate(a, id(b))).toBe(true);
		expect(mayRestate(b, id(a))).toBe(true);
		if (b.tool === "lsp") expect(mayRestate(a, "lsp")).toBe(true);
	});

	it("is false for a rule no other tool repeats, and for the row's own tool", () => {
		const ids = ["typescript", "lsp", "biome-check-json", "oxlint", "python"];
		const alone = [
			row({ rule: "no-debugger" }),
			row({ rule: undefined }),
			row({ tool: "ruff", runnerId: "ruff-lint", rule: "E501" }),
			server("typescript", "typescript:2322"),
		];
		for (const d of alone)
			expect(ids.filter((id) => mayRestate(d, id))).toEqual([]);
		expect(mayRestate(row({ rule: "no-unused-vars" }), "eslint")).toBe(false);
		expect(mayRestate(server("python", "Pyright:reportUnusedImport"), "lsp")) //
			.toBe(false);
		expect(mayRestate(row({}), "python")).toBe(false);
	});
});

describe("#6603: a late server and the blocker that awaits it", () => {
	const session = "s-6603";
	beforeEach(() => resetPendingAuxiliaryCoverage());
	afterEach(() => {
		vi.restoreAllMocks();
		resetPendingAuxiliaryCoverage();
	});

	const CASES = {
		ts: {
			name: "a.ts",
			text: "const x = 1;\n",
			serverId: "typescript",
			row: {},
			hint: { source: "typescript", code: 7027 },
			other: { source: "typescript", code: 6385 },
		},
		python: {
			name: "a.py",
			text: "x = 1\n",
			serverId: "python",
			row: { tool: "ruff", runnerId: "ruff-lint", rule: "F841" },
			hint: { source: "Pyright", code: "reportUnusedVariable" },
			other: { source: "Pyright", code: "reportMissingImports" },
		},
	};
	const releasedUnanswered = (file: string) =>
		getDegradationSummary().some(
			(group) =>
				group.kind === "late-answer-unconfirmed" &&
				group.latestReasons.some(
					({ subject }) => subject === `released:${normalizeMapKey(file)}`,
				),
		);
	/** The state the write leaves: a waiting row, and the server's open pair. */
	const waiting = (kind: keyof typeof CASES, awaiting?: BlockerHolder[]) => {
		const c = CASES[kind];
		const env = setupTestEnvironment("pi-lens-6603-");
		const file = path.join(env.tmpDir, c.name);
		fs.writeFileSync(file, c.text);
		const past = new Date(Date.now() - 10_000);
		fs.utimesSync(file, past, past);
		const held = row({
			...c.row,
			filePath: file,
			heldBy: awaiting ?? [
				{ runnerId: "lsp", serverId: c.serverId, owes: true },
			],
		});
		const runtime = new RuntimeCoordinator();
		runtime.projectRoot = env.tmpDir;
		const recordedAt = Date.now() - 5_000;
		runtime.blockers.recordInlineBlockers(
			file,
			"STOP",
			1,
			[held.tool],
			[1],
			{ size: c.text.length, sha256: hashContentBytes(Buffer.from(c.text)) },
			[held],
			undefined,
			recordedAt,
			session,
		);
		recordDiagnostics(file, [held]);
		const mark = (at = recordedAt + 1) =>
			markPendingLatePrimaryCoverage(
				file,
				[c.serverId],
				at,
				undefined,
				session,
			);
		const answer = async (
			codes: { source: string; code: string | number }[],
		) => {
			const publishedAt = Date.now();
			await installLspServiceDouble({
				readCachedDiagnosticsForServers: async () =>
					new Map([
						[
							c.serverId,
							{
								diags: codes.map((d) => ({
									...d,
									severity: 4,
									message: "the server's words",
									range: {
										start: { line: 0, character: 0 },
										end: { line: 0, character: 1 },
									},
								})),
								publishedAt,
								aboutHash: hashContentBytes(Buffer.from(c.text)),
							},
						],
					]),
			} as never);
		};
		const commit = async () => {
			getOwnedLspService();
			await absorbLatePrimaryBlockers(runtime, env.tmpDir, session);
			return evaluateGitGuard(
				runtime,
				new CacheManager(false),
				env.tmpDir,
				"pi",
				session,
			);
		};
		const panel = () => renderWidget(200, { fg: (_c, s) => s }).join("\n");
		return { c, file, runtime, mark, answer, commit, panel };
	};

	it.each(["ts", "python"] as const)(
		"%s: a late copy confirms it, on the gate and in the panel",
		async (kind) => {
			const w = waiting(kind);
			w.mark();
			await installLspServiceDouble({
				readCachedDiagnosticsForServers: async () => new Map(),
			} as never);
			const before = await w.commit();
			expect(before.block).toBe(true);
			expect(before.reason).toContain("is silent; waiting for " + w.c.serverId);
			expect(w.panel()).toContain("waiting for " + w.c.serverId);
			await w.answer([w.c.hint]);
			const after = await w.commit();
			expect(after.block).toBe(true);
			expect(after.reason).toContain(w.c.serverId + " still reports it");
			expect(w.panel()).toContain(w.c.serverId + " still reports it");
			expect(w.panel()).not.toContain("waiting for");
		},
	);

	it.each(["ts", "python"] as const)(
		"%s: a late answer without a copy releases it in both stores",
		async (kind) => {
			const w = waiting(kind);
			w.mark();
			await w.answer([w.c.other]);
			expect((await w.commit()).block).toBe(false);
			expect(getFileDiagnostics(w.file)?.some((d) => d.heldNote)).toBe(false);
			expect(releasedUnanswered(w.file)).toBe(false);
		},
	);

	// Recurrence (PR #6778 V3): the copy was judged once, so the server's later
	// clean answer about the same bytes left the commit blocked.
	it("a clean answer after the copy releases it", async () => {
		const w = waiting("ts");
		w.mark();
		await w.answer([w.c.hint]);
		expect((await w.commit()).reason).toContain("typescript still reports it");
		await w.answer([w.c.other]);
		expect((await w.commit()).block).toBe(false);
	});

	// Recurrence (PR #6778 V2): the row left because the server's recorded error
	// stated the problem, and that error left in the same pass.
	it("the server's error turning into a hint leaves the commit blocked", async () => {
		const w = waiting("ts");
		w.runtime.blockers.recordDeferredInlineBlockers(
			w.file,
			[
				row({
					filePath: w.file,
					message: "the server's words",
					tool: "lsp",
					runnerId: "lsp",
					serverId: "typescript",
					rule: "typescript:7027",
				}),
			],
			{ recordedAtMs: Date.now() - 5_000 },
		);
		w.mark(Date.now() - 1_000);
		await w.answer([w.c.hint]);
		const after = await w.commit();
		expect(after.block).toBe(true);
		expect(after.reason).toContain("typescript still reports it");
	});

	// Recurrence (PR #6778 V4): the wait expired before the stored answer was
	// read, so the commit opened on a problem the server had already reported.
	it("a stored answer is read before the wait expires", async () => {
		const w = waiting("ts");
		w.mark();
		await w.answer([w.c.hint]);
		const later = Date.now() + readLateAuxRearmTtlMs();
		vi.spyOn(Date, "now").mockReturnValue(later);
		const after = await w.commit();
		expect(after.block).toBe(true);
		expect(after.reason).toContain("typescript still reports it");
		expect(releasedUnanswered(w.file)).toBe(false);
	});

	// Recurrence (CR ETUqz): a reader that outlives its session settles nothing
	// in the next one, whose own stored answers it has not read.
	it("a read that ends in the next session releases none of its blockers", async () => {
		const w = waiting("ts");
		w.mark();
		await installLspServiceDouble({
			readCachedDiagnosticsForServers: async () => {
				const kept = w.runtime.blockers.peekInlineBlockers()[0];
				w.runtime.resetForSession();
				resetPendingAuxiliaryCoverage();
				w.runtime.blockers.recordInlineBlockers(
					w.file,
					"STOP",
					1,
					["eslint"],
					[1],
					undefined,
					kept?.diagnostics,
				);
				return new Map();
			},
		} as never);
		getOwnedLspService();
		const generation = w.runtime.sessionGeneration;
		await absorbLatePrimaryBlockers(w.runtime, path.dirname(w.file), session);
		expect(w.runtime.sessionGeneration).not.toBe(generation);
		expect(w.runtime.blockers.peekInlineBlockers()).toHaveLength(1);
	});

	// Recurrence (PR #6778 V8): the filter could go without a red. A server that
	// answered these bytes owes nothing, though its pair stays in the store.
	it("a server whose answer was told owes none", () => {
		const w = waiting("ts");
		w.mark();
		const silent = row({ filePath: w.file });
		expect(owedRestaters(silent, w.file, [])).toEqual([
			{ runnerId: "lsp", serverId: "typescript", owes: true },
		]);
		const pair = peekLatePrimaryPairsToSettle().find(
			(open) => open.filePath === w.file,
		);
		if (!pair) throw new Error("the pair is not in the store");
		keepSettledPrimaryPair(pair, {
			publishedAtMs: Date.now(),
			keys: [],
			clean: true,
		});
		expect(peekLatePrimaryPairsToSettle(true)).toHaveLength(1);
		expect(owedRestaters(silent, w.file, [])).toEqual([]);
	});

	it("a run whose own server gave no verdict settles nothing", () => {
		const w = waiting("ts", [LSP]);
		const run = {
			runnerId: "lsp",
			observed: [],
			reported: [],
			markedAtMs: Date.now(),
			sha256: hashContentBytes(Buffer.from(w.c.text)),
		};
		const settle = (over: Record<string, readonly string[]>) =>
			w.runtime.blockers.retireUnobservedRunnerBlockers(w.file, {
				...run,
				...over,
			});
		expect(settle({ unconfirmedServerIds: ["typescript"] })).toBe(0);
		expect(settle({ answeredServerIds: ["css"] })).toBe(0);
		expect(settle({})).toBe(1);
	});

	it("a wait on the language-server runner lasts while one server owes", async () => {
		const w = waiting("ts", [LSP]);
		await installLspServiceDouble({
			readCachedDiagnosticsForServers: async () => new Map(),
		} as never);
		w.mark();
		expect((await w.commit()).block).toBe(true);
		await w.answer([w.c.other]);
		expect((await w.commit()).block).toBe(false);
	});

	it("a server that never answers holds no commit past its pair", async () => {
		await installLspServiceDouble({});
		// The pair is gone: no server was asked, or the store dropped it.
		expect((await waiting("ts").commit()).block).toBe(false);
		// The server is known to stay silent about these bytes.
		const mute = waiting("ts");
		markPendingLatePrimaryCoverage(
			mute.file,
			["typescript"],
			Date.now() - 1,
			undefined,
			session,
			true,
		);
		expect((await mute.commit()).block).toBe(false);
		// The pair is past its re-arm bound.
		const spent = waiting("ts");
		await installLspServiceDouble({
			readCachedDiagnosticsForServers: async () => new Map(),
		} as never);
		spent.mark();
		expect((await spent.commit()).block).toBe(true);
		const pair = peekLatePrimaryPairsToSettle().find(
			(open) => open.filePath === spent.file,
		);
		if (!pair) throw new Error("the spent pair is not in the store");
		expect(holdsRecordedRow(spent.runtime, pair, session)).toBe(true);
		const later = Date.now() + readLateAuxRearmTtlMs();
		vi.spyOn(Date, "now").mockReturnValue(later);
		expect((await spent.commit()).block).toBe(false);
		// The released row does not keep the spent pair alive.
		expect(holdsRecordedRow(spent.runtime, pair, session)).toBe(false);
		// The gate opened without an answer, and says so.
		expect(releasedUnanswered(spent.file)).toBe(true);
	});
});
