// #3878: the nightly TLC run and its report (.github/workflows/tla-nightly.yml).
// Same technique as windows-nightly-workflow.test.ts: yaml.load the REAL
// workflow and evaluate its triggers, its job `if:` and its shell branch for
// each input, instead of matching text. Each case names the recurrence it
// keeps out. The first review of PR #6036 mutated the cron, `always()` and the
// shard-result branch and all three survived, because no test read them.
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import yaml from "../../clients/deps/js-yaml.js";

const ROOT = resolve(import.meta.dirname, "../..");
const WORKFLOW = ".github/workflows/tla-nightly.yml";

type Step = {
	id?: string;
	name?: string;
	if?: string;
	run?: string;
	env?: Record<string, string>;
	"continue-on-error"?: boolean;
};
type Job = {
	name?: string;
	needs?: string | string[];
	if?: string;
	permissions?: Record<string, string>;
	steps?: Step[];
};
type Workflow = {
	on: {
		schedule?: Array<{ cron: string }>;
		workflow_dispatch?: unknown;
		pull_request?: { paths?: string[] };
	};
	jobs: Record<string, Job>;
};
const workflow = yaml.load(
	readFileSync(resolve(ROOT, WORKFLOW), "utf8"),
) as Workflow;
const report = workflow.jobs.report;

// A job `if:` over exactly the grammar this workflow uses (recursive descent:
// `||` over `&&` over `==` over a value or a parenthesised group). Anything
// else THROWS, so a new construct cannot be read as true.
function evaluate(
	expression: string,
	context: { event: string; ref: string },
): boolean {
	const tokens = expression.match(
		/'[^']*'|&&|\|\||==|\(|\)|[A-Za-z_][\w.]*\(\)|[A-Za-z_][\w.]*/g,
	);
	if (!tokens || tokens.join("") !== expression.replace(/\s+/g, ""))
		throw new Error(`unsupported if: expression: ${expression}`);
	let at = 0;
	const value = (token: string): string | boolean => {
		if (token.startsWith("'")) return token.slice(1, -1);
		if (token === "always()") return true;
		if (token === "github.event_name") return context.event;
		if (token === "github.ref") return context.ref;
		throw new Error(`unsupported token in if: ${token}`);
	};
	const primary = (): string | boolean => {
		const token = tokens[at++];
		if (token !== "(") return value(token);
		const inner = or();
		if (tokens[at++] !== ")") throw new Error("unbalanced parentheses");
		return inner;
	};
	const comparison = (): string | boolean => {
		const left = primary();
		if (tokens[at] !== "==") return left;
		at += 1;
		return left === primary();
	};
	const and = (): string | boolean => {
		let left = comparison();
		while (tokens[at] === "&&") {
			at += 1;
			const right = comparison();
			left = left ? right : left;
		}
		return left;
	};
	const or = (): string | boolean => {
		let left = and();
		while (tokens[at] === "||") {
			at += 1;
			const right = and();
			left = left ? left : right;
		}
		return left;
	};
	const result = or();
	if (at !== tokens.length) throw new Error(`trailing tokens in: `);
	return Boolean(result);
}

/** GitHub's rule: a job behind a failed `needs` runs only under a status function. */
function jobRuns(
	job: Job,
	needsResult: string,
	context: { event: string; ref: string },
): boolean {
	const statusFunction = /\b(always|failure|cancelled)\(\)/.test(job.if ?? "");
	if (needsResult !== "success" && !statusFunction) return false;
	return job.if === undefined ? true : evaluate(job.if, context);
}

describe("tla-nightly.yml triggers (#3878)", () => {
	// Recurrence: the decision moved full TLC off every master push onto this
	// run. A trigger that stops being a schedule (the reviewer's mutation was
	// `workflow_call`) leaves master with no full model run at all, and nothing
	// else in the suite notices.
	it("runs on a daily schedule and on demand", () => {
		expect(workflow.on.schedule).toEqual([{ cron: "20 2 * * *" }]);
		expect("workflow_dispatch" in workflow.on).toBe(true);
	});

	// Recurrence: #3085, a new workflow cannot be dispatched until it reaches
	// master, so a pull request exercises it. The trigger must stay limited to the
	// workflow's own file or every pull request carries four TLC shards.
	it("runs on a pull request only when the workflow itself changes", () => {
		expect(workflow.on.pull_request?.paths).toEqual([WORKFLOW]);
	});
});

describe("tla-nightly.yml report job (#3878)", () => {
	// Recurrence: the reviewer dropped `always()` and every test stayed green. A
	// failing TLC shard is the very night the report must run, to file the
	// tracking issue; without a status function GitHub skips the job.
	it.each([
		["success", "schedule", "refs/heads/master", true],
		["failure", "schedule", "refs/heads/master", true],
		["cancelled", "schedule", "refs/heads/master", true],
		["failure", "workflow_dispatch", "refs/heads/master", true],
	])(
		"runs after a %s shard job on a %s run of master",
		(needs, event, ref, expected) => {
			expect(jobRuns(report, needs, { event, ref })).toBe(expected);
		},
	);

	// Recurrence: the writer holds issues: write. It must never run for a pull
	// request, a push, or a branch, where it would file or close the shared
	// tracking issue from an untrusted head.
	it.each([
		["pull_request", "refs/pull/1/merge"],
		["push", "refs/heads/master"],
		["schedule", "refs/heads/other"],
		["workflow_dispatch", "refs/heads/other"],
	])("does not run on %s at %s", (event, ref) => {
		expect(jobRuns(report, "success", { event, ref })).toBe(false);
		expect(jobRuns(report, "failure", { event, ref })).toBe(false);
	});

	it("waits for the model shards and is the only job that writes issues", () => {
		expect(report.needs).toBe("tla-shards");
		expect(report.permissions?.issues).toBe("write");
		for (const [id, job] of Object.entries(workflow.jobs))
			if (id !== "report") expect(job.permissions?.issues, id).toBeUndefined();
	});

	describe("the tracking-issue step", () => {
		const step = report.steps?.find((s) => s.run?.includes("upsert")) as Step;
		const drift = report.steps?.find((s) => s.id === "drift") as Step;
		const sunset = report.steps?.find((s) => s.id === "sunset") as Step;

		// Recurrence: the writer reading something other than the shard job's
		// result, the drift step's outcome or the sunset step's outcome, so a red
		// night, or a family past its sunset, files nothing.
		it("reads the shard job's result and the drift and sunset steps' outcomes", () => {
			expect(drift.run).toBe("node scripts/tla-nightly-drift.mjs");
			expect(sunset.run).toBe("node scripts/tla-nightly-drift.mjs --sunset");
			expect(step.if).toBe("always()");
			expect(step.env?.SHARDS_RESULT).toBe("${{ needs.tla-shards.result }}");
			expect(step.env?.DRIFT_RESULT).toBe("${{ steps.drift.outcome }}");
			expect(step.env?.SUNSET_RESULT).toBe("${{ steps.sunset.outcome }}");
		});

		// Recurrence: a due sunset must not fail the job. The drift window starts
		// at the last run whose report job succeeded (scripts/tla-nightly-drift.mjs
		// lastReportedRun), so a sunset that failed the job would also re-list a
		// night's drift. The drift step carries no such flag: its failure must hold
		// the window back.
		it("lets the sunset step fail without failing the report job, and the drift step not", () => {
			expect(sunset["continue-on-error"]).toBe(true);
			expect(drift["continue-on-error"]).toBeUndefined();
		});

		// The branch is read out of the real script text and evaluated for every
		// pair of results: `[ "$VAR" = word ]` terms joined by `&&`.
		const script = String(step.run)
			.split("\n")
			.filter((line) => !/^\s*#/.test(line))
			.join("\n");
		const clean = /if (.+?); then\n([\s\S]*?)\n\s*else\n([\s\S]*?)\n\s*fi/.exec(
			script,
		);
		const branchTaken = (env: Record<string, string>): "clean" | "failed" => {
			if (!clean) throw new Error("the step has no if/else branch");
			const terms = clean[1].split("&&").map((term) => term.trim());
			const holds = terms.every((term) => {
				const read = /^\[ "\$(\w+)" = (\w+) \]$/.exec(term);
				if (!read) throw new Error(`unsupported condition term: ${term}`);
				return env[read[1]] === read[2];
			});
			return holds ? "clean" : "failed";
		};

		// Recurrence: the reviewer reduced the condition to the drift outcome and
		// the suite stayed green, so a night whose TLC shard failed closed the
		// open tracking issue as clean. Every non-success result of any of the
		// three inputs, in every combination, must file it.
		const RESULTS = ["success", "failure", "cancelled", "skipped"];
		const combinations = RESULTS.flatMap((SHARDS_RESULT) =>
			RESULTS.flatMap((DRIFT_RESULT) =>
				RESULTS.map((SUNSET_RESULT) => ({
					SHARDS_RESULT,
					DRIFT_RESULT,
					SUNSET_RESULT,
				})),
			),
		);
		it.each(combinations)(
			"takes one branch for shards $SHARDS_RESULT, drift $DRIFT_RESULT, sunset $SUNSET_RESULT",
			(env) => {
				const allGreen = Object.values(env).every((r) => r === "success");
				expect(branchTaken(env)).toBe(allGreen ? "clean" : "failed");
			},
		);

		it("closes the issue only on the clean branch and files it, with every outcome, on the other", () => {
			expect(clean?.[2]).toContain("--clean --close-when-clean");
			expect(clean?.[3]).not.toContain("--clean");
			expect(clean?.[3]).toContain("--body-file");
			// The body names every result so the issue says which part failed.
			expect(clean?.[3]).toContain(
				"Models: %s. Drift report: %s. Family sunset: %s.",
			);
			expect(clean?.[3]).toContain(
				'"$SHARDS_RESULT" "$DRIFT_RESULT" "$SUNSET_RESULT"',
			);
		});
	});
});
