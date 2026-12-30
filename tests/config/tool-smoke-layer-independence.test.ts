// #6136: the nightly `Tool smoke` job ran every LSP layer after the Tool layer,
// and a step without an `if:` is skipped once an earlier step fails. One red
// Tool-layer row (powershell psscriptanalyzer, #6136) skipped 15 later layers
// for days, so the nightly measured almost nothing and its tracker body read
// "skipped (no report - step did not run)" for each of them.
//
// This file pins the fix's shape: in the `tool-smoke` job, every step after the
// managed-tool-tree restore carries an `if:` that runs it whatever an earlier
// step did. The reader fails closed (engineering principles, "Gates fail
// closed on what they do not recognize"): it admits a short list of known-good
// forms and refuses every other expression, so a spelling nobody planned for
// (`success()`, a layer's `== 'success'`, a computed id, a top-level `||`) is
// a hit, not a pass.
//
// Same technique as tests/config/tool-smoke-notify-gate.test.ts: yaml.load the
// REAL workflow and judge the loaded structure, never a restatement of the YAML.
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import yaml from "../../clients/deps/js-yaml.js";
import { assertNonEmptyScan } from "../support/sweep-kit.js";

const REPO_ROOT = resolve(import.meta.dirname, "../..");
const WORKFLOW_PATH = ".github/workflows/tool-smoke.yml";
const JOB = "tool-smoke";
/** The last setup step: every step after it is a layer or a layer's bookkeeping. */
const REGION_START_ID = "tool_tree";
/** The layers the notifier files rows for, each by its own outcome. */
const TRACKED_LAYERS = [
	"tool_layer",
	"lsp_handshake",
	"lsp_gate",
	"lsp_cascade",
	"lsp_cascade_second",
	"live_suites",
	"lens_full",
	"format_layer",
	"resolution_layer",
	"evaluated_floor",
	"save_verdict",
	"lsp_budgets",
	"lsp_late_delivery",
] as const;

type Step = {
	name?: unknown;
	id?: unknown;
	if?: unknown;
	uses?: unknown;
	with?: Record<string, unknown>;
};
type Workflow = {
	jobs?: Record<string, { steps?: unknown; outputs?: unknown }>;
};

function loadWorkflow(text?: string): Workflow {
	return yaml.load(
		text ?? readFileSync(resolve(REPO_ROOT, WORKFLOW_PATH), "utf8"),
	) as Workflow;
}

function jobSteps(workflow: Workflow): Step[] {
	const steps = workflow.jobs?.[JOB]?.steps;
	if (!Array.isArray(steps)) throw new Error(`${JOB} has no steps`);
	return steps as Step[];
}

const label = (step: Step, index: number) =>
	String(step.name ?? step.id ?? step.uses ?? `step #${index}`);

/** The status function a step's `if:` must lead with so a failure never skips it. */
const HEADS = ["!cancelled()", "always()"] as const;

// One known-good atom per entry. Literals are quoted tokens the reader can
// compare, never an expression it would have to evaluate.
const ATOMS: {
	re: RegExp;
	check?: (m: RegExpExecArray, c: Context) => boolean;
	guardsSetup?: boolean;
}[] = [
	{ re: /github\.event_name\s*==\s*'[a-z_]+'/y },
	{ re: /github\.ref\s*==\s*'refs\/heads\/[A-Za-z0-9._/-]+'/y },
	{
		re: /steps\.([a-z_]+)\.outputs\.[A-Za-z0-9_-]+\s*(?:==|!=)\s*'[A-Za-z0-9_-]*'/y,
		check: (m, c) => c.outputIds.has(m[1]),
	},
	// `!= 'skipped'` is true for a failed step, so it cannot skip on a failure.
	{
		re: /steps\.([a-z_]+)\.outcome\s*!=\s*'skipped'/y,
		check: (m, c) => c.stepIds.has(m[1]),
		guardsSetup: true,
	},
	// `== 'success'` skips on a failure: admitted only for a setup step (a
	// failed setup should stop the layers) or where the step is the declared
	// save gate.
	{
		re: /steps\.([a-z_]+)\.outcome\s*==\s*'success'/y,
		check: (m, c) => c.successIds.has(m[1]),
		guardsSetup: true,
	},
];

type Context = {
	stepIds: Set<string>;
	successIds: Set<string>;
	outputIds: Set<string>;
	requireSetupGuard?: boolean;
};

/**
 * `null` when the `if:` runs the step after an earlier failure, else why it may
 * not. Admitted: `<head>` or `<head> && <rest>`, `<head>` one of {@link HEADS},
 * `<rest>` built only from {@link ATOMS}, `&&`, `||` and parentheses, with no
 * `||` outside a parenthesis (it would let the rest, not the head, decide).
 */
export function judgeIf(raw: unknown, context: Context): string | null {
	if (raw === undefined) return "has no `if:`, so an earlier failure skips it";
	if (typeof raw !== "string")
		return `has a non-string \`if:\` (${JSON.stringify(raw)})`;
	let expr = raw.trim();
	const wrapped = /^\$\{\{([\s\S]*)\}\}$/.exec(expr);
	if (wrapped) expr = wrapped[1].trim();
	if (expr.includes("${{")) return `\`if: ${raw}\` nests an expression`;
	const head = HEADS.find((h) => expr.startsWith(h));
	if (!head) return `\`if: ${raw}\` does not lead with ${HEADS.join(" or ")}`;
	let rest = expr.slice(head.length).trim();
	if (rest === "") {
		return context.requireSetupGuard
			? `\`if: ${raw}\` has no setup-success or prior-layer-ran guard`
			: null;
	}
	if (!rest.startsWith("&&"))
		return `\`if: ${raw}\` continues with something other than \`&&\``;
	rest = rest.slice(2);

	let depth = 0;
	let position = 0;
	let expectOperand = true;
	let sawOperand = false;
	let sawSetupGuard = false;
	while (position < rest.length) {
		const space = /\s*/y;
		space.lastIndex = position;
		space.exec(rest);
		position = space.lastIndex;
		if (position >= rest.length) break;
		const here = rest.slice(position);
		if (expectOperand && here.startsWith("(")) {
			depth += 1;
			position += 1;
			continue;
		}
		if (!expectOperand && here.startsWith(")")) {
			depth -= 1;
			if (depth < 0)
				return `\`if: ${raw}\` closes a parenthesis it never opened`;
			position += 1;
			continue;
		}
		if (!expectOperand && (here.startsWith("&&") || here.startsWith("||"))) {
			if (here.startsWith("||") && depth === 0)
				return `\`if: ${raw}\` has a top-level \`||\`, so its right side can run the step without ${head}`;
			position += 2;
			expectOperand = true;
			continue;
		}
		if (!expectOperand) return `\`if: ${raw}\` is unrecognized at \`${here}\``;
		let matched = false;
		for (const atom of ATOMS) {
			atom.re.lastIndex = position;
			const m = atom.re.exec(rest);
			if (!m) continue;
			if (atom.check && !atom.check(m, context)) {
				return `\`if: ${raw}\` names \`${m[0]}\`, which no admitted form allows here`;
			}
			if (depth === 0 && atom.guardsSetup) sawSetupGuard = true;
			position = atom.re.lastIndex;
			matched = true;
			break;
		}
		if (!matched) return `\`if: ${raw}\` is unrecognized at \`${here}\``;
		expectOperand = false;
		sawOperand = true;
	}
	if (depth !== 0) return `\`if: ${raw}\` leaves a parenthesis open`;
	if (expectOperand || !sawOperand)
		return `\`if: ${raw}\` ends without a condition after \`&&\``;
	if (context.requireSetupGuard && !sawSetupGuard)
		return `\`if: ${raw}\` has no setup-success or prior-layer-ran guard`;
	return null;
}

/**
 * Every layer-region step whose `if:` lets an earlier failure skip it.
 * The save gate (`mode: save` of the tool-tree cache) is the one step that
 * deliberately requires earlier layers to have succeeded, so a failed install
 * never poisons the week's cache (#4358, #6164 F1; pinned in
 * tool-tree-cache-workflow.test.ts).
 */
export function skippableLayerSteps(workflow: Workflow): string[] {
	const steps = jobSteps(workflow);
	const start = steps.findIndex((s) => s.id === REGION_START_ID);
	if (start < 0) return [`no step with id ${REGION_START_ID}`];
	const setupIds = new Set(
		steps
			.slice(0, start + 1)
			.map((s) => s.id)
			.filter((id): id is string => typeof id === "string"),
	);
	const stepIds = new Set(
		steps.map((s) => s.id).filter((id): id is string => typeof id === "string"),
	);
	const trackedLayerIds = new Set<string>(TRACKED_LAYERS);
	const setupGuardedIds = new Set<string>([
		...TRACKED_LAYERS,
		"lsp_conformance",
	]);
	const problems: string[] = [];
	steps.slice(start + 1).forEach((step, offset) => {
		const isSave =
			step.uses === "./.github/actions/tool-tree-cache" &&
			step.with?.mode === "save";
		const id = typeof step.id === "string" ? step.id : "";
		const verdict = judgeIf(step.if, {
			stepIds,
			successIds: isSave ? stepIds : setupIds,
			outputIds: trackedLayerIds.has(id) ? setupIds : stepIds,
			requireSetupGuard: setupGuardedIds.has(id),
		});
		if (verdict)
			problems.push(`${label(step, start + 1 + offset)}: ${verdict}`);
	});
	return problems;
}

describe("tool-smoke.yml: a layer runs whatever an earlier layer did (#6136)", () => {
	const workflow = loadWorkflow();
	const steps = jobSteps(workflow);
	const region = steps.slice(
		steps.findIndex((s) => s.id === REGION_START_ID) + 1,
	);

	// Recurrence: #6136, a red Tool-layer row skipped 15 later layers for days
	// (the nightly was blind on the handshake, clean gate, matrix, save verdict,
	// format, resolution, cascade and the rest) while the tracker said "skipped".
	it("gives every step after the tool-tree restore an if: that survives an earlier failure", () => {
		assertNonEmptyScan("tool-smoke layer region", region.length, 25);
		expect(skippableLayerSteps(workflow)).toEqual([]);
	});

	it("covers every tracked layer, so the scan is not reading the wrong span", () => {
		const ids = new Set(region.map((s) => s.id));
		for (const id of TRACKED_LAYERS) expect(ids.has(id), id).toBe(true);
	});

	// Recurrence: #6136, the tracker row for a layer is its own outcome. The job
	// output must carry exactly the step's outcome, never a literal or another
	// step's, or the notifier reports a different layer's result.
	it("hands the notifier each tracked layer's own outcome", () => {
		const outputs = (workflow.jobs?.[JOB]?.outputs ?? {}) as Record<
			string,
			unknown
		>;
		for (const id of TRACKED_LAYERS)
			expect(outputs[id], id).toBe(`\${{ steps.${id}.outcome }}`);
	});

	// Recurrence: the gate must fail closed. Each source below is a spelling that
	// either lets an earlier failure skip the step or that the reader cannot
	// resolve to a known-good literal; none may pass.
	describe("judgeIf", () => {
		const context: Context = {
			stepIds: new Set(["tool_tree", "lsp_gate", "lsp_matrix", "docs_diff"]),
			successIds: new Set(["tool_tree"]),
			outputIds: new Set(["tool_tree", "lsp_gate", "lsp_matrix", "docs_diff"]),
		};
		it.each([
			"${{ !cancelled() }}",
			"${{ always() }}",
			"always()",
			"${{ !cancelled() && steps.tool_tree.outcome == 'success' }}",
			"${{ !cancelled() && steps.lsp_matrix.outcome != 'skipped' }}",
			"always() && (steps.docs_diff.outputs.changed == 'true' || steps.lsp_gate.outputs.x == 'y')",
			"${{ !cancelled() && steps.tool_tree.outcome == 'success' && (github.event_name == 'schedule' || github.ref == 'refs/heads/master') }}",
		])("admits %s", (source) => {
			expect(judgeIf(source, context)).toBeNull();
		});

		it.each([
			["no condition", undefined],
			["a boolean", true],
			["the implicit success()", "${{ success() }}"],
			["a literal true", "true"],
			["a failure() form", "${{ failure() }}"],
			["a negated head", "${{ !always() }}"],
			[
				"a layer's success",
				"${{ !cancelled() && steps.lsp_gate.outcome == 'success' }}",
			],
			[
				"a layer's success without a head",
				"${{ steps.lsp_gate.outcome == 'success' }}",
			],
			[
				"an unknown step id",
				"${{ !cancelled() && steps.nope.outcome != 'skipped' }}",
			],
			[
				"a conclusion read",
				"${{ !cancelled() && steps.lsp_gate.conclusion != 'skipped' }}",
			],
			[
				"a computed index",
				"${{ !cancelled() && steps[format('{0}', 'lsp_gate')].outcome != 'skipped' }}",
			],
			["an env read", "${{ !cancelled() && env.GO == 'yes' }}"],
			["a needs read", "${{ !cancelled() && needs.x.result == 'success' }}"],
			[
				"a top-level ||",
				"${{ !cancelled() && github.event_name == 'schedule' || github.ref == 'refs/heads/master' }}",
			],
			[
				"a head joined by ||",
				"${{ !cancelled() || steps.lsp_gate.outcome != 'skipped' }}",
			],
			["a trailing operator", "${{ !cancelled() && }}"],
			[
				"an unclosed parenthesis",
				"${{ !cancelled() && (github.event_name == 'schedule' }}",
			],
			["a nested expression", "${{ !cancelled() && ${{ true }} }}"],
			[
				"a comparison to a computed literal",
				"${{ !cancelled() && github.event_name == format('x') }}",
			],
			["a status function after the head", "${{ !cancelled() && success() }}"],
		])("refuses %s", (_name, source) => {
			expect(judgeIf(source, context), String(source)).toEqual(
				expect.any(String),
			);
		});
	});

	// Mutation of the real document: the reader must name the step it breaks.
	describe("on the loaded workflow", () => {
		const mutate = (name: string, change: (step: Step) => void) => {
			const copy = loadWorkflow();
			const step = jobSteps(copy).find((s) => s.id === name);
			if (!step) throw new Error(`no step ${name}`);
			change(step);
			return skippableLayerSteps(copy);
		};
		it("names a layer whose if: is dropped", () => {
			const found = mutate("lsp_handshake", (s) => {
				s.if = undefined;
			});
			expect(found).toHaveLength(1);
			expect(found[0]).toContain("LSP handshake layer");
		});
		it("names a layer that waits on an earlier layer's success", () => {
			const found = mutate("lsp_gate", (s) => {
				s.if =
					"${{ !cancelled() && steps.lsp_handshake.outcome == 'success' }}";
			});
			expect(found).toHaveLength(1);
			expect(found[0]).toContain("LSP diagnostics clean-gate");
		});
		it("refuses bare !cancelled() or always() on a tracked layer (#6298 F1)", () => {
			for (const bare of ["${{ !cancelled() }}", "${{ always() }}"]) {
				const found = mutate("lsp_budgets", (s) => {
					s.if = bare;
				});
				expect(found).toHaveLength(1);
				expect(found[0]).toContain("LSP production budgets");
			}
		});
		it("refuses steps.<layer>.outputs.* on a tracked layer (#6298 F2)", () => {
			const found = mutate("lsp_gate", (s) => {
				s.if =
					"${{ !cancelled() && steps.tool_tree.outcome == 'success' && steps.lsp_handshake.outputs.ok == 'true' }}";
			});
			expect(found).toHaveLength(1);
			expect(found[0]).toContain("LSP diagnostics clean-gate");
		});
		it("does not grant save-gate privileges to a non-cache step with mode: save (#6298 F2)", () => {
			const found = mutate("lsp_gate", (s) => {
				s.with = { mode: "save" };
				s.if =
					"${{ !cancelled() && steps.lsp_handshake.outcome == 'success' }}";
			});
			expect(found).toHaveLength(1);
			expect(found[0]).toContain("LSP diagnostics clean-gate");
		});
	});
});
