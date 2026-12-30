// flake-shape: service-double — #6475: the no-clean-answer verdict reads what the server's own process received and published; a real server cannot be told to stay silent, die or publish on demand
// #5949: the phase grid's verdicts, through the real gate entry
// (`runLspGate`) on the real `typescript` row (its cells and kit), the real
// fixture copies and the real in-process record (`clients/widget-state.ts`).
// Only the language server's answer is scripted, at the tool seam the gate
// already takes (`createLspDiagnosticsTool`): it answers from the file on
// disk the way `lsp_diagnostics` renders, writes the record the way the real
// tool's reconcile does, and calls the retire hook on a confirmed clean.
//
// Recurrence each case names: the real-server rows passed 12 of 12 nights
// while each of these phases was broken for users; a phase that cannot red
// here would be a vacuous nightly cell.
// The default export is the one CommonJS `fs` object `scripts/smoke-tools.mjs`
// reads, so the #5971 emulation below reaches the harness. An ESM namespace
// import cannot be spied (`Module namespace is not configurable`).
import fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { normalizeMapKey } from "../../clients/path-utils.js";
import * as widgetState from "../../clients/widget-state.js";
import { LSP_FIXTURES, runLspGate } from "../../scripts/smoke-tools.mjs";
import { makeLspServiceDouble } from "../support/lsp-service-double.js";
import { editDriverDouble } from "../support/edit-driver-double.js";

type Fault =
	| "fixStale"
	| "recordKept"
	| "noRetire"
	| "repeatReplays"
	| "createdStale"
	| "deletedStale"
	| "deletedStaleOnce"
	| "importerBroken"
	| "recreatedStale"
	| "outsideStale"
	| "outsideStaleOnce"
	| "outsideSilent"
	| "outsideError"
	| "outsideBrokenBefore"
	| "recreatedStaleOnce"
	| "createdUnreported"
	| "createdThrows"
	| "createdSecondUnreported"
	| "secondSilent"
	| "secondOther"
	| "neverConfirm"
	| "noFinding"
	| "fixUnconfirmed"
	| "secondShared"
	| "noRecord"
	| "errorClean"
	| "throws"
	| "findings"
	| "unavailable"
	| "dies"
	| "publishes"
	| "unsent";

const typescript = LSP_FIXTURES.find((f) => f.lang === "typescript")!;
const SEED = '"not a number"';
const typescriptMain = typescript.kit!.outsideDependency!.main;
const temps: string[] = [];
const originalHome = process.env.PI_LENS_HOME;

beforeEach(() => widgetState.clearWidgetState());
afterEach(() => {
	vi.restoreAllMocks();
	widgetState.clearWidgetState();
	for (const dir of temps.splice(0))
		fs.rmSync(dir, { recursive: true, force: true });
	if (originalHome === undefined) delete process.env.PI_LENS_HOME;
	else process.env.PI_LENS_HOME = originalHome;
});

/**
 * `roots` is what `livePrimaryClientRoots` reports. It follows the registry's
 * boundary rule (`hasProjectBoundaryMarker`): a file in a nested Git checkout
 * is answered by a client rooted there, any other file by the workspace's.
 * `secondShared` is #5937's shape: the second project answered by the first
 * project's client. `calls` is every path the tool was asked about.
 */
function scriptedTool(
	faults: Set<Fault>,
	absFile: () => string,
	workspace: string,
	roots: Set<string>,
	calls: string[],
) {
	let cleanAnswers = 0;
	let afterDelete = 0;
	let afterChange = 0;
	// The deletes seen: the second is the recreated-module phase's own.
	let deletes = 0;
	let afterSecondDelete = 0;
	let gone = false;
	return (
		_nextWriteIndex: unknown,
		onConfirmedNoBlockers?: (info: { filePath: string }) => void,
	) => ({
		async execute(_id: string, params: { path: string }) {
			// Production normalizes the path before it keys a record or a live
			// root (tools/lsp-diagnostics.ts `absPath`, clients/pipeline.ts
			// `widgetKey`), so the record and the roots carry the identity
			// spelling. `calls` keeps the spelling the harness asked with (#5971).
			const file = normalizeMapKey(params.path);
			calls.push(params.path);
			const content = fs.readFileSync(file, "utf8");
			const second = normalizeMapKey(path.join(workspace, "second-project"));
			roots.add(
				file.startsWith(`${second}/`) &&
					fs.existsSync(path.join(second, ".git")) &&
					!faults.has("secondShared")
					? second
					: normalizeMapKey(workspace),
			);
			if (
				faults.has("throws") &&
				file === normalizeMapKey(absFile()) &&
				!content.includes(SEED)
			)
				throw new Error("HARNESS BUG: the scripted tool exploded");
			if (faults.has("createdThrows") && file.includes("witness_user"))
				throw new Error("the scripted tool exploded on the witness");
			const imported = /from "\.\/(\w+)"/.exec(content)?.[1];
			if (imported === "gate_gone") {
				const absent = !fs.existsSync(
					path.join(path.dirname(file), "gate_gone.ts"),
				);
				if (absent && !gone) deletes += 1;
				gone = absent;
			}
			const missing =
				imported !== undefined &&
				((imported !== "gate_gone" && faults.has("createdStale")) ||
					(imported === "gate_gone" && faults.has("importerBroken")) ||
					(imported === "gate_gone" &&
						faults.has("recreatedStale") &&
						deletes > 1) ||
					!fs.existsSync(path.join(path.dirname(file), `${imported}.ts`))) &&
				!(imported !== "gate_gone" && faults.has("createdUnreported")) &&
				!(
					file.includes("witness_user_1") &&
					faults.has("createdSecondUnreported")
				);
			// #6541: the server that goes on answering from the deleted text.
			const falseClean =
				missing &&
				imported === "gate_gone" &&
				(faults.has("deletedStale") ||
					(faults.has("recreatedStaleOnce") &&
						deletes > 1 &&
						afterSecondDelete++ === 0) ||
					(faults.has("deletedStaleOnce") && afterDelete++ === 0));
			// `normalizeMapKey` answers forward slashes on every platform
			// (clients/path-utils.ts win32 arm: `replace(/\\/g, "/")`), so the
			// predicates on `file` and `second` use `/`, not `path.sep`, which
			// is `\` on Windows and never matches (#5971).
			const nested = (name: string) => file.includes(`/${name}/`);
			const isMain = file === normalizeMapKey(absFile());
			let message: string | undefined;
			const outside = content.includes('"../../dep/lib"');
			const outsideChanged =
				outside &&
				fs
					.readFileSync(
						path.join(path.dirname(file), "../../dep/lib.ts"),
						"utf8",
					)
					.includes(": string");
			// The tool's two non-answers after the change: neither says clean.
			if (outsideChanged && faults.has("outsideSilent"))
				return {
					content: [{ text: "Primary LSP (typescript): unconfirmed." }],
					details: { primaryDiagnosticsCount: 0, timedOut: true },
				};
			if (outsideChanged && faults.has("outsideError"))
				return {
					isError: true,
					content: [
						{ text: "Type 'string' is not assignable to type 'number'." },
					],
				};
			const outsideBroken =
				(outsideChanged &&
					!faults.has("outsideStale") &&
					!(faults.has("outsideStaleOnce") && afterChange++ === 0)) ||
				(outside && faults.has("outsideBrokenBefore"));
			// #5784's shape: a carried finding re-announced in the answer while the
			// record was already retired, so only the render shows it.
			let renderOnly = false;
			if (outsideBroken) {
				message = "Type 'string' is not assignable to type 'number'.";
			} else if (content.includes(SEED) && !faults.has("noFinding")) {
				if (!(faults.has("secondSilent") && nested("second-project")))
					message = "Type 'string' is not assignable to type 'number'.";
			} else if (missing && !falseClean) {
				message = `Cannot find module './${imported}' or its corresponding type declarations.`;
			} else if (isMain && faults.has("fixStale")) {
				message = "Type 'string' is not assignable to type 'number'.";
			} else if (isMain && faults.has("repeatReplays") && cleanAnswers > 0) {
				message = "Type 'string' is not assignable to type 'number'.";
				renderOnly = true;
			}
			if (faults.has("secondOther") && nested("second-project"))
				message = "another finding";
			if (message) {
				if (!renderOnly && !(faults.has("noRecord") && isMain))
					widgetState.reconcileScanDiagnostics(
						file,
						[
							{
								tool: "lsp",
								severity: "error",
								message,
								line: 3,
								rule: "2322",
							},
						],
						true,
					);
				return {
					content: [
						{ text: `Primary LSP (typescript): 1 finding\n${message}` },
					],
					details: {
						primaryDiagnosticsCount: 1,
						totalDiagnostics: 1,
						primaryServerId: "typescript",
						// 0-based, as the tool reports it.
						diagnostics: [{ line: 2, message }],
					},
				};
			}
			if (faults.has("errorClean") && nested("clean-project")) {
				// An error result whose text still reads as a confirmed clean.
				return {
					isError: true,
					content: [{ text: "Primary LSP (typescript): confirmed clean." }],
					details: { primaryDiagnosticsCount: 0, totalDiagnostics: 0 },
				};
			}
			// The tool's three answers that are not a confirmed clean.
			if (faults.has("unavailable") && nested("clean-project")) {
				return {
					content: [{ text: "Primary LSP (typescript): not available" }],
					details: {
						primaryDiagnosticsCount: 0,
						primaryUnavailable: "not available",
					},
				};
			}
			if (faults.has("neverConfirm") && nested("clean-project")) {
				return {
					content: [
						{
							text: "Primary LSP (typescript): unconfirmed — the server is silent on a clean re-check. NOT the same as 0 diagnostics.",
						},
					],
					details: {
						primaryDiagnosticsCount: faults.has("findings") ? 2 : 0,
						totalDiagnostics: 0,
						timedOut: true,
					},
				};
			}
			if (isMain) cleanAnswers += 1;
			if (isMain && faults.has("fixUnconfirmed")) {
				// The store retires and the hook fires, but the rendered verdict
				// the agent reads is not a confirmed clean.
				widgetState.reconcileScanDiagnostics(file, [], true);
				onConfirmedNoBlockers?.({ filePath: file });
				return {
					content: [
						{
							text: "Primary LSP (typescript): unconfirmed — check timed out. NOT the same as 0 diagnostics.",
						},
					],
					details: { primaryDiagnosticsCount: 0, totalDiagnostics: 0 },
				};
			}
			if (!faults.has("recordKept"))
				widgetState.reconcileScanDiagnostics(file, [], true);
			if (!faults.has("noRetire")) onConfirmedNoBlockers?.({ filePath: file });
			return {
				content: [{ text: "Primary LSP (typescript): confirmed clean." }],
				details: { primaryDiagnosticsCount: 0, totalDiagnostics: 0 },
			};
		},
	});
}

/** The clock moves instead of a timer: `pollUntil` reads Date.now. */
function fakeClock() {
	let skewMs = 0;
	const now = Date.now.bind(Date);
	vi.spyOn(Date, "now").mockImplementation(() => now() + skewMs);
	return (ms: number) => {
		skewMs += ms;
	};
}

function lagged<T extends (...args: never[]) => unknown>(
	create: T,
	lag: () => void,
): T {
	return ((...args: never[]) => {
		const tool = create(...args) as {
			execute: (...a: unknown[]) => Promise<unknown>;
		};
		return {
			...tool,
			execute: async (...a: unknown[]) => {
				lag();
				return tool.execute(...a);
			},
		};
	}) as unknown as T;
}

async function runRow(
	faults: Fault[] = [],
	phases: Record<string, unknown> = typescript.phases!,
	{
		file = typescript.file,
		handshake = "pass",
		spelling = "real",
		noCleanAnswer,
		budgetMs = 60_000,
		lagMs = 0,
		editLagMs = 0,
	}: {
		/** #6475: the production wait, and the tool's and the edit's lag. */
		budgetMs?: number;
		lagMs?: number;
		editLagMs?: number;
		noCleanAnswer?: string;
		file?: string;
		handshake?: string;
		/** `link` spells the workspace through a symlink (#5971). */
		spelling?: "real" | "link";
	} = {},
) {
	const home = fs.mkdtempSync(path.join(os.tmpdir(), "pi-lens-grid-home-"));
	const real = fs.mkdtempSync(path.join(os.tmpdir(), "pi-lens-grid-ws-"));
	temps.push(home, real);
	// #5971: on Windows the runner's TEMP is an 8.3 short name for the real
	// directory. A symlink is the Linux shape of that split: the same directory
	// under a second spelling. Production keys by the identity (`real`).
	let workspace = real;
	if (spelling === "link") {
		workspace = path.join(
			os.tmpdir(),
			`pi-lens-grid-link-${path.basename(real)}`,
		);
		fs.symlinkSync(real, workspace, "dir");
		temps.push(workspace);
	}
	process.env.PI_LENS_HOME = home;
	fs.writeFileSync(
		path.join(home, "lsp-handshake-census.json"),
		JSON.stringify({ typescript: { state: handshake } }),
	);
	fs.cpSync(path.resolve(typescript.dir), real, { recursive: true });
	const absFile = path.join(workspace, file);
	if (file !== typescript.file) {
		fs.mkdirSync(path.dirname(absFile), { recursive: true });
		fs.renameSync(path.join(workspace, typescript.file), absFile);
	}
	// The grid only: the stored-answer witness (#6547) has its own tests.
	const row = {
		...typescript,
		file,
		phases,
		noCleanAnswer,
		storedReplay: undefined,
	};
	const roots = new Set<string>();
	const calls: string[] = [];
	const edits: string[] = [];
	const advance = lagMs || editLagMs ? fakeClock() : () => {};
	const edit = editDriverDouble(() => makeLspServiceDouble());
	const driveEdit = Object.assign(
		async (...args: unknown[]) => {
			edits.push(String(args[0]));
			advance(editLagMs);
			return edit(...args);
		},
		{ auxiliaryIds: edit.auxiliaryIds },
	);
	const output: string[] = [];
	vi.spyOn(console, "log").mockImplementation((...args) =>
		output.push(args.join(" ")),
	);
	vi.spyOn(console, "error").mockImplementation(() => undefined);
	const failures = await runLspGate({
		langs: ["typescript"],
		install: false,
		verbose: false,
		deps: {
			population: { eligible: [row], gated: [row], exempt: [] },
			ensureTool: vi.fn(async () => "/mock/tool"),
			getInstallAttempt: vi.fn(),
			initLSPConfig: vi.fn(async () => undefined),
			bootstrapFixtureWorkspace: vi.fn(async () => ({
				workspace,
				absFile,
				cleanup: vi.fn(),
			})),
			createLspDiagnosticsTool: lagged(
				scriptedTool(new Set(faults), () => absFile, workspace, roots, calls),
				() => advance(lagMs),
			),
			budgetForFile: () => budgetMs,
			sleep: vi.fn(async () => undefined),
			adoptProjectTrustFromContext: vi.fn(),
			driveEdit,
			driveDelete: async (deleted: string) => fs.unlinkSync(deleted),
			getLSPService: () =>
				makeLspServiceDouble({
					livePrimaryClientRoots: () =>
						[...roots].map((root) => ({ root, spawnedAt: 0 })),
					getWarmClientForFile: vi.fn(async () =>
						faults.includes("dies")
							? undefined
							: {
									client: {
										getDiagnostics: () => [],
										hover: async () => ({ contents: "x" }),
										getPublicationCountsForPath: () => ({
											sent: faults.includes("unsent") ? 0 : 1,
											published: faults.includes("publishes") ? 1 : 0,
										}),
									},
								},
					) as never,
				}),
			createdModulePoll: { deadlineMs: 60, intervalMs: 2 },
			// git is the process boundary; a `.git` directory is what the
			// registry's boundary check (and `roots` above) reads.
			initRepo: (dir: string) => fs.mkdirSync(path.join(dir, ".git")),
			widgetState,
		},
	});
	const text = output.join("\n");
	const state = (phase: string) => {
		const line = text
			.split("\n")
			.find((l) => l.includes(`typescript-language-server ${phase} `));
		return line?.slice(0, 1);
	};
	return { failures, text, state, calls, edits, workspace };
}

const TIMED = ["fixToClean", "repeatWriteSilent", "secondProject"] as const;

// #6475 slice 5b: run 51444950914 passed rows whose clean answer took 8 s of a
// 1 s production wait; the cell printed the time and judged only the answer.
describe("a late clean answer is never a plain pass (#6475)", () => {
	it("prints every timed phase as late and fails nothing", async () => {
		const { failures, state, text } = await runRow([], undefined, {
			budgetMs: 1,
			lagMs: 20,
		});
		expect(TIMED.map(state)).toEqual(["◷", "◷", "◷"]);
		expect(text).toMatch(/ fixToClean .*late: took \d+ms, over the 1ms budget/);
		expect(text).toContain("3 late (over budget");
		expect(failures, text).toBe(0);
	});

	// Round 1 timed only the polls, so the edit's own wait was never judged.
	it("counts the edit's wait in every timed phase", async () => {
		const { state } = await runRow([], undefined, {
			budgetMs: 10_000,
			editLagMs: 60_000,
		});
		expect(TIMED.map(state)).toEqual(["◷", "◷", "◷"]);
	});

	// The second project's first answer waits for its own client to start.
	it("counts the first appearance in secondProject's wait", async () => {
		const { state } = await runRow([], undefined, {
			budgetMs: 15_000,
			lagMs: 10_000,
		});
		expect(state("secondProject")).toBe("◷");
		expect(state("fixToClean")).toBe("✓");
	});

	it("fails a late row whose production budget is unknown", async () => {
		const { text, failures } = await runRow([], undefined, {
			budgetMs: Number.NaN,
		});
		expect(text).toContain("(invalid-timing)");
		expect(failures).toBeGreaterThan(0);
	});

	it("fails a wrong answer however slow", async () => {
		const { state } = await runRow(["secondOther"], undefined, {
			budgetMs: 1,
			lagMs: 20,
		});
		expect(state("secondProject")).toBe("✗");
	});
});

const PHASES = [
	"fixToClean",
	"repeatWriteSilent",
	"createdModule",
	"deletedModule",
	"recreatedModule",
	"outsideDependency",
	"secondProject",
	"confirmedClean",
] as const;

describe("LSP phase grid phases (#5949)", () => {
	it("passes every phase of the typescript row against a server that answers each correctly", async () => {
		const { failures, state, text } = await runRow();
		expect(PHASES.map(state)).toEqual(["✓", "✓", "✓", "✓", "✓", "✓", "✓", "✓"]);
		expect(failures).toBe(0);
		expect(text).toContain("LSP phase grid: 1 rows, cells run 9");
		expect(text).toContain("phases reached 8 of 8");
		expect(text).toContain("from its own client at second-project");
	});

	// #5971 (#5954's sibling, run 48391760476: 41 cells on 21 rows): on Windows
	// the TEMP path is an 8.3 short name. Production keys the record and the
	// live roots by the identity, and the harness asked with the workspace's
	// spelling, so the record was never found. The symlink is the Linux shape
	// of that split. Recurrence: `fixToClean` read "no record" on every row.
	it("finds the record a finding left when the workspace is spelled through a link (#5971)", async () => {
		const { state, text } = await runRow([], typescript.phases, {
			spelling: "link",
		});
		expect(text).not.toContain("precondition: the finding left no record");
		expect(state("fixToClean")).toBe("✓");
	});

	// Linux's `realpathSync` resolves a link, so the link alone does not split
	// the spellings the way Windows' 8.3 TEMP does: there the JS form keeps the
	// short name and `realpathSync.native`, the identity production keys by,
	// expands it. Emulate that split on this host, at the OS boundary only: the
	// JS form answers the spelled path, the native form is kept. Restored in
	// `finally`. Does not prove: Windows' own 8.3 expansion (that is the
	// tool-smoke-windows run).
	it("finds its own client when the workspace is spelled differently from the live roots (#5971)", async () => {
		const realpathSync = fs.realpathSync;
		fs.realpathSync = Object.assign(
			((p: string) => path.resolve(p)) as typeof realpathSync,
			{ native: realpathSync.native },
		);
		try {
			const { state, text } = await runRow([], typescript.phases, {
				spelling: "link",
			});
			expect(text).not.toContain("with no client rooted in it");
			expect(state("secondProject")).toBe("✓");
			expect(text).toContain("from its own client at second-project");
		} finally {
			fs.realpathSync = realpathSync;
		}
	});

	// #5937 (review 5966 R3): a nested copy answered by the first project's
	// client is not a second project; typescript and pyright both did that.
	// Recurrence: #6475, the phase passed on any finding in the second project.
	it("reds secondProject when the second project reports another finding", async () => {
		const { state, text } = await runRow(["secondOther"]);
		expect(state("secondProject")).toBe("✗");
		expect(text).toContain("seeded finding never appeared");
	});

	it("reds secondProject when the second project is answered by the first project's client", async () => {
		const { state, text } = await runRow(["secondShared"]);
		expect(state("secondProject")).toBe("✗");
		expect(text).toContain("with no client rooted in it (live roots: .)");
	});

	// Review 5966 R10: a finding that left no record makes its retirement
	// vacuous, so the cell reds instead of passing on an empty record.
	it("reds fixToClean when the finding left no record to retire", async () => {
		const { state, text } = await runRow(["noRecord"]);
		expect(state("fixToClean")).toBe("✗");
		expect(text).toContain("precondition: the finding left no record");
	});

	// Review 5966 R10: an error result is no verdict, whatever its text says.
	it("reds confirmedClean on an error result whose text reads confirmed clean", async () => {
		const { state, text } = await runRow(["errorClean"]);
		expect(state("confirmedClean")).toBe("✗");
		expect(text).toContain("never confirmed clean: an error result");
	});

	// Review 5966 R6: a knownRed cell absorbs a failed phase, never a thrown
	// one; a broken harness must red the gate.
	it("reds a knownRed cell whose phase throws", async () => {
		const { state, text, failures } = await runRow(["throws"], {
			...typescript.phases,
			fixToClean: {
				knownRed: "the server keeps the finding after a fix #5932",
			},
		});
		expect(state("fixToClean")).toBe("✗");
		expect(text).toContain("phase error: HARNESS BUG");
		expect(failures).toBeGreaterThanOrEqual(1);
	});

	// Review 5966 B3: the created module must sit beside the row's file, in
	// the row's client, not at the workspace root.
	it("writes the created module beside the row's file", async () => {
		const { state, calls, workspace } = await runRow([], typescript.phases, {
			file: "src/bad.ts",
		});
		expect(state("createdModule")).toBe("✓");
		const importers = calls.filter((call) =>
			path.basename(call).startsWith("witness_user_"),
		);
		expect(importers.length).toBeGreaterThan(0);
		for (const call of importers)
			expect(path.dirname(call)).toBe(path.join(workspace, "src"));
	});

	// Review 5966 R7: a row whose server never answered still counts its
	// cells, as not reached (run 48269691860 read "144 of 144" with 24 cells
	// of six unavailable rows never run).
	it("counts the cells of a row that never reached the grid as not reached", async () => {
		const { text } = await runRow([], typescript.phases, {
			handshake: "fail",
		});
		expect(text).toContain("phases reached 0 of 8");
	});

	// #5932: a fixed file that keeps its finding never retires.
	it("reds fixToClean when the fixed file still reports its finding", async () => {
		const { state } = await runRow(["fixStale"]);
		expect(state("fixToClean")).toBe("✗");
	});

	// #5932: the answer is clean but the record keeps the blocker.
	it("reds fixToClean and repeatWriteSilent when the record keeps a blocking row", async () => {
		const { state, text } = await runRow(["recordKept"]);
		expect(state("fixToClean")).toBe("✗");
		expect(state("repeatWriteSilent")).toBe("✗");
		expect(text).toContain("record 1 → 1 row(s)");
	});

	// #1561 shape: a confirmed clean the inline-blocker store never hears of.
	it("reds fixToClean when the retire hook never fires", async () => {
		const { state, text } = await runRow(["noRetire"]);
		expect(state("fixToClean")).toBe("✗");
		expect(state("repeatWriteSilent")).toBe("✓");
		expect(text).toContain("retire hook did not fire");
	});

	// #5784: the agent reads the verdict, not the store: a retired record
	// behind an answer that never says "confirmed clean" leaves it re-checking.
	it("reds fixToClean when the answer never renders a confirmed clean", async () => {
		const { state, text } = await runRow(["fixUnconfirmed"]);
		expect(state("fixToClean")).toBe("✗");
		expect(text).toContain("never confirmed clean");
	});

	// #5784: a repeat write replays the finding the fix retired.
	it("reds repeatWriteSilent alone when a repeat write replays the finding", async () => {
		const { state } = await runRow(["repeatReplays"]);
		expect(state("fixToClean")).toBe("✓");
		expect(state("repeatWriteSilent")).toBe("✗");
	});

	// #5835: the created module never resolves for its importer.
	it("reds createdModule when the importer keeps its TS2307", async () => {
		const { state } = await runRow(["createdStale"]);
		expect(state("createdModule")).toBe("✗");
	});

	// #5937: the second project's file is answered from the wrong project.
	// #6541, recurrence #6538: the importer of a deleted module read clean from
	// the server's old document. One such answer is the defect, also when a
	// later one is right.
	it.each([
		["deletedStale", "never read"],
		["deletedStaleOnce", "1 answer(s) read confirmed clean"],
		["importerBroken", "precondition: the importer with its module there"],
	] as const)("reds deletedModule on %s", async (fault, detail) => {
		const { state, text } = await runRow([fault]);
		expect(state("deletedModule")).toBe("✗");
		expect(text).toContain(detail);
		expect(state("secondProject")).toBe("✓");
	});

	// #6637/#6671: a change in a dependency folder beside the project never
	// reached the server, so the importer kept its clean answer.
	it("reds outsideDependency when the importer stays clean", async () => {
		const { state } = await runRow(["outsideStale"]);
		expect(state("outsideDependency")).toBe("✗");
		expect(state("secondProject")).toBe("✓");
	});

	// #6637: one confirmed clean after the change is the defect, also when a
	// later answer reports it.
	it("reds outsideDependency on a clean answer ahead of the finding", async () => {
		const { state, text } = await runRow(["outsideStaleOnce"]);
		expect(state("outsideDependency")).toBe("✗");
		expect(text).toMatch(
			/importer reports it, call 2 \(\d+ ms\); 1 answer\(s\) read confirmed clean, first on call 1 \(\d+ ms\)/,
		);
		expect(state("secondProject")).toBe("✓");
	});

	// #6637: a server that only ever answers with no verdict, or with an error
	// that names the change, never reported it. Either read as a pass would
	// make the nightly cell vacuous.
	it.each(["outsideSilent", "outsideError"] as const)(
		"reds outsideDependency on %s after the change",
		async (fault) => {
			const { state, text } = await runRow([fault]);
			expect(state("outsideDependency")).toBe("✗");
			expect(text).toContain("after the dependency changed the importer never");
		},
	);

	// Recurrence: a change can only be seen from a clean start, so an importer
	// already broken would pass the cell without the server following anything.
	it("reds outsideDependency on an importer broken before the change", async () => {
		const { state, text } = await runRow(["outsideBrokenBefore"]);
		expect(state("outsideDependency")).toBe("✗");
		expect(text).toContain("precondition: the importer before the change");
	});

	// #6637: the app is a project of its own that the server has been given,
	// else the dependency folder is inside its project and proves nothing.
	it("opens the outside-dependency app as its own project before asking", async () => {
		const { edits, workspace } = await runRow();
		const app = path.join(workspace, "outside-dependency", "app");
		expect(fs.existsSync(path.join(app, ".git"))).toBe(true);
		expect(edits).toContain(
			path.join(workspace, "outside-dependency", typescriptMain),
		);
	});

	// #6660: the delete's own stale answer is the defect too, and a module the
	// server never saw go cannot show that it saw it come back.
	it("reds recreatedModule on a clean answer after its delete", async () => {
		const { state, text } = await runRow(["recreatedStaleOnce"]);
		expect(state("deletedModule")).toBe("✓");
		expect(state("recreatedModule")).toBe("✗");
		expect(text).toContain("precondition: after the delete");
	});

	// Recurrence (#6714 review): a knownRed cell whose setup failed printed as
	// the known defect, so a different breakage stayed green every night.
	it.each([
		["fixToClean", "noRecord"],
		["createdModule", "createdUnreported"],
		["createdModule", "createdThrows"],
		["deletedModule", "importerBroken"],
		["recreatedModule", "recreatedStaleOnce"],
		["outsideDependency", "outsideBrokenBefore"],
	] as const)(
		"reds a knownRed %s cell whose precondition fails",
		async (phase, fault) => {
			const { state, text } = await runRow([fault], {
				...typescript.phases,
				[phase]: { knownRed: "a described later step stays broken #5932" },
			});
			expect(state(phase)).toBe("✗");
			expect(text).toContain(
				fault === "createdThrows" ? "witness error:" : "precondition:",
			);
		},
	);

	// gopls (#6712): the first creation case fails in the marked step and
	// leaves the server stale, so the second case fails its setup.
	it("keeps a knownRed createdModule known when one case fails its step", async () => {
		const { state } = await runRow(
			["createdStale", "createdSecondUnreported"],
			{
				...typescript.phases,
				createdModule: { knownRed: "stays stale after a creation #6712" },
			},
		);
		expect(state("createdModule")).toBe("≈");
	});

	// Recurrence (#6716): a fixed server passes both creation cases. No failing
	// case is left to read a precondition from, so the mark must red as stale.
	it("reds a knownRed createdModule as stale once both cases pass", async () => {
		const { state, text } = await runRow([], {
			...typescript.phases,
			createdModule: { knownRed: "stays stale after a creation #6712" },
		});
		expect(state("createdModule")).toBe("✗");
		expect(text).toContain("the knownRed cell is stale");
	});

	// #6660/#6665: a module deleted and written again stayed missing for its
	// importer. The delete half still passes, so only this cell reds.
	it("reds recreatedModule when the importer keeps the error of the gone module", async () => {
		const { state, text } = await runRow(["recreatedStale"]);
		expect(state("deletedModule")).toBe("✓");
		expect(state("recreatedModule")).toBe("✗");
		expect(text).toContain("after the module came back, never confirmed clean");
		expect(state("secondProject")).toBe("✓");
	});

	it("reds secondProject when the second project's finding never appears", async () => {
		const { state, text } = await runRow(["secondSilent"]);
		expect(state("secondProject")).toBe("✗");
		expect(text).toContain(
			"the second project's seeded finding never appeared",
		);
	});

	// Recurrence (#6475): a server that says nothing about a clean file read as a
	// red row every night, and a cell listing the bad outcomes passed findings
	// and a dead server (review of #6526).
	it("passes a row with no clean answer on that outcome alone", async () => {
		const read = async (faults: Fault[]) => {
			widgetState.clearWidgetState();
			vi.restoreAllMocks();
			const run = await runRow(faults, typescript.phases!, {
				noCleanAnswer: "publishes nothing for a clean file (#6475)",
			});
			return { state: run.state("confirmedClean"), text: run.text };
		};
		const quiet = await read(["neverConfirm"]);
		expect(quiet.state).toBe("∅");
		for (const [faults, why] of [
			[["neverConfirm", "findings"], "did not report a missing answer"],
			[["unavailable"], "did not report a missing answer"],
			[[], "did not report a missing answer"],
			[["neverConfirm", "dies"], "no live client after didOpen"],
			[["neverConfirm", "publishes"], "published for a clean file (1)"],
			[["neverConfirm", "unsent"], "never sent the file"],
		] as [Fault[], string][]) {
			const bad = await read(faults);
			expect(bad.state, faults.join("+")).toBe("✗");
			expect(bad.text, faults.join("+")).toContain(why);
		}
	});

	// #5943: a clean file that only ever answers unconfirmed.
	it("reds confirmedClean when a never-dirty file never confirms clean", async () => {
		const { state, text } = await runRow(["neverConfirm"]);
		expect(state("confirmedClean")).toBe("✗");
		expect(text).toContain(
			"never confirmed clean: Primary LSP (typescript): unconfirmed",
		);
	});

	// #6039: kotlin's confirmedClean cell runs under the existing workspace
	// client rather than cutting a fresh Git root under clean-project.
	it("runs kotlin confirmedClean under the existing workspace client without initRepo", async () => {
		const kotlin = LSP_FIXTURES.find((f) => f.lang === "kotlin");
		expect(kotlin).toBeDefined();
		const home = fs.mkdtempSync(path.join(os.tmpdir(), "pi-lens-grid-kt-h-"));
		const workspace = fs.mkdtempSync(
			path.join(os.tmpdir(), "pi-lens-grid-kt-w-"),
		);
		temps.push(home, workspace);
		process.env.PI_LENS_HOME = home;
		fs.writeFileSync(
			path.join(home, "lsp-handshake-census.json"),
			JSON.stringify({ kotlin: { state: "pass" } }),
		);
		fs.cpSync(path.resolve(kotlin!.dir), workspace, { recursive: true });
		const absFile = path.join(workspace, kotlin!.file);
		const roots = new Set<string>();
		const calls: string[] = [];
		const initRepoCalls: string[] = [];
		const output: string[] = [];
		vi.spyOn(console, "log").mockImplementation((...args) =>
			output.push(args.join(" ")),
		);
		vi.spyOn(console, "error").mockImplementation(() => undefined);
		const failures = await runLspGate({
			langs: ["kotlin"],
			install: false,
			verbose: false,
			deps: {
				population: {
					// The scripted tool answers with the TypeScript finding.
					eligible: [{ ...kotlin!, finding: typescript.finding }],
					gated: [{ ...kotlin!, finding: typescript.finding }],
					exempt: [],
				},
				ensureTool: vi.fn(async () => "/mock/tool"),
				getInstallAttempt: vi.fn(),
				initLSPConfig: vi.fn(async () => undefined),
				bootstrapFixtureWorkspace: vi.fn(async () => ({
					workspace,
					absFile,
					cleanup: vi.fn(),
				})),
				createLspDiagnosticsTool: scriptedTool(
					new Set(),
					() => absFile,
					workspace,
					roots,
					calls,
				),
				adoptProjectTrustFromContext: vi.fn(),
				driveEdit: editDriverDouble(() => makeLspServiceDouble()),
				getLSPService: () =>
					makeLspServiceDouble({
						livePrimaryClientRoots: () =>
							[...roots].map((root) => ({ root, spawnedAt: 0 })),
					}),
				budgetForFile: () => 60_000,
				createdModulePoll: { deadlineMs: 60, intervalMs: 2 },
				initRepo: (dir: string) => {
					initRepoCalls.push(dir);
					fs.mkdirSync(path.join(dir, ".git"));
				},
				widgetState,
			},
		});
		expect(failures, output.join("\n")).toBe(0);
		expect(initRepoCalls).toEqual([path.join(workspace, "second-project")]);
	});

	it("reports every later phase as not reached when appears fails, and counts only appears", async () => {
		const { state, failures } = await runRow(["noFinding"]);
		expect(PHASES.map(state)).toEqual(["⚠", "⚠", "⚠", "⚠", "⚠", "⚠", "⚠", "⚠"]);
		expect(failures).toBe(1);
	});

	it("prints a failing knownRed cell as a known defect and reds a passing one as stale", async () => {
		const known = {
			knownRed: "the server keeps the finding after a fix #5932",
		};
		const failing = await runRow(["fixStale"], {
			...typescript.phases,
			fixToClean: known,
		});
		expect(failing.state("fixToClean")).toBe("≈");
		expect(failing.failures).toBe(1); // repeatWriteSilent still reds
		const passing = await runRow([], {
			...typescript.phases,
			fixToClean: known,
		});
		expect(passing.state("fixToClean")).toBe("✗");
		expect(passing.text).toContain("the knownRed cell is stale");
		expect(passing.failures).toBe(1);
	});

	// Recurrence: the gate flags folded into the appears cell (#5949), so a
	// row whose finding never appears is listed as knownRed with its issue.
	// If the gate ignored that cell, the row would red the nightly every run
	// or, once fixed, stay listed as known red with no prompt to flip it.
	it("reads a knownRed appears cell as a known defect, and as stale once it answers", async () => {
		const known = {
			appears: {
				knownRed: "the server never publishes the seeded finding #5955",
			},
		};
		const failing = await runRow(["noFinding"], {
			...typescript.phases,
			...known,
		});
		expect(failing.text).toContain("(known: the server never publishes");
		expect(PHASES.map(failing.state)).toEqual([
			"⚠",
			"⚠",
			"⚠",
			"⚠",
			"⚠",
			"⚠",
			"⚠",
			"⚠",
		]);
		expect(failing.failures).toBe(0);
		const passing = await runRow([], { ...typescript.phases, ...known });
		expect(passing.text).toContain("the knownRed cell is stale");
		expect(passing.failures).toBe(1);
	});

	it("does not run an exempt cell", async () => {
		const exempt = { exempt: "the server has no module system to test #5949" };
		const { state, failures } = await runRow(["createdStale"], {
			...typescript.phases,
			createdModule: exempt,
		});
		expect(state("createdModule")).toBeUndefined();
		expect(failures).toBe(0);
	});
});

// #5957: a classic compiler and active cells must replace the Vue exemption.
it("Vue smoke exercises classic TypeScript semantic diagnostics (#5957)", () => {
	const vue = LSP_FIXTURES.find((f) => f.lang === "vue")!;
	expect(vue.setup).toContain("typescript@5.9.3");
	expect(vue.expectLaunchVariant).toBe("classic");
	expect(vue.tools).toContain("typescript-language-server");
	for (const phase of [
		"appears",
		"fixToClean",
		"repeatWriteSilent",
		"secondProject",
		"confirmedClean",
	]) {
		expect(vue.phases?.[phase]).toBe("run");
	}
});
