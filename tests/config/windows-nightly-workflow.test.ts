// #5981: the nightly full Vitest run on windows-latest
// (`.github/workflows/unit-windows-nightly.yml`). Same technique as
// tool-smoke-windows-subset.test.ts: yaml.load the REAL workflow and assert on
// the loaded structure. The comparison logic has its own tests in
// tests/scripts/nightly-known-red.test.ts; this file pins the wiring those
// tests cannot see, each case against the recurrence it prevents.
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import yaml from "../../clients/deps/js-yaml.js";
import { assertNonEmptyScan, listSourceFiles } from "../support/sweep-kit.js";
import { TREE_WALK_TIMEOUT_MS } from "../support/test-timeout-scale.js";

const ROOT = resolve(import.meta.dirname, "../..");
const WORKFLOW = ".github/workflows/unit-windows-nightly.yml";

type Step = {
	name?: string;
	id?: string;
	if?: string;
	uses?: string;
	shell?: string;
	run?: string;
	"continue-on-error"?: boolean;
	with?: Record<string, unknown>;
};
type Job = {
	"runs-on"?: string;
	if?: string;
	needs?: string;
	"continue-on-error"?: boolean;
	"timeout-minutes"?: number;
	permissions?: Record<string, string>;
	strategy?: { "fail-fast"?: boolean; matrix?: { shard?: number[] } };
	steps?: Step[];
};
type Workflow = {
	on?: Record<string, unknown>;
	permissions?: Record<string, string>;
	env?: Record<string, unknown>;
	jobs?: Record<string, Job>;
};

const load = () =>
	yaml.load(readFileSync(resolve(ROOT, WORKFLOW), "utf8")) as Workflow;

function job(name: string): Job {
	const found = load().jobs?.[name];
	if (!found) throw new Error(`${WORKFLOW} has no job ${name}`);
	return found;
}

// The commands of a `run` script: comment lines dropped, so a comment that
// quotes a guard (or a guard commented out) cannot satisfy a pin.
const commands = (script: string) =>
	script
		.split("\n")
		.filter((line) => !/^\s*#/.test(line))
		.join("\n");

const runOf = (j: Job, id?: string) =>
	String(
		(id ? j.steps?.find((s) => s.id === id) : j.steps?.find((s) => s.run))
			?.run ?? "",
	);

describe("unit-windows-nightly.yml (#5981)", () => {
	// Recurrence prevented: #4518 made the subset Windows leg a required check
	// by a maintainer decision. A full suite with a baseline of known reds must
	// never gain a pull_request or push trigger by accident: every PR would
	// carry its row and a baselined red would block merges.
	it("is scheduled and dispatchable only, so no pull request carries a row for it", () => {
		const on = load().on ?? {};
		expect(Object.keys(on).sort()).toEqual(["schedule", "workflow_dispatch"]);
		expect(load().permissions).toEqual({ contents: "read" });
	});

	// Recurrence prevented: the lane's reason to exist is that the 183-file
	// subset cannot find what nobody marked as Windows-shaped. A positional file
	// list, or a project filter, would quietly turn it back into a subset.
	it("runs every test file of every project, sharded, on windows-latest", () => {
		const suite = job("windows-suite");
		expect(suite["runs-on"]).toBe("windows-latest");
		const run = runOf(suite, "vitest");
		expect(run).toMatch(/vitest run --shard="\$SHARD\/\$SHARDS"/);
		expect(run).toContain("--reporter=json");
		expect(run).not.toMatch(/vitest run[^\n]*\btests\//);
		expect(run).not.toMatch(/--project|--exclude|--changed|--dir/);
		expect(suite.strategy?.["fail-fast"]).toBe(false);
		const shell = suite.steps?.find((s) => s.id === "vitest")?.shell;
		expect(shell).toBe("bash");
	});

	// Recurrence prevented: the comparison expects NIGHTLY_SHARDS results. A
	// matrix edited without it reads a healthy run as "k of N shards present"
	// every night (or a lost shard as complete).
	it("expects exactly as many shard results as the matrix starts", () => {
		const shards = job("windows-suite").strategy?.matrix?.shard ?? [];
		expect(shards).toEqual(shards.map((_, i) => i + 1));
		expect(load().env?.NIGHTLY_SHARDS).toBe(shards.length);
		const compare = runOf(job("windows-compare"), "compare");
		expect(compare).toContain('--expect-shards "$NIGHTLY_SHARDS"');
		expect(compare).toContain("--platform windows");
	});

	// Recurrence prevented: a floor above the real tree reds the comparison
	// every night; a floor far below it lets a shard that ran nothing read green.
	it(
		"floors the observed file count under the population and near it",
		() => {
			const compare = runOf(job("windows-compare"), "compare");
			const floor = Number(/--min-files (\d+)/.exec(compare)?.[1]);
			const population = listSourceFiles(resolve(ROOT, "tests"), {
				extensions: [".test.ts"],
				exclude: (relative) => relative.startsWith("fixtures/"),
			}).length;
			assertNonEmptyScan("test files under tests/", population, 1500);
			expect(floor).toBeLessThanOrEqual(population);
			expect(floor).toBeGreaterThanOrEqual(population * 0.9);
		},
		TREE_WALK_TIMEOUT_MS,
	);

	// Recurrence prevented: a red test must reach the comparison as data. A
	// shard step that fails on vitest's own status would leave its report
	// un-uploaded (the upload is `always()`, but the job would be red every
	// night with a baseline that is never empty), and a shard that wrote no
	// report must still fail rather than upload nothing.
	it("treats a red test as data but a missing report as a failed shard, and uploads on every outcome", () => {
		const suite = job("windows-suite");
		const run = runOf(suite, "vitest");
		// GitHub runs `shell: bash` with -e and pipefail (run 48351755906: the
		// pipeline's own red status ended the step before the exit code was
		// written, and the shard read as failed although its report existed).
		// `set +e` must come before the pipeline, in the shard step and in the
		// comparison.
		// The step's own comment names `set +e`, so read the commands only (a
		// comment quoting the needle must not satisfy the pin).
		const shardCommands = commands(run);
		expect(shardCommands).toMatch(/^\s*set \+e\s*$/m);
		expect(shardCommands.search(/^\s*set \+e\s*$/m)).toBeLessThan(
			shardCommands.indexOf("vitest run"),
		);
		const compareCommands = commands(runOf(job("windows-compare"), "compare"));
		expect(compareCommands).toMatch(/^\s*set \+e\s*$/m);
		expect(compareCommands.search(/^\s*set \+e\s*$/m)).toBeLessThan(
			compareCommands.indexOf("nightly-known-red.mjs"),
		);
		// Recurrence prevented (#6018 thread PRRT_kwDORt8rec7CB7ja): these three
		// were asserted over the raw script, so a commented-out guard still passed.
		expect(shardCommands).toContain('status="${PIPESTATUS[0]}"');
		expect(shardCommands).toContain(
			'echo "$status" > "$out/vitest-exit-code.txt"',
		);
		expect(shardCommands).toMatch(
			/-s "\$out\/vitest-results\.json"[\s\S]*exit 1/,
		);
		// Recurrence prevented (R5, #6018): the console log is the only record of
		// vitest's unhandled errors, and the comparison reads it from the shard's
		// folder by this name; without it every shard reads incomplete.
		expect(shardCommands).toMatch(
			/vitest run [^\n]*2>&1 \| tee "\$out\/vitest\.log"$/m,
		);
		const upload = suite.steps?.find((s) =>
			String(s.uses).startsWith("actions/upload-artifact@"),
		);
		expect(upload?.if).toBe("always()");
		expect(upload?.with?.name).toBe(
			"windows-nightly-results-${{ matrix.shard }}",
		);
		const download = job("windows-compare").steps?.find((s) =>
			String(s.uses).startsWith("actions/download-artifact@"),
		);
		// One folder per shard: `merge-multiple` would flatten them and the
		// comparison could no longer tell the shards apart.
		expect(download?.with?.pattern).toBe("windows-nightly-results-*");
		expect(download?.with?.["merge-multiple"]).toBeUndefined();
	});

	// Recurrence prevented (#4077): the job that runs branch code holds no
	// write scope. A branch dispatch is how the baseline is seeded, and it must
	// not file or close issues on the shared tracker.
	it("writes the tracking issue from one guarded job and nothing else holds a write scope", () => {
		const workflow = load();
		const writers = Object.entries(workflow.jobs ?? {}).filter(([, j]) =>
			Object.values(j.permissions ?? {}).includes("write"),
		);
		expect(writers.map(([name]) => name)).toEqual(["windows-nightly-notify"]);
		const notify = job("windows-nightly-notify");
		expect(notify.permissions).toEqual({ contents: "read", issues: "write" });
		expect(notify.if).toBe(
			"always() && (github.event_name == 'schedule' || github.ref == 'refs/heads/master')",
		);
		expect(notify["continue-on-error"]).toBe(true);
		expect(notify.needs).toBe("windows-compare");
		// The report the notifier reads is the one the comparison stages.
		const stage = job("windows-compare").steps?.find((s) =>
			String(s.uses).startsWith("actions/upload-artifact@"),
		);
		const read = notify.steps?.find((s) =>
			String(s.uses).startsWith("actions/download-artifact@"),
		);
		expect(stage?.with?.name).toBe("windows-nightly-report");
		expect(read?.with?.name).toBe("windows-nightly-report");
		expect(stage?.if).toBe("always()");
	});

	// Recurrence prevented: one issue per night. The tracker is keyed by one
	// fixed title, so the same new-failure set refreshes one issue.
	it("files one fixed-title nightly-drift issue and closes it when the night is clean", () => {
		const run = runOf(job("windows-nightly-notify"), undefined);
		const notifyRun = String(
			job("windows-nightly-notify").steps?.find((s) =>
				String(s.run).includes("upsert-tracking-issue"),
			)?.run ?? run,
		);
		expect(notifyRun.match(/^\s*TITLE=.*$/gm)).toHaveLength(1);
		expect(notifyRun).toContain("--label nightly-drift --body-file");
		expect(notifyRun).toContain("--clean --close-when-clean");
	});
	// Recurrence prevented (R1, #6018): a timeout is never a new failure, so a
	// hang moves only the count. A budget dropped or raised far above what the
	// four probe runs measured (tests/support/windows-nightly-timeouts.json)
	// makes the count meaningless: no budget leaves zero tolerance and a red
	// every night, an inflated one hides a mass hang.
	it("budgets the timed-out count above the measured runs and within twice the largest", () => {
		const compare = runOf(job("windows-compare"), "compare");
		const budget = Number(/--max-timeouts (\d+)/.exec(commands(compare))?.[1]);
		const measured = JSON.parse(
			readFileSync(
				resolve(ROOT, "tests/support/windows-nightly-timeouts.json"),
				"utf8",
			),
		) as { runs: { timedOut: number }[] };
		const largest = Math.max(...measured.runs.map((r) => r.timedOut));
		expect(measured.runs.length).toBeGreaterThanOrEqual(4);
		expect(budget).toBeGreaterThan(largest);
		expect(budget).toBeLessThanOrEqual(largest * 2);
	});

	// Recurrence prevented (R3, #6018): the cancel and crash handling was right
	// in the YAML and pinned nowhere. A comparison that gains continue-on-error
	// reads `success` to the notifier after a drift night and closes the
	// tracker; one without `if: !cancelled()` is skipped when a shard is
	// cancelled; a job without a timeout runs to GitHub's 360-minute default.
	it("keeps a failed, skipped or cancelled comparison from reading as success", () => {
		const compare = job("windows-compare");
		expect(compare.needs).toBe("windows-suite");
		expect(compare.if).toBe("${{ !cancelled() }}");
		expect(compare["continue-on-error"]).toBeUndefined();
		for (const step of compare.steps ?? [])
			expect(
				step["continue-on-error"],
				String(step.name ?? step.uses),
			).toBeUndefined();
		expect(job("windows-suite")["continue-on-error"]).toBeUndefined();
		expect(job("windows-suite")["timeout-minutes"]).toBe(120);
		expect(compare["timeout-minutes"]).toBe(10);
		expect(job("windows-nightly-notify")["timeout-minutes"]).toBe(5);
	});

	// Recurrence prevented (R3, #6018): a notifier that closes the tracker on
	// anything but a successful comparison (`else`, or `!= failure`) closes it
	// on a cancelled or skipped night. Close is reachable from one branch only,
	// under `= success`.
	it("closes the tracking issue only when the comparison succeeded", () => {
		const script = commands(
			String(
				job("windows-nightly-notify").steps?.find((s) =>
					String(s.run).includes("upsert-tracking-issue"),
				)?.run ?? "",
			),
		);
		expect(script).toMatch(/^if \[ "\$COMPARE_RESULT" = failure \]; then$/m);
		expect(script).toMatch(
			/^elif \[ "\$COMPARE_RESULT" = success \]; then\n\s+node scripts\/upsert-tracking-issue\.mjs [^\n]*--clean --close-when-clean\n/m,
		);
		expect(script).not.toMatch(/^else\b/m);
		expect(script.match(/--close-when-clean/g)).toHaveLength(1);
		expect(script.match(/^(?:el)?if /gm)).toHaveLength(2);
	});
});
