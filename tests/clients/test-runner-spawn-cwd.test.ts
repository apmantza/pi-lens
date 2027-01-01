/**
 * #2871 — the test-runner child takes its cwd from `resolveToolCwd`.
 *
 * Recurrence this file prevents (AGENTS.md defect shape 40, "a tool root
 * resolved at a different seam than its child spawn"): `runTestFileAsync`
 * handed `safeSpawnAsync` the DISPATCH root and built `RUNNERS.go.args`
 * against it, so a `.go` file in a nested module ran
 * `go test -run . ./tools/tapctl/internal/lightning` from a root module that
 * does not own that package. Measured on master with a fake `go` recording
 * its cwd and argv:
 *
 *   go	cwd=<repo root>	argv=test -run . ./tools/tapctl/internal/lightning
 *
 * Everything below drives the REAL `runTestFileAsync` — the real selection of
 * markers, the real seam, the real arg builders — and fakes only the process
 * boundary (`safeSpawnAsync`), which is where the child's cwd and argv are
 * observed. A real spawn would add nothing this cannot see and would need
 * `flake-shape-ratchet` admission for a shape the fix does not require.
 */

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type {
	SafeSpawnOptions,
	SpawnResult,
} from "../../clients/safe-spawn.js";

type SafeSpawnAsync = (
	command: string,
	args: string[],
	options?: SafeSpawnOptions,
) => Promise<SpawnResult>;

const spawned: Array<{ command: string; args: string[]; cwd?: string }> = [];
let spawnResult: SpawnResult = { stdout: "", stderr: "", status: 0 };

const { findGlobalBinary, safeSpawnAsync, logExtension } = vi.hoisted(() => ({
	findGlobalBinary: vi.fn(async () => undefined),
	safeSpawnAsync: vi.fn<SafeSpawnAsync>(),
	logExtension: vi.fn(),
}));

// The no-argument `importOriginal()` pass-through is the idiom
// `tests/config/vi-mock-export-sweep.test.ts` recognises as complete (#2784):
// a type-argument spelling reads to that scan as a factory that drops every
// other export.
vi.mock("../../clients/package-manager.js", async (importOriginal) => ({
	...(await importOriginal()),
	findGlobalBinary,
}));
vi.mock("../../clients/safe-spawn.js", async (importOriginal) => ({
	...(await importOriginal()),
	safeSpawnAsync,
}));
vi.mock("../../clients/extension-log.js", async (importOriginal) => ({
	...(await importOriginal()),
	logExtension,
}));

import { loadAstGrepNapi } from "../../clients/deps/ast-grep-napi.js";
import { CacheManager } from "../../clients/cache-manager.js";
import { resetDegradationLedger } from "../../clients/degradation-ledger.js";
import { projectCodeAdmission } from "../../clients/project-code-admission.js";
import { setProjectTrustState } from "../../clients/project-trust.js";
import { RuntimeCoordinator } from "../../clients/runtime-coordinator.js";
import {
	startTurnEndTests,
	type TestRunTurn,
} from "../../clients/turn-end/test-runs.js";
import { setAmbientAbortSignal } from "../../clients/safe-spawn.js";
import { RUNNERS, TestRunnerClient } from "../../clients/test-runner-client.js";
import { removeTempDirSync } from "./test-utils.js";

const dirs: string[] = [];

beforeEach(() => {
	spawned.length = 0;
	spawnResult = { stdout: "", stderr: "", status: 0 };
	safeSpawnAsync.mockImplementation(async (command, args, options) => {
		spawned.push({ command, args, cwd: options?.cwd });
		return spawnResult;
	});
	logExtension.mockClear();
	// The seam's once-per-resolution-key log throttle rides the degradation
	// ledger's generation, so every case starts with a fresh latch — which is
	// what makes the once-per-key assertion below mean anything.
	resetDegradationLedger();
});

afterEach(() => {
	for (const dir of dirs.splice(0)) removeTempDirSync(dir);
});

function makeRoot(prefix: string): string {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
	dirs.push(dir);
	// The seam's fallbacks are `$HOME`-capped; a fixture under the OS temp
	// root is outside `$HOME`, which is what makes the out-of-tree case below
	// reach the home-cap branch.
	return fs.realpathSync.native(dir);
}

function write(root: string, relative: string, content = "\n"): string {
	const target = path.join(root, relative);
	fs.mkdirSync(path.dirname(target), { recursive: true });
	fs.writeFileSync(target, content);
	return target;
}

function toolCwdLines(): string[] {
	return logExtension.mock.calls
		.map(([entry]) => entry as { subsystem?: string; message?: string })
		.filter((entry) => entry.subsystem === "tool-cwd")
		.map((entry) => entry.message ?? "");
}

describe("#2871 the test-runner child's cwd comes from resolveToolCwd", () => {
	it("runs a nested Go module's test from that module, with a module-relative package", async () => {
		const root = makeRoot("pi-lens-2871-go-");
		write(root, "go.mod", "module example.com/x\n");
		const module = path.join(root, "tools", "tapctl");
		write(root, "tools/tapctl/go.mod", "module example.com/tapctl\n");
		const testFile = write(
			root,
			"tools/tapctl/internal/lightning/bolt_test.go",
			"package lightning\n",
		);

		await new TestRunnerClient(false).runTestFileAsync(
			testFile,
			root,
			"go",
			RUNNERS.go,
		);

		expect(spawned).toHaveLength(1);
		expect(spawned[0].cwd).toBe(module);
		expect(spawned[0].args).toEqual([
			"test",
			"-run",
			".",
			"./internal/lightning",
		]);
		// Observability: one `tool-cwd` line per resolution key per session,
		// naming the marker that decided it.
		expect(toolCwdLines()).toEqual([
			`cwd runner go cwd=${module} reason=marker:go.mod`,
		]);
	});

	it("logs the resolution once per key, not once per run", async () => {
		const root = makeRoot("pi-lens-2871-once-");
		write(root, "go.mod", "module example.com/x\n");
		write(root, "tools/tapctl/go.mod", "module example.com/tapctl\n");
		const testFile = write(
			root,
			"tools/tapctl/internal/lightning/bolt_test.go",
			"package lightning\n",
		);

		const client = new TestRunnerClient(false);
		await client.runTestFileAsync(testFile, root, "go", RUNNERS.go);
		await client.runTestFileAsync(testFile, root, "go", RUNNERS.go);

		expect(spawned).toHaveLength(2);
		expect(toolCwdLines()).toHaveLength(1);
	});

	it("keeps a wrapper-launched Gradle build at the directory that owns the wrapper", async () => {
		// The refusal #2870 relies on: `RUNNERS.gradle.command` is the literal
		// `./gradlew`, so a cwd moved to a module carrying only
		// `build.gradle.kts` would be `spawn ./gradlew ENOENT`.
		const root = makeRoot("pi-lens-2871-gradle-");
		write(root, "build.gradle.kts");
		write(root, "gradlew", "#!/bin/sh\n");
		write(root, "app/gw/build.gradle.kts");
		const testFile = write(
			root,
			"app/gw/src/test/java/com/x/FooTest.java",
			"class FooTest {}\n",
		);

		await new TestRunnerClient(false).runTestFileAsync(
			testFile,
			root,
			"gradle",
			RUNNERS.gradle,
		);

		expect(spawned[0].cwd).toBe(root);
		// The command is resolved against the child's cwd, so the invariant is
		// "the launcher exists where the child runs" — what an ENOENT would
		// have proven.
		expect(fs.existsSync(path.join(spawned[0].cwd!, "gradlew"))).toBe(true);
	});

	it("runs a self-contained Gradle module that carries its own wrapper from that module", async () => {
		const root = makeRoot("pi-lens-2871-gradle-nested-");
		write(root, "build.gradle.kts");
		write(root, "gradlew", "#!/bin/sh\n");
		const module = path.join(root, "app", "gw");
		write(root, "app/gw/build.gradle.kts");
		write(root, "app/gw/gradlew", "#!/bin/sh\n");
		const testFile = write(
			root,
			"app/gw/src/test/java/com/x/FooTest.java",
			"class FooTest {}\n",
		);

		await new TestRunnerClient(false).runTestFileAsync(
			testFile,
			root,
			"gradle",
			RUNNERS.gradle,
		);

		expect(spawned[0].cwd).toBe(module);
		expect(fs.existsSync(path.join(spawned[0].cwd!, "gradlew"))).toBe(true);
	});

	// Review round 2, F6: the two cases that used to sit here — an
	// out-of-tree file clamped back to the dispatch root, and the bounded
	// `tool-cwd-resolution` row that recorded the refusal — are gone with the
	// clamp itself. Neither could fire in a live session: the one production
	// caller filters every target through `isExcludedTestTarget`, which fails
	// closed out of tree (#2522), and the seam only answers outside the
	// dispatch root for a file that is already outside it. They were a guard
	// against a caller that does not exist and a record nothing could observe.

	// Review round 3, F7. Two `configFiles` members are CONTENT-conditional in
	// detection — `pytest` accepts `pyproject.toml` only with
	// `[tool.pytest.ini_options]`, `phpunit` accepts `composer.json` only with
	// a `phpunit/phpunit` dependency — but the cwd seam walks basenames, so
	// handing the table over verbatim anchored the child on the very file the
	// detector had REFUSED as evidence. Round 2's dispatch-root re-probe is
	// what made it reachable end to end: detection succeeds at the root, and
	// the spawn walk then stops below it on the rejected marker. Measured with
	// a fake phpunit recording its own cwd: `<root>/app`, `NO phpunit.xml IN
	// CWD`, where master ran in `<root>` with the config found. phpunit reads
	// `phpunit.xml` from its cwd only, so that child has no bootstrap and no
	// autoloader, and its fatal error reaches the agent as a test failure.
	it("does not anchor the phpunit child on a composer.json the detector rejected", async () => {
		const root = makeRoot("pi-lens-2879-f7-phpunit-");
		write(root, "phpunit.xml", "<phpunit bootstrap='vendor/autoload.php'/>\n");
		write(root, "app/composer.json", '{"require":{"monolog/monolog":"^3"}}\n');
		const testFile = write(root, "app/tests/ThingTest.php", "<?php\n");

		await new TestRunnerClient(false).runTestFileAsync(
			testFile,
			root,
			"phpunit",
			RUNNERS.phpunit,
		);

		expect(spawned[0].cwd).toBe(root);
		// The invariant, not just the path: the child runs where its config is.
		expect(fs.existsSync(path.join(spawned[0].cwd!, "phpunit.xml"))).toBe(true);
	});

	it("still anchors the phpunit child on a module that carries its own phpunit.xml", async () => {
		// The markers are narrowed, not removed: real phpunit evidence in a
		// module still moves the child there.
		const root = makeRoot("pi-lens-2879-f7-phpunit-nested-");
		write(root, "phpunit.xml", "<phpunit/>\n");
		const module = path.join(root, "app");
		write(root, "app/phpunit.xml", "<phpunit/>\n");
		const testFile = write(root, "app/tests/ThingTest.php", "<?php\n");

		await new TestRunnerClient(false).runTestFileAsync(
			testFile,
			root,
			"phpunit",
			RUNNERS.phpunit,
		);

		expect(spawned[0].cwd).toBe(module);
	});

	it("does not anchor the pytest child on a pyproject.toml the detector rejected", async () => {
		const root = makeRoot("pi-lens-2879-f7-pytest-");
		write(root, "pytest.ini", "[pytest]\n");
		// No `[tool.pytest.ini_options]`: an anchor for the language, never
		// pytest configuration.
		write(root, "svc/pyproject.toml", "[project]\nname='svc'\n");
		const testFile = write(
			root,
			"svc/tests/test_thing.py",
			"def test_x():\n    pass\n",
		);

		await new TestRunnerClient(false).runTestFileAsync(
			testFile,
			root,
			"pytest",
			RUNNERS.pytest,
		);

		expect(spawned[0].cwd).toBe(root);
		expect(fs.existsSync(path.join(spawned[0].cwd!, "pytest.ini"))).toBe(true);
	});

	it("keeps the failed-target ledger keyed on the dispatch root", async () => {
		// One `cwd` used to do six jobs here. The ledger `getTestRunTarget`
		// reads is keyed by the dispatch root; keying it by the resolved module
		// instead would make a recorded failure unfindable from the turn that
		// selects targets.
		const root = makeRoot("pi-lens-2871-ledger-");
		write(root, "go.mod", "module example.com/x\n");
		write(root, "tools/tapctl/go.mod", "module example.com/tapctl\n");
		const testFile = write(
			root,
			"tools/tapctl/internal/lightning/bolt_test.go",
			"package lightning\n",
		);
		const source = write(
			root,
			"tools/tapctl/internal/lightning/bolt.go",
			"package lightning\n",
		);
		spawnResult = {
			stdout: "",
			stderr:
				"--- FAIL: TestBolt\n    bolt_test.go:5: boom\nFAIL\texample.com/tapctl/internal/lightning\t0.01s\n",
			status: 1,
		};

		const client = new TestRunnerClient(false);
		const result = await client.runTestFileAsync(
			testFile,
			root,
			"go",
			RUNNERS.go,
		);
		expect(result.failed).toBe(1);

		// The failed-first strategy only finds this target if the record went
		// in under the dispatch root.
		const target = client.getTestRunTarget(source, root);
		expect(target?.strategy).toBe("failed-first");
		expect(target?.testFile).toBe(testFile);
	});

	it("reports go's [setup failed] verdict as a runner error through the real run path", async () => {
		// #2870's parser half, end to end: the whole point of the selection fix
		// is that this line stops appearing, but when it does appear it is
		// advisory, never `✗ 1/1 failed`.
		const root = makeRoot("pi-lens-2871-setup-failed-");
		write(root, "go.mod", "module example.com/x\n");
		const testFile = write(root, "pkg/thing_test.go", "package thing\n");
		spawnResult = {
			stdout: "",
			stderr: "FAIL\texample.com/x/pkg [setup failed]\n",
			status: 1,
		};

		const result = await new TestRunnerClient(false).runTestFileAsync(
			testFile,
			root,
			"go",
			RUNNERS.go,
		);

		expect(result.failed).toBe(0);
		expect(result.error).toBe("Runner go exited with 1");
		expect(result.failures).toEqual([]);
	});
});

describe("#2944 every runner's spawn-marker set names the build its command runs", () => {
	// Recurrence this file prevents (#2944): `RUNNERS.maven.spawnCwdMarkers`
	// was `["mvnw", "mvnw.cmd"]` while `RUNNERS.maven.command` is `mvn` — the
	// cwd anchor was a proxy for the wrapper, not the module. A Maven project
	// without the wrapper found NO marker at all, so the seam fell through to
	// the dispatch root instead of the module's `pom.xml`. Measured on the
	// recurrence state with the real seam and a root `pom.xml` + nested module
	// `pom.xml`:
	//
	//   effective rootMarkers = ["mvnw","mvnw.cmd"]
	//   resolved spawn cwd    = <dispatch root>
	//   anchoring marker      = undefined
	//
	// The derived contract over the whole table: the child runs at the
	// nearest directory carrying an effective marker, so that marker set must
	// name a file that DEFINES the build the command runs — either one of the
	// entry's own `configFiles` (the manifests detection itself accepts) or
	// the launcher script the command literally invokes (`./gradlew` ENOENTs
	// without it in cwd, so the wrapper IS the build definition for that
	// child). Any other override re-introduces #2944: a marker the command
	// never uses, anchoring wrapper-less projects on the dispatch root.
	it("anchors every runner on one of its own manifests or the launcher its command invokes", async () => {
		// #2944 round 2: an added bad marker must not hide behind a good one,
		// a command substring is not a launcher, and a deleted runner must red.
		expect(Object.keys(RUNNERS).sort()).toEqual([
			"cargo",
			"dotnet",
			"go",
			"gradle",
			"jest",
			"maven",
			"minitest",
			"mix",
			"phpunit",
			"pytest",
			"rspec",
			"vitest",
		]);
		expect(Object.keys(RUNNERS)).toHaveLength(12);

		// Runtime evaluation loses the other platform's launcher. Read command
		// expression leaves from the AST instead; comments and condition strings
		// cannot become launchers. Unknown expression shapes fail visibly.
		const { parse, Lang } = await loadAstGrepNapi();
		const source = parse(
			Lang.TypeScript,
			fs.readFileSync(
				new URL("../../clients/test-runner-client.ts", import.meta.url),
				"utf8",
			),
		).root();
		const table = source
			.find({
				rule: {
					kind: "variable_declarator",
					has: {
						field: "name",
						regex: "^RUNNERS$",
					},
				},
			})!
			.field("value")!;
		type Node = typeof table;
		const commands = (node: Node): string[] => {
			if (node.kind() === "ternary_expression") {
				return [
					...commands(node.field("consequence")!),
					...commands(node.field("alternative")!),
				];
			}
			if (node.kind() === "parenthesized_expression")
				return commands(node.children().find((child) => child.isNamed())!);
			expect(node.kind(), node.text()).toBe("string");
			return [
				node
					.children()
					.filter((child) => child.kind() === "string_fragment")
					.map((child) => child.text())
					.join(""),
			];
		};
		const violations: string[] = [];
		for (const [name, config] of Object.entries(RUNNERS)) {
			const entry = table
				.children()
				.find((node) => node.field("key")?.text() === name)!;
			const command = entry
				.field("value")!
				.children()
				.find((node) => node.field("key")?.text() === "command")!
				.field("value")!;
			// The launcher escape only applies to a command with a
			// path-relative alternative (`./gradlew`, ENOENT without cwd in its
			// own directory) -- the wrapper IS the build definition there. A
			// bare PATH binary (`mvn`, `cargo`, `mix`, ...) has no such
			// alternative, so its basename is not evidence of anything: it is
			// the same string wherever the command runs and anchors no
			// directory. Gating on "any alternative", not "every alternative",
			// is what keeps gradle's non-separator win32 alternative
			// (`gradlew.bat`) inside the escape once the Linux alternative
			// (`./gradlew`) has opened it.
			const commandAlternatives = commands(command);
			const hasPathRelativeLauncher = commandAlternatives.some((alt) =>
				/[/\\]/.test(alt),
			);
			const launchers = hasPathRelativeLauncher
				? new Set(commandAlternatives.map((alt) => path.win32.basename(alt)))
				: new Set<string>();
			const markers = config.spawnCwdMarkers ?? config.configFiles;
			if (
				markers.length === 0 ||
				!markers.every(
					(marker) =>
						config.configFiles.includes(marker) || launchers.has(marker),
				)
			)
				violations.push(`${name}: ${markers.join(", ")}`);
		}
		expect(violations).toEqual([]);
	});

	it.each([false, true])(
		"anchors the maven child on the module pom.xml with root wrapper present=%s",
		async (wrapperPresent) => {
			// The defect's own shape, end to end through the real `runTestFileAsync`
			// (mocked only at the process boundary): a wrapper-less multi-module
			// Maven tree must anchor the child on the module the test file belongs
			// to, not on the dispatch root.
			const root = makeRoot("pi-lens-2944-maven-");
			if (wrapperPresent) write(root, "mvnw", "#!/bin/sh\n");
			write(root, "pom.xml", "<project/>\n");
			const module = path.join(root, "mod");
			write(root, "mod/pom.xml", "<project/>\n");
			const testFile = write(
				root,
				"mod/src/test/java/com/x/FooTest.java",
				"class FooTest {}\n",
			);

			await new TestRunnerClient(false).runTestFileAsync(
				testFile,
				root,
				"maven",
				RUNNERS.maven,
			);

			expect(spawned).toHaveLength(1);
			expect(spawned[0].cwd).toBe(module);
			expect(spawned[0].command).toBe("mvn");
			expect(fs.existsSync(path.join(spawned[0].cwd!, "mvnw"))).toBe(false);
			// The invariant, not just the path: the child runs where its own
			// build file is.
			expect(fs.existsSync(path.join(spawned[0].cwd!, "pom.xml"))).toBe(true);
		},
	);
});

// Recurrence (#6797): SDK 8 prints `Bestanden!   : Fehler: 0, erfolgreich: 1`
// under a German UI, and a run without a readable counts line is no pass.
describe("the .NET child speaks English", () => {
	it("asks dotnet for English output and keeps the host's variables", async () => {
		const root = makeRoot("pi-lens-6797-env-");
		write(root, "Calc.csproj", "<Project />\n");
		const testFile = write(root, "CalcTests.cs");
		const env: Array<NodeJS.ProcessEnv | undefined> = [];
		safeSpawnAsync.mockImplementation(async (_command, _args, options) => {
			env.push(options?.env);
			return spawnResult;
		});
		await new TestRunnerClient(false).runTestFileAsync(testFile, root, {
			runner: "dotnet",
			config: RUNNERS.dotnet!,
		});
		expect(env).toEqual([{ ...process.env, DOTNET_CLI_UI_LANGUAGE: "en" }]);
	});
});

/** The real turn end with the real client; only the child process is faked. */
function guardedTurnEnds(cwd: string) {
	setProjectTrustState("trusted");
	const runtime = new RuntimeCoordinator();
	runtime.projectRoot = cwd;
	const cacheManager = new CacheManager(false);
	let done: () => void = () => {};
	const turn: TestRunTurn = {
		runtime,
		cacheManager,
		testRunnerClient: new TestRunnerClient(false),
		getFlag: (name) => name === "lens-guard",
		dbg: (line) => {
			if (
				/all tests passed|no completed|failure\(s\) cached|partial test/.test(
					line,
				)
			)
				done();
		},
	};
	/** Ends one turn, waits for its batch, and answers the held files. */
	const end = async (files: string[]): Promise<string[]> => {
		const stored = new Promise<void>((resolve) => {
			done = resolve;
		});
		await startTurnEndTests(turn, {
			cwd,
			files,
			cascadeResults: [],
			admission: projectCodeAdmission(cwd),
		});
		await stored;
		return (
			cacheManager.readCache<{ testFailureFiles?: string[] }>(
				"turn-end-findings",
				cwd,
			)?.data.testFailureFiles ?? []
		)
			.map((file) => path.basename(file))
			.sort();
	};
	return { client: turn.testRunnerClient, end };
}

// Recurrence (#6797): a shared run told the failed-first list about its first
// file only, so after a source fix the other files were never rerun and their
// commit block stayed for good.
describe("a shared run reaches failed-first for every file it covers", () => {
	const red = {
		dotnet:
			"Failed!  - Failed:     1, Passed:     1, Skipped:     0, Total:     2\n",
		go: "--- FAIL: TestA (0.00s)\nFAIL\n",
	};
	const green = {
		dotnet:
			"Passed!  - Failed:     0, Passed:     2, Skipped:     0, Total:     2\n",
		go: "ok  \texample.com/x\t0.01s\n",
	};

	it.each([
		["dotnet", "P.csproj", "Tests.cs", ".cs"],
		["go", "go.mod", "_test.go", ".go"],
	] as const)(
		"lifts every block through later green %s runs",
		async (runner, marker, testSuffix, ext) => {
			const cwd = makeRoot("pi-lens-6797-ledger-");
			write(cwd, marker, "module example.com/x\n");
			const [a, b] = ["a", "b"].map((name) => write(cwd, name + testSuffix));
			// No test of its own, so a file that gave no answer may run for it.
			const source = write(cwd, "d" + ext);
			const turns = guardedTurnEnds(cwd);
			const end = (files: string[], status: number, stdout: string) => {
				spawnResult = { stdout, stderr: "", status };
				return turns.end(files);
			};
			const both = [path.basename(a!), path.basename(b!)];

			expect(await end([a!, b!], 1, red[runner])).toEqual(both);
			// A run that could not answer forgets no file.
			expect(await end([a!, b!], 1, "error: the output is locked\n")).toEqual(
				both,
			);
			expect(await end([source], 0, green[runner])).toHaveLength(1);
			expect(await end([source], 0, green[runner])).toEqual([]);

			// And one green run of both retires both.
			await end([a!, b!], 1, red[runner]);
			expect(await end([a!, b!], 0, green[runner])).toEqual([]);
			expect(turns.client.getTestRunTarget(source, cwd)).toBeNull();
		},
	);
});

// Recurrence (#6797): a failed test the user then skipped, or one whose runner
// no longer answered, ran in place of the edited file's own test on every edit.
describe("which failed test file may take the place of an edited file's test", () => {
	type Child = (options?: SafeSpawnOptions) => Promise<SpawnResult>;
	type Answer = Record<string, unknown> | Child;
	const passed = { numPassedTests: 1, numFailedTests: 0 };
	const failed = { numPassedTests: 0, numFailedTests: 1 };
	const none = { numPassedTests: 0, numFailedTests: 0 };
	const skipped = { ...none, numPendingTests: 1 };
	const cannotStart: Child = async () => ({
		stdout: "",
		stderr: "",
		status: null,
		error: new Error("spawn ENOENT"),
	});

	/** A vitest project: a, b, e with a test file, c and f without one. */
	function project() {
		const cwd = makeRoot("pi-lens-6797-front-");
		write(cwd, "package.json", '{"devDependencies":{"vitest":"*"}}');
		// An installed vitest: with none, the run is refused (#5410).
		write(
			cwd,
			"node_modules/.bin/vitest" + (process.platform === "win32" ? ".cmd" : ""),
		);
		for (const name of ["a", "b", "e"]) write(cwd, name + ".test.js");
		for (const name of ["a", "b", "c", "e", "f"]) write(cwd, name + ".js");
		const answers: Record<string, Answer> = {};
		let ran: string[] = [];
		safeSpawnAsync.mockImplementation(async (_command, args, options) => {
			const file = path.basename(
				args.find((arg) => arg.endsWith(".test.js")) ?? "",
			);
			ran.push(file);
			const answer = answers[file] ?? passed;
			if (typeof answer === "function") return answer(options);
			const report = args.find((arg) => arg.startsWith("--outputFile="));
			fs.writeFileSync(
				report!.slice("--outputFile=".length),
				JSON.stringify(answer),
			);
			return { stdout: "", stderr: "", status: 0 };
		});
		const turns = guardedTurnEnds(cwd);
		return {
			answers,
			held: (...names: string[]) =>
				turns.end(names.map((name) => path.join(cwd, name))),
			/** The test files one turn end runs. */
			runs: async (...names: string[]) => {
				ran = [];
				await turns.end(names.map((name) => path.join(cwd, name)));
				return ran.sort();
			},
			/** The target of an edit that has no test of its own. */
			withoutOwnTest: () => {
				const target = turns.client.getTestRunTarget(
					path.join(cwd, "c.js"),
					cwd,
				);
				return target && path.basename(target.testFile);
			},
			client: turns.client,
			cwd,
		};
	}

	it.each<[string, Answer, string[], string | null]>([
		["passed", passed, [], null],
		["only skipped", skipped, ["a.test.js"], null],
		["ran no test", none, ["a.test.js"], "a.test.js"],
		[
			"skipped tests beside a runner error",
			{ ...skipped, success: false },
			["a.test.js"],
			"a.test.js",
		],
		[
			"left no report",
			async () => ({ stdout: "", stderr: "", status: 1 }),
			["a.test.js"],
			"a.test.js",
		],
		["could not start", cannotStart, ["a.test.js"], "a.test.js"],
		[
			"threw",
			() => Promise.reject(new Error("EMFILE")),
			["a.test.js"],
			"a.test.js",
		],
	])(
		"a file whose last run %s leaves the edited file its own test",
		async (_name, answer, held, withoutOwnTest) => {
			const { answers, held: end, runs, withoutOwnTest: next } = project();
			answers["a.test.js"] = failed;
			expect(await end("a.test.js")).toEqual(["a.test.js"]);
			answers["a.test.js"] = answer;
			expect(await end("a.test.js")).toEqual(held);

			// Each of two edits keeps its own test, a source or a test file.
			expect(await runs("b.js", "e.test.js")).toEqual([
				"b.test.js",
				"e.test.js",
			]);
			expect(next()).toBe(withoutOwnTest);
		},
	);

	it("a file whose last run failed still goes first, after a missing answer too", async () => {
		const { answers, runs } = project();
		answers["a.test.js"] = failed;
		expect(await runs("a.test.js")).toEqual(["a.test.js"]);
		expect(await runs("b.js")).toEqual(["a.test.js"]);
		answers["a.test.js"] = cannotStart;
		expect(await runs("b.js")).toEqual(["a.test.js"]);
		expect(await runs("b.js")).toEqual(["b.test.js"]);
		answers["a.test.js"] = failed;
		expect(await runs("a.js")).toEqual(["a.test.js"]);
		expect(await runs("b.js")).toEqual(["a.test.js"]);
	});

	it("runs a failed file before one that gave no answer", async () => {
		const { answers, runs, withoutOwnTest } = project();
		answers["a.test.js"] = failed;
		answers["e.test.js"] = failed;
		await runs("a.test.js", "e.test.js");
		answers["e.test.js"] = cannotStart;
		await runs("e.test.js");
		// a passes and fails again, so it is recorded after e.
		answers["a.test.js"] = passed;
		await runs("a.test.js");
		answers["a.test.js"] = failed;
		await runs("a.test.js");
		expect(withoutOwnTest()).toBe("a.test.js");
	});

	it("a file that never answers does not hide the next one, and runs once per turn", async () => {
		const { answers, runs } = project();
		answers["a.test.js"] = failed;
		answers["e.test.js"] = failed;
		await runs("a.test.js", "e.test.js");
		answers["a.test.js"] = cannotStart;
		answers["e.test.js"] = cannotStart;
		await runs("a.test.js");
		await runs("e.test.js");
		expect(await runs("c.js", "f.js")).toEqual(["a.test.js"]);
		expect(await runs("c.js", "f.js")).toEqual(["e.test.js"]);
	});

	it("a run the batch cut leaves the next edit its own test", async () => {
		const { answers, runs } = project();
		answers["a.test.js"] = failed;
		await runs("a.test.js");
		const user = new AbortController();
		setAmbientAbortSignal(user.signal);
		answers["a.test.js"] = (options) =>
			new Promise((resolve) => {
				options!.signal!.addEventListener("abort", () =>
					resolve(cannotStart()),
				);
				user.abort();
			});
		try {
			await runs("a.test.js");
		} finally {
			setAmbientAbortSignal(undefined);
		}
		// The deferral list runs the cut file, and b keeps its own test.
		answers["a.test.js"] = cannotStart;
		expect(await runs("b.js")).toEqual(["a.test.js", "b.test.js"]);
	});

	it("a worktree run refused for want of an install is no answer", async () => {
		const { answers, runs, client, cwd, withoutOwnTest } = project();
		answers["a.test.js"] = failed;
		await runs("a.test.js");
		fs.rmSync(path.join(cwd, "node_modules"), { recursive: true });
		const refused = await client.runTestFileAsync(
			path.join(cwd, "a.test.js"),
			cwd,
			{ runner: "vitest", config: RUNNERS.vitest!, requireOwnInstall: true },
		);
		expect(refused.notRun).toBe("no-runner-install");
		write(
			cwd,
			"node_modules/.bin/vitest" + (process.platform === "win32" ? ".cmd" : ""),
		);
		expect(await runs("b.js")).toEqual(["b.test.js"]);
		expect(withoutOwnTest()).toBe("a.test.js");
	});
});
