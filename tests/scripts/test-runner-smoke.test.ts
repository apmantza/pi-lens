/**
 * #5257, #6475: the nightly tool smoke asks each supported test runner for a
 * failing, a passing, a broken and a tool-less answer.
 *
 * Recurrence prevented: vitest 5 moved `--reporter=json` output into a file and
 * every per-edit test run read as passing; no nightly row held `TestRunnerClient`
 * to what it tells the agent. These cases pin the row population, the verdict of
 * each event, that a skip fails and a stated wrong answer stays exact, and that
 * the scheduled workflows run the layer.
 *
 * Boundary decision (flake-shape): no toolchain is spawned here. The live rows
 * run in the nightlies.
 */
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import yaml from "../../clients/deps/js-yaml.js";
import { HIDDEN_COMMAND } from "../../scripts/lib/smoke-absent.mjs";
import { TEST_RUNNER_DEFECTS } from "../../scripts/lib/test-runner-defects.mjs";
import {
	evaluateTestRunnerRow,
	judgeRun,
	TEST_RUNNER_EVENTS,
	TEST_RUNNER_ROWS,
} from "../../scripts/lib/test-runner-smoke.mjs";

const ROOT = resolve(import.meta.dirname, "../..");

const roots: string[] = [];
const newRoot = () => {
	const root = mkdtempSync(join(tmpdir(), "pi-lens-runner-rows-"));
	roots.push(root);
	return root;
};
afterEach(() => {
	for (const root of roots.splice(0))
		rmSync(root, { recursive: true, force: true });
});

const ROW = {
	id: "r",
	runner: "go",
	test: "a_test.go",
	testName: "TestA",
	hide: ["go"],
};
// What the client says when it starts a command the row hid.
const GONE = `Runner error: spawn ${HIDDEN_COMMAND} ENOENT`;

type Seen = {
	runner?: string;
	passed?: number;
	failed?: number;
	error?: string;
	completed?: boolean;
	didNotRun?: boolean;
	text?: string;
};
const kind = (event: string, seen: Seen) =>
	judgeRun(event, ROW, { runner: "go", ...seen }).kind;

describe("judgeRun", () => {
	it("a failing run is right only when the text names the test and its file", () => {
		const failing = (text: string, extra: Seen = {}) =>
			kind("failing", { failed: 1, text, ...extra });
		expect(failing("TestA at a_test.go:3")).toBe("ok");
		expect(failing("TestA")).toBe("wrong");
		expect(failing("a_test.go:3")).toBe("wrong");
		expect(failing("TestA a_test.go", { failed: 0 })).toBe("wrong");
		expect(failing("TestA a_test.go", { error: "x" })).toBe("wrong");
	});

	it("a passing run is right only as a completed pass that says passed", () => {
		expect(kind("passing", { completed: true, text: "1/1 passed" })).toBe("ok");
		expect(kind("passing", { completed: true, text: "" })).toBe("wrong");
		expect(kind("passing", { completed: false, text: "passed" })).toBe("wrong");
	});

	it.each(["broken", "absent"])(
		"a %s run is wrong when it reads as a run",
		(event) => {
			// The #5257 shape: an empty clean run.
			expect(kind(event, { passed: 0, failed: 0 })).toBe("wrong");
			expect(kind(event, { passed: 1, completed: true })).toBe("wrong");
		},
	);

	it("a broken run is right when the answer says it did not run", () => {
		expect(kind("broken", { didNotRun: true })).toBe("ok");
	});

	// #6797: a syntax error in a .NET test read as a run that never was, so the
	// commit gate held nothing.
	it("a broken .NET run is right only as a failed run that names the file", () => {
		const dotnet = TEST_RUNNER_ROWS.find((row) => row.id === "dotnet-test")!;
		const broken = (seen: Seen) =>
			judgeRun("broken", dotnet, { runner: "dotnet", ...seen }).kind;
		const text = basename(dotnet.test);
		expect(broken({ failed: 1, text })).toBe("ok");
		expect(broken({ failed: 1, text: "build failed" })).toBe("wrong");
		expect(broken({ failed: 0, text, didNotRun: true })).toBe("wrong");
	});

	// #6808 review: four absent cells passed with nothing hidden.
	it("an absent run is right only when the answer says a hidden command is gone", () => {
		const absent = (error: string) =>
			kind("absent", { didNotRun: true, error });
		expect(absent(GONE)).toBe("ok");
		expect(absent("Could not read go test output (no report)")).toBe("wrong");
		expect(absent("Runner error: spawn ./gradlew ENOENT")).toBe("wrong");
		// Windows finds no program before the spawn and names it itself.
		expect(absent("Runner error: spawn go ENOENT")).toBe(
			process.platform === "win32" ? "ok" : "wrong",
		);
		expect(kind("absent", { error: GONE })).toBe("wrong");
	});

	it("another runner than the row's is never right", () => {
		expect(kind("broken", { runner: "jest", didNotRun: true })).toBe("wrong");
	});
});

describe("evaluateTestRunnerRow", () => {
	const row = {
		...ROW,
		files: { "go.mod": "module a\n" },
		pass: "pass",
		fail: "fail",
		broken: "broken",
	};

	it("asks the four events, each with its own test content", async () => {
		const contents: string[] = [];
		const answers = {
			observe: async ({ testFile }: { testFile: string }) => {
				const content = readFileSync(testFile, "utf8");
				contents.push(content);
				return content === "pass"
					? { runner: "go", completed: true, text: "1/1 passed" }
					: {
							runner: "go",
							failed: content === "fail" ? 1 : 0,
							didNotRun: content === "broken",
							text: "TestA a_test.go",
						};
			},
			absent: async () => ({ runner: "go", didNotRun: true, error: GONE }),
		};
		const rows = await evaluateTestRunnerRow(row, { newRoot, ...answers });
		expect(contents).toEqual(["fail", "pass", "broken"]);
		expect(rows.map((r) => [r.runner, r.state])).toEqual(
			TEST_RUNNER_EVENTS.map((event) => [event, "pass"]),
		);
	});

	// #6475: rows that all skip read green.
	it("a missing toolchain fails all four events", async () => {
		const rows = await evaluateTestRunnerRow(
			{ ...row, needs: ["pi-lens-no-such-toolchain"] },
			{ newRoot, has: () => false },
		);
		expect(rows.map((r) => r.state)).toEqual(["fail", "fail", "fail", "fail"]);
		expect(rows[0].detail).toContain("pi-lens-no-such-toolchain");
	});

	it("a failed setup is setup-failed, and a thrown run is a failure", async () => {
		const setup = await evaluateTestRunnerRow(
			{ ...row, install: () => "no network" },
			{ newRoot },
		);
		expect(setup.map((r) => r.state)).toEqual(Array(4).fill("setup-failed"));
		const threw = await evaluateTestRunnerRow(row, {
			newRoot,
			observe: async () => {
				throw new Error("boom");
			},
			absent: async () => ({ runner: "go", didNotRun: true, error: GONE }),
		});
		expect(threw.map((r) => r.state)).toEqual(["fail", "fail", "fail", "pass"]);
	});

	it("a stated wrong answer is a known defect only while it stays the same", async () => {
		const answer = (seen: Seen) =>
			evaluateTestRunnerRow(
				{ ...row, id: "rspec", runner: "rspec" },
				{
					newRoot,
					observe: async () => ({ runner: "rspec", ...seen }),
					absent: async () => ({ runner: "rspec", didNotRun: true }),
				},
			).then((rows) => rows.find((r) => r.runner === "broken")?.state);
		expect(await answer({ passed: 0, failed: 1 })).toBe("known-defect");
		expect(await answer({ passed: 1, failed: 0 })).toBe("fail");
		expect(await answer({ passed: 0, failed: 0, didNotRun: true })).toBe(
			"fail",
		);
	});
});

describe("TEST_RUNNER_ROWS", () => {
	// The gradle client starts the wrapper, so hiding `gradle` alone proved nothing.
	it("hides the program the gradle client starts", () => {
		const gradle = TEST_RUNNER_ROWS.find((r) => r.id === "gradle-test");
		expect(gradle?.hide).toContain("gradlew");
	});

	// #6808 review: vitest's and jest's answer names no tool, hidden or not.
	it.each(["vitest", "jest"])(
		"states the %s absent answer only while its fetch is off",
		async (runner) => {
			const row = TEST_RUNNER_ROWS.find((r) => r.id === `${runner}-latest`);
			const state = async (offline: boolean) => {
				const rows = await evaluateTestRunnerRow(
					{ ...row!, install: undefined, version: undefined },
					{
						newRoot,
						observe: async () => ({ runner }),
						absent: async () => ({
							runner,
							passed: 0,
							failed: 0,
							didNotRun: true,
							offline,
							error: `Could not read ${runner} test output (no report)`,
						}),
					},
				);
				return rows.find((r) => r.runner === "absent")?.state;
			};
			expect(row?.absentExtra).toEqual({ npm_config_offline: "true" });
			expect(await state(true)).toBe("known-defect");
			expect(await state(false)).toBe("fail");
		},
	);

	it("has one row for every runner the client supports", () => {
		const client = readFileSync(
			resolve(ROOT, "clients/test-runner-client.ts"),
			"utf8",
		);
		const supported = [
			...client
				.slice(client.indexOf("const RUNNERS"))
				.split("\n};")[0]
				.matchAll(/^\t"?([a-z]+)"?: \{$/gm),
		].map((match) => match[1]);
		expect(TEST_RUNNER_ROWS.map((r) => r.runner).sort()).toEqual(
			supported.sort(),
		);
	});

	it("states defects only for rows and events that exist", () => {
		const cells = TEST_RUNNER_ROWS.flatMap((r) =>
			TEST_RUNNER_EVENTS.map((event) => `${r.id}/${event}`),
		);
		expect(
			Object.keys(TEST_RUNNER_DEFECTS).filter((key) => !cells.includes(key)),
		).toEqual([]);
	});

	it("installs vitest and jest at their latest version, never the repo pin", () => {
		const source = readFileSync(
			resolve(ROOT, "scripts/lib/test-runner-smoke.mjs"),
			"utf8",
		);
		expect(source).toContain("`${pkg}@latest`");
		expect(source).not.toMatch(/vitest@\^?\d/);
	});
});

type Workflow = {
	jobs: Record<string, { steps: Array<{ id?: string; run?: string }> }>;
};
const steps = (file: string) =>
	Object.values(
		(
			yaml.load(
				readFileSync(resolve(ROOT, ".github/workflows", file), "utf8"),
			) as Workflow
		).jobs,
	).flatMap((job) => job.steps);

describe("scheduled workflows", () => {
	it("the Tool layer step runs every row, with the provisioned tools on PATH", () => {
		const run =
			steps("tool-smoke.yml").find((step) => step.id === "tool_layer")?.run ??
			"";
		expect(run).toContain("smoke-tools.mjs --test-runners --verbose");
		const exported = 'export PATH="$RUNNER_TEMP/linters/bin:';
		// Without this, a deleted export gives -1, which is below every position.
		expect(run).toContain(exported);
		expect(run.indexOf(exported)).toBeLessThan(run.indexOf("--test-runners"));
		expect(run).toContain("set -o pipefail");
		// Every command runs; a red one must not hide the next, nor be lost.
		const commands = run
			.split("\n")
			.map((line) => line.trim())
			.filter((line) => /^(?:node|npm) /.test(line));
		expect(commands.length).toBeGreaterThanOrEqual(2);
		expect(commands.filter((line) => !line.endsWith("|| status=1"))).toEqual(
			[],
		);
		expect(run).toContain('exit "$status"');
	});

	// A skip fails, so Windows names the rows whose tools it has.
	it("the Windows step names rows that exist", () => {
		const run =
			steps("tool-smoke-windows.yml").find((step) => step.id === "test_runners")
				?.run ?? "";
		const named = /--test-runners ([a-z -]+) --verbose/.exec(run)?.[1] ?? "";
		const ids = TEST_RUNNER_ROWS.map((r) => r.id);
		expect(named.split(" ")).toEqual([
			"vitest-latest",
			"jest-latest",
			"pytest-latest",
			"go-test",
		]);
		expect(named.split(" ").filter((name) => !ids.includes(name))).toEqual([]);
	});
});
