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
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as widgetState from "../../clients/widget-state.js";
import { LSP_FIXTURES, runLspGate } from "../../scripts/smoke-tools.mjs";
import { makeLspServiceDouble } from "../support/lsp-service-double.js";

type Fault =
	| "fixStale"
	| "recordKept"
	| "noRetire"
	| "repeatReplays"
	| "createdStale"
	| "secondSilent"
	| "neverConfirm"
	| "noFinding"
	| "fixUnconfirmed";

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

function scriptedTool(faults: Set<Fault>, absFile: () => string) {
	let cleanAnswers = 0;
	return (
		_nextWriteIndex: unknown,
		onConfirmedNoBlockers?: (info: { filePath: string }) => void,
	) => ({
		async execute(_id: string, params: { path: string }) {
			const file = params.path;
			const content = fs.readFileSync(file, "utf8");
			const imported = /from "\.\/(\w+)"/.exec(content)?.[1];
			const missing =
				imported !== undefined &&
				(faults.has("createdStale") ||
					!fs.existsSync(path.join(path.dirname(file), `${imported}.ts`)));
			const nested = (name: string) =>
				file.includes(`${path.sep}${name}${path.sep}`);
			const isMain = file === absFile();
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
			if (message) {
				if (!renderOnly)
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
					details: { primaryDiagnosticsCount: 1, totalDiagnostics: 1 },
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
) {
	const home = fs.mkdtempSync(path.join(os.tmpdir(), "pi-lens-grid-home-"));
	const workspace = fs.mkdtempSync(path.join(os.tmpdir(), "pi-lens-grid-ws-"));
	temps.push(home, workspace);
	process.env.PI_LENS_HOME = home;
	fs.writeFileSync(
		path.join(home, "lsp-handshake-census.json"),
		JSON.stringify({ typescript: { state: "pass" } }),
	);
	fs.cpSync(path.resolve(typescript.dir), workspace, { recursive: true });
	const absFile = path.join(workspace, typescript.file);
	const row = { ...typescript, phases };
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
			createLspDiagnosticsTool: scriptedTool(new Set(faults), () => absFile),
			adoptProjectTrustFromContext: vi.fn(),
			getLSPService: () => makeLspServiceDouble(),
			createdModulePoll: { deadlineMs: 60, intervalMs: 2 },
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
	return { failures, text, state };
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
		expect(text).toContain("the second project's finding never appeared");
	});

	// #5943: a clean file that only ever answers unconfirmed.
	it("reds confirmedClean when a never-dirty file never confirms clean", async () => {
		const { state, text } = await runRow(["neverConfirm"]);
		expect(state("confirmedClean")).toBe("✗");
		expect(text).toContain(
			"never confirmed clean: Primary LSP (typescript): unconfirmed",
		);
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
