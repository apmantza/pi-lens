// #5062: a pull request a workflow opens with the repository GITHUB_TOKEN starts
// no `pull_request` run, so every required check stays absent until a
// maintainer closes and reopens it (PR #4945, BLOCKED from 2026-10-28; #4338
// and #2801 before it). `workflow_dispatch` is the one event a GITHUB_TOKEN can
// start, so each job that opens a PR dispatches the advisory lint on the branch
// it pushed. It must not dispatch the gate's workflow (#5182): a dispatched run
// is outside the PR's statusCheckRollup, so 15 runs in one week cost about 2,000
// runner minutes and satisfied no required check (#5623, #5629). Closing and
// reopening the PR starts the real run. This census fails closed on that
// mechanism: a job that shows ANY sign of opening a PR must carry it, or be
// registered below as a non-opener with its reason. A new opener cannot slip
// through by spelling its PR creation in a form this file does not know,
// because the signals include the permission an opener needs.
import { readdirSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import {
	effectivePermissions,
	workflowDocument,
	workflowTriggers,
} from "../../scripts/dispatch-safety.mjs";
import { BRANCH_PROTECTION_CONTEXTS } from "../../scripts/lib/ci-checks.mjs";
import { assertNonEmptyScan, auditRegistry } from "../support/sweep-kit.js";
import { TREE_WALK_TIMEOUT_MS } from "../support/test-timeout-scale.js";

const ROOT = resolve(import.meta.dirname, "../..");
const WORKFLOWS = resolve(ROOT, ".github/workflows");

type Step = {
	id?: unknown;
	name?: unknown;
	if?: unknown;
	run?: unknown;
	uses?: unknown;
	with?: Record<string, unknown>;
	env?: Record<string, unknown>;
	"continue-on-error"?: unknown;
};
type Job = {
	name?: string;
	permissions?: unknown;
	uses?: unknown;
	"continue-on-error"?: unknown;
	steps?: Step[];
};
type Workflow = {
	on?: unknown;
	permissions?: unknown;
	jobs?: Record<string, Job>;
};

const load = (source: string) => workflowDocument(source) as Workflow;

function workflowFiles(): { file: string; source: string }[] {
	const files = readdirSync(WORKFLOWS)
		.filter((name) => /\.ya?ml$/.test(name))
		.sort()
		.map((name) => ({
			file: name,
			source: readFileSync(resolve(WORKFLOWS, name), "utf8"),
		}));
	assertNonEmptyScan(
		"workflow files walked for bot-PR CI start",
		files.length,
		10,
	);
	return files;
}

const DISPATCH_TARGETS = ["lint.yml"];

// The workflows a dispatch pays for and gets nothing from: each produces a
// required check, and branch protection ignores a dispatched row.
function requiredProducers(
	files: { file: string; source: string }[],
): string[] {
	return files
		.filter(({ source }) =>
			Object.entries(load(source).jobs ?? {}).some(([id, job]) =>
				BRANCH_PROTECTION_CONTEXTS.includes(job.name ?? id),
			),
		)
		.map(({ file }) => file);
}

// ── opener signals ──────────────────────────────────────────────────────────

const text = (value: unknown): string =>
	typeof value === "string" ? value : "";

// A comment line is not a command. Whole-line comments only: the mechanism
// below is matched against whole lines, so a trailing comment fails it.
function commandLines(run: unknown): string[] {
	return text(run)
		.split("\n")
		.map((line) => line.trim())
		.filter((line) => line !== "" && !line.startsWith("#"));
}

const PR_WORDS = /\bpr\s+create\b|\/pulls\b|pulls\.create|createPullRequest/;

function stepStrings(step: Step): string[] {
	return [
		...commandLines(step.run),
		...Object.values(step.with ?? {}).map(text),
	];
}

// The signs a job might open a PR. Deliberately wider than "calls
// create-pull-request": the write permission and the App token are what ANY
// opener needs, whatever it calls.
function openerSignals(workflow: Workflow, job: Job): string[] {
	const signals: string[] = [];
	const permissions = effectivePermissions(
		workflow.permissions,
		job.permissions,
	) as Record<string, string>;
	if (permissions["pull-requests"] === "write")
		signals.push("pull-requests: write");
	if (typeof job.uses === "string") signals.push("job-level uses");
	for (const step of job.steps ?? []) {
		const uses = text(step.uses).split("@")[0].toLowerCase();
		if (uses.endsWith("/create-pull-request"))
			signals.push("create-pull-request");
		if (uses.endsWith("/create-github-app-token"))
			signals.push("create-github-app-token");
		if (stepStrings(step).some((line) => PR_WORDS.test(line)))
			signals.push("a PR-creating command");
	}
	return [...new Set(signals)];
}

// ── the mechanism ───────────────────────────────────────────────────────────

const OPERATION = (id: string) => `steps.${id}.outputs.pull-request-operation`;
// The `if:` forms that admit the dispatch, one status prefix per opener,
// derived from the steps after the opener (#5062 r3; the state table is in
// PR #5066's body). The dispatch fires when the PR was just created or
// updated. A non-dispatch step after the opener may be a failsafe for its PR
// (the auto-merge disarm): its failure must withhold CI, so the dispatch keeps
// GitHub's implicit `success()`. Any step this file does not classify as a
// dispatch or a PR opener counts, so an unknown step forces that form. Only
// when nothing but dispatch steps and other PR openers follows does the
// dispatch run under `!cancelled()`, so one failed dispatch does not skip the
// next (#5062 r2 F2). A PR opener guards its own PR, not this one, so it is no
// failsafe here (#5951 r5). The second body is the
// docs-refresh PR, which skips the dispatch when the App token opened the PR
// (CI already started, #4512). That form is admitted only for an opener whose
// token is the App token (`opensWithAppToken`, #5062 r4).
function admittedIfs(
	id: string,
	onlyDispatchesFollow: boolean,
	appTokenOpener: boolean,
): string[] {
	const fired = `(${OPERATION(id)} == 'created' || ${OPERATION(id)} == 'updated')`;
	const status = onlyDispatchesFollow ? "!cancelled() && " : "";
	return [
		`\${{ ${status}${fired} }}`,
		...(appTokenOpener
			? [`\${{ ${status}${fired} && steps.app_token.outputs.token == '' }}`]
			: []),
	];
}

// The docs-refresh opener's token: the App token when it was minted, else the
// repository token. Only an opener that carries this exact token may skip its
// dispatch on the App token. An opener on GITHUB_TOKEN, or on any other token,
// opened its PR without the checks and must dispatch (#5062 r4, Greptile P2).
const APP_TOKEN_OPENER =
	"${{ steps.app_token.outputs.token || secrets.GITHUB_TOKEN }}";
const opensWithAppToken = (step: Step): boolean =>
	text(step.with?.token).replace(/\s+/g, " ").trim() === APP_TOKEN_OPENER;

// A dispatch step's whole run, nothing else: `set -euo pipefail`, then one
// whole-line `gh workflow run` per derived target, in order, on one opener's
// literal branch. A step with any other line (a third workflow, a failsafe,
// `|| true`, `exit 0`, `set +e`, a variable branch) is not a dispatch step, so
// it cannot carry an opener's dispatch or sit among the dispatches (#5062 r2
// verify: any `gh workflow run` line used to make a step one).
const dispatchRun = (targets: string[], branch: string) => [
	"set -euo pipefail",
	...targets.map((target) => `gh workflow run ${target} --ref ${branch}`),
];

function dispatchBranch(
	step: Step,
	targets: string[],
	branches: string[],
): string | undefined {
	const lines = JSON.stringify(commandLines(step.run));
	return branches.find(
		(branch) => lines === JSON.stringify(dispatchRun(targets, branch)),
	);
}

const literalBranch = (step: Step): string => {
	const branch = text(step.with?.branch);
	return branch.includes("${{") ? "" : branch;
};

function dispatchProblems(
	workflow: Workflow,
	job: Job,
	targets: string[],
	targetsDispatchable: Record<string, boolean>,
	producers: string[],
): string[] {
	const problems: string[] = [];
	const steps = job.steps ?? [];
	for (const producer of producers)
		if (
			steps.some((step) =>
				stepStrings(step).some((line) => line.includes(producer)),
			)
		)
			problems.push(`names ${producer}, whose dispatched run no PR reads`);
	const openers = steps.filter((step) =>
		text(step.uses).toLowerCase().includes("/create-pull-request@"),
	);
	if (openers.length === 0) return ["no create-pull-request step to bind to"];
	const permissions = effectivePermissions(
		workflow.permissions,
		job.permissions,
	) as Record<string, string>;
	if (permissions.actions !== "write") problems.push("lacks actions: write");
	if (job["continue-on-error"] !== undefined)
		problems.push("job continue-on-error");
	for (const target of targets)
		if (!targetsDispatchable[target])
			problems.push(`${target} has no workflow_dispatch trigger`);
	const branches = openers.map(literalBranch).filter(Boolean);
	const branchOf = (step: Step) => dispatchBranch(step, targets, branches);
	const isDispatchStep = (step: Step) => branchOf(step) !== undefined;
	// Position (#5062 r2 F2): the dispatch steps close the job. A hard-failing
	// dispatch placed before the disarm failsafe or the promotion PR step skips
	// them (each runs under an implicit `success()`). One placed before its
	// opener reads an empty `pull-request-operation` and never fires: the opener
	// is never a dispatch step, so this loop refuses it too.
	const dispatchAt = steps.findIndex(isDispatchStep);
	if (dispatchAt >= 0) {
		for (const [index, step] of steps.entries())
			if (index > dispatchAt && !isDispatchStep(step))
				problems.push(
					`step ${JSON.stringify(text(step.name) || index)} runs after the first CI dispatch`,
				);
	}
	for (const opener of openers) {
		const id = text(opener.id);
		const branch = literalBranch(opener);
		if (id === "" || branch === "") {
			problems.push(
				"a create-pull-request step needs an id and a literal branch",
			);
			continue;
		}
		const expected = dispatchRun(targets, branch).join("; ");
		const carrying = steps.filter((step) => branchOf(step) === branch);
		if (carrying.length === 0) {
			problems.push(`no step runs exactly \`${expected}\``);
			continue;
		}
		const onlyDispatchesFollow = steps
			.slice(steps.indexOf(opener) + 1)
			.every((step) => isDispatchStep(step) || openers.includes(step));
		const appTokenOpener = opensWithAppToken(opener);
		for (const step of carrying) {
			if (step["continue-on-error"] !== undefined)
				problems.push(`the ${branch} dispatch is continue-on-error`);
			if (
				typeof step.if !== "string" ||
				!admittedIfs(id, onlyDispatchesFollow, appTokenOpener).includes(
					step.if.replace(/\s+/g, " ").trim(),
				)
			)
				problems.push(
					`the ${branch} dispatch has an unadmitted if (expected ${onlyDispatchesFollow ? "!cancelled()" : "the implicit success(): a non-dispatch step follows its opener"})`,
				);
			if (step.env?.GH_TOKEN !== "${{ secrets.GITHUB_TOKEN }}")
				problems.push(
					`the ${branch} dispatch does not use the repository token`,
				);
		}
	}
	return problems;
}

type Finding = { key: string; detail: string };

export function botPrFindings(
	files: { file: string; source: string }[],
): Finding[] {
	const targets = DISPATCH_TARGETS;
	const producers = requiredProducers(files);
	const targetsDispatchable = Object.fromEntries(
		files
			.filter(({ file }) => targets.includes(file))
			.map(({ file, source }) => [
				file,
				workflowTriggers(load(source).on).includes("workflow_dispatch"),
			]),
	);
	const findings: Finding[] = [];
	for (const { file, source } of files) {
		const workflow = load(source);
		for (const [name, job] of Object.entries(workflow.jobs ?? {})) {
			const signals = openerSignals(workflow, job ?? {});
			if (signals.length === 0) continue;
			const problems = dispatchProblems(
				workflow,
				job ?? {},
				targets,
				targetsDispatchable,
				producers,
			);
			if (problems.length > 0)
				findings.push({
					key: `${file}:${name}`,
					detail: `(${signals.join(", ")}): ${problems.join("; ")}`,
				});
		}
	}
	return findings;
}

// Jobs that carry an opener signal and open no PR. Each reason names what the
// job does instead. An entry that stops being flagged reds as stale.
const NON_OPENERS: Record<string, string> = {
	"ci-verdict-labels.yml:clear-stale-verdict-labels":
		"edits labels on an existing PR; `gh pr edit` needs pull-requests: write",
	"ci-infra-kill-rerun.yml:classify":
		"comments on an existing PR with the classifier verdict; opens none",
	"ci-infra-kill-rerun.yml:finalize-rerun":
		"updates labels and comments on an existing PR; opens none",
	"close-keyword-verification.yml:verify":
		"comments on a merged PR when a closing keyword did not close its issue",
	"install-smoke.yml:install-cells":
		"calls install-cells.yml, whose jobs clone, install and probe with contents: read; opens none",
	"install-smoke.yml:macos-nightly":
		"calls ci.yml for its macOS install leg with read-only permissions (#3801); opens none",
	"release.yml:install-cells":
		"calls install-cells.yml, whose jobs clone, install and probe with contents: read; opens none",
	"release.yml:install-matrix":
		"calls install-matrix.yml, whose jobs pack, install and probe with read scopes; opens none",
	"greetings.yml:greeting":
		"posts a first-contribution comment on a PR or issue someone else opened",
	"stale.yml:stale":
		"labels and closes stale PRs and issues through actions/stale; opens none",
};

describe("bot-opened PRs start the advisory lint and no unread full suite (#5062, #5182)", () => {
	it(
		"every PR-opening job dispatches lint.yml, and only that, on its branch",
		() => {
			const files = workflowFiles();
			const findings = botPrFindings(files);
			const signalled = files.flatMap(({ source }) => {
				const workflow = load(source);
				return Object.entries(workflow.jobs ?? {}).filter(
					([, job]) => openerSignals(workflow, job ?? {}).length > 0,
				);
			});
			const audit = auditRegistry({
				sweepName: "PR-opening jobs without the CI-start dispatch",
				flagged: findings,
				registered: [],
				exemptions: NON_OPENERS,
				minReasonLength: 30,
				minFlagged: Object.keys(NON_OPENERS).length,
				scannedCount: signalled.length,
				minScanned: 5,
				remediation:
					"dispatch lint.yml on the branch (docs/ci-bot-pr-checks.md) or register the job as a non-opener with its reason",
			});
			expect(audit.problems).toEqual([]);
		},
		TREE_WALK_TIMEOUT_MS,
	);

	it("finds the gate's workflow by check name, not by file name", () => {
		expect(requiredProducers(workflowFiles())).toEqual(["ci.yml"]);
		expect(requiredProducers([{ file: "other.yml", source: CI }])).toEqual([
			"other.yml",
		]);
	});

	it("finds tool-smoke.yml's PR-opening job and passes it", () => {
		const files = workflowFiles();
		const workflow = load(
			files.find(({ file }) => file === "tool-smoke.yml")?.source ?? "",
		);
		expect(
			openerSignals(workflow, workflow.jobs?.["tool-smoke-prs"] ?? {}),
		).toEqual(
			expect.arrayContaining([
				"pull-requests: write",
				"create-pull-request",
				"create-github-app-token",
			]),
		);
		expect(
			botPrFindings(files).filter(({ key }) =>
				key.startsWith("tool-smoke.yml"),
			),
		).toEqual([]);
	});

	// ── the detector, on planted workflows ────────────────────────────────────

	const CI = "on:\n  workflow_dispatch:\njobs:\n  gate:\n    name: CI gate\n";
	const LINT = "on:\n  workflow_dispatch:\njobs: {}\n";
	const FIRED =
		"steps.pr.outputs.pull-request-operation == 'created' || steps.pr.outputs.pull-request-operation == 'updated'";
	const CANCEL_IF = `\${{ !cancelled() && (${FIRED}) }}`;
	const PLAIN_IF = `\${{ (${FIRED}) }}`;
	const dispatchStep = (
		branch = "bot/x",
		ifExpr = CANCEL_IF,
		lines = [`gh workflow run lint.yml --ref ${branch}`],
	) =>
		[
			"      - name: Start CI",
			`        if: ${ifExpr}`,
			"        env:",
			"          GH_TOKEN: ${{ secrets.GITHUB_TOKEN }}",
			"        run: |",
			"          set -euo pipefail",
			...lines.map((line) => `          ${line}`),
		].join("\n");
	const DISARM = "      - name: Disarm\n        run: echo disarm";
	const TARGET_LINES = ["gh workflow run lint.yml --ref bot/x"];
	const FULL_SUITE = "gh workflow run ci.yml --ref bot/x";
	const opener = (steps: string, permissions = "actions: write") =>
		[
			"on:\n  schedule:\n    - cron: '0 6 * * *'\njobs:",
			"  open:",
			"    runs-on: ubuntu-latest",
			"    permissions:",
			`      ${permissions}`,
			"      pull-requests: write",
			"    steps:",
			"      - id: pr",
			"        uses: peter-evans/create-pull-request@abc",
			"        with:",
			"          branch: bot/x",
			steps,
		].join("\n");
	// The docs-refresh opener (#4512) mints the App token and falls back to the
	// repository token; its dispatch skips when the App token opened the PR.
	const APP_TOKEN_STEP =
		"      - id: app_token\n        uses: actions/create-github-app-token@abc";
	const SKIP_IF = `\${{ (${FIRED}) && steps.app_token.outputs.token == '' }}`;
	const withToken = (token: string, steps: string) =>
		opener(steps).replace(
			"          branch: bot/x",
			`          branch: bot/x\n          token: ${token}`,
		);
	const both = dispatchStep();
	const run = (opening: string) =>
		botPrFindings([
			{ file: "ci.yml", source: CI },
			{ file: "lint.yml", source: LINT },
			{ file: "open.yml", source: opening },
		]).map(({ detail }) => detail);

	// Recurrence: #5951 r5 (Greptile P1). The runner-drift opener sits before the
	// promotion opener, and the promotion opener is another PR's opener, not a
	// failsafe for the drift PR. Read as a failsafe, it kept the drift dispatch
	// on the implicit `success()`, so an unrelated dispatch failure skipped the
	// drift checks. The block below is an opener, its own dispatch, then the
	// drift dispatch: only the drift dispatch's `if:` varies.
	// The other opener's dispatch names its own step output, as the real job does.
	const OTHER_CANCEL_IF =
		"${{ !cancelled() && (steps.other.outputs.pull-request-operation == 'created' || steps.other.outputs.pull-request-operation == 'updated') }}";
	const OTHER_PR_BLOCK = (driftIf: string) =>
		[
			"      - id: other\n        uses: peter-evans/create-pull-request@abc\n        with:\n          branch: bot/y",
			dispatchStep("bot/y", OTHER_CANCEL_IF),
			dispatchStep("bot/x", driftIf),
		].join("\n");

	it("admits !cancelled() when another PR's opener and dispatches follow", () => {
		expect(run(opener(OTHER_PR_BLOCK(CANCEL_IF)))).toEqual([]);
	});

	it("refuses the plain form when another PR's opener and dispatches follow", () => {
		expect(run(opener(OTHER_PR_BLOCK(PLAIN_IF)))).toEqual([
			"(pull-requests: write, create-pull-request): the bot/x dispatch has an unadmitted if (expected !cancelled())",
		]);
	});

	it("admits the opener that dispatches every target on its branch", () => {
		expect(run(opener(both))).toEqual([]);
	});

	it("admits the implicit success() when a failsafe step follows the opener", () => {
		// The docs-refresh shape (#5062 r3 F5): a failed disarm withholds CI.
		expect(
			run(opener(`${DISARM}\n${dispatchStep("bot/x", PLAIN_IF)}`)),
		).toEqual([]);
	});

	it("admits the App-token skip on the opener that uses the App token", () => {
		// Recurrence: #5062 r4 (Greptile P2). The docs-refresh shape: the dispatch
		// skips only when the App token opened the PR, and its token input is that
		// token.
		expect(
			run(
				withToken(
					"${{ steps.app_token.outputs.token || secrets.GITHUB_TOKEN }}",
					`${APP_TOKEN_STEP}\n${dispatchStep("bot/x", SKIP_IF)}`,
				),
			),
		).toEqual([]);
	});

	it.each([
		["no dispatch at all", opener("      - run: echo hi")],
		// Recurrence: #5182, the full suite on a bot branch that no PR reads.
		[
			"the full suite beside lint",
			opener(dispatchStep("bot/x", CANCEL_IF, [FULL_SUITE, ...TARGET_LINES])),
		],
		[
			"the full suite in place of lint",
			opener(dispatchStep("bot/x", CANCEL_IF, [FULL_SUITE])),
		],
		["another branch", opener(dispatchStep("bot/y"))],
		["no actions: write", opener(both, "contents: write")],
		[
			"a swallowed failure",
			opener(both.replaceAll("--ref bot/x", "--ref bot/x || true")),
		],
		[
			"an indirect branch",
			opener(
				both
					.replaceAll("--ref bot/x", '--ref "$BR"')
					.replace(
						"          set -euo",
						"          BR=bot/x\n          set -euo",
					),
			),
		],
		[
			"an echoed command",
			opener(both.replaceAll("gh workflow run", "echo gh workflow run")),
		],
		// Planted spellings the author did not design the detector around: an
		// indirect call, a value reached through another binding, an alias.
		[
			"an indirect REST dispatch",
			opener(
				"      - env:\n          GH_TOKEN: ${{ secrets.GITHUB_TOKEN }}\n        run: |\n          set -euo pipefail\n          gh api repos/o/r/actions/workflows/ci.yml/dispatches -f ref=bot/x\n          gh api repos/o/r/actions/workflows/lint.yml/dispatches -f ref=bot/x",
			),
		],
		[
			"a branch reached through an env binding",
			opener(
				both
					.replaceAll("--ref bot/x", '--ref "$BR"')
					.replaceAll("        env:", "        env:\n          BR: bot/x"),
			),
		],
		[
			"a command reached through xargs",
			opener(
				both.replaceAll(
					/gh workflow run (\S+) --ref bot\/x/g,
					"echo $1 | xargs -I{} gh workflow run {} --ref bot/x",
				),
			),
		],
		[
			"a command behind a shell variable alias",
			opener(
				both
					.replaceAll("gh workflow run", "$GH workflow run")
					.replace("          set -euo", "          GH=gh\n          set -euo"),
			),
		],
		[
			"a continue-on-error step",
			opener(
				both.replaceAll(
					"        env:",
					"        continue-on-error: true\n        env:",
				),
			),
		],
		["a dead if", opener(both.replaceAll(`if: ${CANCEL_IF}`, "if: false"))],
		[
			"a widened if",
			opener(both.replaceAll("== 'updated')", "== 'updated' || always())")),
		],
		[
			"a dispatch without !cancelled()",
			opener(both.replaceAll(CANCEL_IF, FIRED)),
		],
		// Recurrence: #5062 r2 F2, the docs-refresh dispatch sat before the
		// disarm failsafe and the promotion PR step; a failed `gh workflow run`
		// skipped both. Any step after the first dispatch is refused.
		[
			"a failsafe step after the dispatch",
			opener(`${both}\n      - name: Disarm\n        run: echo disarm`),
		],
		// Recurrence: #5062 r2 F2. A plain-form dispatch before a failsafe is
		// the form the `if` rule admits for that position, so only the position
		// rule refuses it: a failed dispatch there skipped the disarm.
		[
			"a plain-form dispatch before a failsafe step",
			opener(`${dispatchStep("bot/x", PLAIN_IF)}\n${DISARM}`),
		],
		// Recurrence: #5062 r4 (Greptile P2). The skip is for the App-token opener
		// only: an opener on the repository token that skips the dispatch on the
		// App token's absence never starts CI.
		[
			"a skip that the opener's token does not earn: no token input",
			opener(`${APP_TOKEN_STEP}\n${dispatchStep("bot/x", SKIP_IF)}`),
		],
		[
			"a skip that the opener's token does not earn: the repository token",
			withToken(
				"${{ secrets.GITHUB_TOKEN }}",
				`${APP_TOKEN_STEP}\n${dispatchStep("bot/x", SKIP_IF)}`,
			),
		],
		// Recurrence: #5062 r5 F10. A loosened check that only looks for
		// `app_token` would admit a fallback to a personal token.
		[
			"a skip that the opener's token does not earn: a personal-token fallback",
			withToken(
				"${{ steps.app_token.outputs.token || secrets.BOT_PAT }}",
				`${APP_TOKEN_STEP}\n${dispatchStep("bot/x", SKIP_IF)}`,
			),
		],
		[
			"a dispatch step before the create-pull-request step",
			opener(both).replace(
				"      - id: pr\n        uses: peter-evans/create-pull-request@abc\n        with:\n          branch: bot/x\n",
				`${both}\n      - id: pr\n        uses: peter-evans/create-pull-request@abc\n        with:\n          branch: bot/x\n`,
			),
		],
		// Recurrence: #5062 r3 F5. `!cancelled()` on the docs-refresh dispatch
		// started CI after a failed auto-merge disarm, and the armed merge then
		// carried the refresh's flips to master. A step between the opener and
		// its dispatch may be that failsafe, so the dispatch keeps the implicit
		// `success()`.
		["!cancelled() after a failsafe step", opener(`${DISARM}\n${both}`)],
		[
			"an explicit success() after a failsafe step",
			opener(
				`${DISARM}\n${dispatchStep("bot/x", `\${{ success() && (${FIRED}) }}`)}`,
			),
		],
		[
			"always() after a failsafe step",
			opener(
				`${DISARM}\n${dispatchStep("bot/x", `\${{ always() && (${FIRED}) }}`)}`,
			),
		],
		// Recurrence: #5062 r2 F2. With only dispatches after the opener, the
		// plain form lets one failed dispatch skip the next.
		[
			"the plain form with only dispatch steps after the opener",
			opener(dispatchStep("bot/x", PLAIN_IF)),
		],
		// Recurrence: #5062 r2 verify. Any `gh workflow run` line made a step a
		// dispatch step, so a third workflow or a failsafe behind one passed.
		[
			"a trailing dispatch of a third workflow",
			opener(
				`${both}\n${dispatchStep("bot/x", CANCEL_IF, ["gh workflow run release.yml --ref master"])}`,
			),
		],
		[
			"a failsafe line held by a decoy dispatch step",
			opener(
				`${both}\n${dispatchStep("bot/x", CANCEL_IF, ["gh workflow run other.yml --ref bot/x", "gh pr merge 1 --disable-auto"])}`,
			),
		],
		// Planted against the position rule: an alias (a failsafe dressed as a
		// dispatch step), an indirect call (a failsafe behind a local action)
		// and a value reached through another binding (another step's output).
		[
			"a failsafe dressed as a dispatch step before !cancelled()",
			opener(
				`${dispatchStep("bot/x", CANCEL_IF, [...TARGET_LINES, "gh pr merge 1 --disable-auto"])}\n${both}`,
			),
		],
		[
			"a failsafe behind a local action before !cancelled()",
			opener(`      - uses: ./.github/actions/disarm\n${both}`),
		],
		[
			"an operation read through another step's output",
			opener(
				dispatchStep(
					"bot/x",
					"${{ !cancelled() && steps.alias.outputs.op == 'created' }}",
				),
			),
		],
		[
			"a personal token",
			opener(both.replaceAll("secrets.GITHUB_TOKEN", "secrets.BOT_PAT")),
		],
		[
			"a dispatch only in a comment",
			opener(
				"      - run: |\n          # gh workflow run ci.yml --ref bot/x\n          # gh workflow run lint.yml --ref bot/x\n          true",
			),
		],
		[
			"a dispatch step in another job",
			`${opener("      - run: echo hi")}\n  other:\n    runs-on: ubuntu-latest\n    permissions:\n      actions: write\n    steps:\n${both}\n`,
		],
	])("refuses an opener with %s", (_name, source) => {
		expect(run(source).length).toBeGreaterThan(0);
	});

	it("refuses a branch it cannot read", () => {
		expect(
			run(
				opener(both).replace(
					"branch: bot/x",
					"branch: bot/${{ github.run_id }}",
				),
			),
		).toEqual([expect.stringContaining("literal branch")]);
	});

	it("flags a PR opener spelled without create-pull-request", () => {
		// Recurrence: #5062's census must not depend on the opener calling the
		// action it knows. `gh pr create` under pull-requests: write is flagged.
		const source = [
			"on:\n  schedule:\n    - cron: '0 6 * * *'\njobs:",
			"  open:",
			"    permissions:\n      pull-requests: write",
			"    steps:\n      - run: gh pr create --fill",
		].join("\n");
		expect(run(source)).toEqual([
			expect.stringContaining("no create-pull-request step"),
		]);
	});

	it("flags a PR opener that holds only the App token", () => {
		const source = [
			"on:\n  schedule:\n    - cron: '0 6 * * *'\njobs:",
			"  open:",
			"    permissions:\n      contents: read",
			"    steps:\n      - uses: actions/create-github-app-token@abc",
		].join("\n");
		expect(run(source)).toHaveLength(1);
	});

	it("does not flag a job with no opener signal", () => {
		expect(
			run("on: push\njobs:\n  t:\n    steps:\n      - run: echo hi\n"),
		).toEqual([]);
	});

	it("refuses a full-suite dispatch in a step of its own before lint", () => {
		// The failsafe position admits any step between the opener and the lint
		// dispatch, so only the producer rule sees this one.
		const hidden = `      - run: ${FULL_SUITE}\n${dispatchStep("bot/x", PLAIN_IF)}`;
		expect(run(opener(hidden))).toEqual([
			expect.stringContaining("names ci.yml, whose dispatched run no PR reads"),
		]);
	});

	it("flags a dispatched workflow with no workflow_dispatch trigger", () => {
		// Recurrence: a target without the trigger makes `gh workflow run` fail
		// at 06:00 UTC with the PR already open and no checks.
		const findings = botPrFindings([
			{ file: "ci.yml", source: CI },
			{ file: "lint.yml", source: LINT.replace("workflow_dispatch", "push") },
			{ file: "open.yml", source: opener(both) },
		]).map(({ detail }) => detail);
		expect(findings).toEqual([
			expect.stringContaining("lint.yml has no workflow_dispatch trigger"),
		]);
	});
});
