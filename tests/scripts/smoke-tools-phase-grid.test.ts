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
import { pathToFileURL } from "node:url";
import { LSP_FIXTURES, runLspGate } from "../../scripts/smoke-tools.mjs";
import { makeLspServiceDouble } from "../support/lsp-service-double.js";
import { editDriverDouble } from "../support/edit-driver-double.js";

type Fault =
	| "fixStale"
	| "recordKept"
	| "noRetire"
	| "repeatReplays"
	| "createdStale"
	| "secondSilent"
	| "secondOther"
	| "neverConfirm"
	| "noFinding"
	| "fixUnconfirmed"
	| "secondShared"
	| "noRecord"
	| "errorClean"
	| "throws"
	| "answers"
	| "unsent"
	| "othersSpeak";

const typescript = LSP_FIXTURES.find((f) => f.lang === "typescript")!;
const SEED = '"not a number"';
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
	tap: { current?: (client: unknown, record: unknown) => void } = {},
) {
	let cleanAnswers = 0;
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
			const imported = /from "\.\/(\w+)"/.exec(content)?.[1];
			const missing =
				imported !== undefined &&
				(faults.has("createdStale") ||
					!fs.existsSync(path.join(path.dirname(file), `${imported}.ts`)));
			// `normalizeMapKey` answers forward slashes on every platform
			// (clients/path-utils.ts win32 arm: `replace(/\\/g, "/")`), so the
			// predicates on `file` and `second` use `/`, not `path.sep`, which
			// is `\` on Windows and never matches (#5971).
			const nested = (name: string) => file.includes(`/${name}/`);
			const wire = (method: string) =>
				tap.current?.(
					{ serverId: "typescript" },
					{ message: { method, params: { uri: pathToFileURL(file).href } } },
				);
			if (nested("clean-project") && !faults.has("unsent"))
				wire("textDocument/didOpen");
			if (nested("clean-project") && faults.has("answers"))
				wire("textDocument/publishDiagnostics");
			// Another server on the copy, and this server on another file.
			if (nested("clean-project") && faults.has("othersSpeak")) {
				const publish = (serverId: string, target: string) =>
					tap.current?.(
						{ serverId },
						{
							message: {
								method: "textDocument/publishDiagnostics",
								params: { uri: pathToFileURL(target).href },
							},
						},
					);
				publish("ast-grep", file);
				publish("typescript", absFile());
			}
			const isMain = file === normalizeMapKey(absFile());
			let message: string | undefined;
			// #5784's shape: a carried finding re-announced in the answer while the
			// record was already retired, so only the render shows it.
			let renderOnly = false;
			if (content.includes(SEED) && !faults.has("noFinding")) {
				if (!(faults.has("secondSilent") && nested("second-project")))
					message = "Type 'string' is not assignable to type 'number'.";
			} else if (missing) {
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
			if (faults.has("neverConfirm") && nested("clean-project")) {
				return {
					content: [
						{
							text: "Primary LSP (typescript): unconfirmed — the server is silent on a clean re-check. NOT the same as 0 diagnostics.",
						},
					],
					details: { primaryDiagnosticsCount: 0, totalDiagnostics: 0 },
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

async function runRow(
	faults: Fault[] = [],
	phases: Record<string, unknown> = typescript.phases!,
	{
		file = typescript.file,
		handshake = "pass",
		spelling = "real",
	}: {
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
	const row = { ...typescript, file, phases };
	const roots = new Set<string>();
	const calls: string[] = [];
	const tap: { current?: (client: unknown, record: unknown) => void } = {};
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
			createLspDiagnosticsTool: scriptedTool(
				new Set(faults),
				() => absFile,
				workspace,
				roots,
				calls,
				tap,
			),
			setLspWireTap: (next?: (client: unknown, record: unknown) => void) => {
				tap.current = next;
			},
			adoptProjectTrustFromContext: vi.fn(),
			driveEdit: editDriverDouble(() => makeLspServiceDouble()),
			getLSPService: () =>
				makeLspServiceDouble({
					livePrimaryClientRoots: () =>
						[...roots].map((root) => ({ root, spawnedAt: 0 })),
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
	return { failures, text, state, calls, workspace };
}

const PHASES = [
	"fixToClean",
	"repeatWriteSilent",
	"createdModule",
	"secondProject",
	"confirmedClean",
] as const;

describe("LSP phase grid phases (#5949)", () => {
	it("passes every phase of the typescript row against a server that answers each correctly", async () => {
		const { failures, state, text } = await runRow();
		expect(PHASES.map(state)).toEqual(["✓", "✓", "✓", "✓", "✓"]);
		expect(failures).toBe(0);
		expect(text).toContain("LSP phase grid: 1 rows, cells run 6");
		expect(text).toContain("phases reached 5 of 5");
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
		expect(text).toContain("phases reached 0 of 5");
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
	it("reds secondProject when the second project's finding never appears", async () => {
		const { state, text } = await runRow(["secondSilent"]);
		expect(state("secondProject")).toBe("✗");
		expect(text).toContain(
			"the second project's seeded finding never appeared",
		);
	});

	// Recurrence (#6475): a server that says nothing about a clean file read as a
	// red row every night, and a row that hid it could also hide a false clean.
	it("passes a silent cell only on a sent file, no publication and no clean claim", async () => {
		const silent = {
			...typescript.phases,
			confirmedClean: { silent: "publishes nothing for a clean file #6475" },
		};
		const read = async (faults: Fault[]) => {
			widgetState.clearWidgetState();
			vi.restoreAllMocks();
			return runRow(faults, silent);
		};
		const quiet = await read(["neverConfirm"]);
		expect(quiet.state("confirmedClean")).toBe("✓");
		expect(quiet.text).toContain("silent on a clean file as declared");
		const others = await read(["neverConfirm", "othersSpeak"]);
		expect(others.state("confirmedClean")).toBe("✓");
		const claimed = await read([]);
		expect(claimed.state("confirmedClean")).toBe("✗");
		expect(claimed.text).toContain("the product says confirmed clean");
		const answered = await read(["neverConfirm", "answers"]);
		expect(answered.state("confirmedClean")).toBe("✗");
		expect(answered.text).toContain("now publishes for a clean file");
		const unsent = await read(["neverConfirm", "unsent"]);
		expect(unsent.state("confirmedClean")).toBe("✗");
		expect(unsent.text).toContain("never sent the file");
		const errored = await read(["errorClean"]);
		expect(errored.state("confirmedClean")).toBe("✗");
		expect(errored.text).toContain("the check errored");
	});

	// Recurrence (#6475): a silent cell on another phase would pass a fix that
	// never confirmed, since no other phase's silence is measured.
	it("refuses a silent cell on any phase but confirmedClean", async () => {
		const { state, text } = await runRow([], {
			...typescript.phases,
			fixToClean: { silent: "publishes nothing for a clean file #6475" },
		});
		expect(state("fixToClean")).toBe("✗");
		expect(text).toContain("measured for confirmedClean only");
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
		expect(PHASES.map(state)).toEqual(["⚠", "⚠", "⚠", "⚠", "⚠"]);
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
		expect(PHASES.map(failing.state)).toEqual(["⚠", "⚠", "⚠", "⚠", "⚠"]);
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
