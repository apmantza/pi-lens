// flake-shape: in-process-mock — analyzer spawns are doubled and the real scanner only gets a lower cap
/**
 * #6536: `lens_diagnostics mode=full` replaces only the stored rows of the
 * servers its sweep asked, and never reads clean over a truncated project scan.
 *
 * Recurrence prevented: a fully covered sweep result replaced every stored row
 * of a file, so a fallow (opt-in) or opengrep finding the sweep never asked for
 * left the store and the report named nothing; a capped project scan printed
 * its note beside `clean: true`.
 *
 * Driven through the real tool, widget store and project scanner; the language
 * server process (`makeLspServiceDouble`) and the analyzer spawns are doubled.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { initLSPConfig } from "../../clients/lsp/config.js";
import { saveProjectDiagnosticsSnapshot } from "../../clients/project-diagnostics/cache.js";
import { scanProjectDiagnostics } from "../../clients/project-diagnostics/scanner.js";
import {
	clearWidgetState,
	getFileDiagnosticSummaries,
	recordDiagnostics,
	reconcileStaleWidgetFiles,
	exportWidgetState,
	getWidgetSummary,
	scheduleStaleReconcile,
	setRenderCallback,
	STALE_RECONCILE_DEBOUNCE_MS,
	widgetStore,
} from "../../clients/widget-state.js";
import { wireDiagnosticsBusEmitter } from "../../clients/diagnostics-publish.js";
import { formatIssuesStatus } from "../../clients/issues-status.js";
import { beginScope } from "../../clients/session-scope.js";
import { createLensDiagnosticsTool } from "../../tools/lens-diagnostics.js";
import {
	removeTempDirSync,
	setupTestEnvironment,
} from "../clients/test-utils.js";
import { makeLspServiceDouble } from "../support/lsp-service-double.js";

const scanCap = vi.hoisted(() => ({
	entries: undefined as number | undefined,
}));
vi.mock(
	"../../clients/project-diagnostics/scanner.js",
	async (importOriginal) => {
		const original =
			await importOriginal<
				typeof import("../../clients/project-diagnostics/scanner.js")
			>();
		return {
			...original,
			scanProjectDiagnostics: (
				options: Parameters<typeof original.scanProjectDiagnostics>[0],
			) =>
				original.scanProjectDiagnostics({
					...options,
					...(scanCap.entries && { maxScanEntries: scanCap.entries }),
				}),
		};
	},
);
vi.mock(
	"../../clients/project-diagnostics/fresh-fetch.js",
	async (importOriginal) => ({
		...(await importOriginal<
			typeof import("../../clients/project-diagnostics/fresh-fetch.js")
		>()),
		fetchFreshProjectDiagnostics: async () => ({
			diagnostics: [],
			runners: [],
			analyzed: [],
			authoritativeCoverage: [],
			cold: [],
			coldReasons: {},
			failed: [],
			timings: {},
		}),
	}),
);
vi.mock("../../clients/bootstrap.js", async (importOriginal) => ({
	...(await importOriginal<typeof import("../../clients/bootstrap.js")>()),
	loadBootstrapClients: async () => ({}) as never,
}));

const row = (serverId: string, message: string) => ({
	tool: serverId,
	serverId,
	rule: `${serverId}:probe`,
	message,
	line: 1,
	severity: "warning",
});

describe("lens_diagnostics mode=full keeps what it did not ask (#6536)", () => {
	let tmp: string;
	let file: string;

	beforeEach(() => {
		clearWidgetState();
		scanCap.entries = undefined;
		tmp = fs.realpathSync(setupTestEnvironment("pi-lens-6536-").tmpDir);
		file = path.join(tmp, "a.ts");
		fs.writeFileSync(file, "export const value = 1;\n");
	});

	afterEach(() => {
		clearWidgetState();
		removeTempDirSync(tmp);
	});

	async function full(
		flags: Record<string, boolean> = {},
		args: Record<string, unknown> = {},
		duringSweep: () => Promise<unknown> = async () => {},
	) {
		const service = makeLspServiceDouble({
			runWorkspaceDiagnostics: vi.fn(async () => {
				await duringSweep();
				return [{ filePath: file, diagnostics: [], count: 0 }];
			}),
		});
		const lens = createLensDiagnosticsTool(
			{ readCache: vi.fn(() => undefined) } as never,
			() => tmp,
			() => service as never,
			undefined,
			undefined,
			undefined,
			undefined,
			undefined,
			(name) => flags[name],
		);
		const result = (await lens.execute(
			"1",
			{ mode: "full", paths: [file], ...args },
			new AbortController().signal,
			null as never,
			{ cwd: tmp } as never,
		)) as {
			content: Array<{ text: string }>;
			details: { clean?: boolean };
		};
		return {
			text: result.content.map((c) => c.text).join("\n"),
			clean: result.details.clean,
		};
	}
	const stored = () =>
		getFileDiagnosticSummaries().flatMap((s) =>
			s.diagnostics.map((d) => d.message),
		);

	it("keeps and names an enabled opt-in server's row and drops an asked server's", async () => {
		recordDiagnostics(file, [
			row("fallow", "unused export"),
			row("typescript", "fixed since"),
		]);
		const { text } = await full({ "lens-fallow": true });
		expect(text).toContain("unused export");
		expect(text).not.toContain("fixed since");
		expect(text).toContain(
			"Not checked again by this run: 1 stored finding(s) from fallow",
		);
		expect(stored()).toEqual(["unused export"]);
		// A second sweep keeps it too.
		await full({ "lens-fallow": true });
		expect(stored()).toEqual(["unused export"]);
	});

	it("keeps the row of a server the sweep itself leaves out", async () => {
		recordDiagnostics(file, [row("opengrep", "tainted input")]);
		const { text } = await full();
		expect(text).toContain("tainted input");
		expect(stored()).toEqual(["tainted input"]);
	});

	it.each([
		["opt-in server that is off", "fallow", {}],
		["default scanner switched off", "opengrep", { "no-opengrep": true }],
		["default auxiliary switched off", "ast-grep", { "no-ast-grep": true }],
	])("retires the row of an %s", async (_label, serverId, flags) => {
		recordDiagnostics(file, [row(serverId, "old finding")]);
		const { text } = await full(flags as Record<string, boolean>);
		expect(text).not.toContain("old finding");
		expect(stored()).toEqual([]);
	});

	it("retires the row of an opt-in server disabled in lsp.json", async () => {
		fs.mkdirSync(path.join(tmp, ".pi-lens"));
		fs.writeFileSync(
			path.join(tmp, ".pi-lens", "lsp.json"),
			JSON.stringify({ disabledServers: ["fallow"] }),
		);
		await initLSPConfig(tmp);
		recordDiagnostics(file, [row("fallow", "unused export")]);
		await full({ "lens-fallow": true });
		expect(stored()).toEqual([]);
	});

	it("shows a kept row as stale once its file changed, and not as clean", async () => {
		recordDiagnostics(file, [
			row("fallow", "unused export"),
			row("typescript", "fixed since"),
		]);
		const later = new Date(Date.now() + 60_000);
		fs.utimesSync(file, later, later);
		const { text, clean } = await full({ "lens-fallow": true });
		expect(text).toMatch(/unused export.*stale/);
		expect(text).toContain("1 stale — re-run to confirm");
		expect(text).not.toContain("fixed since");
		expect(clean).not.toBe(true);
		const again = await full({ "lens-fallow": true });
		expect(again.text).toMatch(/unused export.*stale/);
	});

	const edit = () => {
		fs.writeFileSync(file, "export const value = 1;\n".repeat(10));
		const later = new Date(Date.now() + 60_000);
		fs.utimesSync(file, later, later);
	};
	const storedRow = () => getFileDiagnosticSummaries()[0]?.diagnostics[0];

	it("reads a past-EOF row of a changed file as changed, not current again", async () => {
		recordDiagnostics(file, [{ ...row("fallow", "unused export"), line: 5 }]);
		expect(storedRow()?.staleReason).toBe("past-eof");
		edit();
		await full({ "lens-fallow": true });
		expect(storedRow()).toMatchObject({ stale: true, staleReason: "changed" });
	});

	it("keeps the row when the widget's background sweep runs during the scan", async () => {
		recordDiagnostics(file, [row("fallow", "unused export")]);
		await full({ "lens-fallow": true }, {}, async () => {
			edit();
			await reconcileStaleWidgetFiles();
		});
		expect(storedRow()).toMatchObject({ stale: true, staleReason: "changed" });
	});

	it("reads a kept row as stale when its file is edited during the sweep", async () => {
		recordDiagnostics(file, [row("fallow", "unused export")]);
		const { text } = await full({ "lens-fallow": true }, {}, async () =>
			edit(),
		);
		expect(storedRow()).toMatchObject({ stale: true, staleReason: "changed" });
		expect(text).toMatch(/unused export.*stale/);
	});

	it("counts as not checked again only the rows the severity lists", async () => {
		recordDiagnostics(file, [row("fallow", "unused export")]);
		const { text } = await full({ "lens-fallow": true }, { severity: "error" });
		expect(text).not.toContain("Not checked again");
	});

	it.each(["cheap", "cached"])(
		"a truncated project scan (refreshRunners=%s) never reads clean",
		async (refreshRunners) => {
			for (const name of ["b", "c", "d", "e"])
				fs.writeFileSync(
					path.join(tmp, `${name}.ts`),
					`export const ${name} = 1;\n`,
				);
			scanCap.entries = 2;
			if (refreshRunners === "cached") {
				saveProjectDiagnosticsSnapshot(
					tmp,
					await scanProjectDiagnostics({ cwd: tmp, tier: "cheap" }),
				);
				scanCap.entries = undefined;
			}
			const { text, clean } = await full(
				{},
				{ refreshRunners, paths: undefined },
			);
			expect(text).toContain("Scan truncated");
			expect(text).not.toContain("✓");
			expect(clean).toBe(false);
		},
	);
});

describe("lens_diagnostics source=lsp keeps what it did not ask (#6536)", () => {
	let tmp: string;
	let file: string;

	beforeEach(() => {
		clearWidgetState();
		tmp = fs.realpathSync(setupTestEnvironment("pi-lens-6536-lsp-").tmpDir);
		file = path.join(tmp, "a.ts");
		fs.writeFileSync(file, "export const value = 1;\n");
		fs.writeFileSync(path.join(tmp, "b.ts"), "export const other = 1;\n");
		fs.writeFileSync(path.join(tmp, "package.json"), "{}\n");
	});

	afterEach(() => {
		clearWidgetState();
		removeTempDirSync(tmp);
	});

	// The primary publishes one finding, so its answer is proven without the
	// TypeScript sync request.
	const answered = {
		diags: [
			{
				range: {
					start: { line: 0, character: 0 },
					end: { line: 0, character: 1 },
				},
				severity: 2,
				message: "still wrong",
				source: "ts",
				serverId: "typescript",
			},
		],
		confirmation: "confirmed",
		primaryAnswered: true,
	};

	async function probe(
		args: Record<string, unknown>,
		flags: Record<string, boolean> = {},
		touch: Record<string, unknown> = answered,
	) {
		const service = makeLspServiceDouble({
			touchFile: vi.fn(async () => touch) as never,
		});
		const lens = createLensDiagnosticsTool(
			{ readCache: vi.fn(() => undefined) } as never,
			() => tmp,
			() => service as never,
			undefined,
			undefined,
			undefined,
			undefined,
			undefined,
			(name) => flags[name],
		);
		await lens.execute(
			"1",
			{ source: "lsp", ...args },
			new AbortController().signal,
			null as never,
			{ cwd: tmp } as never,
		);
	}
	const rowsOfFile = () =>
		(
			getFileDiagnosticSummaries().find((s) => s.filePath.endsWith("a.ts"))
				?.diagnostics ?? []
		).map((d) => d.message);

	const routes: Array<[string, () => Record<string, unknown>]> = [
		["single file", () => ({ path: file })],
		["batch", () => ({ paths: [file, path.join(tmp, "b.ts")] })],
		["directory", () => ({ path: tmp })],
	];

	describe.each(routes)("%s", (_route, args) => {
		it("keeps an enabled opt-in server's row and drops an asked server's", async () => {
			recordDiagnostics(file, [
				row("fallow", "unused export"),
				row("typescript", "fixed since"),
				row("opengrep", "fixed too"),
			]);
			await probe(args(), { "lens-fallow": true });
			expect(rowsOfFile()).toEqual(["still wrong", "unused export"]);
			// The second call may replay the cached result.
			await probe(args(), { "lens-fallow": true });
			expect(rowsOfFile()).toEqual(["still wrong", "unused export"]);
		});

		it("keeps every helper's row under serverScope=primary", async () => {
			recordDiagnostics(file, [
				row("opengrep", "tainted input"),
				row("ast-grep", "bad shape"),
				row("typescript", "fixed since"),
			]);
			await probe({ ...args(), serverScope: "primary" });
			expect(rowsOfFile()).toEqual([
				"still wrong",
				"tainted input",
				"bad shape",
			]);
		});

		it("retires a switched-off server's row under serverScope=primary", async () => {
			recordDiagnostics(file, [
				row("opengrep", "switched off"),
				row("fallow", "never on"),
			]);
			await probe(
				{ ...args(), serverScope: "primary" },
				{ "no-opengrep": true },
			);
			expect(rowsOfFile()).toEqual(["still wrong"]);
		});

		it("keeps a second language server's row under serverScope=primary", async () => {
			const py = path.join(tmp, "c.py");
			fs.writeFileSync(py, "x = 1\n");
			recordDiagnostics(py, [row("python-jedi", "jedi says")]);
			await probe(
				{ path: py, serverScope: "primary" },
				{},
				{
					...answered,
					diags: [{ ...answered.diags[0], serverId: "python" }],
				},
			);
			expect(
				getFileDiagnosticSummaries()
					.find((entry) => entry.filePath.endsWith("c.py"))
					?.diagnostics.map((d) => d.message),
			).toEqual(["still wrong", "jedi says"]);
			// A fallback server that sent rows has answered for its old ones.
			await probe(
				{ path: py, serverScope: "primary" },
				{},
				{
					...answered,
					diags: [{ ...answered.diags[0], serverId: "python-jedi" }],
				},
			);
			expect(
				getFileDiagnosticSummaries()
					.find((entry) => entry.filePath.endsWith("c.py"))
					?.diagnostics.map((d) => d.message),
			).not.toContain("jedi says");
		});

		it("keeps the row of an asked server that did not answer", async () => {
			recordDiagnostics(file, [
				row("opengrep", "no answer yet"),
				row("typescript", "fixed since"),
			]);
			await probe(
				args(),
				{},
				{
					...answered,
					confirmation: "partial",
					// A named server that sent a row has answered for its old ones.
					unconfirmedServerIds: ["opengrep", "typescript"],
				},
			);
			expect(rowsOfFile()).toContain("no answer yet");
			expect(rowsOfFile()).not.toContain("fixed since");
		});
	});
});

describe("a row that reads changed (#6536)", () => {
	let tmp: string;
	let file: string;

	beforeEach(() => {
		clearWidgetState();
		tmp = fs.realpathSync(setupTestEnvironment("pi-lens-6536-row-").tmpDir);
		file = path.join(tmp, "a.ts");
		fs.writeFileSync(file, "export const value = 1;\n");
		recordDiagnostics(file, [
			{ ...row("opengrep", "sqli"), severity: "error" },
		]);
		const later = new Date(Date.now() + 60_000);
		fs.utimesSync(file, later, later);
	});

	afterEach(() => {
		clearWidgetState();
		wireDiagnosticsBusEmitter(undefined);
		removeTempDirSync(tmp);
	});

	const rows = () =>
		getFileDiagnosticSummaries().flatMap((entry) => entry.diagnostics);
	const status = () => formatIssuesStatus(getWidgetSummary()) ?? "";

	async function all(flags: Record<string, boolean> = {}) {
		const lens = createLensDiagnosticsTool(
			{ readCache: vi.fn(() => undefined) } as never,
			() => tmp,
			undefined,
			undefined,
			undefined,
			undefined,
			undefined,
			undefined,
			(name) => flags[name],
		);
		const result = (await lens.execute(
			"1",
			{ mode: "all" },
			new AbortController().signal,
			null as never,
			{ cwd: tmp } as never,
		)) as { content: Array<{ text: string }>; details: { clean?: boolean } };
		return { text: result.content[0].text, clean: result.details.clean };
	}

	it("leaves the status line and stays listed as stale", async () => {
		expect(status()).toContain("1E");
		const report = await all();
		expect(status()).not.toContain("1E");
		expect(status()).not.toContain("clean");
		expect(report.text).toMatch(/sqli.*stale/);
		expect(report.clean).not.toBe(true);
	});

	it("resumes as stale, and stays out of the published payload", async () => {
		await reconcileStaleWidgetFiles();
		const saved = exportWidgetState();
		const published: unknown[] = [];
		wireDiagnosticsBusEmitter((_channel, payload) => published.push(payload));
		await widgetStore.restore(beginScope({ role: "primary" }), saved, {
			reason: "resume",
			source: "own-sidecar",
			savedAt: fs.statSync(file).mtimeMs + 1000,
			sessionManager: undefined,
			cwd: tmp,
		});
		expect(rows()).toMatchObject([{ stale: true, staleReason: "changed" }]);
		expect(getWidgetSummary().totalBlocking).toBe(0);
		expect(status()).not.toContain("1E");
		expect(JSON.stringify(published)).not.toContain("sqli");
	});

	it.each([
		["the flag", { "no-opengrep": true }],
		["lsp.json", {}],
	])(
		"goes at the next sweep once its server is switched off by %s",
		async (by, flags) => {
			await all();
			expect(rows()).toHaveLength(1);
			if (by === "lsp.json") {
				fs.mkdirSync(path.join(tmp, ".pi-lens"));
				fs.writeFileSync(
					path.join(tmp, ".pi-lens", "lsp.json"),
					JSON.stringify({ disabledServers: ["opengrep"] }),
				);
				await initLSPConfig(tmp);
			}
			await all(flags as Record<string, boolean>);
			expect(rows()).toEqual([]);
		},
	);

	it("goes at the background sweep once its server is switched off", async () => {
		await reconcileStaleWidgetFiles();
		// The sweep is fire-and-forget; its store write asks for a render.
		const written = new Promise<void>((resolve) => setRenderCallback(resolve));
		vi.useFakeTimers();
		try {
			scheduleStaleReconcile((name) => name === "no-opengrep");
			vi.advanceTimersByTime(STALE_RECONCILE_DEBOUNCE_MS);
		} finally {
			vi.useRealTimers();
		}
		await written;
		expect(rows()).toEqual([]);
	});
});
