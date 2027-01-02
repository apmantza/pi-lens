/**
 * #6797: a run that executed no test is not a pass.
 *
 * Every output here was captured from the real tool
 * (`tests/fixtures/test-runner-zero/README.md`). The real client and the real
 * turn-end owner run; only the child process is faked. A new file: no existing
 * one drives `startTurnEndTests` with the real client over captured output.
 */
import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import "../support/trusted-project.js";

const spawned = vi.hoisted(() => ({
	stdout: "",
	stderr: "",
	status: 0,
	/** What the run of a second test file, `other_test`, prints as it fails. */
	other: "",
	/** When set, the run of `other_test` never ends: this cuts the batch. */
	cut: undefined as (() => void) | undefined,
}));
import { getDegradationSummary } from "../../clients/degradation-ledger.js";
import {
	safeSpawnAsync,
	setAmbientAbortSignal,
} from "../../clients/safe-spawn.js";
vi.mock("../../clients/safe-spawn.js", async (importOriginal) => ({
	...(await importOriginal<typeof import("../../clients/safe-spawn.js")>()),
	safeSpawnAsync: vi.fn(async (_command: string, args: string[]) => {
		const { other, cut, ...own } = spawned;
		if (cut && args.some((arg) => arg.includes("other_test"))) {
			// After the sibling's run has settled.
			await new Promise((resolve) => setImmediate(resolve));
			cut();
			await new Promise(() => {});
		}
		return other && args.some((arg) => arg.includes("other_test"))
			? { stdout: other, stderr: "", status: 1 }
			: own;
	}),
}));

import { CacheManager } from "../../clients/cache-manager.js";
import { mergeGitGuardTestFailure } from "../../clients/git-guard.js";
import { projectCodeAdmission } from "../../clients/project-code-admission.js";
import type { TestRunnerFindingsCache } from "../../clients/project-diagnostics/runner-adapters/runner-findings.js";
import { peekTestFindings } from "../../clients/runtime-context.js";
import { RuntimeCoordinator } from "../../clients/runtime-coordinator.js";
import { RUNNERS, TestRunnerClient } from "../../clients/test-runner-client.js";
import { startTurnEndTests } from "../../clients/turn-end/test-runs.js";
import { setupTestEnvironment } from "./test-utils.js";

const FIXTURES = path.join(
	path.dirname(fileURLToPath(import.meta.url)),
	"..",
	"fixtures",
	"test-runner-zero",
);
const fixture = (name: string): string =>
	fs.readFileSync(path.join(FIXTURES, name), "utf8");

const PROJECTS: Record<string, { files: string[]; test: string }> = {
	cargo: { files: ["Cargo.toml", "src/lib.rs"], test: "tests/calc_test.rs" },
	go: { files: ["go.mod", "a.go"], test: "a_test.go" },
	maven: { files: ["pom.xml"], test: "src/test/java/CalcTest.java" },
	gradle: {
		files: ["settings.gradle", "build.gradle", "gradlew"],
		test: "src/test/java/CalcTest.java",
	},
	rspec: { files: [".rspec"], test: "spec/calc_spec.rb" },
	minitest: { files: ["Gemfile"], test: "test/calc_test.rb" },
};

let env: ReturnType<typeof setupTestEnvironment>;
let cwd: string;
beforeEach(() => {
	env = setupTestEnvironment("pi-lens-zero-");
	cwd = env.tmpDir;
	spawned.stderr = "";
	spawned.other = "";
	spawned.cut = undefined;
});
afterEach(() => {
	setAmbientAbortSignal(undefined);
	env.cleanup();
});

function write(rel: string, content = "x\n"): string {
	const file = path.join(cwd, rel);
	fs.mkdirSync(path.dirname(file), { recursive: true });
	fs.writeFileSync(file, content);
	return file;
}

function project(runner: string): string {
	for (const file of PROJECTS[runner].files) write(file);
	return write(PROJECTS[runner].test);
}

/** Gradle's report directory: its XML, or the binary store alone. */
function gradleReport(xml?: string): void {
	write("build/test-results/test/binary/output-events.bin");
	if (xml) write("build/test-results/test/TEST-CalcTest.xml", fixture(xml));
}

/**
 * One `gradle test` for a file of module `a` that also covers a file in each of
 * `covered`. A module's report is a fixture, "zero", literal XML or nothing.
 */
async function runModules(
	reports: Record<string, string | undefined>,
	covered: string[],
) {
	spawned.stdout = fixture("gradle-pass.txt");
	spawned.status = 0;
	for (const file of PROJECTS.gradle.files) write(file);
	for (const [module, report] of Object.entries(reports)) {
		write(`${module}/build.gradle`);
		if (report === undefined) continue;
		write(
			`${module}/build/test-results/test/TEST-CalcTest.xml`,
			report === "zero"
				? '<testsuite name="CalcTest" tests="0" skipped="0">\n'
				: report.startsWith("<")
					? report
					: fixture(`gradle-${report}.xml`),
		);
	}
	const test = write("a/src/test/java/CalcTest.java");
	return new TestRunnerClient(false).runTestFileAsync(test, cwd, {
		runner: "gradle",
		config: RUNNERS.gradle,
		alsoCovers: covered.map((module, i) =>
			write(`${module}/src/test/java/Other${i}Test.java`),
		),
	});
}

async function run(runner: string, output: string, status = 0) {
	spawned.stdout = output;
	spawned.status = status;
	const test = project(runner);
	return new TestRunnerClient(false).runTestFileAsync(test, cwd, {
		runner,
		config: RUNNERS[runner],
	});
}

describe("#6797 what a green run counts", () => {
	it.each<[string, string, number, number]>([
		["cargo", "cargo-pass.txt", 1, 0],
		["cargo", "cargo-zero.txt", 0, 0],
		["cargo", "cargo-filtered.txt", 0, 0],
		["cargo", "cargo-ignored.txt", 0, 1],
		["go", "go-pass.txt", 1, 0],
		["go", "go-cached.txt", 1, 0],
		["go", "go-zero.txt", 0, 0],
		["go", "go-cached-zero.txt", 0, 0],
		["go", "go-nofiles.txt", 0, 0],
		["maven", "mvn-pass.txt", 1, 0],
		["maven", "mvn-zero.txt", 0, 0],
		["maven", "mvn-nosource.txt", 0, 0],
		["maven", "mvn-skipflag.txt", 0, 0],
		["maven", "mvn-skipped.txt", 0, 1],
		["rspec", "rspec-pass.txt", 1, 0],
		["rspec", "rspec-zero.txt", 0, 0],
		["rspec", "rspec-pending.txt", 0, 1],
		["minitest", "minitest-pass.txt", 1, 0],
		["minitest", "minitest-zero.txt", 0, 0],
		["minitest", "minitest-skip.txt", 0, 1],
		["gradle", "gradle-nosource.txt", 0, 0],
	])("%s %s", async (runner, file, passed, skipped) => {
		// A stale report must not answer for a task gradle did not run.
		if (file === "gradle-nosource.txt") gradleReport("gradle-pass.xml");
		const result = await run(runner, fixture(file));
		expect(result).toMatchObject({ passed, failed: 0, skipped });
	});

	it.each<[string, string | undefined, number, number]>([
		["gradle-pass.txt", "gradle-pass.xml", 1, 0],
		["gradle-uptodate.txt", "gradle-pass.xml", 1, 0],
		["gradle-fromcache.txt", "gradle-pass.xml", 1, 0],
		["gradle-skipped.txt", "gradle-ignored.xml", 0, 1],
	])("gradle %s with report %s", async (file, xml, passed, skipped) => {
		gradleReport(xml);
		const result = await run("gradle", fixture(file));
		expect(result).toMatchObject({ passed, failed: 0, skipped });
	});

	it("keeps the pass for a green gradle run with no report to read", async () => {
		expect((await run("gradle", fixture("gradle-pass.txt"))).passed).toBe(1);
	});

	// A build with XML reports off leaves the folder; its hold needs a way out.
	it("keeps the pass when gradle's report folder holds no XML", async () => {
		gradleReport();
		const result = await run("gradle", fixture("gradle-zero-allowed.txt"));
		expect(result).toMatchObject({ passed: 1, failed: 0 });
	});

	it("reads zero from a gradle report that counts none", async () => {
		gradleReport();
		write(
			"build/test-results/test/TEST-CalcTest.xml",
			'<testsuite name="CalcTest" tests="0" skipped="0">\n',
		);
		const result = await run("gradle", fixture("gradle-pass.txt"));
		expect(result).toMatchObject({ passed: 0, failed: 0 });
	});

	// A report that cannot be opened is unread, never a runner crash.
	it.each([
		["folder is a file", "build/test-results/test"],
		["file is a folder", "build/test-results/test/TEST-CalcTest.xml/x"],
	])("keeps the pass when gradle's report %s", async (_what, file) => {
		write(file);
		const result = await run("gradle", fixture("gradle-pass.txt"));
		expect(result).toMatchObject({ passed: 1, failed: 0 });
		expect(result.error).toBeUndefined();
		expect(getDegradationSummary().map((group) => group.kind)).toContain(
			"test-report-unread",
		);
	});

	it.each([
		["printed no task line (`-q`)", "gradle-pass.xml", 1],
		["a report in another shape", "gradle-ignored.xml", 1],
	])("gradle that %s", async (what, xml, passed) => {
		gradleReport(xml);
		if (what.startsWith("a report"))
			write("build/test-results/test/TEST-Other.xml", "<testsuite/>\n");
		expect((await run("gradle", "")).passed).toBe(passed);
	});

	it("records nothing when gradle keeps its reports elsewhere", async () => {
		const unread = () =>
			getDegradationSummary().find((g) => g.kind === "test-report-unread")
				?.count ?? 0;
		const before = unread();
		await run("gradle", "> Task :app:testDebugUnitTest\n");
		expect(unread()).toBe(before);
	});

	// A linked device reads as empty; only the bounded reader calls it unread.
	it.skipIf(process.platform === "win32")(
		"records a gradle report that is not a regular file",
		async () => {
			gradleReport();
			fs.symlinkSync(
				"/dev/null",
				path.join(cwd, "build/test-results/test/TEST-CalcTest.xml"),
			);
			const unread = () =>
				getDegradationSummary().find((g) => g.kind === "test-report-unread")
					?.count ?? 0;
			const before = unread();
			const result = await run("gradle", fixture("gradle-pass.txt"));
			expect(result).toMatchObject({ passed: 1, failed: 0 });
			expect(unread()).toBe(before + 1);
		},
	);

	// A report holds the tests' output, so no size of it may lose the counts.
	it("reads the counts of a report past the project file limit", async () => {
		gradleReport();
		write(
			"build/test-results/test/TEST-CalcTest.xml",
			`<testsuite name="CalcTest" tests="0" skipped="0">\n${"x".repeat(9 * 1024 * 1024)}`,
		);
		const result = await run("gradle", fixture("gradle-pass.txt"));
		expect(result).toMatchObject({ passed: 0, failed: 0 });
	});

	it.each<[string, string | undefined, string | undefined, number, number]>([
		["a pass beside skips only", "ignored", "pass", 1, 1],
		["zero beside a module with no reports", "zero", undefined, 1, 0],
		["zero beside an unread report", "zero", "<testsuite/>\n", 1, 0],
		["zero in every module", "zero", "zero", 0, 0],
		["a pass beside a module with no reports", "pass", undefined, 1, 0],
	])(
		"gradle run over two modules: %s",
		async (_what, a, b, passed, skipped) => {
			const result = await runModules({ a, b }, ["b"]);
			expect(result).toMatchObject({ passed, failed: 0, skipped });
		},
	);

	it("reads a module's reports once for two files in it", async () => {
		const result = await runModules({ a: "ignored" }, ["a"]);
		expect(result).toMatchObject({ passed: 0, skipped: 1 });
	});

	it("reads only its own module for a single gradle file", async () => {
		const result = await runModules({ a: "ignored", b: "pass" }, []);
		expect(result).toMatchObject({ passed: 0, skipped: 1 });
	});

	it("keeps the pass when ignored cargo tests sit beside an uncounted target", async () => {
		const output = `${fixture("cargo-ignored.txt")}     Running tests/own.rs (target/debug/own)\n`;
		expect((await run("cargo", output)).passed).toBe(1);
	});

	it.each([
		["rspec", "0 examples, 0 failures\n", "rspec-pass.txt"],
		[
			"minitest",
			"0 runs, 0 assertions, 0 failures, 0 errors\n",
			"minitest-pass.txt",
		],
	])(
		"%s: a summary the tests print does not count",
		async (r, printed, file) => {
			expect((await run(r, printed + fixture(file))).passed).toBe(1);
			spawned.stderr = printed;
			expect((await run(r, fixture(file))).passed).toBe(1);
		},
	);

	it("asks maven for the counts a quiet run drops", async () => {
		await run("maven", "");
		expect(vi.mocked(safeSpawnAsync).mock.lastCall?.[1]).toContain("-B");
		expect(vi.mocked(safeSpawnAsync).mock.lastCall?.[1]).not.toContain("-q");
	});

	it("keeps the pass when a cargo target printed no count", async () => {
		// A `harness = false` target prints its `Running` line and no summary.
		const output = `${fixture("cargo-zero.txt")}     Running tests/own.rs (target/debug/own)\n`;
		expect((await run("cargo", output)).passed).toBe(1);
	});

	it("keeps a crashed cargo target a failure, zeros elsewhere", async () => {
		const output = `${fixture("cargo-zero.txt")}     Running tests/own.rs (target/debug/own)\nerror: test failed\n`;
		expect((await run("cargo", output, 101)).failed).toBe(1);
	});

	it.each([
		["maven", "mvn-nosource.txt", "[ERROR] compilation failed\n"],
		["go", "go-nofiles.txt", "error: setup failed\n"],
		["gradle", "gradle-nosource.txt", "error: the daemon disappeared\n"],
	])(
		"%s: a no-test marker does not make a red run a verdict",
		async (r, f, e) => {
			expect((await run(r, fixture(f) + e, 1)).error).toBe(
				`Runner ${r} exited with 1`,
			);
		},
	);

	it("names a maven failure by its ERROR line", async () => {
		const output = `[INFO] Building error-codes 1\n${fixture("mvn-fail.txt")}`;
		const result = await run("maven", output, 1);
		expect(result.failures[0].message).toMatch(/^\[ERROR\] Tests run: 1/);
	});
});

/** One turn end over the edited test file, with the commit gate on. */
async function turnEnd(
	runner: string,
	output: string,
	unread?: string,
	others: string[] = [],
) {
	spawned.stdout = output;
	spawned.status = 0;
	const test = project(runner);
	const runtime = new RuntimeCoordinator();
	runtime.projectRoot = cwd;
	const cacheManager = new CacheManager(false);
	// A failure from an earlier turn holds the commit.
	mergeGitGuardTestFailure(cacheManager, cwd, runtime, "earlier failure", [
		test,
	]);
	if (unread)
		cacheManager.writeCache("test-runner-findings", { content: unread }, cwd);
	const lines: string[] = [];
	let stored: () => void = () => {};
	const done = new Promise<void>((resolve) => {
		stored = resolve;
	});
	await startTurnEndTests(
		{
			runtime,
			cacheManager,
			testRunnerClient: new TestRunnerClient(false),
			getFlag: (name) => name === "lens-guard",
			dbg: (line) => {
				lines.push(line);
				if (
					/all tests passed|no completed test|failure\(s\) cached|partial test batch/.test(
						line,
					)
				)
					stored();
			},
		},
		{
			cwd,
			files: [test, ...others.map((other) => write(other))],
			cascadeResults: [],
			admission: projectCodeAdmission(cwd),
		},
	);
	await done;
	return {
		lines,
		cacheManager,
		record: cacheManager.readCache<TestRunnerFindingsCache>(
			"test-runner-findings",
			cwd,
		)?.data,
		held: cacheManager.readCache<{ testFailureFiles?: string[] }>(
			"turn-end-findings",
			cwd,
		)?.data?.testFailureFiles,
	};
}

describe("#6797 a zero-test run at turn end", () => {
	it.each([
		["cargo", "cargo-zero.txt", "0 skipped"],
		["maven", "mvn-zero.txt", "0 skipped"],
		["gradle", "gradle-nosource.txt", "0 skipped"],
		["minitest", "minitest-skip.txt", "1 skipped"],
	])("%s says so and lifts no hold", async (runner, file, skipped) => {
		const { record, held, lines, cacheManager } = await turnEnd(
			runner,
			fixture(file),
		);
		expect(lines.join("\n")).toContain("NONE 0p/0f");
		expect(record?.content).toBe(
			`[Tests] ∅ No test ran (${skipped}) — ${runner}. This is not a pass.`,
		);
		expect(record?.runnerErrorOnly).toBe(true);
		expect(held).toHaveLength(1);
		const told = peekTestFindings(cacheManager, cwd)?.messages[0].content;
		expect(told).toContain("Note from last turn's test run (advisory");
	});

	it("never replaces a finding nobody has read", async () => {
		const { record } = await turnEnd(
			"cargo",
			fixture("cargo-zero.txt"),
			"unread failure",
		);
		expect(record?.content).toBe("unread failure");
	});

	it("is named beside another file's failure, which alone holds", async () => {
		spawned.other = "1 runs, 1 assertions, 1 failures, 0 errors, 0 skips\n";
		const { record } = await turnEnd(
			"minitest",
			fixture("minitest-skip.txt"),
			undefined,
			["test/other_test.rb"],
		);
		expect(record?.content).toContain("1/1 failed");
		expect(record?.content).toContain("No test ran (1 skipped) — minitest");
		expect(record?.runnerErrorOnly).toBeFalsy();
	});

	it("is told beside the targets the batch was cut out of", async () => {
		const controller = new AbortController();
		setAmbientAbortSignal(controller.signal);
		spawned.cut = () => controller.abort();
		const { record } = await turnEnd(
			"minitest",
			fixture("minitest-skip.txt"),
			undefined,
			["test/other_test.rb"],
		);
		expect(record?.content).toMatch(
			/^\[Tests\] ∅ No test ran \(1 skipped\) — minitest\. This is not a pass\.\n\n1 test target\(s\) did not finish/,
		);
		expect(record?.runnerErrorOnly).toBe(true);
	});

	it("a run that counted a pass says nothing and lifts the hold", async () => {
		const { record, held } = await turnEnd("cargo", fixture("cargo-pass.txt"));
		expect(record?.content).toBe("");
		expect(held ?? []).toHaveLength(0);
	});
});
