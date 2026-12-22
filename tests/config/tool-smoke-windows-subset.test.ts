// #5944: the weekly Windows subset of the live tool + LSP smoke
// (`.github/workflows/tool-smoke-windows.yml`) and the one list of rows it runs
// (`scripts/lib/tool-smoke-windows-rows.json`). Same technique as
// tool-smoke-notify-gate.test.ts: yaml.load the REAL workflow and assert on the
// loaded structure, never a restatement of the YAML text.
import { readdirSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { beforeEach, describe, expect, it } from "vitest";
import yaml from "../../clients/deps/js-yaml.js";
import { LSP_FIXTURES } from "../../scripts/smoke-tools.mjs";
import {
	layerRows,
	windowsRows,
} from "../../scripts/tool-smoke-windows-rows.mjs";
import { assertNonEmptyScan } from "../support/sweep-kit.js";

const ROOT = resolve(import.meta.dirname, "../..");
const WORKFLOW = ".github/workflows/tool-smoke-windows.yml";
const ROWS_FILE = "scripts/lib/tool-smoke-windows-rows.json";
const SMOKE_JOB = "windows-smoke";
const NOTIFY_JOB = "windows-smoke-notify";

type Step = {
	name?: unknown;
	id?: unknown;
	if?: unknown;
	uses?: unknown;
	shell?: unknown;
	run?: unknown;
	env?: Record<string, unknown>;
	"timeout-minutes"?: unknown;
};
type Job = {
	if?: unknown;
	needs?: unknown;
	"runs-on"?: unknown;
	"timeout-minutes"?: unknown;
	"continue-on-error"?: unknown;
	permissions?: Record<string, unknown>;
	steps?: Step[];
};
type Workflow = {
	on?: { schedule?: { cron: string }[]; workflow_dispatch?: unknown };
	jobs?: Record<string, Job>;
};

function read(rel: string): string {
	return readFileSync(resolve(ROOT, rel), "utf8");
}
function loadWorkflow(rel: string = WORKFLOW, source?: string): Workflow {
	return yaml.load(source ?? read(rel)) as Workflow;
}
type RowList = {
	included: { lsp: Record<string, string> };
	excluded: Record<string, Record<string, string>>;
};
function rowList(): RowList {
	return JSON.parse(read(ROWS_FILE)) as RowList;
}
// The LSP layers' opt-in list.
function rows(): Record<string, string> {
	return rowList().included.lsp;
}
function step(job: Job, id: string): Step {
	const found = job.steps?.find((s) => s.id === id);
	if (!found) throw new Error(`${WORKFLOW}: no step with id ${id}`);
	return found;
}

describe("the Windows row subset is one list whose keys name real rows (#5944)", () => {
	// Recurrence: smoke-tools.mjs selects rows with `langs.includes(f.lang)` and
	// only exits 2 when NO row matches, so a renamed or deleted row drops out of
	// the Windows subset while the rest still pass. #5943 reached a user for want
	// of exactly this coverage; a silent shrink restores the gap.
	it("every listed key is a lang in the LSP fixture table", () => {
		const known = new Set(LSP_FIXTURES.map((f: { lang: string }) => f.lang));
		const unknown = Object.keys(rows()).filter((lang) => !known.has(lang));
		expect(unknown).toEqual([]);
	});

	// Recurrence: #5944 acceptance 2, the bundled TypeScript rows including
	// `typescript-clean` are the reason the job exists.
	it("keeps the bundled TypeScript rows, including typescript-clean", () => {
		expect(Object.keys(rows())).toEqual(
			expect.arrayContaining([
				"typescript",
				"typescript-nested-root-markers",
				"typescript-clean",
			]),
		);
	});

	// Recurrence: a row with no stated reason is a row nobody can judge for
	// removal; the acceptance asks for the reason beside each row.
	it("states one non-empty single-line reason per row", () => {
		const list = rowList();
		const all = [
			...Object.entries(list.included.lsp),
			...Object.values(list.excluded).flatMap((layer) => Object.entries(layer)),
		];
		assertNonEmptyScan("rows with a reason", all.length, 20);
		for (const [name, reason] of all) {
			expect(typeof reason, name).toBe("string");
			expect(reason.trim().length, name).toBeGreaterThan(20);
			expect(reason, name).not.toMatch(/[\r\n]/);
		}
	});

	// Recurrence: the tool, format and lens-full layers run every row EXCEPT the
	// excluded ones, so a row added to the harness reaches Windows the day it
	// lands. Under an include list it would sit out in silence, which is how the
	// 13 spawn bugs of those layers (5 user-found) went unseen on Windows.
	it("the real list is clean against the harness tables, and runs every row it does not exclude", () => {
		const { selected, problems } = windowsRows(rowList(), layerRows());
		expect(problems).toEqual([]);
		const all = layerRows();
		for (const layer of ["tool", "format", "lens-full"] as const) {
			const excluded = Object.keys(rowList().excluded[layer] ?? {});
			expect(selected[layer].length + excluded.length, layer).toBe(
				all[layer].length,
			);
		}
	});
});

describe("windowsRows fails closed and runs a new row by default (#5944)", () => {
	const table = {
		lsp: ["ts", "py"],
		tool: ["a", "b"],
		format: ["f"],
		"lens-full": ["l"],
	};
	const reason = "a stated reason of more than twenty characters";

	// Recurrence: smoke-tools.mjs selects with `langs.includes(f.lang)` and
	// only exits 2 when NO row matches, so an exclusion naming a renamed row
	// would be a silent no-op while the renamed row ran or dropped unseen.
	it("reds an exclusion that names no row of its layer", () => {
		const { problems } = windowsRows(
			{
				included: { lsp: { ts: reason } },
				excluded: { tool: { gone: reason } },
			},
			table,
		);
		expect(problems).toEqual(['excluded.tool: "gone" names no tool row']);
	});

	it("reds an inclusion that names no LSP row", () => {
		const { problems } = windowsRows(
			{ included: { lsp: { gone: reason } }, excluded: {} },
			table,
		);
		expect(problems).toContain('included.lsp: "gone" names no lsp row');
	});

	// Recurrence: an entry without a reason is a row nobody can judge for removal.
	it("reds a row with no reason or a one-word reason", () => {
		const { problems } = windowsRows(
			{
				included: { lsp: { ts: "" } },
				excluded: { tool: { a: "no" }, format: {}, "lens-full": {} },
			},
			table,
		);
		expect(problems).toEqual([
			'included.lsp: "ts" needs a one-line reason of at least 20 characters',
			'excluded.tool: "a" needs a one-line reason of at least 20 characters',
		]);
	});

	it("selects every row of an opt-out layer but the excluded one, and a row added later by default", () => {
		const list = {
			included: { lsp: { ts: reason } },
			excluded: { tool: { a: reason } },
		};
		expect(windowsRows(list, table).selected.tool).toEqual(["b"]);
		const grown = { ...table, tool: [...table.tool, "newly-added"] };
		expect(windowsRows(list, grown).selected.tool).toEqual([
			"b",
			"newly-added",
		]);
		// The LSP layers stay opt-in: a new LSP row does not run until listed.
		const grownLsp = { ...table, lsp: [...table.lsp, "newly-added"] };
		expect(windowsRows(list, grownLsp).selected.lsp).toEqual(["ts"]);
	});

	it("reds a section or layer it does not know and a layer left with no row", () => {
		const { problems } = windowsRows(
			{
				included: { lsp: { ts: reason }, tool: {} },
				excluded: { tool: { a: reason, b: reason }, lsp: {} },
				extra: {},
			} as never,
			table,
		);
		expect(problems).toEqual(
			expect.arrayContaining([
				'unknown section "extra"',
				"included.tool: only lsp is opt-in",
				"excluded.lsp: not an opt-out layer",
				"tool: no row would run",
			]),
		);
	});
});

describe("tool-smoke-windows.yml runs the subset weekly on Windows and never silently (#5944)", () => {
	// Loaded per case, not at collection: with the workflow file absent the file
	// still loads and each case reds by name.
	let workflow: Workflow;
	let smoke: Job;
	let notify: Job;
	beforeEach(() => {
		workflow = loadWorkflow();
		smoke = workflow.jobs?.[SMOKE_JOB] as Job;
		notify = workflow.jobs?.[NOTIFY_JOB] as Job;
	});

	// Recurrence: a daily cron here would put a Windows runner on every night's
	// bill; the acceptance says weekly.
	it("has one weekly cron, offset from every other workflow's cron, plus workflow_dispatch", () => {
		const crons = workflow.on?.schedule?.map((s) => s.cron) ?? [];
		expect(crons).toHaveLength(1);
		const [minute, hour, dom, month, dow] = crons[0].split(" ");
		expect(`${dom} ${month}`).toBe("* *");
		expect(dow).toMatch(/^[0-6]$/);
		expect(minute).toMatch(/^\d+$/);
		expect(hour).toMatch(/^\d+$/);
		expect("workflow_dispatch" in (workflow.on ?? {})).toBe(true);
		const others: string[] = [];
		let walked = 0;
		for (const file of readdirSync(resolve(ROOT, ".github/workflows"))) {
			const rel = `.github/workflows/${file}`;
			if (!file.endsWith(".yml") || rel === WORKFLOW) continue;
			walked++;
			for (const s of loadWorkflow(rel).on?.schedule ?? []) others.push(s.cron);
		}
		assertNonEmptyScan("workflow files walked for crons", walked, 10);
		assertNonEmptyScan("other workflows' crons", others.length, 5);
		expect(others).not.toContain(crons[0]);
	});

	// Recurrence: a second cron in tool-smoke.yml would start every job there at
	// the weekly time (the Sonar gate, the refresh PRs, the notifiers).
	it("leaves tool-smoke.yml's single daily cron alone", () => {
		expect(
			loadWorkflow(".github/workflows/tool-smoke.yml").on?.schedule,
		).toEqual([{ cron: "0 6 * * *" }]);
	});

	it("runs on windows-latest with a numeric timeout and read-only scopes", () => {
		expect(smoke["runs-on"]).toBe("windows-latest");
		expect(typeof smoke["timeout-minutes"]).toBe("number");
		expect(smoke.permissions).toEqual({ contents: "read" });
	});

	// Recurrence: the layer steps pipe through `tee` under `set -o pipefail`,
	// which Windows' default shell (pwsh) does not understand; without bash the
	// step would run a different program, and without pipefail a red layer
	// reads as success (#2723 review F4).
	it("runs each layer under bash with pipefail, on the one row list, in a shared tool tree", () => {
		for (const id of ["lsp_handshake", "lsp_gate"]) {
			const s = step(smoke, id);
			expect(s.shell, id).toBe("bash");
			expect(String(s.run), id).toContain("set -o pipefail");
			expect(String(s.run), id).toContain("scripts/smoke-tools.mjs");
			expect(String(s.run), id).toContain("$ROWS");
			expect(s.env?.ROWS, id).toBe("${{ steps.rows.outputs.lsp }}");
		}
		const reader = step(smoke, "rows");
		expect(String(reader.run)).toContain("scripts/tool-smoke-windows-rows.mjs");
		const pin = smoke.steps?.find((s) =>
			String(s.run ?? "").includes("PI_LENS_HOME="),
		);
		expect(pin?.shell).toBe("bash");
		const pinRun = String(pin?.run);
		expect(pinRun).toContain("$RUNNER_TEMP");
		expect(pinRun).toContain(
			'mkdir -p "$probe_home/.config" "$probe_home/.cache" "$probe_home/.local/share" "$managed_home"',
		);
		expect(pinRun).toContain('"HOME=$probe_home"');
		expect(pinRun).toContain('"USERPROFILE=$probe_home"');
		expect(pinRun).toContain('"XDG_CONFIG_HOME=$probe_home/.config"');
		expect(pinRun).toContain('"XDG_CACHE_HOME=$probe_home/.cache"');
		expect(pinRun).toContain('"XDG_DATA_HOME=$probe_home/.local/share"');
	});

	// Recurrence: #4514, a handshake whose every install failed reports only
	// warnings and exits 0 having proved nothing. The floor must be a real
	// number the list can meet.
	it("floors the handshake at a pass count the row list can reach", () => {
		const floor = Number(
			/--min-pass=(\d+)/.exec(String(step(smoke, "lsp_handshake").run))?.[1],
		);
		expect(floor).toBeGreaterThan(0);
		expect(floor).toBeLessThanOrEqual(Object.keys(rows()).length);
	});

	// Recurrence: #5944's first Windows runs. The default temp dir is the 8.3
	// short path C:\Users\RUNNER~1, and on it the nested-root handshake row and
	// 21 of 22 clean-gate rows red; pinning TEMP to the long runner temp path
	// turned them green. The red is the finding, so the job must not pin it away.
	it("leaves the runner's TEMP and TMP alone", () => {
		for (const s of smoke.steps ?? [])
			expect(
				`${String(s.run ?? "")}${JSON.stringify(s.env ?? {})}`,
			).not.toMatch(/\b(?:TEMP|TMP|TMPDIR)\b/);
		expect(smoke).not.toHaveProperty("env.TEMP");
	});

	it("runs the gate after a red handshake so one night reports both layers", () => {
		expect(step(smoke, "lsp_gate").if).toBe(
			"${{ !cancelled() && steps.lsp_handshake.outcome != 'skipped' }}",
		);
	});

	// Recurrence: #2723 and #4077, a notifier that GitHub skips exactly when the
	// job it watches failed, or one that runs on a branch dispatch.
	it("files or refreshes one tracking issue on a red night and closes it on a green one", () => {
		expect(notify.needs).toBe(SMOKE_JOB);
		expect(notify.if).toBe(
			"always() && (github.event_name == 'schedule' || github.ref == 'refs/heads/master')",
		);
		expect(notify["continue-on-error"]).toBe(true);
		expect(notify.permissions).toEqual({ contents: "read", issues: "write" });
		const writer = notify.steps?.find((s) =>
			String(s.run ?? "").includes("upsert-tracking-issue.mjs"),
		) as Step;
		expect(writer.env?.SMOKE_RESULT).toBe("${{ needs.windows-smoke.result }}");
		const run = String(writer.run);
		expect(run).toContain("= failure");
		expect(run).toContain("--body-file");
		expect(run).toContain("= success");
		expect(run).toContain("--clean --close-when-clean");
		expect(run).toContain("nightly-drift");
	});

	// Recurrence: #4077, a write scope on the job that runs the smoke.
	it("holds issues: write only in the notifier", () => {
		expect(smoke.permissions).not.toHaveProperty("issues");
		expect(workflow.jobs).not.toHaveProperty("windows-smoke-prs");
	});

	it("stages the logs the notifier reads on every outcome", () => {
		const stage = smoke.steps?.find(
			(s) => s.name === "Stage the notifier inputs",
		);
		expect(stage?.if).toBe("always()");
		const upload = smoke.steps?.find((s) =>
			String(s.uses ?? "").includes("actions/upload-artifact@"),
		) as Step & { with?: Record<string, unknown> };
		expect(upload.if).toBe("always()");
		expect(upload.with?.name).toBe("tool-smoke-windows-notify-inputs");
		const download = notify.steps?.find((s) =>
			String(s.uses ?? "").includes("actions/download-artifact@"),
		) as Step & { with?: Record<string, unknown> };
		expect(download.with?.name).toBe("tool-smoke-windows-notify-inputs");
	});
});

describe("the Windows layers each report on their own and none ends the next (#5944)", () => {
	const LAYERS = [
		["tool_layer", "tool"],
		["test_runners", "test-runners"],
		["format_layer", "format"],
		["lens_full", "lens-full"],
		["resolution_layer", "resolution"],
		["sg_pwsh", "sg-pwsh"],
	] as const;
	const smoke = loadWorkflow().jobs?.[SMOKE_JOB] as Job;

	// Recurrence: the first Windows run covered only the LSP layers, so 13 spawn
	// bugs in the other layers (5 user-found) were never seen on Windows.
	it("has one step per layer, running after a red one, with a log the notifier globs", () => {
		for (const [id, log] of LAYERS) {
			const s = step(smoke, id);
			const expected = ["tool_layer", "format_layer", "lens_full"].includes(id)
				? "${{ !cancelled() && steps.rows.outcome == 'success' }}"
				: "${{ !cancelled() }}";
			expect(s.if, id).toBe(expected);
			expect(String(s.run), id).toContain("tool-smoke-windows-" + log + ".log");
		}
	});

	// Recurrence: without `set -o pipefail` the step's status is `tee`'s, so a red
	// layer reads as success (#2723 review F4).
	it("pipes each smoke-tools layer through tee under bash with pipefail", () => {
		for (const [id] of LAYERS.filter(([id]) => id !== "sg_pwsh")) {
			const s = step(smoke, id);
			expect(s.shell, id).toBe("bash");
			expect(String(s.run), id).toContain("set -o pipefail");
			expect(String(s.run), id).toContain("scripts/smoke-tools.mjs");
		}
	});

	// Recurrence: a layer whose toolchain install silently did nothing reads
	// green; the floor makes a lost toolchain read red (#4514).
	it("floors the tool layer and runs it on the opt-out row list", () => {
		const s = step(smoke, "tool_layer");
		// PR #6103 review (CodeRabbit): smoke-tools.mjs treats 0 as no floor.
		const floor = Number(/--min-pass=(\d+)/.exec(String(s.run))?.[1]);
		expect(floor).toBeGreaterThan(0);
		expect(s.env?.ROWS).toBe("${{ steps.rows.outputs.tool }}");
	});

	// Recurrence: acceptance 2, the `MSYSTEM`/`GIT_SHELL` branch of sg-runner.ts
	// is reached only from a host without Git Bash; every `shell: bash` step
	// above has both set.
	it("runs the no-bash probe under pwsh with MSYSTEM and GIT_SHELL removed", () => {
		const s = step(smoke, "sg_pwsh");
		expect(s.shell).toBe("pwsh");
		expect(String(s.run)).toContain("Remove-Item Env:MSYSTEM");
		expect(String(s.run)).toContain("Remove-Item Env:GIT_SHELL");
		expect(String(s.run)).toContain("scripts/smoke-sg-no-bash.mjs");
	});

	// Recurrence: a layer with no cap hangs the job to the 360-minute default;
	// every layer step names its own (sized from runs 48772388627, 48778726118).
	it("caps every layer step and the job", () => {
		const ids = ["lsp_handshake", "lsp_gate", ...LAYERS.map(([id]) => id)];
		for (const id of ids) {
			const cap = step(smoke, id)["timeout-minutes"];
			expect(typeof cap, id).toBe("number");
			expect(cap as number, id).toBeLessThanOrEqual(25);
		}
		expect(smoke["timeout-minutes"] as number).toBeLessThanOrEqual(90);
	});

	// Recurrence: #5970, a failing run under bash `-e` ended the repeat loop, so
	// the summary counted fewer runs than asked. The loop lives in a script with
	// a test (tests/scripts/repeat-command.test.ts); the step must call it.
	it("windows-repeat-probe.yml calls the loop script and keeps no inline loop", () => {
		const probe = loadWorkflow(".github/workflows/windows-repeat-probe.yml");
		const runs = (probe.jobs?.repeat?.steps ?? []).map((s) =>
			String(s.run ?? ""),
		);
		const loop = runs.find((r) => r.includes("scripts/repeat-command.mjs"));
		expect(loop).toBeDefined();
		for (const r of runs)
			expect(r).not.toMatch(/\bfor\b[^\n]*\bin\b|\bwhile\b/);
	});
});
