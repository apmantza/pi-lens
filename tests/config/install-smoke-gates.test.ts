// Pins install-smoke.yml's job-level `if:` event gates (#2613 review T1).
// #5505: the latest-host drift lane has its own workflow. The range check
// stays on pull requests.
//
// #3043: `pi-load` LEFT this table. It used to carry a
// `!= 'pull_request'` gate, which is why #3033 could edit its pnpm-global
// arm and ship a break no PR-eligible lane could execute -- six matrix cells
// then failed on every master push for a day. Its gating moved into an
// event-dependent matrix (one ubuntu x pnpm-global cell on pull_request, the
// full 2x4 otherwise); the block at the bottom of this file evaluates that
// real expression per event.
//
// 2026-09-15 retro F2: `smoke` (deleted by #6481) and `mise-repro` left this table the same way
// and for the same reason -- #3049's own round-2 review named mise-repro as
// the next member of #3043's class ("moving its `export PATH=` line below
// the `pnpm config set` line would have reached master unseen"). Their
// per-event matrices are evaluated at the bottom of this file beside
// pi-load's, and the general rule they now satisfy is swept over every
// workflow by tests/config/workflow-pull-request-reachability.test.ts.
//
// Same technique as tests/config/ci-infra-kill-rerun-gate.test.ts (#2668
// review F3): load the REAL workflow via yaml.load, then evaluate the
// LOADED `if:` string (never a hand-copied restatement of it) against a
// synthetic `github.event_name` via `new Function` — GitHub Actions
// expression syntax and JS agree exactly on this subset (dotted paths, `==`,
// `!=`, `&&`, `||`, quoted string literals).
//
// Before this file existed, dropping all three `!= 'pull_request'` gates
// AND the schedule gate stayed 27/27 green (no test in the repo evaluated
// any of these `if:` strings) — proven below by deleting one gate.
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import yaml from "../../clients/deps/js-yaml.js";

const REPO_ROOT = resolve(import.meta.dirname, "../..");
const WORKFLOW_PATH = ".github/workflows/install-smoke.yml";
const NIGHTLY_PATH = ".github/workflows/strict-install.yml";

type Step = { name?: unknown; run?: unknown };
type Job = { if?: unknown; steps?: unknown };
type Workflow = { on?: unknown; env?: unknown; jobs?: Record<string, Job> };
const nightlySource = readFileSync(resolve(REPO_ROOT, NIGHTLY_PATH), "utf8");

function loadWorkflow(source?: string): Workflow {
	const text =
		source ?? readFileSync(resolve(REPO_ROOT, WORKFLOW_PATH), "utf8");
	return yaml.load(text) as Workflow;
}

function readJobIf(workflow: Workflow, jobName: string): string {
	const ifExpr = workflow.jobs?.[jobName]?.if;
	if (typeof ifExpr !== "string") {
		throw new Error(
			`${WORKFLOW_PATH}: jobs.${jobName}.if is not a string (got ${typeof ifExpr})`,
		);
	}
	return ifExpr;
}

function readStepRun(
	workflow: Workflow,
	jobName: string,
	stepNameSubstring: string,
): string {
	const steps = workflow.jobs?.[jobName]?.steps;
	const step = Array.isArray(steps)
		? (steps as Step[]).find(
				(s) => typeof s.name === "string" && s.name.includes(stepNameSubstring),
			)
		: undefined;
	if (typeof step?.run !== "string") {
		throw new Error(
			`${WORKFLOW_PATH}: jobs.${jobName} has no step named like "${stepNameSubstring}" with a run: string`,
		);
	}
	return step.run;
}

// `scope` is the #4291 deep-smoke verdict (`needs.scope.outputs.smoke`); a
// gate that does not read it ignores the argument.
function evaluateIf(expr: string, eventName: string, scope = "true"): boolean {
	const substituted = expr
		.split("needs.scope.outputs.smoke")
		.join(JSON.stringify(scope))
		.split("github.event_name")
		.join(JSON.stringify(eventName));
	if (substituted.includes("github.")) {
		throw new Error(
			`unsubstituted github.* reference survived evaluation: ${substituted} (this table only understands github.event_name)`,
		);
	}
	// `new Function` on a string built entirely from this repo's own workflow
	// file plus a JSON-literal test fixture, never external/untrusted input.
	const fn = new Function(`"use strict"; return (${substituted});`);
	return Boolean(fn());
}

const EVENTS = [
	"pull_request",
	"push",
	"schedule",
	"workflow_dispatch",
] as const;

// [jobName, expected-eligible-events]
const GATES: Array<[string, readonly string[]]> = [
	["host-latest-smoke", ["schedule", "workflow_dispatch"]],
];

describe("install-smoke.yml job event gates (#2613 review T1)", () => {
	const workflow = loadWorkflow();
	const nightly = loadWorkflow(nightlySource);

	// #5505: a skipped job in the PR workflow still adds a check row.
	it("keeps both latest-host jobs off PRs without dropping the range check", () => {
		expect(GATES.map(([name]) => name)).toEqual(["host-latest-smoke"]);
		expect(workflow.jobs).toHaveProperty("host-range-smoke");
		expect(workflow.jobs).not.toHaveProperty("host-latest-smoke");
		expect(workflow.jobs).not.toHaveProperty("host-latest-notify");
		expect(nightly.on).toEqual({
			push: { branches: ["master"] },
			schedule: [{ cron: "0 6 * * *" }],
			workflow_dispatch: null,
		});
	});

	it.each(["host-range-smoke", "mise-repro"])(
		"%s deliberately carries no event gate (its matrix is the whole gate)",
		(jobName) => {
			expect(workflow.jobs?.[jobName]?.if).toBeUndefined();
		},
	);

	for (const [jobName, eligibleEvents] of GATES) {
		describe(`jobs.${jobName}.if`, () => {
			for (const event of EVENTS) {
				const expected = eligibleEvents.includes(event);
				it(`${expected ? "runs" : "skips"} on ${event}`, () => {
					expect(evaluateIf(readJobIf(nightly, jobName), event)).toBe(expected);
				});
			}
		});
	}

	// Mutation-proof: before this file existed, no test evaluated these `if:`
	// strings at all, so deleting a gate was invisible (27/27 stayed green).
	// Demonstrate the table catches it for each of the four gates.
	for (const [jobName] of GATES) {
		it(`mutation-proof: deleting jobs.${jobName}.if reds this table (job becomes unconditionally eligible)`, () => {
			const lines = nightlySource.split("\n");
			// Locate THIS job's own top-level key line ("  <jobName>:", exactly
			// two leading spaces so a same-named step/matrix key nested deeper
			// never matches), then remove the first "if:" line found before the
			// next top-level job key -- several of these jobs share the exact
			// same `if:` text, so a plain string .replace() would always hit
			// the FIRST job carrying that text regardless of which job this
			// iteration targets (caught by this test itself: with a naive
			// global replace, the pi-load/mise-repro cases redded against the
			// WRONG job -- smoke's -- having already lost its gate).
			const jobKeyPattern = new RegExp(`^ {2}${jobName}:\\s*$`);
			const startIdx = lines.findIndex((line) => jobKeyPattern.test(line));
			expect(
				startIdx,
				`job key line for ${jobName} not found`,
			).toBeGreaterThanOrEqual(0);
			let ifLineIdx = -1;
			for (let i = startIdx + 1; i < lines.length; i++) {
				if (/^ {2}\S.*:\s*$/.test(lines[i])) break; // next top-level job key
				if (/^\s*if:\s/.test(lines[i])) {
					ifLineIdx = i;
					break;
				}
			}
			expect(
				ifLineIdx,
				`no if: line found under jobs.${jobName}`,
			).toBeGreaterThanOrEqual(0);

			const mutatedLines = [...lines];
			mutatedLines.splice(ifLineIdx, 1);
			const mutatedSource = mutatedLines.join("\n");
			expect(mutatedSource).not.toBe(nightlySource);

			const mutatedWorkflow = loadWorkflow(mutatedSource);
			// With the gate gone, the job has no `if:` at all -- readJobIf would
			// throw ("not a string"), which itself IS the red signal a real
			// silent-drop would produce against this table's other assertions.
			expect(mutatedWorkflow.jobs?.[jobName]?.if).toBeUndefined();
		});
	}
});

// #6579: pi 1.11.0 changed how a tool path is read and no CI run saw it: the
// unit lane holds only the development host. Dropping this step, or gating it
// off the newest cell, brings that blind spot back.
describe("host-range-smoke runs the pi host contract test (#6579)", () => {
	it("in every cell, before the step that classifies a failure", () => {
		const steps = (loadWorkflow().jobs?.["host-range-smoke"]?.steps ??
			[]) as Array<Step & { if?: unknown }>;
		// The whole script, so a shell `if` or `|| true` around the command reds.
		const at = steps.findIndex(
			(step) =>
				step.run ===
				"npm run build && node_modules/.bin/vitest run tests/clients/pi-host-contract.test.ts",
		);
		const classify = steps.findIndex((step) =>
			String(step.name).startsWith("Classify"),
		);
		expect(at).toBeGreaterThan(-1);
		expect(at).toBeLessThan(classify);
		expect(steps[at]?.if).toBeUndefined();
	});
});

// Round-2 review F3: every script on host-range-smoke/host-latest-smoke's
// critical path must be in the push/pull_request `paths:` filter, or a PR
// that touches ONLY that script gets zero install-smoke coverage at all --
// not even the PR-gating lane #2613 exists to run on exactly such a PR.
describe("install-smoke.yml paths: filter names every critical-path script (#2613 review F3)", () => {
	const workflow = loadWorkflow() as unknown as {
		on?: {
			push?: { paths?: unknown };
			pull_request?: { branches?: unknown; paths?: unknown };
		};
	};
	const pushPaths = workflow.on?.push?.paths;
	const pullRequestPaths = workflow.on?.pull_request?.paths;

	const REQUIRED_PATHS = [
		"scripts/npm-retry.mjs",
		"scripts/lib/retry.mjs",
		"scripts/notify-install-smoke-drift.mjs",
		"scripts/lib/install-smoke-drift.mjs",
		"scripts/lib/drift-issue.mjs",
		"scripts/download-grammars.js",
	];

	it("push: and pull_request: share the exact same paths list (the YAML anchor/alias)", () => {
		expect(Array.isArray(pushPaths)).toBe(true);
		expect(pullRequestPaths).toEqual(pushPaths);
	});

	it("pull_request: is restricted to the master base branch", () => {
		expect(workflow.on?.pull_request?.branches).toEqual(["master"]);
	});

	// Mutation-proof for CONTRACT-01: removing the PR branch binding must red
	// this parsed workflow contract even when the shared path filter remains.
	it("mutation-proof: removing pull_request.branches reds the contract", () => {
		const source = readFileSync(resolve(REPO_ROOT, WORKFLOW_PATH), "utf8");
		const mutatedSource = source.replace(
			/ {2}pull_request:\n {4}branches: \[master\]\n/,
			"  pull_request:\n",
		);
		const mutatedWorkflow = loadWorkflow(mutatedSource) as typeof workflow;
		expect(mutatedWorkflow.on?.pull_request?.branches).not.toEqual(["master"]);
	});

	it.each(REQUIRED_PATHS)("names %s", (p) => {
		expect(pushPaths).toContain(p);
	});
});

// Round-2 review F2: the classify step's master-conclusion comparator was
// fixed in round 1 (only "success" means "passes on master") but left
// UNPINNED -- the #2675 MUT-J precedent ("today nothing reds on that") that
// a regression back to `[ -n "$CONCLUSION" ]` (any non-empty conclusion,
// which "cancelled"/"skipped"/"timed_out" all satisfy) would leave every
// existing test green, since none of them read this step's actual bash.
describe("host-range-smoke's classify step names the master conclusion exactly (#2613 review F2)", () => {
	const workflow = loadWorkflow();
	const stepRun = readStepRun(
		workflow,
		"host-range-smoke",
		"Classify newest-in-range failure",
	);

	it('treats ONLY "success" as "passes on master"', () => {
		expect(stepRun).toContain('[ "$CONCLUSION" = "success" ]');
	});

	it('treats "failure" as upstream drift (both branches present, not merged)', () => {
		expect(stepRun).toContain('[ "$CONCLUSION" = "failure" ]');
	});

	// Mutation-proof: the exact regression F2 named -- `-n` (non-empty) wrongly
	// admits "cancelled"/"skipped"/"timed_out" as if they meant "passes".
	it('mutation-proof: the `-n "$CONCLUSION"` regression this test would catch', () => {
		const mutated = stepRun.replace(
			'[ "$CONCLUSION" = "success" ]',
			'[ -n "$CONCLUSION" ]',
		);
		expect(mutated).not.toBe(stepRun);
		expect(mutated).not.toContain('[ "$CONCLUSION" = "success" ]');
	});
});

// Recurrence prevented (#5749): the newest-in-range lane was capped by a
// hand-kept `PI_HOST_SUPPORTED_RANGE` ceiling (">=1.5.0 <1.6.0") and resolved
// pi 1.5.2 while pi 1.6.0 was latest (maintainer decision 2026-11-22: the upper
// end is always the latest pi). A ceiling re-added anywhere the lane can read
// it, under that name or another, would restore the cap with every resolver
// case still green, because those pass their own env. The workflow and the
// lane's own steps must declare no range-shaped variable at all; the floor is
// `PI_HOST_FLOOR_VERSION` and nothing else.
describe("the newest-in-range lane has no hand-kept ceiling (#5749)", () => {
	const workflow = loadWorkflow();
	const rangeShaped = /RANGE|CEIL|MAX_VERSION|UPPER/i;

	function stepEnvKeys(jobName: string): string[] {
		const steps = workflow.jobs?.[jobName]?.steps;
		return (Array.isArray(steps) ? (steps as { env?: object }[]) : []).flatMap(
			(step) => Object.keys(step.env ?? {}),
		);
	}

	it("declares no range-shaped workflow env variable", () => {
		const keys = Object.keys((workflow.env as object | undefined) ?? {});
		expect(keys).toContain("PI_HOST_FLOOR_VERSION");
		expect(keys.filter((key) => rangeShaped.test(key))).toEqual([]);
	});

	it("declares no range-shaped env variable on a host-range-smoke step or its job", () => {
		const job = workflow.jobs?.["host-range-smoke"] as { env?: object };
		const keys = [
			...Object.keys(job.env ?? {}),
			...stepEnvKeys("host-range-smoke"),
		];
		expect(keys.filter((key) => rangeShaped.test(key))).toEqual([]);
	});

	it("resolves the non-floor cell through the resolver script alone", () => {
		const run = readStepRun(
			workflow,
			"host-range-smoke",
			"Resolve target host",
		);
		expect(run).toContain(
			'VERSION="$(node scripts/resolve-newest-in-range-host.mjs "@earendil-works/pi-coding-agent")"',
		);
	});
});

// #3043: the lane that shipped the break, and the two lanes the 2026-09-15
// retro swept beside it. `pi-load` used to be gated off pull_request
// entirely, so #3033 edited its pnpm-global arm with no lane able to run it
// and six matrix cells failed on every master push until a human read
// master; `smoke` and `mise-repro` carried the identical gate and #3049's
// round-2 review named mise-repro as the next member of the class. The gate
// is now the matrix itself in all three: PR-time exactly ONE cell executes
// the arm; every other event keeps the full matrix. This block evaluates the
// REAL expressions off the loaded workflow -- never a restatement of them --
// the same way the `if:` table above evaluates the real gate strings.
//
// One evaluator, three jobs: the per-job copy this block used to carry for
// pi-load alone is now the shared one below (net-count rule -- a second
// copy of a matrix evaluator is a defect, not a convenience).

// GitHub Actions expression -> value, for the subset these matrix keys use:
// `github.event_name`, string equality, `&&`/`||`, and `fromJSON` of a
// literal. JS agrees with Actions on all of it (and `A && X || Y` picks X
// when A holds, Y otherwise, in both languages).
function evaluateMatrixExpression(
	raw: unknown,
	eventName: string,
	scope = "false",
): unknown {
	if (typeof raw !== "string") return raw;
	const body = raw.trim().match(/^\$\{\{([\s\S]*)\}\}$/)?.[1];
	if (body === undefined) return raw;
	const substituted = body
		.split("needs.scope.outputs.smoke")
		.join(JSON.stringify(scope))
		.split("github.event_name")
		.join(JSON.stringify(eventName))
		.split("fromJSON(")
		.join("JSON.parse(");
	if (substituted.includes("github.")) {
		throw new Error(
			`unsubstituted github.* reference survived evaluation: ${substituted}`,
		);
	}
	// `new Function` over this repo's own workflow text plus a JSON-literal
	// fixture event name, never external input.
	return new Function(`"use strict"; return (${substituted});`)();
}

type MatrixGatedJob = {
	/** Job key in the workflow. */
	job: string;
	/** The matrix key crossed with `os` for this job. */
	axis: string;
	/** Cells that run on pull_request, as "<os> · <axis value>". */
	prCells: readonly string[];
	/** Cells that run on every non-PR event. */
	fullCells: readonly string[];
	/** #4291: cells on a pull_request `scope` marks deep, when they differ. */
	deepCells?: readonly string[];
};

const MATRIX_GATED_JOBS: readonly MatrixGatedJob[] = [
	{
		job: "pi-load",
		axis: "pi_install",
		prCells: ["ubuntu-latest · pnpm-global"],
		deepCells: [
			"ubuntu-latest · npm-global",
			"ubuntu-latest · pnpm-global",
			"ubuntu-latest · bun-global",
			"ubuntu-latest · curl",
		],
		fullCells: [
			"ubuntu-latest · npm-global",
			"ubuntu-latest · pnpm-global",
			"ubuntu-latest · bun-global",
			"ubuntu-latest · curl",
			"macos-latest · npm-global",
			"macos-latest · pnpm-global",
			"macos-latest · bun-global",
			"macos-latest · curl",
		],
	},
	{
		job: "mise-repro",
		axis: "pi_via",
		prCells: ["ubuntu-latest · mise-node"],
		fullCells: [
			"ubuntu-latest · mise-node",
			"ubuntu-latest · mise-npm-backend",
			"macos-latest · mise-node",
			"macos-latest · mise-npm-backend",
		],
	},
];

describe.each(MATRIX_GATED_JOBS)(
	"install-smoke.yml $job matrix: a pull_request-eligible cell, not an event gate (#3043)",
	({ job, axis, prCells, fullCells, deepCells }) => {
		const workflow = loadWorkflow() as unknown as {
			jobs?: Record<
				string,
				{ if?: unknown; strategy?: { matrix?: Record<string, unknown> } }
			>;
		};
		const matrix = workflow.jobs?.[job]?.strategy?.matrix;

		function cellsFor(eventName: string, scope = "false"): string[] {
			const os = evaluateMatrixExpression(
				matrix?.os,
				eventName,
				scope,
			) as string[];
			const axisValues = evaluateMatrixExpression(
				matrix?.[axis],
				eventName,
				scope,
			) as string[];
			const exclude = (evaluateMatrixExpression(
				matrix?.exclude,
				eventName,
				scope,
			) ?? []) as Array<Record<string, string>>;
			return os
				.flatMap((osValue) =>
					axisValues.map((axisValue) => ({ os: osValue, [axis]: axisValue })),
				)
				.filter(
					(cell) =>
						!exclude.some((entry) =>
							Object.entries(entry).every(
								([key, value]) =>
									(cell as Record<string, string>)[key] === value,
							),
						),
				)
				.map(
					(cell) => `${cell.os} · ${(cell as Record<string, string>)[axis]}`,
				);
		}

		// pi-load alone carries `!cancelled()` (#4291 F4): not an event gate, it
		// only keeps the job alive when `scope` fails.
		it("carries no event gate (the matrix is the whole gate)", () => {
			const gate = workflow.jobs?.[job]?.if;
			expect(gate).toBe(job === "pi-load" ? "${{ !cancelled() }}" : undefined);
		});

		it(`runs exactly ${prCells.join(", ")} on pull_request`, () => {
			expect(cellsFor("pull_request")).toEqual([...prCells]);
		});

		// #3801: macOS legs got no machine on 14 of 38 pushes; the schedule
		// and a dispatch still run every cell.
		it("runs no macOS cell on a push to master", () => {
			expect(cellsFor("push", "true").sort()).toEqual(
				fullCells.filter((cell) => !cell.startsWith("macos-")).sort(),
			);
		});

		it.each(["schedule", "workflow_dispatch"])(
			"keeps the full matrix on %s",
			(event) => {
				expect(cellsFor(event).sort()).toEqual([...fullCells].sort());
			},
		);

		// Recurrence (#4291): #4409 passed its PR run on the one pnpm-global cell
		// and broke npm-global, bun-global and curl on master. A deep pull_request
		// runs every pi-install cell on ubuntu; macOS stays push-only. A scope
		// verdict that is missing (the scope job failed) must not narrow, so only
		// an explicit "false" does.
		if (deepCells !== undefined) {
			it("runs every pi-install cell on ubuntu for a deep pull_request", () => {
				expect(cellsFor("pull_request", "true").sort()).toEqual(
					[...deepCells].sort(),
				);
			});

			it("fails open to the deep cells when the scope output is missing", () => {
				expect(cellsFor("pull_request", "").sort()).toEqual(
					[...deepCells].sort(),
				);
			});
		}

		// The PR-time narrowing is done with `exclude`, NOT by turning `os` into
		// an expression, because tests/support/workflow-shell-portability.ts
		// decides "can this job run on macOS?" by looking for a literal `macos-`
		// string in the matrix value: an expression-valued `os` would silently
		// drop the job from that bash-4 portability sweep while every test here
		// stayed green.
		it("keeps matrix.os a literal array so the macOS portability sweep still sees this job", () => {
			expect(matrix?.os).toEqual(["ubuntu-latest", "macos-latest"]);
		});
	},
);

// #4291, #5182: the LSP handshake job runs on a dispatch and nowhere else.
// tool-smoke.yml's nightly "LSP handshake layer" runs the same command.
// Recurrence: a handshake that runs again per pull request head, or on push
// and schedule beside the nightly.
describe("install-smoke.yml lsp-handshake gate (#4291)", () => {
	const ifExpr = readJobIf(loadWorkflow(), "lsp-handshake");

	it.each([
		["pull_request", "true", false],
		["pull_request", "false", false],
		["pull_request", "", false],
		["push", "true", false],
		["schedule", "true", false],
		["workflow_dispatch", "true", true],
	])("%s with smoke=%j runs: %s", (event, scope, expected) => {
		expect(evaluateIf(ifExpr, event, scope)).toBe(expected);
	});
});

// #4077: `host-latest-smoke` is read-only and runs on any dispatched ref (the
// gate table above); its tracking issue is written by `host-latest-notify`,
// scoped to the schedule or master. GitHub permissions are job-scoped, so the
// old single job held `issues: write` while it ran unreviewed branch code.
describe("strict-install.yml writer split (#4077)", () => {
	type SplitJob = {
		if?: unknown;
		needs?: unknown;
		permissions?: unknown;
		outputs?: Record<string, string>;
		steps?: Array<{ id?: string; name?: string; env?: Record<string, string> }>;
	};
	const { concurrency, jobs } = yaml.load(nightlySource) as {
		concurrency: unknown;
		jobs: Record<string, SplitJob>;
	};
	const smoke = jobs["host-latest-smoke"];
	const notify = jobs["host-latest-notify"];
	const notifyStep = notify?.steps?.find((s) =>
		s.name?.startsWith("Notify install drift"),
	);

	// Recurrence: the write scope sitting on the smoke job, so a branch dispatch
	// held it while running branch code.
	it("keeps the smoke read-only and the notify job at issues: write behind the schedule/master guard", () => {
		expect(smoke.permissions).toEqual({ contents: "read" });
		expect(notify.permissions).toEqual({ contents: "read", issues: "write" });
		expect(notify.needs).toBe("host-latest-smoke");
		// A failed smoke still reports drift. A skipped one supplies no evidence.
		expect(notify.if).toBe(
			"always() && (github.event_name == 'schedule' || github.ref == 'refs/heads/master') && needs.host-latest-smoke.result != 'skipped'",
		);
	});

	// Recurrence (#6116 review): the event name in the group let a scheduled run
	// and a master dispatch overlap, so an older clean run could close the
	// tracker a newer failing run had opened. The close matches by title only.
	it("serializes every tracker writer on a ref, whatever event started it", () => {
		expect(concurrency).toEqual({
			group: "strict-install-${{ github.ref }}",
			"cancel-in-progress": false,
		});
	});

	// Recurrence: an output wired to the wrong step id, or a notifier env var
	// left reading `steps.*` (undefined in another job), reaches the notifier as
	// an empty outcome, which it treats as a wiring bug and takes no action on.
	it("feeds every notifier outcome from the smoke job's own step outcomes", () => {
		const env = notifyStep?.env ?? {};
		const outcomeVars = Object.entries(env).filter(([name]) =>
			/_OUTCOME$|^RESOLVED_VERSION$/.test(name),
		);
		expect(outcomeVars).toHaveLength(9);
		const stepIds = new Set(smoke.steps?.map((s) => s.id));
		for (const [, value] of outcomeVars) {
			const output =
				/^\$\{\{ needs\.host-latest-smoke\.outputs\.(\w+) \}\}$/.exec(
					value,
				)?.[1];
			expect(output, value).toBeDefined();
			const source = smoke.outputs?.[output as string] ?? "";
			const id =
				/^\$\{\{ steps\.(\w+)\.(?:outcome|outputs\.version) \}\}$/.exec(
					source,
				)?.[1];
			expect(stepIds.has(id), `${output} -> ${source}`).toBe(true);
		}
	});
});

// #3801: pushes and most pull requests no longer run the ci.yml macOS leg, so
// a scheduled run must. Recurrence: a leg that runs nowhere reads as passing.
describe("install-smoke.yml macos-nightly (#3801)", () => {
	const job = (
		loadWorkflow() as unknown as {
			jobs: Record<
				string,
				{
					if?: string;
					uses?: string;
					with?: Record<string, unknown>;
					permissions?: Record<string, string>;
				}
			>;
		}
	).jobs["macos-nightly"];

	it("calls ci.yml for its macOS leg alone, on schedule and dispatch", () => {
		expect(job?.uses).toBe("./.github/workflows/ci.yml");
		expect(job?.with).toEqual({ macos_only: true });
		expect(job?.if).toBe(
			"github.event_name == 'schedule' || github.event_name == 'workflow_dispatch'",
		);
	});

	// GitHub refuses the whole run at startup when a called job asks for more
	// than its caller grants, skipped jobs included.
	it("grants every permission a ci.yml job asks for", () => {
		const ci = yaml.load(
			readFileSync(
				resolve(import.meta.dirname, "../../.github/workflows/ci.yml"),
				"utf8",
			),
		) as { jobs: Record<string, { permissions?: Record<string, string> }> };
		for (const [id, called] of Object.entries(ci.jobs))
			for (const [scope, access] of Object.entries(called.permissions ?? {}))
				expect(job?.permissions?.[scope], `${id}: ${scope}`).toBe(access);
	});
});
