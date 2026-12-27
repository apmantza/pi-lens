import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { describe, expect, it } from "vitest";
import yaml from "../../clients/deps/js-yaml.js";
import { run as runChangedFiles } from "../../scripts/ci-changed-files.mjs";
import {
	CAPACITY_LEGS,
	isAdvisoryCheck,
} from "../../scripts/lib/ci-checks.mjs";

const byCodeUnit = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

// #3801: a docs-only pull request runs every test job (only the `tla-shards`
// matrix skips, #5082), a single non-docs file runs everything, and no
// REQUIRED check can be absent or skipped. This
// evaluates the real ci.yml: each job's `needs` and `if`, each gated step's
// `if`, under the outputs the real classifier script produced for a diff.
// Every case names the recurrence it keeps out.

const ROOT = path.resolve(import.meta.dirname, "../..");

type Step = { name?: string; uses?: string; if?: string; run?: string };
type Job = {
	name?: string;
	needs?: string | string[];
	if?: string;
	env?: Record<string, string>;
	outputs?: Record<string, string>;
	strategy?: { matrix?: { os?: string[] } };
	steps?: Step[];
};
const CI = (
	yaml.load(
		fs.readFileSync(path.join(ROOT, ".github/workflows/ci.yml"), "utf8"),
	) as {
		jobs: Record<string, Job>;
	}
).jobs;
const asList = (needs: Job["needs"]) =>
	Array.isArray(needs) ? needs : needs ? [needs] : [];

// ── a GitHub Actions `if:` evaluator for exactly the grammar ci.yml uses ─────
// Unknown syntax THROWS, so a new construct cannot be silently read as true.

type Ctx = {
	event: string;
	changes: {
		code: string;
		formal: string;
		formal_dirs?: string;
		smoke?: string;
		hotpath?: string;
		install?: string;
		posix?: string;
		trust?: string;
	};
	results: Record<string, string>;
	outputs: Record<string, Record<string, string>>;
	matrixOs?: string;
	macosOnly?: boolean;
};

function evaluate(rawExpression: string, ctx: Ctx): boolean {
	// `${{ ... }}` is optional around a job `if:` and REQUIRED when it starts with `!`.
	const expression = rawExpression
		.trim()
		.replace(/^\$\{\{\s*([\s\S]*?)\s*\}\}$/, "$1");
	const tokens = expression.match(
		/'[^']*'|&&|\|\||==|!=|!|\(|\)|[A-Za-z_][\w.-]*\(\)|[A-Za-z_][\w.-]*/g,
	);
	if (!tokens || tokens.join("") !== expression.replace(/\s+/g, "")) {
		throw new Error(`unsupported if: expression: ${expression}`);
	}
	let pos = 0;
	const peek = () => tokens[pos];
	const take = () => tokens[pos++];
	const value = (token: string): string | boolean => {
		if (token.startsWith("'")) return token.slice(1, -1);
		if (token === "always()") return true;
		if (token === "cancelled()") return false;
		if (token === "github.event_name") return ctx.event;
		if (token === "inputs.macos_only") return ctx.macosOnly ?? false;
		if (token === "matrix.os") return ctx.matrixOs ?? "";
		let match = /^needs\.([\w-]+)\.result$/.exec(token);
		if (match) return ctx.results[match[1]] ?? "";
		match = /^needs\.([\w-]+)\.outputs\.(\w+)$/.exec(token);
		if (match) return ctx.outputs[match[1]]?.[match[2]] ?? "";
		if (token === "github.event.pull_request.head.repo.full_name")
			return "apmantza/pi-lens";
		if (token === "github.repository") return "apmantza/pi-lens";
		// #5112: the `install-test` legs read the classify step's own output; the
		// step runs the same script, so it is the `changes` verdict of the diff.
		if (token === "steps.scope.outputs.install")
			return ctx.changes.install ?? "";
		if (token === "steps.scope.outputs.posix") return ctx.changes.posix ?? "";
		if (token === "steps.scope.outputs.hotpath")
			return ctx.changes.hotpath ?? "";
		throw new Error(`unsupported context in if: ${token}`);
	};
	function primary(): string | boolean {
		const token = take();
		if (token === "(") {
			const inner = or();
			if (take() !== ")") throw new Error("unbalanced parentheses");
			return inner;
		}
		if (token === "!") return !primary();
		return value(token);
	}
	function comparison(): string | boolean {
		const left = primary();
		if (peek() === "==" || peek() === "!=") {
			const op = take();
			const right = primary();
			return op === "==" ? left === right : left !== right;
		}
		return left;
	}
	function and(): string | boolean {
		let left = comparison();
		while (peek() === "&&") {
			take();
			const right = comparison();
			left = left ? right : left;
		}
		return left;
	}
	function or(): string | boolean {
		let left = and();
		while (peek() === "||") {
			take();
			const right = and();
			left = left ? left : right;
		}
		return left;
	}
	const result = or();
	if (pos !== tokens.length)
		throw new Error(`trailing tokens in: ${expression}`);
	return Boolean(result);
}

const hasStatusFunction = (expression: string) =>
	/\b(always|cancelled|failure|success)\(\)/.test(expression);

// GitHub's implicit success() reads every ancestor, not only the direct needs:
// PR 5153's gate skipped with `tla-models` green and `tla-shards` skipped.
function ancestorsOf(id: string, seen = new Set<string>()): Set<string> {
	for (const need of asList(CI[id].needs)) {
		if (seen.has(need)) continue;
		seen.add(need);
		ancestorsOf(need, seen);
	}
	return seen;
}

// What the `changes` job exposes to `needs.changes.outputs.*`: its declared
// `outputs:` resolved against the classify step's outputs, not the classifier's
// raw six. An output that is not a plain read of the classify step THROWS, so a
// rewritten expression cannot be silently read as the classifier's own value
// (#3878: the master-push `formal` expression had no reader and four mutations
// of it survived).
function declaredOutputs(
	classify: Partial<Ctx["changes"]>,
): Record<string, string> {
	return Object.fromEntries(
		Object.entries(CI.changes.outputs ?? {}).map(([name, expression]) => {
			const read = /^\$\{\{\s*steps\.classify\.outputs\.(\w+)\s*\}\}$/.exec(
				expression,
			);
			if (!read) throw new Error(`unsupported changes output: ${expression}`);
			return [name, (classify as Record<string, string>)[read[1]] ?? ""];
		}),
	);
}

// Master pushes carry the range ci.yml passes (`--before "$BEFORE" --after
// "$AFTER"`, pinned below); `files` is what `git diff -z` would list for it.
const PUSH_RANGE = ["--before", "a".repeat(40), "--after", "b".repeat(40)];

/**
 * Run the job graph for one event and diff. A job that runs succeeds, unless
 * `forced` names its result.
 */
function simulate(
	event: string,
	files: string[],
	changesFails = false,
	forced: Record<string, string> = {},
	reuse: Record<string, string> = {},
	macosOnly = false,
) {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-lens-docs-skip-"));
	const output = path.join(dir, "output");
	try {
		runChangedFiles(
			[
				"--event",
				event,
				"--repo",
				"apmantza/pi-lens",
				"--pr",
				"1",
				...(event === "push" ? PUSH_RANGE : []),
			],
			{
				env: { GITHUB_OUTPUT: output },
				fetchFiles: () => files,
				fetchPushFiles: () => files,
				// No git here: an unread table checks every model (#5182).
				fetchCostTables: () => {
					throw new Error("no merge commit in this simulation");
				},
				log: () => {},
			},
		);
		const changes = (
			changesFails
				? {}
				: Object.fromEntries(
						fs
							.readFileSync(output, "utf8")
							.trim()
							.split("\n")
							.map((l) => l.split("=")),
					)
		) as Ctx["changes"];
		const results: Record<string, string> = changesFails
			? { changes: "failure" }
			: {};
		const outputs: Record<string, Record<string, string>> = {
			changes: declaredOutputs(changes),
		};
		const remaining = Object.keys(CI).filter((id) => !(id in results));
		while (remaining.length) {
			const id = remaining.find((candidate) =>
				asList(CI[candidate].needs).every((need) => need in results),
			);
			if (!id) throw new Error("needs cycle");
			remaining.splice(remaining.indexOf(id), 1);
			const job = CI[id];
			const ctx: Ctx = { event, changes, results, outputs, macosOnly };
			const implicitSuccess = [...ancestorsOf(id)].every(
				(ancestor) => results[ancestor] === "success",
			);
			const runs =
				job.if === undefined
					? implicitSuccess
					: (hasStatusFunction(job.if) || implicitSuccess) &&
						evaluate(job.if, ctx);
			results[id] = runs ? (forced[id] ?? "success") : "skipped";
			// A skipped job has no outputs.
			if (id === "changes" && !runs) outputs[id] = {};
			if (id === "reuse-pr-run" && runs) outputs[id] = reuse;
		}
		return { changes, outputs, results };
	} finally {
		fs.rmSync(dir, { recursive: true, force: true });
	}
}

/** Which steps of a job run, per matrix leg (one leg for a plain job). */
function stepsRun(
	id: string,
	event: string,
	changes: Ctx["changes"],
	results: Ctx["results"],
) {
	const job = CI[id];
	const legs = job.strategy?.matrix?.os ?? [undefined];
	return Object.fromEntries(
		legs.map((matrixOs) => [
			matrixOs ?? "-",
			(job.steps ?? [])
				.filter(
					(step) =>
						step.if === undefined ||
						evaluate(step.if, {
							event,
							changes,
							results,
							outputs: { changes: declaredOutputs(changes) },
							matrixOs,
						}),
				)
				.map((step) => step.name ?? step.uses ?? "?"),
		]),
	);
}

// Keep the individual checks visible behind the one required gate.
const REQUIRED_FROM_CI: Record<string, string> = {
	"CI gate": "ci-gate",
	"Hot-path latency": "latency",
	"Lint & type-check": "lint-and-typecheck",
	"Unit tests (shard 1/8)": "test",
	"Install test (ubuntu-latest)": "install-test",
	"Install test (windows-latest)": "install-test",
	"Install test (macos-latest)": "install-test-macos",
	"Unit tests Windows": "unit-tests-windows",
};

const DOCS_ONLY = [
	"docs/pi-lens-fixer.md",
	"README.md",
	".changelog/3801-x.md",
];
// Every test-running job: a docs edit can red these (review r1 F2), so a
// docs-only diff runs ALL of them. `tla-shards` is the exception (#5082): its
// four matrix jobs model-check formal/, which a diff that leaves formal/ and
// the checker alone cannot change, so they skip at job level. The two shard
// aggregates start only on a shard set that is not green (#5182).
const TEST_JOBS = [
	"test",
	"unit-tests-windows",
	"install-test",
	"install-test-macos",
	"prod-install-build",
	"lint-and-typecheck",
];
const AGGREGATES = ["unit-tests", "tla-models"];
const TLA_SHARDS = "tla-shards";

describe("CI gate (#5505)", () => {
	const inputs = [
		"actionlint-markdownlint",
		"changes",
		"install-test",
		"latency",
		"lint-and-typecheck",
		"prod-install-build",
		"reuse-pr-run",
		"test",
		"tla-models",
		"tla-shards",
		"unit-tests",
		"unit-tests-windows",
	];
	const gate = CI["ci-gate"];
	// Each shard set and its aggregate are one input to the verdict.
	const shardSets = ["test", "unit-tests", "tla-shards", "tla-models"];
	// The reuse decision is judged by its output, below.
	const single = inputs.filter(
		(id) => id !== "reuse-pr-run" && !shardSets.includes(id),
	);
	const green = Object.fromEntries(
		inputs.map((id) => [id, AGGREGATES.includes(id) ? "skipped" : "success"]),
	);
	const passes = (
		results: Ctx["results"],
		formal: string,
		reuse: Record<string, string> = {},
	) =>
		evaluate(String(gate.env?.PASSED), {
			event: "pull_request",
			results,
			changes: { code: "true", formal },
			outputs: {
				changes: declaredOutputs({ formal }),
				"reuse-pr-run": reuse,
			},
		});

	it("always judges the full job graph without a checkout or a tolerated exit", () => {
		expect(gate?.if).toBe("${{ always() && !inputs.macos_only }}");
		expect(gate).toHaveProperty("permissions", {});
		expect(asList(gate.needs).sort(byCodeUnit)).toEqual(inputs);
		expect(gate).not.toHaveProperty("continue-on-error");
		expect(gate.steps).toEqual([
			{ name: "Require passing checks", run: 'test "$PASSED" = true' },
		]);
		for (const id of inputs)
			expect(CI[id], id).not.toHaveProperty("continue-on-error");
	});

	// #6483: a macOS job no runner took failed the gate and held every PR
	// (run 51053068315). The leg must stay out of the gate's ancestry, under the
	// same check name, with one statement of its steps.
	it("does not wait for the macOS leg, which runs the same steps under the same name", () => {
		const macos = CI["install-test-macos"];
		expect([...ancestorsOf("ci-gate")]).not.toContain("install-test-macos");
		expect(macos.name).toBe(CI["install-test"].name);
		expect(macos.steps).toEqual(CI["install-test"].steps);
		expect(macos.needs).toBe("changes");
		expect(macos).not.toHaveProperty("continue-on-error");
		const text = fs.readFileSync(".github/workflows/ci.yml", "utf8");
		expect(text).toContain("steps: *install-test-steps\n");
	});

	it.each(["pull_request", "push", "workflow_dispatch"])(
		"reports on %s even when a shard ancestor skips",
		(event) => {
			const { results, changes } = simulate(event, DOCS_ONLY);
			expect(results["ci-gate"]).toBe("success");
			expect(passes(results, changes.formal)).toBe(true);
			const steps = stepsRun("changes", event, changes, results)["-"];
			expect(steps.includes("Validate changelog fragments")).toBe(
				event === "pull_request",
			);
		},
	);

	it.each(single)(
		"rejects a failed, absent, unknown, cancelled, or skipped %s",
		(id) => {
			const missing = { ...green };
			delete missing[id];
			expect(passes(missing, "false")).toBe(false);
			for (const result of ["failure", "cancelled", "unknown", "skipped"])
				for (const formal of ["true", "", "false"])
					expect(
						passes({ ...green, [id]: result }, formal),
						`${result}/${formal}`,
					).toBe(false);
		},
	);

	// #5182: the gate reads the shards itself, so an aggregate that only repeats
	// "all green" does not queue for a runner. Recurrence: #3753, a red shard
	// whose aggregate was skipped read as green.
	const STATES = ["success", "failure", "cancelled", "skipped", "unknown", ""];
	it.each([
		["test", "unit-tests"],
		["tla-shards", "tla-models"],
	])("passes %s only on green shards or a green %s", (shards, aggregate) => {
		for (const shard of STATES)
			for (const verdict of STATES)
				for (const formal of ["true", "", "false"]) {
					const unneeded =
						shards === "tla-shards" &&
						shard === "skipped" &&
						formal === "false";
					expect(
						passes({ ...green, [shards]: shard, [aggregate]: verdict }, formal),
						`${shard}/${verdict}/${formal}`,
					).toBe(shard === "success" || verdict === "success" || unneeded);
				}
	});

	it.each([
		["test", "unit-tests"],
		[TLA_SHARDS, "tla-models"],
	])("starts the aggregate of a %s set that is not green", (shards, id) => {
		const files = ["formal/file-locks/FileLock.tla"];
		const run = (forced: Record<string, string>) =>
			simulate("pull_request", files, false, forced).results;
		const quiet = run({});
		expect([quiet[shards], quiet[id], quiet["ci-gate"]]).toEqual([
			"success",
			"skipped",
			"success",
		]);
		for (const result of ["failure", "cancelled"])
			expect(run({ [shards]: result })[id], result).toBe("success");
	});

	// #3801: a master push that relies on a pull request run skips the jobs that
	// run passed. Recurrence: a green gate over tests nobody ran.
	const REUSED = [
		"latency",
		"lint-and-typecheck",
		"prod-install-build",
		"test",
		"tla-shards",
		"unit-tests-windows",
	];
	const files = ["formal/file-locks/FileLock.tla", "clients/index.ts"];
	const reused = { full_ci: "false" };

	it("skips on a reused run only what that run passed, and stays green", () => {
		const full = simulate("push", files).results;
		const { results } = simulate("push", files, false, {}, reused);
		expect(
			Object.keys(CI).filter(
				(id) => full[id] === "success" && results[id] === "skipped",
			),
		).toEqual(expect.arrayContaining(REUSED));
		for (const id of Object.keys(CI))
			if (!REUSED.includes(id)) expect(results[id], id).toBe(full[id]);
		expect(results["ci-gate"]).toBe("success");
		expect(passes(results, "true", reused)).toBe(true);
	});

	// Recurrence: a job that the push skips, but that no green `CI gate` and no
	// row check of the pull request run vouches for.
	it("lets a reused run skip only jobs that the pull request run had to pass", () => {
		const skipped = Object.entries(CI).filter(([, job]) =>
			String(job.if).includes("reuse-pr-run"),
		);
		expect(skipped.map(([id]) => id)).toEqual(expect.arrayContaining(REUSED));
		for (const [id, job] of skipped) {
			expect(asList(CI["ci-gate"].needs)).toContain(id);
			expect(isAdvisoryCheck(String(job.name))).toBe(false);
			expect(CAPACITY_LEGS.has(String(job.name))).toBe(false);
		}
	});

	it.each(["changes", "actionlint-markdownlint", "install-test"])(
		"still judges %s on a reused run",
		(id) => {
			for (const result of ["failure", "cancelled", "skipped", ""])
				expect(passes({ ...green, [id]: result }, "false", reused)).toBe(false);
		},
	);

	it("runs and judges every job when the decision failed, or gave no answer", () => {
		const full = simulate("push", files).results;
		const failed = simulate("push", files, false, {
			"reuse-pr-run": "failure",
		});
		expect(failed.results).toEqual({ ...full, "reuse-pr-run": "failure" });
		for (const full_ci of ["", "true"]) {
			const answer = { full_ci };
			expect(simulate("push", files, false, {}, answer).results).toEqual(full);
			expect(passes({ ...green, test: "skipped" }, "false", answer)).toBe(
				false,
			);
		}
	});

	it.each(["pull_request", "workflow_dispatch"])(
		"never reuses a run on %s",
		(event) => {
			const { results } = simulate(event, files, false, {}, reused);
			expect(results["reuse-pr-run"]).toBe("skipped");
			for (const id of REUSED) expect(results[id], id).toBe("success");
		},
	);

	it("rejects a failed classifier even if the models report a skip", () => {
		expect(
			passes(
				{ ...green, changes: "failure", "tla-shards": "skipped" },
				"false",
			),
		).toBe(false);
	});
});

describe("#3801 docs-only pull requests skip only the TLA+ shards", () => {
	it("skips only the TLA+ shards for a docs-only diff and runs every test job", () => {
		const { changes, results } = simulate("pull_request", DOCS_ONLY);
		expect(changes).toEqual({
			code: "false",
			formal: "false",
			formal_dirs: "all",
			smoke: "false",
			hotpath: "false",
			install: "false",
			posix: "false",
			trust: "false",
			macos: "false",
		});
		// Recurrence (#5082): the four shard jobs of a diff that cannot change
		// formal/ held a runner slot each (72 of 73 audited pull requests).
		expect(results[TLA_SHARDS]).toBe("skipped");
		for (const id of ["changes", "lint-and-typecheck", ...TEST_JOBS]) {
			expect(results[id], id).toBe(
				id === "install-test-macos" ? "skipped" : "success",
			);
		}
	});

	// Recurrence (review r1 F2): the docs-only lane skipped the Unit shards and
	// replaced them with tests/config + tests/docs, so a docs edit that reds a
	// test OUTSIDE those directories merged green. Proven red by
	// `docs/public-api-stability.md` (tests/clients/config-diagnostic-codes.test.ts)
	// and `docs/*_rules_catalog.md` (tests/scripts/rule-catalogs.test.ts).
	// The shards carry no `changes` need and no replacement lane exists.
	it("keeps the Unit shards on a docs-only diff: no `changes` need, no replacement lane", () => {
		const { results } = simulate("pull_request", DOCS_ONLY);
		expect(results.test).toBe("success");
		expect(asList(CI.test.needs)).not.toContain("changes");
		expect(asList(CI["unit-tests"].needs)).toEqual(["reuse-pr-run", "test"]);
		expect(
			Object.values(CI).filter((job) => job.name === "Docs governance tests"),
		).toEqual([]);
		// the aggregate is the sharded contract unchanged: only a green shard set passes
		const run = String(CI["unit-tests"].steps?.[0].run);
		expect(run).not.toContain("CODE_CHANGED");
		expect(Object.keys(CI["unit-tests"].env ?? {})).toEqual(["SHARDS_RESULT"]);
		expect(run.match(/exit 0/g)).toBeNull();
	});

	// Recurrence (#5112): the three required `Install test (<os>)` legs cost
	// 10,875 runner minutes in 30 days for 0 real catches (#3995 slice A), so a
	// pull request installs only when it touches an install path. The opposite
	// defect is the one this guards: a leg that SKIPS at job level (a required row
	// the verdict demands as a literal success, #2618), or that installs on a
	// master push or a dispatch with no path ever read.
	// Docs are no longer an install path even though `docs/` ships in `files`.
	describe("Install test legs (#5112)", () => {
		const total = (CI["install-test"].steps ?? []).length;
		const CLASSIFY = "Classify the changed files";
		const NOOP = "No install files changed";
		// #6483: the macOS leg is its own job running the same steps.
		const run = (event: string, files: string[]) => {
			const sim = simulate(event, files);
			// #3801: the macOS leg is skipped on a push and on a diff no macOS
			// path touches; its steps are read as they would run when selected.
			expect(["success", "skipped"]).toContain(
				sim.results["install-test-macos"],
			);
			return {
				job: sim.results["install-test"],
				legs: {
					...stepsRun("install-test", event, sim.changes, sim.results),
					...stepsRun("install-test-macos", event, sim.changes, sim.results),
				},
			};
		};

		it.each([
			["docs-only", DOCS_ONLY],
			["a test-only diff", ["tests/clients/foo.test.ts"]],
		])("reports and installs nothing on %s", (_label, files) => {
			const { job, legs } = run("pull_request", files);
			expect(job).toBe("success");
			for (const os of ["ubuntu-latest", "windows-latest", "macos-latest"]) {
				const names = legs[os].filter(
					(name: string) => !name.startsWith("actions/"),
				);
				expect(names, os).toEqual([CLASSIFY, NOOP]);
			}
		});

		// #6413 F5: a clients-only pull request reads `hotpath=true` and
		// `install=false`, and the APFS anchors step it selects runs `npm run build`
		// and vitest, so the macOS leg installs for the pair even though the
		// install verdict alone reads false (the no-op line still states that
		// verdict); the other legs skip both.
		it("installs for and floors the APFS pair on the macOS leg of a clients-only pull request", () => {
			const files = ["clients/index.ts"];
			const changes = simulate("pull_request", files).changes;
			expect(changes.hotpath).toBe("true");
			expect(changes.install).toBe("false");
			const { legs } = run("pull_request", files);
			const own = (names: string[]) =>
				names.filter((name) => !name.startsWith("actions/"));
			expect(own(legs["ubuntu-latest"])).toEqual([CLASSIFY, NOOP]);
			expect(own(legs["windows-latest"])).toEqual([CLASSIFY, NOOP]);
			expect(own(legs["macos-latest"]), "macos-latest").toEqual([
				CLASSIFY,
				NOOP,
				"Install dependencies",
				"POSIX case-insensitive anchors (APFS)",
				"APFS anchors evaluated floor",
			]);
		});

		it.each([
			["package.json"],
			["package-lock.json"],
			["scripts/download-grammars.js"],
			["scripts/install-selftest.mjs"],
			["clients/installer/registry.ts"],
		])("runs every install step on a pull request that changes %s", (file) => {
			const { legs } = run("pull_request", [file]);
			const hotpath =
				simulate("pull_request", [file]).changes.hotpath === "true";
			// The no-op line is skipped; the APFS pair runs on the macOS leg when
			// hot-path paths changed (#6412), and its evaluated floor now runs under
			// the same selection on a pull request too, so a recorded anchor
			// failure fails the required leg (#6413 F1).
			for (const os of ["ubuntu-latest", "windows-latest", "macos-latest"]) {
				expect(legs[os], os).not.toContain(NOOP);
				expect(legs[os], os).toHaveLength(
					os === "macos-latest" && hotpath ? total - 3 : total - 5,
				);
			}
		});

		it("runs the POSIX proof with the install steps on a ci.yml pull request (#6406 r5)", () => {
			const { legs } = run("pull_request", [".github/workflows/ci.yml"]);
			for (const os of ["ubuntu-latest", "windows-latest"]) {
				expect(legs[os], os).not.toContain(NOOP);
				expect(legs[os], os).toHaveLength(total - 5);
			}
			expect(legs["macos-latest"]).not.toContain(NOOP);
			expect(legs["macos-latest"]).toHaveLength(total - 1);
			expect(legs["macos-latest"]).toContain(
				"POSIX process snapshot proof (macOS)",
			);
			expect(legs["macos-latest"]).toContain("Upload macOS ps corpus output");
		});

		// Every non-PR event installs, including bot dispatches.
		it.each(["push", "workflow_dispatch"])(
			"runs every step on a %s event even for a docs-only file list",
			(event) => {
				const { job, legs } = run(event, DOCS_ONLY);
				expect(job).toBe("success");
				// everything but the no-op line, the POSIX macOS proof pair off
				// macOS, and the APFS pair on macOS only
				expect(legs["ubuntu-latest"]).toHaveLength(total - 5);
				expect(legs["macos-latest"]).toHaveLength(total - 1);
				expect(legs["macos-latest"]).toContain("APFS anchors evaluated floor");
				expect(legs["ubuntu-latest"]).not.toContain(NOOP);
			},
		);

		// #6413 F2: the acquisition-timing owners select the macOS APFS pair on a
		// pull request: the POSIX `ps` listing seam (`scripts/lib/process-scan.mjs`,
		// its `.d.mts` type twin) and the classifier that answers `hotpath` at all.
		// Independent literal list: it pins the classifier's HOT_PATH_PATHS without
		// importing it, so narrowing that list reddens here even though the
		// classifier's own derived `it.each(HOT_PATH_PATHS)` in
		// tests/scripts/ci-changed-files.test.ts stays green on a shorter list.
		const ACQUISITION_TIMING_OWNERS = [
			"scripts/lib/process-scan.mjs",
			"scripts/lib/process-scan.d.mts",
			"scripts/ci-changed-files.mjs",
		];
		it.each(ACQUISITION_TIMING_OWNERS)(
			"selects, installs for, and floors the macOS APFS pair when %s alone changes",
			(file) => {
				const changes = simulate("pull_request", [file]).changes;
				const { legs } = run("pull_request", [file]);
				expect(changes.hotpath).toBe("true");
				for (const os of ["ubuntu-latest", "windows-latest"]) {
					expect(legs[os], os).not.toContain(
						"POSIX case-insensitive anchors (APFS)",
					);
					expect(legs[os], os).not.toContain("APFS anchors evaluated floor");
				}
				// #6413 F5: the pair runs `npm run build` and vitest, so whatever the
				// install verdict reads, the macOS leg installs for it.
				expect(legs["macos-latest"]).toContain("Install dependencies");
				expect(legs["macos-latest"]).toContain(
					"POSIX case-insensitive anchors (APFS)",
				);
				expect(legs["macos-latest"]).toContain("APFS anchors evaluated floor");
			},
		);

		// Recurrence: a classifier that cannot read the diff reading as "nothing
		// changed". Every doubt installs (AGENTS.md shape 48).
		it("installs when the file list is empty", () => {
			const { legs } = run("pull_request", []);
			expect(legs["ubuntu-latest"]).not.toContain(NOOP);
		});
	});

	// Recurrence: one non-docs file in an otherwise docs diff (the allowlist is
	// strict: agent contracts, workflows, formal/, scripts and tests are code).
	it.each([
		[".claude/agents/pi-lens-fixer.md"],
		[".github/workflows/ci.yml"],
		["formal/file-locks/FileLock.tla"],
		["scripts/ci-verdict.mjs"],
		["tests/config/a.test.ts"],
		["skills/pi-lens/SKILL.md"],
	])("runs everything when %s joins a docs diff", (file) => {
		const { changes, results } = simulate("pull_request", [...DOCS_ONLY, file]);
		expect(changes.code).toBe("true");
		// #3801: of these, only ci.yml is a macOS path.
		for (const id of TEST_JOBS)
			expect(results[id], id).toBe(
				id === "install-test-macos" && file !== ".github/workflows/ci.yml"
					? "skipped"
					: "success",
			);
		// formal/, the checker and ci.yml itself are the formal triggers
		expect(results[TLA_SHARDS], TLA_SHARDS).toBe(
			["formal/file-locks/FileLock.tla", ".github/workflows/ci.yml"].includes(
				file,
			)
				? "success"
				: "skipped",
		);
	});

	// Recurrence (#5182): a `changes` job that drops the folder list, so every
	// pull request that touches formal/ pays for every model again.
	it("hands the shards the folder a pull request moves", () => {
		const { outputs } = simulate("pull_request", [
			"formal/file-locks/FileLock.tla",
		]);
		// The job's declared output, which is what a shard reads.
		expect(outputs.changes.formal_dirs).toBe("file-locks");
	});

	it("runs the full suite for a dispatch even for a docs-only file list", () => {
		const { changes, results } = simulate("workflow_dispatch", DOCS_ONLY);
		expect(changes).toEqual({
			code: "true",
			formal: "true",
			formal_dirs: "all",
			smoke: "true",
			hotpath: "true",
			install: "true",
			posix: "true",
			trust: "true",
			macos: "true",
		});
		for (const id of [...TEST_JOBS, TLA_SHARDS]) {
			expect(results[id], id).toBe("success");
		}
	});

	// Recurrence (#3878): full TLC on every master push was 63% of 13,800 TLC
	// runner minutes in 30 days, with 0 product defects found before merge by
	// the per-PR gate. A master push runs the shards only when its range moves a
	// model or what runs it, and every other test job still runs in full. The
	// reviewer's mutations of the old inline step (`formal = true`, the output
	// expression disabled) survived because nothing read the job output.
	describe("a master push (#3878)", () => {
		it.each([
			["a source diff", ["clients/index.ts"], "true"],
			["a docs-only diff", DOCS_ONLY, "false"],
		])(
			"skips the TLA+ shards and keeps every other job for %s",
			(_l, files, hotpath) => {
				const { changes, results } = simulate("push", files);
				expect(changes).toEqual({
					code: "true",
					formal: "false",
					formal_dirs: "all",
					smoke: "true",
					hotpath,
					install: "true",
					posix: "true",
					trust: "true",
					macos: "true",
				});
				expect(results[TLA_SHARDS]).toBe("skipped");
				// #3801: no macOS leg on a push.
				for (const id of TEST_JOBS)
					expect(results[id], id).toBe(
						id === "install-test-macos" ? "skipped" : "success",
					);
			},
		);

		it.each([
			["formal/file-locks/FileLock.tla"],
			["scripts/check-tla-models.mjs"],
			["scripts/tla-model-costs.json"],
			[".github/workflows/ci.yml"],
		])("starts the TLA+ shards for a push that moves %s", (file) => {
			const { results } = simulate("push", ["clients/index.ts", file]);
			expect(results[TLA_SHARDS]).toBe("success");
		});

		it("starts no aggregate when the shards were not needed", () => {
			const { results } = simulate("push", ["clients/index.ts"]);
			expect(results["tla-models"]).toBe("skipped");
			expect(results["ci-gate"]).toBe("success");
		});

		// Recurrence: an empty range reading as "no model moved".
		it("runs the TLA+ shards when the range lists no file", () => {
			expect(simulate("push", []).results[TLA_SHARDS]).toBe("success");
		});

		// Recurrence: the workflow dropping the range, or the history it is read
		// from. Either leaves the classifier on its fail-closed fallback, so TLC
		// runs on every push again with every other check green.
		it("hands the classifier the push range and fetches the history it needs", () => {
			const classify = CI.changes.steps?.find(
				(step) => step.name === "Classify the changed files",
			) as Step & { env?: Record<string, string> };
			expect(classify.env).toMatchObject({
				BEFORE: "${{ github.event.before }}",
				AFTER: "${{ github.sha }}",
			});
			expect(classify.run).toContain('--before "$BEFORE" --after "$AFTER"');
			const checkout = CI.changes.steps?.find((step) =>
				step.uses?.startsWith("actions/checkout@"),
			) as Step & { with?: Record<string, unknown> };
			expect(checkout.with?.["fetch-depth"]).toBe(0);
		});
	});

	// Recurrence (AGENTS.md shape 11, and #3756's aggregate lesson): a required
	// context that does not run. GitHub reads a skipped job as passing, but
	// ci-verdict and the merge train demand a literal success, and a skipped
	// MATRIX job reports under its raw name, leaving the required names absent.
	it.each([
		["docs-only", "pull_request", DOCS_ONLY],
		["code", "pull_request", ["clients/index.ts"]],
		["formal", "pull_request", ["formal/file-locks/FileLock.tla"]],
		["push", "push", ["clients/index.ts"]],
	])(
		"runs every required ci.yml job on a %s run, so no required check is absent or skipped",
		(_label, event, files) => {
			const { results } = simulate(event, files);
			for (const [context, id] of Object.entries(REQUIRED_FROM_CI)) {
				// #3801: the macOS leg is not a required check; it skips.
				if (id === "install-test-macos") continue;
				expect(results[id], `${context} <- ${id}`).toBe("success");
			}
			expect(CI["install-test"].strategy?.matrix?.os).toEqual([
				"ubuntu-latest",
				"windows-latest",
			]);
			expect(CI["install-test-macos"].strategy?.matrix?.os).toEqual([
				"macos-latest",
			]);
		},
	);

	// Recurrence: TLA+ running on every diff (8 minutes of the heaviest required
	// job), or skipping when formal/ or its checker changed. #5082: and the
	// four shard jobs starting a runner each on a diff that cannot change formal/
	// (the step-level skip they used before held a slot for ~3 s each, queued
	// p50 96 s).
	it("starts the TLA+ shard jobs only when formal/ or what runs it changed, and always on dispatch", () => {
		const shards = (event: string, files: string[]) =>
			simulate(event, files).results[TLA_SHARDS];
		for (const files of [
			["clients/index.ts"],
			DOCS_ONLY,
			// #5182: maps the PR body check reads; the checker opens neither.
			["formal/coverage-map.json", "formal/switch-pins.json"],
		])
			expect(shards("pull_request", files), files[0]).toBe("skipped");
		for (const files of [
			["formal/file-locks/FileLock.tla"],
			["formal/a-new-root-file.json"],
			["scripts/check-tla-models.mjs"],
			["scripts/tla-model-costs.json"],
			[".github/workflows/ci.yml"],
		])
			expect(shards("pull_request", files), files[0]).toBe("success");
		// #3878: master model-checks on the same condition; the nightly runs the rest.
		expect(shards("push", ["clients/index.ts"])).toBe("skipped");
		expect(shards("workflow_dispatch", ["clients/index.ts"])).toBe("success");
	});

	// Recurrence: a FAILED classification reading as docs-only or as code. The
	// test jobs do not read `changes` and still run. An empty `formal` output is
	// not 'false', so the shards run the FULL model check (verify r2 V1).
	it("never reads a failed classification as docs-only: test jobs still run, TLA+ runs in full", () => {
		const { results } = simulate("pull_request", DOCS_ONLY, true);
		expect(results.changes).toBe("failure");
		for (const id of [
			"test",
			"latency",
			"install-test",
			"prod-install-build",
			TLA_SHARDS,
		])
			expect(results[id], id).toBe("success");
	});

	// Recurrence (#5082, fail closed): "nothing needed" must need BOTH proofs. A
	// shard job that did not run under a formal change (a cancelled run) must go
	// to the verdict script, never to a quiet skip.
	it("skips the TLA+ aggregate only on green shards, or on skipped shards with formal proven false", () => {
		const aggregate = CI["tla-models"];
		for (const step of aggregate.steps ?? [])
			expect(step.if, step.name ?? step.uses).toBeUndefined();
		const starts = (formal: string, shards: string) =>
			evaluate(String(aggregate.if), {
				event: "pull_request",
				changes: { code: "true", formal },
				results: { changes: "success", "tla-shards": shards },
				outputs: { changes: { formal } },
			});
		for (const [formal, shards, expected] of [
			["false", "skipped", false],
			["false", "success", false],
			["true", "success", false],
			["", "success", false],
			["false", "failure", true],
			["false", "cancelled", true],
			["true", "skipped", true],
			["true", "failure", true],
			["true", "cancelled", true],
			["", "skipped", true],
			["", "failure", true],
		] as const)
			expect(starts(formal, shards), `${formal}/${shards}`).toBe(expected);
	});

	// Recurrence: a new job gated on `changes` without being a TLA+ job would
	// reintroduce a docs-only skip of tests. The install jobs name
	// `changes` as an order only: the Unit shards ask for runners first (#5182).
	it("limits changed-file dependencies to the gate, models, timing, and install order", () => {
		const dependents = Object.entries(CI)
			.filter(
				([id, job]) =>
					id !== "changes" && asList(job.needs).includes("changes"),
			)
			.map(([id]) => id)
			.sort(byCodeUnit);
		expect(dependents).toEqual([
			"ci-gate",
			"install-test",
			"install-test-macos",
			"latency",
			"prod-install-build",
			"tla-models",
			"tla-shards",
		]);
		expect(CI["install-test"].if).toBe(
			"${{ !cancelled() && !inputs.macos_only }}",
		);
		for (const id of ["latency", "prod-install-build"])
			expect(CI[id].if, id).toBe(
				"${{ !cancelled() && needs.reuse-pr-run.outputs.full_ci != 'false' && !inputs.macos_only }}",
			);
	});
});

// #3801: macOS legs got no machine on 29 of 79 pull requests; they run where a
// diff can change macOS behaviour and otherwise nightly.
describe("#3801 when the ci.yml macOS leg runs", () => {
	const macos = (event: string, files: string[]) =>
		simulate(event, files).results["install-test-macos"];

	it.each([
		["docs-only", DOCS_ONLY, "skipped"],
		["a test-only diff", ["tests/clients/foo.test.ts"], "skipped"],
		["a formatter diff", ["clients/formatters.ts"], "skipped"],
		["the installer", ["clients/installer/registry.ts"], "success"],
		["the spawn helper", ["clients/safe-spawn.ts"], "success"],
		["the entry point", ["index.ts"], "success"],
		["an unreadable (empty) file list", [], "success"],
	])("on a pull request with %s", (_label, files, result) => {
		expect(macos("pull_request", files)).toBe(result);
	});

	it("never on a push, whatever moved, and always on a dispatch", () => {
		expect(macos("push", ["clients/installer/registry.ts"])).toBe("skipped");
		expect(macos("workflow_dispatch", DOCS_ONLY)).toBe("success");
	});

	// The nightly calls ci.yml for this one job; anything else running would
	// repeat the suite and post a second `CI gate` on master's head.
	it("runs only the macOS leg when the nightly calls ci.yml", () => {
		const { results } = simulate("schedule", DOCS_ONLY, false, {}, {}, true);
		for (const [id, result] of Object.entries(results))
			expect(result, id).toBe(
				id === "install-test-macos" ? "success" : "skipped",
			);
	});
});
